#!/usr/bin/env node
/* End-to-end test of the sync between devices (js/sync.js, js/sync-merge.js).
   Two isolated headless Chrome profiles: device 1 opens index.html from file://
   (the Mac), device 2 from http://127.0.0.1:<port> (the phone). Both talk to
   tools/mock-github-hub.js on this machine; nothing leaves it. All study data is
   made up. The status bridge (4789) and the backup helper (4790) are blocked in
   every tab before it loads.

   Run: node tools/test-sync-chrome.js [part of a case name]   (--list: names) */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');
var os = require('os');
var net = require('net');
var zlib = require('zlib');
var { spawn } = require('child_process');
var { webcrypto } = require('crypto');
var { pathToFileURL } = require('url');
var { createMockHub } = require('./mock-github-hub.js');

var ROOT = path.resolve(__dirname, '..');
var BLOCK = ['*://127.0.0.1:4789/*', '*://localhost:4789/*', '*://127.0.0.1:4790/*', '*://localhost:4790/*', '*://*.github.com/*'];
var GUARDED = /^https?:\/\/(((127\.0\.0\.1|localhost):(4789|4790))|([a-z.]*github\.com))\//;
var MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
// Nothing happens by itself unless a case sets its own times.
var STILL = { debounce: 1e9, maxWait: 1e9, minPush: 0, hidePush: 1e9, poll: 1e9, retry: 30, timeout: 30000, lease: 3000 };
var DAY = new Date();
var TODAY = DAY.getFullYear() + '-' + String(DAY.getMonth() + 1).padStart(2, '0') + '-' + String(DAY.getDate()).padStart(2, '0');

var passed = 0, failed = [], current = '';
function check(what, ok, detail) {
  if (ok) { passed++; return; }
  failed.push(current + ': ' + what);
  console.log('  FAIL — ' + what + (detail === undefined ? '' : '  [' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) + ']'));
}
function eq(what, got, want) { check(what, canon(got) === canon(want), 'got ' + canon(got).slice(0, 280) + ' want ' + canon(want).slice(0, 280)); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
}
var DEVICE_KEYS = ['timer', '_rev', '_epoch', '_sync', 'lastFormulaReceipt'];
var DEVICE_SETTINGS = ['pageWidth', 'sidebarFolded', 'skyMotion', 'recallSubject'];
function synced(st) {
  var out = JSON.parse(JSON.stringify(st));
  DEVICE_KEYS.forEach(function (k) { delete out[k]; });
  DEVICE_SETTINGS.forEach(function (k) { delete out.settings[k]; });
  return out;
}
/* Where two states differ, for a readable failure. */
function diff(a, b, at, out) {
  out = out || [];
  if (out.length > 6 || canon(a) === canon(b)) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    Array.from(new Set(Object.keys(a).concat(Object.keys(b)))).forEach(function (k) { diff(a[k], b[k], (at || '') + '/' + k, out); });
  } else out.push(at + ': ' + JSON.stringify(a) + ' <> ' + JSON.stringify(b));
  return out;
}

/* ——— Made-up study data, rich enough to lose something ——— */
function iso(daysAgo, sec) { return new Date(Date.now() - daysAgo * 86400000 - (sec || 0) * 1000).toISOString(); }
function richState() {
  var st = {
    created: '2026-07-14T08:00:00.000Z', xp: 4321,
    questions: {}, topics: { mechanics: { attempted: 40, correct: 30, xp: 400 }, em: { attempted: 20, correct: 10, xp: 150 } },
    achievements: { 'first-light': '2026-07-14T09:00:00.000Z', 'made-up': '2026-08-01T09:00:00.000Z' },
    plan: { 'p-old': { done: '2026-08-02T10:00:00.000Z', xpGranted: true } },
    // The streak is the run of study days below that ends yesterday (store.touchDay).
    daysActive: [], streak: { current: 30, best: 30, lastDay: null },
    today: { date: TODAY, answered: 4, correct: 3, run: 2, bestRun: 3, topics: ['mechanics'], planTasks: 1, notesVisited: true, claimed: [], examAnswered: 0, qotd: null },
    flags: { quickThinker: true, matchBest: { six: 41 } }, attempts: [], sessions: [], mistakes: {}, exams: [],
    notes: { q1: { text: 'PLAINTEXT-MARKER note one', updatedAt: iso(5) }, q2: { text: 'note two', updatedAt: iso(4) } },
    bookmarks: { q3: iso(3), q4: iso(2) },
    settings: { theme: 'paper', paceTrainer: true, paceTargetSec: 103, keyboard: true, qotdTopicRotate: true, formulaDailyTarget: 10,
      newCardsPerDay: 10, recallSubject: 'physics', examDate: '2026-11-01', formulaExamCap: true, formulaReverse: false, sidebarFolded: false,
      focusSound: 'off', focusMode: 'timing', focusGoalMin: 25, dailyTargetMin: 120, pageWidth: 1240, skyMotion: 'static' },
    formulaDay: { date: TODAY, reviewIds: ['c1', 'c2'], newIds: ['c20'] }, formulaStudy: null,
    migrations: { ankiReset2026: '2026-07-20T00:00:00.000Z', planRebuild2026: '2026-07-20T00:00:00.000Z', easy10: '2026-07-21T00:00:00.000Z' },
    studyLog: {}, timer: { on: false, startedAt: null, lastCredit: null, goalMin: null, paused: false, pausedMs: 0 },
    timerStats: { sessions: 7, seconds: 9000 }, focusSessions: [], formulaSuspended: { c9: iso(9) },
    formulaCheckIn: { current: 2, best: 6, lastDay: null }, cards: {}, cardReviews: [], reviewMonths: { '2026-08': { physics: { yR: 12, yA: 3, mR: 4, mA: 1 } } },
    cardNotes: { c1: { text: 'mnemonic', updatedAt: iso(6) } },
    userCards: { 'user-phys-1': { id: 'user-phys-1', kind: 'user', subject: 'physics', front: 'made-up front', back: 'made-up back', name: 'made-up', createdAt: iso(8), updatedAt: iso(8) } },
    log: [], contentMeta: [], tombstones: { notes: { q9: iso(7) } }, lastAgentReceipt: null, packReceipts: {}, lastFormulaReceipt: null,
    _epoch: 0, _rev: 36966
  };
  var i;
  for (i = 0; i < 40; i++) {
    st.questions['q' + i] = { attempts: 2, correct: i % 2, firstCorrect: !!(i % 2) };
    st.attempts.push({ ts: iso(3, 5000 - i), qid: 'q' + i, topic: 'mechanics', picked: 1, answer: i % 2, correct: !!(i % 2), ms: 61000, sid: 's1', mode: 'practice', confidence: null });
  }
  st.sessions.push({ id: 's1', mode: 'practice', topicId: 'mechanics', startedAt: iso(3, 5100), endedAt: iso(3, 4900), planned: 40, answered: 40, correct: 20, xp: 240 });
  for (i = 0; i < 6; i++) {
    st.mistakes['q' + (i * 2)] = { firstMissedAt: iso(3), lastMissedAt: iso(3), lastPick: 1, wrongPicks: [1], misses: 2, solves: 0, srs: { step: 0, due: TODAY }, archivedAt: null };
  }
  st.exams.push({ id: 'ex-1', startedAt: iso(20), submittedAt: iso(19), format: '70x120', source: 'weighted', title: 'Made-up sitting', seed: 1,
    order: ['q1', 'q2'], answers: { q1: 1 }, flags: ['q2'], cursor: 1, paused: false, durationSec: 900, qSec: { q1: 60 }, limitSec: 7200, raw: 1, total: 2, scaledEst: 700, perTopic: {} });
  for (i = 1; i <= 25; i++) {
    st.cards['c' + i] = { reps: 2, lapses: 0, interval: 5, ease: 2.5, due: TODAY, reviews: 3, lastGrade: 'good', lastReviewedAt: iso(5, i), lastReviewedDay: '2026-08-10', scheme: 'current', lastReviewOpId: 'op' + i + '-x' };
    st.cardReviews.push({ d: '2026-08-10', id: 'c' + i, g: 'good', ivl: 3, m: 0, n: 1, op: 'op' + i + '-x', prev: null });
  }
  for (i = 1; i <= 30; i++) {
    var d = new Date(Date.now() - i * 86400000);
    var day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    st.daysActive.unshift(day);
    st.studyLog[day] = 1800 + i;
  }
  st.streak.lastDay = st.daysActive[st.daysActive.length - 1];
  st.formulaCheckIn.lastDay = st.streak.lastDay;
  st.studyLog[TODAY] = 600;
  st.log.push({ kind: 'plan', text: 'made-up log line', xp: 5, ts: iso(1) });
  st.focusSessions.push({ startedAt: iso(2), endedAt: iso(2, -1500), seconds: 1500, goalMin: 25, met: true });
  return st;
}

/* ——— Chrome ——— */
function freePort() {
  return new Promise(function (resolve, reject) {
    var srv = net.createServer();
    srv.listen(0, '127.0.0.1', function () { var p = srv.address().port; srv.close(function () { resolve(p); }); });
    srv.on('error', reject);
  });
}
function findChrome() {
  var list = [process.env.CHROME_BIN, process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  for (var i = 0; i < list.length; i++) try { fs.accessSync(list[i], fs.constants.X_OK); return list[i]; } catch (e) { /* next */ }
  return list[0];
}
var guard = { answered: 0, sent: 0 };

var LAUNCHED = [];
async function launch(label, dir) {
  var port = await freePort();
  var b = { label: label, dir: dir || fs.mkdtempSync(path.join(os.tmpdir(), 'ls-sync-' + label + '-')) };
  LAUNCHED.push(b);
  // A hidden tab keeps its speed: on a busy computer Chrome let it run once in
  // 30 s, longer than a request may take, and every round was given up.
  b.proc = spawn(findChrome(), ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + b.dir, '--no-first-run',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--host-resolver-rules=MAP github.com ~NOTFOUND, MAP *.github.com ~NOTFOUND',
    '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,UrgentPageDiscarding,SustainedPMUrgentDiscarding','--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  var url = null;
  for (var i = 0; i < 300 && !url; i++) {
    await sleep(200);
    try { url = (await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()).webSocketDebuggerUrl; } catch (e) { /* not up */ }
  }
  if (!url) throw new Error('Chrome did not start');
  var seq = 1, waiting = new Map(), on = {};
  b.ws = new WebSocket(url);
  b.ws.onmessage = function (ev) {
    var m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      var p = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
    } else if (m.sessionId && on[m.sessionId]) on[m.sessionId](m);
  };
  await new Promise(function (res, rej) { b.ws.onopen = res; b.ws.onerror = rej; });
  b.send = function (method, params, sessionId) {
    return new Promise(function (resolve, reject) {
      var id = seq++;
      var alarm = setTimeout(function () {
        waiting.delete(id);
        reject(new Error('no answer from the browser in 2 minutes: ' + method + ' ' + JSON.stringify(params || {}).slice(0, 200)));
      }, 120000);
      waiting.set(id, { resolve: function (r) { clearTimeout(alarm); resolve(r); }, reject: function (e) { clearTimeout(alarm); reject(e); } });
      b.ws.send(JSON.stringify(Object.assign({ id: id, method: method, params: params || {} }, sessionId ? { sessionId: sessionId } : {})));
    });
  };
  b.on = function (sid, fn) { on[sid] = fn; };
  b.stop = async function (keep) {
    await new Promise(function (resolve) {
      var t = setTimeout(function () { try { b.proc.kill('SIGKILL'); } catch (e) { /* gone */ } resolve(); }, 10000);
      b.proc.once('exit', function () { clearTimeout(t); resolve(); });
      b.send('Browser.close').catch(function () {});   // the way that writes its storage to disk
    });
    try { b.ws.close(); } catch (e) { /* closed */ }
    if (!keep) fs.rmSync(b.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return b;
}

var BROWSERS = {}, SERVER = null, SITE = '', marks = 0;
var URLS = { file: pathToFileURL(path.join(ROOT, 'index.html')).href };

/* What a tab sees in the browser's storage: the connection, the keys, is _sync in the state. */
var STORED = '(function () { var raw = localStorage.getItem("pgre-state-v1"); return JSON.stringify([localStorage.getItem("life-studio-sync-config-v1"), ' +
  'Object.keys(localStorage).sort(), raw ? raw.length : 0, !!raw && raw.indexOf(\'"_sync"\') !== -1]); })()';

/* One device: its own storage (a browser context) and one or more tabs. */
async function device(which, hub, opts) {
  opts = opts || {};
  var b = opts.browser || BROWSERS[which === 1 ? 'mac' : 'phone'];
  var ctx = opts.browser ? undefined : (await b.send('Target.createBrowserContext', {})).browserContextId;
  var D = { hub: hub, browser: b, ctx: ctx, url: which === 1 ? URLS.file : SITE + (opts.path || '/index.html'), tabs: [], problems: [], logs: [], dialogs: [], asked: [] };
  D.open = async function (o) {
    o = o || {};
    var target = (await b.send('Target.createTarget', Object.assign({ url: 'about:blank' }, ctx ? { browserContextId: ctx } : {}))).targetId;
    var sid = (await b.send('Target.attachToTarget', { targetId: target, flatten: true })).sessionId;
    var tab = { target: target, sid: sid };
    b.on(sid, function (m) {
      if (o.events) o.events(m);   // a test that reads more of the browser's events
      if (m.method === 'Network.requestWillBeSent' && GUARDED.test(m.params.request.url)) guard.sent++;
      if (m.method === 'Network.requestWillBeSent' && /\/repos\//.test(m.params.request.url)) D.asked.push(m.params.request.url);
      if (m.method === 'Network.responseReceived' && GUARDED.test(m.params.response.url)) guard.answered++;
      if (m.method === 'Page.javascriptDialogOpening') {
        D.dialogs.push(m.params.message);
        b.send('Page.handleJavaScriptDialog', { accept: true }, sid).catch(function () {});
      }
      if (m.method === 'Runtime.exceptionThrown') D.problems.push(JSON.stringify(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text));
      if (m.method === 'Runtime.consoleAPICalled') D.logs.push(m.params.args.map(function (a) { return a.value === undefined ? a.description : a.value; }).join(' '));
    });
    await b.send('Network.enable', {}, sid);
    await b.send('Network.setBlockedURLs', { urls: BLOCK }, sid);
    await b.send('Runtime.enable', {}, sid);
    await b.send('Page.enable', {}, sid);
    // A device in another time zone (China and Japan are an hour apart).
    if (opts.tz) await b.send('Emulation.setTimezoneOverride', { timezoneId: opts.tz }, sid);
    if (o.events) await b.send('Log.enable', {}, sid);
    // The page as if index.html had no Content-Security-Policy (a comparison run).
    if (o.bypassCSP) await b.send('Page.setBypassCSP', { enabled: true }, sid);
    var init = 'window.__LS_SYNC_API = ' + JSON.stringify(opts.noHub ? null : hub.url) + ';' +
      'window.__LS_SYNC_TIMING = ' + JSON.stringify(Object.assign({}, STILL, opts.timing || {})) + ';';
    if (opts.init) init += opts.init;
    // The passive study clock credits every click; here each second must be known.
    init += '(function () { var real = EventTarget.prototype.addEventListener; EventTarget.prototype.addEventListener = function (t, f) {' +
      'if (typeof f === "function" && (f.name === "beat" || /beat\\(\\); flush/.test(String(f)))) return; return real.apply(this, arguments); }; })();';
    if (o.deaf) init += 'window.addEventListener("storage", function (e) { e.stopImmediatePropagation(); }, true);';
    // A device whose clock is wrong by opts.clock milliseconds (a phone set by hand).
    if (opts.clock) init += '(function (off) { var Real = Date, realNow = Date.now; window.Date = class extends Real {' +
      ' constructor(...a) { if (a.length) super(...a); else super(realNow() + off); } static now() { return realNow() + off; } }; })(' + opts.clock + ');';
    if (o.noLocks) init += 'Object.defineProperty(Navigator.prototype, "locks", { get: function () { return undefined; } });';
    if (opts.seed) init += 'try { if (localStorage.getItem("pgre-state-v1") === null && !localStorage.getItem("test-seeded")) { localStorage.setItem("pgre-state-v1", ' +
      JSON.stringify(JSON.stringify(opts.seed)) + '); } } catch (e) {}';
    await b.send('Page.addScriptToEvaluateOnNewDocument', { source: init }, sid);
    tab.ev = async function (expr) {
      var r = await b.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid);
      if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text) + ' in ' + expr.slice(0, 160));
      return r.result.value;
    };
    tab.until = async function (expr, what, ms) {
      var end = Date.now() + (ms || 12000), v;
      while (Date.now() < end) {
        try { v = await tab.ev(expr); } catch (e) { v = null; }
        if (v) return v;
        await sleep(40);
      }
      check('waits for: ' + (what || expr), false, await tab.ev('JSON.stringify(PGRE.sync && PGRE.sync.status())').catch(String));
      return null;
    };
    tab.load = async function (hash) {
      await b.send('Page.navigate', { url: 'about:blank' }, sid);
      await b.send('Page.navigate', { url: D.url + (hash || '') }, sid);
      await tab.until('!!(window.PGRE && PGRE.store && PGRE.store.state && document.readyState === "complete" && document.getElementById("view").innerHTML)', 'the app to start');
      // Seen on this computer when it was short of memory: a newly loaded page of
      // a temporary profile got an empty storage, or an older one. Nothing about
      // the app can be learned from such a run: the case is begun again.
      var stored = await tab.ev('localStorage.getItem("test-mark")');
      if (D.mark && stored !== D.mark) throw Object.assign(new Error('a new page got an empty or an older storage'), { lost: [stored, D.mark] });
      await D.setMark(tab);
      await tab.until('!window.PGRE.sync || PGRE.sync.status().mode !== "checking"', 'sync to look once').catch(function () {});
      await tab.ev('PGRE.studyTime.resetBeat()');
    };
    tab.go = async function (hash) {
      await tab.ev('PGRE.studyTime.resetBeat(); location.hash = ' + JSON.stringify(hash) + '; 1');
      await sleep(120);
      await tab.ev('PGRE.studyTime.resetBeat(); 1');
    };
    tab.click = async function (sel) {
      await tab.until('!!document.querySelector(' + JSON.stringify(sel) + ') && !document.querySelector(' + JSON.stringify(sel) + ').disabled', 'button ' + sel);
      await tab.ev('PGRE.studyTime.resetBeat(); document.querySelector(' + JSON.stringify(sel) + ').click(); PGRE.studyTime.resetBeat(); 1');
    };
    tab.type = async function (sel, text) {
      await tab.until('!!document.querySelector(' + JSON.stringify(sel) + ')', 'field ' + sel);
      await tab.ev('(function () { var el = document.querySelector(' + JSON.stringify(sel) + '); el.value = ' + JSON.stringify(text) +
        '; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
    };
    tab.text = function (sel) { return tab.ev('(function () { var el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.textContent : ""; })()'); };
    /* 'ok', or what the user is told */
    tab.sync = async function () {
      var r = await tab.ev('(PGRE.studyTime.resetBeat(), PGRE.sync.syncNow().then(function () { return "ok"; }, function (e) { return "error: " + e.message; }))');
      if (/not connected/.test(r)) for (var t of D.tabs) r += ' ' + await t.ev(STORED);
      return r;
    };
    tab.status = function () { return tab.ev('PGRE.sync.status()'); };
    tab.live = async function () { return JSON.parse(await tab.ev('JSON.stringify(PGRE.store.state)')); };
    tab.disk = async function () { return JSON.parse(await tab.ev('localStorage.getItem("pgre-state-v1")')); };
    tab.copies = function () { return tab.ev('PGRE.sync.safetyCopies()'); };
    /* The connection dies and the page with it, as when a phone puts the app away. */
    tab.kill = async function () { await b.send('Page.navigate', { url: 'about:blank' }, sid); };
    tab.close = async function () {
      await b.send('Target.closeTarget', { targetId: target });
      D.tabs = D.tabs.filter(function (t) { return t !== tab; });
    };
    D.tabs.push(tab);
    if (!o.blank) await tab.load(o.hash);
    return tab;
  };
  D.setMark = function (tab) {
    D.mark = String(++marks);
    return tab.ev('localStorage.setItem("test-mark", "' + D.mark + '")');
  };
  // A context without any page of the site drops its storage: keep one open
  // that is not the app.
  if (ctx) {
    var anchor = (await b.send('Target.createTarget', { url: D.url.replace('index.html', 'js/sync-merge.js'), browserContextId: ctx })).targetId;
    var asid = (await b.send('Target.attachToTarget', { targetId: anchor, flatten: true })).sessionId;
    await b.send('Runtime.evaluate', { expression: 'localStorage.length' }, asid);
  }
  D.close = async function () {
    if (ctx) await b.send('Target.disposeBrowserContext', { browserContextId: ctx }).catch(function () {});
    check('no page error on device ' + which, D.problems.length === 0, D.problems);
  };
  return D;
}

/* Settings > Data, the way the user does it. */
async function connectFirst(tab, hub, opts) {
  opts = opts || {};
  await tab.go('#/settings');
  await tab.type('#sync-owner', hub.owner);
  await tab.type('#sync-repo', hub.repo);
  await tab.type('#sync-token', opts.token || hub.token);
  await tab.click('[data-sync="connect"]');
}
async function pairingCode(tab) {
  await tab.go('#/settings');
  await tab.click('[data-sync="show"]');
  await tab.until('!!document.querySelector("#sync-code-out") && document.querySelector("#sync-code-out").value', 'the pairing code');
  return tab.ev('document.querySelector("#sync-code-out").value');
}
async function pasteCode(tab, code) {
  await tab.go('#/settings');
  await tab.type('#sync-code', code);
  await tab.click('[data-sync="pair"]');
}
async function ok(tab) { eq('a sync in between works', await tab.sync(), 'ok'); }
async function idle(tab) { await tab.until('PGRE.sync.status().working === ""', 'sync to finish'); }

/* Device 1 (rich data) seeds the hub, device 2 (fresh) joins. */
async function pair(opts) {
  opts = opts || {};
  var hub = createMockHub(opts.hub);
  await hub.listen();
  var P = { hub: hub };
  P.A = await device(1, hub, { seed: opts.seed || richState(), timing: opts.timing, init: opts.init, clock: opts.clock1, tz: opts.tz1 });
  P.a = await P.A.open();
  await connectFirst(P.a, hub);
  await P.a.click('[data-sync="seed"]');
  await P.a.until('PGRE.sync.status().mode === "on" && PGRE.store.state._sync && PGRE.store.state._sync.n === 1', 'device 1 to seed the hub');
  await idle(P.a);
  P.code = await pairingCode(P.a);
  if (!opts.only1) {
    P.B = await device(2, hub, { timing: opts.timing, init: (opts.init || '') + (opts.init2 || ''), clock: opts.clock2, tz: opts.tz2 });
    P.b = await P.B.open();
    await pasteCode(P.b, P.code);
    await P.b.click('[data-sync="use"]');
    await P.b.until('PGRE.sync.status().mode === "on"', 'device 2 to join');
    await idle(P.b);
    await P.b.go('#/');
  }
  await P.a.go('#/');
  if (!opts.timing && !opts.moreVersions) eq('pairing made exactly one version', hub.versions(), [1]);
  P.close = async function () { await P.A.close(); if (P.B) await P.B.close(); await hub.close(); };
  return P;
}

/* Sync in turn, then demand: equal, and a further round writes nothing. */
async function settled(P, what) {
  for (var i = 0; i < 2; i++) {
    var ra = await P.a.sync(), rb = await P.b.sync();
    if (ra !== 'ok' || rb !== 'ok') check((what || '') + ' rounds work', false, ra + ' / ' + rb);
  }
  var before = P.hub.writes();
  await P.a.sync();
  await ok(P.b);
  await P.a.sync();
  eq((what || '') + ' — a further round writes nothing to the hub', P.hub.writes() - before, 0);
  eq((what || '') + ' — both devices are still joined', [(await P.a.status()).mode, (await P.b.status()).mode], ['on', 'on']);
  var a = synced(await P.a.live()), b = synced(await P.b.live());
  check((what || '') + ' — both devices hold the same', canon(a) === canon(b), diff(a, b).join(' ; '));
  eq((what || '') + ' — device 1: disk equals memory', synced(await P.a.disk()), a);
  eq((what || '') + ' — device 2: disk equals memory', synced(await P.b.disk()), b);
  return a;
}

/* What the key in a pairing code opens, for looking inside and for forging. */
async function keyOf(code) {
  var got = JSON.parse(Buffer.from(code.split('.')[1], 'base64url').toString());
  return webcrypto.subtle.importKey('raw', Buffer.from(got[3], 'base64url'), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
function aad(n) { return Buffer.from('life-studio-sync:v1:' + n); }
async function openVersion(hub, code, n) {
  var bytes = hub.bytes(n);
  if (hub.fileName(n) === 'state.json') return JSON.parse(bytes.toString('utf8'));
  var plain = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: aad(n) }, await keyOf(code), bytes.subarray(12));
  return JSON.parse(zlib.gunzipSync(Buffer.from(plain)).toString());
}
/* A version as a device sends it: plain. LS_SEALED=1 makes every forged
   version a sealed one, as builds before format 2 wrote them, so that the
   whole suite also reads those. */
async function forge(code, n, text) {
  return process.env.LS_SEALED ? forgeSealed(code, n, text) : Object.assign(Buffer.from(text), { plain: true });
}
async function forgeSealed(code, n, text) { return sealRaw(code, n, zlib.gzipSync(text)); }
/* Any bytes, sealed with the key of the pairing: unpacked or not. `binding`
   stands for a build that binds the version number another way. */
async function sealRaw(code, n, bytes, binding) {
  var iv = webcrypto.getRandomValues(new Uint8Array(12));
  var ct = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: binding ? Buffer.from(binding) : aad(n) },
    await keyOf(code), bytes);
  return Buffer.concat([Buffer.from(iv), Buffer.from(ct)]);
}

/* Study actions through the app's own functions. */
var ACT = {
  answer: function (qid, right) {
    return 'PGRE.gamify.recordAnswer({ id: ' + JSON.stringify(qid) + ', topic: "mechanics", answer: 2 }, ' + right + ', 50000, { picked: ' + (right ? 2 : 3) + ', sid: null, mode: "practice" }); 1';
  },
  grade: function (id, g) { return '(PGRE.srs.gradeCard(' + JSON.stringify(id) + ', ' + JSON.stringify(g) + '), PGRE.store.save(), PGRE.store.state.cards[' + JSON.stringify(id) + '].lastReviewOpId)'; },
  undo: function (op) { return '(function () { var r = PGRE.srs.undoReview(' + JSON.stringify(op) + '); PGRE.store.save(); return !!r; })()'; },
  study: function (sec) { return 'PGRE.store.state.studyLog[' + JSON.stringify(TODAY) + '] = (PGRE.store.state.studyLog[' + JSON.stringify(TODAY) + '] || 0) + ' + sec + '; PGRE.store.state.timerStats.seconds += ' + sec + '; PGRE.store.state.timerStats.sessions += 1; PGRE.store.save(); 1'; },
  note: function (q, t) { return 'PGRE.notes.set(' + JSON.stringify(q) + ', ' + JSON.stringify(t) + '); 1'; },
  card: function (front) { return 'PGRE.userCardOps.save({ subject: "physics", front: ' + JSON.stringify(front) + ', back: "b" }).card.id'; },
  setting: function (k, v) { return 'PGRE.store.state.settings[' + JSON.stringify(k) + '] = ' + JSON.stringify(v) + '; PGRE.store.save(); 1'; }
};
/* Every number that must add up. */
function numbers(st) {
  var out = { xp: st.xp, sec: st.studyLog[TODAY] || 0, tSec: st.timerStats.seconds, tN: st.timerStats.sessions,
    answered: st.today.answered, correct: st.today.correct, attempts: st.attempts.length, reviews: st.cardReviews.length,
    topicN: st.topics.mechanics.attempted, topicOk: st.topics.mechanics.correct, topicXp: st.topics.mechanics.xp };
  ['q0', 'q1', 'q5', 'q8', 'q50'].forEach(function (q) {
    var r = st.questions[q] || {}, m = st.mistakes[q] || {};
    out[q + 'a'] = r.attempts || 0;
    out[q + 'c'] = r.correct || 0;
    out[q + 'm'] = m.misses || 0;
    out[q + 's'] = m.solves || 0;
  });
  return out;
}
function sum(base, a, b) {
  var out = {};
  Object.keys(base).forEach(function (k) { out[k] = a[k] + b[k] - base[k]; });
  return out;
}

/* ——— The cases ——— */
var CASES = [];
function test(name, fn) { CASES.push({ name: name, fn: fn }); }

test('not connected: no request, no new key, nothing stored', async function () {
  var hub = createMockHub();
  await hub.listen();
  var A = await device(1, hub, { seed: richState() }), a = await A.open();
  var keys0 = await a.ev('JSON.stringify(Object.keys(PGRE.store.state).sort())');
  await a.ev(ACT.answer('q1', true));
  await a.ev(ACT.grade('c1', 'good'));
  await a.go('#/settings');
  await sleep(300);
  eq('the hub got no request at all', hub.requests.length, 0);
  eq('the state has no new key', await a.ev('JSON.stringify(Object.keys(PGRE.store.state).sort())'), keys0);
  check('no _sync on disk', !('_sync' in await a.disk()));
  eq('no storage key of sync', await a.ev('JSON.stringify(Object.keys(localStorage).filter(function (k) { return /sync/.test(k); }))'), '[]');
  eq('no sync database', await a.ev('indexedDB.databases().then(function (l) { return l.filter(function (d) { return /sync/.test(d.name); }).length; })'), 0);
  check('Settings says it is not connected', /Not connected/.test(await a.text('#sync-line')));
  // The text on disk is exactly what the app wrote before sync existed.
  check('the saved text is the plain state', await a.ev('localStorage.getItem("pgre-state-v1") === JSON.stringify(PGRE.store.state)'));
  await A.close();
  await hub.close();
});

test('join: a fresh device takes the data and never pushes before', async function () {
  var hub = createMockHub();
  await hub.listen();
  var A = await device(1, hub, { seed: richState() }), a = await A.open();
  var before = await a.live();
  eq('device 1 starts with _epoch 0', before._epoch, 0);
  check('device 1 starts at _rev 36966 or later', before._rev >= 36966, before._rev);
  await connectFirst(a, hub);
  await a.until('PGRE.sync.status().mode === "empty"', 'device 1 to see the empty hub');
  eq('nothing is sent before the user starts it', hub.writes(), 0);
  await a.click('[data-sync="seed"]');
  await a.until('PGRE.sync.status().mode === "on"', 'device 1 to seed');
  await idle(a);
  eq('one version on the hub', hub.versions(), [1]);
  eq('device 1 kept its data', synced(await a.live()), synced(before));
  eq('device 1 kept _epoch 0', (await a.live())._epoch, 0);
  var code = await pairingCode(a);

  var B = await device(2, hub), b = await B.open();
  var fresh = await b.live();
  check('a fresh device bumps its own _epoch above device 1', fresh._epoch >= 1, fresh._epoch);
  await b.ev(ACT.answer('q50', true));
  var writes = hub.writes();
  await pasteCode(b, code);
  await b.until('PGRE.sync.status().mode === "join"', 'device 2 to be asked');
  await b.ev(ACT.study(60));
  eq('Sync now on a device that has not joined works', await b.sync(), 'ok');
  await b.ev('window.dispatchEvent(new Event("pagehide")); 1');
  await sleep(150);
  eq('it has not written to the hub', hub.writes(), writes);
  check('the question shows both sides', /4321 XP/.test(await b.text('#sync-body')), await b.text('#sync-body'));
  await b.load('#/settings');
  await b.until('PGRE.sync.status().mode === "join"', 'the question again after a reload');
  eq('still nothing written', hub.writes(), writes);
  await b.click('[data-sync="use"]');
  await b.until('PGRE.sync.status().mode === "on"', 'device 2 to join');
  await idle(b);
  eq('device 2 holds exactly the data of device 1', synced(await b.live()), synced(await a.live()));
  eq('joining wrote nothing to the hub', hub.writes(), writes);
  check('device 2 kept its own device settings', (await b.live()).settings.pageWidth === fresh.settings.pageWidth);
  var copies = await b.copies();
  eq('device 2 has one safety copy', copies.length, 1);
  check('the safety copy holds what was there', copies[0].summary.answers === 1, copies[0]);
  await b.load('#/');
  eq('device 2 after a reload', synced(await b.live()), synced(await a.live()));
  eq('device 1: sync once more', await a.sync(), 'ok');
  eq('device 1 is untouched by the join', synced(await a.live()), synced(before));
  await A.close();
  await B.close();
  await hub.close();
});

test('join: combine both adds two histories and counts a copy once', async function () {
  var P = await pair({ only1: true });
  // Two unrelated histories.
  var B = await device(2, P.hub), b = await B.open();
  await b.ev(ACT.answer('q50', true));
  await b.ev(ACT.answer('q51', false));
  await b.ev(ACT.study(77));
  await b.ev(ACT.card('only on device 2'));
  var mine = await b.live(), theirs = await P.a.live();
  await pasteCode(b, P.code);
  await b.until('PGRE.sync.status().mode === "join"', 'the question');
  await b.click('[data-sync="combine"]');
  await b.until('PGRE.sync.status().mode === "on"', 'device 2 to join');
  await idle(b);
  var got = await b.live();
  eq('xp adds up', got.xp, mine.xp + theirs.xp);
  eq('answers of both', got.attempts.length, mine.attempts.length + theirs.attempts.length);
  eq('study seconds add up', got.studyLog[TODAY], mine.studyLog[TODAY] + theirs.studyLog[TODAY]);
  eq('both cards live on under different numbers', Object.keys(got.userCards).length, 2);
  eq('a safety copy was kept', (await b.copies()).length, 1);
  P.B = B;
  P.b = b;
  await settled(P, 'after combining');
  // A device that holds an exported copy of the same history.
  var copy = await P.a.ev('PGRE.store.exportJSON()');
  var C = await device(2, P.hub), c = await C.open();
  await c.ev('PGRE.store.importJSON(' + JSON.stringify(copy) + '); 1');
  await pasteCode(c, P.code);
  await c.until('PGRE.sync.status().mode === "join"', 'the question');
  await c.click('[data-sync="combine"]');
  await c.until('PGRE.sync.status().mode === "on"', 'device 3 to join');
  await idle(c);
  eq('a restored copy is not counted twice', numbers(await c.live()), numbers(await P.a.live()));
  await C.close();
  await P.close();
});

test('both study offline on the same day: every counter adds up exactly', async function () {
  var P = await pair(), base = numbers(await P.a.live());
  for (var round = 0; round < 2; round++) {
    var from = numbers(await P.a.live());
    await P.a.ev(ACT.answer('q0', true));
    await P.a.ev(ACT.answer('q1', false));
    await P.a.ev(ACT.answer('q8', true));
    await P.a.ev(ACT.study(301));
    await P.b.ev(ACT.answer('q0', false));
    await P.b.ev(ACT.answer('q1', true));
    await P.b.ev(ACT.answer('q50', true));
    await P.b.ev(ACT.study(47));
    var want = sum(from, numbers(await P.a.live()), numbers(await P.b.live()));
    var end = await settled(P, 'round ' + round);
    eq('round ' + round + ': all numbers are the sum', numbers(end), want);
  }
  check('something was counted', numbers(await P.a.live()).attempts === base.attempts + 12, numbers(await P.a.live()).attempts);
  await P.close();
});

test('today: run, topics, streak and study days', async function () {
  var P = await pair();
  var s0 = (await P.a.live()).streak.current;
  await P.b.ev(ACT.answer('q0', true));
  await P.a.ev(ACT.grade('c3', 'good'));
  await P.b.ev('PGRE.store.state.today.topics.push("em"); PGRE.store.save(); 1');
  var end = await settled(P);
  check('the day of one device counts for both', end.daysActive.indexOf(TODAY) !== -1);
  eq('the streak grew by one day, once', end.streak.current, s0 + 1);
  check('topics of both', end.today.topics.indexOf('em') !== -1 && end.today.topics.indexOf('mechanics') !== -1, end.today.topics);
  await P.close();
});

/* Device 1 studied on the day before yesterday and today, device 2 yesterday:
   neither device's own run reaches the other's, the three days in a row do. */
test('the streak: a study day of one device joins the runs of both', async function () {
  var seed = richState(), day = function (n) {
    var d = new Date(Date.now() - n * 86400000);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  };
  seed.daysActive = seed.daysActive.filter(function (d) { return d <= day(5); });
  seed.streak = { current: seed.daysActive.length, best: seed.daysActive.length + 4, lastDay: day(5) };
  var P = await pair({ seed: seed });
  await P.a.ev('PGRE.store.touchDay(' + JSON.stringify(day(2)) + '); PGRE.store.touchDay(' + JSON.stringify(day(0)) + '); PGRE.store.save(); 1');
  await P.b.ev('PGRE.store.touchDay(' + JSON.stringify(day(1)) + '); PGRE.store.save(); 1');
  eq('device 1 alone: a streak of one', (await P.a.live()).streak.current, 1);
  eq('device 2 alone: a streak of one', (await P.b.live()).streak.current, 1);
  var end = await settled(P);
  check('all three days are study days', [day(2), day(1), day(0)].every(function (d) { return end.daysActive.indexOf(d) !== -1; }), end.daysActive.slice(-5));
  eq('the streak is three days, ending today', [end.streak.current, end.streak.lastDay], [3, day(0)]);
  eq('the best streak is kept', end.streak.best, seed.streak.best);
  eq('the dashboard shows three', await P.b.ev('PGRE.store.liveStreak()'), 3);
  await P.close();
});

test('cards: different cards, the same card, and an undo', async function () {
  var P = await pair();
  var op1 = await P.a.ev(ACT.grade('c1', 'good'));
  await P.b.ev(ACT.grade('c2', 'again'));
  await settled(P, 'different cards');
  check('both grades arrived', (await P.b.live()).cards.c1.lastReviewOpId === op1 && (await P.a.live()).cards.c2.lastGrade === 'again');
  // The same card on both, offline.
  await P.a.ev(ACT.grade('c5', 'good'));
  await sleep(20);
  var opB = await P.b.ev(ACT.grade('c5', 'again'));
  var end = await settled(P, 'the same card');
  eq('the later grade decides', end.cards.c5.lastReviewOpId, opB);
  eq('both reviews are in the log', end.cardReviews.filter(function (r) { return r.id === 'c5'; }).length, 3);
  // Undo on one device takes the grade away everywhere and it does not come back.
  var op7 = await P.a.ev(ACT.grade('c7', 'easy'));
  await settled(P, 'grade before the undo');
  check('undo works', await P.a.ev(ACT.undo(op7)));
  end = await settled(P, 'undo');
  eq('the card is as before', end.cards.c7.lastReviewOpId, 'op7-x');
  check('the review row is gone', !end.cardReviews.some(function (r) { return r.op === op7; }));
  // First-ever grade undone on the other device.
  var op30 = await P.a.ev(ACT.grade('c30', 'good'));
  await settled(P, 'first grade');
  check('undo on the other device works', await P.b.ev(ACT.undo(op30)));
  end = await settled(P, 'undo of a first grade');
  check('the card is new again', !('c30' in end.cards));
  // Undone here while the other device studies on.
  var op8 = await P.a.ev(ACT.grade('c8', 'good'));
  await P.a.sync();
  await ok(P.b);
  await P.a.ev(ACT.undo(op8));
  await P.b.ev(ACT.grade('c9', 'good'));
  end = await settled(P, 'undo against other work');
  check('undone and the other grade kept', end.cards.c8.lastReviewOpId === 'op8-x' && end.cards.c9.reviews === 4, end.cards.c9);
  await P.close();
});

test('cards: a schedule changed without a new review does not go back and forth', async function () {
  var P = await pair();
  await P.b.ev('PGRE.store.state.cards.c4.due = "2026-01-01"; PGRE.store.save(); 1');
  var end = await settled(P);
  eq('the change arrived', end.cards.c4.due, '2026-01-01');
  await P.a.ev('PGRE.store.state.cards.c4.due = "2027-01-01"; PGRE.store.save(); 1');
  end = await settled(P);
  eq('and back the other way', end.cards.c4.due, '2027-01-01');
  await P.close();
});

test('own cards and notes: delete, add again, same number on both devices', async function () {
  var P = await pair();
  await P.a.ev('PGRE.userCardOps.remove("user-phys-1"); 1');
  await P.b.ev(ACT.note('q1', ''));
  var end = await settled(P, 'delete');
  check('the card and the note are gone on both', !end.userCards['user-phys-1'] && !end.notes.q1);
  await P.b.ev(ACT.note('q1', 'written again'));
  end = await settled(P, 'add again');
  eq('the note is back', end.notes.q1 && end.notes.q1.text, 'written again');
  // Edit against delete: the later one counts.
  await P.a.ev(ACT.note('q2', ''));
  await sleep(20);
  await P.b.ev(ACT.note('q2', 'edited after the delete'));
  end = await settled(P, 'edit after delete');
  eq('the later edit survives', end.notes.q2 && end.notes.q2.text, 'edited after the delete');
  // Both write a new card while apart: the app gives both the same number.
  var idA = await P.a.ev(ACT.card('front from device 1'));
  var idB = await P.b.ev(ACT.card('front from device 2'));
  eq('the app gives both cards the same number', idA, idB);
  await P.a.ev(ACT.grade(idA, 'easy'));
  await P.b.ev(ACT.grade(idB, 'again'));
  end = await settled(P, 'same number');
  var fronts = {};
  Object.keys(end.userCards).forEach(function (id) { fronts[end.userCards[id].front] = id; });
  check('both cards are there', fronts['front from device 1'] && fronts['front from device 2'], Object.keys(fronts));
  check('each kept its own grade', end.cards[fronts['front from device 1']].lastGrade === 'easy' && end.cards[fronts['front from device 2']].lastGrade === 'again',
    [end.cards[fronts['front from device 1']], end.cards[fronts['front from device 2']]]);
  eq('each kept its own review row', end.cardReviews.filter(function (r) { return r.id === fronts['front from device 1']; }).length, 1);
  // Deleted and written again.
  await P.a.ev('PGRE.userCardOps.remove(' + JSON.stringify(fronts['front from device 2']) + '); 1');
  var again = await P.a.ev(ACT.card('front from device 2'));
  end = await settled(P, 'card again');
  check('the card written again is there, the deleted one stays away', !!end.userCards[again] && !end.userCards[fronts['front from device 2']]);
  // Made and deleted on one device, the same number made on the other: whoever syncs first.
  for (var first of ['a', 'b']) {
    var gone = await P.a.ev(ACT.card('made and deleted ' + first));
    await P.a.ev(ACT.grade(gone, 'easy'));
    var kept = await P.b.ev(ACT.card('kept ' + first));
    await P.b.ev(ACT.grade(kept, 'again'));
    await sleep(20);
    await P.a.ev('PGRE.userCardOps.remove(' + JSON.stringify(gone) + '); 1');
    eq('the same number again', gone, kept);
    await ok(P[first]);
    end = await settled(P, 'deleted against new, ' + first + ' first');
    var found = Object.keys(end.userCards).filter(function (id) { return end.userCards[id].front === 'kept ' + first; });
    eq('the new card is there once', found.length, 1);
    eq('with its own grade', found.map(function (id) { return end.cards[id].lastGrade; }), ['again']);
    check('the deleted one is gone', !Object.keys(end.userCards).some(function (id) { return end.userCards[id].front === 'made and deleted ' + first; }));
  }
  // Edited here, deleted there before the two synced: the change stands,
  // whatever the clocks say (a deletion can be done again, a lost edit not).
  await P.b.ev('PGRE.userCardOps.save({ id: ' + JSON.stringify(found[0]) + ', subject: "physics", front: "edited", back: "b" }); 1');
  await sleep(20);
  await P.a.ev('PGRE.userCardOps.remove(' + JSON.stringify(found[0]) + '); 1');
  end = await settled(P, 'edited, then deleted on the other');
  check('the edit stands against the deletion', Object.keys(end.userCards).filter(function (id) { return end.userCards[id].front === 'edited'; }).length === 1);
  await P.a.ev('PGRE.userCardOps.remove(' + JSON.stringify(found[0]) + '); 1');
  end = await settled(P, 'deleted once more');
  check('deleted once more, it is gone', !Object.keys(end.userCards).some(function (id) { return end.userCards[id].front === 'edited'; }));
  // Bookmarks.
  await P.a.ev('PGRE.notes.toggleBookmark("q3"); 1');
  await P.b.ev('PGRE.notes.toggleBookmark("q20"); 1');
  end = await settled(P, 'bookmarks');
  check('bookmark removed here, added there', !end.bookmarks.q3 && end.bookmarks.q20);
  await P.close();
});

/* A phone whose clock is set wrong: a deletion and a change are decided by
   what each device changed since the two last agreed, never by their clocks.
   Device 2's clock is ten minutes behind (near midnight device 1's is ahead
   instead, so that no page changes its date). */
test('deletions with the two device clocks ten minutes apart', async function () {
  var now = new Date(), slow = now.getHours() * 60 + now.getMinutes() >= 30;
  var P = await pair({ clock1: slow ? 0 : 600000, clock2: slow ? -600000 : 0 });
  var skew = await P.a.ev('Date.now()') - await P.b.ev('Date.now()');
  check('device 2\'s clock is about ten minutes behind', skew > 590000 && skew < 620000, skew);
  await P.a.ev(ACT.note('q40', 'note to delete on device 2'));
  await P.a.ev('PGRE.notes.toggleBookmark("q41"); 1');
  var cardId = await P.a.ev(ACT.card('card to delete on device 2'));
  await P.a.ev(ACT.note('q42', 'note device 1 deletes, device 2 writes again'));
  await P.a.ev(ACT.note('q43', 'note device 1 deletes while device 2 edits'));
  await P.a.ev('PGRE.notes.toggleBookmark("q44"); 1');
  await settled(P, 'written on device 1');
  // 1. Deleted on device 2, whose clock says this was before it was written.
  await P.b.ev(ACT.note('q40', ''));
  await P.b.ev('PGRE.notes.toggleBookmark("q41"); 1');
  await P.b.ev('PGRE.userCardOps.remove(' + JSON.stringify(cardId) + '); 1');
  var end = await settled(P, 'deleted on the slow device');
  check('a note deleted on the device with the slow clock stays deleted', !end.notes.q40, end.notes.q40);
  check('a bookmark too', !end.bookmarks.q41, end.bookmarks.q41);
  check('and a card of the student\'s own', !end.userCards[cardId], Object.keys(end.userCards));
  // 2. Deleted on device 1; device 2 takes the deletion in, then writes the
  // note and sets the bookmark again.
  await P.a.ev(ACT.note('q42', ''));
  await P.a.ev('PGRE.notes.toggleBookmark("q44"); 1');
  await ok(P.a);
  await ok(P.b);
  check('device 2 has the deletion', !(await P.b.live()).notes.q42);
  await P.b.ev(ACT.note('q42', 'written again on the slow device'));
  await P.b.ev('PGRE.notes.toggleBookmark("q44"); 1');
  end = await settled(P, 'written again after the deletion');
  eq('the note written again stays', end.notes.q42 && end.notes.q42.text, 'written again on the slow device');
  check('the bookmark set again stays', !!end.bookmarks.q44, end.bookmarks.q44);
  // 3. Deleted on device 1 while device 2, not synced yet, edits it.
  await P.a.ev(ACT.note('q43', ''));
  await ok(P.a);
  await P.b.ev(ACT.note('q43', 'edited on the slow device'));
  end = await settled(P, 'edited against a deletion');
  eq('the edit stands against the deletion', end.notes.q43 && end.notes.q43.text, 'edited on the slow device');
  await P.close();
});

/* The phone has a question file (PGRE.pwa.enabled) that can be older than the
   Mac's bank. Made-up cards stand in for the bank on both. */
test('today\'s list: an older question file on device 2 takes no card off it', async function () {
  var P = await pair();
  function bank(ids) {
    return 'PGRE.BOOK_LISTS = []; PGRE.FORMULAS = PGRE.FORMULAS || []; PGRE.BOOK_FORMULAS = ' +
      JSON.stringify(ids.map(function (id) { return { id: id, subject: 'physics', name: id, front: id, back: 'b' }; })) + '; 1';
  }
  var LIST = 'PGRE.formulaDeck().then(function (d) { var b = PGRE.srs.formulaDay(d); return JSON.stringify([b.reviewIds.concat(b.newIds).filter(function (id) { return /^(bk|user-)/.test(id); }).sort(), PGRE.formulaDeckStatus.missing]); })';
  async function list(tab) { return JSON.parse(await tab.ev(LIST)); }
  await P.a.ev(bank(['bk1', 'bk2', 'bk3']));
  await P.b.ev('PGRE.pwa = PGRE.pwa || {}; PGRE.pwa.enabled = true; ' + bank(['bk1', 'bk2']));
  var own1 = await P.a.ev(ACT.card('own 1')), own2 = await P.a.ev(ACT.card('own 2')), own3 = await P.a.ev(ACT.card('own 3'));
  var all = ['bk1', 'bk2', 'bk3', own1, own2, own3].sort();
  await P.a.ev('PGRE.formulaDeck().then(function (d) { PGRE.srs.addFormulaDaySoft(d, ' + JSON.stringify(all) + '); return 1; })');
  eq('the Mac reads its deck as complete', await list(P.a), [all, []]);
  await settled(P, 'list');
  eq('device 2 keeps what its file lacks', await list(P.b), [all, ['contentFile']]);
  // A day passes on device 2: a grade, saves, a look at the page.
  await P.b.ev(ACT.grade('bk1', 'good'));
  await P.b.go('#/formulas');
  await P.b.ev(ACT.answer('q0', true));
  await P.b.go('#/');
  await settled(P, 'old file');
  check('and so does the Mac afterwards', (await list(P.a))[0].indexOf('bk3') !== -1 && (await list(P.b))[0].indexOf('bk3') !== -1);
  // Deleted on the Mac: gone on device 2, from the list and from a saved session.
  await P.b.ev('PGRE.store.state.formulaStudy = { date: PGRE.srs.today(), queueIds: ["bk1", ' + JSON.stringify(own1) + ', ' + JSON.stringify(own2) + '], done: 0, again: 0, steps: {}, history: [], dayBound: true, seq: 1, updatedAt: new Date().toISOString() }; PGRE.store.save(); 1');
  await P.a.ev('PGRE.userCardOps.remove(' + JSON.stringify(own1) + '); 1');
  var end = await settled(P, 'deleted on the Mac');
  check('the card is gone on device 2', !(await P.b.live()).userCards[own1]);
  check('and off its list', (await list(P.b))[0].indexOf(own1) === -1, await list(P.b));
  check('and out of its saved session', end.formulaStudy && end.formulaStudy.queueIds.indexOf(own1) === -1 && end.formulaStudy.queueIds.indexOf(own2) !== -1, end.formulaStudy);
  // Deleted on device 2: off the list at once, and on the Mac.
  await P.b.ev('PGRE.userCardOps.remove(' + JSON.stringify(own2) + '); 1');
  check('deleted on device 2: off its own list at once', (await list(P.b))[0].indexOf(own2) === -1);
  await settled(P, 'deleted on device 2');
  check('and off the list of the Mac', (await list(P.a))[0].indexOf(own2) === -1 && !(await P.a.live()).userCards[own2]);
  var left = (await list(P.b))[0];
  check('the other cards stay', ['bk2', 'bk3', own3].every(function (id) { return left.indexOf(id) !== -1; }), left);
  // The Mac (no question file) prunes as before, and that reaches device 2.
  check('file:// has no question file', await P.a.ev('!(PGRE.pwa && PGRE.pwa.enabled)'));
  await P.a.ev(bank(['bk1', 'bk3']));
  check('the Mac takes a card off that its bank lost', (await list(P.a))[0].indexOf('bk2') === -1);
  await settled(P, 'pruned on the Mac');
  check('device 2 follows', (await list(P.b))[0].indexOf('bk2') === -1, await list(P.b));
  // Incomplete is no reason to refuse a save or a sync.
  check('device 2 can still save and sync', await P.b.ev('PGRE.formulaDeckStatus.partial && PGRE.store.save() === true') && await P.b.sync() === 'ok');
  // A saved session with a card this device lacks: today's waits, an older one is dropped as on the Mac.
  async function session(day) {
    await P.b.go('#/');
    await P.b.ev('PGRE.store.state.formulaStudy = { id: "fs-t", date: ' + day + ', queueIds: ["bk1", "bk-missing"], done: 0, again: 0, steps: {}, history: [], dayBound: true, _opAt: Date.now() }; PGRE.store.save(); 1');
    await P.b.go('#/formulas');
    await P.b.until('!!document.getElementById("study-btn") || !!document.getElementById("deck-hold")', 'the Recall page');
    return P.b.ev('JSON.stringify([!!document.getElementById("deck-hold"), !!PGRE.store.state.formulaStudy])');
  }
  eq('a session of today waits for its card', await session('PGRE.srs.today()'), '[true,true]');
  eq('a session of an earlier day does not hold Study', await session('PGRE.srs.addDays(-1)'), '[false,false]');
  // The subject page warns of a source that failed to load, not of the file's age.
  async function notice() {
    await P.b.go('#/');
    await P.b.go('#/subject/physics');
    await P.b.until('!!document.getElementById("subj-root")', 'the subject page');
    return P.b.ev('JSON.stringify([((document.querySelector("#subj-root > .ls-notice") || {}).textContent || "").replace(/ — nothing was written[^]*/, ""), PGRE.formulaDeckStatus.missing.join()])');
  }
  function said(text, missing) { return JSON.stringify([text, missing]); }
  var OLD = 'Progress cannot be saved right now', NO_FILE = 'This device does not have the question file yet. Import it in Library.';
  eq('no false warning on the subject page', await notice(), said('', 'contentFile'));
  await P.b.ev('PGRE.BOOK_LISTS = undefined; 1');
  eq('a phone without one book source: the question file', await notice(), said(NO_FILE, 'bookLists,contentFile'));
  await P.b.ev('PGRE.BOOK_FORMULAS = undefined; 1');
  eq('a phone without both: the question file', await notice(), said(NO_FILE, 'bookFormulas,bookLists,contentFile'));
  await P.b.ev('window.__set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === "pgre-state-v1") throw new Error("full"); return window.__set.call(this, k, v); }; PGRE.store.save(); 1');
  eq('but a save that really fails keeps the warning', [await P.b.ev('PGRE.store.canWrite()'), await notice()], [false, said(OLD, 'bookFormulas,bookLists,contentFile')]);
  await P.b.ev('Storage.prototype.setItem = window.__set; PGRE.store.save(); 1');
  eq('until a save works again', [await P.b.ev('PGRE.store.canWrite()'), await notice()], [true, said(NO_FILE, 'bookFormulas,bookLists,contentFile')]);
  await P.b.ev('window.__deck = PGRE.FORMULAS; PGRE.FORMULAS = undefined; 1');
  eq('the warning stays for another source that is missing', await notice(), said(OLD, 'bookFormulas,formulas,bookLists,contentFile'));
  await P.b.ev('PGRE.FORMULAS = window.__deck; PGRE.pwa.enabled = false; 1');
  eq('and where no question file exists (the Mac)', await notice(), said(OLD, 'bookFormulas,bookLists'));
  await P.close();
});

test('settings, plan, flags, achievements: the side that changed decides', async function () {
  var P = await pair();
  await P.a.ev(ACT.setting('newCardsPerDay', 17));
  await P.b.ev(ACT.setting('theme', 'warm-dark'));
  var end = await settled(P, 'settings');
  eq('each change arrived', [end.settings.newCardsPerDay, end.settings.theme], [17, 'warm-dark']);
  eq('the theme is also on the screen of device 1', await P.a.ev('document.documentElement.dataset.theme || ""'), await P.b.ev('PGRE.themeEntry("warm-dark").attr'));
  // Belong to the device: never travel.
  await P.a.ev(ACT.setting('pageWidth', 900));
  await P.a.ev(ACT.setting('recallSubject', 'cs'));
  await P.b.ev(ACT.setting('sidebarFolded', true));
  await settled(P, 'device settings');
  var a = await P.a.live(), b = await P.b.live();
  check('page width, recall subject and sidebar stay where they are', a.settings.pageWidth === 900 && b.settings.pageWidth !== 900 &&
    a.settings.recallSubject === 'cs' && b.settings.recallSubject !== 'cs' && b.settings.sidebarFolded === true && a.settings.sidebarFolded === false);
  await P.b.ev('PGRE.timer.start ? PGRE.timer.start(25) : 0; PGRE.store.state.timer.on = true; PGRE.store.save(); 1');
  await ok(P.b);
  await P.a.sync();
  check('a running focus timer stays on its device', (await P.a.live()).timer.on === false && (await P.b.live()).timer.on === true);
  await P.b.ev('PGRE.store.state.timer.on = false; PGRE.store.state.timer.startedAt = null; PGRE.store.save(); 1');
  // Plan.
  await P.a.ev('PGRE.gamify.toggleTask("p-new", 5); 1');
  end = await settled(P, 'plan tick');
  check('ticked on both', !!(end.plan['p-new'] && end.plan['p-new'].done));
  await P.b.ev('PGRE.gamify.toggleTask("p-new", 5); PGRE.gamify.toggleTask("p-old", 5); 1');
  end = await settled(P, 'plan untick');
  check('unticked on both and it stays so', end.plan['p-new'].done === null && end.plan['p-old'].done === null, end.plan);
  await P.a.ev('delete PGRE.store.state.plan["p-old"]; PGRE.store.state.flags.made = true; delete PGRE.store.state.achievements["made-up"]; PGRE.store.state.flags.matchBest.six = 33; PGRE.store.save(); 1');
  await P.b.ev('PGRE.store.state.achievements.later = "2026-09-01T00:00:00.000Z"; PGRE.store.state.flags.matchBest.six = 35; PGRE.store.save(); 1');
  end = await settled(P, 'removals');
  check('removals are respected', !('p-old' in end.plan) && !('made-up' in end.achievements) && end.flags.made === true && end.achievements.later === '2026-09-01T00:00:00.000Z');
  eq('the better match time stays', end.flags.matchBest.six, 33);
  await P.close();
});

test('a push whose answer is lost is counted once', async function () {
  for (var variant = 0; variant < 4; variant++) {
    var P = await pair(), base = numbers(await P.a.live());
    await P.a.ev(ACT.answer('q0', true));
    await P.a.ev(ACT.study(100));
    P.hub.fault({ method: 'POST', path: /git\/refs$/, dropAfter: true });
    // Looked at in the same instant: the app checks again by itself soon after.
    var r = JSON.parse(await P.a.ev('PGRE.sync.syncNow().then(function () { return "{}"; }, function () { var s = JSON.parse(localStorage.getItem("pgre-state-v1"))._sync; return JSON.stringify({ n: s.n, open: !!s.pending }); })'));
    eq('variant ' + variant + ': told it did not finish, and not taken as done', r, { n: 1, open: true });
    eq('the hub has it', P.hub.versions(), [1, 2]);
    if (variant === 1) await P.a.load('#/');               // the app was closed in between
    if (variant === 2) { await P.b.ev(ACT.answer('q0', false)); await P.b.sync(); }   // the other device went on top
    if (variant === 3) { await P.a.ev(ACT.answer('q5', true)); await P.a.ev(ACT.study(11)); }   // studied on meanwhile
    var a = numbers(await P.a.live()), b = numbers(await P.b.live());
    var want = variant === 2 ? sum(sum(base, base, a), a, b) : a;
    if (variant === 2) want = b;                             // device 2 holds both already
    var end = await settled(P, 'variant ' + variant);
    eq('variant ' + variant + ': every number once', numbers(end), want);
    check('variant ' + variant + ': nothing is left open', !(await P.a.disk())._sync.pending);
    await P.close();
  }
});

/* Cut off before the answer, GitHub stored the branch in some cases and not in
   others. So: not stored, stored late, and each with a rival in between. */
test('a push without an answer that was not stored, or stored only later', async function () {
  for (var variant of ['not stored', 'not stored, a rival took the number', 'stored after the next look', 'stored late, a rival was first', 'not stored, app closed, a rival took the number']) {
    // A long wait before the app looks again by itself, so that the rival is first.
    var P = await pair({ timing: { retry: 1500 } }), base = numbers(await P.a.live());
    await P.a.ev(ACT.answer('q0', true));
    await P.a.ev(ACT.study(100));
    await P.b.ev(ACT.answer('q0', false));
    await P.b.ev(ACT.study(9));
    var late = /late|later|after/.test(variant), rival = /rival/.test(variant);
    P.hub.fault(Object.assign({ method: 'POST', path: /git\/refs$/ }, late ? { dropThen: 900 } : { dropBefore: true }));
    var want = sum(base, numbers(await P.a.live()), numbers(await P.b.live()));
    if (late && !rival) {   // the look comes first, the branch afterwards
      P.hub.fault({ method: 'POST', path: /git\/refs$/, dropBefore: true });
      await P.a.ev('window.__r = PGRE.sync.syncNow().catch(function () { return PGRE.sync.syncNow(); }).catch(function () {}); 1');
      await P.a.ev('window.__r');
      eq(variant + ': not there yet, and not taken as done', [P.hub.versions().length, (await P.a.disk())._sync.n, !!(await P.a.disk())._sync.pending], [1, 1, true]);
      await sleep(1100);
    } else {
      await P.a.ev('PGRE.sync.syncNow().catch(function () {})');
      eq(variant + ': not taken as done', [P.hub.versions().length, (await P.a.disk())._sync.n, !!(await P.a.disk())._sync.pending], [1, 1, true]);
    }
    if (/app closed/.test(variant)) await P.a.kill();
    if (rival) {
      eq(variant + ': device 2 makes version 2', await P.b.sync(), 'ok');
      eq(variant + ': it is the one of device 2', [P.hub.versions().length, (await P.b.disk())._sync.n], [2, 2]);
    }
    if (late && rival) await sleep(1100);
    if (/app closed/.test(variant)) await P.a.load('#/');
    var end = await settled(P, variant);
    eq(variant + ': every number once', numbers(end), want);
    check(variant + ': nothing is left open', !(await P.a.disk())._sync.pending);
    await P.close();
  }
});

test('cut off at every call: blob, tree, commit, ref, list, with and without a reload', async function () {
  var calls = [['POST', /git\/blobs$/], ['POST', /git\/trees$/], ['POST', /git\/commits$/], ['POST', /git\/refs$/], ['GET', /matching-refs/, 1]];
  for (var i = 0; i < calls.length; i++) {
    for (var kind = 0; kind < 3; kind++) {
      var P = await pair(), tag = ['blob', 'tree', 'commit', 'ref', 'list after'][i] + '/' + ['never arrived', 'answer lost', 'app closed while waiting'][kind];
      await P.a.ev(ACT.answer('q0', true));
      await P.a.ev(ACT.grade('c1', 'good'));
      await P.a.ev(ACT.study(50));
      var rule = { method: calls[i][0], path: calls[i][1], skip: calls[i][2] || 0 };
      if (kind === 0) rule.dropBefore = true;
      if (kind === 1) rule.dropAfter = true;
      if (kind === 2) {
        rule.delay = 250;
        rule.before = function () { return P.a.kill(); };
      }
      P.hub.fault(rule);
      var want = numbers(await P.a.live());
      if (kind < 2) check(tag + ': reported, not swallowed', /^error/.test(await P.a.sync()));
      else {
        await P.a.ev('PGRE.sync.syncNow(); 1');
        await sleep(600);
      }
      P.hub.clearFaults();
      await P.a.load('#/');
      eq(tag + ': nothing lost on the device', numbers(await P.a.live()), want);
      var end = await settled(P, tag);
      eq(tag + ': every number exactly once', numbers(end), want);
      check(tag + ': nothing left open', !(await P.a.disk())._sync.pending);
      await P.close();
    }
  }
});

test('two devices create the same version: one wins, the other merges (422 and 409)', async function () {
  for (var code of [422, 409]) {
    var P = await pair();
    P.hub.conflictStatus = code;
    await P.a.ev(ACT.answer('q0', true));
    await P.a.ev(ACT.study(31));
    await P.b.ev(ACT.answer('q0', false));
    await P.b.ev(ACT.study(13));
    var want = sum(numbers(await P.a.live()), numbers(await P.a.live()), numbers(await P.b.live()));
    var base = numbers(richState());
    want = sum(base, numbers(await P.a.live()), numbers(await P.b.live()));
    // Device 1 is about to create v2; device 2 is faster.
    P.hub.fault({ method: 'POST', path: /git\/refs$/, before: async function () { P.rival = await P.b.sync(); } });
    eq(code + ': device 1 syncs in the end', await P.a.sync(), 'ok');
    eq(code + ': device 2 was first', P.rival, 'ok');
    eq(code + ': versions are 1, 2, 3', P.hub.versions(), [1, 2, 3]);
    var end = await settled(P, String(code));
    eq(code + ': every number once', numbers(end), want);
    await P.close();
  }
});

test('a refused version that nobody else took is an error, not a conflict', async function () {
  var P = await pair();
  await P.a.ev(ACT.answer('q0', true));
  P.hub.fault({ method: 'POST', path: /git\/refs$/, times: 2, status: 422, body: { message: 'Validation Failed' } });
  var r = await P.a.sync();
  check('a plain message', /did not accept the new version/.test(r), r);
  eq('automatic sync stands still', (await P.a.status()).error, 'refused');
  P.hub.clearFaults();
  await settled(P, 'after pressing Sync now again');
  await P.close();
});

test('the uploaded commit is gone: it is sent anew, but not for ever', async function () {
  var P = await pair();
  function blobs() { return P.hub.requests.filter(function (q) { return q.method === 'POST' && /git\/blobs$/.test(q.url); }).length; }
  await P.a.ev(ACT.answer('q0', true));
  var want = numbers(await P.a.live()), n = blobs();
  var gone = { method: 'POST', path: /git\/refs$/, before: function () { P.hub.commits.clear(); } };
  P.hub.fault(gone);
  eq('sent again in the same round', await P.a.sync(), 'ok');
  eq('with a second upload', blobs() - n, 2);
  eq('version 2 holds it', (await openVersion(P.hub, P.code, 2)).state.attempts.length, want.attempts);
  await P.a.ev(ACT.answer('q1', true));
  n = blobs();
  P.hub.fault(Object.assign({}, gone, { times: 50 }));
  var r = await P.a.sync();
  check('a plain message in the end', /did not accept the new version/.test(r), r);
  eq('after three uploads', blobs() - n, 3);
  P.hub.clearFaults();
  want = numbers(await P.a.live());
  eq('Sync now begins anew', await P.a.sync(), 'ok');
  var end = await settled(P, 'afterwards');
  eq('every number once', numbers(end), want);
  await P.close();
});

test('a short outage: waits longer each time, shows no reason, gives up nothing', async function () {
  var P = await pair({ timing: { retry: 60, poll: 600, calm: 6000 } });
  await P.b.ev(ACT.answer('q0', true));
  await P.a.go('#/settings');
  P.hub.fault({ method: 'GET', path: /matching-refs/, dropBefore: true, times: 1e9 });
  await P.a.ev('PGRE.sync.syncNow().catch(function () {}); 1');
  await P.a.until('PGRE.sync.status().waiting', 'the first failure');
  var line = await P.a.text('#sync-line');
  check('only "not synced since"', /^Not synced since \d\d:\d\d\./.test(line) && !/GitHub/.test(line), line);
  var at0 = P.hub.requests.length;
  await sleep(3000);
  var at = P.hub.requests.slice(at0).filter(function (q) { return q.method === 'GET' && q.headers.origin === 'null'; }).map(function (q) { return q.at; });
  check('it goes on by itself, less and less often', at.length >= 2 && at.length <= 8, at.map(function (t) { return t - at[0]; }));
  check('still no reason on the screen', !/GitHub/.test(await P.a.text('#sync-line')), await P.a.text('#sync-line'));
  eq('automatic sync does not stand still', (await P.a.status()).error, '');
  await P.a.until('/could not be reached/.test(PGRE.sync.status().line)', 'the reason, when it lasts', 9000);
  // The user presses the button: he gets an answer, and it goes away by itself.
  await P.a.click('[data-sync="now"]');
  await P.a.until('!document.querySelector("#sync-error").hidden', 'the answer');
  P.hub.clearFaults();
  eq('device 2 sends', await P.b.sync(), 'ok');
  await P.a.until('PGRE.store.state.attempts.length === 41', 'device 1 to go on by itself', 9000);
  await P.a.until('document.querySelector("#sync-error").hidden && /^Synced/.test(document.querySelector("#sync-line").textContent)', 'the message to go away');
  await settled(P, 'afterwards');
  await P.close();
});

test('an old list is never believed', async function () {
  var P = await pair();
  await P.a.ev(ACT.answer('q0', true));
  eq('v2', await P.a.sync(), 'ok');
  await ok(P.b);
  var held = canon(synced(await P.b.live()));
  P.hub.fault({ method: 'GET', path: /matching-refs/, stale: true, times: 20 });
  var writes = P.hub.writes();
  await P.b.ev(ACT.answer('q1', true));
  var r = await P.b.sync();
  check('device 2 says it waits', /older version than this device already knows/.test(r), r);
  eq('it wrote nothing', P.hub.writes(), writes);
  P.hub.clearFaults();
  var end = await settled(P, 'when the list is right again');
  check('both answers are there', end.attempts.length === 42 && held !== canon(end), end.attempts.length);
  // The list after the push lags: the new version is not seen yet.
  await P.a.ev(ACT.answer('q5', true));
  P.hub.fault({ method: 'GET', path: /matching-refs/, skip: 1, stale: true, times: 10 });
  r = await P.a.sync();
  check('created but not shown: not taken as done', /^error/.test(r) && !!(await P.a.disk())._sync.pending, r);
  P.hub.clearFaults();
  end = await settled(P, 'created but not shown');
  eq('three answers', end.attempts.length, 43);
  // The floor holds over a reload.
  P.hub.fault({ method: 'GET', path: /matching-refs/, stale: true, times: 50 });
  await P.b.load('#/');
  await P.b.until('/Not synced since/.test(PGRE.sync.status().line)', 'the same after a reload', 4000);
  await P.close();
});

test('a pruned number can be created again: such a push is not an agreement', async function () {
  var P = await pair();
  var env = await openVersion(P.hub, P.code, 1);
  // Device 2 is offline. Others move the hub to version 40; versions 1 to 10 are pruned.
  var bytes, n;
  for (n = 2; n <= 40; n++) {
    var st = JSON.parse(JSON.stringify(env.state));
    st.xp = env.state.xp + n;
    st.notes['other' + n] = { text: 'from another device ' + n, updatedAt: iso(0) };
    bytes = await forge(P.code, n, JSON.stringify({ v: 1, gen: 1, n: n, lastOps: Object.assign({}, env.lastOps, { other: 'op' + n }), state: st }));
    P.hub.putVersion(n, bytes);
  }
  for (n = 2; n <= 10; n++) P.hub.removeVersion(n);
  var old = function (refs) { return new Map([[P.hub.ref(1), refs.get(P.hub.ref(1))]]); };
  // An old list first: the device creates v2 again and gets 201.
  await P.b.ev(ACT.answer('q0', true));
  var mine = await P.b.live();
  P.hub.fault({ method: 'GET', path: /matching-refs/, view: old });
  await ok(P.b);
  eq('the number was created again (201)', P.hub.requests.filter(function (q) { return q.method === 'POST' && /git\/refs$/.test(q.url) && q.status === 201 && q.body.indexOf(P.hub.ref(2)) !== -1; }).length, 1);
  var s = (await P.b.disk())._sync;
  check('the base was not taken from it', s.n >= 40 || s.n === 1, s.n);
  eq('and the second round is right', await P.b.sync(), 'ok');
  var got = await P.b.live();
  eq('xp of both', got.xp, env.state.xp + 40 + (mine.xp - env.state.xp));
  check('the answer is kept and the other notes arrived', got.attempts.length === 41 && !!got.notes.other40);
  eq('the newest version is 41', P.hub.versions().slice(-1)[0], 41);
  // Both the list and the list after the push are old. No client can see that.
  // It must not lose anything when the truth comes back.
  P.hub.removeVersion(1);
  P.hub.removeVersion(2);
  await P.a.ev(ACT.answer('q1', true));
  var aMine = await P.a.live();
  P.hub.fault({ method: 'GET', path: /matching-refs/, times: 3, view: function (refs) {
    var m = new Map([[P.hub.ref(1), 'a'.repeat(40)]]);
    if (refs.has(P.hub.ref(2))) m.set(P.hub.ref(2), refs.get(P.hub.ref(2)));
    return m;
  } });
  await P.a.sync();
  P.hub.clearFaults();
  var before = P.hub.writes();
  await P.a.sync();
  var status = await P.a.status();
  eq('device 1 is asked instead of merging over a false agreement', status.mode, 'join');
  check('in plain words', /do not agree on what this device sent last/.test(status.line), status.line);
  eq('its data is untouched', synced(await P.a.live()), synced(aMine));
  eq('and nothing was sent', P.hub.writes(), before);
  await P.close();
});

test('two tabs: the second one, also with a stale memory, loses and doubles nothing', async function () {
  for (var deaf of [false, true]) {
    var tag = deaf ? 'deaf tab: ' : '';
    var P = await pair(), t2 = await P.A.open({ deaf: deaf });
    // Device 2 studies; tab 1 takes it in; tab 2 still shows the old numbers.
    await P.b.ev(ACT.answer('q0', true));
    await P.b.ev(ACT.study(500));
    await ok(P.b);
    await P.a.ev(ACT.answer('q1', true));
    await P.a.ev(ACT.study(5));
    var want = sum(numbers(richState()), numbers(await P.a.live()), numbers(await P.b.live()));
    eq(tag + 'tab 1 syncs', await P.a.sync(), 'ok');
    var before2 = numbers(await t2.live());
    await t2.ev(ACT.answer('q8', true));
    await t2.ev(ACT.study(70));
    var d = await t2.disk();
    eq(tag + 'answers after the second tab saved', d.attempts.length, want.attempts + 1);
    eq(tag + 'study seconds after the second tab saved', d.studyLog[TODAY], want.sec + 70);
    eq(tag + 'numbers both tabs raised', [d.today.answered, d.topics.mechanics.attempted], [want.answered + 1, want.topicN + 1]);
    var end = await settled(P, tag);
    eq(tag + 'all of it on the other device', [end.attempts.length, end.studyLog[TODAY]], [want.attempts + 1, want.sec + 70]);
    check(tag + 'tab 2 had really been behind, or was kept current', deaf ? before2.attempts < want.attempts : true);
    // Both tabs sync at once, again and again.
    for (var i = 0; i < 4; i++) {
      await P.a.ev(ACT.answer('q0', true));
      await t2.ev(ACT.answer('q1', true));
      await P.b.ev(ACT.answer('q5', true));
      await Promise.all([P.a.sync(), t2.sync(), P.b.sync()]);
    }
    end = await settled(P, tag + 'all at once');
    eq(tag + 'twelve more answers', end.attempts.length, want.attempts + 1 + 12);
    eq(tag + 'question counters', [end.questions.q0.attempts, end.questions.q1.attempts, end.questions.q5.attempts],
      [2 + 1 + 4, 2 + 1 + 4, 2 + 4]);
    await P.close();
  }
});

/* Each tab merges what the other wrote while the other merges what it wrote:
   then no single older text is the one both were made from. */
test('two tabs work at the same time, write by write, and lose and double nothing', async function () {
  var P = await pair({ only1: true }), t2 = await P.A.open();
  var N = 300, base = numbers(await P.a.live());
  function busy(q, extra) {
    return '(async function () { for (var i = 0; i < ' + N + '; i++) { ' + ACT.answer(q, true) + '; ' + extra +
      // Not setTimeout: a tab in the background gets one a second.
      '; var t = performance.now() + 2 + Math.random() * 8; while (performance.now() < t) await new Promise(function (r) { var c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }); } return 1; })()';
  }
  await Promise.all([P.a.ev(busy('q0', '')), t2.ev(busy('q1', ACT.study(1)))]);
  for (var i = 0; i < 3; i++) {
    await P.a.ev('PGRE.store.save(); 1');
    await sleep(60);
    await t2.ev('PGRE.store.save(); 1');
    await sleep(60);
  }
  var end = numbers(await P.a.live());
  eq('answers', end.attempts, base.attempts + 2 * N);
  eq('counters of tab 1', end.q0a, base.q0a + N);
  eq('counters of tab 2', [end.q1a, end.sec], [base.q1a + N, base.sec + N]);
  eq('both tabs the same', numbers(await t2.live()), end);
  await P.close();
});

/* The orders of events behind the case above, one by one, on the real state. */
test('two tabs: which older text both were made from', async function () {
  var P = await pair({ only1: true });
  var r = JSON.parse(await P.a.ev('(' + function () {
    var M = PGRE.syncMerge, st = M.clone(PGRE.store.state), out = {};
    function made(from, writes, xp, n) {   // a copy with more experience points, written as `writes`
      var s = M.clone(from);
      s.xp += xp;
      s.questions.q0.attempts += xp;
      s._sync.w = writes;
      if (n) {   // and with version n taken in, which brought 1000 more
        s.xp += 1000;
        s.questions.q0.attempts += 1000;
        s._sync.n = n;
        s._sync.base.xp += 1000;
        s._sync.base.q.q0[0] += 1000;
      }
      return s;
    }
    function text(s) { return { w: s._sync.w[0], line: s._sync.w, text: JSON.stringify(s) }; }
    function run(name, live, disk, texts) {
      M.mergeTabs(live, disk, texts);
      out[name] = [live.xp - st.xp, live.questions.q0.attempts - st.questions.q0.attempts, live._sync.n - st._sync.n, live._sync.w, live.questions.q1.attempts - st.questions.q1.attempts];
    }
    var x = made(st, ['x'], 0), a = made(x, ['a', 'x'], 1), t = made(x, ['t', 'x'], 10);
    var both = made(a, ['x'], 10);
    // Each has merged the other: a and t are both the newest text they share.
    run('each merged the other', made(both, ['m1', 'a', 't', 'x'], 100), made(both, ['m2', 't', 'a', 'x'], 200), [x, t, a].map(text));
    // A write both hold that this tab never saw: no double count, numbers of one side.
    run('a shared write that is not known', made(both, ['m1', 'a', 't', 'x'], 100), made(both, ['m2', 't', 'a', 'x'], 200), [x, t].map(text));
    var one = made(a, ['m1', 'a'], 100);
    var two = made(t, ['m2', 't'], 200), when = '2026-11-30T10:00:00.000Z';
    one.questions.q1.attempts += 7;
    // What only one of them has or has done.
    one.notes.only1 = two.notes.only2 = 'a note';
    one.achievements.only1 = two.achievements.only2 = when;
    one.flags.only1 = two.flags.only2 = true;
    one.plan.only1 = two.plan.only2 = { done: when, xpGranted: true };
    one.plan.both = { done: when, xpGranted: true };
    two.plan.both = { done: null };
    one.plan.both2 = { done: null };
    two.plan.both2 = { done: when, xpGranted: true };
    run('nothing known', one, two, []);
    out.records = ['notes', 'achievements', 'flags', 'plan'].map(function (k) { return !!one[k].only1 && !!one[k].only2; })
      .concat(one.plan.both.done === when, one.plan.both2.done === when);
    // Both took in version 2 of the hub, each by itself.
    run('the same version twice', made(x, ['v1', 'x'], 1, st._sync.n + 1), made(x, ['v2', 'x'], 10, st._sync.n + 1), [x].map(text));
    run('versions 2 and 2, then 3', made(made(x, ['v1', 'x'], 1, st._sync.n + 1), ['v3', 'v1', 'x'], 0, st._sync.n + 2),
      made(x, ['v2', 'x'], 10, st._sync.n + 1), [x].map(text));
    run('a version on one side only', made(x, ['v1', 'x'], 1, st._sync.n + 1), made(x, ['v2', 'x'], 10), [x].map(text));
    // After many writes the newest ones of both stay in the list.
    var many = [];
    for (var i = 0; i < 80; i++) many.push('old' + i);
    run('many writes', made(x, ['mine1', 'mine2'].concat(many).slice(0, 64), 1), made(x, ['other'].concat(many).slice(0, 64), 10),
      [text(made(x, many.slice(0, 64), 0))]);
    return JSON.stringify(out);
  } + ')()'));
  eq('each merged the other: all four changes once', r['each merged the other'].slice(0, 2), [311, 311]);
  check('a shared write that is not known: nothing twice', r['a shared write that is not known'][0] <= 311 && r['a shared write that is not known'][0] >= 111, r);
  eq('nothing known: notes, achievements, flags and plan of both are there', r.records, [true, true, true, true, true, true]);
  eq('nothing known: of each number the larger one', [r['nothing known'][0], r['nothing known'][1], r['nothing known'][4]], [210, 210, 7]);
  eq('the same version taken in by each: once', r['the same version twice'].slice(0, 3), [1011, 1011, 1]);
  eq('one side a version further', r['versions 2 and 2, then 3'].slice(0, 3), [2011, 2011, 2]);
  eq('only one side took one in', r['a version on one side only'].slice(0, 3), [1011, 1011, 1]);
  eq('many writes: the sum', r['many writes'].slice(0, 2), [11, 11]);
  check('and the newest of both are kept', ['mine1', 'mine2', 'other'].every(function (w) { return r['many writes'][3].indexOf(w) !== -1; }), r['many writes'][3]);
  await P.close();
});

test('two tabs without Web Locks: the lease keeps one of them syncing', async function () {
  var P = await pair({ only1: true });
  await P.a.close();
  var t1 = await P.A.open({ noLocks: true }), t2 = await P.A.open({ noLocks: true });
  await t1.ev(ACT.answer('q0', true));
  P.hub.fault({ method: 'POST', path: /git\/blobs$/, delay: 600 });
  var first = t1.sync();
  await sleep(200);
  var writes = P.hub.requests.length;
  await t2.ev('window.dispatchEvent(new Event("online")); 1');
  await sleep(250);
  eq('the second tab keeps still meanwhile', P.hub.requests.length, writes);
  eq('the first one finishes', await first, 'ok');
  eq('then the second one may', await t2.sync(), 'ok');
  eq('one version', P.hub.versions(), [1, 2]);
  await P.close();
});

test('two tabs write in the same instant: no double count', async function () {
  for (var times of [1, 12]) {   // 12: the blind tab's write then counts as the newer one
  var P = await pair(), t2 = await P.A.open({ deaf: true });
  // Tab 2 reads the disk, tab 1 takes in the other device, tab 2 writes over it.
  await P.b.ev(ACT.answer('q0', true));
  await P.b.ev(ACT.study(900));
  await ok(P.b);
  var theirs = numbers(await P.b.live());
  var oldText = await t2.ev('localStorage.getItem("pgre-state-v1")');
  eq('tab 1 syncs', await P.a.sync(), 'ok');
  var rev = (await P.a.disk())._rev;
  await t2.ev('(function () { var real = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { ' +
    'if (k === "pgre-state-v1") return ' + JSON.stringify(oldText) + '; return real.call(this, k); };' +
    'PGRE.store.state.studyLog[' + JSON.stringify(TODAY) + '] += 3; for (var i = 0; i < ' + times + '; i++) PGRE.store.save(); Storage.prototype.getItem = real; })(); 1');
  if (times > 1) check('the blind write counts as newer', rev < (await P.a.disk())._rev);
  eq('tab 1 saves again', await P.a.ev(ACT.study(0)), 1);
  var end = await settled(P, times + ' writes');
  check('seconds of the other device are there once', end.studyLog[TODAY] === theirs.sec || end.studyLog[TODAY] === theirs.sec + 3, [end.studyLog[TODAY], theirs.sec]);
  eq('answers once', end.attempts.length, theirs.attempts);
  eq('question counter once', end.questions.q0.attempts, theirs.q0a);
  await P.close();
  }
});

test('a save that fails, and the rollback after it, keep agreement and numbers together', async function () {
  var P = await pair(), t2 = await P.A.open({ deaf: true });
  await P.b.ev(ACT.answer('q0', true));
  await P.b.ev(ACT.study(400));
  await ok(P.b);
  // Tab 1 grades (checkpoint), tab 2 meanwhile takes in the other device, the save of tab 1 fails.
  var n0 = await P.a.ev('(window.__cp = PGRE.store.checkpoint(), PGRE.store.state._sync.n)');
  eq('tab 2 syncs', await t2.sync(), 'ok');
  await P.a.ev('(function () { var real = Storage.prototype.setItem; Storage.prototype.setItem = function () { throw new Error("full"); };' +
    'PGRE.store.state.studyLog[' + JSON.stringify(TODAY) + '] += 55; PGRE.store.save(); PGRE.store.rollback(window.__cp); Storage.prototype.setItem = real; })(); 1');
  var live = await P.a.live();
  check('after the rollback agreement and numbers are of one moment', live.attempts.length === (live._sync.n === n0 ? 40 : 41), [n0, live._sync.n, live.attempts.length]);
  await P.a.ev(ACT.study(7));
  var end = await settled(P);
  eq('seconds: the lost ones gone, the others once', end.studyLog[TODAY], 600 + 400 + 7);
  eq('answers', end.attempts.length, 41);
  // The sync's own save fails: nothing half done.
  await P.b.ev(ACT.answer('q1', true));
  await ok(P.b);
  var before = canon(await P.a.live());
  await P.a.ev('window.__real = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === "pgre-state-v1") throw new Error("full"); return window.__real.call(this, k, v); }; 1');
  var r = await P.a.sync();
  check('no room: said plainly', /no room left/.test(r), r);
  eq('no room: memory untouched', canon(await P.a.live()), before);
  await P.a.ev('Storage.prototype.setItem = window.__real; 1');
  end = await settled(P, 'with room again');
  eq('answers', end.attempts.length, 42);
  await P.close();
});

test('little room: the extra browser copy gives way to the study data', async function () {
  var P = await pair({ only1: true });
  await P.a.ev('localStorage.setItem("pgre-state-v1-backup", localStorage.getItem("pgre-state-v1")); 1');
  await P.a.ev('window.__real = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === "pgre-state-v1" && localStorage.getItem("pgre-state-v1-backup")) throw new Error("full"); return window.__real.call(this, k, v); }; 1');
  await P.a.ev(ACT.answer('q0', true));
  eq('the answer is on disk', (await P.a.disk()).attempts.length, 41);
  check('no warning that saving fails', await P.a.ev('PGRE.store.canWrite()'));
  await P.close();
});

async function typeReset(tab, sel) {
  await tab.go('#/settings');
  await tab.click(sel);
  await tab.type('#reset-confirm-in', 'RESET');
  await tab.click('#reset-yes');
}

test('wipe: sync pauses; "Get the synced data back"', async function () {
  var P = await pair();
  var before = synced(await P.a.live()), writes = P.hub.writes();
  await typeReset(P.a, '#reset-all-btn');
  await P.a.until('PGRE.sync.status().mode === "paused"', 'the pause');
  eq('device 1 is empty now', (await P.a.live()).xp, 0);
  eq('Sync now does nothing while paused', await P.a.sync(), 'ok');
  await P.a.ev('window.dispatchEvent(new Event("pagehide")); 1');
  await sleep(150);
  eq('nothing was sent', P.hub.writes(), writes);
  eq('device 2 syncs and keeps everything', await P.b.sync(), 'ok');
  eq('device 2', synced(await P.b.live()), before);
  await P.a.load('#/settings');
  await P.a.until('PGRE.sync.status().mode === "paused"', 'still paused after a reload');
  check('the cards were not wiped a second time by the reload', (await P.a.live())._sync.paused === 'wipe');
  await P.b.ev(ACT.answer('q0', true));
  await ok(P.b);
  await P.a.click('[data-sync="back"]');
  await P.a.until('PGRE.sync.status().mode === "on"', 'the data to come back');
  await idle(P.a);
  eq('everything is back, with what device 2 added', synced(await P.a.live()), synced(await P.b.live()));
  eq('a safety copy of the empty state was kept', (await P.a.copies()).length, 1);
  await settled(P, 'after back');
  await P.close();
});

test('wipe: "Use this device\'s data everywhere" and the safety copy on the other device', async function () {
  var P = await pair();
  await P.b.ev(ACT.note('q30', 'only on device 2, not sent yet'));
  var beforeB = synced(await P.b.live());
  await typeReset(P.a, '#reset-cards-btn');
  await P.a.until('PGRE.sync.status().mode === "paused"', 'the pause');
  await P.a.click('[data-sync="everywhere"]');
  await P.a.until('PGRE.sync.status().mode === "on"', 'device 1 to send its data');
  await idle(P.a);
  var env = await openVersion(P.hub, P.code, P.hub.versions().slice(-1)[0]);
  eq('a new start of the data', env.gen, 2);
  eq('without cards', Object.keys(env.state.cards).length, 0);
  // Device 2 is in the middle of something: it waits.
  await P.b.go('#/formulas');
  eq('device 2 syncs', await P.b.sync(), 'ok');
  check('device 2 keeps its data while the student works', Object.keys((await P.b.live()).cards).length === 25);
  check('and says so', /started the data anew/.test((await P.b.status()).line), (await P.b.status()).line);
  // No safety copy can be stored: then the data stays.
  await P.b.ev('window.__bad = 1e9; (function (real) { IDBDatabase.prototype.transaction = function () { ' +
    'if (this.name === "life-studio-sync" && window.__bad-- > 0) throw new DOMException("lost", "InvalidStateError"); return real.apply(this, arguments); }; })(IDBDatabase.prototype.transaction); 1');
  await P.b.go('#/');
  await P.b.until('PGRE.sync.status().error === "copy"', 'device 2 to say that no safety copy is possible');
  check('without a safety copy nothing is changed', Object.keys((await P.b.live()).cards).length === 25);
  // The connection to the browser's database is lost once, as on iPhones: opened again.
  await P.b.go('#/formulas');
  await P.b.ev('window.__bad = 1; 1');
  eq('device 2 syncs again', await P.b.sync(), 'ok');
  await P.b.go('#/');
  await P.b.until('Object.keys(PGRE.store.state.cards).length === 0', 'device 2 to take it after leaving the page');
  await P.b.until('PGRE.store.state._sync.gen === 2', 'the new start');
  var copies = await P.b.copies();
  check('device 2 kept a safety copy first (join copy + this one)', copies.length === 2 && /replaced/.test(copies[0].why), copies);
  await settled(P, 'new start');
  // The unsent note of device 2 is in its safety copy and can be had back.
  await P.b.go('#/settings');
  await P.b.until('!!document.querySelector("[data-synccopy]")', 'the safety copies in Settings');
  await P.b.click('[data-synccopy]');
  await P.b.until('PGRE.sync.status().mode === "paused"', 'a restore pauses sync');
  eq('the restored state is what device 2 had', synced(await P.b.live()), beforeB);
  check('restoring kept the present state too', (await P.b.copies()).length === 3);
  await P.b.until('!!document.querySelector(\'[data-sync="everywhere"]\')', 'the question');
  await P.b.click('[data-sync="everywhere"]');
  await P.b.until('PGRE.sync.status().mode === "on"', 'device 2 to send it everywhere');
  await idle(P.b);
  await P.a.go('#/');
  await P.a.sync();
  eq('device 1 has the cards and the note again', synced(await P.a.live()), beforeB);
  await settled(P, 'after both');
  var copiesB = await P.b.copies(), copiesA = await P.a.copies();
  check('at most five safety copies', copiesB.length <= 5 && copiesA.length <= 5, [copiesA.length, copiesB.length]);
  check('the copy with the unsent note of device 2 is kept', copiesB.some(function (c) { return /replaced/.test(c.why); }), copiesB);
  await P.close();
});

test('wipe: an import pauses too; two devices that both start anew; a lost answer', async function () {
  var P = await pair();
  var exported = await P.a.ev('PGRE.store.exportJSON()');
  await P.a.ev('PGRE.store.importJSON(' + JSON.stringify(exported) + '); 1');
  eq('a restored file pauses', (await P.a.status()).mode, 'paused');
  P.hub.fault({ method: 'POST', path: /git\/refs$/, dropAfter: true });
  var r = await P.a.ev('PGRE.sync.choose("everywhere").then(function () { return "ok"; }, function (e) { return e.message; })');
  check('the answer is lost', r !== 'ok', r);
  await P.a.load('#/');
  await P.a.until('PGRE.store.state._sync.gen === 2', 'the interrupted send to finish');
  eq('it is finished after a reload', [(await P.a.status()).mode, (await P.a.live())._sync.gen], ['on', 2]);
  // Device 2 wiped as well, before it saw the new start.
  await P.b.ev('PGRE.store.importJSON(' + JSON.stringify(exported) + '); 1');
  r = await P.b.ev('PGRE.sync.choose("everywhere").then(function () { return "ok"; }, function (e) { return e.message; })');
  check('device 2 is not allowed to overwrite the other new start', /Another device has also started/.test(r), r);
  eq('the hub kept generation 2', (await openVersion(P.hub, P.code, P.hub.versions().slice(-1)[0])).gen, 2);
  r = await P.b.ev('PGRE.sync.choose("back").then(function () { return "ok"; }, function (e) { return e.message; })');
  eq('it can get the data back', r, 'ok');
  await settled(P, 'both again');
  await P.close();
});

/* Device 1 empties its data and sends it everywhere: a new start. */
async function newStart(tab) {
  await typeReset(tab, '#reset-all-btn');
  await tab.until('PGRE.sync.status().mode === "paused"', 'the pause');
  await tab.click('[data-sync="everywhere"]');
  await tab.until('PGRE.sync.status().mode === "on"', 'the new start to be sent');
  await idle(tab);
}
async function takeStart(tab, gen) {
  await tab.go('#/');
  eq('device 2 syncs', await tab.sync(), 'ok');
  await tab.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + gen, 'device 2 to take new start ' + gen);
}

/* Another device, or anyone who holds the pairing code, starts the data anew
   with empty data, again and again. Device 2 had nothing unsent: the copy of
   its real data stays, is listed in Settings and can be restored. */
test('safety copies: four new starts with empty data keep the copy of the real data', async function () {
  var P = await pair();
  var real = synced(await P.b.live());
  for (var gen = 2; gen <= 5; gen++) {
    await newStart(P.a);
    await takeStart(P.b, gen);
  }
  var copies = await P.b.copies();
  check('at most five safety copies', copies.length <= 5, copies.length);
  var rich = copies.filter(function (c) { return c.summary && c.summary.answers === real.attempts.length; });
  check('the copy of the real data is kept', rich.length === 1, copies.map(function (c) { return c.summary; }));
  // A round that stored its copy and then could not save: the next round
  // does not store the same copy a second time.
  await newStart(P.a);
  await P.b.go('#/');
  await P.b.ev('window.__realSet = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { ' +
    'if (k === "pgre-state-v1") throw new DOMException("full", "QuotaExceededError"); return window.__realSet.call(this, k, v); }; 1');
  var r = await P.b.sync();
  check('the save fails', /no room/.test(r), r);
  var ids = (await P.b.copies()).map(function (c) { return c.id; });
  await P.b.ev('Storage.prototype.setItem = window.__realSet; 1');
  await takeStart(P.b, 6);
  eq('the same copy is not stored twice', (await P.b.copies()).map(function (c) { return c.id; }), ids);
  // Listed in Settings, and restorable from there.
  rich = (await P.b.copies()).filter(function (c) { return c.summary && c.summary.answers === real.attempts.length; });
  check('the copy of the real data is still kept', rich.length === 1);
  if (rich.length === 1) {
    await P.b.go('#/settings');
    await P.b.until('!!document.querySelector(\'[data-synccopy="' + rich[0].id + '"]\')', 'the copy of the real data in Settings');
    await P.b.click('[data-synccopy="' + rich[0].id + '"]');
    await P.b.until('PGRE.sync.status().mode === "paused"', 'a restore pauses sync');
    eq('the restored data is the real data', synced(await P.b.live()), real);
  }
  await P.close();
});

/* Device 2 studies on top of a new start and has not sent it when the next
   new starts arrive: that copy is not pushed out by the newer ones, nor by
   the copy with the most data. */
test('safety copies: the copy with unsent work of this device outlives newer copies', async function () {
  var P = await pair();
  var real = synced(await P.b.live());
  await newStart(P.a);
  await takeStart(P.b, 2);
  for (var i = 0; i < 3; i++) await P.b.ev(ACT.answer('q' + i, true));
  var mine = synced(await P.b.live());
  eq('three unsent answers', mine.attempts.length, 3);
  for (var gen = 3; gen <= 6; gen++) {
    await newStart(P.a);
    await takeStart(P.b, gen);
  }
  var copies = await P.b.copies();
  check('at most five safety copies', copies.length <= 5, copies.length);
  var own = copies.filter(function (c) { return c.summary && c.summary.answers === 3; });
  check('the copy with the unsent answers is kept', own.length === 1, copies.map(function (c) { return c.summary; }));
  check('and the copy of the real data', copies.some(function (c) { return c.summary && c.summary.answers === real.attempts.length; }));
  if (own.length) {
    eq('it can be restored', await P.b.ev('PGRE.sync.restoreSafetyCopy(' + own[0].id + ').then(function () { return "ok"; }, function (e) { return e.message; })'), 'ok');
    eq('with the unsent answers', synced(await P.b.live()), mine);
  }
  await P.close();
});

/* Anyone who holds the pairing code can mark a new start as made by the way
   out (rescue), again and again, with more study data than the real one. The
   copy taken before such a start is kept as own work only when this device
   pushed since it last took the synced data: else the run of starts would
   push out the copy of the real data. */
test('safety copies: four rescue starts in a row, with no push of this device between them, keep the copy of the real data', async function () {
  var P = await pair();
  await P.b.ev(ACT.answer('q0', true));
  await ok(P.b);   // device 2 pushed since it joined
  var real = synced(await P.b.live()), top = P.hub.versions().slice(-1)[0];
  var good = await openVersion(P.hub, P.code, top);
  for (var k = 1; k <= 4; k++) {
    // More answers than the real data: the copy of the real data is not the one with the most data.
    var st = JSON.parse(JSON.stringify(good.state)), rows = st.attempts.slice(0, 40);
    for (var i = 0; i < 20 + k; i++) {
      var row = JSON.parse(JSON.stringify(rows[i % rows.length]));
      row.ts = iso(2, k * 1000 + i);
      row.qid = 'forged-' + k + '-' + i;
      st.attempts.push(row);
    }
    var n = ++top, gen = 10 + k;
    P.hub.putVersion(n, await forge(P.code, n, JSON.stringify({ v: 1, gen: gen, n: n, lastOps: {}, state: st, rescue: true })));
    await P.b.go('#/');
    eq('start ' + k + ': device 2 syncs', await P.b.sync(), 'ok');
    await P.b.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + gen, 'device 2 to take start ' + k);
    eq('start ' + k + ': device 2 sends nothing', P.hub.versions().slice(-1)[0], n);
  }
  var copies = await storedCopies(P.b), made = copies.filter(function (c) { return /could not be opened/.test(c.why); });
  check('at most five safety copies', copies.length <= 5, copies);
  check('the copy of the real data is kept', copies.some(function (c) { return c.answers === real.attempts.length; }), copies);
  eq('the copies before the four starts: only the first, of the real data, is kept as own work; the others hold nothing unsent',
    made.map(function (c) { return [c.answers === real.attempts.length, c.own]; }), [[true, true], [false, false], [false, false], [false, false]]);
  await P.close();
});

test('tampered, replayed and foreign sealed files are refused and change nothing', async function () {
  var P = await pair();
  await P.b.ev(ACT.answer('q0', true));
  await ok(P.b);
  await P.a.sync();
  var before = canon(await P.a.disk()), writes;
  var v1 = await forgeSealed(P.code, 1, JSON.stringify(await openVersion(P.hub, P.code, 1)));
  var v2 = await forgeSealed(P.code, 2, JSON.stringify(await openVersion(P.hub, P.code, 2)));
  var bad = Buffer.from(v2);
  bad[40] ^= 1;
  var otherKey = 'LS1.' + Buffer.from(JSON.stringify(['o', 'r', 't', Buffer.alloc(32, 7).toString('base64url')])).toString('base64url') + '.xxxxxx';
  var tries = [['one bit changed', bad], ['an old file under a new number', v2], ['the first file under a new number', v1],
    ['cut short', v2.subarray(0, 20)], ['empty', Buffer.alloc(0)], ['noise', Buffer.alloc(500, 3)],
    ['made with another key', await forgeSealed(otherKey, 3, JSON.stringify({ v: 1, gen: 1, n: 3, lastOps: {}, state: richState() }))]];
  for (var t of tries) {
    P.hub.putVersion(3, t[1]);
    writes = P.hub.writes();
    var r = await P.a.sync();
    check(t[0] + ': refused in plain words', /could not be opened/.test(r), r);
    eq(t[0] + ': nothing changed', canon(await P.a.disk()), before);
    eq(t[0] + ': automatic sync stands still', (await P.a.status()).error, 'decrypt');
    eq(t[0] + ': nothing was sent', P.hub.writes(), writes);
    P.hub.removeVersion(3);
  }
  await P.a.ev(ACT.answer('q1', true));
  await settled(P, 'afterwards');
  await P.close();
});

test('damaged and replayed plain files are refused and change nothing', async function () {
  var P = await pair();
  await P.b.ev(ACT.answer('q0', true));
  await ok(P.b);
  await P.a.sync();
  var before = canon(await P.a.disk()), v1 = P.hub.bytes(1), v2 = P.hub.bytes(2), notText = Buffer.from(v2);
  notText[v2.indexOf('PLAINTEXT-MARKER')] = 0xff;
  var tries = [['an old file under a new number', v2], ['the first file under a new number', v1], ['cut short', v2.subarray(0, v2.length - 9)],
    ['empty', Buffer.alloc(0)], ['not text', notText], ['a sealed file under the plain name', await forgeSealed(P.code, 3, '{}')]];
  for (var t of tries) {
    P.hub.putVersion(3, Object.assign(Buffer.from(t[1]), { plain: true }));
    var writes = P.hub.writes(), r = await P.a.sync();
    check(t[0] + ': refused in plain words', /cannot use what is in it/.test(r), r);
    eq(t[0] + ': nothing changed', canon(await P.a.disk()), before);
    eq(t[0] + ': automatic sync stands still', (await P.a.status()).error, 'unusable');
    eq(t[0] + ': nothing was sent', P.hub.writes(), writes);
    P.hub.removeVersion(3);
  }
  await P.a.ev(ACT.answer('q1', true));
  await settled(P, 'afterwards');
  await P.close();
});

test('nothing is sent to a public repository', async function () {
  var hub = createMockHub();
  await hub.listen();
  hub.private = false;
  var A = await device(1, hub, { seed: richState() }), a = await A.open();
  await connectFirst(a, hub);
  await a.click('[data-sync="seed"]');
  await a.until('PGRE.sync.status().error === "public"', 'the first push to be refused');
  eq('the first push: nothing was sent', hub.writes(), 0);
  await a.until('/repository is public/.test(document.querySelector("#sync-card").textContent)', 'the reason in Settings');
  hub.private = true;
  eq('private now: Sync now sends', await a.sync(), 'ok');
  eq('version 1 is there', hub.versions(), [1]);
  // Made public later, between two pushes of the same page.
  hub.private = false;
  await a.ev(ACT.answer('q0', true));
  var writes = hub.writes(), r = await a.sync();
  check('made public later: refused in plain words', /repository is public/.test(r) && /No new version was published/.test(r), r);
  eq('made public later: nothing was sent', hub.writes(), writes);
  hub.private = true;
  eq('private again: it goes out', await a.sync(), 'ok');
  eq('with the answer', (await openVersion(hub, '', 2)).state.attempts.length, 41);
  // Made public while the upload is under way: the version never gets its branch.
  await a.ev(ACT.answer('q1', true));
  hub.fault({ method: 'POST', path: /git\/commits$/, before: function () { hub.private = false; } });
  r = await a.sync();
  check('made public during the upload: refused', /repository is public/.test(r), r);
  eq('made public during the upload: no new version', hub.versions(), [1, 2]);
  check('the push waits', await a.ev('!!PGRE.store.state._sync.pending'));
  r = await a.sync();
  check('the waiting push is refused too', /repository is public/.test(r), r);
  eq('and still no new version', hub.versions(), [1, 2]);
  hub.private = true;
  eq('private again: the waiting push goes out', await a.sync(), 'ok');
  eq('each answer once', (await openVersion(hub, '', hub.versions().slice(-1)[0])).state.attempts.length, 42);
  await A.close();
  await hub.close();
});

test('sealed versions of a build before format 2 still load: join, round, pairing code; what goes out is plain', async function () {
  var P = await pair({ only1: true });
  var env = await openVersion(P.hub, P.code, 1);
  async function sealed(n, change) {
    var e = JSON.parse(JSON.stringify(env));
    e.n = n;
    e.format = 1;
    change(e.state);
    P.hub.putVersion(n, await forgeSealed(P.code, n, JSON.stringify(e)));
    eq('version ' + n + ' is a sealed file', P.hub.fileName(n), 'state.b64');
  }
  await sealed(2, function (st) { st.notes.old2 = { text: 'from an older build', updatedAt: iso(0) }; });
  eq('a round takes it in', await P.a.sync(), 'ok');
  eq('its note is here', (await P.a.live()).notes.old2.text, 'from an older build');
  P.B = await device(2, P.hub);
  P.b = await P.B.open();
  // A complete code with another data key does not open a sealed version.
  var got = JSON.parse(Buffer.from(P.code.split('.')[1], 'base64url').toString());
  got[3] = Buffer.alloc(32, 7).toString('base64url');
  var body = Buffer.from(JSON.stringify(got)).toString('base64url');
  var sum = Buffer.from(await webcrypto.subtle.digest('SHA-256', Buffer.from(body))).toString('base64url').slice(0, 6);
  await pasteCode(P.b, 'LS1.' + body + '.' + sum);
  await P.b.until('!document.querySelector("#sync-error").hidden', 'the message');
  check('a code with another key is refused', /could not be opened/.test(await P.b.text('#sync-error')), await P.b.text('#sync-error'));
  eq('and nothing is stored', await P.b.ev('localStorage.getItem("life-studio-sync-config-v1")'), null);
  await pasteCode(P.b, P.code);
  await P.b.click('[data-sync="use"]');
  await P.b.until('PGRE.sync.status().mode === "on"', 'device 2 to join over a sealed version');
  await idle(P.b);
  await P.b.go('#/');
  await P.a.go('#/');
  eq('device 2 has the note', (await P.b.live()).notes.old2.text, 'from an older build');
  await P.b.ev(ACT.answer('q1', true));
  await settled(P, 'after the sealed version');
  var top = P.hub.versions().slice(-1)[0];
  check('a new version was sent', top > 2, top);
  eq('it is plain', P.hub.fileName(top), 'state.json');
  eq('and holds the note', JSON.parse(P.hub.bytes(top).toString()).state.notes.old2.text, 'from an older build');
  await P.close();
});

test('a malicious state is refused and changes nothing', async function () {
  var P = await pair(), good = await openVersion(P.hub, P.code, 1);
  function env(change, text) {
    var e = JSON.parse(JSON.stringify(good));
    e.n = 2;
    if (change) change(e);
    return text ? text(JSON.stringify(e)) : JSON.stringify(e);
  }
  var into = function (key) { return function (s) { return s.replace('"notes":{', '"notes":{"' + key + '":{"polluted":true},'); }; };
  var cases = {
    'not an object': '[1,2,3]', 'not JSON': '{"v":1,', 'null': 'null', 'other format': env(function (e) { e.v = 2; }),
    'number in the envelope differs': env(function (e) { e.n = 9; }), 'no generation': env(function (e) { delete e.gen; }),
    'fractional generation': env(function (e) { e.gen = 1.5; }), 'lastOps is a list': env(function (e) { e.lastOps = []; }),
    'no state': env(function (e) { delete e.state; }), 'xp is text': env(function (e) { e.state.xp = '9'; }),
    'xp is negative': env(function (e) { e.state.xp = -1; }), 'attempts is an object': env(function (e) { e.state.attempts = {}; }),
    'an attempt is null': env(function (e) { e.state.attempts.push(null); }), 'cards is a list': env(function (e) { e.state.cards = []; }),
    'a card is text': env(function (e) { e.state.cards.c1 = 'x'; }), 'study seconds are text': env(function (e) { e.state.studyLog[TODAY] = '<img src=x onerror=alert(1)>'; }),
    'a counter is text': env(function (e) { e.state.questions.q0.attempts = '7'; }), 'cards missing': env(function (e) { delete e.state.cards; }),
    'markers missing (would wipe the cards at the next start)': env(function (e) { e.state.migrations = {}; }),
    'today is null': env(function (e) { e.state.today = null; }), 'a setting has another type': env(function (e) { e.state.settings.pageWidth = {}; }),
    'a setting is a list': env(function (e) { e.state.settings.theme = ['x']; }), 'streak is text': env(function (e) { e.state.streak = 'x'; }),
    'an exam is broken': env(function (e) { e.state.exams[0].order = 'x'; }), 'review rows are numbers': env(function (e) { e.state.cardReviews = [1]; }),
    '__proto__': env(null, into('__proto__')), 'constructor': env(null, into('constructor')), 'prototype': env(null, into('prototype')),
    '__proto__ at the top': env(null, function (s) { return s.replace('"state":{', '"state":{"__proto__":{"polluted":true},'); }),
    '__proto__ in lastOps': env(null, function (s) { return s.replace('"lastOps":{', '"lastOps":{"__proto__":"x",'); }),
    'nested very deep': env(null, function (s) { return s.replace('"notes":{', '"notes":{"deep":' + '['.repeat(5000) + ']'.repeat(5000) + ','); })
  };
  await P.a.sync();
  var before = canon(await P.a.disk());
  for (var name of Object.keys(cases)) {
    P.hub.putVersion(2, await forge(P.code, 2, cases[name]));
    var r = await P.a.sync();
    check(name + ': refused', (name === 'other format'   // another envelope layout counts as a newer format
      ? /^error: A newer version of Life Studio wrote the synced data/ : /^error: .*(not a study state|could not be opened)/).test(r), r);
    eq(name + ': nothing changed', canon(await P.a.disk()), before);
    check(name + ': no pollution', await P.a.ev('({}).polluted === undefined'));
    P.hub.removeVersion(2);
  }
  // Unpacks to far more than 20 MB: stopped while unpacking.
  P.hub.putVersion(2, await forge(P.code, 2, Buffer.alloc(300 * 1024 * 1024, 32)));
  var big = await P.a.sync();
  check('a file that unpacks to 300 MB is refused', /larger than this app accepts/.test(big), big);
  eq('and nothing changed', canon(await P.a.disk()), before);
  P.hub.removeVersion(2);
  // An older generation.
  P.hub.putVersion(2, await forge(P.code, 2, env(function (e) { e.state.xp = 1; })));
  await P.a.ev('PGRE.store.state._sync.gen = 3; PGRE.store.save(); 1');
  var r2 = await P.a.sync();
  check('a state of an older start is refused', /older start/.test(r2), r2);
  eq('xp untouched', (await P.a.live()).xp, good.state.xp);
  await P.close();
});

test('access key: wrong, expired, replaced without joining again', async function () {
  var hub = createMockHub();
  await hub.listen();
  var A = await device(1, hub, { seed: richState() }), a = await A.open();
  await connectFirst(a, hub, { token: 'wrong-token-123456' });
  await a.until('!document.querySelector("#sync-error").hidden', 'the message');
  check('a wrong key is refused in plain words', /did not accept this access key/.test(await a.text('#sync-error')), await a.text('#sync-error'));
  eq('nothing was stored', await a.ev('localStorage.getItem("life-studio-sync-config-v1")'), null);
  await A.close();
  await hub.close();

  var P = await pair();
  await P.a.ev(ACT.answer('q0', true));
  var want = canon(synced(await P.a.live())), n0 = P.hub.requests.length;
  P.hub.token = 'a-completely-new-token';            // the old one expired
  var r = await P.a.sync();
  check('expired: plain words and what to do', /expired or was deleted/.test(r) && /Replace the access key/.test(r), r);
  await P.a.ev('window.dispatchEvent(new Event("online")); 1');
  await sleep(200);
  eq('automatic sync stands still', P.hub.requests.slice(n0).filter(function (q) { return q.method !== 'OPTIONS'; }).length, 1);
  var s0 = canon((await P.a.disk())._sync.base);
  await P.a.go('#/settings');
  check('Settings shows it', /expired or was deleted/.test(await P.a.text('#sync-line')));
  await P.a.click('[data-sync="token"]');
  await P.a.type('#sync-token-new', 'a-completely-new-token');
  await P.a.ev('PGRE.studyTime.resetBeat(); window.__base = JSON.stringify(PGRE.store.state._sync.base); 1');
  await P.a.click('[data-sync="savetoken"]');
  await P.a.until('PGRE.sync.status().error === ""', 'the new key to work');
  check('the study data did not change', canon(synced(await P.a.live())) === want, diff(synced(await P.a.live()), JSON.parse(want)));
  eq('no question to join again', (await P.a.status()).mode, 'on');
  check('the agreement is the same or newer', canon((await P.a.disk())._sync.base) === s0 || (await P.a.disk())._sync.n > 1);
  // Device 2 gets the new key by pasting the pairing code again.
  var code = await pairingCode(P.a);
  check('device 2 is told too', /expired or was deleted/.test(await P.b.sync()));
  await P.b.go('#/settings');
  await P.b.click('[data-sync="paste"]');
  await P.b.type('#sync-code', code);
  await P.b.click('[data-sync="repair"]');
  await P.b.until('PGRE.sync.status().error === "" && PGRE.sync.status().mode === "on"', 'device 2 to go on');
  await settled(P, 'with the new key');
  // Codes that are not complete or not right.
  var C = await device(2, P.hub), c = await C.open();
  for (var broken of [code.slice(0, -3), code.replace('LS1', 'LS2'), 'hello', code.slice(0, 30) + (code[30] === 'A' ? 'B' : 'A') + code.slice(31)]) {
    var e = await c.ev('PGRE.sync.usePairingCode(' + JSON.stringify(broken) + ').then(function () { return "taken"; }, function (x) { return x.message; })');
    check('a broken code is refused', /not a complete pairing code/.test(e), e);
  }
  await C.close();
  await P.close();
});

/* A script of the page may set window.__LS_SYNC_API at any time. Chrome sends
   *.localhost to this computer, so `other` really answers under these names. */
test('another address than GitHub\'s counts only on this computer', async function () {
  var P = await pair({ only1: true });
  var other = createMockHub({ token: P.hub.token });
  await other.listen();
  var there = new URL(other.url).port, here = new URL(P.hub.url).port;
  for (var url of ['http://other.localhost:' + there, 'http://127.0.0.1.other.localhost:' + there,
    'http://localhost.other.localhost:' + there, 'http://localhost.:' + there, 'http://127.0.0.1@other.localhost:' + there,
    'ws://localhost:' + there, 'other.localhost:' + there]) {
    await P.a.ev('window.__LS_SYNC_API = ' + JSON.stringify(url) + '; 1');
    await P.a.ev(ACT.answer('q0', true));
    P.A.asked.length = other.requests.length = 0;
    var r = await P.a.sync();
    eq(url + ': no request and no access key arrive there', other.requests.map(function (q) { return [q.method, q.headers.authorization || '']; }), []);
    check(url + ': GitHub itself is asked, and is out of reach in this test', /could not be reached/.test(r) && P.A.asked.length > 0 &&
      P.A.asked.every(function (u) { return u.indexOf('https://api.github.com/repos/') === 0; }), [r, P.A.asked]);
  }
  // The first connection, where the access key is typed in.
  var B = await device(2, { url: 'http://other.localhost:' + there }), b = await B.open();
  other.requests.length = 0;
  await connectFirst(b, P.hub);
  await b.until('!document.querySelector("#sync-error").hidden', 'the message');
  eq('a typed access key does not go there either', other.requests.length, 0);
  check('and the device is not connected', await b.ev('localStorage.getItem("life-studio-sync-config-v1") === null'));
  await B.close();
  for (var mine of ['http://localhost:' + here, 'http://127.0.0.1:' + here]) {
    var n = P.hub.requests.length;
    await P.a.ev('window.__LS_SYNC_API = ' + JSON.stringify(mine) + '; 1');
    eq(mine + ' counts', [await P.a.sync(), P.hub.requests.length > n], ['ok', true]);
  }
  await other.close();
  await P.close();
});

test('answers of GitHub: no permission, rate limits, missing, empty, broken, unreachable', async function () {
  var P = await pair();
  await P.a.ev(ACT.answer('q0', true));
  async function tryIt(rule, text, mode, what) {
    P.hub.fault(Object.assign({ times: 5 }, rule));
    var r = await P.a.sync();
    check(what + ': plain words', text.test(r), r);
    eq(what + ': ' + (mode ? 'stands still' : 'goes on by itself'), (await P.a.status()).error, mode);
    P.hub.clearFaults();
  }
  var list = { method: 'GET', path: /matching-refs/ };
  await tryIt(Object.assign({ status: 403, body: { message: 'Resource not accessible by personal access token' } }, list), /may not write/, 'forbidden', '403 without permission');
  await tryIt(Object.assign({ status: 404 }, list), /was not found/, 'missing', '404');
  await tryIt(Object.assign({ status: 409, body: { message: 'Git Repository is empty.' } }, list), /created with a README/, 'empty-repo', 'an empty repository');
  await tryIt(Object.assign({ status: 500 }, list), /GitHub has a problem/, '', '500');
  await tryIt(Object.assign({ dropBefore: true }, list), /could not be reached/, '', 'no connection');
  await tryIt(Object.assign({ status: 200, body: { message: 'hello from a hotel network' } }, list), /unexpected answer/, '', 'a 200 that is not a list');
  await tryIt({ method: 'POST', path: /git\/blobs/, status: 200, body: { hello: 1 } }, /unexpected answer/, '', 'a 200 that is not an upload');
  // Rate limits: wait as long as GitHub says, even when the user presses again.
  var limits = [[403, { 'Retry-After': '2' }, 'You have exceeded a secondary rate limit'], [429, { 'Retry-After': '2' }, 'Too many'],
    [403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600) }, 'API rate limit exceeded']];
  for (var l of limits) {
    P.hub.fault({ method: 'GET', path: /matching-refs/, status: l[0], headers: l[1], body: { message: l[2] } });
    var r = await P.a.sync();
    check(l[2] + ': says when it goes on', /asked this device to wait/.test(r), r);
    eq(l[2] + ': is not "no permission"', (await P.a.status()).error, '');
    var n = P.hub.requests.length;
    await P.a.sync();
    await P.a.ev('window.dispatchEvent(new Event("online")); 1');
    await sleep(100);
    eq(l[2] + ': no request before the time', P.hub.requests.length, n);
    P.hub.clearFaults();
    if (l[1]['Retry-After']) await sleep(2100);
    else await P.a.load('#/');
  }
  await settled(P, 'afterwards');
  await P.close();
});

test('an empty repository on the first connection', async function () {
  var hub = createMockHub({ empty: true });
  await hub.listen();
  var A = await device(1, hub, { seed: richState() }), a = await A.open();
  await connectFirst(a, hub);
  await a.until('!document.querySelector("#sync-error").hidden', 'the message');
  check('says what to do', /README/.test(await a.text('#sync-error')), await a.text('#sync-error'));
  eq('nothing stored', await a.ev('localStorage.getItem("life-studio-sync-config-v1")'), null);
  hub.empty = false;
  await connectFirst(a, hub);
  await a.until('PGRE.sync.status().mode === "empty"', 'the connection');
  await A.close();
  await hub.close();
});

test('secrets never leave, and an upload is plain study data only: requests, state, export, storage, console', async function () {
  var P = await pair();
  await P.a.ev(ACT.answer('q0', true));
  await P.a.ev(ACT.note('q7', 'PLAINTEXT-MARKER second'));
  await P.a.sync();
  await ok(P.b);
  var key = JSON.parse(Buffer.from(P.code.split('.')[1], 'base64url').toString())[3], token = P.hub.token;
  P.hub.requests.forEach(function (q) {
    var head = Object.assign({}, q.headers), auth = head.authorization;
    delete head.authorization;
    var rest = JSON.stringify(head) + q.url + q.body;
    check('token only in the Authorization header: ' + q.method + ' ' + q.url, rest.indexOf(token) === -1 && (q.method === 'OPTIONS' || auth === 'Bearer ' + token));
    check('no plain text in ' + q.method + ' ' + q.url, !/PLAINTEXT|mechanics|made-up/.test(rest) && rest.indexOf(key) === -1);
    if (q.method === 'OPTIONS') check('only headers GitHub allows', (head['access-control-request-headers'] || '').split(',').every(function (h) {
      return /^(authorization|content-type|if-none-match|x-github-api-version|accept)$/.test(h.trim());
    }), head['access-control-request-headers']);
  });
  var bodies = P.hub.requests.filter(function (q) { return /git\/blobs/.test(q.url) && q.method === 'POST'; });
  check('the uploads are there', bodies.length >= 2);
  bodies.forEach(function (q) {
    var raw = Buffer.from(JSON.parse(q.body).content, 'base64').toString('utf8'), env = JSON.parse(raw);
    check('an upload is readable study data', env.v === 1 && /PLAINTEXT-MARKER/.test(raw) && !!env.state.cards.c1);
    check('no access key, data key or pairing code in an upload', raw.indexOf(token) === -1 && raw.indexOf(key) === -1 && raw.indexOf('LS1.') === -1);
    eq('nothing that belongs to one device in an upload', DEVICE_KEYS.filter(function (k) { return k in env.state; })
      .concat(DEVICE_SETTINGS.filter(function (k) { return k in env.state.settings; })), []);
  });
  var commits = P.hub.requests.filter(function (q) { return /git\/commits$/.test(q.url) && q.method === 'POST'; });
  commits.forEach(function (q) {
    var c = JSON.parse(q.body);
    eq('a commit has no parent and a neutral author', [c.parents, c.author, c.committer, c.message],
      [[], { name: 'sync', email: 'sync@example.invalid' }, { name: 'sync', email: 'sync@example.invalid' }, 'state']);
  });
  for (var t of [P.a, P.b]) {
    var all = await t.ev('JSON.stringify(Object.keys(localStorage).map(function (k) { return [k, localStorage.getItem(k)]; }))');
    check('no secret in localStorage', all.indexOf(token) === -1 && all.indexOf(key) === -1);
    var out = await t.ev('JSON.stringify([PGRE.store.exportJSON(), PGRE.buildStatusSummary ? PGRE.buildStatusSummary() : null, PGRE.sync.status(), location.href, document.cookie])');
    check('no secret in export, status payload, address', out.indexOf(token) === -1 && out.indexOf(key) === -1);
    check('no _sync in the export', (await t.ev('PGRE.store.exportJSON()')).indexOf('_sync') === -1);
    check('no _sync in the status payload', !/_sync|lastOps/.test(await t.ev('JSON.stringify(PGRE.buildStatusSummary ? PGRE.buildStatusSummary() : "")')));
    check('no secret in the page', (await t.ev('document.documentElement.outerHTML')).indexOf(key) === -1);
  }
  check('nothing secret in the console', P.A.logs.concat(P.B.logs).join('\n').indexOf(token) === -1 && P.A.logs.concat(P.B.logs).join('\n').indexOf(key) === -1);
  // What reaches the disk backup has no _sync.
  await P.a.ev('window.__seen = []; (function () { var real = PGRE.backup.noteCommitted; PGRE.backup.noteCommitted = function (b) { window.__seen.push(b); return real.apply(this, arguments); }; })(); 1');
  await P.a.ev(ACT.answer('q1', true));
  await P.a.sync();
  check('the disk backup gets the state without _sync', await P.a.ev('window.__seen.length > 0 && window.__seen.every(function (b) { return b.indexOf("_sync") === -1; })'));
  await P.a.ev('PGRE.store.state._rev = 40 * 1000 - 1; PGRE.store.save(); 1');
  check('so does the browser safety copy', !/_sync/.test(await P.a.ev('localStorage.getItem("pgre-state-v1-backup") || ""')));
  var env = await openVersion(P.hub, P.code, P.hub.versions().slice(-1)[0]);
  check('an upload has nothing that belongs to the device', DEVICE_KEYS.every(function (k) { return !(k in env.state); }) && DEVICE_SETTINGS.every(function (k) { return !(k in env.state.settings); }));
  // The keys are not exportable here; a same-origin script can still use them.
  var kept = await P.b.ev('new Promise(function (done) { var r = indexedDB.open("life-studio-sync"); r.onsuccess = function () { var g = r.result.transaction("secrets").objectStore("secrets").getAll(); g.onsuccess = function () { var s = g.result[0];' +
    'Promise.all([crypto.subtle.exportKey("raw", s.key), crypto.subtle.exportKey("raw", s.lock)].map(function (p) { return p.then(function () { return "readable"; }, function () { return "no"; }); })).then(function (v) { r.result.close(); done(JSON.stringify([g.result.length, v, s.canShow, typeof s.token])); }); }; }; })');
  eq('device 2: neither key can be exported', kept, '[1,["no","no"],false,"object"]');
  check('device 2 does not offer the pairing code', !(await P.b.status()).canShow);
  // Disconnect removes the keys and the agreement, keeps the data.
  var data = synced(await P.b.live());
  await P.b.go('#/settings');
  await P.b.click('[data-sync="off"]');
  await P.b.until('!PGRE.sync.status().connected', 'the disconnection');
  eq('the data stays', synced(await P.b.live()), data);
  check('no _sync on disk', !('_sync' in await P.b.disk()));
  eq('no key left', await P.b.ev('new Promise(function (done) { var r = indexedDB.open("life-studio-sync"); r.onsuccess = function () { var g = r.result.transaction("secrets").objectStore("secrets").count(); g.onsuccess = function () { r.result.close(); done(g.result); }; }; })'), 0);
  await P.b.ev(ACT.answer('q1', true));
  var n = P.hub.requests.filter(function (q) { return /127/.test(q.headers.origin || ''); }).length;
  await P.b.load('#/');
  eq('and no request any more', P.hub.requests.filter(function (q) { return /127/.test(q.headers.origin || ''); }).length, n);
  await P.close();
});

test('an exam, a drill answer and a recall card in progress are not disturbed', async function () {
  var P = await pair();
  await P.a.ev('(function () { var e = { id: "ex-live", startedAt: new Date().toISOString(), submittedAt: null, format: "70x120", source: "weighted", title: "t", seed: 1, order: ["q1", "q2"], answers: {}, flags: [], cursor: 0, paused: false, durationSec: 5, qSec: {}, limitSec: 7200, raw: null, total: 2, scaledEst: null, perTopic: null }; PGRE.store.state.exams.push(e); PGRE.store.save(); window.__exam = e; })(); 1');
  await P.a.sync();
  await ok(P.b);
  // Device 2 throws the unfinished sitting away and studies.
  await P.b.ev('PGRE.store.state.exams = PGRE.store.state.exams.filter(function (x) { return x.submittedAt; }); PGRE.store.save(); 1');
  await P.b.ev(ACT.answer('q0', true));
  await ok(P.b);
  await P.a.ev('history.replaceState(null, "", location.href.split("#")[0] + "#/exam/run"); window.__exam.answers.q1 = 3; window.__row = PGRE.store.state.attempts[0]; document.getElementById("view").innerHTML = "<p id=probe>the exam room</p>"; PGRE.store.save(); 1');
  eq('device 1 syncs during the exam', await P.a.sync(), 'ok');
  check('the room was not repainted', await P.a.ev('!!document.getElementById("probe")'));
  check('the sitting is the same object, with its answer', await P.a.ev('PGRE.store.state.exams.indexOf(window.__exam) !== -1 && window.__exam.answers.q1 === 3'));
  check('an answer row a drill may take back is the same object', await P.a.ev('PGRE.store.state.attempts.indexOf(window.__row) !== -1'));
  eq('what device 2 studied arrived meanwhile', (await P.a.live()).attempts.length, 41);
  // Recall: a card on the screen stays, even when its queue changed.
  await P.a.ev('history.replaceState(null, "", location.href.split("#")[0] + "#/formulas"); window.__notified = 0; PGRE.subscribeStateAdopted(function () { window.__notified++; }); document.getElementById("view").innerHTML = "<p id=probe>a card</p>"; 1');
  await P.b.ev(ACT.grade('c1', 'good'));
  await ok(P.b);
  eq('device 1 syncs on a card', await P.a.sync(), 'ok');
  check('the card was not repainted', await P.a.ev('!!document.getElementById("probe") && window.__notified === 0'));
  // On Today the page is repainted.
  await P.a.go('#/');
  await P.a.ev('document.getElementById("view").insertAdjacentHTML("beforeend", "<p id=probe2></p>"); 1');
  await P.b.ev(ACT.grade('c2', 'good'));
  await ok(P.b);
  await P.a.sync();
  check('the Today page shows the new state', await P.a.ev('!document.getElementById("probe2") && window.__notified > 0'));
  // Typing in Settings is not lost.
  await P.a.go('#/settings');
  await P.a.click('[data-sync="token"]');
  await P.a.type('#sync-token-new', 'half typed');
  await P.b.ev(ACT.grade('c3', 'good'));
  await ok(P.b);
  await P.a.sync();
  eq('a half typed key stays', await P.a.ev('document.querySelector("#sync-token-new").value'), 'half typed');
  await P.close();
});

test('by itself: after a pause in the work, not too often, when hidden, when shown', async function () {
  var P = await pair({ timing: { debounce: 400, maxWait: 4000, minPush: 1500, hidePush: 0, poll: 900 } });
  await P.b.close();                       // only device 1 is watched first
  await sleep(1700);
  var v = P.hub.versions().length;
  await P.a.ev(ACT.answer('q0', true));
  await sleep(150);
  eq('not at once', P.hub.versions().length, v);
  await P.a.until('PGRE.store.state._sync.n === ' + (v + 1), 'the push by itself');
  var pushedAt = Date.now();
  await P.a.ev(ACT.answer('q1', true));
  await sleep(700);
  eq('not twice in a short time', P.hub.versions().length, v + 1);
  await P.a.until('PGRE.store.state._sync.n === ' + (v + 2), 'the second push');
  check('the second push waited', Date.now() - pushedAt > 1000);
  await P.a.ev(ACT.answer('q5', true));
  await P.a.ev('window.dispatchEvent(new Event("pagehide")); 1');
  await P.a.until('PGRE.store.state._sync.n === ' + (v + 3), 'the push when the page is hidden', 1400);
  // A poll brings in what the other device did, and costs nothing when there is nothing.
  var b = P.b = await P.B.open();
  await b.until('PGRE.store.state._sync && PGRE.store.state._sync.n === ' + (v + 3), 'device 2 to pull at the start');
  await sleep(1100);
  var n = P.hub.requests.length;
  await sleep(1500);
  var quiet = P.hub.requests.slice(n).filter(function (q) { return q.method !== 'OPTIONS'; });
  check('polls without news answer 304 and write nothing', quiet.length >= 1 && quiet.every(function (q) { return q.method === 'GET' && q.status === 304; }), quiet.map(function (q) { return q.method + q.status; }));
  await b.ev(ACT.answer('q8', false));
  await P.a.until('PGRE.store.state.attempts.length === 44', 'device 1 to get it by itself', 8000);
  await P.close();
});

test('old versions are pruned to thirty, and never after a list that cannot be trusted', async function () {
  var P = await pair({ only1: true });
  for (var i = 0; i < 32; i++) {
    await P.a.ev(ACT.study(1));
    await P.a.sync();
  }
  var v = P.hub.versions();
  check('thirty versions stay', v.length === 30 && v[29] === 33, v);
  P.hub.fault({ method: 'GET', path: /matching-refs/, skip: 1, stale: true, times: 10 });
  await P.a.ev(ACT.study(1));
  var n = P.hub.requests.length;
  await P.a.sync();
  eq('no deletion when the list after the push is not right', P.hub.requests.slice(n).filter(function (q) { return q.method === 'DELETE'; }).length, 0);
  P.hub.clearFaults();
  await P.close();
});

test('slow answers do not block the app or saving', async function () {
  var P = await pair({ only1: true });
  await P.a.ev(ACT.answer('q0', true));
  P.hub.fault({ method: 'POST', path: /git\/blobs$/, delay: 1500 });
  await P.a.ev('window.__done = null; PGRE.sync.syncNow().then(function () { window.__done = "ok"; }, function (e) { window.__done = e.message; }); 1');
  await sleep(200);
  var t = Date.now();
  await P.a.ev(ACT.answer('q1', true));
  await P.a.go('#/history');
  check('an answer is saved at once', (await P.a.disk()).attempts.length === 42 && Date.now() - t < 1000, Date.now() - t);
  await P.a.until('window.__done', 'the slow push');
  eq('the slow push ends well', await P.a.ev('window.__done'), 'ok');
  check('what was studied meanwhile is not counted as sent', (await openVersion(P.hub, P.code, 2)).state.attempts.length === 41);
  eq('it goes with the next one', await P.a.sync(), 'ok');
  eq('version 3 has it', (await openVersion(P.hub, P.code, 3)).state.attempts.length, 42);
  await P.close();
});

test('a real profile: Chrome is closed and opened again, on file://', async function () {
  var hub = createMockHub();
  await hub.listen();
  var b = await launch('restart'), A = await device(1, hub, { seed: richState(), browser: b }), a = await A.open();
  await connectFirst(a, hub);
  await a.click('[data-sync="seed"]');
  await a.until('PGRE.sync.status().mode === "on"', 'the seed');
  await idle(a);
  await a.ev(ACT.answer('q0', true));
  eq('push', await a.sync(), 'ok');
  await a.ev(ACT.answer('q1', true));
  var want = numbers(await a.live());
  await b.stop(true);
  b = await launch('restart', b.dir);
  A = await device(1, hub, { seed: richState(), browser: b });
  a = await A.open();
  await a.until('PGRE.sync.status().mode === "on"', 'the connection after the restart');
  eq('the numbers', numbers(await a.live()), want);
  eq('the keys still work', await a.sync(), 'ok');
  check('the newest version has both answers', hub.versions().slice(-1)[0] >= 3);
  check('the pairing code can still be shown', (await pairingCode(a)).indexOf('LS1.') === 0);
  check('no page error', A.problems.length === 0, A.problems);
  await b.stop();
  await hub.close();
});

test('a crash takes the newest writes of the browser: asked, nothing lost or counted twice', async function () {
  for (var how of ['combine', 'use']) {
    var P = await pair();
    await P.a.ev(ACT.answer('q0', true));
    var old = await P.a.ev('localStorage.getItem("pgre-state-v1")');
    await P.a.ev(ACT.answer('q1', true));
    await P.a.ev(ACT.study(40));
    eq('sent', await P.a.sync(), 'ok');
    var want = numbers(await P.a.live());
    await P.a.kill();
    // What the disk would hold if the browser died before it wrote the rest.
    await P.b.ev(ACT.answer('q5', true));
    await P.A.browser.send('Page.navigate', { url: P.A.url.replace('index.html', 'js/sync-merge.js') }, P.a.sid);
    await P.a.until('/sync-merge.js$/.test(location.href) && document.readyState === "complete"', 'a page that is not the app');
    // Chrome lets the page that was left write once more when it is slow: put it there until it stays.
    for (var i = 0, stays = false; i < 10 && !stays; i++) {
      await P.a.ev('localStorage.setItem("pgre-state-v1", ' + JSON.stringify(old) + '); localStorage.removeItem("life-studio-sync-last-v1"); 1');
      await sleep(700);
      stays = await P.a.ev('localStorage.getItem("pgre-state-v1") === ' + JSON.stringify(old) + ' && localStorage.getItem("life-studio-sync-last-v1") === null');
    }
    check('the disk holds the older text', stays);
    await P.A.setMark(P.a);
    await P.a.load('#/');
    await P.a.until('PGRE.sync.status().mode === "join"', 'the question');
    eq('nothing was changed', numbers(await P.a.live()).answered, want.answered - 1);
    await P.a.ev('PGRE.sync.choose(' + JSON.stringify(how) + ')');
    var end = await settled(P, how);
    eq(how + ': everything once', [end.attempts.length, end.studyLog[TODAY]], [want.attempts + 1, want.sec]);
    await P.close();
  }
});

test('with the offline layer (service worker) of the phone app in between', async function () {
  var P = await pair({ only1: true });
  var B = await device(2, P.hub, { path: '/Life-Studio/index.html' }), b = P.b = await B.open();
  P.B = B;
  await b.until('navigator.serviceWorker.getRegistration().then(function (r) { return !!(r && r.active); })', 'the offline layer', 40000);
  await b.load('#/settings');
  check('it controls the page', await b.ev('!!navigator.serviceWorker.controller'));
  await pasteCode(b, P.code);
  await b.click('[data-sync="use"]');
  await b.until('PGRE.sync.status().mode === "on"', 'device 2 to join');
  await idle(b);
  // Within a minute, the time GitHub allows a list to be kept.
  for (var i = 0; i < 3; i++) {
    await P.a.ev(ACT.answer('q0', true));
    await ok(P.a);
    await ok(b);
    eq('device 2 has it at once', (await b.live()).attempts.length, 41 + i * 2);
    await b.ev(ACT.answer('q1', true));
    await ok(b);
    await ok(P.a);
  }
  await settled(P, 'with the offline layer');
  var kept = JSON.parse(await b.ev('caches.keys().then(function (names) { return Promise.all(names.map(function (n) { return caches.open(n).then(function (c) { return c.keys(); }).then(function (rs) { return rs.map(function (r) { return r.url; }); }); })); }).then(function (l) { return JSON.stringify([].concat.apply([], l)); })'));
  check('it holds the app', kept.some(function (u) { return /js\/sync-merge\.js/.test(u); }), kept.length);
  eq('and nothing of the sync storage', kept.filter(function (u) { return u.indexOf(P.hub.url) === 0 || /git\/|state\.b64/.test(u); }), []);
  await P.close();
});

test('size and speed with a large state (about 1.4 million characters)', async function () {
  var big = richState(), i;
  for (i = 0; i < 3500; i++) {
    big.questions['big' + i] = { attempts: 3, correct: 2, firstCorrect: true };
    big.attempts.push({ ts: iso(30, i), qid: 'big' + i, topic: 'mechanics', picked: 1, answer: 1, correct: true, ms: 60000, sid: 's' + (i % 90), mode: 'practice', confidence: null });
  }
  for (i = 0; i < 1500; i++) big.cards['bigcard' + i] = Object.assign({}, big.cards.c1, { lastReviewOpId: 'big' + i });
  for (i = 0; i < 2300; i++) big.cardReviews.push({ d: '2026-09-10', id: 'bigcard' + (i % 1500), g: 'good', ivl: 3, m: 0, n: 1, op: 'rev' + i, prev: big.cards.c1 });
  var P = await pair({ seed: big });
  var text = await P.a.ev('localStorage.getItem("pgre-state-v1").length'), clean = await P.a.ev('PGRE.store.exportJSON().length');
  var meta = await P.a.ev('JSON.stringify(PGRE.store.state._sync).length'), packed = P.hub.bytes(1).length;
  console.log('    state on disk ' + text + ' characters, of which sync ' + meta + '; one upload ' + packed + ' bytes');
  check('the state is as large as the real one', text > 1200000 && text < 2600000, text);
  check('sync needs less than a fifth of it', meta < text / 5, meta);
  check('with a push under way it still fits a phone (2.6 million characters)', text + meta < 2600000, text + meta + ' / ' + clean);
  await P.b.ev(ACT.answer('q0', true));
  await ok(P.b);
  await P.a.ev(ACT.answer('q1', true));
  var speed = JSON.parse(await P.a.ev('(function () { var M = PGRE.syncMerge, st = PGRE.store.state, t = performance.now(), out = {};' +
    'function lap(k) { var n = performance.now(); out[k] = Math.round(n - t); t = n; }' +
    'M.hashOf(st); lap("hash"); var b = M.extractBase(st); lap("base"); M.validate(M.syncedPart(st)); lap("check"); M.merge(st, st, st._sync.base, {}); lap("merge");' +
    'PGRE.store.save(); lap("save"); return JSON.stringify(out); })()'));
  console.log('    milliseconds on this computer: ' + JSON.stringify(speed));
  check('no step takes longer than half a second here', Object.keys(speed).every(function (k) { return speed[k] < 500; }), speed);
  await settled(P, 'large state');
  await P.close();
});

/* An iPhone keeps about 5 MB of localStorage for one site: 2,621,440
   characters (UTF-16), all keys and values together. A page of device 2 gets
   this before the app starts; window.__lsLimit lowers it in a case. */
var IOS_LIMIT = 2621440;
var PHONE_ROOM = '(function () { var real = Storage.prototype.setItem; window.__lsLimit = ' + IOS_LIMIT + ';' +
  'Storage.prototype.setItem = function (k, v) {' +
  ' if (this === window.localStorage) {' +
  '  var total = String(k).length + String(v).length, i, key;' +
  '  for (i = 0; i < this.length; i++) { key = this.key(i); if (key !== String(k)) total += key.length + (this.getItem(key) || "").length; }' +
  '  if (total > window.__lsLimit) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");' +
  ' }' +
  ' return real.apply(this, arguments); }; })();';
var USED = '(function () { var t = 0, i, k; for (i = 0; i < localStorage.length; i++) { k = localStorage.key(i); t += k.length + localStorage.getItem(k).length; } return t; })()';
function withPrev(rows) { return rows.filter(function (r) { return r && Object.prototype.hasOwnProperty.call(r, 'prev'); }).length; }

test('an iPhone joins a heavy state (8000 reviews, 3000 answers) and goes on studying and syncing', async function () {
  // Made the way the app makes it (srs.gradeCard), with prev on every review
  // row, as builds before the rule wrote it.
  var heavy = require('./test-review-log-size.js').heavyState({ fat: true });
  console.log('    device 1 starts with ' + heavy.text.length + ' characters');
  var P = await pair({ seed: heavy.state, init2: PHONE_ROOM });
  var s2 = await P.b.status();
  eq('the phone joined', s2.mode, 'on');
  if (s2.mode !== 'on') {
    console.log('    the phone says: ' + s2.line);
    await P.close();
    return;
  }
  var disk1 = await P.a.disk(), used = await P.b.ev(USED), text = await P.b.ev('localStorage.getItem("pgre-state-v1").length');
  console.log('    device 1 now stores ' + JSON.stringify(disk1).length + ' characters, ' + withPrev(disk1.cardReviews) + ' review rows with prev');
  console.log('    the phone stores ' + text + ' characters of state, ' + used + ' in all, of ' + IOS_LIMIT);
  var live = await P.b.live();
  eq('the phone has every review and answer', [live.cardReviews.length, live.attempts.length], [8000, 3000]);
  // The phone studies: a grade, its undo, a grade again, an answer.
  var card = live.cardReviews[live.cardReviews.length - 1].id;
  var op = await P.b.ev(ACT.grade(card, 'again'));
  eq('the phone undoes its grade', await P.b.ev(ACT.undo(op)), true);
  await P.b.ev(ACT.grade(card, 'good'));
  await P.b.ev(ACT.answer('q0', true));
  check('the phone saves', await P.b.ev('PGRE.store.canWrite()'));
  await ok(P.b);
  await P.a.ev(ACT.answer('q1', false));
  await ok(P.a);
  var end = await settled(P, 'heavy state');
  eq('every answer once', end.attempts.length, 3002);
  // A build without the rule on device 1 sends prev on every row again.
  var prevs = {};
  heavy.state.cardReviews.forEach(function (r) { prevs[r.op] = r.prev; });
  await P.a.ev('PGRE.srs.slimReviewLog = function () { return false; }; (function (prevs) { PGRE.store.state.cardReviews.forEach(function (r) {' +
    ' if (Object.prototype.hasOwnProperty.call(prevs, r.op)) r.prev = prevs[r.op]; }); })(' + JSON.stringify(prevs) + '); 1');
  await P.a.ev(ACT.answer('q2', true));
  await ok(P.a);
  var sent = await openVersion(P.hub, P.code, P.hub.versions().slice(-1)[0]);
  check('that version carries prev on nearly every row', withPrev(sent.state.cardReviews) > 7000, withPrev(sent.state.cardReviews));
  eq('the phone takes it in', await P.b.sync(), 'ok');
  check('and keeps prev only where an undo can use it', withPrev((await P.b.live()).cardReviews) < 1000, withPrev((await P.b.live()).cardReviews));
  end = await settled(P, 'after a version of an older build');
  eq('every answer once', end.attempts.length, 3003);
  used = await P.b.ev(USED);
  var row = Math.round(JSON.stringify(end.attempts).length / end.attempts.length);
  console.log('    with 8000 reviews and 3003 answers the phone stores ' + used + ' characters; room for about ' +
    Math.floor((IOS_LIMIT - used - JSON.stringify((await P.b.live())._sync.base).length) / (row + 17)) + ' more answers of ' + row + ' characters');
  check('it fits with room to spare', used < IOS_LIMIT * 0.75, used);
  await P.close();
});

test('the phone has no room for a large synced state: the student\'s own saves go on', async function () {
  var P = await pair({ init2: PHONE_ROOM });
  var used = await P.b.ev(USED);
  await P.b.ev('window.__lsLimit = ' + (used + 8000) + '; 1');
  await P.a.ev('for (var i = 0; i < 300; i++) PGRE.gamify.recordAnswer({ id: "big" + i, topic: "mechanics", answer: 2 }, true, 50000, ' +
    '{ picked: 2, sid: null, mode: "practice" }); 1');
  await ok(P.a);
  var r = await P.b.sync();
  check('the phone says it has no room for the synced data', /no room left/.test(r), r);
  check('the student may still save', await P.b.ev('PGRE.store.canWrite()'));
  check('no warning that saving fails', !(await P.b.ev('!!document.querySelector("#toasts .toast-error")')));
  var n0 = (await P.b.disk()).attempts.length;
  var xp = await P.b.ev('PGRE.gamify.recordAnswer({ id: "q3", topic: "mechanics", answer: 2 }, true, 50000, { picked: 2, sid: null, mode: "practice" })');
  check('an answer given right after is recorded', xp !== null, xp);
  eq('and it is on disk', (await P.b.disk()).attempts.length, n0 + 1);
  await P.b.ev('window.__lsLimit = ' + IOS_LIMIT + '; 1');
  var end = await settled(P, 'with room again');
  eq('every answer of both devices once', end.attempts.length, 40 + 300 + 1);
  await P.close();
});

test('two devices on different dates (Shanghai and Tokyo): nothing goes back and forth, is reset or paid twice', async function () {
  // 15:30 UTC: 23:30 in Shanghai, 00:30 of the next day in Tokyo.
  var at = new Date();
  at.setUTCHours(15, 30, 0, 0);
  if (at.getTime() < Date.now()) at = new Date(at.getTime() + 86400000);
  var shift = at.getTime() - Date.now(), i;
  function dayIn(tz) { return at.toLocaleDateString('en-CA', { timeZone: tz }); }
  var D = dayIn('Asia/Shanghai'), D1 = dayIn('Asia/Tokyo');
  function runTo(days, last) {
    var have = {}, n = 0, d = new Date(last + 'T12:00:00Z');
    days.forEach(function (x) { have[x] = 1; });
    while (have[d.toISOString().slice(0, 10)]) { n++; d = new Date(d.getTime() - 86400000); }
    return n;
  }
  var P = await pair({ clock1: shift, clock2: shift, tz1: 'Asia/Shanghai', tz2: 'Asia/Tokyo', moreVersions: true });
  eq('the dates of the two devices', [await P.a.ev('PGRE.store.today()'), await P.b.ev('PGRE.store.today()')], [D, D1]);
  // Every daily challenge paid, with the day it was paid for.
  var claims = 'window.__claims = []; (function (real) { PGRE.store.log = function (kind, text) {' +
    ' if (kind === "challenge") window.__claims.push(PGRE.store.state.today.date + " " + text); return real.apply(this, arguments); }; })(PGRE.store.log); 1';
  await P.a.ev(claims);
  await P.b.ev(claims);
  for (i = 0; i < 3; i++) await P.b.ev(ACT.answer('q' + (20 + i), true));
  await ok(P.b);
  await ok(P.a);
  for (i = 0; i < 8; i++) await P.a.ev(ACT.answer('q' + i, true));
  var a = await P.a.live();
  eq('device 1 counts its answers into the later day', [a.today.date, a.today.answered], [D1, 11]);
  check('device 1 shows the streak of the study days, not 0', a.streak.lastDay === D1 && a.streak.current === runTo(a.daysActive, D1) &&
    a.streak.current > 0 && await P.a.ev('PGRE.store.liveStreak()') === a.streak.current,
    [a.streak, await P.a.ev('PGRE.store.liveStreak()'), runTo(a.daysActive, D1)]);
  await ok(P.a);
  await ok(P.b);
  for (i = 0; i < 2; i++) { await P.a.sync(); await P.b.sync(); }
  var before = P.hub.writes();
  for (i = 0; i < 3; i++) {
    await ok(P.a);
    await P.a.ev('PGRE.route(); 1');
    await ok(P.b);
    await P.b.ev('PGRE.route(); 1');
  }
  eq('three more rounds, with the screens drawn again, write nothing to the hub', P.hub.writes() - before, 0);
  a = await P.a.live();
  var b = await P.b.live();
  eq('today\'s counters are not reset on device 1', [a.today.date, a.today.answered], [D1, 11]);
  eq('nor on device 2', [b.today.date, b.today.answered], [D1, 11]);
  check('the dashboard of device 1 shows the streak', /\d+-day streak/.test(await P.a.text('#today-lead')), await P.a.text('#today-lead'));
  for (i = 0; i < 8; i++) await P.a.ev(ACT.answer('q' + (8 + i), true));
  await ok(P.a);
  await ok(P.b);
  var paid = (await P.a.ev('window.__claims')).concat(await P.b.ev('window.__claims'));
  check('no daily challenge is paid twice', paid.length > 0 && paid.length === new Set(paid).size, paid);
  var end = await settled(P, 'on two dates');
  eq('today at the end', [end.today.date, end.today.answered], [D1, 19]);
  await P.close();
});

test('an unreadable newest version: "Use this device\'s data everywhere" is the way out', async function () {
  var P = await pair({ timing: { poll: 400 } });
  await P.b.ev(ACT.note('q30', 'only on device 2, not sent yet'));
  var good = await openVersion(P.hub, P.code, 1);
  // Sealed by a build that binds the version number another way: it does not open here.
  var newer = JSON.parse(JSON.stringify(good));
  newer.n = 2;
  P.hub.putVersion(2, await sealRaw(P.code, 2, zlib.gzipSync(JSON.stringify(newer)), 'life-studio-sync:v2:2'));
  await P.a.until('PGRE.sync.status().error === "decrypt"', 'device 1 to stop at the version it cannot read');
  await P.b.until('PGRE.sync.status().error === "decrypt"', 'device 2 to stop too');
  await P.a.go('#/settings');
  await P.a.until('!!document.querySelector(\'[data-sync="rescue"]\')', 'the way out in Settings');
  var words = await P.a.text('#sync-card');
  check('Settings explains it in plain words, with the advice to update first', /newer or an older version of Life Studio/.test(words) &&
    /reload/i.test(words) && /safety copy/.test(words), words);
  await P.a.click('[data-sync="rescue"]');
  await P.a.until('PGRE.sync.status().mode === "on" && PGRE.sync.status().error === "" && PGRE.sync.status().working === ""', 'device 1 to send its data');
  var asked = P.A.dialogs.slice(-1)[0] || '';
  check('a confirmation says what happens', /synced data/.test(asked) && /safety copy/.test(asked), P.A.dialogs);
  var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
  eq('a new version above the unreadable one', top, 3);
  check('a new start above every generation so far', env.gen > 2, env.gen);
  await P.a.go('#/');
  // Device 2 looks again by itself and takes the new start, keeping a safety copy first.
  await P.b.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen + ' && !PGRE.sync.status().error', 'device 2 to take the new start', 20000);
  var copies = await P.b.copies();
  check('device 2 kept a safety copy of its own data first', copies.length >= 2 && /replaced/.test(copies[0].why), copies);
  var end = await settled(P, 'after the way out');
  check('the note that only device 2 had is in its safety copy, not in the data', !end.notes.q30);
  // The other way round: a damaged version, and device 2 chooses.
  P.hub.putVersion(top + 1, Buffer.alloc(400, 9));
  await P.b.until('PGRE.sync.status().error === "decrypt"', 'device 2 to stop at a damaged version');
  await P.a.until('PGRE.sync.status().error === "decrypt"', 'device 1 to stop too');
  await P.b.ev(ACT.note('q31', 'device 2 writes after the damage'));
  await P.b.go('#/settings');
  await P.b.click('[data-sync="rescue"]');
  await P.b.until('PGRE.sync.status().mode === "on" && PGRE.sync.status().error === "" && PGRE.sync.status().working === ""', 'device 2 to send its data');
  await P.b.go('#/');
  await P.a.until('!!PGRE.store.state.notes.q31 && !PGRE.sync.status().error', 'device 1 to take it', 20000);
  end = await settled(P, 'after the second way out');
  check('the note written after the damage is everywhere', !!end.notes.q31);
  await P.close();
});

/* The safety copies of a device as they are stored, with the flag that keeps
   a copy of the device's own work. */
function storedCopies(tab) {
  return tab.ev('new Promise(function (done, fail) { var r = indexedDB.open("life-studio-sync"); r.onerror = fail; r.onsuccess = function () {' +
    ' var d = r.result, q = d.transaction("copies").objectStore("copies").getAll(); q.onerror = fail;' +
    ' q.onsuccess = function () { d.close(); done(q.result.map(function (c) {' +
    ' return { id: c.id, why: c.why, own: c.own, answers: c.summary && c.summary.answers }; })); }; }; })');
}
function noise(fill) { return Buffer.alloc(400, fill); }
function nothingUnsent(tab) { return tab.ev('PGRE.syncMerge.hashOf(PGRE.store.state) === PGRE.store.state._sync.base.h'); }
async function wayOut(tab, what) {
  await tab.go('#/settings');
  await tab.click('[data-sync="rescue"]');
  await tab.until('PGRE.sync.status().mode === "on" && PGRE.sync.status().error === "" && PGRE.sync.status().working === ""', what);
  await tab.go('#/');
}

test('the way out first takes in the newest version below the unreadable one that opens', async function () {
  var P = await pair();
  var from = numbers(await P.a.live());
  eq('both devices start alike', numbers(await P.b.live()), from);
  // Device 1 studies and sends it. Device 2 studies too, and never takes that version.
  await P.a.ev(ACT.answer('q0', true));
  await P.a.ev(ACT.answer('q8', false));
  await P.a.ev(ACT.study(301));
  await P.a.ev(ACT.note('q40', 'sent by device 1'));
  await ok(P.a);
  eq('device 1 sent version 2', P.hub.versions(), [1, 2]);
  await P.b.ev(ACT.answer('q1', true));
  await P.b.ev(ACT.answer('q50', false));
  await P.b.ev(ACT.study(47));
  await P.b.ev(ACT.note('q41', 'kept by device 2'));
  var want = sum(from, numbers(await P.a.live()), numbers(await P.b.live()));
  check('device 1 has no work that is not sent', await nothingUnsent(P.a));
  // A newer version that opens nowhere.
  P.hub.putVersion(3, noise(9));
  var r = await P.b.sync();
  check('device 2 stops at the version it cannot open', /could not be opened/.test(r), r);
  await wayOut(P.b, 'device 2 to send its data');
  var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
  eq('the new start is above the unreadable version', top, 4);
  eq('the synced data counts the work of both devices, each once', numbers(env.state), want);
  check('the synced data has the note of each device', !!env.state.notes.q40 && !!env.state.notes.q41, Object.keys(env.state.notes));
  eq('device 2 holds the work of both', numbers(await P.b.live()), want);
  eq('device 1 syncs', await P.a.sync(), 'ok');
  await P.a.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, 'device 1 to take the new start');
  var liveA = await P.a.live();
  eq('device 1 holds the work of both', numbers(liveA), want);
  check('device 1 has the note of each device', !!liveA.notes.q40 && !!liveA.notes.q41, Object.keys(liveA.notes));
  var copies = await storedCopies(P.a), copy = copies[copies.length - 1] || {};
  check('device 1 kept a safety copy before it took the new start', /replaced/.test(copy.why), copies);
  eq('that copy is kept as its own work, though none of it was unsent', copy.own, true);
  eq('after the way out', numbers(await settled(P, 'after the way out')), want);

  // A version below the unreadable one that does not open either is passed
  // over, and the one below it is taken in.
  from = numbers(await P.a.live());
  await P.a.ev(ACT.answer('q5', true));
  await P.a.ev(ACT.note('q42', 'sent by device 1 again'));
  await ok(P.a);
  var sent = P.hub.versions().slice(-1)[0], mineA = numbers(await P.a.live());
  check('device 1 again has no work that is not sent', await nothingUnsent(P.a));
  P.hub.putVersion(sent + 1, noise(7));
  P.hub.putVersion(sent + 2, noise(8));
  await P.b.ev(ACT.study(13));
  want = sum(from, mineA, numbers(await P.b.live()));
  r = await P.b.sync();
  check('device 2 stops again', /could not be opened/.test(r), r);
  await wayOut(P.b, 'device 2 to send its data again');
  top = P.hub.versions().slice(-1)[0];
  env = await openVersion(P.hub, P.code, top);
  eq('the second new start is above both unreadable versions', top, sent + 3);
  eq('it counts the work of both devices, each once', numbers(env.state), want);
  check('it has the second note of device 1', !!env.state.notes.q42);
  eq('device 1 syncs again', await P.a.sync(), 'ok');
  await P.a.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, 'device 1 to take the second new start');
  eq('device 1 holds the work of both again', numbers(await P.a.live()), want);
  copies = await storedCopies(P.a);
  copy = copies[copies.length - 1] || {};
  eq('its second safety copy is kept as its own work too', copy.own, true);
  eq('after the second way out', numbers(await settled(P, 'after the second way out')), want);
  await P.close();
});

/* The push of this device lost its answer, and a version that does not open
   came above it: the way out first learns whether that push is in, so it does
   not take its own version for one that leaves it out. */
test('the way out after a push of this device whose answer was lost', async function () {
  for (var variant of ['stored', 'not stored']) {
    var P = await pair();
    await P.a.ev(ACT.answer('q0', true));
    await P.a.ev(ACT.study(100));
    P.hub.fault(variant === 'stored' ? { method: 'POST', path: /git\/refs$/, dropAfter: true }
      : { method: 'POST', path: /git\/refs$/, dropBefore: true });
    var open = 'JSON.parse(localStorage.getItem("pgre-state-v1"))._sync.pending ? "open" : "settled"';
    var r = await P.a.ev('PGRE.sync.syncNow().then(function () { return "done"; }, function () { return ' + open + '; })');
    eq(variant + ': the push is left open', r, 'open');
    eq(variant + ': on the hub or not', P.hub.versions(), variant === 'stored' ? [1, 2] : [1]);
    var dead = P.hub.versions().slice(-1)[0] + 1;
    P.hub.putVersion(dead, noise(9));
    r = await P.a.sync();
    check(variant + ': device 1 stops at the version it cannot open', /could not be opened/.test(r), r);
    eq(variant + ': the push is still open', await P.a.ev(open), 'open');
    var want = numbers(await P.a.live());
    await wayOut(P.a, variant + ': device 1 to send its data');
    var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
    eq(variant + ': the new start is above the unreadable version', top, dead + 1);
    eq(variant + ': it holds the data of device 1, each number once', numbers(env.state), want);
    eq(variant + ': nothing is left open', await P.a.ev(open), 'settled');
    eq(variant + ': device 2 syncs', await P.b.sync(), 'ok');
    await P.b.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, variant + ': device 2 to take the new start');
    eq(variant + ': after the way out', numbers(await settled(P, variant + ': after the way out')), want);
    await P.close();
  }
});

test('the way out is refused on a paused device, and Settings does not offer it there', async function () {
  var P = await pair({ only1: true });
  P.hub.putVersion(2, noise(9));
  var r = await P.a.sync();
  check('device 1 stops at the version it cannot open', /could not be opened/.test(r), r);
  eq('the way out is offered on a device that syncs', (await P.a.status()).canRescue, true);
  var exported = await P.a.ev('PGRE.store.exportJSON()');
  await P.a.ev('PGRE.store.importJSON(' + JSON.stringify(exported) + '); 1');
  var st = await P.a.status();
  eq('a restored file pauses sync', st.mode, 'paused');
  check('the newest version still does not open', st.unreadable === true, st);
  eq('the way out is not offered', !!st.canRescue, false);
  await P.a.go('#/settings');
  await P.a.until('/cannot be opened here/.test(document.querySelector("#sync-card").textContent)', 'the explanation in Settings');
  check('Settings has no button for it', !(await P.a.ev('!!document.querySelector(\'[data-sync="rescue"]\')')));
  var words = await P.a.text('#sync-card');
  check('Settings says where it can be done', /on another device that syncs/.test(words), words);
  var writes = P.hub.writes();
  r = await P.a.ev('PGRE.sync.rescue().then(function () { return "ok"; }, function (e) { return e.message; })');
  check('it is refused in plain words', /paused/.test(r), r);
  eq('nothing was sent', P.hub.writes(), writes);
  eq('sync is still paused', (await P.a.status()).mode, 'paused');
  await P.close();
});

/* The offline layer of the phone app, as a stand-in: an update waits or not,
   and whether its answer came. The look at the site (checkForUpdate) also
   finds a newer build that is not downloaded yet (__pwaFound), which info()
   does not know of; or it finds that the site serves the build that this
   device took back because it did not start (__pwaBarred). pwa.js, loaded
   later, cannot replace it. */
var PWA_DOUBLE = '(function () { window.PGRE = window.PGRE || {}; window.__pwaReady = true; window.__pwaHold = false; window.__applied = 0; window.__checks = 0;' +
  ' var fake = { enabled: true, installedApp: true,' +
  ' info: function () { if (window.__pwaHold) return new Promise(function () {}); if (window.__pwaFail) return Promise.reject(new Error("no answer"));' +
  ' return Promise.resolve({ pack: null, lost: false, app: null, kept: "unknown", barred: false, updateReady: !!window.__pwaReady }); },' +
  ' checkForUpdate: function () { window.__checks++; if (window.__pwaHold) return new Promise(function () {}); if (window.__pwaFail) return Promise.reject(new Error("no answer"));' +
  ' return Promise.resolve(window.__pwaBarred ? "barred" : window.__pwaReady || window.__pwaFound ? "ready" : "none"); },' +
  ' applyUpdate: function () { window.__applied++; return Promise.resolve(); } };' +
  ' Object.defineProperty(window.PGRE, "pwa", { get: function () { return fake; }, set: function () {}, configurable: true }); })();';

test('an unreadable newest version: Settings offers a waiting update first, and the way out only without one', async function () {
  var P = await pair({ init2: PWA_DOUBLE });
  P.hub.putVersion(2, noise(9));
  var r = await P.b.sync();
  check('device 2 stops at the version it cannot open', /could not be opened/.test(r), r);
  r = await P.a.sync();
  check('device 1 stops too', /could not be opened/.test(r), r);
  var rescue = '!!document.querySelector(\'[data-sync="rescue"]\')', update = '!!document.querySelector(\'[data-sync="update"]\')';
  // Device 2 runs the offline layer, and an update of Life Studio waits there.
  await P.b.go('#/settings');
  await P.b.until(update, 'the update in Settings');
  var words = await P.b.text('#sync-card');
  check('it says that an update waits', /update of Life Studio is waiting/.test(words), words);
  check('no way out while an update waits', !(await P.b.ev(rescue)), words);
  check('no advice to reload, which keeps the present version', !/reload/i.test(words), words);
  check('updating the other devices may help too', /older version of Life Studio/.test(words) && /other devices/.test(words), words);
  await P.b.click('[data-sync="update"]');
  eq('the button starts the update', await P.b.ev('window.__applied'), 1);
  // Until the offline layer has answered, no way out either.
  await P.b.ev('window.__pwaHold = true; 1');
  await P.b.go('#/');
  await P.b.go('#/settings');
  await P.b.until('/Checking whether an update/.test(document.querySelector("#sync-card").textContent)', 'the check for an update');
  check('no way out before the answer', !(await P.b.ev(rescue)));
  check('and no update button', !(await P.b.ev(update)));
  // The question fails: that is no answer either.
  await P.b.ev('window.__pwaHold = false; window.__pwaFail = true; 1');
  await P.b.go('#/');
  await P.b.go('#/settings');
  await P.b.until('/could not check whether an update/.test(document.querySelector("#sync-card").textContent)', 'the failed check');
  check('no way out after a failed check', !(await P.b.ev(rescue)));
  // No update waits: the way out.
  await P.b.ev('window.__pwaFail = false; window.__pwaReady = false; 1');
  await P.b.go('#/');
  await P.b.go('#/settings');
  await P.b.until(rescue, 'the way out when no update waits');
  words = await P.b.text('#sync-card');
  check('it says that no update waits', /No update of Life Studio is waiting/.test(words), words);
  check('no update button', !(await P.b.ev(update)));
  // Device 1 (file://) has no offline layer: a reload there loads newer files.
  await P.a.go('#/settings');
  await P.a.until(rescue, 'the way out on device 1');
  words = await P.a.text('#sync-card');
  check('device 1 is told to reload', /reload this page/.test(words), words);
  check('updating the other devices may help there too', /older version of Life Studio/.test(words), words);
  check('device 1 has no update button', !(await P.a.ev(update)));
  await P.close();
});

test('a version that opens but that this version of Life Studio cannot use: no way out, read again', async function () {
  var P = await pair({ only1: true });
  var good = await openVersion(P.hub, P.code, 1);
  function reads(n) {
    // A sealed version also costs one request that asks for state.json in vain.
    var want = '/contents/' + P.hub.fileName(n) + '?ref=' + P.hub.refs.get(P.hub.ref(n));
    return P.hub.requests.filter(function (q) { return q.method === 'GET' && q.url.indexOf(want) !== -1; }).length;
  }
  async function readAgain(n, once, what) {
    for (var i = 0; i < 100 && reads(n) <= once; i++) await sleep(50);
    check(what, reads(n) > once, reads(n));
  }
  var newer = JSON.parse(JSON.stringify(good));
  newer.n = 2;
  newer.format = good.format + 1;   // a newer build wrote it: no way out (see the test of the format)
  newer.state.attempts[3].correct = 'a newer kind of answer';
  var tries = [['a field of a type this version refuses', await forge(P.code, 2, JSON.stringify(newer))],
    ['content that is not packed', await sealRaw(P.code, 2, Buffer.from('not packed at all'))],
    ['packed text that is not JSON', await forge(P.code, 2, '{"v":1,')]];
  var before = canon(await P.a.disk());
  for (var t of tries) {
    P.hub.putVersion(2, t[1]);
    var r = await P.a.sync();
    check(t[0] + ': it opened, but this version cannot use it', t === tries[0]
      // a newer format stops before the checks: the reason is in the test of the format
      ? /newer version of Life Studio wrote the synced data/.test(r) && /takes nothing in and sends nothing/.test(r)
      : /It was opened/.test(r) && /cannot use what is in it/.test(r) &&
        /updating Life Studio on this device and on your other devices may help/.test(r), r);
    check(t[0] + ': not called damaged', !/could not be opened|damaged/.test(r), r);
    var st = await P.a.status();
    eq(t[0] + ': its own code', st.error, 'unusable');
    check(t[0] + ': no way out', !st.canRescue && !st.unreadable, st);
    var once = reads(2);
    r = await P.a.sync();
    eq(t[0] + ': "Sync now" reads it again', reads(2), once + 1);
    eq(t[0] + ': nothing changed', canon(await P.a.disk()), before);
    P.hub.removeVersion(2);
  }
  P.hub.putVersion(2, tries[0][1]);
  await P.a.sync();
  await P.a.go('#/settings');
  await P.a.until('/cannot use what is in it/.test(document.querySelector("#sync-card").textContent)', 'the explanation in Settings');
  var words = await P.a.text('#sync-card');
  check('Settings offers no way out', !(await P.a.ev('!!document.querySelector(\'[data-sync="rescue"]\')')), words);
  check('Settings advises to update this device and the others', /reload this page/.test(words) && /other devices/.test(words), words);
  // A later round of its own reads it again.
  var seen = reads(2);
  await P.a.ev('window.dispatchEvent(new Event("online")); 1');
  await readAgain(2, seen, 'a round of its own reads it again');
  // A newer version that opens ends the stop by itself.
  var fine = JSON.parse(JSON.stringify(good));
  fine.n = 3;
  P.hub.putVersion(3, await forge(P.code, 3, JSON.stringify(fine)));
  await P.a.ev('window.dispatchEvent(new Event("online")); 1');
  await P.a.until('PGRE.sync.status().error === "" && PGRE.store.state._sync.n >= 3', 'a newer version that opens to end the stop');
  // A version that does not open with the key is remembered, as before.
  var damaged = P.hub.versions().slice(-1)[0] + 1;
  P.hub.putVersion(damaged, noise(9));
  r = await P.a.sync();
  check('a damaged version could not be opened', /could not be opened/.test(r), r);
  seen = reads(damaged);
  await P.a.sync();
  eq('it is not read again', reads(damaged), seen);
  eq('the way out is offered for it', (await P.a.status()).canRescue, true);
  await P.close();
});

var RESCUE_BUTTON = '!!document.querySelector(\'[data-sync="rescue"]\')', UPDATE_BUTTON = '!!document.querySelector(\'[data-sync="update"]\')';
var TRY_RESCUE = 'PGRE.sync.rescue().then(function () { return "ok"; }, function (e) { return e.message; })';
/* Settings drawn anew: it asks the offline layer again. */
async function settingsAgain(tab) {
  await tab.go('#/');
  await tab.go('#/settings');
}

/* info() of the offline layer knows only an update that is downloaded
   already. The look at the site finds one that is not. */
test('an update check that finds a newer build not downloaded yet: "Update now", and no way out', async function () {
  var P = await pair({ init2: PWA_DOUBLE + 'window.__pwaReady = false; window.__pwaFound = true;' });
  P.hub.putVersion(2, noise(9));
  var r = await P.b.sync();
  check('device 2 stops at the version it cannot open', /could not be opened/.test(r), r);
  eq('the layer knows of no downloaded update', await P.b.ev('PGRE.pwa.info().then(function (i) { return i.updateReady; })'), false);
  await P.b.go('#/settings');
  await P.b.until(UPDATE_BUTTON, 'the update in Settings');
  var words = await P.b.text('#sync-card');
  check('it says that an update waits', /update of Life Studio is waiting/.test(words), words);
  check('no way out', !(await P.b.ev(RESCUE_BUTTON)), words);
  check('Settings asked the site', (await P.b.ev('window.__checks')) >= 1);
  await P.b.click('[data-sync="update"]');
  eq('the button starts the update', await P.b.ev('window.__applied'), 1);
  await P.close();
});

/* A version that opened but that this build refuses may come from a newer
   build. The way out overwrites it for every device, so only after the
   offline layer looked at the site and found no newer build. */
/* Content that opens but is no envelope names no writer: only the site can tell whether a newer build wrote it. */
test('an unusable newest version that names no writer: the way out only after an update check that found no newer build', async function () {
  var P = await pair({ init2: PWA_DOUBLE, timing: { update: 500 } });
  P.hub.putVersion(2, await forge(P.code, 2, '{"v":1,'));
  var r = await P.b.sync();
  check('device 2 cannot use it', /cannot use what is in it/.test(r), r);
  r = await P.a.sync();
  check('device 1 cannot use it either', /cannot use what is in it/.test(r), r);
  var writes = P.hub.writes();

  // Device 1 (file://) has no offline layer: nothing there can tell whether a newer build exists.
  var st = await P.a.status();
  check('device 1: no way out without the offline layer', st.unusable === true && !st.canRescue, st);
  await P.a.go('#/settings');
  await P.a.until('/cannot use what is in it/.test(document.querySelector("#sync-card").textContent)', 'the explanation on device 1');
  var words = await P.a.text('#sync-card');
  check('device 1: Settings offers no way out', !(await P.a.ev(RESCUE_BUTTON)), words);
  check('device 1: this copy cannot check by itself; update it and reload; the way out is on a device with the installed app',
    /cannot check by itself/.test(words) && /reload this page/.test(words) && /installed app/.test(words) &&
    /checks for updates first/.test(words), words);
  r = await P.a.ev(TRY_RESCUE);
  check('device 1: the way out is refused in plain words', /cannot check by itself/.test(r), r);

  // Device 2 runs the offline layer. An update waits there: no way out.
  await P.b.go('#/settings');
  await P.b.until(UPDATE_BUTTON, 'device 2: the update in Settings');
  words = await P.b.text('#sync-card');
  check('device 2: no way out while an update waits', !(await P.b.ev(RESCUE_BUTTON)), words);
  r = await P.b.ev(TRY_RESCUE);
  check('device 2: the way out is refused while an update waits', /update of Life Studio is waiting/.test(r), r);
  // The look finds a newer build that was not downloaded before.
  await P.b.ev('window.__pwaReady = false; window.__pwaFound = true; 1');
  await settingsAgain(P.b);
  await P.b.until(UPDATE_BUTTON, 'device 2: the update found by the look');
  check('device 2: no way out after the look found a newer build', !(await P.b.ev(RESCUE_BUTTON)));
  r = await P.b.ev(TRY_RESCUE);
  check('device 2: the way out is refused after the look found a newer build', /update of Life Studio is waiting/.test(r), r);
  // The look fails.
  await P.b.ev('window.__pwaFound = false; window.__pwaFail = true; 1');
  await settingsAgain(P.b);
  await P.b.until('/could not check whether an update/.test(document.querySelector("#sync-card").textContent)', 'device 2: the failed look');
  check('device 2: no way out after a failed look', !(await P.b.ev(RESCUE_BUTTON)));
  r = await P.b.ev(TRY_RESCUE);
  check('device 2: the way out is refused after a failed look', /could not check/.test(r), r);
  // The look does not answer.
  await P.b.ev('window.__pwaFail = false; window.__pwaHold = true; 1');
  await settingsAgain(P.b);
  await P.b.until('/Checking whether an update/.test(document.querySelector("#sync-card").textContent)', 'device 2: the look under way');
  check('device 2: no way out before the answer', !(await P.b.ev(RESCUE_BUTTON)));
  r = await P.b.ev(TRY_RESCUE);
  check('device 2: the way out is refused without an answer', /could not check/.test(r), r);
  eq('nothing was sent', P.hub.writes(), writes);

  // The look finished and found no newer build: the way out.
  await P.b.ev('window.__pwaHold = false; 1');
  await settingsAgain(P.b);
  await P.b.until(RESCUE_BUTTON, 'device 2: the way out');
  words = await P.b.text('#sync-card');
  check('device 2: it says that no update waits', /No update of Life Studio is waiting/.test(words), words);
  var checks = await P.b.ev('window.__checks');
  await P.b.click('[data-sync="rescue"]');
  await P.b.until('PGRE.sync.status().mode === "on" && PGRE.sync.status().error === "" && PGRE.sync.status().working === ""', 'device 2 to send its data');
  check('the way out looked at the site once more', (await P.b.ev('window.__checks')) > checks);
  var asked = P.B.dialogs.slice(-1)[0] || '';
  check('the confirmation says what is overwritten, and for how long the old version stays',
    /synced data on GitHub/.test(asked) && /replaces its data/.test(asked) && /safety copy/.test(asked) &&
    /30 newer versions/.test(asked) && /deleted/.test(asked), P.B.dialogs);
  var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
  eq('a new version above the one that cannot be used', top, 3);
  check('made by the way out, as a new start', env.rescue === true && env.gen > 2, [env.rescue, env.gen]);
  var want = numbers(await P.b.live());
  eq('it holds the data of device 2', numbers(env.state), want);
  // Device 1 takes it over, after a safety copy of its own data.
  await P.a.go('#/');
  eq('device 1 syncs', await P.a.sync(), 'ok');
  await P.a.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, 'device 1 to take the new start');
  var copies = await P.a.copies();
  check('device 1 kept a safety copy first', copies.length >= 1 && /replaced/.test(copies[0].why), copies);
  eq('after the way out', numbers(await settled(P, 'after the way out')), want);
  await P.close();
});

/* Every version names the data format of the build that wrote it (FORMAT in
   js/sync-merge.js). Over a version that opens and names a newer format, a
   newer build wrote it: no way out, on any device, whatever the site says.
   Over one that names this format, an older one or none, this build is not
   older than its writer: the way out needs no update check, on file:// too. */
test('an unusable newest version that names its format: no way out over a newer one, no update check for the others', async function () {
  var P = await pair({ init2: PWA_DOUBLE, timing: { update: 500 } });
  var good = await openVersion(P.hub, P.code, 1);
  var mine = await P.a.ev('PGRE.syncMerge.FORMAT');
  eq('a version names the format of its writer', typeof mine === 'number' && good.format, mine);
  if (typeof mine !== 'number') mine = 1;
  async function unusableAt(n, format) {
    var v = JSON.parse(JSON.stringify(good));
    v.n = n;
    if (format === undefined) delete v.format; else v.format = format;
    v.state.attempts[3].correct = 'a newer kind of answer';
    P.hub.putVersion(n, await forge(P.code, n, JSON.stringify(v)));
  }
  var devices = [['device 1 (file://)', P.a], ['device 2 (offline layer)', P.b]];
  // A newer build wrote version 2. The look at the site finds no newer build.
  await P.b.ev('window.__pwaReady = false; 1');
  await unusableAt(2, mine + 1);
  for (var d of devices) {
    var r = await d[1].sync();
    check(d[0] + ': it takes nothing in from the version', /newer version of Life Studio wrote the synced data/.test(r) &&
      /takes nothing in and sends nothing/.test(r), r);
  }
  var writes = P.hub.writes();
  for (d of devices) {
    var st = await d[1].status();
    check(d[0] + ': no way out over a newer format', st.unusable === true && st.newer === true && !st.canRescue, st);
    await d[1].go('#/settings');
    await d[1].until('/cannot use/.test(document.querySelector("#sync-card").textContent)', d[0] + ': the explanation');
    await sleep(300);
    var words = await d[1].text('#sync-card');
    check(d[0] + ': Settings offers no way out', !(await d[1].ev(RESCUE_BUTTON)), words);
    check(d[0] + ': it says that a newer version wrote it, and that its work is not overwritten',
      /written by a newer version of Life Studio/.test(words) && /not overwritten/.test(words), words);
    r = await d[1].ev(TRY_RESCUE);
    check(d[0] + ': the way out is refused in plain words', /newer version of Life Studio/.test(r) && /Nothing was sent/.test(r), r);
  }
  eq('nothing was sent', P.hub.writes(), writes);
  // A version that this build can use ends the stop. (A newer format below the
  // newest version stops the way out: see its own test.)
  var fine = JSON.parse(JSON.stringify(good));
  fine.n = 3;
  P.hub.putVersion(3, await forge(P.code, 3, JSON.stringify(fine)));
  for (d of devices) eq(d[0] + ': a version it can use ends the stop', await d[1].sync(), 'ok');
  eq('nothing was sent', P.hub.writes(), writes);

  // No format (a build before the field), then this format. The look at the site does not answer.
  await P.b.ev('window.__pwaHold = true; 1');
  for (var t of [['no format', undefined], ['this format', mine]]) {
    var n = P.hub.versions().slice(-1)[0] + 1;
    await unusableAt(n, t[1]);
    for (d of devices) {
      r = await d[1].sync();
      check(t[0] + ', ' + d[0] + ': it cannot use the version', /cannot use what is in it/.test(r), r);
      check(t[0] + ', ' + d[0] + ': the reason names the record', /attempts, row 3, field correct/.test(r), r);
      st = await d[1].status();
      check(t[0] + ', ' + d[0] + ': the way out, without an update check', st.unusable === true && !st.newer && st.canRescue === true, st);
      await settingsAgain(d[1]);
      await d[1].until(RESCUE_BUTTON, t[0] + ', ' + d[0] + ': the way out in Settings');
    }
  }
  eq('nothing was sent before the way out', P.hub.writes(), writes);
  var dead = P.hub.versions().slice(-1)[0];
  await wayOut(P.b, 'device 2 to send its data while the look does not answer');
  var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
  eq('a new start above the version that cannot be used', top, dead + 1);
  check('made by the way out, and it names this format', env.rescue === true && env.format === mine, [env.rescue, env.format]);
  var want = numbers(await P.b.live());
  eq('it holds the data of device 2', numbers(env.state), want);
  eq('device 1 syncs', await P.a.sync(), 'ok');
  await P.a.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, 'device 1 to take the new start');
  eq('after the way out', numbers(await settled(P, 'after the way out')), want);
  await P.close();
});

/* A newer build on this device, as a stand-in: data format `f`, and checks
   that refuse a note with the words "old shape", which the older build writes. */
function newerBuild(f) {
  return '(function () { var M = PGRE.syncMerge, v = M.validate; M.FORMAT = ' + f + ';' +
    ' M.validate = function (st) { return v(st) || (JSON.stringify(st && st.notes || {}).indexOf("old shape") >= 0 ? "notes (an older shape)" : null); };' +
    ' return 1; })()';
}

/* Every version that opens names the format of its writer. A newer one: this
   build may not know its rules, even where its checks pass. It takes nothing
   in and sends nothing until it is updated. */
test('a version that this build could use but that names a newer format: not taken in, nothing sent, until an update', async function () {
  var P = await pair();
  var from = numbers(await P.a.live());
  var mine = await P.a.ev('PGRE.syncMerge.FORMAT');
  await P.a.ev(newerBuild(mine + 1));
  await P.a.ev(ACT.answer('q0', true));
  await P.a.ev(ACT.study(120));
  await ok(P.a);
  var sent = numbers(await P.a.live());
  eq('device 1 wrote version 2 in the newer format', (await openVersion(P.hub, P.code, 2)).format, mine + 1);
  await P.b.ev(ACT.answer('q1', true));
  var own = numbers(await P.b.live()), writes = P.hub.writes();
  for (var i = 1; i <= 2; i++) {
    var r = await P.b.sync();
    check('round ' + i + ': device 2 stops, a newer version of Life Studio wrote it', /newer version of Life Studio/.test(r), r);
  }
  eq('device 2 took nothing in', numbers(await P.b.live()), own);
  eq('device 2 still holds the version it agreed on', (await P.b.disk())._sync.n, 1);
  eq('device 2 sent nothing', P.hub.writes(), writes);
  var st = await P.b.status();
  check('device 2: no way out', st.newer === true && !st.canRescue, st);
  await P.b.go('#/settings');
  await P.b.until('/written by a newer version/.test(document.querySelector("#sync-card").textContent)', 'device 2: the explanation');
  check('device 2: Settings says to update, and that this device sends nothing until then',
    /Update Life Studio on this device/.test(await P.b.text('#sync-card')) && /sends nothing/.test(await P.b.text('#sync-card')));
  await P.b.go('#/');
  // The update: device 2 runs the newer build too.
  await P.b.ev(newerBuild(mine + 1));
  eq('after the update device 2 syncs', await P.b.sync(), 'ok');
  eq('nothing lost, nothing counted twice', numbers(await settled(P, 'after the update')), sum(from, sent, own));
  await P.close();
});

/* A newer build with stricter checks refuses what an older build sends, and
   that version names the older format. The way out there would replace the
   work of the older device: Settings says to update that device first, and
   offers the way out only behind a further step and a warning. Once used, the
   older device takes nothing in and sends nothing (the new start names a newer
   format), so it cannot write its old shape again: the loop does not go round.
   Its work goes into one safety copy when it is updated, and stays there. */
test('a newer build that cannot use what an older one sends: update that device first, the way out behind a warning, no loop', async function () {
  var P = await pair();
  var mine = await P.a.ev('PGRE.syncMerge.FORMAT');
  await P.a.ev(newerBuild(mine + 1));
  await P.b.ev(ACT.answer('q1', true));
  await P.b.ev(ACT.note('q41', 'old shape 1'));
  await ok(P.b);
  var r = await P.a.sync();
  check('device 1 cannot use what device 2 sent', /cannot use what is in it/.test(r), r);
  var st = await P.a.status();
  check('it names an older format', st.unusable === true && st.older === true && !st.newer && st.canRescue === true, st);
  await P.a.go('#/settings');
  await P.a.until('/runs an older version/.test(document.querySelector("#sync-card").textContent)', 'device 1: the explanation');
  var words = await P.a.text('#sync-card');
  check('device 1: another device runs an older version, update it first',
    /Another device runs an older version of Life Studio/.test(words) && /Update Life Studio on that device first/.test(words), words);
  check('device 1: the way out only behind a further step',
    await P.a.ev('document.querySelectorAll(\'[data-sync="rescue"]\').length === 1 && !!document.querySelector(\'#sync-card details:not([open]) [data-sync="rescue"]\')'), words);
  check('device 1: it says what the way out costs', /replaced/.test(words) && /only in a safety copy/.test(words), words);
  // The user takes the way out all the same.
  await P.a.ev('document.querySelector("#sync-card details").open = true; 1');
  await wayOut(P.a, 'device 1 to send its data');
  var asked = P.A.dialogs.slice(-1)[0] || '';
  check('the confirmation: the newest work of the older device is replaced and kept only in a safety copy there',
    /older version of Life Studio/.test(asked) && /replaced/.test(asked) && /only in a safety copy/.test(asked), P.A.dialogs);
  var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
  check('a new start in the newer format', env.rescue === true && env.format === mine + 1, [env.rescue, env.format]);
  var start = numbers(env.state);
  // Device 2, older build, studies on and writes its old shape again: it sends nothing.
  var copies = await storedCopies(P.b);
  for (var i = 2; i <= 4; i++) {
    await P.b.ev(ACT.answer('q' + (58 + i), true));
    await P.b.ev(ACT.note('q' + (68 + i), 'old shape ' + i));
    var writes = P.hub.writes();
    r = await P.b.sync();
    check('round ' + i + ': device 2 stops, a newer version wrote the synced data', /newer version of Life Studio/.test(r), r);
    eq('round ' + i + ': device 2 sent nothing', P.hub.writes(), writes);
  }
  st = await P.b.status();
  check('device 2: no way out', st.newer === true && !st.canRescue, st);
  eq('device 2 made no safety copy yet', (await storedCopies(P.b)).length, copies.length);
  var work = (await P.b.live()).attempts.length;
  // Device 2 is updated: it takes the new start and keeps one copy of its work.
  await P.b.ev(newerBuild(mine + 1));
  eq('device 2 syncs after the update', await P.b.sync(), 'ok');
  var list = await storedCopies(P.b), made = list.filter(function (c) {
    return !copies.some(function (o) { return o.id === c.id; });
  });
  eq('one safety copy', made.length, 1);
  check('it holds all the work of device 2 and counts as own work', made[0] && made[0].own !== false && made[0].answers === work, made);
  eq('device 2 holds the new start', numbers(await P.b.live()), start);
  // Later rounds: no new start, and the copy stays.
  await P.a.ev(ACT.answer('q8', true));
  await ok(P.a);
  await P.b.ev(ACT.answer('q50', true));
  await settled(P, 'after the update');
  eq('no further new start', (await openVersion(P.hub, P.code, P.hub.versions().slice(-1)[0])).gen, env.gen);
  check('the copy with the work of device 2 is still there', (await storedCopies(P.b)).some(function (c) { return c.id === made[0].id; }));
  await P.close();
});

/* A lower version that names a newer format proves that a newer build
   exists: the way out stops there. */
test('the way out stops at a lower version that names a newer format', async function () {
  var P = await pair();
  var good = await openVersion(P.hub, P.code, 1), mine = good.format;
  var v = JSON.parse(JSON.stringify(good));
  v.n = 2;
  v.format = mine + 1;
  P.hub.putVersion(2, await forge(P.code, 2, JSON.stringify(v)));
  v = JSON.parse(JSON.stringify(good));
  v.n = 3;
  v.state.attempts[3].correct = 'another kind of answer';
  P.hub.putVersion(3, await forge(P.code, 3, JSON.stringify(v)));
  var r = await P.b.sync();
  check('device 2 cannot use the newest version', /cannot use what is in it/.test(r), r);
  var st = await P.b.status();
  check('it names this format: the way out at once', st.canRescue === true && !st.newer && !st.older, st);
  var writes = P.hub.writes();
  r = await P.b.ev(TRY_RESCUE);
  check('the way out stops at the version below: a newer version of Life Studio wrote it',
    /newer version of Life Studio/.test(r) && /Nothing was sent/.test(r), r);
  eq('nothing was sent', P.hub.writes(), writes);
  await P.close();
});

/* The site serves the build that this device took back because it did not
   start. Closing the app does not help, and no update arrives: Settings says
   what happened and where it can be offered again. */
test('the site serves a newer build that did not start here: Settings says so, and where to offer it again', async function () {
  var P = await pair({ init2: PWA_DOUBLE + 'window.__pwaReady = false; window.__pwaBarred = true;' });
  var good = await openVersion(P.hub, P.code, 1), mine = good.format;
  P.hub.putVersion(2, await forge(P.code, 2, '{"v":1,'));   // no envelope: the way out waits for the update check
  var r = await P.b.sync();
  check('device 2 cannot use it', /cannot use what is in it/.test(r), r);
  await P.b.go('#/settings');
  await P.b.until('/did not start on this device/.test(document.querySelector("#sync-card").textContent)', 'device 2: the explanation');
  var words = await P.b.text('#sync-card');
  check('it says that a newer version did not start here, and that the Library page can offer it again',
    /newer version of Life Studio did not start on this device/.test(words) && /Library page/.test(words) && !/Close the app/.test(words), words);
  check('no way out', !(await P.b.ev(RESCUE_BUTTON)), words);
  r = await P.b.ev(TRY_RESCUE);
  check('the way out is refused for the same reason', /did not start on this device/.test(r) && /Nothing was sent/.test(r), r);
  // A version of a newer format: no promise that "Update now" appears.
  var v = JSON.parse(JSON.stringify(good));
  v.n = 3;
  v.format = mine + 1;
  P.hub.putVersion(3, await forge(P.code, 3, JSON.stringify(v)));
  r = await P.b.sync();
  check('a newer version wrote the next one', /newer version of Life Studio/.test(r), r);
  await settingsAgain(P.b);
  await P.b.until('/written by a newer version/.test(document.querySelector("#sync-card").textContent)', 'device 2: the explanation');
  await P.b.until('/did not start on this device/.test(document.querySelector("#sync-card").textContent)', 'device 2: the barred build');
  words = await P.b.text('#sync-card');
  check('it does not promise "Update now"; it names the Library page', !/appears here/.test(words) && /Library page/.test(words), words);
  await P.close();
});

test('the way out passes over a lower version that this version of Life Studio cannot use', async function () {
  var P = await pair();
  var from = numbers(await P.a.live());
  await P.a.ev(ACT.answer('q0', true));
  await P.a.ev(ACT.study(301));
  await P.a.ev(ACT.note('q40', 'sent by device 1'));
  await ok(P.a);
  eq('device 1 sent version 2', P.hub.versions(), [1, 2]);
  await P.b.ev(ACT.answer('q1', true));
  await P.b.ev(ACT.study(47));
  var want = sum(from, numbers(await P.a.live()), numbers(await P.b.live()));
  // Version 3 opens, but this version of Life Studio cannot use it. Version 4 does not open.
  var odd = await openVersion(P.hub, P.code, 2);
  odd.n = 3;
  odd.state.attempts[3].correct = 'a newer kind of answer';
  P.hub.putVersion(3, await forge(P.code, 3, JSON.stringify(odd)));
  P.hub.putVersion(4, noise(9));
  var r = await P.b.sync();
  check('device 2 stops at the newest version, which it cannot open', /could not be opened/.test(r), r);
  // What Settings is told of the stop, at every change until the way out is done.
  await P.b.ev('window.__said = []; PGRE.sync.onChange(function () { var s = PGRE.sync.status();' +
    ' window.__said.push((s.error || "-") + (s.unusable ? " unusable" : "") + (s.canRescue ? " way out" : "")); }); 1');
  await wayOut(P.b, 'device 2 to send its data');
  var said = await P.b.ev('window.__said');
  check('Settings described the newest version until the way out was done',
    said.length > 0 && said.every(function (x) { return x === 'decrypt way out' || x === '-'; }), said);
  var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
  eq('the new start is above the version that does not open', top, 5);
  eq('it counts the work of both devices, each once', numbers(env.state), want);
  check('it has the note of device 1', !!env.state.notes.q40, Object.keys(env.state.notes));
  eq('device 1 syncs', await P.a.sync(), 'ok');
  await P.a.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, 'device 1 to take the new start');
  eq('after the way out', numbers(await settled(P, 'after the way out')), want);
  await P.close();
});

/* The push of device 2 lost its answer. Device 1 took it in and sent a
   version above it, which names it. Then the version of the push itself was
   pruned or does not open, and the newest one does not open either. */
async function lostPushNamedAbove(variants) {
  for (var variant of variants) {
    var tag = variant.join(', ');
    var P = await pair();
    if (variant[0] === 'pushed before') {
      await P.b.ev(ACT.answer('q8', true));
      await ok(P.b);
      await ok(P.a);
    }
    var from = numbers(await P.a.live());
    eq(tag + ': both devices start alike', numbers(await P.b.live()), from);
    await P.b.ev(ACT.answer('q1', true));
    await P.b.ev(ACT.answer('q50', false));
    await P.b.ev(ACT.study(47));
    // From the lost answer on, device 2 must not look again until it is put
    // away: a retry (js/sync.js, soon after a push with no answer) would read
    // a version that names the push and settle it before the way out could.
    // Every list fails until its page has no network.
    P.hub.fault({ method: 'POST', path: /git\/refs$/, dropAfter: true, before: function () {
      P.hub.fault({ method: 'GET', path: /matching-refs/, times: 1e9, status: 503 });
    } });
    var open = 'JSON.parse(localStorage.getItem("pgre-state-v1"))._sync.pending ? "open" : "settled"';
    // The page then sends nothing more: put away, it still syncs on page hide.
    var r = JSON.parse(await P.b.ev('PGRE.sync.syncNow().then(function () { return "{}"; }, function () {' +
      ' window.fetch = function () { return new Promise(function () {}); };' +
      ' var s = JSON.parse(localStorage.getItem("pgre-state-v1"))._sync; return JSON.stringify({ open: !!s.pending, op: s.pending && s.pending.op, dev: s.dev }); })'));
    await P.b.kill();   // the app is put away before it looks again
    await P.b.until('location.href === "about:blank"', tag + ': device 2 to be put away');
    P.hub.clearFaults();
    eq(tag + ': the push of device 2 is left open', r.open, true);
    var pushed = P.hub.versions().slice(-1)[0];
    eq(tag + ': device 1 syncs', await P.a.sync(), 'ok');
    await P.a.ev(ACT.answer('q0', true));
    await P.a.ev(ACT.study(301));
    await ok(P.a);
    var above = P.hub.versions().slice(-1)[0], want = numbers(await P.a.live());
    eq(tag + ': device 1 sent the version above the push', above, pushed + 1);
    eq(tag + ': device 1 holds the answers of both', want.attempts, from.attempts + 3);
    eq(tag + ': the version above names the push', (await openVersion(P.hub, P.code, above)).lastOps[r.dev], r.op);
    if (variant[1] === 'pruned') P.hub.removeVersion(pushed); else P.hub.putVersion(pushed, noise(5));
    var dead = above + 1;
    P.hub.putVersion(dead, noise(9));
    await P.b.load('#/');
    await P.b.until('PGRE.sync.status().error === "decrypt"', tag + ': device 2 to stop at the version it cannot open');
    eq(tag + ': the push of device 2 is still open', await P.b.ev(open), 'open');
    await wayOut(P.b, tag + ': device 2 to send its data');
    eq(tag + ': device 2 stays joined', (await P.b.status()).mode, 'on');
    var top = P.hub.versions().slice(-1)[0], env = await openVersion(P.hub, P.code, top);
    eq(tag + ': the new start is above the version that does not open', top, dead + 1);
    eq(tag + ': it counts every number once', numbers(env.state), want);
    eq(tag + ': device 2 holds every number once', numbers(await P.b.live()), want);
    eq(tag + ': nothing is left open', await P.b.ev(open), 'settled');
    eq(tag + ': device 1 syncs', await P.a.sync(), 'ok');
    await P.a.until('PGRE.store.state._sync && PGRE.store.state._sync.gen === ' + env.gen, tag + ': device 1 to take the new start');
    eq(tag + ': after the way out', numbers(await settled(P, tag + ': after the way out')), want);
    await P.close();
  }
}
/* (1) Device 2 pushed before: its last push known to the synced data is an older one. */
test('the way out after a lost push: a newer version that names the push counts', async function () {
  await lostPushNamedAbove([['pushed before', 'does not open'], ['pushed before', 'pruned']]);
});
/* (2) The first push of device 2: its counters were never agreed on. */
test('the way out after a lost first push: a newer version that names it counts, each number once', async function () {
  await lostPushNamedAbove([['a first push', 'does not open'], ['a first push', 'pruned']]);
});

/* ——— Run ——— */
async function main() {
  var args = process.argv.slice(2);
  if (args.indexOf('--list') !== -1) { CASES.forEach(function (c) { console.log(c.name); }); return; }
  var pick = args.filter(function (a) { return a.slice(0, 2) !== '--'; })[0];
  SERVER = http.createServer(function (req, res) {
    var p = decodeURIComponent((req.url || '/').split('?')[0]);
    // Only under this folder does the app turn on its offline layer, as on the
    // phone, where the book content is not published.
    if (p.indexOf('/Life-Studio/content/') === 0) p = '/not-here';
    else if (p.indexOf('/Life-Studio/') === 0) p = p.slice('/Life-Studio'.length);
    if (p === '/') p = '/index.html';
    var f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise(function (r) { SERVER.listen(0, '127.0.0.1', r); });
  SITE = 'http://127.0.0.1:' + SERVER.address().port;
  try {
    BROWSERS.mac = await launch('mac');
    BROWSERS.phone = await launch('phone');
    for (var c of CASES) {
      if (pick && c.name.indexOf(pick) === -1) continue;
      current = c.name;
      var before = failed.length, t = Date.now();
      for (var turn = 1; ; turn++) {
        try { await c.fn(); } catch (e) {
          if (e && e.lost && turn < 3) {
            console.log('    again: ' + e.message + ' ' + JSON.stringify(e.lost));
            failed.length = before;
            continue;
          }
          check('runs to its end', false, e && e.stack);
        }
        break;
      }
      console.log((failed.length === before ? 'ok    ' : 'FAILED ') + c.name + ' (' + ((Date.now() - t) / 1000).toFixed(1) + ' s)');
    }
    current = 'guard';
    eq('the status bridge and the backup helper answered nothing (' + guard.sent + ' requests were blocked)', guard.answered, 0);
  } finally {
    if (BROWSERS.mac) await BROWSERS.mac.stop();
    if (BROWSERS.phone) await BROWSERS.phone.stop();
    SERVER.close();
    if (SERVER.closeAllConnections) SERVER.closeAllConnections();
  }
  console.log('\n' + passed + ' checks passed, ' + failed.length + ' failed');
  if (failed.length) { failed.slice(0, 40).forEach(function (f) { console.log('  - ' + f); }); process.exitCode = 1; }
}
// A case that broke off can leave its hub and its Chrome running: end them too.
function run() {
  main().catch(function (e) { console.error(e); process.exitCode = 1; }).then(function () {
    LAUNCHED.forEach(function (b) {
      try { b.proc.kill('SIGKILL'); } catch (e) { /* gone */ }
      try { fs.rmSync(b.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) { /* the system clears it */ }
    });
    process.exit(process.exitCode || 0);
  });
}
if (require.main === module) run();

/* The harness, for another test file (tools/test-sync-hostile-chrome.js): it
   empties CASES, adds its own with test(), and calls run(). */
module.exports = {
  CASES: CASES, test: test, run: run, check: check, eq: eq, canon: canon, sleep: sleep, iso: iso, TODAY: TODAY,
  richState: richState, device: device, pair: pair, pasteCode: pasteCode, pairingCode: pairingCode,
  ok: ok, idle: idle, keyOf: keyOf, forge: forge, forgeSealed: forgeSealed, openVersion: openVersion, synced: synced, ACT: ACT,
  createMockHub: createMockHub
};
