#!/usr/bin/env node
/* Check a new version of the app against a copy of real study data, before
   that version reaches the live app on the Mac.

   Puts the copy into the localStorage of a new headless Chrome profile, opens
   this checkout's index.html over file:// (as the Mac opens it), lets the app
   start, draws the main pages and saves. Then it reloads the page, so the app
   reads what it wrote, saves again, and compares that state, and the state in
   memory before the reload, with the copy. It also runs the app's own data
   check (PGRE.syncMerge.check) on the copy and on the result.

   What it covers: load, one-time migrations, drawing the pages, and two saves
   and loads, with sync off. The profile is not connected to sync, so it does
   not test sync; changes to sync still need the sync tests.

   Every top-level key must stay as it was, except where the app itself
   changes it at start (see the rules below): session state; `today` on a new
   study day; today's card batch, which may gain cards and lose only the ones
   the app drops; streak records whose `best` does not go down; logs that
   only grow; a focus timer left running, which the app may stop and log as
   one focus session; and `prev` on the old review rows that the app slims.
   An open Recall session from the current day must stay. Any other change
   fails the run: when a new version changes stored data on purpose, read the
   lines marked "<-".

   Privacy: prints counts, numbers, key names and code locations only, never
   text from the copy or from the page. The copy must not lie inside a git
   work tree (this repository is public).

   Safety: the profile is new and is deleted at the end, also when the run is
   stopped or fails; after a SIGKILL, the next run deletes it. A profile that
   cannot be deleted fails the run. Chrome picks its own debugging port, runs
   behind a proxy that does not exist and resolves no host name, so no web
   request leaves it, the Mac's helpers on 4789 and 4790 included; those two
   and GitHub are also blocked through the debugging connection.

   Run: node tools/check-real-data-chrome.js <copy.json>
   The copy is the raw text of localStorage['pgre-state-v1'], or JSON that
   holds that state under "state". The book bank (content/bank/) must be in
   this checkout; git ignores it, so copy it in.
   Exit 0: nothing lost or changed outside the allowed keys, the app saved,
   the app's study day is this computer's, no page error or warning, no web
   request, and the data check found nothing new. Exit 1: one of those
   failed, or the run did not finish. Exit 2: no Chrome, no book bank, or the
   copy cannot be read or lies inside a git work tree. */
'use strict';

var fs = require('fs');
var path = require('path');
var os = require('os');
var { spawn, execFileSync } = require('child_process');

var ROOT = path.resolve(__dirname, '..');
var KEY = 'pgre-state-v1';
var HELPERS = ['*://127.0.0.1:4789/*', '*://localhost:4789/*',
               '*://127.0.0.1:4790/*', '*://localhost:4790/*'];
var BLOCKED = HELPERS.concat(['*://api.github.com/*', '*://github.com/*',
  '*://*.github.io/*', '*://*.githubusercontent.com/*']);
var ROUTES = ['#/', '#/formulas', '#/subject/physics', '#/history', '#/mistakes', '#/plan',
  '#/exam', '#/build', '#/notes', '#/concepts', '#/search', '#/library', '#/analytics',
  '#/study-time', '#/focus', '#/achievements', '#/settings'];
// How a top-level key may change in a run that loses nothing. Any other
// change fails, and so does a key that goes missing: a false failure costs a
// look, a false OK costs data.
// Session state that the app's start may end or rebuild. `timer` and
// `formulaStudy` (the Recall session) are session state too, with the
// limits in timerOk() and studyOk().
var DAY = ['_rev', 'formulaStudyEnd'];
// `today` starts anew on a new study day (todayOk); `formulaDay` (today's
// card batch) follows batchOk().
// Streak records: `best` must not go down, and `current` only moves with a later `lastDay`.
var BEST = ['streak', 'formulaCheckIn'];
// Logs that may only grow: every entry stays, and no number in it goes down.
// A focus timer left running in the copy adds its time at start (js/timer.js).
// `focusSessions` follows focusOk().
var GROW = ['studyLog', 'migrations', 'timerStats', 'daysActive'];
// Records whose entry names are field names, so the report may list them.
var FIELDS = ['settings', 'today', 'streak', 'formulaCheckIn', 'timer', 'timerStats', 'topics',
  'flags', 'migrations', 'formulaDay', 'formulaStudy', 'formulaStudyEnd', '_sync'];

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function describe(v) {
  if (v === undefined) return 'missing';
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'list of ' + v.length;
  if (isObj(v)) return Object.keys(v).length + ' entries';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return 'text of ' + v.length + ' characters';
  return typeof v;
}
// JSON with sorted keys, so that a save which only reorders keys is no change.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (isObj(v)) {
    return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
  }
  return v === undefined ? 'null' : JSON.stringify(v);
}
function same(a, b) { return canon(a) === canon(b); }
// A review row without `prev`: the app may drop `prev` from old rows (js/srs.js).
function rowKey(r) {
  var c = isObj(r) ? Object.assign({}, r) : r;
  if (isObj(c)) delete c.prev;
  return canon(c);
}
// True when b keeps everything of a: every entry still there, no number lower.
function keeps(a, b) {
  if (typeof a === 'number') return typeof b === 'number' && b >= a;
  if (Array.isArray(a)) {
    return Array.isArray(b) && b.length >= a.length && a.every(function (x, i) { return keeps(x, b[i]); });
  }
  if (isObj(a)) return isObj(b) && Object.keys(a).every(function (k) { return k in b && keeps(a[k], b[k]); });
  return a === b;
}
function isDay(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }
function dayBefore(s) {
  if (!isDay(s)) return null;
  var d = new Date(s + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function dayAfter(s) {
  if (!isDay(s)) return null;
  var d = new Date(s + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function has(o, k) { return isObj(o) && Object.prototype.hasOwnProperty.call(o, k); }
// The app's study day on this computer: it starts at 03:00 (js/srs.js dayOf).
function studyDay(now) {
  var d = new Date(now || Date.now()), start = new Date(d.getTime());
  start.setHours(3, 0, 0, 0);
  if (d.getTime() < start.getTime()) start.setDate(start.getDate() - 1);
  return start.getFullYear() + '-' + String(start.getMonth() + 1).padStart(2, '0') + '-' + String(start.getDate()).padStart(2, '0');
}
function iso(v) {
  if (v === null || v === undefined || v === '') return null;
  var d = new Date(v);
  return isFinite(d.getTime()) ? d.toISOString() : null;
}
// js/srs.js studiedToday, with the run's study day.
function studiedOn(st, now) {
  if (st.lastReviewedDay) return st.lastReviewedDay === now;
  var t = Date.parse(st.lastReviewedAt);
  return isFinite(t) && studyDay(t) === now;
}
/* Streak records change only when the user studies (js/store.js touchDay,
   js/formula-checkin.js), and never past the current day. `best` must not drop;
   `current` may drop only when `lastDay` moved to a later date that is not
   the next day. */
function streakOk(a, b, now) {
  if (!isObj(a) || !isObj(b)) return false;
  if (!keeps(typeof a.best === 'number' ? a.best : 0, b.best)) return false;
  var al = a.lastDay || '', bl = b.lastDay || '', cur = typeof a.current === 'number' ? a.current : 0;
  if (bl === al) return keeps(cur, b.current);
  if (!isDay(bl) || bl > now) return false;
  if (bl === dayAfter(al)) return keeps(cur, b.current);
  return bl > al;
}
// This computer's calendar day: the app's `today` follows it (js/store.js today, rollDay).
function calendarDay(now) {
  var d = new Date(now || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
// `today` may start anew only with a later date, and not after the calendar day.
function todayOk(a, b, cal) {
  var da = isObj(a) ? a.date : null, db = isObj(b) ? b.date : null;
  if (da === db) return keeps(a, b);
  return isDay(db) && db <= cal && (!isDay(da) || db > da);
}
/* Today's card batch (js/srs.js _reconcileFormulaDay, autoFillFormulaDay):
   the app carries it over from day to day and adds cards to it. It drops a
   card only when the card is suspended or deleted; a soft pin also when its
   card was studied today; any other card also when it was graded on an
   earlier day and is not due again until after today. The date stays, or
   becomes the current day when cards are added. */
function batchOk(a, b, after, now) {
  if (!isObj(a)) return true;   // no batch yet: the app makes one
  if (!isObj(b) || (b.date !== a.date && b.date !== now)) return false;
  var susp = isObj(after.formulaSuspended) ? after.formulaSuspended : {};
  var tomb = isObj(after.tombstones) && isObj(after.tombstones.userCards) ? after.tombstones.userCards : {};
  var user = isObj(after.userCards) ? after.userCards : {};
  var cards = isObj(after.cards) ? after.cards : {};
  var have = new Set([].concat(b.reviewIds || [], b.newIds || [], b.softIds || []));
  // A user card edited after its deletion record is added again (js/srs.js liveUserCard).
  function deleted(id) {
    return has(tomb, id) && !(isObj(user[id]) && String(user[id].updatedAt || '') > String(tomb[id]));
  }
  function mayGo(id, soft) {
    if ((has(susp, id) && susp[id]) || deleted(id)) return true;
    var st = has(cards, id) && isObj(cards[id]) ? cards[id] : null;
    if (!st) return false;
    if (studiedOn(st, now)) return soft;
    return !soft && typeof st.due === 'string' && st.due > now && !st.softHold;
  }
  function kept(list, soft) {
    return (Array.isArray(list) ? list : []).every(function (id) { return have.has(id) || mayGo(id, soft); });
  }
  return kept(a.reviewIds, false) && kept(a.newIds, false) && kept(a.softIds, true);
}
/* Focus sessions (js/timer.js stop): a timer left running in the copy may
   stop at start and add one session with its start time; at the cap of 300
   that pushes out the oldest one. Nothing else may change. */
function focusOk(a, b, before) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  var t = isObj(before.timer) ? before.timer : {}, start = t.on ? iso(t.startedAt) : null;
  var last = b[b.length - 1];
  var added = start && isObj(last) && last.startedAt === start ? 1 : 0;
  var rest = b.slice(0, b.length - added);
  if (same(a, rest)) return true;
  return added === 1 && b.length === 300 && same(a.slice(1), rest);
}
/* A timer left running in the copy keeps its start, goal and credited time,
   or the app stops it at start (js/timer.js boot, 4 h cap) and logs it as a
   focus session. */
function timerOk(a, b, after) {
  if (!isObj(a) || !a.on) return true;
  if (isObj(b) && b.on && b.startedAt === a.startedAt) {
    return same(a.goalMin, b.goalMin) && keeps(Number(a.pausedMs) || 0, Number(b.pausedMs) || 0) &&
      keeps(Number(a.lastCredit) || 0, Number(b.lastCredit) || 0);
  }
  var start = iso(a.startedAt), list = Array.isArray(after.focusSessions) ? after.focusSessions : [];
  return !!start && list.some(function (s) { return isObj(s) && s.startedAt === start; });
}
/* An open Recall session from the current day stays: the same session, no
   answer lost. The app drops a saved session only when it is from another
   day or its queue is empty (js/view-formulas.js rehydrateSavedStudy). */
function studyOk(a, b, now) {
  if (!isObj(a) || a.date !== now || !Array.isArray(a.queueIds) || !a.queueIds.length) return true;
  function n(v) { return Number(v) || 0; }
  return isObj(b) && b.id === a.id && n(b.done) >= n(a.done) &&
    n(b.pressCount) >= n(a.pressCount) && keeps(Array.isArray(a.history) ? a.history : [], Array.isArray(b.history) ? b.history : []);
}
/* Review rows: none may go, and `prev` (what Undo restores, null for a first
   grade) may go only where the app's slimReviewLog drops it (js/srs.js): a
   row dated before the study day's yesterday that is not the card's last row
   nor the review its card names. Rows are counted, so one of two equal rows
   cannot go unseen, and they keep their order. */
function reviewsOk(a, b, after, now) {
  var at = new Map(), last = {}, since = dayBefore(now);
  var cards = isObj(after.cards) ? after.cards : {};
  b.forEach(function (r, i) {
    var key = rowKey(r);
    if (!at.has(key)) at.set(key, []);
    at.get(key).push(i);
    if (isObj(r)) last[String(r.id)] = i;
  });
  var lost = 0, prevLost = 0, moved = 0, top = -1;
  a.forEach(function (r) {
    var list = at.get(rowKey(r));
    if (!list || !list.length) { lost++; return; }
    var i = list.shift();
    if (i < top) moved++;
    top = Math.max(top, i);
    if (!has(r, 'prev')) return;
    var s = b[i];
    if (has(s, 'prev')) { if (!same(s.prev, r.prev)) prevLost++; return; }
    var card = isObj(cards[r.id]) ? cards[r.id] : null;
    var slim = since && typeof r.d === 'string' && r.d < since && last[String(r.id)] !== i &&
      !(card && r.op && card.lastReviewOpId === r.op);
    if (!slim) prevLost++;
  });
  return { lost: lost, prevLost: prevLost, moved: moved };
}

/* Compares two states. Returns { lines, failures }: report lines with no text
   of the data, and the keys whose change is not allowed (see DAY, BEST, GROW).
   opts.now: the study day of the run, opts.cal: its calendar day (defaults:
   this computer's). */
function compare(before, after, opts) {
  var lines = [], failures = [], now = (opts && opts.now) || studyDay();
  var cal = (opts && opts.cal) || calendarDay();
  function pad(s, n) { s = String(s); return s + ' '.repeat(Math.max(1, n - s.length)); }
  function entries(k, a, b) {   // added, removed and changed entries of a map or list
    if (!isObj(a) || !isObj(b)) return '';
    var sub = Array.from(new Set(Object.keys(a).concat(Object.keys(b))));
    var added = sub.filter(function (s) { return !(s in a); });
    var gone = sub.filter(function (s) { return !(s in b); });
    var diff = sub.filter(function (s) { return s in a && s in b && !same(a[s], b[s]); });
    var out = ' (' + added.length + ' added, ' + gone.length + ' removed, ' + diff.length + ' changed';
    // Field names of small records only; never the ids in a data map.
    if (FIELDS.indexOf(k) !== -1 && added.length + gone.length + diff.length) {
      out += ': ' + added.map(function (s) { return '+' + s; })
        .concat(gone.map(function (s) { return '-' + s; }), diff).join(', ');
    }
    return out + ')';
  }
  var keys = Array.from(new Set(Object.keys(before).concat(Object.keys(after)))).sort();
  lines.push(pad('', 22) + pad('copy', 24) + 'after');
  keys.forEach(function (k) {
    var a = before[k], b = after[k], line = pad(k, 22) + pad(describe(a), 24) + describe(b);
    if (same(a, b) && (k in before) === (k in after)) { lines.push(line); return; }
    var verdict;
    if (!(k in before)) verdict = 'new key';
    else if (k === '_sync' && b === undefined) {
      // save() drops a sync record that no sync setting of this browser owns (js/store.js).
      verdict = 'expected: this profile is not connected to sync';
    } else if (!(k in after)) verdict = null;
    else if (DAY.indexOf(k) !== -1) verdict = 'session state';
    else if (k === 'timer') verdict = timerOk(a, b, after) ? 'session state; a running timer kept or logged' : null;
    else if (k === 'formulaStudy') verdict = studyOk(a, b, now) ? 'session state; no Recall session of today lost' : null;
    else if (k === 'today') verdict = todayOk(a, b, cal) ? 'new day, or only grew' : null;
    else if (k === 'formulaDay') verdict = batchOk(a, b, after, now) ? 'cards added, or dropped as the app drops them' : null;
    // The calendar day is the later bound: touchDay uses it, the study day lags it by up to 3 h.
    else if (BEST.indexOf(k) !== -1) verdict = streakOk(a, b, cal) ? 'best kept, current follows the day' : null;
    else if (k === 'focusSessions') verdict = focusOk(a, b, before) ? 'the running timer logged' : null;
    else if (GROW.indexOf(k) !== -1) verdict = keeps(a, b) ? 'only grew' : null;
    else if (k === 'cardReviews' && Array.isArray(a) && Array.isArray(b)) {
      var rv = reviewsOk(a, b, after, now);
      line += '   (rows lost ' + rv.lost + ', prev lost where Undo needs it ' + rv.prevLost + ', out of order ' + rv.moved + ')';
      verdict = rv.lost || rv.prevLost || rv.moved ? null : 'no row lost; prev gone only on old rows';
    } else verdict = null;
    if (Array.isArray(a) && Array.isArray(b) && k !== 'cardReviews') {
      var have = new Set(b.map(canon));
      line += '   (' + a.filter(function (x) { return !have.has(canon(x)); }).length + ' of the copy gone)';
    } else line += entries(k, a, b);
    if (verdict) line += '   ok: ' + verdict;
    else { line += '   <- LOST OR CHANGED'; failures.push(k); }
    lines.push(line);
  });
  var da = isObj(before.today) ? before.today.date : null, db = isObj(after.today) ? after.today.date : null;
  if (isDay(da) && isDay(db) && da !== db) {   // dates only, never other text
    lines.push('The copy is from the study day ' + da + ' and the app started ' + db + ': the current day,');
    lines.push('the current streak and a Recall session left open can change for that reason.');
  }
  return { lines: lines, failures: failures };
}

function readCopy(file) {
  var text = fs.readFileSync(file, 'utf8'), v = JSON.parse(text);
  if (typeof v === 'string') v = JSON.parse(v);
  if (isObj(v) && !('cards' in v) && isObj(v.state)) v = v.state;
  if (!isObj(v) || !('cards' in v)) throw new Error('no study state in this file');
  return v;
}
function findChrome() {
  var c = [process.env.CHROME_BIN, process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  for (var i = 0; i < c.length; i++) { try { fs.accessSync(c[i], fs.constants.X_OK); return c[i]; } catch (e) {} }
  return null;
}
function stopChrome(proc) {
  return new Promise(function (resolve) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return resolve();
    var done = false;
    var finish = function () { if (done) return; done = true; clearTimeout(timer); resolve(); };
    var timer = setTimeout(function () { try { proc.kill('SIGKILL'); } catch (e) {} setTimeout(finish, 1000); }, 5000);
    proc.once('exit', finish);
    try { proc.kill(); } catch (e) { finish(); }
  });
}
/* Chrome's helper processes can write into the profile after the main one
   ends: wait until no process names the folder, then delete it. */
// pgrep and pkill read a pattern: match the folder's path as plain text.
function rx(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function inUse(dir) {
  try { execFileSync('pgrep', ['-f', rx(dir)], { stdio: 'ignore' }); return true; } catch (e) { return false; }   // none (or no pgrep)
}
async function removeProfile(dir) {
  for (var i = 0; i < 25 && inUse(dir); i++) await sleep(200);
  for (var j = 0; j < 5 && fs.existsSync(dir); j++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* try again */ }
    await sleep(300);
  }
  return !fs.existsSync(dir);
}
/* A run killed with SIGKILL leaves its Chrome and its profile. A folder is
   left alone only while the process it names is this script, still running
   (a process id can be reused, by another program or after a restart); else
   stop the Chrome that uses the folder and delete it. When `ps` cannot tell,
   the folder stays and counts as left. A folder of an older
   version of this script names no run: delete it when no process uses it.
   Returns how many such folders stay on disk. */
async function sweepStale() {
  var dir = os.tmpdir(), names = [], left = 0;
  try { names = fs.readdirSync(dir); } catch (e) { return 0; }
  for (var i = 0; i < names.length; i++) {
    var m = /^ls-real-data-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(names[i]);
    if (!m) continue;
    var p = path.join(dir, names[i]);
    if (m[1]) {
      var alive = Number(m[1]) !== process.pid;
      try { process.kill(Number(m[1]), 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
      if (alive) {
        var cmd = null;
        try { cmd = execFileSync('ps', ['-p', m[1], '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { /* cannot tell */ }
        if (cmd === null) { left++; console.log('Cannot tell whether the old profile ' + p + ' is in use; left alone.'); continue; }
        if (/\bnode\b.*check-real-data-chrome\.js/.test(cmd)) continue;   // a run still going
      }
      try { execFileSync('pkill', ['-f', rx(p)], { stdio: 'ignore' }); } catch (e) { /* nothing running */ }
    } else if (inUse(p)) continue;
    if (await removeProfile(p)) console.log('Removed a profile left by a run that was killed.');
    else { left++; console.log('Could not delete the old profile ' + p); }
  }
  return left;
}
function isHelper(u) { return /^https?:\/\/(127\.0\.0\.1|localhost):(4789|4790)\//.test(String(u)); }
// Where a message came from, never what it says: the text may quote the data.
function where(d) {
  var f = d && d.stackTrace && d.stackTrace.callFrames && d.stackTrace.callFrames[0];
  var url = (f && f.url) || (d && d.url) || '';
  var line = f ? f.lineNumber : d && d.lineNumber, col = f ? f.columnNumber : d && d.columnNumber;
  return (url ? path.basename(url.split('?')[0]) : 'unknown place') + (line >= 0 ? ':' + (line + 1) + ':' + (col + 1) : '');
}

async function main() {
  process.exitCode = 1;   // only a finished run sets 0
  var file = process.argv[2];
  if (!file) { console.error('Usage: node tools/check-real-data-chrome.js <copy.json>'); process.exit(2); }
  try { file = fs.realpathSync(path.resolve(file)); } catch (e) { console.error('The copy cannot be read (' + (e.code || e.name) + ').'); process.exit(2); }
  // Inside any git work tree (this public checkout, the live folder, a vault) it could be committed.
  for (var d = path.dirname(file); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) {
      console.error('The copy lies inside a git work tree (' + d + '), where it could be committed. Keep it outside, for example in your own backups folder.');
      process.exit(2);
    }
    if (path.dirname(d) === d) break;
  }
  var before;
  // The error's name only: a parse error quotes text around the fault.
  try { before = readCopy(file); } catch (e) { console.error('The copy cannot be read (' + (e.code || e.name) + ').'); process.exit(2); }
  var chromeBin = findChrome();
  if (!chromeBin) { console.error('Chrome not found (set CHROME_BIN).'); process.exit(2); }
  if (!fs.existsSync(path.join(ROOT, 'content', 'bank'))) {
    // Without the book's cards the app drops them from today's batch: a false result either way.
    console.error('content/bank is missing in ' + ROOT + '. Copy the book bank in (git ignores it).');
    process.exit(2);
  }
  var text = JSON.stringify(before);
  var oldLeft = await sweepStale();
  // The folder names this run's process id, so a later run can clean up after a SIGKILL.
  var profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-real-data-' + process.pid + '-'));
  // A proxy that does not exist, loopback included, and no host name lookups:
  // no web request leaves this Chrome, also after the debugging connection
  // ends. Port 0: Chrome takes a free port itself and names it in the profile.
  var chrome = spawn(chromeBin, ['--headless=new', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-background-networking', '--disable-component-update',
    '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  var ending = null, profileLeft = false;
  function end() {   // stop Chrome, then delete the profile; every caller waits for the same run
    if (!ending) ending = (async function () {
      await stopChrome(chrome);
      if (!(await removeProfile(profile))) { profileLeft = true; console.log('Could not delete the profile ' + profile); }
    })();
    return ending;
  }
  ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(function (sig) {
    process.on(sig, function () {
      console.log('Stopped (' + sig + ').');
      end().then(function () { process.exit(1); });
    });
  });
  ['uncaughtException', 'unhandledRejection'].forEach(function (ev) {
    process.on(ev, function (e) {
      failed = true;
      console.log('Stopped by an error in this script (' + ((e && e.name) || ev) + ').');
      end().then(function () { process.exit(1); });
    });
  });
  // A reader that stops early (`| head`) must not crash the clean-up.
  process.stdout.on('error', function () {});
  process.stderr.on('error', function () {});
  var errors = [], warnings = [], helper = { sent: 0, answered: 0 }, others = 0, shown = 0;
  var ws = null, failed = false, pending = new Map(), dead = null;
  function dropAll(why) {   // a closed connection or a dead Chrome settles every waiting command
    dead = dead || why;
    pending.forEach(function (q) { q.reject(new Error(why)); });
    pending.clear();
  }
  chrome.once('exit', function () { dropAll('Chrome exited during the run'); });
  try {
    var wsUrl = null, cdpPort = 0;
    for (var i = 0; i < 50 && !wsUrl; i++) {
      await sleep(200);
      try {
        if (!cdpPort) cdpPort = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || 0;
        if (!cdpPort) continue;
        var list = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json();
        var page = list.find(function (t) { return t.type === 'page'; });
        var u = page && String(page.webSocketDebuggerUrl || '');
        if (u && u.indexOf('ws://127.0.0.1:' + cdpPort + '/') === 0) wsUrl = u;
      } catch (e) { /* not up yet */ }
    }
    if (!wsUrl) throw new Error('no CDP page target');
    ws = new WebSocket(wsUrl);
    var seq = 1;
    ws.onclose = function () { dropAll('the debugging connection closed'); };
    ws.onmessage = function (m) {
      var msg = JSON.parse(m.data), p = msg.params || {};
      if (msg.method === 'Runtime.exceptionThrown') {
        var d = p.exceptionDetails || {};
        errors.push(((d.exception && d.exception.className) || 'exception') + ' at ' + where(d));
      }
      if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning')) {
        (p.type === 'error' ? errors : warnings).push('console.' + p.type + ' at ' + where(p));
      }
      if (msg.method === 'Network.requestWillBeSent') {
        var u = p.request.url;
        if (isHelper(u)) helper.sent++;
        else if (/^(https?|wss?):/.test(u)) others++;   // a count: a host can come from a card or a note
      }
      if (msg.method === 'Network.responseReceived' && isHelper(p.response.url)) helper.answered++;
      if (msg.id && pending.has(msg.id)) {
        var q = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) q.reject(new Error(JSON.stringify(msg.error))); else q.resolve(msg.result);
      }
    };
    await new Promise(function (res, rej) { ws.onopen = res; ws.onerror = rej; });
    var send = function (method, params) {
      return new Promise(function (resolve, reject) {
        if (dead) return reject(new Error(dead));
        var id = seq++, timer = setTimeout(function () {
          if (pending.delete(id)) reject(new Error(method + ' got no answer in 30 s'));
        }, 30000);
        pending.set(id, {
          resolve: function (v) { clearTimeout(timer); resolve(v); },
          reject: function (e) { clearTimeout(timer); reject(e); }
        });
        try { ws.send(JSON.stringify({ id: id, method: method, params: params || {} })); }
        catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
      });
    };
    var ev = async function (expression) {
      var r = await send('Runtime.evaluate', { expression: expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('evaluate: ' + where(r.exceptionDetails));
      return r.result.value;
    };
    var waitFor = async function (expression, label, tries) {
      for (var t = 0; t < (tries || 150); t++) {
        try { if (await ev(expression)) return; } catch (e) { if (dead) throw e; /* else page mid-navigation */ }
        await sleep(100);
      }
      throw new Error('timed out waiting for ' + label);
    };
    var toasts = async function () {   // a count: the text may quote the data
      shown = Math.max(shown, await ev('Array.from(document.querySelectorAll(".toast,[class*=toast]")).filter(function (x) {' +
        ' return x.getBoundingClientRect().width > 0; }).length') || 0);
    };
    var started = '!!(window.PGRE && PGRE.store && PGRE.store.state && document.querySelector("#view") &&' +
      ' document.querySelector("#view").innerText.trim().length)';
    var stored = async function () {
      var t = await ev('localStorage.getItem(' + JSON.stringify(KEY) + ')');
      if (typeof t !== 'string') throw new Error('the app left no ' + KEY);
      try { return JSON.parse(t); } catch (e) { throw new Error('the saved ' + KEY + ' is not JSON (' + e.name + ')'); }
    };
    var save = async function () {
      return ev('(function () { if (!PGRE.store.save) return "no save()"; return String(PGRE.store.save()); })()');
    };

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: BLOCKED });
    // Seed once, before the app's scripts run; a reload in this tab keeps what the app saved.
    var seed = await send('Page.addScriptToEvaluateOnNewDocument', { source:
      '(function () { if (location.protocol !== "file:" || sessionStorage.getItem("__lsCheckSeeded")) return;' +
      ' localStorage.setItem(' + JSON.stringify(KEY) + ', ' + JSON.stringify(text) + ');' +
      ' sessionStorage.setItem("__lsCheckSeeded", "1"); })();' });
    await send('Page.navigate', { url: 'file://' + path.join(ROOT, 'index.html') });
    await waitFor(started, 'the app to start');
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: seed.identifier });

    console.log('Code: ' + ROOT);
    console.log('');
    console.log('Pages (characters drawn, page errors):');
    for (var r = 0; r < ROUTES.length; r++) {
      var n0 = errors.length;
      await ev('location.hash = ' + JSON.stringify(ROUTES[r]) + '; true');
      await sleep(700);
      var chars = await ev('(document.querySelector("#view") || document.body).innerText.trim().length');
      await toasts();
      var bad = errors.length - n0;
      if (!chars || bad) failed = true;
      console.log('  ' + ROUTES[r] + ' '.repeat(Math.max(1, 16 - ROUTES[r].length)) + chars + ', ' + bad);
    }
    await ev('location.hash = "#/"; true');
    await sleep(500);
    var saved1 = await save();
    await sleep(300);
    // The state in memory: a save that writes nothing would hide a loss here.
    var memory = JSON.parse(await ev('JSON.stringify(PGRE.store.state)'));
    var first = await stored();
    // Reload: the app must read what it wrote. The seed is gone, and the
    // session flag stops it in any case.
    await ev('window.__lsCheckOld = true; true');
    await send('Page.reload', { ignoreCache: true });
    await waitFor('!window.__lsCheckOld && ' + started, 'the app to start again');
    await sleep(700);
    var saved2 = await save();
    await sleep(300);
    var after = await stored();
    // The study day by this computer's clock: the rules must not follow the code under test.
    var now = studyDay(), appDay = await ev('PGRE.srs && PGRE.srs.today ? PGRE.srs.today() : null');
    function num(v) { return typeof v === 'number' ? String(v) : describe(v); }

    console.log('');
    console.log('Study day: ' + now + (appDay === now ? ' (the app agrees)' :
      '; the app gives ' + (isDay(appDay) ? appDay : describe(appDay)) + '   <- they must agree'));
    if (appDay !== now) failed = true;
    console.log('Saves: ' + saved1 + ', ' + saved2 + '. Write counter: copy ' + num(before._rev) + ', first save ' +
      num(first._rev) + ', after the reload ' + num(after._rev) + '.');
    if (saved1 !== 'true' || saved2 !== 'true' || typeof before._rev !== 'number' ||
        !(first._rev > before._rev && after._rev > first._rev)) {
      console.log('  <- a save was refused or did not reach storage, or the copy has no write counter');
      failed = true;
    }
    console.log('');
    console.log('Data after the reload and the second save:');
    var cmp = compare(before, after, { now: now });
    cmp.lines.forEach(function (l) { console.log(l); });
    if (cmp.failures.length) failed = true;
    var mem = compare(before, memory, { now: now });
    console.log('');
    console.log('In memory before the reload: ' + (mem.failures.length ? 'lost or changed: ' + mem.failures.join(', ') : 'nothing lost'));
    if (mem.failures.length) failed = true;

    console.log('');
    var checks = await ev('(function () { if (!PGRE.syncMerge || !PGRE.syncMerge.check) return null;' +
      ' return { copy: PGRE.syncMerge.check(JSON.parse(' + JSON.stringify(text) + ')), after: PGRE.syncMerge.check() }; })()');
    if (!checks) console.log('Data check: this version has none.');
    else {
      var fresh = checks.after.filter(function (x) { return checks.copy.indexOf(x) === -1; });
      console.log('Data check: ' + checks.copy.length + ' problem(s) in the copy, ' + checks.after.length +
        ' after, ' + fresh.length + ' new.');
      // Field paths such as "settings, field x"; entry names in data maps are ids,
      // and any other quoted text may come from the data: both left out.
      checks.after.slice(0, 20).forEach(function (x) {
        console.log('  ' + String(x).replace(/entry "(?:[^"\\]|\\.)*"/g, 'entry')
          .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '"…"').slice(0, 120));
      });
      if (fresh.length) failed = true;
    }

    console.log('');
    console.log('Page errors: ' + errors.length);
    errors.forEach(function (e) { console.log('  ' + e); });
    if (errors.length) failed = true;
    // A load step that throws only warns (js/store.js load): a warning can hide an untested migration.
    console.log('Warnings: ' + warnings.length + (warnings.length ? '   <- none expected' : ''));
    warnings.forEach(function (w) { console.log('  ' + w); });
    if (warnings.length) failed = true;
    console.log('Messages the app showed at once (most): ' + shown);
    console.log('Requests to the Mac helpers (4789, 4790): ' + helper.sent + ' sent and blocked, ' + helper.answered + ' answered.');
    if (helper.answered) failed = true;
    console.log('Other web requests: ' + others + (others ? '   <- none expected' : ''));
    if (others) failed = true;
  } catch (e) {
    failed = true;
    console.log('FAILED: ' + e.message);
  } finally {
    await end();   // Chrome stops before the connection closes
    try { if (ws) ws.close(); } catch (e) {}
  }
  if (profileLeft || oldLeft) failed = true;   // a copy would stay on disk
  console.log('');
  console.log(failed ? 'RESULT: FAILED' : 'RESULT: OK');
  process.exit(failed ? 1 : 0);
}

module.exports = { compare: compare };
if (require.main === module) main();
