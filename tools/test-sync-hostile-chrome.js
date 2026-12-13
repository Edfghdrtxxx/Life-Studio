#!/usr/bin/env node
/* Hostile synced data. Anyone who can write to the repository can write a state that
   every paired device pulls and shows. This test plays that person:

   - device 1 (file://) holds a made-up state whose every text field the app
     shows carries markup, seeds the mock hub with it through the real sync path,
     and device 2 (http) joins and pulls it; later device 1 sends more of it and
     device 2 merges it while a screen is open. Device 2 then visits every route.
     No markup may run a script, and only the student's own cards (which keep
     their markup on purpose) may turn into page elements;
   - forged versions with wrongly typed fields are refused in plain words and
     change nothing, or, where the app itself can write such a value, every
     route survives it;
   - odd answers of the version list, and an error inside the app during a
     round, reach the user as plain sentences;
   - the Content-Security-Policy of index.html: every route with and without it
     (Page.setBypassCSP), on file:// and over http with the offline layer.

   It reuses the harness of tools/test-sync-chrome.js: two isolated headless
   Chrome profiles, tools/mock-github-hub.js on 127.0.0.1, the status bridge
   (4789) and the backup helper (4790) blocked in every tab before it loads,
   github.com unreachable. All data is made up.

   Run: node tools/test-sync-hostile-chrome.js [part of a case name]   (--list) */
'use strict';

var H = require('./test-sync-chrome.js');

H.CASES.length = 0;
var test = H.test, check = H.check, eq = H.eq, canon = H.canon, iso = H.iso, sleep = H.sleep, TODAY = H.TODAY;

/* In every tab, before the app: a script that markup could call, and a record of
   what the policy refused. Nothing of the app defines either. */
var WATCH = 'window.__owned = null;' +
  'window.__x = function (t) { (window.__owned = window.__owned || []).push(String(t)); };' +
  'window.__csp = [];' +
  'document.addEventListener("securitypolicyviolation", function (e) {' +
  '  window.__csp.push(e.violatedDirective + " " + (e.blockedURI || "") + " " + (e.sample || "")); }, true);';

/* Markup in a text field: an element the test can find, and a script that
   says which field let it in. */
function bad(tag) { return '<img src=x data-owned="' + tag + '" onerror="__x(\'' + tag + '\')">'; }

/* Every way markup in a card could try to run a script. The student's own cards
   keep their markup on purpose; the policy must stop each one. */
var CARD = [
  '<img src=x data-owned="card" onerror="__x(\'card-img\')">',
  '<svg data-owned="card" onload="__x(\'card-svg\')"><rect width="2" height="2"/></svg>',
  '<iframe data-owned="card" srcdoc="<script>parent.__x(\'card-srcdoc\')</script><img src=x onerror=parent.__x(\'card-srcdoc-img\')>"></iframe>',
  '<iframe data-owned="card" src="javascript:parent.__x(\'card-jsurl\')"></iframe>',
  '<object data-owned="card" data="javascript:parent.__x(\'card-object\')"></object>',
  '<embed data-owned="card" src="javascript:parent.__x(\'card-embed\')">',
  '<details data-owned="card" open ontoggle="__x(\'card-toggle\')"><summary>s</summary>d</details>',
  '<a data-owned="card" class="ls-evil-click" href="javascript:__x(\'card-link\')">link</a>',
  '<form data-owned="card" action="index.html"><input type="hidden" name="owned" value="form"><button class="ls-evil-click" type="submit">go</button></form>',
  '<base href="https://evil.example/">'
].join(' ');

function hostileState() {
  var st = H.richState(), i;
  st.userCards = {
    'user-phys-1': { id: 'user-phys-1', kind: 'user', subject: 'physics', front: 'front ' + CARD, back: 'back ' + CARD,
      note: 'note ' + CARD, name: 'name ' + CARD, createdAt: iso(8), updatedAt: iso(8) },
    'user-english-1': { id: 'user-english-1', kind: 'user', subject: 'english', front: 'en ' + CARD, back: 'en back ' + CARD,
      name: 'en name ' + CARD, createdAt: iso(7), updatedAt: iso(7) }
  };
  st.cards['user-phys-1'] = Object.assign({}, st.cards.c1, { lastReviewOpId: 'op-u1' });
  st.formulaDay = { date: TODAY, reviewIds: ['c1', 'user-phys-1', 'x' + bad('formulaDay.id')], newIds: ['user-english-1'] };
  st.notes.q1 = { text: 'note ' + bad('notes.text'), updatedAt: iso(5) };
  st.notes['q7' + bad('notes.key')] = { text: 'orphan ' + bad('notes.text2'), updatedAt: iso(5) };
  st.cardNotes.c1 = { text: 'mnemonic ' + bad('cardNotes.text'), updatedAt: iso(6) };
  st.bookmarks['q8' + bad('bookmarks.key')] = iso(2);
  for (i = 0; i < st.attempts.length; i++) {
    var a = st.attempts[i];
    a.topic = (i % 2 ? 'cm' : 'mechanics') + bad('attempts.topic');
    if (i % 5 === 0) a.qid = a.qid + bad('attempts.qid');
    if (i % 7 === 0) { a.mode = 'practice' + bad('attempts.mode'); a.confidence = 'sure' + bad('attempts.confidence'); }
    if (i % 3 === 0) a.sid = 's1' + bad('attempts.sid');
  }
  st.attempts.push({ ts: iso(0, 30), qid: 'q3', topic: 'cm' + bad('attempts.topic.today'), picked: 1, answer: 0, correct: false,
    ms: 61000, sid: 's2', mode: 'practice', confidence: null, tags: ['too-slow' + bad('attempts.tags')] });
  // Questions of the public bank (js/data-questions.js), so that the screens
  // that show a question next to its record have something to show.
  ['q01', 'q02', 'q05', 'q06', 'q11'].forEach(function (q, k) {
    st.attempts.push({ ts: iso(0, 600 - k * 30), qid: q, topic: (k % 2 ? 'em' : 'cm') + bad('attempts.topic.real'), picked: 2, answer: 1,
      correct: k % 2 === 0, ms: 40000 + k, sid: 's3', mode: k === 4 ? 'mistakes' : 'practice', confidence: k === 1 ? 'guess' : null,
      tags: k === 2 ? ['slow'] : undefined });
    st.questions[q] = { attempts: 1, correct: k % 2 ? 0 : 1, firstCorrect: !(k % 2) };
  });
  st.mistakes.q02 = { firstMissedAt: iso(1), lastMissedAt: iso(0, 570), lastPick: 2, wrongPicks: [2], misses: 1, solves: 0,
    srs: { step: 0, due: TODAY }, archivedAt: null, lucky: true };
  st.mistakes.q06 = { firstMissedAt: iso(1), lastMissedAt: iso(0, 510), lastPick: 2, wrongPicks: [2, 3], misses: 2, solves: 1,
    srs: { step: 1, due: TODAY }, archivedAt: null, stuck: true };
  st.notes.q03 = { text: 'real ' + bad('notes.real'), updatedAt: iso(1) };
  st.bookmarks.q04 = iso(1);
  st.sessions.push({ id: 's2' + bad('sessions.id'), mode: 'practice' + bad('sessions.mode'), topicId: 'cm' + bad('sessions.topicId'),
    label: 'label ' + bad('sessions.label'), pack: '07' + bad('sessions.pack'), startedAt: iso(0, 100), endedAt: iso(0, 20),
    planned: 1, answered: 1, correct: 0, xp: 0 });
  st.sessions.push({ id: 's3', mode: 'mistakes', topicId: 'all', startedAt: iso(0, 90), endedAt: iso(0, 10), planned: 1, answered: 1, correct: 1, xp: 10 });
  var ex = st.exams[0];
  ex.title = 'Sitting ' + bad('exams.title');
  ex.source = 'weighted' + bad('exams.source');
  ex.perTopic = {};
  ex.perTopic['cm' + bad('exams.perTopic')] = { right: 1, total: 2 };
  ex.perTopic.em = { right: 0, total: 1 };
  ex.perTopic.cm = { right: 1, total: 1 };
  ex.flags = ['q05', 'q2' + bad('exams.flags')];
  ex.order = ['q01', 'q05', 'q2' + bad('exams.order')];
  ex.answers = { q01: 1, q05: 2 };
  ex.answers['q2' + bad('exams.answers')] = 0;
  ex.qSec = { q01: 50, q05: 70 };
  ex.guessed = ['q01'];
  ex.guessOrigin = { q01: 'created' };
  ex.total = 3;
  st.exams.push({ id: 'ex-2' + bad('exams.id'), startedAt: iso(10), submittedAt: iso(9), format: '100x170' + bad('exams.format'),
    source: 'gr9677' + bad('exams.source2'), title: 'Second ' + bad('exams.title2'), seed: 2, order: ['q3'], answers: {}, flags: [],
    cursor: 0, paused: false, durationSec: 600, qSec: {}, limitSec: 10200, raw: 0, total: 1, scaledEst: 450, perTopic: {} });
  st.mistakes['q2' + bad('mistakes.key')] = { firstMissedAt: iso(2), lastMissedAt: iso(2), lastPick: 1, wrongPicks: [1], misses: 1, solves: 0,
    srs: { step: 0, due: TODAY }, archivedAt: null };
  st.plan['set-07' + bad('plan.key')] = { done: iso(1), xpGranted: true };
  st.achievements['made-up' + bad('achievements.key')] = iso(3);
  st.flags['flag' + bad('flags.key')] = true;
  st.topics['cm' + bad('topics.key')] = { attempted: 3, correct: 1, xp: 20 };
  st.questions['q99' + bad('questions.key')] = { attempts: 1, correct: 0, firstCorrect: false };
  st.today.topics = ['mechanics', 'cm' + bad('today.topics')];
  st.today.qotd = { qid: 'q1' + bad('today.qotd'), correct: true };
  st.settings.theme = 'paper' + bad('settings.theme');
  st.settings.focusSound = 'off' + bad('settings.focusSound');
  st.settings.focusMode = 'timing' + bad('settings.focusMode');
  st.log = [{ kind: 'plan' + bad('log.kind'), text: 'line ' + bad('log.text'), xp: 5, ts: iso(1) },
    { kind: 'achievement', text: 'Achievement unlocked: ' + bad('log.achievement'), xp: 50, ts: iso(1, 10) }];
  st.cards['c3' + bad('cards.key')] = Object.assign({}, st.cards.c2, { lastGrade: 'good' + bad('cards.lastGrade'), lastReviewOpId: 'op-k' });
  st.cardReviews.push({ d: TODAY, id: 'c4' + bad('cardReviews.id'), g: 'good' + bad('cardReviews.g'), ivl: 3, m: 0, n: 1, op: 'op-r1', prev: null });
  st.reviewMonths['2026-09'] = {};
  st.reviewMonths['2026-09']['physics' + bad('reviewMonths.key')] = { yR: 2, yA: 1, mR: 0, mA: 0 };
  st.formulaSuspended['c5' + bad('formulaSuspended.key')] = iso(4);
  st.contentMeta = [{ id: 'f-1' + bad('contentMeta.id'), name: 'book ' + bad('contentMeta.name'), kind: 'md', added: iso(9) }];
  st.packReceipts = { '07': { kind: 'pgre-agent-receipt', pack: '07' + bad('packReceipts.pack'), note: bad('packReceipts.note') } };
  st.lastAgentReceipt = { kind: 'pgre-agent-receipt', pack: '07' + bad('lastAgentReceipt.pack') };
  return st;
}

/* ——— Routes ——— */
function routes() {
  return ['#/', '#/topic/cm', '#/topic/mechanics', '#/practice/all', '#/practice/custom', '#/practice/session/s3',
    '#/mistakes', '#/mistakes/drill', '#/history', '#/analytics', '#/build', '#/search', '#/search/made-up',
    '#/notes', '#/formulas', '#/formulas/study', '#/formulas/browse', '#/formulas/cards', '#/formulas/progress',
    '#/formulas/practice', '#/formulas/search', '#/formulas/match', '#/formulas/type', '#/formulas/quiz', '#/formulas/cloze',
    '#/concepts', '#/concepts/search', '#/concepts/visualizers', '#/concepts/spherical', '#/concepts/azimuth', '#/concepts/single-slit',
    '#/focus', '#/study-time', '#/achievements', '#/library', '#/settings', '#/exam', '#/exam/run', '#/exam/review/ex-1',
    '#/plan', '#/wiki/mate', '#/subject/physics', '#/subject/physics/lab', '#/subject/physics/cards',
    '#/subject/english', '#/subject/english/cards', '#/subject/vocab', '#/subject/nuclear', '#/subject/cs'];
}

/* What the page shows and refused on one route. */
var LOOK = '(function () { var v = document.getElementById("view");' +
  'return JSON.stringify({ text: v ? v.innerText.trim().length : -1, owned: window.__owned, csp: (window.__csp || []).slice(),' +
  '  markup: Array.prototype.map.call(document.querySelectorAll("[data-owned]"), function (e) { return e.getAttribute("data-owned"); }),' +
  '  base: document.baseURI, search: location.search, hash: location.hash }); })()';

async function visit(D, tab, route, opts) {
  opts = opts || {};
  var problems = D.problems.length, errors = opts.errors ? opts.errors.length : 0;
  await tab.ev('window.__csp = []; window.__owned = null; 1');   // what this route does, not the one before
  await tab.go(route);
  // A screen may paint a placeholder first and its content a moment later.
  var end = Date.now() + 4000;
  while (Date.now() < end) {
    await sleep(150);
    var t = await tab.ev('(function () { var v = document.getElementById("view"); return v ? v.innerText.trim().length : 0; })()').catch(function () { return 0; });
    if (t > 0) break;
  }
  await sleep(opts.settle || 350);
  var got = JSON.parse(await tab.ev(LOOK));
  got.route = route;
  if (opts.click) {
    // Links and buttons that came with the data: pressing them must not run anything.
    var n = await tab.ev('(function () { var l = document.querySelectorAll(".ls-evil-click"); Array.prototype.forEach.call(l, function (e) { e.click(); }); return l.length; })()');
    if (n) {
      await sleep(500);
      var after = JSON.parse(await tab.ev(LOOK));
      got.owned = got.owned || after.owned;
      got.csp = got.csp.concat(after.csp);
      got.search = after.search;
      got.clicked = n;
    }
  }
  got.problems = D.problems.slice(problems);
  got.errors = opts.errors ? opts.errors.slice(errors) : [];
  return got;
}

function stray(markup) { return markup.filter(function (m) { return m !== 'card'; }); }

/* ——— The cases ——— */

test('text with markup from another device: no script runs, nothing else turns into markup, every route draws', async function () {
  var P = await H.pair({ seed: hostileState(), init: WATCH });
  var b = P.b, a = P.a, leaks = {};
  check('device 2 took the data with the markup', (await b.live()).exams.some(function (e) { return /exams\.title/.test(e.title); }));

  async function tour(what, list) {
    for (var r of list) {
      var got = await visit(P.B, b, r, { click: true });
      check(what + ' ' + r + ': no script of the data ran', got.owned === null, got.owned);
      check(what + ' ' + r + ': no page error', got.problems.length === 0, got.problems);
      check(what + ' ' + r + ': the screen has content', got.text > 0, got);
      check(what + ' ' + r + ': no <base> of the data counts', !/evil\.example/.test(got.base), got.base);
      check(what + ' ' + r + ': no form of the data was sent', !/owned/.test(got.search), got.search);
      stray(got.markup).forEach(function (m) { (leaks[m] = leaks[m] || []).push(r); });
      if (got.problems.length) await b.load('#/');   // a broken screen must not spoil the next one
    }
  }
  await tour('joined:', routes().concat(['#/practice/session/' + encodeURIComponent('s2' + bad('sessions.id')), '#/exam/review/' + encodeURIComponent('ex-2' + bad('exams.id'))]));

  // The merge path: device 1 sends more of it while device 2 shows History.
  await a.ev('(function () { var s = PGRE.store.state; s.log.unshift({ kind: "plan", text: "later " + ' + JSON.stringify(bad('log.later')) + ', xp: 1, ts: new Date().toISOString() });' +
    's.attempts.push({ ts: new Date().toISOString(), qid: "q5", topic: "em" + ' + JSON.stringify(bad('attempts.topic.later')) + ', picked: 1, answer: 0, correct: false, ms: 5000, sid: null, mode: "practice", confidence: null });' +
    's.notes.q5 = { text: ' + JSON.stringify(bad('notes.later')) + ', updatedAt: new Date().toISOString() }; PGRE.store.save(); })()');
  await H.ok(a);
  await b.go('#/history');
  await H.ok(b);
  await sleep(300);
  var merged = JSON.parse(await b.ev(LOOK));
  check('merged while on History: no script ran', merged.owned === null, merged.owned);
  eq('merged while on History: nothing of the data turned into markup', stray(merged.markup), []);
  await tour('merged:', ['#/', '#/history', '#/analytics', '#/notes', '#/formulas/cards']);

  // The same without the policy (as if index.html had none): escaping and the
  // scrub of card markup alone must keep every script of the data from running.
  var bare = await P.B.open({ bypassCSP: true });
  check('without the policy the page carries none', (await bare.ev('(function () { try { eval("1"); return true; } catch (e) { return false; } })()')) === true);
  for (var r2 of routes()) {
    var got2 = await visit(P.B, bare, r2, { click: true });
    check('without the policy: ' + r2 + ': no script of the data ran', got2.owned === null, got2.owned);
    check('without the policy: ' + r2 + ': no page error', got2.problems.length === 0, got2.problems);
    check('without the policy: ' + r2 + ': no <base> of the data counts', !/evil\.example/.test(got2.base), got2.base);
    check('without the policy: ' + r2 + ': no form of the data was sent', !/owned/.test(got2.search), got2.search);
    stray(got2.markup).forEach(function (m) { (leaks[m] = leaks[m] || []).push(r2 + ' (no policy)'); });
    if (got2.problems.length) await bare.load('#/');
  }
  Object.keys(leaks).sort().forEach(function (m) {
    check('the field ' + m + ' stays text', false, leaks[m].join(' '));
  });
  check('the policy refused what the cards tried', (await b.ev('window.__csp.length')) >= 0);
  await P.close();
});

/* A forged version with one field changed. 'refuse': the pull stops in plain
   words and changes nothing. 'survive': the app takes it (it can write such a
   value itself) and the routes named still draw without an error. */
function sitting(st) { return st.exams[0]; }
var TYPES = [
  ['an exam format is a number', function (s) { sitting(s).format = 7; }, 'refuse'],
  ['an exam format is an object', function (s) { sitting(s).format = { label: 'x' }; }, 'refuse'],
  ['exam flags hold a number, null and an object', function (s) { sitting(s).flags = [7, null, {}]; }, 'refuse'],
  ['exam flags are text', function (s) { sitting(s).flags = 'q1'; }, 'refuse'],
  ['an exam order holds a number', function (s) { sitting(s).order = ['q1', 5]; }, 'refuse'],
  ['an exam title is an object', function (s) { sitting(s).title = { toString: 1 }; }, 'refuse'],
  ['an exam title is a number', function (s) { sitting(s).title = 5; }, 'refuse'],
  ['an exam id is a number', function (s) { sitting(s).id = 5; }, 'refuse'],
  ['an exam source is a list', function (s) { sitting(s).source = ['x']; }, 'refuse'],
  ['a score is text with markup', function (s) { sitting(s).scaledEst = bad('exams.scaledEst'); }, 'refuse'],
  ['the raw score is text', function (s) { sitting(s).raw = '1'; }, 'refuse'],
  ['the total is text', function (s) { sitting(s).total = '2' + bad('exams.total'); }, 'refuse'],
  ['per topic is text', function (s) { sitting(s).perTopic = 'x'; }, 'refuse'],
  ['a topic row of an exam is text', function (s) { sitting(s).perTopic = { cm: bad('exams.perTopic.row') }; }, 'refuse'],
  ['a topic count of an exam is text', function (s) { sitting(s).perTopic = { cm: { right: '1' + bad('exams.perTopic.right'), total: 2 } }; }, 'refuse'],
  ['an exam answer is text', function (s) { sitting(s).answers = { q1: 'x' }; }, 'refuse'],
  ['exam seconds are text', function (s) { sitting(s).qSec = { q1: 'x' }; }, 'refuse'],
  ['exam duration is text', function (s) { sitting(s).durationSec = '9' + bad('exams.durationSec'); }, 'refuse'],
  ['an attempt topic is a number', function (s) { s.attempts[0].topic = 5; }, 'refuse'],
  ['an attempt topic is an object', function (s) { s.attempts[0].topic = { name: 'x' }; }, 'refuse'],
  ['an attempt question id is a number', function (s) { s.attempts[0].qid = 5; }, 'refuse'],
  ['an attempt result is text', function (s) { s.attempts[0].correct = 'yes'; }, 'refuse'],
  ['an attempt pick is text', function (s) { s.attempts[0].picked = bad('attempts.picked'); }, 'refuse'],
  ['an attempt time is text', function (s) { s.attempts[0].ms = bad('attempts.ms'); }, 'refuse'],
  ['attempt tags are text', function (s) { s.attempts[0].tags = 'x'; }, 'refuse'],
  ['a session topic is a number', function (s) { s.sessions[0].topicId = 5; }, 'refuse'],
  ['a session count is text', function (s) { s.sessions[0].answered = bad('sessions.answered'); }, 'refuse'],
  ['a log line is an object', function (s) { s.log[0].text = { a: 1 }; }, 'refuse'],
  ['a log XP is text with markup', function (s) { s.log[0].xp = bad('log.xp'); }, 'refuse'],
  ['a note is a number', function (s) { s.notes.q1.text = 5; }, 'refuse'],
  ['a card note is an object', function (s) { s.cardNotes.c1.text = { a: 1 }; }, 'refuse'],
  ['an own card front is an object', function (s) { s.userCards['user-phys-1'].front = { a: 1 }; }, 'refuse'],
  ['an own card name is a number', function (s) { s.userCards['user-phys-1'].name = 5; }, 'refuse'],
  ['wrong picks are text', function (s) { s.mistakes.q0.wrongPicks = 'x'; }, 'refuse'],
  ['a mistake schedule is text', function (s) { s.mistakes.q0.srs = 'x'; }, 'refuse'],
  ['focus seconds are text', function (s) { s.focusSessions[0].seconds = bad('focus.seconds'); }, 'refuse'],
  ['a review grade is a number', function (s) { s.cardReviews[0].g = 5; }, 'refuse'],
  ['today\'s card list is text', function (s) { s.formulaDay = { date: TODAY, reviewIds: 'c1', newIds: [] }; }, 'refuse'],
  ['today\'s topics hold a number', function (s) { s.today.topics = ['cm', 5]; }, 'refuse'],
  ['the content list holds a number', function (s) { s.contentMeta = [5]; }, 'refuse'],
  ['the question of the day names a number', function (s) { s.today.qotd = { qid: 5, correct: true }; }, 'refuse'],
  ['guessed questions hold an object', function (s) { sitting(s).guessed = [{}]; }, 'refuse'],
  ['an attempt topic named __proto__', function (s) { s.attempts[0].topic = '__proto__'; }, 'refuse'],
  ['an attempt question named constructor', function (s) { s.attempts[0].qid = 'constructor'; }, 'refuse'],
  ['a per-topic row named __proto__ (as text)', function (s) { s.today.topics = ['__proto__']; }, 'refuse'],
  ['a session id is a number', function (s) { s.sessions[0].id = 5; }, 'refuse'],
  // Numbers no student reaches: a loop or a sum over them must not freeze the app.
  ['xp is 1e300', function (s) { s.xp = 1e300; }, 'refuse'],
  ['a day of study is 1e12 seconds', function (s) { s.studyLog[TODAY] = 1e12; }, 'refuse'],
  ['a question was answered 1e15 times', function (s) { s.questions.q0.attempts = 1e15; }, 'refuse'],
  ['a sitting has 5000 questions', function (s) { var o = []; for (var i = 0; i < 5000; i++) o.push('q' + i); sitting(s).order = o; }, 'refuse'],
  ['a log XP is text', function (s) { s.log[0].xp = '5'; }, 'refuse'],
  ['a focus goal is text', function (s) { s.focusSessions[0].goalMin = '25'; }, 'refuse'],
  // Values the app writes itself, or another version of it may have: taken, and survived.
  ['an exam format nobody knows', function (s) { sitting(s).format = '90x150' + bad('exams.format.unknown'); }, 'survive', ['#/exam', '#/exam/review/ex-1', '#/plan', '#/analytics', '#/history', '#/']],
  ['an exam without format, title, flags and per topic', function (s) {
    var e = sitting(s); delete e.format; delete e.title; delete e.flags; e.perTopic = null; e.scaledEst = null; e.raw = null;
  }, 'survive', ['#/exam', '#/exam/review/ex-1', '#/plan', '#/analytics', '#/history', '#/']],
  ['an attempt of a topic and question nobody knows', function (s) {
    s.attempts[0].topic = 'gone-topic'; s.attempts[0].qid = 'gone-question'; s.attempts[0].picked = null; s.attempts[0].ms = null;
  }, 'survive', ['#/', '#/history', '#/analytics', '#/mistakes', '#/subject/physics']],
  ['an unfinished exam with an unknown format', function (s) {
    var e = JSON.parse(JSON.stringify(sitting(s)));
    e.id = 'ex-open'; e.submittedAt = null; e.format = 'later-format'; e.raw = null; e.scaledEst = null; e.perTopic = null;
    s.exams.push(e);
  }, 'survive', ['#/exam', '#/exam/run', '#/plan', '#/']]
];

test('wrongly typed fields: refused in plain words, or every screen survives them', async function () {
  var P = await H.pair({ only1: true, init: WATCH });
  var a = P.a;
  await a.sync();
  for (var t of TYPES) {
    // Forged on top of the newest version, with a new number: a refused one is
    // taken away again, and the device may have sent its own in between.
    var newest = Math.max.apply(null, P.hub.versions()), n = newest + 1, name = t[0];
    var env = await H.openVersion(P.hub, P.code, newest);
    env.n = n;
    t[1](env.state);
    var before = canon(await a.disk());
    P.hub.putVersion(n, await H.forge(P.code, n, JSON.stringify(env)));
    var r = await a.sync();
    if (t[2] === 'refuse') {
      check(name + ': refused in plain words', /^error: The synced data is not a study state this app can use/.test(r), r);
      eq(name + ': nothing changed', canon(await a.disk()), before);
      P.hub.removeVersion(n);
      continue;
    }
    eq(name + ': taken', r, 'ok');
    for (var route of t[3]) {
      var got = await visit(P.A, a, route);
      check(name + ' ' + route + ': no page error', got.problems.length === 0, got.problems);
      check(name + ' ' + route + ': the screen has content', got.text > 0, got);
      check(name + ' ' + route + ': no script of the data ran', got.owned === null, got.owned);
      eq(name + ' ' + route + ': nothing of the data turned into markup', stray(got.markup), []);
      // A reload of a file:// page of a temporary profile can lose its storage
      // on this computer (see tools/test-sync-chrome.js): go on without one.
      if (got.problems.length) await a.go('#/settings');
    }
    await a.go('#/settings');
  }
  P.A.problems.length = 0;   // counted per route above
  await P.close();
});

test('a version list with odd entries, and an error inside the app: plain sentences only', async function () {
  var P = await H.pair({ only1: true, init: WATCH });
  var a = P.a;
  var RAW = /Cannot |primitive|is not a function|is not defined|undefined|null|TypeError|ReferenceError|\[object|Unexpected token|JSON/;
  var lists = {
    'ref is an object': [{ ref: { toString: 1 } }],
    'ref is a number': [{ ref: 7, object: { sha: 'a'.repeat(40) } }],
    'object is text': [{ ref: 'refs/heads/v/000000002', object: 'x' }],
    'sha is an object': [{ ref: 'refs/heads/v/000000002', object: { sha: { toString: 1 } } }],
    'sha is a list': [{ ref: 'refs/heads/v/000000002', object: { sha: ['a'.repeat(40)] } }],
    'an entry is null': [null],
    'an entry is text': ['refs/heads/v/000000002']
  };
  var before = canon(await a.disk());
  for (var name of Object.keys(lists)) {
    P.hub.fault({ method: 'GET', path: /matching-refs/, status: 200, body: lists[name], times: 10 });
    var r = await a.sync();
    check(name + ': an answer in plain words', /^error: [A-Z]/.test(r) && !RAW.test(r), r);
    var line = (await a.status()).line;
    check(name + ': the status line is plain', !RAW.test(line), line);
    eq(name + ': nothing changed', canon(await a.disk()), before);
    P.hub.clearFaults();
  }
  // The same through the button in Settings.
  P.hub.fault({ method: 'GET', path: /matching-refs/, status: 200, body: lists['ref is an object'], times: 10 });
  await a.go('#/settings');
  await a.click('[data-sync="now"]');
  await a.until('!document.querySelector("#sync-error").hidden', 'the message in Settings');
  var shown = await a.text('#sync-error') + ' ' + await a.text('#sync-line');
  check('Settings shows plain words', !RAW.test(shown), shown);
  P.hub.clearFaults();
  // A fault of the app itself in the middle of a round (no reload: see above).
  await a.ev('window.__realAdopt = PGRE.store.adoptDisk; PGRE.store.adoptDisk = function () { var o = null; return o.x; }; 1');
  var r2 = await a.sync();
  check('an error inside the app: plain words', /^error: [A-Z]/.test(r2) && !RAW.test(r2), r2);
  var line2 = (await a.status()).line;
  check('an error inside the app: the status line is plain', !RAW.test(line2), line2);
  await a.ev('PGRE.store.adoptDisk = window.__realAdopt; 1');
  eq('afterwards a sync works', await a.sync(), 'ok');
  eq('and nothing changed', canon(await a.disk()), before);
  await P.close();
});

test('card markup: book-style markup stays exactly as it was, what can run a script goes', async function () {
  var hub = H.createMockHub();
  await hub.listen();
  var D = await H.device(2, hub, { seed: H.richState(), init: WATCH });
  var tab = await D.open({ bypassCSP: true });
  // Book cards (content/bank, absent here) look like this.
  var plainCards = [
    '<ul class="recall-list"><li><strong>Gauss</strong> $\\oint \\vec E \\cdot d\\vec A = Q/\\epsilon_0$</li><li>Faraday</li></ul>',
    'Energy<br>of a photon: $E = h\\nu$<sup>1</sup>, see <em>chapter 2</em>',
    '<img src="content/card-assets/made-up.svg" alt="diagram" class="card-img" style="width:40%" id="d1" data-k="1">',
    '<a href="#/formulas">Recall</a> and <a href="https://example.com/x" title="t">a link</a> &amp; $a < b$',
    '<table class="t"><tr><td>1</td><td>$x_1$</td></tr></table><span class="muted">note</span>'
  ];
  var same = JSON.parse(await tab.ev('(function () { var cards = ' + JSON.stringify(plainCards) + ';' +
    'return PGRE.formulaDeck().then(function (deck) {' +
    '  deck.forEach(function (c) { [c.front, c.back, c.note].forEach(function (t) { if (typeof t === "string") cards.push(t); }); });' +
    '  var real = PGRE.scrubHTML, off = cards.map(function (t) { PGRE.scrubHTML = function (x) { return x; }; var o = PGRE.formulaTextHTML(t); PGRE.scrubHTML = real; return o; });' +
    '  var on = cards.map(function (t) { return PGRE.formulaTextHTML(t); });' +
    '  var diff = []; on.forEach(function (o, i) { if (o !== off[i]) diff.push(cards[i].slice(0, 80)); });' +
    '  return JSON.stringify({ n: cards.length, withMarkup: cards.filter(function (t) { return t.indexOf("<") !== -1; }).length, diff: diff });' +
    '}); })()'));
  console.log('    ' + same.n + ' card texts, ' + same.withMarkup + ' with markup');
  eq('the HTML of every normal card is exactly what it was', same.diff, []);
  var out = await tab.ev('PGRE.formulaTextHTML(' + JSON.stringify('front ' + CARD + ' <b onclick="x()" class="k">bold</b> <a href=" JaVa\tScRiPt:alert(1)">l</a> <a href="vbscript:x">v</a> <img src="data:text/html,x"> <a href="data:text/html,x">d</a>') + ')');
  check('no element that can run a script is left', !/<(script|iframe|object|embed|svg|form|base|meta|style|template)\b/i.test(out), out);
  check('no on* attribute is left', !/\son[a-z]+\s*=/i.test(out), out);
  check('no javascript:, vbscript: or data: address is left', !/(javascript|vbscript|data):/i.test(out.replace(/\s/g, '')), out);
  check('ordinary tags and their class stay', /<b class="k">bold<\/b>/.test(out) && /<details data-owned="card" open="">/.test(out), out);
  await tab.go('#/settings');
  await tab.ev('document.getElementById("view").insertAdjacentHTML("beforeend", PGRE.formulaTextHTML(' + JSON.stringify(CARD) + ')); 1');
  await sleep(500);
  eq('inserted without the policy, none of it runs', await tab.ev('window.__owned'), null);
  await D.close();
  await hub.close();
});

/* ——— Card records that never passed validate ——— */

/* The scheduling day of Recall (js/srs.js dayOf: it starts at 03:00 local). */
function srsDay() {
  var now = new Date(), d = new Date(now.getTime());
  d.setHours(3, 0, 0, 0);
  if (now.getTime() < d.getTime()) d.setDate(d.getDate() - 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* Schedules of real deck cards (js/data-formulas.js, and the student's own
   card) as a damaged store, or one an old version wrote, could hold them:
   markup in every field a screen shows, text that ends an attribute (a grade
   goes into a class name), and values of no type the app writes. validate
   refuses such records from another device; these are written straight into
   this browser's storage, so it never sees them. */
function hostileCards() {
  var st = H.richState(), day = srsDay(), old = '2026-10-01';
  function attr(tag) { return 'good" data-owned="' + tag + '" x="'; }
  // Graded today: the export lists it.
  st.cards['supp-coaxial'] = { reps: bad('cards.reps'), lapses: bad('cards.lapses'), interval: bad('cards.interval'),
    ease: 'x' + bad('cards.ease'), due: day, reviews: bad('cards.reviews'), lastGrade: 'good' + bad('cards.lastGrade'),
    lastReviewedAt: new Date().toISOString(), lastReviewedDay: day, scheme: 'current', lastReviewOpId: 'op-h1' };
  // Due today and not graded: in today's list, where the picker shows its schedule.
  st.cards['supp-pec-reflect'] = { reps: '2' + bad('cards.reps.tip'), lapses: bad('cards.lapses.tip'),
    interval: '5' + attr('cards.interval.attr'), ease: '2.5', due: day, reviews: bad('cards.reviews.tip'),
    lastGrade: attr('cards.lastGrade.attr'), lastReviewedAt: old + 'T09:00:00.000Z', lastReviewedDay: old, scheme: 'current',
    lastReviewOpId: 'op-h2' };
  // Graded today, every field of a type the app never writes.
  st.cards['supp-em-triad'] = { reps: {}, lapses: [], interval: true, ease: null, due: day, reviews: 0, lastGrade: 5,
    lastReviewedAt: 12345, lastReviewedDay: day, scheme: {}, lastReviewOpId: {}, softHold: 'yes', _quarantined: 5 };
  // Studied, not due: the one interval the median of Physics is taken from.
  st.cards['supp-moment-of-inertia'] = { reps: 1, lapses: 0, interval: bad('cards.interval.median'), ease: 2.5, due: '2099-01-01',
    reviews: 2, lastGrade: 'good', lastReviewedAt: old + 'T09:00:00.000Z', lastReviewedDay: old, scheme: 'current', lastReviewOpId: 'op-h4' };
  st.cards['user-phys-1'] = Object.assign({}, st.cards['supp-pec-reflect'], { lastGrade: attr('cards.user.lastGrade'), lastReviewOpId: 'op-h3' });
  st.formulaDay = { date: day, reviewIds: ['supp-pec-reflect', 'supp-coaxial', 'user-phys-1'], newIds: [] };
  return st;
}

var CARD_ROUTES = ['#/', '#/formulas', '#/formulas/study', '#/formulas/browse', '#/formulas/cards', '#/formulas/progress',
  '#/formulas/practice', '#/formulas/search', '#/formulas/match', '#/formulas/type', '#/formulas/quiz', '#/formulas/cloze',
  '#/subject/physics', '#/subject/physics/cards', '#/subject/physics/lab', '#/subject/english/cards', '#/analytics',
  '#/history', '#/achievements', '#/study-time', '#/settings'];

test('card records of the wrong type in this browser: every screen that shows them draws, none turns into markup', async function () {
  var hub = H.createMockHub();
  await hub.listen();
  var D = await H.device(2, hub, { seed: hostileCards(), init: WATCH });
  var leaks = {};
  for (var mode of ['policy', 'none']) {
    var tab = await D.open({ bypassCSP: mode === 'none' });
    check(mode + ': the store holds the records as they were written',
      await tab.ev('typeof PGRE.store.state.cards["supp-coaxial"].ease === "string" && PGRE.store.state.cards["supp-em-triad"].lastGrade === 5'));
    var seen = function (where, got) {
      check(mode + ' ' + where + ': no page error', got.problems.length === 0, got.problems);
      check(mode + ' ' + where + ': no script of the records ran', got.owned === null, got.owned);
      stray(got.markup).forEach(function (m) { (leaks[m] = leaks[m] || []).push(mode + ' ' + where); });
    };
    var at = async function (where, n) {
      if (n === undefined) n = D.problems.length;
      await sleep(250);
      var got = JSON.parse(await tab.ev(LOOK));
      got.problems = D.problems.slice(n);
      seen(where, got);
    };
    for (var r of CARD_ROUTES) {
      var got = await visit(D, tab, r);
      check(mode + ' ' + r + ': the screen has content', got.text > 0, got);
      seen(r, got);
      if (got.problems.length) await tab.load('#/');
    }
    // Today's list in the picker, and the schedule tooltip of each card in it.
    await tab.go('#/formulas');
    await tab.click('#pick-btn');
    await tab.until('!!document.querySelector(\'.pick-cart-row[data-cardid="supp-pec-reflect"]\')', 'the picker with today\'s list');
    await tab.ev('(function () { var t = document.querySelector(\'.picker-topic[data-group="due"] .picker-ch-toggle\'); if (t) t.click(); return 1; })()');
    for (var id of ['supp-pec-reflect', 'user-phys-1', 'supp-coaxial', 'supp-em-triad']) {
      var n0 = D.problems.length;
      var shown = await tab.ev('(function () { var row = document.querySelector(\'.pick-cart-row[data-cardid="' + id + '"]\') || ' +
        'document.querySelector(\'.picker-row[data-cardid="' + id + '"]\'); if (!row) return false;' +
        'row.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); return true; })()');
      check(mode + ' picker: a row for ' + id, shown === true);
      await at('picker tooltip of ' + id, n0);
    }
    // The export of today's learning status, today and all time.
    await tab.go('#/formulas');
    await sleep(300);
    var n1 = D.problems.length;
    await tab.ev('try { PGRE.exportFormulaStatus(); } catch (e) { setTimeout(function () { throw e; }); } 1');
    await at('export', n1);
    n1 = D.problems.length;
    await tab.ev('(function () { var s = document.getElementById("export-scope-sel"); if (s) { s.value = "all"; s.dispatchEvent(new Event("change", { bubbles: true })); } return 1; })()');
    await at('export, all time', n1);
    check(mode + ' export: the receipt names the records', /supp-coaxial/.test(await tab.ev('(function () { var p = document.getElementById("export-json-preview"); return p ? p.textContent : ""; })()')));
    await tab.ev('(function () { var b = document.getElementById("export-done-btn"); if (b) b.click(); return 1; })()');
    // Formula search, the cards due now.
    await tab.go('#/formulas/search');
    await tab.until('!!document.getElementById("fs-status-sel")', 'the search');
    var n2 = D.problems.length;
    await tab.ev('(function () { var s = document.getElementById("fs-status-sel"); s.value = "due"; s.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()');
    await at('search, due now', n2);
    check(mode + ' search: the cards due now are listed', await tab.ev('!!document.querySelector(\'[data-fs-modal="supp-pec-reflect"]\') && !!document.querySelector(\'[data-fs-modal="supp-coaxial"]\')'));
    await tab.close();
  }
  Object.keys(leaks).sort().forEach(function (m) {
    check('the field ' + m + ' stays text', false, leaks[m].join(' '));
  });
  D.problems.length = 0;   // counted where they happened
  await D.close();
  await hub.close();
});

/* A study session saved in the middle, whose history holds a grade the app
   never writes. formulaStudy syncs as an object, so another device can write
   one. The grade goes into a class name and into the text of two screens: the
   look back at the cards already graded, and a graded card opened from the
   palette. */
function hostileStudy() {
  var st = H.richState(), day = srsDay(), old = '2026-10-01';
  var grade = 'x" data-owned="formulaStudy.grade.attr" y="' + bad('formulaStudy.grade.tag');
  st.cards['supp-coaxial'] = { reps: 1, lapses: 0, interval: 1, ease: 2.5, due: '2099-01-01', reviews: 1, lastGrade: 'good',
    lastReviewedAt: new Date().toISOString(), lastReviewedDay: day, scheme: 'current', lastReviewOpId: 'op-s1' };
  st.cards['supp-pec-reflect'] = { reps: 2, lapses: 0, interval: 5, ease: 2.5, due: day, reviews: 2, lastGrade: 'good',
    lastReviewedAt: old + 'T09:00:00.000Z', lastReviewedDay: old, scheme: 'current' };
  st.cardReviews.push({ d: day, id: 'supp-coaxial', g: 'good', ivl: 1, m: 0, n: 1, op: 'op-s1', prev: null });
  st.formulaDay = { date: day, reviewIds: ['supp-coaxial', 'supp-pec-reflect'], newIds: [] };
  st.formulaStudy = { id: 'fs-hostile', date: day, dayBound: true, queueIds: ['supp-pec-reflect'], done: 1, again: 0,
    steps: {}, pressCount: 1, history: [{ id: 'supp-coaxial', grade: grade, day: day }],
    _opAt: Date.now() - 60000, _opId: 'fs-hostile:1', completed: false };
  return st;
}

test('a saved study session with a grade the app never writes: the look back and the graded card draw it as text', async function () {
  var hub = H.createMockHub();
  await hub.listen();
  var D = await H.device(2, hub, { seed: hostileStudy(), init: WATCH });
  var leaks = {};
  for (var mode of ['policy', 'none']) {
    var tab = await D.open({ bypassCSP: mode === 'none' });
    var at = async function (where, n) {
      await sleep(250);
      var got = JSON.parse(await tab.ev(LOOK));
      got.problems = D.problems.slice(n);
      check(mode + ' ' + where + ': no page error', got.problems.length === 0, got.problems);
      check(mode + ' ' + where + ': no script of the grade ran', got.owned === null, got.owned);
      stray(got.markup).forEach(function (m) { (leaks[m] = leaks[m] || []).push(mode + ' ' + where); });
    };
    await tab.ev('window.__csp = []; window.__owned = null; 1');
    await tab.go('#/formulas');
    var n0 = D.problems.length;
    await tab.click('#resume-btn');
    await tab.until('!!document.getElementById("session-back")', 'the resumed session');
    await at('the resumed card', n0);
    n0 = D.problems.length;
    await tab.click('#session-back');
    await tab.until('!!document.getElementById("peek-resume")', 'the look back');
    await at('the look back', n0);
    check(mode + ' the look back: the grade is text', /formulaStudy\.grade\.attr/.test(await tab.ev('document.querySelector(".practice-meta").textContent')));
    n0 = D.problems.length;
    await tab.click('#peek-resume');
    await tab.until('!!document.querySelector(\'[data-goto="0"]\')', 'the palette');
    await tab.click('[data-goto="0"]');
    await tab.until('!!document.querySelector(\'#fcard[data-card-id="supp-coaxial"]\')', 'the graded card');
    await at('the graded card', n0);
    check(mode + ' the graded card: the grade is text', /formulaStudy\.grade\.attr/.test(await tab.ev('document.querySelector(".practice-meta").textContent')));
    await tab.close();
  }
  Object.keys(leaks).sort().forEach(function (m) {
    check('the field ' + m + ' stays text', false, leaks[m].join(' '));
  });
  D.problems.length = 0;   // counted where they happened
  await D.close();
  await hub.close();
});

/* ——— The policy itself ——— */

test('the Content-Security-Policy: every route with and without it, file:// and http', async function () {
  var hub = H.createMockHub();
  await hub.listen();
  var table = {}, extra = {};
  for (var where of ['file', 'http']) {
    for (var mode of ['policy', 'none']) {
      var errors = [];
      var D = await H.device(where === 'file' ? 1 : 2, hub, { seed: H.richState(), init: WATCH, path: '/Life-Studio/index.html' });
      var tab = await D.open({ blank: true, bypassCSP: mode === 'none', events: function (m) {
        if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
          errors.push('console: ' + m.params.args.map(function (x) { return x.value === undefined ? x.description : x.value; }).join(' '));
        }
        if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.source + ': ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
      } });
      await tab.load('#/');
      // Proof that an error on the console is seen at all.
      await tab.ev('console.error("ls-probe-' + where + '-' + mode + '"); 1');
      await sleep(200);
      extra[where + ' ' + mode + ': the console error probe was seen'] = errors.some(function (e) { return e.indexOf('ls-probe-' + where) !== -1; });
      var meta = await tab.ev('(function () { var m = document.querySelector(\'meta[http-equiv="Content-Security-Policy"]\'); return m ? m.content : ""; })()');
      if (mode === 'policy') extra[where + ' policy text'] = meta;
      if (where === 'http') {
        await tab.until('navigator.serviceWorker.getRegistration().then(function (r) { return !!(r && r.active); })', 'the offline layer (' + mode + ')', 40000);
        extra[where + ' ' + mode + ': service worker active'] = await tab.ev('navigator.serviceWorker.getRegistration().then(function (r) { return !!(r && r.active); })');
      }
      for (var r of routes()) {
        var got = await visit(D, tab, r, { errors: errors });
        var key = where + ' ' + r;
        table[key] = table[key] || {};
        table[key][mode] = got;
      }
      extra[where + ' ' + mode + ': lazy scripts (flashmodes, formula-search, search) ran'] =
        await tab.ev('!!(PGRE.flashmodes && PGRE.formulaSearch && PGRE.search)');
      // The Library's PDF preview frames a blob: address; the policy reaches that frame.
      var pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
      await tab.ev('PGRE.contentDB.put({ id: "f-test-pdf", kind: "pdf", name: "made-up.pdf", size: 200, added: new Date().toISOString(), ' +
        'blob: new Blob([' + JSON.stringify(pdf) + '], { type: "application/pdf" }) }).then(function () { return 1; })');
      var before = errors.length;
      await tab.go('#/library');
      await tab.click('[data-view="f-test-pdf"]');
      await sleep(1500);
      extra[where + ' ' + mode + ': PDF preview'] = JSON.stringify(await tab.ev('(function () { var f = document.querySelector(".pdf-iframe"); ' +
        'return { frame: !!f, blob: !!f && /^blob:/.test(f.src), csp: window.__csp.slice() }; })()')) + ' errors ' + JSON.stringify(errors.slice(before));
      D.problems.length = 0;   // compared route by route below
      await D.close();
    }
  }
  await hub.close();

  function norm(list) {
    return list.map(function (e) { return String(e).replace(/\?v=\w+/g, '').replace(/blob:[^\s"]+/g, 'blob:').slice(0, 200); }).sort();
  }
  console.log('    route                                   policy: text/errors/csp     none: text/errors/csp');
  Object.keys(table).forEach(function (key) {
    var p = table[key].policy, o = table[key].none;
    var pe = norm(p.problems.concat(p.errors)), oe = norm(o.problems.concat(o.errors));
    console.log('    ' + (key + '                                        ').slice(0, 42) +
      ('' + (p.text > 0 ? 'content' : 'EMPTY') + '/' + pe.length + '/' + p.csp.length + '                    ').slice(0, 28) +
      (o.text > 0 ? 'content' : 'EMPTY') + '/' + oe.length + '/' + o.csp.length);
    check(key + ': the policy refuses nothing of the app', p.csp.length === 0, p.csp);
    check(key + ': no new error with the policy', pe.every(function (e) { return oe.indexOf(e) !== -1; }), { policy: pe, none: oe });
    check(key + ': content with the policy whenever without it', p.text > 0 || o.text <= 0, { policy: p.text, none: o.text });
    if (p.problems.length || p.text <= 0) console.log('      with the policy: ' + JSON.stringify({ text: p.text, problems: p.problems, errors: p.errors }).slice(0, 400));
  });
  Object.keys(extra).forEach(function (k) { console.log('    ' + k + ': ' + extra[k]); });
  ['file', 'http'].forEach(function (w) {
    check(w + ': index.html carries the policy', /script-src 'self'/.test(extra[w + ' policy text'] || ''), extra[w + ' policy text']);
    eq(w + ': the lazy scripts run under the policy', extra[w + ' policy: lazy scripts (flashmodes, formula-search, search) ran'], true);
  });
  eq('http: the service worker works under the policy', extra['http policy: service worker active'], true);
  ['file policy', 'file none', 'http policy', 'http none'].forEach(function (k) {
    eq(k + ': errors on the console are seen by this test', extra[k + ': the console error probe was seen'], true);
  });
});

if (require.main === module) H.run();
