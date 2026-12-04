#!/usr/bin/env node
/* Check a new version of the app against a copy of real study data, before
   that version reaches the live app on the Mac.

   Puts the copy into the localStorage of a new headless Chrome profile, opens
   this checkout's index.html over file:// (as the Mac opens it), lets the app
   start, draws the main pages, saves once, and compares the saved state with
   the copy. Then runs the app's own data check (PGRE.syncMerge.check) on the
   copy and on the result. Prints counts, numbers and key names only, never
   the text of the copy.

   Safety: the profile is new and is deleted at the end; nothing else is
   written. Before the page loads, requests to the Mac's helpers (status
   bridge on 4789, disk backup on 4790) and to GitHub are blocked; the run
   fails if one of them answered. The copy holds private data: keep it out of
   the repository.

   Run: node tools/check-real-data-chrome.js <copy.json>
   The copy is the raw text of localStorage['pgre-state-v1'], or JSON that
   holds that state under "state". The book bank (content/bank/, gitignored)
   should be present in this checkout; without it the run warns.
   Exit 0: no protected count went down, no page error, and the data check
   found nothing new. Exit 1: one of those failed. Exit 2: no Chrome, or the
   copy cannot be read. */
'use strict';

var fs = require('fs');
var path = require('path');
var os = require('os');
var net = require('net');
var { spawn, execFileSync } = require('child_process');

var ROOT = path.resolve(__dirname, '..');
var KEY = 'pgre-state-v1';
var HELPERS = ['*://127.0.0.1:4789/*', '*://localhost:4789/*',
               '*://127.0.0.1:4790/*', '*://localhost:4790/*'];
var BLOCKED = HELPERS.concat(['*://api.github.com/*', '*://github.com/*',
  '*://*.github.io/*', '*://*.githubusercontent.com/*']);
var ROUTES = ['#/', '#/formulas', '#/history', '#/mistakes', '#/plan', '#/analytics',
  '#/study-time', '#/achievements', '#/settings'];
// A drop in one of these is lost study data. Other changes are reported only:
// a later day can reset `today` or the current streak, and a migration can
// trim old review rows.
var PROTECTED = ['cards', 'userCards', 'notes', 'bookmarks', 'cardNotes', 'questions',
  'mistakes', 'attempts', 'sessions', 'exams', 'daysActive', 'cardReviews', 'studyLog', 'xp'];

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function size(v) {
  if (Array.isArray(v)) return v.length;
  if (isObj(v)) return Object.keys(v).length;
  if (typeof v === 'number') return v;
  return null;
}
function describe(v) {
  if (v === undefined) return 'missing';
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'list of ' + v.length;
  if (isObj(v)) return Object.keys(v).length + ' entries';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return 'text of ' + v.length + ' characters';
  return typeof v;
}
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function rowKey(r) {
  if (isObj(r) && r.op) return 'op:' + r.op;
  var c = isObj(r) ? Object.assign({}, r) : r;
  if (isObj(c)) delete c.prev;
  return JSON.stringify(c);
}

/* Compares two states. Returns { lines, drops }: report lines with no content
   of the data, and the protected keys whose count went down. */
function compare(before, after) {
  var lines = [], drops = [];
  function pad(s, n) { s = String(s); return s + ' '.repeat(Math.max(1, n - s.length)); }
  lines.push(pad('', 24) + pad('copy', 12) + 'after');
  PROTECTED.forEach(function (k) {
    var a = size(before[k]), b = size(after[k]);
    if (a === null && b === null) return;
    var mark = '';
    if (a !== null && (b === null || b < a)) { drops.push(k); mark = '   <- went down'; }
    lines.push(pad(k, 24) + pad(a === null ? '-' : a, 12) + (b === null ? '-' : b) + mark);
  });
  ['current', 'best'].forEach(function (f) {
    var a = isObj(before.streak) ? before.streak[f] : undefined;
    var b = isObj(after.streak) ? after.streak[f] : undefined;
    var mark = '';
    if (f === 'best' && typeof a === 'number' && !(b >= a)) { drops.push('streak.best'); mark = '   <- went down'; }
    lines.push(pad('streak.' + f, 24) + pad(describe(a), 12) + describe(b) + mark);
  });
  var rb = Array.isArray(before.cardReviews) ? before.cardReviews : [];
  var ra = Array.isArray(after.cardReviews) ? after.cardReviews : [];
  function withPrev(rows) { return rows.filter(function (r) { return isObj(r) && r.prev; }).length; }
  var kept = new Set(ra.map(rowKey));
  lines.push(pad('review rows with prev', 24) + pad(withPrev(rb), 12) + withPrev(ra));
  lines.push(pad('review rows removed', 24) + rb.filter(function (r) { return !kept.has(rowKey(r)); }).length);
  lines.push('');
  var keys = Array.from(new Set(Object.keys(before).concat(Object.keys(after)))).sort();
  var changed = keys.filter(function (k) { return !same(before[k], after[k]); });
  lines.push(changed.length ? 'Top-level keys that changed:' : 'No top-level key changed.');
  changed.forEach(function (k) {
    var a = before[k], b = after[k], line = '  ' + k + ': ' + describe(a) + ' -> ' + describe(b);
    if (isObj(a) && isObj(b)) {
      var sub = Array.from(new Set(Object.keys(a).concat(Object.keys(b))));
      var added = sub.filter(function (s) { return !(s in a); });
      var gone = sub.filter(function (s) { return !(s in b); });
      var diff = sub.filter(function (s) { return s in a && s in b && !same(a[s], b[s]); });
      line += ' (' + added.length + ' added, ' + gone.length + ' removed, ' + diff.length + ' changed';
      // Field names of small records (settings, today, streak); never the ids in a data map.
      if (sub.length <= 40 && PROTECTED.indexOf(k) === -1 && added.length + gone.length + diff.length) {
        line += ': ' + added.map(function (s) { return '+' + s; })
          .concat(gone.map(function (s) { return '-' + s; }), diff).join(', ');
      }
      line += ')';
    }
    // Expected here: this profile is not connected to sync, and save() drops
    // a sync record that no sync setting of this browser owns (js/store.js).
    if (k === '_sync' && b === undefined) line += ' (expected: this profile is not connected to sync)';
    lines.push(line);
  });
  var da = isObj(before.today) ? before.today.date : null, db = isObj(after.today) ? after.today.date : null;
  if (da && db && da !== db) {
    lines.push('The copy is from the study day ' + da + ' and the app started ' + db + ': `today`, the current');
    lines.push('streak, the study log and a Recall session left open can change for that reason.');
  }
  return { lines: lines, drops: drops };
}

function readCopy(file) {
  var text = fs.readFileSync(file, 'utf8'), v = JSON.parse(text);
  if (typeof v === 'string') v = JSON.parse(v);
  if (isObj(v) && !('cards' in v) && isObj(v.state)) v = v.state;
  if (!isObj(v) || !('cards' in v)) throw new Error('no study state in this file');
  return v;
}
function freePort() {
  return new Promise(function (resolve, reject) {
    var srv = net.createServer();
    srv.listen(0, '127.0.0.1', function () { var p = srv.address().port; srv.close(function () { resolve(p); }); });
    srv.on('error', reject);
  });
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
async function removeProfile(dir) {
  for (var i = 0; i < 25; i++) {
    try { execFileSync('pgrep', ['-f', dir], { stdio: 'ignore' }); } catch (e) { break; }   // none left (or no pgrep)
    await sleep(200);
  }
  for (var j = 0; j < 5 && fs.existsSync(dir); j++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* try again */ }
    await sleep(300);
  }
  return !fs.existsSync(dir);
}
function isHelper(u) { return /^https?:\/\/(127\.0\.0\.1|localhost):(4789|4790)\//.test(String(u)); }

async function main() {
  var file = process.argv[2];
  if (!file) { console.error('Usage: node tools/check-real-data-chrome.js <copy.json>'); process.exit(2); }
  var before;
  try { before = readCopy(path.resolve(file)); } catch (e) { console.error('The copy cannot be read: ' + e.message); process.exit(2); }
  var chromeBin = findChrome();
  if (!chromeBin) { console.error('Chrome not found (set CHROME_BIN).'); process.exit(2); }
  if (!fs.existsSync(path.join(ROOT, 'content', 'bank'))) {
    console.log('WARNING: content/bank is missing in ' + ROOT + '. Cards and questions from the book are absent, so the check is less faithful.');
  }
  var text = JSON.stringify(before);
  var cdpPort = await freePort();
  var profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-real-data-'));
  var chrome = spawn(chromeBin, ['--headless=new', '--remote-debugging-port=' + cdpPort,
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  var errors = [], warnings = [], helper = { sent: 0, answered: 0 }, hosts = new Set(), shown = new Set();
  var ws = null, failed = false;
  try {
    var wsUrl = null;
    for (var i = 0; i < 50 && !wsUrl; i++) {
      await sleep(200);
      try {
        var list = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json();
        var page = list.find(function (t) { return t.type === 'page'; });
        if (page && page.webSocketDebuggerUrl) wsUrl = page.webSocketDebuggerUrl;
      } catch (e) { /* not up yet */ }
    }
    if (!wsUrl) throw new Error('no CDP page target');
    ws = new WebSocket(wsUrl);
    var seq = 1, pending = new Map();
    ws.onmessage = function (m) {
      var msg = JSON.parse(m.data), p = msg.params || {};
      if (msg.method === 'Runtime.exceptionThrown') {
        var d = p.exceptionDetails || {};
        errors.push(String((d.exception && d.exception.description) || d.text || 'exception').slice(0, 300));
      }
      if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning')) {
        var t = (p.args || []).map(function (a) { return a.value !== undefined ? String(a.value) : (a.description || a.type); }).join(' ');
        (p.type === 'error' ? errors : warnings).push(('console.' + p.type + ': ' + t).slice(0, 300));
      }
      if (msg.method === 'Network.requestWillBeSent') {
        var u = p.request.url;
        if (isHelper(u)) helper.sent++;
        else if (/^https?:/.test(u)) { try { hosts.add(new URL(u).host); } catch (e) {} }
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
        var id = seq++;
        pending.set(id, { resolve: resolve, reject: reject });
        ws.send(JSON.stringify({ id: id, method: method, params: params || {} }));
      });
    };
    var ev = async function (expression) {
      var r = await send('Runtime.evaluate', { expression: expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('evaluate: ' + String(r.exceptionDetails.text || '').slice(0, 300));
      return r.result.value;
    };
    var waitFor = async function (expression, label, tries) {
      for (var t = 0; t < (tries || 150); t++) {
        try { if (await ev(expression)) return; } catch (e) { /* page mid-navigation */ }
        await sleep(100);
      }
      throw new Error('timed out waiting for ' + label);
    };
    var toasts = async function () {
      var got = await ev('Array.from(document.querySelectorAll(".toast,[class*=toast]")).filter(function (x) {' +
        ' return x.getBoundingClientRect().width > 0; }).map(function (x) { return x.innerText.trim().slice(0, 160); })');
      (got || []).forEach(function (t) { if (t) shown.add(t); });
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
    await waitFor('!!(window.PGRE && PGRE.store && PGRE.store.state && document.querySelector("#view") &&' +
      ' document.querySelector("#view").innerText.trim().length)', 'the app to start');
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
    var saved = await ev('(function () { if (!PGRE.store.save) return "no save()"; PGRE.store.save(); return "saved"; })()');
    await sleep(300);
    var afterText = await ev('localStorage.getItem(' + JSON.stringify(KEY) + ')');
    if (typeof afterText !== 'string') throw new Error('the app left no ' + KEY);
    var after = JSON.parse(afterText);

    console.log('');
    console.log('Data (' + saved + '):');
    var cmp = compare(before, after);
    cmp.lines.forEach(function (l) { console.log(l); });
    if (cmp.drops.length) failed = true;

    console.log('');
    var checks = await ev('(function () { if (!PGRE.syncMerge || !PGRE.syncMerge.check) return null;' +
      ' return { copy: PGRE.syncMerge.check(JSON.parse(' + JSON.stringify(text) + ')), after: PGRE.syncMerge.check() }; })()');
    if (!checks) console.log('Data check: this version has none.');
    else {
      var fresh = checks.after.filter(function (x) { return checks.copy.indexOf(x) === -1; });
      console.log('Data check: ' + checks.copy.length + ' problem(s) in the copy, ' + checks.after.length +
        ' after, ' + fresh.length + ' new.');
      checks.after.slice(0, 20).forEach(function (x) { console.log('  ' + String(x).slice(0, 200)); });
      if (fresh.length) failed = true;
    }

    console.log('');
    console.log('Page errors: ' + errors.length);
    errors.forEach(function (e) { console.log('  ' + e); });
    if (errors.length) failed = true;
    console.log('Warnings: ' + warnings.length);
    warnings.forEach(function (w) { console.log('  ' + w); });
    console.log('Messages the app showed: ' + shown.size);
    shown.forEach(function (t) { console.log('  ' + t); });
    console.log('Requests to the Mac helpers (4789, 4790): ' + helper.sent + ' sent and blocked, ' + helper.answered + ' answered.');
    if (helper.answered) failed = true;
    console.log('Other web hosts asked: ' + (hosts.size ? Array.from(hosts).sort().join(', ') : 'none'));
  } catch (e) {
    failed = true;
    console.log('FAILED: ' + e.message);
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    await stopChrome(chrome);
    if (!(await removeProfile(profile))) console.log('Could not delete the profile ' + profile);
  }
  console.log('');
  console.log(failed ? 'RESULT: FAILED' : 'RESULT: OK');
  process.exit(failed ? 1 : 0);
}

module.exports = { compare: compare };
if (require.main === module) main();
