#!/usr/bin/env node
/* The study state must fit a phone. iOS gives one site about 5 MB of
   localStorage (UTF-16: 2,621,440 characters), and the whole state is one
   value (store.save). This builds a heavy, made-up state the way the app
   writes it: 8000 review rows through PGRE.srs.gradeCard over 100 days, and
   3000 answer rows of the shape gamify.recordAnswer writes. Then it checks:
   - the state fits a phone, together with the sync record of a push under way;
   - a review row keeps `prev` (the card before the grade) only where an undo
     can still use it: on the card's latest review and on every row of today
     and yesterday (the Study undo stack goes back up to ten presses, the same
     card twice included). Undo works there, two steps back as well; where
     `prev` was dropped, undo refuses and leaves the card as it is;
   - store.load keeps one row per review (op), and two tabs and two devices
     merge the rows of one review into one row.
   It prints the sizes with and without the rule.

   Run: node tools/test-review-log-size.js
   Also a module: heavyState(opts) builds the state for
   tools/test-sync-chrome.js. */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');
var LIMIT = 2621440;          // characters an iPhone keeps for one site
var DAY = 86400000;

function rngOf(seed) {   // mulberry32
  var a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function own(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }

/* store.js, srs.js and sync-merge.js in a Node vm with a clock the caller moves. */
function app(clock, disk) {
  disk = disk || {};
  var ls = {
    getItem: function (k) { return own(disk, k) ? disk[k] : null; },
    setItem: function (k, v) { disk[k] = String(v); },
    removeItem: function (k) { delete disk[k]; }
  };
  var RealDate = Date;
  class ClockDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(clock.t); }
    static now() { return clock.t; }
  }
  var sandbox = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout, Promise: Promise, localStorage: ls,
    Date: ClockDate, Math: Math, JSON: JSON, Object: Object, Array: Array, String: String, Number: Number,
    isFinite: isFinite, parseInt: parseInt, parseFloat: parseFloat
  };
  sandbox.window = { addEventListener: function () {}, indexedDB: null, localStorage: ls, PGRE: {} };
  sandbox.PGRE = sandbox.window.PGRE;
  vm.createContext(sandbox);
  ['js/store.js', 'js/srs.js', 'js/sync-merge.js'].forEach(function (f) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
  });
  return { PGRE: sandbox.PGRE, disk: disk, clock: clock };
}

/* A heavy state. opts: reviews (8000), answers (3000), days (100), now
   (Date.now()), seed, fat: every review row carries `prev`, as the app wrote
   it before the rule. Returns { state, text, fatText, app }. */
function heavyState(opts) {
  opts = opts || {};
  var reviews = opts.reviews == null ? 8000 : opts.reviews;
  var answers = opts.answers == null ? 3000 : opts.answers;
  var days = opts.days || 100;
  var end = opts.now || Date.now();
  var clock = { t: end - days * DAY };
  var A = app(clock), P = A.PGRE, srs = P.srs, store = P.store;
  store.load();
  // One tab: there is no sibling write to take in, and reading the growing
  // text back before each grade would make the build take minutes.
  var adoptDisk = store.adoptDisk, save = store.save;
  store.adoptDisk = function () {};
  store.save = function () { return true; };
  var st = store.state, rng = rngOf(opts.seed || 7), i, d, k;
  var cards = [];
  for (i = 0; i < 300; i++) cards.push('cpgf-' + (1 + (i % 20)) + '.' + (10 + i));
  var grades = ['again', 'hard', 'good', 'good', 'good', 'good', 'easy'];
  var fatPrev = {}, perDay = Math.ceil(reviews / days), done = 0;
  var perDayA = Math.ceil(answers / days), doneA = 0, sid = '';
  var topics = ['mechanics', 'electromagnetism', 'optics-waves', 'thermo-stat', 'quantum', 'atomic', 'special-relativity', 'lab-methods'];
  for (d = 0; d < days; d++) {
    var dayEnd = end - (days - 1 - d) * DAY;
    clock.t = dayEnd - (perDay + perDayA + 2) * 60000;
    store.rollDay();
    store.touchDay();
    st.studyLog[store.today()] = 1800 + Math.floor(rng() * 3600);
    for (k = 0; k < perDay && done < reviews; k++, done++) {
      clock.t += 60000;
      var id = cards[Math.floor(rng() * cards.length)];
      var before = own(st.cards, id) ? JSON.parse(JSON.stringify(st.cards[id])) : null;
      srs.gradeCard(id, grades[Math.floor(rng() * grades.length)]);
      fatPrev[st.cardReviews[st.cardReviews.length - 1].op] = before;
    }
    for (k = 0; k < perDayA && doneA < answers; k++, doneA++) {
      clock.t += 60000;
      if (k % 20 === 0) {
        sid = 's-' + clock.t.toString(36) + '-' + Math.floor(rng() * 1e8).toString(36);
        st.sessions.push({ id: sid, mode: 'practice', topicId: topics[k % topics.length], label: 'Made-up set',
          startedAt: new Date(clock.t).toISOString(), endedAt: new Date(clock.t + 1200000).toISOString(),
          planned: 20, answered: 20, correct: 14, xp: 180 });
      }
      answer(st, rng, clock, sid, topics);
    }
  }
  st.xp = 98765;
  store.adoptDisk = adoptDisk;
  store.save = save;
  store.save();
  var text = A.disk[store.KEY], state = JSON.parse(text);
  var fat = JSON.parse(text);
  fat.cardReviews.forEach(function (row) { if (own(fatPrev, row.op)) row.prev = fatPrev[row.op]; });
  var fatText = JSON.stringify(fat);
  return { state: opts.fat ? fat : state, text: opts.fat ? fatText : text, slimText: text, fatText: fatText, app: A };
}

/* One answer row and its counters, as gamify.recordAnswer writes them. */
function answer(st, rng, clock, sid, topics) {
  var n = Math.floor(rng() * 1400), qid = (n % 3 ? 'cpg-' + (1 + n % 20) + '.' + n : 'gr' + (8677 + (n % 5) * 100) + '-' + (n % 100));
  var topic = topics[n % topics.length], right = rng() < 0.7, now = new Date(clock.t).toISOString();
  st.attempts.push({ ts: now, qid: qid, topic: topic, picked: right ? 2 : 3, answer: 2, correct: right,
    ms: 30000 + Math.floor(rng() * 90000), sid: sid, mode: 'practice', confidence: rng() < 0.2 ? 'guess' : null });
  var rec = st.questions[qid] || { attempts: 0, correct: 0, firstCorrect: false };
  rec.attempts++;
  if (right) { rec.correct++; rec.firstCorrect = true; }
  st.questions[qid] = rec;
  var t = st.topics[topic] || { attempted: 0, correct: 0, xp: 0 };
  t.attempted++;
  if (right) t.correct++;
  t.xp += right ? 10 : 2;
  st.topics[topic] = t;
  if (!right) {
    var mk = st.mistakes[qid] || (st.mistakes[qid] = { firstMissedAt: now, misses: 0, solves: 0, wrongPicks: [], archivedAt: null, srs: null });
    mk.misses++;
    mk.lastMissedAt = now;
    mk.lastPick = 3;
    if (mk.wrongPicks.indexOf(3) === -1) mk.wrongPicks.push(3);
    mk.srs = { step: 0, due: new Date(clock.t + DAY).toISOString().slice(0, 10) };
  }
}

module.exports = { heavyState: heavyState, app: app, LIMIT: LIMIT };

/* ——— The checks ——— */
if (require.main === module) {
  var passed = 0, failed = 0;
  var check = function (what, ok, detail) {
    if (ok) { passed++; console.log('  ok   ' + what); return; }
    failed++;
    console.log('  FAIL ' + what + (detail === undefined ? '' : '  [' + JSON.stringify(detail).slice(0, 400) + ']'));
  };
  var mean = function (list) { return list.length ? Math.round(list.reduce(function (a, b) { return a + b; }, 0) / list.length) : 0; };

  console.log('8000 reviews through srs.gradeCard and 3000 answers, over 100 days');
  var t0 = Date.now();
  // The afternoon of today: the last day of reviews then lies within one
  // scheduling day (it starts at 03:00), whatever the hour of the run.
  var afternoon = new Date();
  afternoon.setHours(15, 0, 0, 0);
  var H = heavyState({ now: afternoon.getTime() });
  var P = H.app.PGRE, srs = P.srs, store = P.store, M = P.syncMerge, st = store.state;
  var rows = st.cardReviews;
  var withPrev = rows.filter(function (r) { return own(r, 'prev'); });
  var fat = JSON.parse(H.fatText);
  var fatRow = mean(fat.cardReviews.map(function (r) { return JSON.stringify(r).length; }));
  var slimRow = mean(rows.filter(function (r) { return !own(r, 'prev'); }).map(function (r) { return JSON.stringify(r).length; }));
  var answerRow = mean(st.attempts.map(function (r) { return JSON.stringify(r).length; }));
  var meta = JSON.stringify(M.extractBase(st)).length;
  // A push under way holds two bases (agreed and pending) and a few ids.
  var syncRecord = 2 * meta + 2000;
  var size = H.text.length;
  console.log('    built in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s: ' + rows.length + ' review rows, ' + st.attempts.length + ' answer rows');
  console.log('    a review row with prev ' + fatRow + ' characters, without ' + slimRow + '; an answer row ' + answerRow);
  console.log('    the state as stored: ' + size + ' characters (' + withPrev.length + ' review rows keep prev)');
  console.log('    the same state with prev on every row (before the rule): ' + H.fatText.length + ' characters');
  console.log('    review log alone: ' + JSON.stringify(rows).length + ' stored, ' + JSON.stringify(fat.cardReviews).length + ' with prev on every row');
  console.log('    sync record with a push under way: about ' + syncRecord + ' characters');
  var room = LIMIT - size - syncRecord;
  console.log('    room left on a phone: ' + room + ' characters, about ' + Math.max(0, Math.floor(room / (answerRow + 1 + 16))) +
    ' more answer rows (' + (answerRow + 1 + 16) + ' characters each with their two sync fingerprints)');
  check('the state with 8000 reviews and 3000 answers fits a phone with a push under way', size + syncRecord < LIMIT,
    (size + syncRecord) + ' of ' + LIMIT);
  check('the 8000 review rows are all there', rows.length === 8000, rows.length);

  var since = srs.addDays(-1), lastRow = Object.create(null);
  rows.forEach(function (r, i) { lastRow[r.id] = i; });
  var wrong = rows.filter(function (r, i) {
    var card = st.cards[r.id], keep = r.d >= since || lastRow[r.id] === i || (card && card.lastReviewOpId === r.op);
    return keep !== own(r, 'prev');
  });
  check('prev stays on each card\'s latest row and on the rows of today and yesterday, and only there', wrong.length === 0,
    wrong.slice(0, 3));
  check('every card\'s latest row keeps prev', Object.keys(lastRow).every(function (id) { return own(rows[lastRow[id]], 'prev'); }));
  check('a second pass changes nothing', srs.slimReviewLog && srs.slimReviewLog() === false);
  // Two days later, the first load of the app drops prev from the rows that
  // are older than yesterday now, and saves that.
  var laterDisk = {};
  laterDisk[store.KEY] = H.text;
  var later = app({ t: H.app.clock.t + 2 * DAY }, laterDisk), L = later.PGRE;
  L.store.load();
  var lSince = L.srs.addDays(-1), lLast = Object.create(null), lRows = L.store.state.cardReviews;
  lRows.forEach(function (r, i) { lLast[r.id] = i; });
  var stale = lRows.filter(function (r, i) { return r.d < lSince && lLast[r.id] !== i && own(r, 'prev'); });
  var savedRows = JSON.parse(laterDisk[store.KEY]).cardReviews.filter(function (r) { return own(r, 'prev'); }).length;
  check('two days later, load drops prev from the rows now older than yesterday, and saves it',
    stale.length === 0 && savedRows < withPrev.length && savedRows === lRows.filter(function (r) { return own(r, 'prev'); }).length,
    [stale.length, savedRows, withPrev.length]);

  console.log('\nundo where prev is kept, and where it is not');
  var clock = H.app.clock, now = clock.t;
  clock.t = now - 5 * DAY;
  srs.gradeCard('undo-card', 'good');
  var r1 = st.cards['undo-card'].lastReviewOpId;
  srs.gradeCard('undo-card', 'good');
  var r1b = st.cards['undo-card'].lastReviewOpId;
  clock.t = now;
  srs.gradeCard('undo-card', 'again');
  var r2 = st.cards['undo-card'].lastReviewOpId;
  srs.gradeCard('undo-card', 'good');
  var r3 = st.cards['undo-card'].lastReviewOpId;
  function row(op) { return st.cardReviews.filter(function (r) { return r.op === op; })[0]; }
  check('an older review of the card that is not its latest drops prev', !own(row(r1), 'prev') && !own(row(r1b), 'prev'));
  check('today\'s reviews keep prev', own(row(r2), 'prev') && own(row(r3), 'prev'));
  var u3 = srs.undoReview(r3), u2 = srs.undoReview(r2);
  check('undo goes back two steps on today\'s rows', !!u3 && !!u2 && st.cards['undo-card'].lastReviewOpId === r1b, [!!u3, !!u2]);
  var cardBefore = JSON.stringify(st.cards['undo-card']), rowsBefore = st.cardReviews.length;
  var u1 = srs.undoReview(r1b);
  check('undo of a row without prev refuses and leaves the card and the log', u1 === null &&
    JSON.stringify(st.cards['undo-card']) === cardBefore && st.cardReviews.length === rowsBefore, u1);
  srs.gradeCard('first-card', 'good');
  var first = st.cards['first-card'].lastReviewOpId;
  check('undo of a first grade still removes the new schedule', !!srs.undoReview(first) && !own(st.cards, 'first-card'));

  console.log('\none row per review');
  var dupClock = { t: now }, disk = {};
  var B = app(dupClock, disk);
  var base = B.PGRE.store.defaults();
  base.migrations = { ankiReset2026: 'x', planRebuild2026: 'x', easy10: 'x' };
  var card = { reps: 1, lapses: 0, interval: 1, ease: 2.5, due: '2026-01-02', reviews: 1, lastGrade: 'good', lastReviewOpId: 'op-b' };
  base.cards = { c1: card };
  base.cardReviews = [
    { d: '2026-01-01', id: 'c1', g: 'good', ivl: 0, m: 0, n: 0, op: 'op-a', prev: null },
    { d: '2026-01-01', id: 'c1', g: 'good', ivl: 1, m: 0, n: 1, op: 'op-b', prev: card },
    { d: '2026-01-01', id: 'c1', g: 'good', ivl: 1, m: 0, n: 1, op: 'op-b' },
    { d: '2026-01-01', id: 'c1', g: 'good', ivl: 0, m: 0, n: 0, op: 'op-a' }
  ];
  disk['pgre-state-v1'] = JSON.stringify(base);
  B.PGRE.store.load();
  var loaded = B.PGRE.store.state.cardReviews;
  check('load keeps the first row of each review', loaded.length === 2 && loaded[0].op === 'op-a' && loaded[1].op === 'op-b' &&
    own(loaded[1], 'prev'), loaded);
  check('and saves it so', JSON.parse(disk['pgre-state-v1']).cardReviews.length === 2);

  var S = B.PGRE.store;
  S.state.cardReviews = [{ d: '2026-01-01', id: 'c1', g: 'good', op: 'op-b', prev: card }];
  S._mergeFromDisk({ cardReviews: [{ d: '2026-01-01', id: 'c1', g: 'good', op: 'op-b' }] });
  check('two tabs: a row with and a row without prev are one review', S.state.cardReviews.length === 1, S.state.cardReviews);
  check('two tabs: the row without prev stands', !own(S.state.cardReviews[0], 'prev'));
  S.state.cardReviews = [{ d: '2026-01-01', id: 'c1', g: 'good', op: 'op-b' }];
  S._mergeFromDisk({ cardReviews: [{ d: '2026-01-01', id: 'c1', g: 'good', op: 'op-b', prev: card }] });
  check('two tabs, the other way round: one row, without prev', S.state.cardReviews.length === 1 && !own(S.state.cardReviews[0], 'prev'),
    S.state.cardReviews);

  var BM = B.PGRE.syncMerge, lst = JSON.parse(JSON.stringify(base)), rst = JSON.parse(JSON.stringify(base));
  lst.cardReviews = [{ d: '2026-01-01', id: 'c1', g: 'good', op: 'op-b', prev: card }];
  rst.cardReviews = [{ d: '2026-01-01', id: 'c1', g: 'good', op: 'op-b' }];
  var m1 = BM.merge(lst, rst, BM.extractBase(lst)).cardReviews, m2 = BM.merge(rst, lst, BM.extractBase(rst)).cardReviews;
  check('two devices: one row, without prev, whichever device merges', m1.length === 1 && m2.length === 1 &&
    !own(m1[0], 'prev') && !own(m2[0], 'prev'), [m1, m2]);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
}
