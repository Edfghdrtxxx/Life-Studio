#!/usr/bin/env node
/* Property test of the three-way merge between devices: js/sync-merge.js and
   the rules of js/store.js _mergeFromDisk that it reuses. No browser and no
   network: both files run in a Node vm with a minimal window and localStorage.

   A run (one seed) makes two devices and a hub, the way js/sync.js uses the
   merge: a device pulls the newest version, merges it with
   merge(local, remote, base), keeps extractBase(remote) as its new base, and
   pushes when its synced part differs from that base. Between syncs both
   devices study with made-up data: answers, study time, card grades (review
   ids that do not parse, dates in 2028), notes, bookmarks, card notes, put
   away cards, cards of the student's own, settings, plan, flags,
   achievements (unlocked once) and study days. Keys are also named like members of every
   object (hasOwnProperty, toString, valueOf). The two device clocks are
   apart by up to three hours.

   Checked on every run:
   - convergence: after both devices synced twice, both hold the same synced
     part and a further round writes nothing to the hub;
   - idempotence: merging the same remote copy again changes nothing, and a
     device without changes ends with exactly the remote copy;
   - nothing is lost: a record whose newest change has no rival (every other
     change of it was known to the device that made it) ends as that change
     left it, deletions included; where a change and a deletion were made on
     the two devices at the same time, the change stands;
   - counters add each device's change once (xp, questions, topics, study
     log, timer, today, mistakes); every answer row and review row is there
     once; achievements keep the earliest time;
   - the streak is the run of study days ending at the last study day.
   Some runs give the merge a base without some counter sections (written by
   an older or newer version): there no counter may ever exceed the sum of
   the changes.

   Run: node tools/test-sync-merge.js [--runs N] [--seed S]   (a failing run
   prints its seed; --seed S runs that seed alone) */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');

function load() {
  var noStore = { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} };
  var sandbox = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout, Promise: Promise,
    localStorage: noStore,
    window: { addEventListener: function () {}, indexedDB: null, localStorage: noStore }
  };
  sandbox.window.PGRE = {};
  sandbox.PGRE = sandbox.window.PGRE;
  vm.createContext(sandbox);
  // A name looked up on the global object of a vm context is slow (every
  // Math.imul of the fingerprint would be): the files get them as locals.
  var names = 'window, PGRE, Math, Object, JSON, Array, String, Number, Date, isFinite, parseInt, RegExp';
  ['js/store.js', 'js/sync-merge.js'].forEach(function (f) {
    var src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    vm.runInContext('(function (' + names + ') {' + src + '\n})(' + names.replace('PGRE', 'window.PGRE') + ');', sandbox, { filename: f });
  });
  return sandbox.PGRE;
}

var PGRE = load();
var M = PGRE.syncMerge;

/* ——— Small helpers ——— */

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function canon(v) { return M.canon(v); }
function own(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }
function synced(st) { return canon(M.syncedPart(st)); }

var passed = 0, failedChecks = 0, failures = [];
var currentSeed = null, currentMode = '';
function check(what, ok, detail) {
  if (ok) { passed++; return true; }
  failedChecks++;
  failures.push({ seed: currentSeed, mode: currentMode, what: what, detail: detail });
  return false;
}

function rngOf(seed) {   // mulberry32
  var a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dayNum(day) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
}
function dayStr(n) { return new Date(n * 86400000).toISOString().slice(0, 10); }

/* The run of consecutive study days that ends on `last`. */
function runEndingAt(days, last) {
  if (!last) return 0;
  var have = Object.create(null);
  days.forEach(function (d) { have[d] = 1; });
  var n = 0, d = dayNum(last);
  while (have[dayStr(d)]) { n++; d--; }
  return n;
}

var TODAY = '2026-11-20';
var PROTO = ['hasOwnProperty', 'toString', 'valueOf', 'isPrototypeOf', 'toLocaleString', 'propertyIsEnumerable'];
var QIDS = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].concat(PROTO);
var CIDS = ['c1', 'c2', 'c3', 'c4', 'toString', 'valueOf', 'hasOwnProperty'];
var TOPICS = ['mechanics', 'em', 'hasOwnProperty', 'toString'];
var PLAN = ['p1', 'p2', 'p3', 'valueOf'];
var FLAGS = ['quickThinker', 'nightOwl', 'eveOfBattle'];
var ACH = ['first-light', 'made-up', 'toString'];
var SETTINGS = { theme: ['paper', 'dark', 'star-chart'], paceTargetSec: [90, 103, 120], formulaDailyTarget: [10, 20, 30],
  pageWidth: [900, 1200], recallSubject: ['all', 'physics'] };
// A review id that does not parse in base 36, as a review id may be anything
// a device wrote: an emoji, Chinese characters.
var ODD_OPS = [String.fromCodePoint(0x1F642), '复习', '卡片-一', '!'];

/* ——— The world: two devices, a hub, and what must come out ——— */

function makeWorld(seed) {
  var rng = rngOf(seed);
  var W = {
    rng: rng, seed: seed, T: Date.UTC(2026, 10, 20, 9, 0, 0), day: dayNum(TODAY) - 6,
    hub: { n: 0, state: null, vec: { A: 0, B: 0 } }, writes: 0,
    ops: {}, exp: { xp: 0, q: {}, t: {}, d: {}, ts: [0, 0], today: [0, 0], m: {}, attempts: {}, reviews: {},
      days: {}, best: 0, ach: {} },
    stripBase: false, creates: 0
  };
  W.pick = function (list) { return list[Math.floor(rng() * list.length)]; };
  W.chance = function (p) { return rng() < p; };
  // Two clocks: up to three hours apart, either way.
  var skew = Math.floor((rng() * 2 - 1) * 3 * 3600000);
  W.A = { name: 'A', offset: 0, st: null, base: null, n: 0, vec: { A: 0, B: 0 }, seq: 0 };
  W.B = { name: 'B', offset: skew, st: null, base: null, n: 0, vec: { A: 0, B: 0 }, seq: 0 };
  return W;
}

function fresh(created) {
  var st = clone(PGRE.store.defaults());
  st.created = created;
  st.today = { date: TODAY, answered: 0, correct: 0, run: 0, bestRun: 0, topics: [], planTasks: 0,
    notesVisited: false, claimed: [], examAnswered: 0, qotd: null };
  st.migrations = { ankiReset2026: '2026-07-20T00:00:00.000Z', planRebuild2026: '2026-07-20T00:00:00.000Z', easy10: '2026-07-21T00:00:00.000Z' };
  st.settings = { theme: 'paper', paceTargetSec: 103, formulaDailyTarget: 10, pageWidth: 1040, recallSubject: 'all' };
  st._rev = 1;
  st._epoch = 0;
  return st;
}

function now(W, D) { return new Date(W.T + D.offset).toISOString(); }

/* One change by device D: it knows its own earlier changes and what it took in. */
function begin(W, D) {
  W.T += 1 + Math.floor(W.rng() * 90000);
  D.seq++;
  D.vec[D.name] = D.seq;
  return { dev: D.name, seq: D.seq, know: clone(D.vec) };
}
var DEL = '<deleted>';
function record(W, op, map, key, value) {
  var list = W.ops[map] || (W.ops[map] = Object.create(null));
  (list[key] || (list[key] = [])).push({ dev: op.dev, seq: op.seq, know: op.know, value: value === undefined ? DEL : canon(value),
    pre: !!W.pre });
}
function before(a, b) { return a !== b && b.know[a.dev] >= a.seq; }

function bump(map, key, i, by) {
  if (!own(map, key)) map[key] = [0, 0, 0];
  map[key][i] += by;
}

/* ——— What a device does (the same writes as the app's own functions) ——— */

var ACTIONS = {
  answer: function (W, D, op) {
    var st = D.st, q = W.pick(QIDS), t = W.pick(TOPICS), right = W.chance(0.6), xp = right ? 10 : 2;
    st.xp += xp;
    W.exp.xp += xp;
    var rec = own(st.questions, q) ? st.questions[q] : (st.questions[q] = { attempts: 0, correct: 0, firstCorrect: right });
    rec.attempts++;
    if (right) rec.correct++;
    bump(W.exp.q, q, 0, 1);
    bump(W.exp.q, q, 1, right ? 1 : 0);
    var top = own(st.topics, t) ? st.topics[t] : (st.topics[t] = { attempted: 0, correct: 0, xp: 0 });
    top.attempted++;
    if (right) top.correct++;
    top.xp += xp;
    bump(W.exp.t, t, 0, 1);
    bump(W.exp.t, t, 1, right ? 1 : 0);
    bump(W.exp.t, t, 2, xp);
    st.today.answered++;
    if (right) st.today.correct++;
    W.exp.today[0]++;
    if (right) W.exp.today[1]++;
    var row = { ts: now(W, D), qid: q, topic: t, picked: right ? 1 : 2, answer: 1, correct: right, ms: 40000, sid: null, mode: 'practice' };
    st.attempts.push(row);
    W.exp.attempts[row.ts + '|' + q + '|' + null] = (W.exp.attempts[row.ts + '|' + q + '|' + null] || 0) + 1;
    if (!right || own(st.mistakes, q)) {
      var m = own(st.mistakes, q) ? st.mistakes[q] : (st.mistakes[q] = { firstMissedAt: now(W, D), misses: 0, solves: 0, wrongPicks: [] });
      if (right) { m.solves++; m.lastSolvedAt = now(W, D); bump(W.exp.m, q, 1, 1); }
      else { m.misses++; m.lastMissedAt = now(W, D); bump(W.exp.m, q, 0, 1); }
      bump(W.exp.m, q, 0, 0);
      m.lastTouchedAt = now(W, D);
    }
    touch(W, D);
  },
  study: function (W, D) {
    var st = D.st, sec = 30 + Math.floor(W.rng() * 900), day = dayStr(W.day);
    st.studyLog[day] = (own(st.studyLog, day) ? st.studyLog[day] : 0) + sec;
    W.exp.d[day] = (W.exp.d[day] || 0) + sec;
    st.timerStats.seconds += sec;
    st.timerStats.sessions += 1;
    W.exp.ts[0] += 1;
    W.exp.ts[1] += sec;
    touch(W, D);
  },
  grade: function (W, D, op) {
    var st = D.st, users = Object.keys(st.userCards);
    var id = users.length && W.chance(0.2) ? W.pick(users) : W.pick(CIDS);
    var prev = own(st.cards, id) ? st.cards[id] : null, g = W.pick(['again', 'good', 'easy']);
    // Every review id is unique (srs._newReviewOpId); some do not parse.
    var opId = W.chance(0.15) ? W.pick(ODD_OPS) + (W.chance(0.5) ? '-' : '') + D.name + op.seq
      : (W.T + D.offset).toString(36) + '-' + D.name + op.seq;
    var day = W.chance(0.1) ? '2028-02-29' : dayStr(W.day);
    var card = { reps: prev ? prev.reps + 1 : 1, lapses: 0, interval: g === 'again' ? 0 : 3, ease: 2.5,
      due: dayStr(W.day + 3), reviews: prev ? prev.reviews + 1 : 1, lastGrade: g, lastReviewedAt: now(W, D),
      lastReviewedDay: day, scheme: 'current', lastReviewOpId: opId };
    st.cards[id] = card;
    st.cardReviews.push({ d: day, id: id, g: g, ivl: prev ? prev.interval : 0, m: 0, n: prev ? 1 : 0, op: opId, prev: null });
    W.exp.reviews['o' + opId] = (W.exp.reviews['o' + opId] || 0) + 1;
    if (!/^user-/.test(id)) record(W, op, 'cards', id, card);
  },
  note: function (W, D, op) { keyed(W, D, op, 'notes', W.pick(QIDS), function () { return { text: 'note ' + D.name + op.seq, updatedAt: now(W, D) }; }); },
  bookmark: function (W, D, op) { keyed(W, D, op, 'bookmarks', W.pick(QIDS), function () { return now(W, D); }); },
  cardNote: function (W, D, op) { keyed(W, D, op, 'cardNotes', W.pick(CIDS), function () { return { text: 'cn ' + D.name + op.seq, updatedAt: now(W, D) }; }); },
  putAway: function (W, D, op) { keyed(W, D, op, 'formulaSuspended', W.pick(CIDS), function () { return now(W, D); }); },
  userCard: function (W, D, op) {
    var st = D.st, ids = Object.keys(st.userCards), r = W.rng();
    if (!ids.length || r < 0.45 || W.onlyCreate) {
      // userCardOps.save: the next number never used here.
      var max = 0;
      [st.userCards, st.tombstones.userCards, st.cards].forEach(function (o) {
        Object.keys(o || {}).forEach(function (k) {
          var m = /^user-phys-(\d+)$/.exec(k);
          if (m && +m[1] > max) max = +m[1];
        });
      });
      var id = 'user-phys-' + (max + 1), at = now(W, D), front = 'front ' + D.name + op.seq;
      st.userCards[id] = { id: id, kind: 'user', subject: 'physics', front: front, back: 'back ' + D.name + op.seq,
        name: front, createdAt: at, updatedAt: at };
      if (st.tombstones.userCards) delete st.tombstones.userCards[id];
      record(W, op, 'userCards', front, 'back ' + D.name + op.seq);
      return;
    }
    var pick = W.pick(ids), card = st.userCards[pick];
    if (r < 0.75) {
      card.back = 'back ' + D.name + op.seq;
      card.updatedAt = now(W, D);
      record(W, op, 'userCards', card.front, card.back);
    } else {
      delete st.userCards[pick];
      (st.tombstones.userCards || (st.tombstones.userCards = {}))[pick] = now(W, D);
      record(W, op, 'userCards', card.front, undefined);
    }
  },
  setting: function (W, D, op) {
    var k = W.pick(Object.keys(SETTINGS)), v = W.pick(SETTINGS[k]);
    D.st.settings[k] = v;
    if (k !== 'pageWidth' && k !== 'recallSubject') record(W, op, 'settings', k, v);
  },
  plan: function (W, D, op) {
    var st = D.st, p = W.pick(PLAN);
    if (own(st.plan, p)) { delete st.plan[p]; record(W, op, 'plan', p, undefined); }
    else { st.plan[p] = { done: now(W, D), xpGranted: true }; record(W, op, 'plan', p, st.plan[p]); }
  },
  flag: function (W, D, op) {
    var f = W.pick(FLAGS);
    if (D.st.flags[f] === true) return;
    D.st.flags[f] = true;
    record(W, op, 'flags', f, true);
  },
  achievement: function (W, D) {
    var a = W.pick(ACH), st = D.st, at = now(W, D);
    // Unlocked once (gamify); on two devices apart, twice with two times.
    if (own(st.achievements, a)) return;
    st.achievements[a] = at;
    if (!own(W.exp.ach, a) || at < W.exp.ach[a]) W.exp.ach[a] = at;
  },
  nextDay: function (W) { if (W.day < dayNum(TODAY)) W.day++; }
};

/* notes, bookmarks, card notes, put away cards: set, or delete with a
   deletion marker (store.tombstone); a write clears the marker (untombstone). */
function keyed(W, D, op, map, key, make) {
  var st = D.st, dead = st.tombstones[map] || (st.tombstones[map] = {});
  if (own(st[map], key) && W.chance(0.5)) {
    delete st[map][key];
    dead[key] = now(W, D);
    record(W, op, map, key, undefined);
  } else {
    st[map][key] = make();
    delete dead[key];
    record(W, op, map, key, st[map][key]);
  }
}

/* store.touchDay: days are touched in order on each device. */
function touch(W, D) {
  var st = D.st, t = dayStr(W.day);
  W.exp.days[t] = 1;
  if (st.daysActive.indexOf(t) !== -1) return;
  st.daysActive.push(t);
  var s = st.streak;
  if (s.lastDay === dayStr(dayNum(t) - 1)) s.current += 1;
  else if (s.lastDay !== t) s.current = 1;
  s.lastDay = t;
  if (s.current > s.best) s.best = s.current;
  if (s.best > W.exp.best) W.exp.best = s.best;
}

var WEIGHTS = [['answer', 6], ['study', 2], ['grade', 5], ['note', 3], ['bookmark', 3], ['cardNote', 2], ['putAway', 2],
  ['userCard', 3], ['setting', 1], ['plan', 1], ['flag', 1], ['achievement', 1], ['nextDay', 1]];
function act(W, D, only) {
  var total = 0, list = WEIGHTS.filter(function (w) { return !only || only.indexOf(w[0]) !== -1; });
  list.forEach(function (w) { total += w[1]; });
  var r = W.rng() * total, name = list[0][0];
  for (var i = 0; i < list.length; i++) { r -= list[i][1]; if (r < 0) { name = list[i][0]; break; } }
  var op = begin(W, D);
  ACTIONS[name](W, D, op);
}

/* ——— Sync, as js/sync.js does it ——— */

var COUNTERS = ['xp', 'q', 't', 'd', 'ts', 'm', 'rm', 'today'];

function sync(W, D) {
  if (W.hub.n > D.n) {
    var remote = clone(W.hub.state), base = clone(D.base);
    if (W.stripBase && W.chance(0.6)) {
      COUNTERS.forEach(function (k) { if (W.chance(0.5)) delete base[k]; });
    }
    var untouched = M.hashOf(D.st) === D.base.h;
    var next = M.merge(D.st, remote, base, {});
    var nb = M.extractBase(remote);
    var again = M.merge(next, remote, nb, {});
    check('merging the same remote copy again changes nothing', synced(again) === synced(next), diffOf(next, again));
    if (untouched) {
      check('a device without changes ends with the remote copy', synced(next) === synced(remote), diffOf(remote, next));
    }
    D.st = next;
    D.base = nb;
    D.n = W.hub.n;
    ['A', 'B'].forEach(function (k) { D.vec[k] = Math.max(D.vec[k], W.hub.vec[k]); });
  }
  if (M.hashOf(D.st) !== D.base.h) {
    var snap = clone(M.syncedPart(D.st));
    W.hub.state = snap;
    W.hub.n++;
    W.hub.vec = clone(D.vec);
    W.writes++;
    D.base = M.extractBase(snap);
    D.n = W.hub.n;
  }
}

function diffOf(a, b) {
  var x = JSON.parse(synced(a)), y = JSON.parse(synced(b)), out = [];
  (function walk(p, q, at) {
    if (out.length > 4 || canon(p) === canon(q)) return;
    if (p && q && typeof p === 'object' && typeof q === 'object') {
      Object.keys(p).concat(Object.keys(q)).filter(function (k, i, all) { return all.indexOf(k) === i; })
        .forEach(function (k) { walk(p[k], q[k], at + '/' + k); });
    } else out.push(at + ': ' + JSON.stringify(p) + ' <> ' + JSON.stringify(q));
  })(x, y, '');
  return out.join(' ; ');
}

/* ——— One run ——— */

var MODES = ['use', 'use', 'combine', 'combine-copy', 'full-into-empty'];

function runOnce(seed) {
  var W = makeWorld(seed), mode = MODES[seed % MODES.length];
  currentSeed = seed;
  currentMode = mode;
  W.stripBase = seed % 7 === 3;
  if (W.stripBase) currentMode += ', base without some counter sections';
  var A = W.A, B = W.B, i;

  // Device A studies, then starts the hub. Combine has no base: what both
  // devices did before it is decided by the clocks.
  W.pre = mode !== 'use';
  A.st = fresh('2026-07-14T08:00:00.000Z');
  var aFirst = mode === 'full-into-empty' ? 0 : 12 + Math.floor(W.rng() * 20);
  for (i = 0; i < aFirst; i++) act(W, A);
  W.hub.state = clone(M.syncedPart(A.st));
  W.hub.n = 1;
  W.hub.vec = clone(A.vec);
  A.base = M.extractBase(W.hub.state);
  A.n = 1;

  // Device B joins.
  if (mode === 'use') {
    B.st = M.replace(fresh('2026-11-19T08:00:00.000Z'), W.hub.state);
  } else {
    if (mode === 'combine-copy') {
      // A copy of the same history (a restored export) with more on it.
      B.st = clone(A.st);
      B.vec = clone(A.vec);
      B.vec.B = 0;
      // Combine has no base: only additions are certain there.
      W.onlyCreate = true;
      for (i = 0; i < 10; i++) act(W, B, ['answer', 'study', 'grade', 'userCard']);
      W.onlyCreate = false;
    } else {
      B.st = fresh(mode === 'combine' ? '2026-08-02T08:00:00.000Z' : '2026-06-01T08:00:00.000Z');
      var n = 12 + Math.floor(W.rng() * 20);
      for (i = 0; i < n; i++) act(W, B, WEIGHTS.map(function (w) { return w[0]; }).filter(function (k) { return k !== 'setting'; }));
    }
    var hub = clone(W.hub.state);
    B.st = M.merge(B.st, hub, M.combineBase(B.st, hub), { combine: true });
  }
  W.pre = false;
  B.base = M.extractBase(W.hub.state);
  B.n = W.hub.n;
  ['A', 'B'].forEach(function (k) { B.vec[k] = Math.max(B.vec[k], W.hub.vec[k]); });
  sync(W, B);

  // Both study, apart and together.
  var steps = 40 + Math.floor(W.rng() * 50);
  for (i = 0; i < steps; i++) {
    var D = W.chance(0.5) ? A : B;
    if (W.chance(0.15)) sync(W, D);
    else act(W, D);
  }

  // Settle: both sync twice; a further round writes nothing.
  sync(W, A); sync(W, B); sync(W, A); sync(W, B);
  var writes = W.writes;
  sync(W, A); sync(W, B);
  check('a further round writes nothing to the hub', W.writes === writes, (W.writes - writes) + ' writes');
  var a = A.st, b = B.st;
  if (!check('both devices hold the same', synced(a) === synced(b), diffOf(a, b))) return;
  expectations(W, a);
}

function expectations(W, st) {
  var e = W.exp, k;
  var counted = W.stripBase ? function (got, want) { return got <= want; } : function (got, want) { return got === want; };
  var word = W.stripBase ? ' is never more than the sum of the changes' : ' is the sum of the changes';
  check('xp' + word, counted(st.xp, e.xp), st.xp + ' / ' + e.xp);
  for (k in e.q) {
    var q = own(st.questions, k) ? st.questions[k] : {};
    check('questions.' + k + word, counted(q.attempts || 0, e.q[k][0]) && counted(q.correct || 0, e.q[k][1]),
      JSON.stringify(q) + ' / ' + e.q[k]);
  }
  for (k in e.t) {
    var t = own(st.topics, k) ? st.topics[k] : {};
    check('topics.' + k + word, counted(t.attempted || 0, e.t[k][0]) && counted(t.correct || 0, e.t[k][1]) &&
      counted(t.xp || 0, e.t[k][2]), JSON.stringify(t) + ' / ' + e.t[k]);
  }
  for (k in e.d) check('studyLog.' + k + word, counted(own(st.studyLog, k) ? st.studyLog[k] : 0, e.d[k]), st.studyLog[k] + ' / ' + e.d[k]);
  check('timerStats' + word, counted(st.timerStats.sessions, e.ts[0]) && counted(st.timerStats.seconds, e.ts[1]),
    JSON.stringify(st.timerStats) + ' / ' + e.ts);
  check('today' + word, counted(st.today.answered, e.today[0]) && counted(st.today.correct, e.today[1]),
    st.today.answered + ',' + st.today.correct + ' / ' + e.today);
  for (k in e.m) {
    var m = own(st.mistakes, k) ? st.mistakes[k] : {};
    check('mistakes.' + k + word, counted(m.misses || 0, e.m[k][0]) && counted(m.solves || 0, e.m[k][1]), JSON.stringify(m) + ' / ' + e.m[k]);
  }

  // Every answer row and review row once.
  var rows = Object.create(null);
  st.attempts.forEach(function (a) { var id = a.ts + '|' + a.qid + '|' + a.sid; rows[id] = (rows[id] || 0) + 1; });
  var lostRows = Object.keys(e.attempts).filter(function (id) { return rows[id] !== e.attempts[id]; });
  check('every answer row is there once', lostRows.length === 0 && Object.keys(rows).length === Object.keys(e.attempts).length,
    lostRows.slice(0, 3).join(' ; '));
  var revs = Object.create(null);
  st.cardReviews.forEach(function (r) { var id = 'o' + r.op; revs[id] = (revs[id] || 0) + 1; });
  var lostRevs = Object.keys(e.reviews).filter(function (id) { return revs[id] !== e.reviews[id]; });
  check('every review row is there once', lostRevs.length === 0 && Object.keys(revs).length === Object.keys(e.reviews).length,
    lostRevs.slice(0, 3).join(' ; '));

  // Achievements: the earliest time.
  for (k in e.ach) check('achievement ' + k + ' keeps the earliest time', st.achievements[k] === e.ach[k], st.achievements[k] + ' / ' + e.ach[k]);

  // Study days and the streak.
  var days = Object.keys(e.days).sort();
  check('every study day is there', days.every(function (d) { return st.daysActive.indexOf(d) !== -1; }), st.daysActive.join(','));
  var run = runEndingAt(st.daysActive, st.streak.lastDay);
  check('the streak is the run of study days ending at the last one', st.streak.current === run,
    'current ' + st.streak.current + ', run ' + run + ', lastDay ' + st.streak.lastDay + ', days ' + st.daysActive.slice(-8).join(','));
  check('the best streak is at least every streak there was', st.streak.best >= Math.max(e.best, st.streak.current),
    st.streak.best + ' / ' + e.best);

  // Keyed records: where the newest change has no rival, it stands.
  Object.keys(W.ops).forEach(function (map) {
    var byFront = null;
    if (map === 'userCards') {
      byFront = Object.create(null);
      Object.keys(st.userCards).forEach(function (id) { byFront[st.userCards[id].front] = st.userCards[id]; });
    }
    Object.keys(W.ops[map]).forEach(function (key) {
      var ops = W.ops[map][key];
      var top = ops.filter(function (o) { return !ops.some(function (p) { return before(o, p); }); });
      var values = top.map(function (o) { return o.value; }).filter(function (v, i, all) { return all.indexOf(v) === i; });
      var got;
      if (map === 'userCards') got = byFront[key] ? canon(byFront[key].back) : DEL;
      else got = own(st[map], key) ? canon(st[map][key]) : DEL;
      if (values.length !== 1) {
        // Changed on both devices at once: either change may stand, but a
        // change beats a deletion. Only where the two are the whole conflict:
        // a change that already lost to another change is no rival any more.
        var clean = ops.every(function (o) { return top.indexOf(o) !== -1 || top.every(function (t) { return before(o, t); }); });
        if (clean && values.indexOf(DEL) !== -1 && !top.some(function (o) { return o.pre; })) {
          check(map + ': a change beats a deletion made at the same time', got !== DEL && values.indexOf(got) !== -1,
            map + '.' + key + ': got ' + got + ' (changes: ' + ops.map(function (o) { return o.dev + o.seq + (o.value === DEL ? ' delete' : ' write'); }).join(', ') + ')');
        }
        return;
      }
      var want = values[0];
      var what = want === DEL ? ' stays deleted' : (top[0].value === ops[0].value && ops.length === 1 ? ' is kept' : ' keeps its newest change');
      check(map + what, got === want, map + '.' + key + ': got ' + got + ' want ' + want +
        ' (changes: ' + ops.map(function (o) { return o.dev + o.seq + (o.value === DEL ? ' delete' : ' write'); }).join(', ') + ')');
    });
  });
}

/* ——— Cases a person can read ——— */

function cases() {
  currentSeed = 'case';
  var st, base, out, l, r;

  // 1. A key named like a member of every object.
  currentMode = 'proto keys, full device plus empty hub, Combine';
  l = fresh('2026-07-14T08:00:00.000Z');
  PROTO.forEach(function (k, i) {
    l.bookmarks[k] = '2026-11-0' + (i + 1) + 'T10:00:00.000Z';
    l.notes[k] = { text: 'note ' + k, updatedAt: '2026-11-0' + (i + 1) + 'T10:00:00.000Z' };
    l.cardNotes[k] = { text: 'card note ' + k, updatedAt: '2026-11-0' + (i + 1) + 'T10:00:00.000Z' };
    l.formulaSuspended[k] = '2026-11-0' + (i + 1) + 'T10:00:00.000Z';
  });
  l.tombstones = { notes: { valueOf: '2026-10-01T10:00:00.000Z' } };
  delete l.notes.valueOf;
  r = fresh('2026-11-19T08:00:00.000Z');
  out = M.merge(l, r, M.combineBase(l, r), { combine: true });
  check('Combine keeps every bookmark named like hasOwnProperty, toString, valueOf',
    canon(out.bookmarks) === canon(l.bookmarks), Object.keys(out.bookmarks).join(','));
  check('Combine keeps such notes, card notes and put away cards',
    canon(out.notes) === canon(l.notes) && canon(out.cardNotes) === canon(l.cardNotes) &&
    canon(out.formulaSuspended) === canon(l.formulaSuspended), Object.keys(out.notes).join(',') + ' / ' + Object.keys(out.cardNotes).join(','));
  check('Combine keeps a deletion marker named valueOf', !!(out.tombstones.notes && own(out.tombstones.notes, 'valueOf')),
    JSON.stringify(out.tombstones));
  var again = M.merge(out, r, M.extractBase(r), {});
  check('a second merge of the same remote copy changes nothing', synced(again) === synced(out), diffOf(out, again));

  // Two tabs of one browser on main (store._mergeFromDisk alone).
  var tab = Object.create(PGRE.store);
  tab.state = fresh('2026-07-14T08:00:00.000Z');
  var disk = fresh('2026-07-14T08:00:00.000Z');
  disk.bookmarks = { toString: '2026-11-02T10:00:00.000Z', q1: '2026-11-02T10:00:00.000Z' };
  disk.achievements = { valueOf: '2026-11-02T10:00:00.000Z' };
  disk.studyLog = { toString: 60 };
  disk.reviewMonths = { valueOf: { physics: { yR: 2, yA: 1, mR: 0, mA: 0 } } };
  disk.packReceipts = { toString: { completedAt: '' } };
  disk.tombstones = { notes: { hasOwnProperty: '2026-11-02T10:00:00.000Z' } };
  tab._mergeFromDisk(clone(disk));
  var s = tab.state;
  check('two tabs: a bookmark named toString arrives', own(s.bookmarks, 'toString') && own(s.bookmarks, 'q1'), JSON.stringify(s.bookmarks));
  check('two tabs: an achievement named valueOf arrives', own(s.achievements, 'valueOf'), JSON.stringify(s.achievements));
  check('two tabs: a study day named toString counts its seconds', s.studyLog.toString === 60, String(s.studyLog.toString));
  check('two tabs: a month named valueOf arrives', own(s.reviewMonths, 'valueOf') && s.reviewMonths.valueOf.physics.yR === 2,
    JSON.stringify(s.reviewMonths));
  check('two tabs: a receipt named toString arrives', own(s.packReceipts, 'toString'), JSON.stringify(s.packReceipts));
  check('two tabs: a deletion marker named hasOwnProperty arrives',
    !!s.tombstones.notes && own(s.tombstones.notes, 'hasOwnProperty'), JSON.stringify(s.tombstones));
  check('two tabs: nothing was written onto a member of every object', ({}).toString.physics === undefined &&
    Object.prototype.valueOf.physics === undefined, 'prototype touched');

  // 2. A deletion against a record the other device did not change, whose
  // clock is ahead of the deleting device's clock.
  currentMode = 'deletion, the clocks apart';
  st = fresh('2026-07-14T08:00:00.000Z');
  st.notes.q1 = { text: 'written on the device with the fast clock', updatedAt: '2026-11-20T12:00:00.000Z' };
  st.userCards['user-phys-1'] = { id: 'user-phys-1', kind: 'user', subject: 'physics', front: 'f', back: 'b', name: 'f',
    createdAt: '2026-11-20T12:00:00.000Z', updatedAt: '2026-11-20T12:00:00.000Z' };
  st.bookmarks.q2 = '2026-11-20T12:00:00.000Z';
  base = M.extractBase(st);
  l = clone(st);   // the device with the slow clock deletes, "earlier" by its clock
  delete l.notes.q1;
  delete l.userCards['user-phys-1'];
  delete l.bookmarks.q2;
  l.tombstones = { notes: { q1: '2026-11-20T10:00:00.000Z' }, userCards: { 'user-phys-1': '2026-11-20T10:00:00.000Z' },
    bookmarks: { q2: '2026-11-20T10:00:00.000Z' } };
  r = clone(st);
  [[l, r, 'the deleting device merges'], [r, l, 'the other device merges']].forEach(function (p) {
    out = M.merge(p[0], p[1], base, {});
    check('a deleted note stays deleted (' + p[2] + ')', !own(out.notes, 'q1'), JSON.stringify(out.notes));
    check('a deleted card of the student\'s own stays deleted (' + p[2] + ')', !own(out.userCards, 'user-phys-1'), Object.keys(out.userCards).join(','));
    check('a deleted bookmark stays deleted (' + p[2] + ')', !own(out.bookmarks, 'q2'), JSON.stringify(out.bookmarks));
    check('the deletion markers are kept (' + p[2] + ')', !!out.tombstones.notes && own(out.tombstones.notes, 'q1'), JSON.stringify(out.tombstones));
  });
  // A deletion against a change since base: the change stands, whatever
  // the clocks (here the change is older by its clock).
  r = clone(st);
  r.notes.q1 = { text: 'edited since base', updatedAt: '2026-11-20T08:00:00.000Z' };
  r.bookmarks.q2 = '2026-11-20T08:00:00.000Z';
  r.userCards['user-phys-1'].back = 'edited';
  r.userCards['user-phys-1'].updatedAt = '2026-11-20T08:00:00.000Z';
  [[l, r, 'the deleting device merges'], [r, l, 'the other device merges']].forEach(function (p) {
    out = M.merge(p[0], p[1], base, {});
    check('a change beats a deletion, the clock of the change behind (' + p[2] + ')', own(out.notes, 'q1') &&
      out.notes.q1.text === 'edited since base' && own(out.bookmarks, 'q2') && own(out.userCards, 'user-phys-1') &&
      out.userCards['user-phys-1'].back === 'edited', JSON.stringify([out.notes, out.bookmarks, Object.keys(out.userCards)]));
    check('and its deletion marker goes (' + p[2] + ')', !own(get(out.tombstones, 'notes'), 'q1') &&
      !own(get(out.tombstones, 'userCards'), 'user-phys-1'), JSON.stringify(out.tombstones));
  });
  // Written again after the deletion was synced, on the device whose clock is
  // behind: the marker is in base on this side, the record new.
  var gone = clone(l);   // both devices agreed on the deletion
  var agreedBase = M.extractBase(gone);
  var again2 = clone(gone);
  again2.notes.q1 = { text: 'written again', updatedAt: '2026-11-20T09:00:00.000Z' };
  delete again2.tombstones.notes.q1;
  again2.bookmarks.q2 = '2026-11-20T09:00:00.000Z';
  delete again2.tombstones.bookmarks.q2;
  [[again2, gone, 'the writing device merges'], [gone, again2, 'the other device merges']].forEach(function (p) {
    out = M.merge(p[0], p[1], agreedBase, {});
    check('written again after a synced deletion, the clock behind: it stays (' + p[2] + ')', own(out.notes, 'q1') &&
      out.notes.q1.text === 'written again' && own(out.bookmarks, 'q2'), JSON.stringify([out.notes, out.bookmarks]));
    check('the old deletion marker does not come back from the other copy (' + p[2] + ')',
      !own(get(out.tombstones, 'notes'), 'q1') && !own(get(out.tombstones, 'bookmarks'), 'q2'), JSON.stringify(out.tombstones));
  });
  function get(o, k) { return own(o, k) ? o[k] : undefined; }

  // 3. Review rows whose ids do not parse: one order, whichever device merges.
  currentMode = 'review order';
  st = fresh('2026-07-14T08:00:00.000Z');
  st.cardReviews = [{ d: '2026-11-19', id: 'c1', g: 'good', op: 'kx1-a', n: 0, m: 0 }];
  base = M.extractBase(st);
  l = clone(st);
  r = clone(st);
  l.cardReviews.push({ d: '2026-11-20', id: 'c2', g: 'good', op: String.fromCodePoint(0x1F642) + '-a', n: 0, m: 0 },
    { d: '2028-02-29', id: 'c3', g: 'again', op: '复习', n: 0, m: 0 });
  r.cardReviews.push({ d: '2026-11-20', id: 'c4', g: 'easy', op: '卡片', n: 0, m: 0 },
    { d: '2026-11-20', id: 'c5', g: 'good', op: '!', n: 0, m: 0 });
  var one = M.merge(l, r, base, {}).cardReviews, two = M.merge(r, l, base, {}).cardReviews;
  check('review rows: the same order whichever device merges', canon(one) === canon(two),
    one.map(function (x) { return x.op; }).join(' ') + ' / ' + two.map(function (x) { return x.op; }).join(' '));
  var m1 = M.merge(l, r, base, {});
  var m2 = M.merge(m1, r, M.extractBase(r), {});
  check('review rows: a second merge keeps the order', canon(m1.cardReviews) === canon(m2.cardReviews), '');

  // 7. An achievement time changed to a later one on one device: the contract
  // keeps the earliest time (IPHONE-SYNC.md, Merge), not the changed record.
  currentMode = 'achievements';
  st = fresh('2026-07-14T08:00:00.000Z');
  st.achievements = { 'first-light': '2026-11-01T10:00:00.000Z' };
  base = M.extractBase(st);
  l = clone(st);
  l.achievements['first-light'] = '2026-11-05T10:00:00.000Z';
  out = M.merge(l, clone(st), base, {});
  check('a later time written over an unlock: the earliest time stands', out.achievements['first-light'] === '2026-11-01T10:00:00.000Z',
    out.achievements['first-light']);
  out = M.merge(clone(st), l, base, {});
  check('the same, merged on the other device', out.achievements['first-light'] === '2026-11-01T10:00:00.000Z', out.achievements['first-light']);

  // 4. A day known to one device joins the runs of both.
  currentMode = 'streak';
  st = fresh('2026-07-14T08:00:00.000Z');
  st.daysActive = ['2026-11-10'];
  st.streak = { current: 1, best: 4, lastDay: '2026-11-10' };
  base = M.extractBase(st);
  l = clone(st);
  l.daysActive.push('2026-11-12', '2026-11-14');
  l.streak = { current: 1, best: 4, lastDay: '2026-11-14' };
  r = clone(st);
  r.daysActive.push('2026-11-13');
  r.streak = { current: 1, best: 4, lastDay: '2026-11-13' };
  out = M.merge(l, r, base, {});
  check('days 12, 14 here and 13 there make a streak of 3', out.streak.current === 3 && out.streak.lastDay === '2026-11-14',
    JSON.stringify(out.streak) + ' ' + out.daysActive.join(','));
  check('the best streak is kept', out.streak.best === 4, JSON.stringify(out.streak));
  r.streak = { current: 1, best: 9, lastDay: '2026-11-13' };
  out = M.merge(r, l, base, {});
  check('the other way round too, and the higher best', out.streak.current === 3 && out.streak.best === 9, JSON.stringify(out.streak));

  // 5. A base without a counter section counts nothing twice.
  currentMode = 'base without a section';
  st = fresh('2026-07-14T08:00:00.000Z');
  st.xp = 300;
  st.questions.q1 = { attempts: 30, correct: 20, firstCorrect: true };
  st.topics.mechanics = { attempted: 30, correct: 20, xp: 300 };
  st.studyLog[TODAY] = 600;
  st.timerStats = { sessions: 3, seconds: 600 };
  st.today.answered = 30;
  st.mistakes.q1 = { misses: 10, solves: 2 };
  st.reviewMonths = { '2026-10': { physics: { yR: 5, yA: 1, mR: 0, mA: 0 } } };
  l = clone(st);
  r = clone(st);
  r.questions.q1.attempts = 31;
  r.xp = 310;
  r.questions.q9 = { attempts: 2, correct: 1, firstCorrect: false };
  l.questions.q9 = { attempts: 1, correct: 1, firstCorrect: true };
  base = M.extractBase(st);
  delete base.q.q9;   // a key missing inside a present section: new on both, adds
  COUNTERS.forEach(function (k) { delete base[k]; });
  out = M.merge(l, r, base, {});
  check('attempts 30 and 31 with no base section give 31, not 61', out.questions.q1.attempts === 31, out.questions.q1.attempts);
  check('no counter counted twice without base sections', out.xp === 310 && out.topics.mechanics.attempted === 30 &&
    out.studyLog[TODAY] === 600 && out.timerStats.seconds === 600 && out.today.answered === 30 && out.mistakes.q1.misses === 10 &&
    out.reviewMonths['2026-10'].physics.yR === 5, JSON.stringify([out.xp, out.topics.mechanics, out.studyLog[TODAY],
      out.timerStats, out.today.answered, out.mistakes.q1, out.reviewMonths]));
  base = M.extractBase(st);
  delete base.q.q9;
  out = M.merge(l, r, base, {});
  check('a key missing inside a present section is new on both sides: both add', out.questions.q9.attempts === 3, out.questions.q9);

  // 6. What validate refuses, and the words it uses: the part, the record and
  // the field, so whoever looks finds it at once.
  currentMode = 'validate';
  st = fresh('2026-07-14T08:00:00.000Z');
  st.attempts = [0, 1, 2].map(function (i) {
    return { ts: '2026-11-0' + (i + 1) + 'T08:00:00.000Z', qid: 'q' + i, topic: 'mechanics', picked: 1, answer: 1, correct: true,
      ms: 1000, sid: null, mode: 'practice', confidence: null };
  });
  st.exams = [{ id: 'e1', startedAt: '2026-11-01T08:00:00.000Z', submittedAt: '2026-11-01T10:00:00.000Z', format: '70x120', order: ['q1'] },
    { id: 'e2', startedAt: '2026-11-02T08:00:00.000Z', submittedAt: '2026-11-02T10:00:00.000Z', format: '70x120', order: ['q1'] }];
  check('a good state passes', M.validate(st) === null, M.validate(st));
  // gamify.recordAnswer pushes q.topic as it is: a question without a topic.
  var nullTopic = clone(st);
  nullTopic.today.topics = ['mechanics', null];
  check('today\'s topics may hold null (a question without a topic)', M.validate(nullTopic) === null, M.validate(nullTopic));
  nullTopic.today.topics = ['mechanics', { x: 1 }];
  check('today\'s topics: an object is still refused', /^today, field topics/.test(String(M.validate(nullTopic))), M.validate(nullTopic));
  nullTopic.today.topics = [7];
  check('today\'s topics: a number is still refused', /^today, field topics/.test(String(M.validate(nullTopic))), M.validate(nullTopic));
  var why = function (change) { var x = clone(st); change(x); return M.validate(x); };
  check('the reason names the row and the field of an answer',
    why(function (x) { x.attempts[2].correct = 'yes'; }) === 'attempts, row 2, field correct',
    why(function (x) { x.attempts[2].correct = 'yes'; }));
  check('the reason names the row and the field of an exam',
    why(function (x) { x.exams[1].format = 70; }) === 'exams, row 1, field format', why(function (x) { x.exams[1].format = 70; }));
  check('an answer without its time', why(function (x) { delete x.attempts[0].ts; }) === 'attempts, row 0, field ts',
    why(function (x) { delete x.attempts[0].ts; }));
  check('a row that is not a record', why(function (x) { x.attempts[1] = null; }) === 'attempts, row 1',
    why(function (x) { x.attempts[1] = null; }));
  check('an entry of a map names its key and field',
    why(function (x) { x.questions.q7 = { attempts: 'many' }; }) === 'questions, entry "q7", field attempts',
    why(function (x) { x.questions.q7 = { attempts: 'many' }; }));
  check('a setting of another type', why(function (x) { x.settings.paceTargetSec = 'x'; }) === 'settings, field paceTargetSec',
    why(function (x) { x.settings.paceTargetSec = 'x'; }));
  check('xp is named by itself', why(function (x) { x.xp = -1; }) === 'xp', why(function (x) { x.xp = -1; }));
  check('a long key is cut short in the reason', String(why(function (x) { x.questions[new Array(200).join('k')] = 'x'; })).length < 120);
  // check(): every problem, for an agent at the console before connecting.
  var many = clone(st);
  many.attempts[0].correct = 'no';
  many.exams[0].order = 'x';
  many._sync = { anything: true };    // never sent: not checked
  many.timer = 'device only';
  var found = typeof M.check === 'function' ? M.check(many) : null;
  check('check() lists every problem of a state', Array.isArray(found) && found.length === 2 &&
    found[0] === 'attempts, row 0, field correct' && found[1] === 'exams, row 0, field order', found);
  check('check() of a good state is an empty list', typeof M.check === 'function' && M.check(st).length === 0);

  // 7. Card records (state.cards, and the copy of a card before a grade in
  // cardReviews[].prev and reviewUndos[].prev). Every shape the app has
  // written stays accepted, or the student's own sync would stop; a field of
  // another type is refused, and the reason names the card and the field.
  currentMode = 'validate cards';
  var CUR = { reps: 2, lapses: 1, interval: 5, ease: 2.35, due: '2026-11-20', reviews: 4, lastGrade: 'good',
    lastReviewedAt: '2026-11-15T09:00:00.000Z', lastReviewedDay: '2026-11-15', scheme: 'current',
    lastReviewOpId: 'mi0abc12-x7k2p9q' };
  var HIST = {
    'a card as srs.gradeCard writes it now': CUR,
    'a card graded once (the defaults of a first grade)': { reps: 0, lapses: 0, interval: 0, ease: 2.5, due: '2026-11-15', reviews: 0 },
    'a card from before lastReviewedDay, scheme and lastReviewOpId (js/store.js defaults comment)': {
      reps: 3, lapses: 0, interval: 25, ease: 2.5, due: '2026-09-26', reviews: 3, lastGrade: 'good', lastReviewedAt: '2026-09-01T14:30:00.000Z' },
    'a card stretched by migrateEasy10 (no scheme)': { reps: 1, lapses: 0, interval: 10, ease: 2.65, due: '2026-09-20', reviews: 1,
      lastGrade: 'easy', lastReviewedDay: '2026-09-10' },
    'a legacy Mastered grade': Object.assign({}, CUR, { lastGrade: 'mastered', interval: 20 }),
    'ease at its floor and ceiling, interval 0': Object.assign({}, CUR, { ease: 1.3, interval: 0, lastGrade: 'again', reps: 0 }),
    'ease at its ceiling': Object.assign({}, CUR, { ease: 3 }),
    'a soft-pinned card (softHold)': Object.assign({}, CUR, { softHold: true }),
    'a record normalizeRecallState put in place of an unusable one': { reps: 0, lapses: 0, interval: 0, ease: 2.5,
      due: '2026-11-15', reviews: 0, _quarantined: 'unusable-record' },
    'a due date repaired from the review day': Object.assign({}, CUR, { _dueRepaired: 'from-review' }),
    'a due date repaired to today': Object.assign({}, CUR, { _dueRepaired: 'due-today' }),
    // NaN and Infinity reach the stored text as null.
    'numbers that were NaN when saved (null)': Object.assign({}, CUR, { ease: null, interval: null, reps: null, lapses: null, reviews: null }),
    'every known field null': { reps: null, lapses: null, interval: null, ease: null, due: null, reviews: null, lastGrade: null,
      lastReviewedAt: null, lastReviewedDay: null, scheme: null, lastReviewOpId: null, softHold: null, _quarantined: null, _dueRepaired: null },
    'an empty record': {},
    'fields of no known name, of any type': Object.assign({}, CUR, { step: 2, history: [1, 'x', { a: null }], last: { g: 3 }, note: 5 })
  };
  var cardState = function (rec) {
    var x = clone(st);
    x.cards = { c1: clone(CUR), 'cpgf-2.4': clone(rec) };
    x.cardReviews = [{ d: '2026-11-15', id: 'cpgf-2.4', g: 'good', ivl: 3, m: 0, n: 1, op: 'op-1', prev: clone(rec) },
      { d: '2026-11-14', id: 'c1', g: 'good', ivl: 0, m: 0, n: 0, op: 'op-0', prev: null }, { d: '2026-11-13', id: 'c1', g: 'hard', op: 'op-x' }];
    x.reviewUndos = { 'op-2': { at: '2026-11-15T10:00:00.000Z', cardId: 'cpgf-2.4', prev: clone(rec) },
      'op-3': { at: '2026-11-15T10:00:00.000Z', cardId: 'c1', prev: null } };
    return x;
  };
  Object.keys(HIST).forEach(function (name) {
    var got = M.validate(cardState(HIST[name]));
    check('accepted: ' + name, got === null, got);
    check('check() finds nothing: ' + name, M.check(cardState(HIST[name])).length === 0, M.check(cardState(HIST[name])));
  });
  var WRONG = [
    ['ease', 'x'], ['ease', '2.5'], ['ease', -0.5], ['ease', 1e10], ['ease', Infinity], ['ease', NaN], ['ease', { v: 2.5 }],
    ['reps', '3'], ['reps', -1], ['reps', 2e9], ['reps', [1]],
    ['lapses', '<img src=x>'], ['lapses', true],
    ['interval', 'x'], ['interval', -3], ['interval', {}],
    ['reviews', '4'], ['reviews', false],
    ['due', 20261120], ['due', ['2026-11-20']],
    ['lastGrade', 5], ['lastGrade', { g: 'good' }], ['lastGrade', true],
    ['lastReviewedAt', 1731661200000], ['lastReviewedDay', ['2026-11-15']],
    ['scheme', 1], ['lastReviewOpId', 5], ['lastReviewOpId', {}],
    ['softHold', 'yes'], ['softHold', 1],
    ['_quarantined', true], ['_dueRepaired', 0]
  ];
  WRONG.forEach(function (w) {
    var rec = clone(CUR), label = w[0] + ' = ' + (typeof w[1] === 'number' && !isFinite(w[1]) ? String(w[1]) : JSON.stringify(w[1]));
    rec[w[0]] = w[1];
    var x = clone(st);
    x.cards = { c1: clone(CUR), 'cpgf-2.4': rec };
    check('refused, card and field named: ' + label, M.validate(x) === 'cards, entry "cpgf-2.4", field ' + w[0], M.validate(x));
    var y = clone(st);
    y.cards = { c1: clone(CUR) };
    y.cardReviews = [{ d: '2026-11-15', id: 'cpgf-2.4', g: 'good', op: 'op-1', prev: rec }];
    check('refused in a review row\'s copy of the card: ' + label, M.validate(y) === 'cardReviews, row 0, field prev.' + w[0], M.validate(y));
    var z = clone(st);
    z.cards = { c1: clone(CUR) };
    z.reviewUndos = { 'op-9': { at: '2026-11-15T10:00:00.000Z', cardId: 'cpgf-2.4', prev: rec } };
    check('refused in an undone review\'s copy of the card: ' + label, M.validate(z) === 'reviewUndos, entry "op-9", field prev.' + w[0], M.validate(z));
  });
  ['x', 5, [], null, true].forEach(function (v) {
    var x = clone(st);
    x.cards = { c1: clone(CUR), c2: v };
    check('a card record that is not a record (' + JSON.stringify(v) + ') is refused by its id', M.validate(x) === 'cards, entry "c2"', M.validate(x));
  });
  ['x', 5, []].forEach(function (v) {
    var x = clone(st);
    x.cardReviews = [{ d: '2026-11-15', id: 'c1', g: 'good', op: 'op-1', prev: v }];
    check('a review row\'s copy of the card that is not a record (' + JSON.stringify(v) + ')', M.validate(x) === 'cardReviews, row 0, field prev', M.validate(x));
    var z = clone(st);
    z.reviewUndos = { 'op-9': { at: '2026-11-15T10:00:00.000Z', cardId: 'c1', prev: v } };
    check('an undone review\'s copy of the card that is not a record (' + JSON.stringify(v) + ')', M.validate(z) === 'reviewUndos, entry "op-9", field prev', M.validate(z));
  });
  var bad = clone(st);
  bad.cards = { c1: Object.assign(clone(CUR), { ease: 'x' }), c2: clone(CUR), c3: Object.assign(clone(CUR), { lastGrade: 7, reps: '1' }) };
  var listed = M.check(bad);
  check('check() names every card with a wrong field', canon(listed) === canon(['cards, entry "c1", field ease', 'cards, entry "c3", field reps']), listed);
}

/* ——— Run ——— */

function main() {
  var args = process.argv.slice(2), runs = 1000, only = null, i;
  for (i = 0; i < args.length; i++) {
    if (args[i] === '--runs') runs = +args[++i];
    else if (args[i] === '--seed') only = +args[++i];
  }
  var t = Date.now();
  if (only === null) cases();
  var seeds = only === null ? [] : [only];
  for (i = 1; only === null && i <= runs; i++) seeds.push(i);
  seeds.forEach(function (seed) {
    try { runOnce(seed); } catch (e) { check('the run ends without an error', false, e && e.stack); }
  });
  var bySeed = Object.create(null), byWhat = Object.create(null);
  failures.forEach(function (f) {
    (bySeed[f.seed] || (bySeed[f.seed] = [])).push(f);
    (byWhat[f.what] || (byWhat[f.what] = [])).push(f.seed);
  });
  if (failures.length) {
    console.log('Failed checks, by kind (seeds):');
    Object.keys(byWhat).forEach(function (w) {
      var s = byWhat[w].filter(function (x, j, all) { return all.indexOf(x) === j; });
      console.log('  - ' + w + ': ' + s.length + ' run(s), seeds ' + s.slice(0, 12).join(' '));
    });
    console.log('First failures:');
    Object.keys(bySeed).slice(0, 8).forEach(function (seed) {
      bySeed[seed].slice(0, 3).forEach(function (f) {
        console.log('  seed ' + f.seed + ' [' + f.mode + '] ' + f.what + (f.detail ? '  [' + String(f.detail).slice(0, 400) + ']' : ''));
      });
    });
  }
  console.log('\n' + seeds.length + ' random runs and the cases, ' + ((Date.now() - t) / 1000).toFixed(1) + ' s: ' +
    passed + ' checks passed, ' + failedChecks + ' failed' + (failures.length ? ' in ' + Object.keys(bySeed).length + ' run(s)' : ''));
  if (failedChecks) process.exitCode = 1;
}

main();
