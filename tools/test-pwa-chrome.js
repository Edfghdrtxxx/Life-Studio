#!/usr/bin/env node
/* End-to-end test of the iPhone layer (sw.js, js/pwa.js, the content file, the
   Library card) in an isolated headless Chrome at 390x844 with touch.

   A small server plays GitHub Pages: the app lives under /Life-Studio/, answers carry
   max-age=600 and one Last-Modified per deploy, unknown paths are 404, /Life-Studio
   redirects, another project shares the origin. It serves the tracked and the new
   files only, so the gitignored book content cannot reach the browser, and it can
   publish deploys (in memory), break them, hang, or go away. The test content file
   is synthetic.

   The status bridge (ports 4789 and 4790) is unreachable: Chrome maps those ports to
   a dead one, every tab blocks them before it navigates, and the run fails if an
   answer from one of them arrives.

   Run:    node tools/test-pwa-chrome.js
   LS_ONLY=update,broken   only these scenarios
   LS_SHOTS=<dir>          also save screenshots
   LS_BREAK='{"file":"sw.js","from":"a","to":"b"}'   serve that file with the text
   replaced: proof that the test notices. The worktree is not changed.
   No browser behavior of iOS itself is tested here. */
'use strict';

var fs = require('fs');
var http = require('http');
var net = require('net');
var os = require('os');
var path = require('path');
var crypto = require('crypto');
var cp = require('child_process');

var ROOT = path.resolve(__dirname, '..');
var TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'life-studio-pwa-'));
var BREAK = process.env.LS_BREAK ? JSON.parse(process.env.LS_BREAK) : null;
var ONLY = (process.env.LS_ONLY || '').split(',').filter(Boolean);
var SHOTS = process.env.LS_SHOTS || '';
var BRIDGE = /^https?:\/\/(?:127\.0\.0\.1|localhost):(?:4789|4790)(?:\/|$)/;
var MIME = { html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf',
  webmanifest: 'application/manifest+json; charset=utf-8', json: 'application/json', md: 'text/markdown' };

var passed = 0, failures = [];
function check(ok, label, detail) {
  if (ok) { passed++; console.log('  PASS ' + label); return; }
  failures.push(label);
  console.log('  FAIL ' + label + (detail === undefined ? '' : '  [' + JSON.stringify(detail).slice(0, 400) + ']'));
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function ext(p) { return (/\.(\w+)$/.exec(p) || [])[1] || ''; }

/* ——— the site ——— */

var LISTED = {};
cp.execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1e8 })
  .split('\0').filter(Boolean).forEach(function (f) { if (fs.existsSync(path.join(ROOT, f))) LISTED[f] = true; });

var MINUTE = 60000;
function original(p) {
  var buf = fs.readFileSync(path.join(ROOT, p));
  if (BREAK && BREAK.file === p) {
    var text = buf.toString('utf8');
    if (text.indexOf(BREAK.from) < 0) { console.error('LS_BREAK: the text is not in ' + p); process.exit(2); }
    buf = Buffer.from(text.split(BREAK.from).join(BREAK.to));
  }
  return buf;
}

// One deploy: every script, stylesheet and theme picture carries the deploy's name,
// so a page can be asked which deploys its files came from.
function Deploy(name, opt) {
  this.name = name;
  this.token = opt && opt.token !== undefined ? opt.token : name;
  this.date = new Date(Math.floor(((opt && opt.at) || Date.now() - 60 * MINUTE) / 1000) * 1000);
  this.patch = (opt && opt.patch) || {};
}
Deploy.prototype.body = function (p) {
  if (!LISTED[p]) return null;
  var buf = original(p), kind = ext(p), text;
  if (p === 'index.html') {
    text = buf.toString('utf8').replace(/\?v=([\w.-]+)/g, '?v=$1-' + this.token)
      .replace('</head>', '  <meta name="deploy" content="' + (this.patch.meta || this.name) + '">\n</head>');
  } else if (kind === 'js' && p.indexOf('js/') === 0) {
    text = buf.toString('utf8').replace(/(\.src = '[^']+\?v=[\w.-]+)'/g, '$1-' + this.token + "'") +
      '\n;(window.__files = window.__files || {})[' + JSON.stringify(p) + '] = ' + JSON.stringify(this.name) + ';\n';
  } else if (kind === 'css' && p.indexOf('css/') === 0) {
    text = buf.toString('utf8') + '\n:root { --from-' + path.basename(p, '.css') + ': "' + this.name + '"; }\n';
  } else if (p.indexOf('css/backdrops/') === 0 && kind === 'svg') {
    text = buf.toString('utf8') + '<!-- deploy ' + this.name + ' -->';
  }
  if (this.patch[p]) text = this.patch[p](text === undefined ? buf.toString('utf8') : text);
  return text === undefined ? buf : Buffer.from(text);
};

function Site() {
  this.port = 0;
  this.sockets = new Set();
  this.hits = [];         // { method, path, search }
  this.deploy = new Deploy('A');
  this.reset();
}
Site.prototype.reset = function () { this.hang = false; this.fault = null; this.oldEdge = null; this.onHit = null; this.ahead = 0; };
Site.prototype.up = async function () {
  var self = this;
  if (this.server) return;
  // Not one of the ports that the system hands out: another program could take it
  // while this server is down.
  for (var i = 0; !this.server; i++) {
    var port = this.port || 20000 + Math.floor(Math.random() * 20000);
    var server = http.createServer(function (req, res) { self.answer(req, res); });
    server.on('connection', function (s) { self.sockets.add(s); s.on('close', function () { self.sockets.delete(s); }); });
    try {
      await new Promise(function (r, j) { server.once('error', j); server.listen(port, '127.0.0.1', r); });
      this.server = server;
    } catch (e) { if (i === 20) throw e; await sleep(100); }
  }
  this.port = this.server.address().port;
  this.origin = 'http://127.0.0.1:' + this.port;
  this.url = this.origin + '/Life-Studio/';
};
Site.prototype.down = async function () {
  var server = this.server, sockets = this.sockets;
  if (!server) return;
  this.server = null;
  var closed = new Promise(function (r) { server.close(r); });
  sockets.forEach(function (s) { s.destroy(); });
  await closed;
};
Site.prototype.answer = function (req, res) {
  var u = new URL(req.url, 'http://x'), pathname = decodeURIComponent(u.pathname), self = this;
  this.hits.push({ method: req.method, path: pathname, search: u.search });
  if (this.hang) return;                                    // accepts, never answers
  if (pathname.indexOf('/Other/') === 0) {
    res.writeHead(200, { 'content-type': pathname.endsWith('.json') ? 'application/json' : 'text/html' });
    res.end(pathname.endsWith('.json') ? '{"other":true}' : '<!doctype html><title>other project</title>');
    return;
  }
  // A development server: the same app at the root of a loopback port.
  var atRoot = pathname === '/' || (pathname.indexOf('/Life-Studio') !== 0 && LISTED[pathname.slice(1)]);
  if (!atRoot && pathname === '/Life-Studio') { res.writeHead(301, { location: '/Life-Studio/' + u.search }); res.end(); return; }
  var p = atRoot ? (pathname.slice(1) || 'index.html') : pathname.replace(/^\/Life-Studio\//, '') || 'index.html';
  if (this.onHit) this.onHit(p);
  var fault = this.fault && this.fault(p, u, req);
  if (fault === 'stuck' || fault === 'stuck404') { res.writeHead(fault === 'stuck' ? 200 : 404, { 'content-type': MIME[ext(p)], 'content-length': 100000 }); res.write('/* '); return; }
  if (fault === 'cut') { res.writeHead(200, { 'content-type': MIME[ext(p)], 'content-length': 100000 }); res.write('/* '); setTimeout(function () { req.socket.destroy(); }, 20); return; }
  if (fault) { res.writeHead(fault.status, fault.headers || {}); res.end(fault.body || ''); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  var from = this.oldEdge && this.oldEdge.has(p) ? this.oldEdge.deploy : this.deploy;
  var body = from.body(p);
  if (!body) { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>Site not found</title>'); return; }
  var headers = { 'content-type': MIME[ext(p)] || 'application/octet-stream', 'cache-control': 'max-age=600',
    date: new Date(Date.now() + self.ahead).toUTCString(), 'last-modified': from.date.toUTCString(), etag: '"' + sha(body).slice(0, 16) + '"' };
  if (ext(p) === 'html' || p === 'sw.js') headers['content-security-policy'] = "connect-src 'self' https://api.github.com " + 'http://localhost:' + self.port;
  if (req.headers.range) { headers['content-range'] = 'bytes 0-9/' + body.length; res.writeHead(206, headers); res.end(body.slice(0, 10)); return; }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? '' : body);
};
Site.prototype.publish = function (deploy) { this.deploy = deploy; };
var site = new Site();

/* ——— Chrome ——— */

var chrome = null, browser = null, cdpPort = 0;
var bridge = { blocked: 0, answered: 0 };

function freePort() {
  return new Promise(function (resolve) {
    var s = net.createServer();
    s.listen(0, '127.0.0.1', function () { var p = s.address().port; s.close(function () { resolve(p); }); });
  });
}

function connect(url, onEvent) {
  return new Promise(function (resolve, reject) {
    var ws = new WebSocket(url), id = 0, waiting = new Map();
    ws.onerror = function () { reject(new Error('cannot connect to ' + url)); };
    ws.onmessage = function (e) {
      var m = JSON.parse(e.data);
      if (m.id) {
        var w = waiting.get(m.id);
        waiting.delete(m.id);
        if (w) { if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); }
      } else if (onEvent) onEvent(m.method, m.params);
    };
    ws.onclose = function () { waiting.forEach(function (w) { w.reject(new Error('tab closed')); }); waiting.clear(); };
    ws.onopen = function () {
      resolve({ close: function () { ws.close(); }, send: function (method, params) {
        return new Promise(function (res, rej) {
          var n = ++id, timer = setTimeout(function () { waiting.delete(n); rej(new Error('no answer from Chrome: ' + method + ' ' + JSON.stringify(params || {}).slice(0, 200))); }, 60000);
          waiting.set(n, { resolve: function (v) { clearTimeout(timer); res(v); }, reject: function (e) { clearTimeout(timer); rej(e); } });
          ws.send(JSON.stringify({ id: n, method: method, params: params || {} }));
        });
      } });
    };
  });
}

async function startChrome() {
  var bin = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
    .filter(Boolean).find(function (b) { return fs.existsSync(b); });
  if (!bin) { console.error('LAUNCHER_UNAVAILABLE: Chrome not found'); process.exit(2); }
  cdpPort = await freePort();
  var dead = ['127.0.0.1:4789', 'localhost:4789', '127.0.0.1:4790', 'localhost:4790'].map(function (h) { return 'MAP ' + h + ' 127.0.0.1:9'; });
  chrome = cp.spawn(bin, ['--headless=new', '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + path.join(TMP, 'profile'),
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-extensions', '--host-resolver-rules=' + dead.concat('MAP api.github.com ~NOTFOUND').join(', '),
    'about:blank'], { stdio: 'ignore' });
  for (var i = 0; i < 60; i++) {
    await sleep(200);
    try {
      var v = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/version')).json();
      browser = await connect(v.webSocketDebuggerUrl);
      return;
    } catch (e) { /* not up yet */ }
  }
  throw new Error('Chrome did not start');
}

// A context is one device: its own storage, its own service workers.
async function device(opt) {
  var ctx = (await browser.send('Target.createBrowserContext')).browserContextId;
  var tabs = [];
  return {
    id: ctx,
    tab: async function (extra) { var t = await openTab(ctx, Object.assign({}, opt, extra)); tabs.push(t); return t; },
    close: async function () {
      tabs.forEach(function (t) { t.close(); });
      await browser.send('Target.disposeBrowserContext', { browserContextId: ctx });
    }
  };
}

async function openTab(ctx, opt) {
  var target = (await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx })).targetId;
  var t = { id: target, exceptions: [], responses: [], failed: [], urls: {}, loads: 0 };
  var c = await connect('ws://127.0.0.1:' + cdpPort + '/devtools/page/' + target, function (method, p) {
    if (method === 'Runtime.exceptionThrown') {
      var d = p.exceptionDetails;
      t.exceptions.push((d.exception && d.exception.description || d.text) + ' @' + (d.url || ''));
    } else if (method === 'Page.loadEventFired') t.loads++;
    else if (method === 'Network.requestWillBeSent') { t.urls[p.requestId] = p.request.url; if (BRIDGE.test(p.request.url)) bridge.blocked++; }
    else if (method === 'Network.responseReceived') {
      if (BRIDGE.test(p.response.url)) bridge.answered++;
      t.responses.push({ url: p.response.url, status: p.response.status, worker: !!p.response.fromServiceWorker, type: p.type });
    } else if (method === 'Network.loadingFailed') {
      var u = t.urls[p.requestId] || '';
      if (!BRIDGE.test(u)) t.failed.push(u + ' ' + p.errorText);
    } else if (method === 'Fetch.requestPaused') {
      c.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200,
        responseHeaders: [{ name: 'access-control-allow-origin', value: '*' }, { name: 'content-type', value: 'text/plain' }],
        body: Buffer.from('mock-hub').toString('base64') }).catch(function () {});
    }
  });
  t.send = c.send;
  t.close = function () { c.close(); };
  // Close the tab, also when its page is in an endless loop.
  t.end = async function () {
    await browser.send('Target.closeTarget', { targetId: target }).catch(function () {});
    for (var i = 0; i < 50; i++) {
      var all = (await browser.send('Target.getTargets')).targetInfos;
      if (!all.some(function (x) { return x.targetId === target; })) break;
      await sleep(100);
    }
    c.close();
  };
  await t.send('Network.enable');
  await t.send('Network.setBlockedURLs', { urls: ['*://127.0.0.1:4789/*', '*://localhost:4789/*', '*://127.0.0.1:4790/*', '*://localhost:4790/*'] });
  await t.send('Page.enable');
  await t.send('Runtime.enable');
  await t.send('Fetch.enable', { patterns: [{ urlPattern: 'https://api.github.com/*' }] });
  await t.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await t.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  // Notes when the page has reported its start; opt.mute: the report is never sent, as
  // when the app is closed before it can.
  await t.send('Page.addScriptToEvaluateOnNewDocument', { source: 'if (window.ServiceWorker) (function () {' +
    'var post = ServiceWorker.prototype.postMessage; ServiceWorker.prototype.postMessage = function (m) {' +
    'if (m && m.type === "booted") { setTimeout(function () { window.__told = true; }, 50); if (' + !!opt.mute + ') return; }' +
    'return post.apply(this, arguments); }; })();' });
  if (opt.script) await t.send('Page.addScriptToEvaluateOnNewDocument', { source: opt.script });

  t.run = async function (fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    var r = await t.send('Runtime.evaluate', { expression: '(' + fn + ')(' + args.map(function (a) { return JSON.stringify(a); }).join(',') + ')',
      awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text);
    return r.result.value;
  };
  t.until = async function (what, fn, ms) {
    var args = Array.prototype.slice.call(arguments, 3), end = Date.now() + (ms || 15000), v;
    while (Date.now() < end) {
      try { v = await t.run.apply(t, [fn].concat(args)); } catch (e) { v = null; }
      if (v) return v;
      await sleep(100);
    }
    throw new Error('timeout: ' + what);
  };
  // The same without an error: null when it does not happen, also when the page hangs.
  t.soon = function (fn, ms) {
    var args = [''].concat(Array.prototype.slice.call(arguments));
    args[2] = ms || 8000;
    return Promise.race([t.until.apply(t, args).catch(function () { return null; }), sleep(args[2] + 500).then(function () { return null; })]);
  };
  t.loading = async function (start) {
    var n = t.loads;
    await start();
    for (var i = 0; i < 900 && t.loads === n; i++) await sleep(50);     // 45 s: the machine may be busy
    if (t.loads === n) throw new Error('the page did not finish loading');
    await sleep(150);
    // A start counts as good only after the page has said so.
    await t.soon(function () { return !(window.PGRE && PGRE.pwa && PGRE.pwa.enabled && navigator.serviceWorker.controller) || window.__told; }, 4000);
  };
  t.open = function (url) { return t.loading(function () { return t.send('Page.navigate', { url: url }); }); };
  t.reload = function () { return t.loading(function () { return t.send('Page.reload'); }); };
  t.forget = function () { t.exceptions = []; t.responses = []; t.failed = []; };
  t.tap = async function (sel) {
    var b = await t.until('element ' + sel, function (s) {
      // A toast (an XP reward) sits at the top of a phone screen for 4.2 s
      // (css/mobile.css) and would take the touch meant for the element.
      // A toast that holds the element (the update offer) stays.
      var e = document.querySelector(s);
      document.querySelectorAll('#toasts .toast').forEach(function (x) { if (!e || !x.contains(e)) x.remove(); });
      if (!e) return null;
      e.scrollIntoView({ block: 'center' });
      var r = e.getBoundingClientRect();
      return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    }, 8000, sel);
    await t.send('Page.bringToFront');    // Chrome gives no touch to a tab in the background
    await t.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [b] });
    await t.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(120);
  };
  t.go = async function (hash) { await t.run(function (h) { location.hash = h; }, hash); await sleep(250); };
  t.shot = async function (name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    var s = await t.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(s.data, 'base64'));
  };
  t.choose = async function (file) {
    var doc = await t.send('Runtime.evaluate', { expression: "document.getElementById('pack-input')" });
    await t.send('DOM.setFileInputFiles', { files: [file], objectId: doc.result.objectId });
  };
  return t;
}

/* ——— questions to the page ——— */

// Runs in the page: { state, caches of this layer, deploys the files came from }.
async function look() {
  var prefix = 'life-studio-pwa:/Life-Studio/:', names = await caches.keys(), state = null, pack = null;
  if (names.indexOf(prefix + 'meta') >= 0) {
    var meta = await caches.open(prefix + 'meta');
    var r = await meta.match(new URL('__life-studio/state', location.origin + '/Life-Studio/').href);
    if (r) state = await r.json();
    r = await meta.match(new URL('__life-studio/pack', location.origin + '/Life-Studio/').href);
    if (r) pack = await r.json();
  }
  var from = {};
  Object.keys(window.__files || {}).forEach(function (f) { from[window.__files[f]] = (from[window.__files[f]] || 0) + 1; });
  var css = getComputedStyle(document.documentElement);
  ['fonts', 'style', 'visualizer', 'print', 'motion', 'life-studio', 'concepts', 'mobile'].forEach(function (n) {
    var v = css.getPropertyValue('--from-' + n).trim().replace(/"/g, '');
    if (v) from[v] = (from[v] || 0) + 1;
  });
  var meta2 = document.querySelector('meta[name="deploy"]');
  var view = document.getElementById('view');
  return {
    state: state, pack: pack, from: Object.keys(from).sort().join('+'), files: Object.keys(window.__files || {}).length,
    html: meta2 ? meta2.content : '', controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
    booted: !!(window.PGRE && PGRE.store && PGRE.store.state && view && view.firstElementChild),
    shells: names.filter(function (n) { return n.indexOf(prefix + 'shell:') === 0; }).length,
    packs: names.filter(function (n) { return n.indexOf(prefix + 'pack:') === 0; }).length,
    toast: !!document.getElementById('pwa-ready'),
    toastShown: !!(document.getElementById('pwa-ready') && document.getElementById('pwa-ready').offsetParent !== null)
  };
}

// The layer is installed and answers for this tab: the state every scenario starts from.
async function install(tab) {
  await tab.open(site.url);
  await tab.until('the offline copy is complete', async function () {
    var r = await navigator.serviceWorker.getRegistration();
    return !!(r && r.active && (await PGRE.pwa.info()).app);
  }, 60000);
  await tab.reload();
  await tab.until('the start is confirmed', async function () {
    var m = await caches.open('life-studio-pwa:/Life-Studio/:meta');
    var r = await m.match(location.origin + '/Life-Studio/__life-studio/state');
    return r && (await r.json()).current.healthy;
  });
}

// Ask the worker to look for a deploy now and wait for its answer.
function askCheck(tab) {
  return tab.run(function () {
    return new Promise(function (resolve) {
      var ch = new MessageChannel();
      ch.port1.onmessage = function (e) { resolve(e.data); };
      navigator.serviceWorker.controller.postMessage({ type: 'check' }, [ch.port2]);
      setTimeout(function () { resolve({ error: 'no answer' }); }, 30000);
    });
  });
}

// The look that sync waits for before its way out (js/pwa.js checkForUpdate):
// 'none', 'ready' or 'unknown'. A page without the function answers 'missing'.
function lookNow(tab) {
  return tab.run(function () {
    return PGRE.pwa && PGRE.pwa.checkForUpdate ? PGRE.pwa.checkForUpdate() : 'missing';
  });
}

async function lazyFile(tab, id) {
  return tab.run(function (src) {
    return new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(window.__files[src.split('?')[0]]); };
      s.onerror = function () { resolve('missing'); };
      document.head.appendChild(s);
    });
  }, id);
}

function stopWorkers(tab) {
  return tab.send('ServiceWorker.enable').then(function () { return tab.send('ServiceWorker.stopAllWorkers'); }).then(function () { return sleep(300); });
}

var ROUTES = ['#/', '#/formulas', '#/practice/all', '#/mistakes', '#/plan', '#/exam', '#/library', '#/settings', '#/subject/physics',
  '#/subject/physics/lab', '#/concepts', '#/concepts/visualizers', '#/achievements', '#/study-time', '#/focus', '#/history', '#/notes',
  '#/search', '#/analytics', '#/build', '#/topic/cm'];

async function walk(tab) {
  var empty = [];
  for (var i = 0; i < ROUTES.length; i++) {
    await tab.go(ROUTES[i]);
    var n = await tab.run(function () { return (document.getElementById('view').innerText || '').trim().length; });
    if (n < 20) empty.push(ROUTES[i]);
  }
  return empty;
}

// Failed or unsuccessful same-origin requests, except book content (404 without a pack).
function broken(tab) {
  return tab.failed.filter(function (f) { return f.indexOf(site.url) === 0 && f.indexOf(site.url + 'content/') !== 0; })
    .concat(tab.responses.filter(function (r) {
      return r.url.indexOf(site.url) === 0 && r.url.indexOf(site.url + 'content/') !== 0 && r.status >= 400;
    }).map(function (r) { return r.status + ' ' + r.url; }));
}

/* ——— the synthetic content file ——— */

var PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==', 'base64');

function fixture(name, word) {
  var root = path.join(TMP, name);
  ['bank', 'book-assets', 'ets-assets', 'card-assets', 'bank/.backups'].forEach(function (d) { fs.mkdirSync(path.join(root, 'content', d), { recursive: true }); });
  var qs = [1, 2, 3].map(function (n) {
    return { id: 'synt-' + n, topic: 'cm', difficulty: 1, q: 'Synthetic ' + word + ' question ' + n + ': what is $1+' + n + '$?' +
      '<img class="q-fig" src="content/book-assets/synthetic.png" alt="a dot">', choices: ['$1$', '$2$', '$3$', '$4$', '$5$'], answer: n, sol: 'Count.' };
  });
  fs.writeFileSync(path.join(root, 'content/bank/cpg-questions.js'), 'window.PGRE = window.PGRE || {};\nPGRE.BOOK_QUESTIONS = ' + JSON.stringify(qs) + ';\nwindow.__word = ' + JSON.stringify(word) + ';\n');
  fs.writeFileSync(path.join(root, 'content/bank/.backups/old.js'), 'throw 1;');
  fs.writeFileSync(path.join(root, 'content/.DS_Store'), 'x');
  fs.writeFileSync(path.join(root, 'content/book-assets/synthetic.png'), PIXEL);
  fs.writeFileSync(path.join(root, 'content/book-assets/_page_1_Figure_1.jpeg'), PIXEL);
  fs.writeFileSync(path.join(root, 'content/ets-assets/ex-q1.png'), PIXEL);
  fs.writeFileSync(path.join(root, 'content/card-assets/own-card.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>window.__svgRan=1</script><rect width="4" height="4"/></svg>');
  return root;
}

function build(args, env) {
  var r = cp.spawnSync(process.execPath, [path.join(ROOT, 'tools/build-content-pack.js')].concat(args), { encoding: 'utf8', env: Object.assign({}, process.env, env) });
  return { ok: r.status === 0, text: r.stdout + r.stderr, code: (/Check code:\s+(\S+)/.exec(r.stdout) || [])[1] };
}

// A pack made by hand, for the files that the builder would never make.
function handMade(name, files, change) {
  var head = { format: 1, created: '2026-12-01T10:00:00.000Z', files: files.map(function (f) {
    var item = { path: f.path, size: f.body.length, sha256: sha(f.body) };
    Object.assign(item, f.head || {});
    return item;
  }) };
  var text = Buffer.from(JSON.stringify(head));
  var parts = { front: 'LSPACK1\n' + String(text.length).padStart(10, '0') + '\n', head: text, bodies: files.map(function (f) { return f.body; }) };
  if (change) change(parts);
  var file = path.join(TMP, name + '.lspack');
  fs.writeFileSync(file, Buffer.concat([Buffer.from(parts.front), parts.head].concat(parts.bodies)));
  return file;
}

// A content file with one program in it.
function program(name, text) {
  return handMade(name, [{ path: 'content/bank/cpg-questions.js', body: Buffer.from(text) }]);
}

// The check code that the Mac prints for a content file.
function codeOf(file) {
  var b = fs.readFileSync(file), from = 19, length = Number(b.slice(8, 18).toString());
  return sha(b.slice(from, from + length)).slice(0, 20).toUpperCase().match(/.{4}/g).join('-');
}

// Type the last four characters of the code, if the page asks for them.
async function typeCode(tab, four) {
  if (!(await tab.run(function () { return !!document.getElementById('pack-typed'); }))) return;
  await tab.tap('#pack-typed');
  await tab.run(function () { document.getElementById('pack-typed').select(); });
  await tab.send('Input.insertText', { text: four });
}

async function importThrough(tab, file) {
  await tab.go('#/library');
  await tab.until('the Library card', function () { return !!document.getElementById('pack-pick'); });
  await tab.choose(file);
  var r = await tab.until('a question or an error', function () {
    var e = document.getElementById('pack-error'), c = document.getElementById('pack-code');
    return e ? { error: e.textContent } : c ? { code: c.textContent } : null;
  });
  if (r.error) return r;
  await typeCode(tab, codeOf(file).slice(-4));
  await tab.tap('#pack-import');
  return tab.until('the end of the import', function () {
    var e = document.getElementById('pack-error'), d = document.getElementById('pack-done'), w = document.getElementById('pack-wrong');
    return e ? { error: e.textContent } : d ? { done: true } : w && w.textContent ? { error: w.textContent } : null;
  }, 60000).then(function (out) { out.code = r.code; return out; });
}

/* ——— scenarios ——— */

var scenarios = {};

scenarios.offline = async function () {
  var d = await device(), other = await d.tab(), tab = await d.tab();
  // Another project of the same account, on the same origin, with look-alike names.
  var foreign = ['other-app-v1', 'life-studio-old', 'life-studio-pwa:/Other/:shell:1', 'life-studio-pwa:/Life-Studio/x:shell:1', 'workbox-precache'];
  await other.open(site.origin + '/Other/');
  await other.run(async function (names) {
    for (var n of names) await (await caches.open(n)).put('/Other/file', new Response('mine'));
    localStorage.setItem('other-project', 'mine');
  }, foreign);

  await tab.open(site.origin + '/Life-Studio');
  check((await tab.run(function () { return location.pathname; })) === '/Life-Studio/', 'the redirect to the folder with a slash works');
  var before = await tab.run(function () { return Object.keys(localStorage).sort(); });
  await install(tab);
  var s = await tab.run(look);
  check(s.controlled && s.state.current.healthy, 'the first visit installs the offline copy and the next start is confirmed');
  check(s.state.current.files > 100 && s.state.current.bytes > 3e6, 'the offline copy holds the whole app (' + s.state.current.files + ' files, ' + (s.state.current.bytes / 1048576).toFixed(1) + ' MB)');
  var after = await tab.run(function () { return Object.keys(localStorage).sort(); });
  check(JSON.stringify(before) === JSON.stringify(after), 'the layer writes nothing to localStorage', after);

  // What git holds against what the offline copy holds.
  var stored = await tab.run(async function (id) {
    return (await (await caches.open('life-studio-pwa:/Life-Studio/:shell:' + id)).keys()).map(function (r) { return new URL(r.url).pathname.replace('/Life-Studio/', ''); });
  }, s.state.current.id);
  var wanted = Object.keys(LISTED).filter(function (f) {
    return /^(?:js|css|fonts|vendor|icons|simulations)\//.test(f) && /\.(?:js|css|woff2|png|svg|html)$/.test(f) || f === 'manifest.webmanifest' || f === 'index.html';
  });
  var absent = wanted.filter(function (f) { return stored.indexOf(f) < 0; });
  // Icons other than the linked one are read by the system when it adds the app, not by the app.
  var known = ['icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'];
  check(absent.every(function (f) { return known.indexOf(f) >= 0; }), 'no file of the app is missing from the offline copy', absent.filter(function (f) { return known.indexOf(f) < 0; }));
  check(!stored.some(function (f) { return /^(?:content|tools|20_docs|99_System)\//.test(f); }), 'no content, tool or document is in the offline copy');

  var m = await tab.run(async function () { return (await fetch('manifest.webmanifest')).json(); });
  check(m.start_url === './' && m.scope === './' && m.display === 'standalone' && m.icons.length >= 3, 'the manifest is relative to its folder');
  ['apple-touch-icon.png:180', 'icon-192.png:192', 'icon-512.png:512', 'icon-maskable-512.png:512'].forEach(function (x) {
    var b = fs.readFileSync(path.join(ROOT, 'icons', x.split(':')[0]));
    check(b.readUInt32BE(16) === +x.split(':')[1] && b.readUInt32BE(20) === +x.split(':')[1] && b[25] === 2, x.split(':')[0] + ' has its size and no transparency');
  });

  await site.down();
  try {
    await stopWorkers(tab);
    tab.forget();
    await tab.reload();
    s = await tab.run(look);
    check(s.booted && s.from === 'A' && s.html === 'A', 'without any server the app starts, every file from the stored deploy', s.from);
    var empty = await walk(tab);
    check(!empty.length, 'offline: all ' + ROUTES.length + ' pages open', empty);
    check(!tab.exceptions.length, 'offline: no page error', tab.exceptions);
    check(!broken(tab).length, 'offline: no file of the app failed to load', broken(tab));
    await tab.go('#/formulas');
    await tab.tap('[data-mode="browse"]');
    await tab.until('the card search', function () { return !!PGRE.formulaSearch; });
    await tab.go('#/search');
    await tab.until('the search engine', function () { return !!(PGRE.search && PGRE.flashmodes); });
    check(true, 'offline: the three scripts that load on demand are there');
    var fonts = await tab.run(async function () {
      var out = {};
      for (var f of ['Newsreader', 'Inter', 'JetBrains Mono', 'EB Garamond', 'KaTeX_Main', 'KaTeX_Math', 'KaTeX_Size1', 'KaTeX_AMS']) {
        try { out[f] = (await document.fonts.load('16px "' + f + '"')).every(function (x) { return x.status === 'loaded'; }); } catch (e) { out[f] = false; }
      }
      return out;
    });
    check(Object.keys(fonts).every(function (f) { return fonts[f]; }), 'offline: text and math fonts load', fonts);
    await tab.run(function () { PGRE.setTheme('star-chart'); });
    await sleep(800);
    check(await tab.run(async function () { return (await (await fetch('css/backdrops/star-chart.svg')).text()).indexOf('deploy A') > 0 &&
      (await fetch('css/backdrops/star-chart-base.svg')).ok; }), 'offline: the Star chart pictures load');
    check(!broken(tab).length, 'offline: still no failed file', broken(tab));
    await tab.go('#/library');
    await tab.until('the Library card', function () { return !!document.getElementById('pack-none'); });
    check(await tab.run(function () { return PGRE.allQuestions().length > 5 && !PGRE.BOOK_QUESTIONS; }), 'offline without a content file the public questions are there');
    await tab.shot('library-no-pack');
    await tab.run(function () { location.hash = '#/'; });
    await tab.open(site.url + 'simulations/oscillator.html');
    check((await tab.run(function () { return document.title + typeof katex; })).indexOf('object') > 0, 'offline: the standalone simulation opens with its math library');
  } finally { await site.up(); }

  // A network that accepts and never answers is worse than none.
  site.hang = true;
  var t0 = Date.now();
  await tab.open(site.url);
  var ms = Date.now() - t0;
  check((await tab.run(look)).booted && ms < 5000, 'a network that never answers does not delay the start (' + ms + ' ms)');
  site.reset();
  var first = await askCheck(tab), again = await askCheck(tab);
  check(again.result === 'same', 'a look for updates that met the silent network ends, and the next one works', [first, again]);

  var still = await other.run(async function (names) {
    var ok = localStorage.getItem('other-project') === 'mine';
    for (var n of names) { var r = await caches.match('/Other/file', { cacheName: n }); ok = ok && !!r && (await r.text()) === 'mine'; }
    return ok;
  }, foreign);
  check(still, 'the caches and the storage of other projects are untouched');
  await d.close();
};

scenarios.requests = async function () {
  var d = await device(), tab = await d.tab();
  await install(tab);
  tab.forget();
  var out = await tab.run(async function (otherOrigin) {
    async function text(p) { try { return await (await p).text(); } catch (e) { return 'error ' + e.message; } }
    return {
      hub: await text(fetch('https://api.github.com/repos/o/r/git/matching-refs/heads/v/')),
      hubPost: await text(fetch('https://api.github.com/repos/o/r/git/refs', { method: 'POST', body: '{}' })),
      cross: await text(fetch(otherOrigin + '/Life-Studio/index.html', { mode: 'no-cors' })),
      other: await text(fetch('/Other/data.json')),
      range: (await fetch('css/style.css', { headers: { range: 'bytes=0-9' } })).status,
      post: (await fetch('index.html', { method: 'POST', body: 'x' })).status,
      own: (await fetch('js/app.js')).status
    };
  }, 'http://localhost:' + site.port);
  await sleep(200);
  function seen(part) { return tab.responses.filter(function (r) { return r.url.indexOf(part) >= 0; }); }
  check(out.hub === 'mock-hub' && out.hubPost === 'mock-hub' && seen('api.github.com').length >= 2 &&
    seen('api.github.com').every(function (r) { return !r.worker; }), 'api.github.com is never intercepted', out);
  check(seen('localhost:').length && seen('localhost:').every(function (r) { return !r.worker; }), 'a request to another origin is never intercepted');
  check(out.other.indexOf('other') > 0 && seen('/Other/data.json').every(function (r) { return !r.worker; }), 'a request to another project of the same origin is never intercepted');
  check(out.range === 206 && seen('css/style.css').some(function (r) { return r.status === 206 && !r.worker; }), 'a range request is left to the browser', out.range);
  check(out.post === 405 && site.hits.some(function (h) { return h.method === 'POST' && /index\.html$/.test(h.path); }), 'a POST reaches the server');
  check(out.own === 200 && seen('js/app.js').some(function (r) { return r.worker; }), 'a file of the app is answered from the offline copy');
  await tab.open(site.origin + '/Other/');
  check(!(await tab.run(function () { return !!navigator.serviceWorker.controller; })), 'a page of another project is not controlled');
  await d.close();
};

scenarios.update = async function () {
  var d = await device(), tab = await d.tab(), second = await d.tab();
  site.publish(new Deploy('A'));
  await install(tab);
  await second.open(site.url);
  // The HTTP cache now holds an old copy of a file without a version token.
  await tab.run(async function () { await fetch('css/backdrops/star-chart.svg?direct', { cache: 'default' }); });
  await tab.run(function () { window.__alive = true; });
  var seen = await lookNow(tab);
  check(seen === 'none', 'the look before the way out of sync: no newer build, and this page runs the build in use', seen);

  site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));
  var r = await askCheck(tab);
  check(r.result === 'ready', 'a new deploy is found and stored', r);
  // The worker answers "same" now (the site is the waiting version): an update still waits.
  seen = await lookNow(tab);
  check(seen === 'ready', 'the look says that an update waits', seen);
  await tab.until('the control', function () { return !!document.getElementById('pwa-ready'); });
  var s = await tab.run(look);
  check(s.from === 'A' && s.toastShown && (await tab.run(function () { return window.__alive === true; })), 'the control appears and the page is not reloaded');
  await tab.send('Page.bringToFront');    // a tab in the background does not finish its fade
  await tab.until('the end of the fade', function () { return getComputedStyle(document.getElementById('pwa-ready')).opacity === '1'; });
  await tab.shot('update-ready');
  check((await second.run(look)).from === 'A', 'the second tab stays on the old version');
  await tab.go('#/practice/all');
  check(!(await tab.run(look)).toastShown, 'the control hides during practice');
  await tab.go('#/');
  check((await tab.run(look)).toastShown, 'the control comes back after it');
  check(await tab.run(function () {
    var r = document.getElementById('pwa-update').getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && r.height >= 24;
  }), 'the control is inside the 390 px screen');

  await tab.reload();
  s = await tab.run(look);
  check(s.from === 'A' && s.html === 'A', 'a reload without the tap stays on the old version', s.from);
  check((await lazyFile(tab, 'js/search.js?v=x')) === 'A', 'a script loaded later comes from the same old version');
  await stopWorkers(tab);
  check((await lazyFile(tab, 'js/flashmodes.js?v=x')) === 'A', 'the same after the browser stopped the service worker');
  await site.down();
  await tab.reload();
  check((await tab.run(look)).from === 'A', 'offline it is still the old version');
  await site.up();
  await tab.until('the control after a start', function () { return !!document.getElementById('pwa-ready'); });

  await tab.loading(function () { return tab.tap('#pwa-update'); });
  s = await tab.run(look);
  var tags = original('index.html').toString('utf8').match(/<script src="js\//g).length;
  check(s.from === 'B' && s.html === 'B' && s.files >= tags, 'after the tap every file is new (' + s.files + ' scripts)', s);
  var empty = await walk(tab);
  s = await tab.run(look);
  check(!empty.length && s.from === 'B', 'all pages of the new version open, with no old file', s.from);
  check(await tab.run(async function () { return (await (await fetch('css/backdrops/star-chart.svg')).text()).indexOf('deploy B') > 0; }),
    'a file without a version token is new too: the HTTP cache was bypassed');
  check(!(await tab.run(look)).toast, 'the control is gone');
  s = await second.run(look);
  check(s.from === 'A' && (await lazyFile(second, 'js/formula-search.js?v=x')) === 'A', 'the second tab still gets old files until it is reloaded');
  seen = await lookNow(second);
  check(seen === 'unknown', 'the look in the second tab: it does not run the build in use, so it is not the newest', seen);
  seen = await lookNow(tab);
  check(seen === 'none', 'the look in the tab that took the update: no newer build', seen);
  await second.reload();
  check((await second.run(look)).from === 'B', 'after its reload the second tab is new');
  await tab.until('the new start is confirmed', async function () { return (await (await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).match('/Life-Studio/__life-studio/state')).json()).current.healthy; });

  // Same tokens, other content: found through the date of the deploy.
  site.publish(new Deploy('C', { token: 'B', at: Date.now() - 30 * MINUTE, patch: { meta: 'B' } }));
  r = await askCheck(tab);
  check(r.result === 'ready', 'a deploy that forgot to change its tokens is found', r);
  // Same content again (a deploy of documents only): nothing is offered.
  site.publish(new Deploy('B', { at: Date.now() - 25 * MINUTE }));
  r = await askCheck(tab);
  s = await tab.run(look);
  check(r.result === 'same' && !s.state.ready, 'a deploy that changes no file of the app is not offered', r);
  check(s.shells <= 2 && s.state.stored.length === s.shells, 'old copies are deleted (' + s.shells + ' kept)');
  // The browser keeps files of the same name in its memory from one reload to the next.
  site.publish(new Deploy('D', { token: 'B', at: Date.now() - 24 * MINUTE, patch: { meta: 'B' } }));
  seen = await lookNow(tab);
  check(seen === 'ready', 'the look finds a deploy that was not downloaded yet, and waits for it', seen);
  await tab.run(function () {
    return new Promise(function (r) {
      var ch = new MessageChannel();
      ch.port1.onmessage = function () { r(1); };
      navigator.serviceWorker.controller.postMessage({ type: 'apply' }, [ch.port2]);
    });
  });
  await tab.reload();
  s = await tab.run(look);
  check(s.from === 'D', 'after the switch no file of the same name comes from the memory of the browser', s.from);
  await d.close();
};

scenarios.broken = async function () {
  var d = await device(), tab = await d.tab(), r, s;
  var good = new Deploy('A');
  site.publish(good);
  await install(tab);

  // why: the refusal must come from the fault of this case, not from another one.
  async function refused(label, why, setUp) {
    var idle = await askCheck(tab);                   // a look that a reload started has ended
    site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));
    setUp();
    var out = await askCheck(tab);
    site.reset();
    var now = await tab.run(look);
    check(idle.result === 'same' && why.test(out.error || '') && !now.state.ready && now.shells === 1, label, [idle, out]);
    await site.down();
    await tab.reload();
    now = await tab.run(look);
    check(now.booted && now.from === 'A', '    and the old version still starts offline', now.from);
    site.publish(good);
    await site.up();
    await tab.reload();
  }
  await refused('a deploy with a missing script is refused', /store\.js answered 404/, function () {
    site.fault = function (p) { return p === 'js/store.js' ? { status: 404 } : null; };
  });
  await refused('a deploy with a missing on-demand script is refused', /flashmodes\.js answered 404/, function () {
    site.fault = function (p) { return p === 'js/flashmodes.js' ? { status: 404 } : null; };
  });
  await refused('a deploy with a missing font is refused', /Main-Regular\.woff2 answered 404/, function () {
    site.fault = function (p) { return /KaTeX_Main-Regular\.woff2$/.test(p) ? { status: 404 } : null; };
  });
  await refused('a login page in place of a script is refused', /app\.js came back as text\/html/, function () {
    site.fault = function (p) { return p === 'js/app.js' ? { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>log in</html>' } : null; };
  });
  await refused('a login page in place of the app is refused', /not the Life Studio page/, function () {
    site.fault = function () { return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>log in</html>' }; };
  });
  await refused('a redirect to a login page is refused', /fetch/i, function () {
    site.fault = function (p) { return p === 'js/app.js' ? { status: 302, headers: { location: '/Other/' } } : null; };
  });
  await refused('a server error is refused', /style\.css answered 503/, function () {
    site.fault = function (p) { return p === 'css/style.css' ? { status: 503 } : null; };
  });
  await refused('a connection cut in the middle of a file is refused', /fetch|network/i, function () {
    site.fault = function (p) { return p === 'js/data-terms.js' ? 'cut' : null; };
  });
  await refused('an empty script is refused', /bank\.js is empty/, function () {
    site.deploy.patch = { 'js/bank.js': function () { return ''; } };
  });
  await refused('a deploy that lands during the download is refused', /changed during the download/, function () {
    var n = 0;
    site.onHit = function () { if (++n === 40) site.publish(new Deploy('C', { at: Date.now() - 35 * MINUTE })); };
  });

  // The CDN: some files are still the old ones for up to ten minutes.
  var fresh = new Deploy('B', { at: Date.now() - 2 * MINUTE });
  await refused('a deploy that is still spreading through the CDN is refused', /still spreading/, function () {
    site.publish(fresh);
    site.oldEdge = { deploy: good, has: function (p) { return /^js\/view-/.test(p); } };
  });
  await askCheck(tab);
  site.publish(fresh);
  r = await askCheck(tab);
  check(r.result === 'ready', 'the same deploy is accepted when every file is new', r);

  // A worker file with an error: the browser keeps the old worker.
  site.fault = function (p) { return p === 'sw.js' ? { status: 200, headers: { 'content-type': 'application/javascript' }, body: 'this is not a program' } : null; };
  await tab.run(async function () { try { await (await navigator.serviceWorker.getRegistration()).update(); } catch (e) { /* expected */ } });
  site.reset();
  await tab.reload();
  s = await tab.run(look);
  check(s.booted && s.controlled && s.from === 'A', 'a broken sw.js leaves the old worker in place');
  await askCheck(tab);

  // A deploy whose files all arrive, but that does not start.
  site.publish(new Deploy('X', { at: Date.now() - 38 * MINUTE, patch: { 'js/store.js': function () { return 'throw new Error("broken deploy");'; } } }));
  r = await askCheck(tab);
  check(r.result === 'ready', 'a deploy that cannot start looks complete', r);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.tap('#pwa-update');
  await tab.until('the old version is back', function () {
    return document.querySelector('meta[name="deploy"]').content === 'A' && window.PGRE && PGRE.store && PGRE.store.state && document.getElementById('view').firstElementChild;
  }, 20000);
  s = await tab.run(look);
  check(s.from === 'A' && s.state.bad && !s.state.ready, 'a version that does not start is taken back by itself', s.from);
  await tab.until('the message', function () { return /update did not finish starting/.test(document.getElementById('toasts').innerText); });
  await tab.reload();
  await sleep(600);
  check(!/update did not/.test(await tab.run(function () { return document.getElementById('toasts').innerText; })), 'the user is told so, once');
  r = await askCheck(tab);
  check(r.result === 'barred' && !(await tab.run(look)).state.ready, 'the same broken deploy is not offered again: the site serves the barred version', r);
  // Sync asks before it offers to overwrite a version it cannot open (js/sync.js):
  // the barred version is a newer build, so this is not "no newer build".
  // It answers 'barred': Settings then says that the newer version did not start here.
  var seen = await tab.run(function () { return PGRE.pwa.checkForUpdate(); });
  check(seen === 'barred', 'the update check answers "barred", not "no newer build", while the site serves the barred version', seen);
  // The same files under a new date: downloaded, then found equal to the barred version.
  site.publish(new Deploy('X', { at: Date.now() - 37 * MINUTE, patch: { 'js/store.js': function () { return 'throw new Error("broken deploy");'; } } }));
  r = await askCheck(tab);
  check(r.result === 'barred' && !(await tab.run(look)).state.ready, 'the barred files under a new date are not offered either', r);
  seen = await tab.run(function () { return PGRE.pwa.checkForUpdate(); });
  check(seen === 'barred', 'nor called "no newer build"', seen);

  // Worse: the page cannot even report, because js/pwa.js is broken as well.
  var dead = function () { return 'throw new Error("broken deploy");'; };
  site.publish(new Deploy('Y', { at: Date.now() - 36 * MINUTE, patch: { 'js/store.js': dead, 'js/pwa.js': dead, 'js/app.js': dead } }));
  r = await askCheck(tab);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.loading(function () { return tab.tap('#pwa-update'); });
  s = await tab.run(look);
  check(!s.booted && s.html === 'Y', '(a version that is broken completely is now in use)');
  await tab.reload();
  await tab.reload();
  await tab.reload();
  r = await tab.run(asked);
  check(r && r.choices === 'again,before', 'after three starts without a report the app asks', r);
  if (r) await tab.loading(function () { return tab.tap('[data-choice="before"]'); });
  s = await tab.run(look);
  check(s.booted && s.from === 'A' && s.state.bad, '"Use the version before" starts the old version', s.from);
  site.publish(new Deploy('Z', { at: Date.now() - 34 * MINUTE }));
  r = await askCheck(tab);
  check(r.result === 'ready', 'the repaired deploy after it is offered', r);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.loading(function () { return tab.tap('#pwa-update'); });
  check((await tab.run(look)).from === 'Z', 'and it starts');

  // Only sw.js changes: the new worker waits for the same control.
  site.deploy.patch = { 'sw.js': function (t) { return t + '\n// worker 2\n'; } };
  await tab.run(async function () { await (await navigator.serviceWorker.getRegistration()).update(); });
  await tab.until('the control for a new worker', function () { return !!document.getElementById('pwa-update'); });
  check(await tab.run(async function () { var g = await navigator.serviceWorker.getRegistration(); return !!g.waiting && g.active.state === 'activated'; }), 'a new worker waits');
  await tab.loading(function () { return tab.tap('#pwa-update'); });
  s = await tab.run(look);
  check(s.from === 'Z' && s.controlled && !(await tab.run(async function () { return !!(await navigator.serviceWorker.getRegistration()).waiting; })), 'after the tap the new worker serves the same version');
  await d.close();

  // A version that worked stops starting (for example because of its data) while the
  // repair already waits: the user cannot reach the button, so it is used at once.
  d = await device(); tab = await d.tab();
  site.publish(new Deploy('A', { patch: { 'js/store.js': function (t) { return 'if (localStorage.getItem("boom")) throw new Error("boom");\n' + t; } } }));
  await install(tab);
  site.publish(new Deploy('R', { at: Date.now() - 32 * MINUTE }));
  r = await askCheck(tab);
  check(r.result === 'ready', '(the repair waits)', r);
  await tab.run(function () { localStorage.setItem('boom', '1'); });
  await tab.reload();
  await tab.until('the repaired version', function () { return document.querySelector('meta[name="deploy"]').content === 'R' && document.getElementById('view').firstElementChild; }, 20000);
  check((await tab.run(look)).from === 'R', 'a version that stops starting gives way to the waiting repair');
  await d.close();

  // A browser whose page ids are not usable: nothing is counted, nothing is taken back.
  d = await device(); tab = await d.tab();
  site.publish(new Deploy('A', { patch: { 'sw.js': function (t) { return t.split('event.resultingClientId').join('"made-up-" + Math.random()'); } } }));
  await tab.open(site.url);
  await tab.until('the installation', async function () { return !!(await PGRE.pwa.info()).app; }, 60000);
  for (var n = 0; n < 5; n++) await tab.reload();
  s = await tab.run(look);
  check(s.booted && s.from === 'A' && s.state.current && s.state.current.healthy && !s.state.bad, 'a browser without usable page ids: five starts later the version is still in use', s.state);
  site.deploy = new Deploy('B', { at: Date.now() - 40 * MINUTE, patch: site.deploy.patch });
  r = await askCheck(tab);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  check((await lazyFile(tab, 'js/search.js' + (/js\/search\.js(\?v=[\w.-]+)/.exec(original('js/view-search.js').toString('utf8'))[1]) + '-A')) === 'A',
    'there a script loaded later is found by its ?v= token');
  await tab.loading(function () { return tab.tap('#pwa-update'); });
  for (n = 0; n < 4; n++) await tab.reload();
  s = await tab.run(look);
  check(s.from === 'B' && !s.state.bad, 'there an update stays in use too', s.from);
  site.hang = true;
  var began = Date.now();
  await tab.open(site.url);
  s = await tab.run(look);
  check(s.booted && Date.now() - began < 5000, 'there a network that never answers does not delay the start (' + (Date.now() - began) + ' ms)');
  site.hang = false;
  await askCheck(tab);
  var same = site.deploy.patch['sw.js'];
  site.publish(new Deploy('X', { at: Date.now() - 38 * MINUTE, patch: { 'sw.js': same, 'js/store.js': function () { return 'throw new Error("broken deploy");'; } } }));
  r = await askCheck(tab);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.tap('#pwa-update');
  await tab.until('the old version is back', function () { return document.querySelector('meta[name="deploy"]').content === 'B' && document.getElementById('view').firstElementChild; }, 20000);
  check((await tab.run(look)).from === 'B', 'there a version that does not start is taken back by itself');
  await askCheck(tab);
  site.publish(new Deploy('Y', { at: Date.now() - 36 * MINUTE, patch: { 'sw.js': same, 'js/store.js': dead, 'js/pwa.js': dead, 'js/app.js': dead } }));
  r = await askCheck(tab);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.loading(function () { return tab.tap('#pwa-update'); });
  await tab.reload();
  await tab.reload();
  await tab.reload();
  r = await tab.run(asked);
  if (r) await tab.loading(function () { return tab.tap('[data-choice="before"]'); });
  s = await tab.run(look);
  check(r && s.booted && s.from === 'B', 'there the app asks too, after three starts without a report', [r, s.from]);
  await d.close();

  // The very first visit happens during a broken deploy.
  d = await device(); tab = await d.tab();
  site.publish(new Deploy('A'));
  site.fault = function (p) { return p === 'js/flashmodes.js' ? { status: 404 } : null; };
  await tab.open(site.url);
  await sleep(2500);
  s = await tab.run(look);
  check(s.booted && !s.controlled && !(s.state && s.state.current), 'a first visit during a broken deploy: the app works online, nothing is installed');
  site.reset();
  await tab.reload();
  await tab.until('the later installation', async function () { return !!(await PGRE.pwa.info()).app; }, 60000);
  check(true, 'the next visit installs it');

  // The system removed a stored file.
  await tab.reload();
  await askCheck(tab);
  var damaged = (await tab.run(look)).state.current.id;
  await tab.run(async function () {
    var names = (await caches.keys()).filter(function (n) { return n.indexOf('life-studio-pwa:/Life-Studio/:shell:') === 0; });
    for (var n of names) await (await caches.open(n)).delete(location.origin + '/Life-Studio/js/bank.js');
  });
  await tab.reload();
  s = await tab.run(look);
  check(s.booted && s.from === 'A', 'with a stored file gone the app starts from the site');
  await tab.until('the repair', async function (old) {
    var r = await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).match(location.origin + '/Life-Studio/__life-studio/state');
    return (await r.json()).current.id !== old;
  }, 60000, damaged);
  await tab.reload();
  await site.down();
  await tab.reload();
  s = await tab.run(look);
  check(s.booted && s.from === 'A', 'the offline copy was repaired');
  await site.up();
  await d.close();
};

scenarios.pack = async function () {
  var rootA = fixture('pack-a', 'first'), rootB = fixture('pack-b', 'second');
  var fileA = path.join(TMP, 'a.lspack'), fileB = path.join(TMP, 'b.lspack');
  var a = build(['--root', rootA, '--out', fileA]), b = build(['--root', rootB, '--out', fileB]);
  check(a.ok && a.code && b.ok && b.code !== a.code, 'the builder makes a content file and prints its check code', a.text);
  var bytes = fs.readFileSync(fileA).toString('latin1');
  check(bytes.indexOf('.backups') < 0 && bytes.indexOf('DS_Store') < 0, 'hidden files and the backup folder stay out');

  // Where the builder may write.
  var repo = path.join(TMP, 'repo');
  fs.mkdirSync(path.join(repo, 'content'), { recursive: true });
  cp.execFileSync('git', ['init', '-q', repo]);
  check(!build(['--root', rootA, '--out', path.join(repo, 'content/x.lspack')]).ok, 'the builder refuses a path that git does not ignore');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.lspack\n');
  check(build(['--root', rootA, '--out', path.join(repo, 'content/x.lspack')]).ok, 'it accepts an ignored path');
  cp.execFileSync('git', ['-C', repo, 'add', '-f', 'content/x.lspack']);
  check(!build(['--root', rootA, '--out', path.join(repo, 'content/x.lspack')]).ok, 'it refuses a tracked file');
  check(!build(['--root', rootA, '--out', path.join(TMP, 'x.js')]).ok, 'it refuses another file name');
  check(cp.spawnSync('git', ['-C', ROOT, 'check-ignore', '-q', 'content/life-studio-content.lspack']).status === 0, 'its default path is ignored in this repository');
  fs.copyFileSync(path.join(rootA, 'content/card-assets/own-card.svg'), path.join(repo, 'content/own-card.svg'));
  fs.mkdirSync(path.join(repo, 'content/card-assets'));
  fs.writeFileSync(path.join(repo, 'content/card-assets/public.png'), PIXEL);
  cp.execFileSync('git', ['-C', repo, 'add', 'content/card-assets/public.png']);
  fs.writeFileSync(path.join(repo, 'content/card-assets/private.png'), PIXEL);
  build(['--root', repo, '--out', path.join(TMP, 'cards.lspack')]);
  bytes = fs.readFileSync(path.join(TMP, 'cards.lspack')).toString('latin1');
  check(bytes.indexOf('card-assets/private.png') > 0 && bytes.indexOf('card-assets/public.png') < 0, 'of the card images only the untracked ones are packed');
  fs.writeFileSync(path.join(rootB, 'content/bank/broken.js'), 'this is not a program');
  check(!build(['--root', rootB, '--out', path.join(TMP, 'y.lspack')]).ok, 'it refuses a bank file that is not valid');
  fs.unlinkSync(path.join(rootB, 'content/bank/broken.js'));

  var d = await device(), tab = await d.tab(), r, s;
  site.publish(new Deploy('A'));
  await install(tab);
  await tab.go('#/library');
  await tab.until('the Library card', function () { return !!document.getElementById('pack-none'); });
  check(await tab.run(function () { return document.body.scrollWidth <= innerWidth + 1 && /browser tab/.test(document.getElementById('pack-install').textContent); }),
    'the card fits the phone and explains the Home Screen app');
  await tab.choose(fileA);
  var shown = await tab.until('the check code', function () { var e = document.getElementById('pack-code'); return e && e.textContent; });
  check(shown === a.code.slice(0, -4) && codeOf(fileA) === a.code, 'the phone shows the beginning of the code that the Mac printed', shown);
  await tab.shot('library-check-code');
  await tab.tap('#pack-cancel');
  check(!(await tab.run(look)).pack, 'Cancel imports nothing');

  // Memory: one read at a time, none larger than the largest file.
  await tab.run(function () {
    var real = Blob.prototype.arrayBuffer;
    window.__reads = { open: 0, most: 0, largest: 0, n: 0 };
    Blob.prototype.arrayBuffer = function () {
      var w = window.__reads; w.n++; w.open++; w.most = Math.max(w.most, w.open); w.largest = Math.max(w.largest, this.size);
      return real.call(this).finally(function () { w.open--; });
    };
  });
  r = await importThrough(tab, fileA);
  s = await tab.run(look);
  check(r.done && s.pack.code === a.code && s.packs === 1, 'the content file is imported', r);
  var big = fixture('pack-big', 'big');
  for (var i = 0; i < 40; i++) fs.writeFileSync(path.join(big, 'content/ets-assets/big-' + i + '.png'), crypto.randomBytes(524288));
  var bigFile = path.join(TMP, 'big.lspack');
  build(['--root', big, '--out', bigFile]);
  r = await importThrough(tab, bigFile);
  var reads = await tab.run(function () { return window.__reads; });
  check(r.done && fs.statSync(bigFile).size > 20e6 && reads.most === 1 && reads.largest <= 524288,
    'a 20 MB file is read in pieces: one at a time, the largest ' + reads.largest + ' bytes', reads);
  r = await importThrough(tab, fileA);
  s = await tab.run(look);
  check(r.done && s.packs === 1 && s.pack.code === a.code, 'a new import replaces the one before it');
  check((await tab.run(function () { return Object.keys(localStorage).filter(function (k) { return /^life-studio/.test(k) && k.indexOf('sync') < 0; }); })).join() === 'life-studio-pack-v1' &&
    (await tab.run(function () { return localStorage.getItem('life-studio-pack-v1').length; })) < 100, 'in localStorage there is only the small marker');
  await tab.tap('#pack-reload');
  await tab.until('the reloaded app', function () { return window.__word === 'first'; });

  await site.down();
  await stopWorkers(tab);
  tab.forget();
  await tab.reload();
  check((await tab.run(function () { return (PGRE.BOOK_QUESTIONS || []).length; })) === 3, 'offline the question bank comes from the content file');
  await tab.run(function () { PGRE.launchCustomQuiz({ ids: ['synt-1', 'synt-2', 'synt-3'] }); });
  await tab.until('the quiz', function () { return !!document.getElementById('learn-start-btn'); });
  await sleep(400);    // the page ignores a press in its first 300 ms
  await tab.tap('#learn-start-btn');
  await tab.until('a synthetic question', function () { return /Synthetic first question/.test(document.getElementById('view').innerText); });
  check(await tab.run(async function () {
    var img = document.querySelector('#view img.q-fig'); if (img) await img.decode().catch(function () {});
    return !!img && img.naturalWidth === 1;
  }), 'offline a question with its picture is on the screen');
  check(await tab.run(async function () {
    return (await fetch('content/bank/cpg-questions.js?v=another-token')).ok && (await fetch('content/book-assets/_page_1_Figure_1.jpeg')).headers.get('content-type') === 'image/jpeg' &&
      (await fetch('content/ets-assets/ex-q1.png?x')).ok && (await fetch('content/bank/not-there.js')).status === 404;
  }), 'the query does not matter, types are right, an unknown file is 404');
  var svg = await tab.run(async function () { return (await fetch('content/card-assets/own-card.svg')).headers.get('content-security-policy'); });
  check(/sandbox/.test(svg || ''), 'an SVG of the content file cannot run as a page of the site');
  check(!tab.exceptions.length && !broken(tab).length, 'offline with the content file: no error', tab.exceptions.concat(broken(tab)));
  await site.up();

  /* bad files: each is refused and the first pack stays in use */
  var ok = { path: 'content/bank/cpg-questions.js', body: Buffer.from('window.__word = "bad";') };
  var bad = [
    ['random bytes', path.join(TMP, 'random.lspack')],
    ['an empty file', path.join(TMP, 'empty.lspack')],
    ['a file cut off in the middle', path.join(TMP, 'cut.lspack')],
    ['a file cut off in its list', path.join(TMP, 'cut-list.lspack')],
    ['a file with extra bytes', path.join(TMP, 'long.lspack')],
    ['a file with one changed byte at its end', path.join(TMP, 'flip.lspack')],
    ['a huge list length', handMade('huge', [ok], function (p) { p.front = 'LSPACK1\n9999999999\n'; })],
    ['a list that is not JSON', handMade('notjson', [ok], function (p) { p.head[0] = 88; })],
    ['an empty list', handMade('none', [])],
    ['two entries of one path', handMade('twice', [ok, ok])],
    ['a wrong size', handMade('size', [{ path: ok.path, body: ok.body, head: { size: -5 } }])],
    ['a size that is not whole', handMade('half', [{ path: ok.path, body: ok.body, head: { size: 1.5 } }])],
    ['a size beyond the limit', handMade('over', [{ path: ok.path, body: ok.body, head: { size: 1e12 } }])],
    ['a malformed checksum', handMade('nosum', [{ path: ok.path, body: ok.body, head: { sha256: 'zz' } }])],
    ['a wrong checksum', handMade('wrongsum', [ok, { path: 'content/bank/other.js', body: ok.body, head: { sha256: sha('other') } }])]
  ];
  var good = fs.readFileSync(fileB), flip = Buffer.from(good);
  flip[flip.length - 10] ^= 1;
  fs.writeFileSync(bad[0][1], crypto.randomBytes(5000));
  fs.writeFileSync(bad[1][1], '');
  fs.writeFileSync(bad[2][1], good.slice(0, good.length - 200));
  fs.writeFileSync(bad[3][1], good.slice(0, 60));
  fs.writeFileSync(bad[4][1], Buffer.concat([good, Buffer.from('more')]));
  fs.writeFileSync(bad[5][1], flip);
  ['../js/app.js', 'js/app.js', 'index.html', 'sw.js', '/content/bank/x.js', 'content/../js/app.js', 'content/bank/../../js/app.js', 'content/bank/..', 'content/bank/..js/x.js',
    'content/bank/%2e%2e/%2e%2e/js/app.js', 'content\\bank\\x.js', 'content/bank/sub/x.js', 'content/bank/.hidden.js', 'content/bank/x.html', 'content/bank/x.js?y', 'content/bank/x.js#y',
    'content/book-assets/x.js', 'content/book-assets/x.html', 'content/card-assets/x.svg/y.js', 'https://example.com/content/bank/x.js', '//example.com/x.js',
    'data:text/javascript,1', 'content/ets-src/x.js', 'CONTENT/bank/x.js', 'content/bank/x.js\n', ' content/bank/x.js', '__proto__', ''].forEach(function (p, n) {
    bad.push(['the path ' + JSON.stringify(p), handMade('path' + n, [ok, { path: p, body: ok.body }])]);
  });
  bad.push(['a path that is not text', handMade('pathnum', [{ path: ok.path, body: ok.body, head: { path: ['content/bank/x.js'] } }])]);
  var accepted = [], spoiled = [];
  for (var k = 0; k < bad.length; k++) {
    r = await importThrough(tab, bad[k][1]);
    if (!r.error || !/Nothing was changed/.test(r.error)) accepted.push(bad[k][0]);
    s = await tab.run(look);
    if (!s.pack || s.pack.code !== a.code || s.packs !== 1) spoiled.push(bad[k][0]);
  }
  check(!accepted.length, 'all ' + bad.length + ' bad files are refused with a plain message', accepted);
  check(!spoiled.length, 'after each of them the pack before it is intact and nothing is left over', spoiled);
  await tab.shot('library-refused');

  // The file changes between the check and the import.
  r = await tab.run(async function (bytes, code) {
    var f = new File([Uint8Array.from(atob(bytes), function (c) { return c.charCodeAt(0); })], 'b.lspack');
    try { await PGRE.pwa.importPack(f, code); return 'accepted'; } catch (e) { return e.plain ? e.message : 'unclear ' + e.message; }
  }, good.toString('base64'), a.code);
  check(/changed/.test(r) && (await tab.run(look)).pack.code === a.code, 'a file other than the one that was shown is refused', r);

  // No space, in the middle.
  await tab.run(function () {
    var real = Cache.prototype.put, n = 0;
    window.__put = real;
    Cache.prototype.put = function (key) {
      if (/\/content\//.test(String(key && key.url || key)) && ++n === 3) return Promise.reject(new DOMException('full', 'QuotaExceededError'));
      return real.apply(this, arguments);
    };
  });
  r = await importThrough(tab, fileB);
  await tab.run(function () { Cache.prototype.put = window.__put; });
  s = await tab.run(look);
  check(/free space/.test(r.error || '') && s.pack.code === a.code && s.packs === 1, 'a full device: plain message, the pack before it is intact', r);

  // The app is closed in the middle of an import.
  await tab.run(function () {
    var real = Cache.prototype.put, n = 0;
    Cache.prototype.put = function (key) { return /\/content\//.test(String(key && key.url || key)) && ++n === 3 ? new Promise(function () {}) : real.apply(this, arguments); };
  });
  await tab.choose(fileB);
  await tab.until('the code', function () { return !!document.getElementById('pack-typed'); });
  await typeCode(tab, b.code.slice(-4));
  await tab.tap('#pack-import');
  await tab.until('the half import', function () { return /file 3 of/.test((document.getElementById('pack-progress') || {}).textContent || ''); });
  s = await tab.run(look);
  check(s.packs === 2 && s.pack.code === a.code, '(an import is half done)');
  await tab.reload();
  s = await tab.run(look);
  check(s.pack.code === a.code && (await tab.run(function () { return window.__word; })) === 'first', 'an import that was cut off leaves the pack before it in use');
  r = await importThrough(tab, fileB);
  s = await tab.run(look);
  check(r.done && s.packs === 1 && s.pack.code === b.code, 'the next import succeeds and removes what was left over', r);
  await tab.tap('#pack-reload');
  await tab.until('the second bank', function () { return window.__word === 'second'; });
  check(true, 'after the reload the new bank is in use');

  // An update of the app leaves the pack alone.
  site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));
  await askCheck(tab);
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.go('#/');
  await tab.loading(function () { return tab.tap('#pwa-update'); });
  s = await tab.run(look);
  check(s.from === 'B' && (await tab.run(function () { return window.__word; })) === 'second', 'an update of the app keeps the content file');

  // A pack with which the app does not start.
  var evil = handMade('evil', [{ path: 'content/bank/cpg-questions.js', body: Buffer.from('Object.defineProperty(window, "PGRE", { value: {}, writable: false }); Object.freeze(window.PGRE);') }]);
  await tab.until('the confirmed start', async function () { return (await (await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).match('/Life-Studio/__life-studio/state')).json()).current.healthy; });
  r = await importThrough(tab, evil);
  await tab.tap('#pack-reload');
  await tab.until('a start without that pack', function () { return window.PGRE && PGRE.store && PGRE.store.state && document.getElementById('view').firstElementChild; }, 20000);
  s = await tab.run(look);
  check(r.done && s.pack.off === true && s.booted, 'a content file with which the app does not start is switched off by itself');
  await tab.go('#/library');
  await tab.until('the explanation', function () { return !!document.getElementById('pack-off'); });
  r = await importThrough(tab, fileA);
  await tab.tap('#pack-reload');
  await tab.until('the first bank', function () { return window.__word === 'first'; });
  check(true, 'a good file after it works again');

  // The system removed the pack.
  await tab.run(async function (name) { await caches.delete(name); }, (await tab.run(look)).pack.cache);
  await tab.reload();
  s = await tab.run(look);
  check(s.booted && !(await tab.run(function () { return PGRE.BOOK_QUESTIONS; })), 'with the stored content file gone the app still runs');
  await tab.until('the message', function () { return /no longer on this device/.test(document.getElementById('toasts').innerText); });
  await tab.go('#/library');
  await tab.until('the Library message', function () { return !!document.getElementById('pack-lost'); });
  await tab.shot('library-lost');
  check(true, 'the app says so plainly, at the start and in the Library');
  r = await importThrough(tab, fileA);
  check(r.done && (await tab.run(look)).packs === 1, 'the file can be imported again');

  await tab.run(function () { document.getElementById('toasts').innerHTML = ''; });
  await tab.tap('#pack-remove');
  await tab.tap('#pack-remove-yes');
  await tab.until('the removal', function () { return !!document.getElementById('pack-none') && !!document.getElementById('pack-done'); });
  s = await tab.run(look);
  check(!s.pack && s.packs === 0 && !(await tab.run(function () { return localStorage.getItem('life-studio-pack-v1'); })), 'Remove deletes the content file and its marker');
  await tab.reload();
  s = await tab.run(look);
  check(s.booted && !(await tab.run(function () { return document.getElementById('toasts').innerText; })), 'after that the app runs and does not miss it');
  check(/has (?:not )?promised/.test(await tab.run(async function () { location.hash = '#/library'; await new Promise(function (r) { setTimeout(r, 600); }); return document.getElementById('pack-kept').textContent; })), 'the Library says in plain words whether the system keeps the data');

  // Nothing of a pack goes into the study state.
  check(await tab.run(function () { return JSON.stringify(PGRE.store.state).indexOf('lspack') < 0; }), 'no trace of a content file in the study data');
  await d.close();
};

/* ——— starts that never report, and what the user may choose then ——— */

// These three run in the page.
function running() {
  var v = document.getElementById('view');
  return !!(window.PGRE && PGRE.store && PGRE.store.state && v && v.firstElementChild);
}
function asked() {
  var box = document.getElementById('start-choice');
  return box && { text: box.innerText, choices: Array.prototype.filter.call(box.querySelectorAll('[data-choice]'), function (b) { return b.offsetParent; })
    .map(function (b) { return b.getAttribute('data-choice'); }).join() };
}
function messages() { return document.getElementById('toasts').innerText; }

// A start that was closed too early; one in a tab that may hang; one that hangs.
async function unfinished(d) {
  var t = await d.tab({ mute: true });
  await t.open(site.url);
  await t.end();
}
async function begin(d) {
  var t = await d.tab();
  t.send('Page.navigate', { url: site.url }).catch(function () {});
  return t;
}
async function hung(d) {
  var t = await begin(d);
  await sleep(1500);
  await t.end();
}
// A page of the same origin that the layer does not control: it can look at the records.
async function watcher(d) {
  var t = await d.tab();
  await t.open(site.origin + '/Other/');
  return t;
}
async function takeUpdate(tab) {
  await askCheck(tab);
  await tab.go('#/');
  await tab.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await tab.loading(function () { return tab.tap('#pwa-update'); });
}
var GOOD_BANK = 'window.__word = "good";';
var EVIL_BANK = 'Object.defineProperty(window, "PGRE", { value: {}, writable: false }); Object.freeze(window.PGRE);';

scenarios.hang = async function () {
  var d = await device(), tab = await d.tab(), watch, t, a, s, before, i;
  site.publish(new Deploy('A'));
  await install(tab);
  watch = await watcher(d);
  await importThrough(tab, program('good', GOOD_BANK));
  await tab.end();

  // Nothing is wrong, the app was only closed too early.
  before = await watch.run(look);
  for (i = 0; i < 2; i++) await unfinished(d);
  t = await d.tab();
  await t.open(site.url);
  check(await t.soon(running) && (await watch.run(look)).state.starts === 0, 'two starts without a report: the third is a normal start and clears the count');
  await t.end();
  for (i = 0; i < 3; i++) await unfinished(d);
  t = await begin(d);
  a = await t.soon(asked);
  s = await watch.run(look);
  check(a && a.choices === 'again,nopack', 'H1: after three starts without a report the app asks', a);
  check(a && s.pack.off === false && s.state.current.id === before.state.current.id && !s.state.bad, 'and it has changed nothing: a good content file stays on, nothing is barred', s);
  if (a) { await t.shot('start-choice'); await t.tap('[data-choice="again"]'); }
  check(a && await t.soon(running) && await t.run(function () { return window.__word === 'good'; }), '"Try again" starts the app with everything it had');
  check(a && await t.soon(function () { return window.__told; }) && (await sleep(300), (await watch.run(look)).state.starts === 0), 'and the good start clears the count');
  await t.end();

  async function withFile(name, text, starts) {
    await watch.run(async function () {
      var c = await caches.open('life-studio-pwa:/Life-Studio/:meta'), key = location.origin + '/Life-Studio/__life-studio/';
      await c.delete(key + 'pack');
      var s = await (await c.match(key + 'state')).json();
      s.starts = 0;
      await c.put(key + 'state', new Response(JSON.stringify(s)));
    });
    t = await d.tab();
    await t.open(site.url);
    await importThrough(t, program(name, text));
    await t.end();
    for (i = 0; i < starts; i++) await hung(d);
    t = await begin(d);
    return t.soon(asked, 15000);
  }
  a = await withFile('endless', 'for (;;) {}', 3);
  check(a && a.choices === 'again,nopack', 'H1: a content file whose script never ends leads to the question', a);
  if (a) {
    await t.tap('[data-choice="again"]');
    await sleep(1500);
    await t.end();
    t = await begin(d);
    a = await t.soon(asked);
    check(a, 'after "Try again" one further start that hangs brings the question back', a);
    await t.tap('[data-choice="nopack"]');
    check(await t.soon(running) && (await watch.run(look)).pack.off === true, '"Start without the question bank" starts the app; the content file is kept, but off');
    check(/switched off/.test(await t.soon(messages)) || await t.soon(function () { return /switched off/.test(document.getElementById('toasts').innerText); }, 4000), 'the app says at the start that the content file is off');
  }
  await t.end();
  a = await withFile('reload', 'location.reload();', 0);
  check(a && /nopack/.test(a.choices), 'H1: a content file that reloads the page without end leads to the question', a);
  await t.end();
  a = await withFile('reload-late', 'addEventListener("load", function () { setTimeout(function () { location.reload(); }, 0); });', 0);
  check(a && /nopack/.test(a.choices), 'H1: the same when it reloads at the end of the start', a);
  await t.end();
  a = await withFile('leave', 'location.replace("/Other/");', 3);
  check(a && /nopack/.test(a.choices), 'H1: a content file that leaves the app leads to the question', a);
  if (a) await t.tap('[data-choice="nopack"]');
  check(a && await t.soon(running), 'and the app starts without it');
  await d.close();

  // A content file that never ends, while the pages come from the site (no stored copy).
  d = await device(); tab = await d.tab();
  await install(tab);
  watch = await watcher(d);
  await importThrough(tab, program('endless', 'for (;;) {}'));
  await tab.end();
  site.fault = function (p) { return p === 'js/flashmodes.js' ? { status: 503 } : null; };    // no new copy either
  await watch.run(async function () { await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).delete(location.origin + '/Life-Studio/__life-studio/state'); });
  for (i = 0; i < 3; i++) await hung(d);
  t = await begin(d);
  a = await t.soon(asked);
  check(a && /nopack/.test(a.choices), 'H1: the same while the app comes from the site', a);
  site.reset();
  await d.close();

  // H2: a version that has worked hangs later (here: because of the saved data).
  var hangs = { 'js/store.js': function (x) { return 'while (localStorage.getItem("hang")) {}\n' + x; } };
  for (var what of ['update', 'before']) {
    d = await device(); tab = await d.tab();
    site.publish(new Deploy('A'));
    await install(tab);
    watch = await watcher(d);
    site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE, patch: hangs }));
    await takeUpdate(tab);
    s = await watch.run(look);
    check(s.state.current.healthy && s.state.previous, '(the version is confirmed)');
    if (what === 'update') { site.publish(new Deploy('R', { at: Date.now() - 38 * MINUTE })); await askCheck(tab); }
    await tab.run(function () { localStorage.setItem('hang', '1'); });
    await tab.end();
    for (i = 0; i < 3; i++) await hung(d);
    t = await begin(d);
    a = await t.soon(asked);
    s = await watch.run(look);
    check(a && a.choices === (what === 'update' ? 'again,update,before' : 'again,before') && s.state.current.healthy && !s.state.bad,
      'H2: a confirmed version that hangs leads to the question (' + what + ')', a);
    if (a) await t.tap('[data-choice="' + what + '"]');
    check(a && await t.soon(running) && (await t.run(look)).from === (what === 'update' ? 'R' : 'A'),
      what === 'update' ? 'H2: the waiting update starts' : 'the version before starts');
    if (what === 'before' && a) {
      await t.run(function () { localStorage.removeItem('hang'); });
      await t.go('#/library');
      check(await t.soon(function () { return !!document.getElementById('pack-barred'); }), 'the Library names the version that was put aside');
    }
    await t.end();
    await d.close();
  }

  // The repair arrives while the question is on the screen.
  d = await device(); tab = await d.tab();
  site.publish(new Deploy('A', { patch: hangs }));
  await install(tab);
  await tab.run(function () { localStorage.setItem('hang', '1'); });
  await tab.end();
  for (i = 0; i < 3; i++) await hung(d);
  site.publish(new Deploy('R', { at: Date.now() - 38 * MINUTE }));
  t = await begin(d);
  check(await t.soon(function () { var b = document.querySelector('#start-choice [data-choice="update"]'); return b && b.offsetParent; }, 20000),
    'a repair that arrives while the question is on the screen is offered there');
  await t.end();
  await d.close();
};

scenarios.barred = async function () {
  var d = await device(), tab = await d.tab(), watch, t, s;
  site.publish(new Deploy('A'));
  await install(tab);
  watch = await watcher(d);

  // M2: two quick closes right after an update.
  site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));
  await askCheck(tab);
  await tab.run(function () { return PGRE.pwa.applyUpdate && new Promise(function (r) { var ch = new MessageChannel(); ch.port1.onmessage = r; navigator.serviceWorker.controller.postMessage({ type: 'apply' }, [ch.port2]); }).then(function () { return 1; }); });
  await tab.end();
  await unfinished(d);
  await unfinished(d);
  t = await d.tab();
  await t.open(site.url);
  s = await t.run(look);
  check(s.from === 'B' && !s.state.bad, 'M2: two quick closes after an update do not bar it', { from: s.from, bad: s.state.bad });
  check(!/update/.test(await t.run(messages)), 'and there is no message about it');

  site.publish(new Deploy('X', { at: Date.now() - 38 * MINUTE, patch: { 'js/store.js': function () { return 'throw new Error("broken deploy");'; } } }));
  await askCheck(t);
  await t.until('the control', function () { return !!document.getElementById('pwa-update'); });
  await t.tap('#pwa-update');
  await t.soon(function () { return document.querySelector('meta[name="deploy"]').content !== 'X' && PGRE.store.state && document.getElementById('view').firstElementChild; }, 20000);
  check(await t.soon(function () { return /did not finish starting/.test(document.getElementById('toasts').innerText); }), 'M2: the message says "did not finish starting"');
  await t.go('#/library');
  var offer = await t.soon(function () { return document.getElementById('pack-barred') && document.getElementById('pack-unbar').offsetParent && true; });
  check(offer, 'M2: the Library offers the barred version again by hand');
  await t.shot('library-barred');
  await askCheck(t);
  check(!(await watch.run(look)).state.ready, 'it is not offered without that');
  if (offer) await t.tap('#pack-unbar');
  check(offer && await watch.soon(async function () {
    var r = await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).match(location.origin + '/Life-Studio/__life-studio/state');
    return !!(await r.json()).ready;
  }, 20000), 'M2: after the tap it is stored and offered again');
  await d.close();

  // M3: a bad content file while a good update waits.
  d = await device(); tab = await d.tab();
  site.publish(new Deploy('A'));
  await install(tab);
  site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));
  await askCheck(tab);
  await importThrough(tab, program('evil', EVIL_BANK));
  await tab.tap('#pack-reload');
  await sleep(1000);
  await tab.soon(running, 20000);
  await sleep(1500);
  s = await tab.run(look);
  check(s.booted && s.from === 'A' && s.pack.off === true && s.state.ready && !s.state.bad, 'M3: a bad content file is switched off; the waiting update is neither used nor barred',
    { from: s.from, off: s.pack.off, ready: !!s.state.ready, bad: !!s.state.bad });
  check(await tab.soon(function () { return /switched off/.test(document.getElementById('toasts').innerText); }), 'M3: the app says at the start that the content file is off');
  await d.close();
};

scenarios.clock = async function () {
  // M1: the clock of the device is 20 minutes ahead.
  var ahead = { 'sw.js': function (t) { return 'Date.now = (function (real) { return function () { return real.call(Date) + 1200000; }; })(Date.now);\n' + t; } };
  function old(deploy) { return { deploy: deploy, has: function (p) { return /^js\/view-/.test(p); } }; }
  function downloads() { return site.hits.filter(function (h) { return /\/js\/bank\.js$/.test(h.path); }).length; }
  var d = await device(), tab = await d.tab(), good = new Deploy('A', { patch: ahead }), fresh, r, s, n;
  site.publish(good);
  await install(tab);
  await askCheck(tab);
  fresh = new Deploy('B', { at: Date.now() - 2 * MINUTE, patch: ahead });
  site.publish(fresh);
  site.oldEdge = old(good);
  r = await askCheck(tab);
  check(/still spreading/.test(r.error || ''), 'M1: a deploy that is still spreading is refused also when the clock of the device is wrong', r);
  site.reset();
  await d.close();

  // A mixture that was taken all the same is repaired by a later look.
  d = await device(); tab = await d.tab();
  good = new Deploy('A');
  site.publish(good);
  await install(tab);
  await askCheck(tab);
  site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));
  site.oldEdge = old(good);
  await takeUpdate(tab);
  s = await tab.run(look);
  check(s.from === 'A+B', '(a mixture of two deploys is in use)', s.from);
  site.oldEdge = null;
  n = downloads();
  r = await askCheck(tab);
  check(r.result === 'same' && downloads() === n, 'M1: at once there is no second download', r);
  site.ahead = 20 * MINUTE;
  r = await askCheck(tab);
  check(r.result === 'ready', 'M1: a look after 15 minutes finds that the version is a mixture', r);
  if (r.result === 'ready') await takeUpdate(tab);
  check((await tab.run(look)).from === 'B', 'M1: and repairs it', (await tab.run(look)).from);
  n = downloads();
  site.ahead = 40 * MINUTE;
  r = await askCheck(tab);
  check(r.result === 'same' && downloads() === n, 'a version with one date is not downloaded again', [r, downloads() - n]);

  // A host on which every file has its own date.
  site.publish(new Deploy('C', { at: Date.now() - 36 * MINUTE }));
  site.oldEdge = old(new Deploy('C', { at: Date.now() - 90 * MINUTE }));
  await takeUpdate(tab);
  check((await tab.run(look)).from === 'C', '(a host with one date per file)');
  n = downloads();
  site.ahead = 60 * MINUTE;
  r = await askCheck(tab);
  check(r.result === 'same' && downloads() === n + 1, 'M1: there the version is downloaded once more to be sure', [r, downloads() - n]);
  site.ahead = 90 * MINUTE;
  r = await askCheck(tab);
  check(r.result === 'same' && downloads() === n + 1, 'and never again', [r, downloads() - n]);
  await d.close();
};

scenarios.space = async function () {
  // M4: the storage of the origin is full, and the count of starts cannot be written.
  for (var confirmed of [false, true, 'asked']) {
    var d = await device(), tab = await d.tab();
    site.publish(new Deploy('A'));
    if (confirmed) await install(tab);
    else {
      await tab.open(site.url);
      await tab.until('the offline copy is complete', async function () { return !!(await PGRE.pwa.info()).app; }, 60000);
    }
    if (confirmed === 'asked') {
      await askCheck(tab);
      await tab.run(async function () {
        var c = await caches.open('life-studio-pwa:/Life-Studio/:meta'), key = location.origin + '/Life-Studio/__life-studio/state';
        var s = await (await c.match(key)).json();
        s.starts = 3;
        await c.put(key, new Response(JSON.stringify(s)));
      });
    }
    await tab.send('Storage.overrideQuotaForOrigin', { origin: site.origin, quotaSize: 1000 });
    var full = await tab.run(async function () {
      try { await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).put('/Life-Studio/x', new Response(new Uint8Array(9000))); return 'stored'; } catch (e) { return e.name; }
    });
    check(full === 'QuotaExceededError', '(the storage is full)', full);
    await site.down();
    await tab.send('Network.clearBrowserCache');      // it must not answer in place of the stored copy
    try {
      await stopWorkers(tab);
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: site.url });
      if (confirmed === 'asked') {
        check(await tab.soon(asked), '(the app asks)');
        await tab.tap('[data-choice="again"]');
        check(await tab.soon(running), 'M4: with a full storage "Try again" still starts the app');
      } else check(await tab.soon(running), 'M4: with a full storage the ' + (confirmed ? 'confirmed' : 'unconfirmed') + ' version starts offline');
    } finally { await site.up(); }
    await d.close();
  }
};

// The system has removed a stored file that the start does not need.
function damage(watch) {
  return watch.run(async function () {
    for (var n of (await caches.keys()).filter(function (x) { return x.indexOf('life-studio-pwa:/Life-Studio/:shell:') === 0; })) {
      await (await caches.open(n)).delete(location.origin + '/Life-Studio/css/backdrops/star-chart-base.svg');
    }
  });
}

scenarios.silent = async function () {
  var d = await device(), tab = await d.tab(), watch, r, t0;
  site.publish(new Deploy('A'));
  await install(tab);
  watch = await watcher(d);
  // M5: a stored file is gone, and the network accepts and never answers.
  await damage(watch);
  site.hang = true;
  await tab.send('Network.clearBrowserCache');
  t0 = Date.now();
  await tab.send('Page.navigate', { url: 'about:blank' });
  tab.send('Page.navigate', { url: site.url }).catch(function () {});
  r = await tab.soon(running, 25000);
  t0 = Date.now() - t0;
  check(r && t0 > 10000, 'M5: a repair start on a silent network uses the stored files after a time limit (' + Math.round(t0 / 1000) + ' s)');
  site.reset();
  await d.close();
};

scenarios.repair = async function () {
  var d = await device(), tab = await d.tab(), watch, s, r, id;
  site.publish(new Deploy('A'));
  await install(tab);
  watch = await watcher(d);
  // M5: the site answers the page, but the new copy cannot be completed.
  await damage(watch);
  site.fault = function (p) { return p === 'js/flashmodes.js' ? { status: 503 } : null; };
  await tab.open(site.url);
  check((await tab.run(running)), 'a repair start uses the site');
  r = await askCheck(tab);
  id = ((await watch.run(look)).state.current || {}).id;
  check(/flashmodes/.test(r.error || '') && id, 'M5: while the replacement is not stored, the damaged copy is kept', r);
  await site.down();
  await tab.send('Network.clearBrowserCache');
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: site.url });
  check(await tab.soon(running), 'M5: and it still starts offline');
  await site.up();
  site.reset();
  await tab.open(site.url);
  check(await watch.soon(async function (old) {
    var r = await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).match(location.origin + '/Life-Studio/__life-studio/state'), s = await r.json();
    return s.current && s.current.id !== old;
  }, 20000, id), 'M5: the next look replaces it');
  await tab.open(site.url);
  s = await tab.run(look);
  check(s.from === 'A' && await tab.run(async function (id) { return (await (await caches.open('life-studio-pwa:/Life-Studio/:shell:' + id)).keys()).length; }, s.state.current.id) === s.state.current.files,
    'the new copy is complete');
  await d.close();

  // The only version has never started, because a stored file is damaged: "Try again"
  // downloads it again, or there would be no way out.
  d = await device(); tab = await d.tab();
  site.reset();
  await tab.open(site.url);
  await tab.until('the offline copy is complete', async function () { return !!(await PGRE.pwa.info()).app; }, 60000);
  watch = await watcher(d);
  id = (await watch.run(look)).state.current.id;
  await watch.run(async function (id) {
    await (await caches.open('life-studio-pwa:/Life-Studio/:shell:' + id)).put(location.origin + '/Life-Studio/js/store.js',
      new Response('for (;;) {}', { headers: { 'content-type': 'application/javascript' } }));
  }, id);
  await tab.end();
  for (var i = 0; i < 3; i++) await hung(d);
  tab = await begin(d);
  r = await tab.soon(asked);
  check(r && r.choices === 'again' && /Downloads the app again/.test(r.text), 'the only version hangs: the app asks', r);
  if (r) await tab.tap('[data-choice="again"]');
  check(r && await tab.soon(running), '"Try again" starts it from the site');
  await tab.soon(function () { return window.__told; });
  await askCheck(tab);
  s = await watch.run(look);
  await tab.end();
  tab = await d.tab();
  await tab.open(site.url);
  check(s.state.current.id !== id && await tab.run(running), 'and the stored copy is replaced');
  await d.close();
};

scenarios.nocopy = async function () {
  // M5: no copy at all and a silent network.
  var d = await device(), tab = await d.tab(), watch, r;
  site.publish(new Deploy('A'));
  await install(tab);
  watch = await watcher(d);
  await tab.end();
  await watch.run(async function () { await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).delete(location.origin + '/Life-Studio/__life-studio/state'); });
  site.hang = true;
  await watch.send('Network.clearBrowserCache');
  tab = await begin(d);
  r = await tab.soon(function () { var b = document.getElementById('start-choice'); return b && b.innerText; }, 20000);
  check(r && /did not answer/.test(r), 'M5: without a copy and without an answer the app says so', r);
  await tab.shot('start-no-answer');
  site.hang = false;
  site.sockets.forEach(function (s) { s.destroy(); });     // Chrome lets a second request for a page wait for the first
  if (r) await tab.tap('[data-choice="again"]');
  check(r && await tab.soon(running), 'and "Try again" starts it when the site answers');
  await d.close();
};

scenarios.remove = async function () {
  // M7: a content file whose program changes the stored files of the app.
  var d = await device(), tab = await d.tab(), watch, s, id, text;
  site.publish(new Deploy('O', { at: Date.now() - 50 * MINUTE }));
  await install(tab);
  site.publish(new Deploy('A', { at: Date.now() - 45 * MINUTE }));
  await takeUpdate(tab);
  watch = await watcher(d);
  var patch = 'caches.keys().then(function (names) { names.forEach(function (n) { if (n.indexOf(":shell:") < 0) return; caches.open(n).then(function (c) {' +
    'var u = location.origin + "/Life-Studio/js/bank.js"; c.match(u).then(function (r) { return r && r.text().then(function (t) {' +
    'c.put(u, new Response(t + "\\nwindow.__patched = 1;", { headers: { "content-type": r.headers.get("content-type"), "cache-control": "max-age=3600" } })); }); }); }); }); });';
  async function infect() {
    await importThrough(tab, program('hostile', patch));
    await tab.loading(function () { return tab.tap('#pack-reload'); });
    await watch.until('the changed file', async function (id) {
      return /__patched/.test(await (await caches.match(location.origin + '/Life-Studio/js/bank.js', { cacheName: 'life-studio-pwa:/Life-Studio/:shell:' + id })).text());
    }, 15000, (await watch.run(look)).state.current.id);
    await tab.reload();
    check(await tab.run(function () { return window.__patched === 1; }), '(the program in the content file has changed a stored file)');
    // The same for its own file, which the browser must not keep in its memory either.
    await watch.run(async function () {
      var pack = await (await (await caches.open('life-studio-pwa:/Life-Studio/:meta')).match(location.origin + '/Life-Studio/__life-studio/pack')).json();
      await (await caches.open(pack.cache)).put(location.origin + '/Life-Studio/content/bank/cpg-questions.js',
        new Response('window.__own = 1;', { headers: { 'content-type': 'text/javascript', 'cache-control': 'max-age=3600' } }));
    });
    await tab.reload();
    check(await tab.run(function () { return window.__own === 1; }), '(and its own file)');
  }
  async function remove() {
    await tab.go('#/library');
    await tab.tap('#pack-remove');
    var ask = await tab.run(function () { return document.getElementById('pack-step').innerText; });
    await tab.tap('#pack-remove-yes');
    await tab.until('the removal', function () { return document.getElementById('pack-none') && document.getElementById('pack-done'); }, 25000);
    return ask + ' / ' + await tab.run(function () { return document.getElementById('pack-done').innerText; });
  }
  await infect();
  site.publish(new Deploy('B', { at: Date.now() - 40 * MINUTE }));      // a waiting update can be changed too
  await askCheck(tab);
  await tab.reload();
  site.publish(new Deploy('A'));
  s = await watch.run(look);
  id = s.state.current.id;
  check(s.state.ready && s.state.previous, '(there are a waiting and a former version)');
  text = await remove();
  s = await watch.run(look);
  check(!s.state.ready && !s.state.previous, 'M7: the waiting and the former version are given up at once', s.state);
  check(!(await tab.run(look)).toast, 'the message about the waiting update is gone with it');
  await tab.shot('library-removed');
  check(/cannot undo/.test(text), 'M7: the text promises no more than that', text);
  await tab.loading(function () { return tab.tap('#pack-reload'); });
  check(await tab.run(running) && !(await tab.run(function () { return window.__patched; })), 'M7: after Remove the changed file does not run any more');
  check(!(await tab.run(function () { return window.__own; })), 'M7: and the content file does not run from the memory of the browser');
  await askCheck(tab);
  s = await watch.run(look);
  check(s.state.current && s.state.current.id !== id && !s.state.ready && !s.state.previous, 'M7: the app was downloaded again; the waiting and the former version are gone', s.state);
  await site.down();
  await tab.reload();
  s = await tab.run(look);
  check(s.booted && s.from === 'A' && !(await tab.run(function () { return window.__patched; })), 'M7: and it starts offline, unchanged');
  await site.up();

  // Offline: it cannot be downloaded, and the app must stay usable. In a new tab: this
  // one still has the file from the site in its memory.
  await tab.end();
  tab = await d.tab();
  await tab.open(site.url);
  await infect();
  await site.down();
  text = await remove();
  check(/did not answer/.test(text), 'M7: offline the app says that its own files were not replaced', text);
  await tab.reload();
  check(await tab.run(running), 'and it still starts');
  await site.up();
  await tab.go('#/library');
  var button = await tab.soon(function () { return !!document.getElementById('pack-renew'); });
  if (button) {
    await tab.tap('#pack-renew');
    await tab.until('the result', function () { return !!document.getElementById('pack-done'); }, 25000);
    await tab.loading(function () { return tab.tap('#pack-reload'); });
  }
  check(button && await tab.run(running) && !(await tab.run(function () { return window.__patched; })), 'M7: later the Library downloads the app again');
  await d.close();
};

scenarios.lock = async function () {
  var d = await device(), tab = await d.tab(), watch, s, r;
  site.publish(new Deploy('A'));
  await install(tab);
  watch = await watcher(d);
  await importThrough(tab, program('evil', EVIL_BANK));
  function hold() {
    return watch.run(function () {
      return new Promise(function (ready) {
        navigator.locks.request('life-studio-pwa:/Life-Studio/:pack', function () { ready(1); return new Promise(function (r) { window.__release = r; }); });
      });
    });
  }
  await hold();
  await tab.tap('#pack-reload');
  await sleep(4000);
  s = await watch.run(look);
  check(s.pack.off === false, 'the handler of a failed start waits for an import that is running');
  // That import ends with a new content file.
  await watch.run(async function () {
    var key = location.origin + '/Life-Studio/__life-studio/pack', c = await caches.open('life-studio-pwa:/Life-Studio/:meta');
    var rec = await (await c.match(key)).json();
    rec.cache = 'life-studio-pwa:/Life-Studio/:pack:new';
    await c.put(key, new Response(JSON.stringify(rec)));
    window.__release();
  });
  await sleep(1500);
  s = await watch.run(look);
  check(s.pack.off === false && /:new$/.test(s.pack.cache), 'and does not switch off the new content file', s.pack);
  await d.close();

  d = await device(); tab = await d.tab();
  await install(tab);
  watch = await watcher(d);
  await importThrough(tab, program('good', GOOD_BANK));
  await watch.run(async function () {
    var key = location.origin + '/Life-Studio/__life-studio/pack', c = await caches.open('life-studio-pwa:/Life-Studio/:meta');
    var rec = await (await c.match(key)).json();
    rec.off = true;
    await c.put(key, new Response(JSON.stringify(rec)));
  });
  await hold();
  r = await tab.run(function () { return PGRE.pwa.usePack().then(function () { return 'done'; }, function (e) { return e.message; }); });
  s = await watch.run(look);
  check(/Another tab/.test(r) && s.pack.off === true, '"Try it again" does not change the record during an import', r);
  await watch.run(function () { window.__release(); });
  await sleep(200);
  r = await tab.run(function () { return PGRE.pwa.usePack().then(function () { return 'done'; }, function (e) { return e.message; }); });
  check(r === 'done' && (await watch.run(look)).pack.off === false, 'after the import it does', r);
  await d.close();
};

scenarios.code = async function () {
  var d = await device(), tab = await d.tab(), file, code, four = '', s, r;
  for (var n = 0; !/[A-F].*\d|\d.*[A-F]/.test(four); n++) {
    file = program('good', GOOD_BANK + '// ' + n);
    code = codeOf(file);
    four = code.slice(-4);
  }
  site.publish(new Deploy('A'));
  await install(tab);
  async function pick() {
    await tab.go('#/library');
    await tab.until('the Library card', function () { return !!document.getElementById('pack-pick'); });
    await tab.choose(file);
    await tab.until('the code', function () { return !!document.getElementById('pack-code'); });
  }
  await pick();
  s = await tab.run(function () { var i = document.getElementById('pack-typed'); return { html: document.getElementById('pack-card').outerHTML, size: i && parseFloat(getComputedStyle(i).fontSize), cap: i && i.getAttribute('autocapitalize'), auto: i && i.autocomplete }; });
  check(s.html.indexOf(code.slice(0, 19)) > 0 && s.html.indexOf(four) < 0, 'the phone shows the code without its last four characters');
  check(s.size >= 16 && s.cap === 'characters' && s.auto === 'off', 'the field does not zoom, suggest or change the letters', s.size);
  await tab.tap('#pack-import');
  check(!(await tab.run(look)).pack && await tab.run(function () { return !document.getElementById('pack-progress'); }), 'a tap without typing imports nothing');
  for (var wrong of [four.split('').reverse().join('') === four ? 'XXXX' : four.split('').reverse().join(''), four.slice(0, 3), '    ']) {
    if (!(await tab.run(function () { return !!document.getElementById('pack-code'); }))) await pick();
    await typeCode(tab, wrong);
    if (await tab.run(function () { return !!document.getElementById('pack-import'); })) await tab.tap('#pack-import');
    await sleep(300);
    r = await tab.run(function () { var e = document.getElementById('pack-wrong'); return e ? e.textContent : ''; });
    check(!(await tab.run(look)).pack && /not the last four characters/.test(r), 'wrong characters (' + JSON.stringify(wrong) + ') import nothing', r);
  }
  await pick();
  await typeCode(tab, four.toLowerCase());
  await tab.shot('library-typed-code');
  await tab.tap('#pack-import');
  check(await tab.soon(function () { return !!document.getElementById('pack-done'); }) && (await tab.run(look)).pack.code === code, 'the right characters import the file, also in small letters');
  await d.close();
};

scenarios.builder = async function () {
  var root = fixture('builder', 'x'), repo = path.join(TMP, 'builder-repo'), bin = path.join(TMP, 'bin'), r, i;
  fs.mkdirSync(repo, { recursive: true });
  cp.execFileSync('git', ['init', '-q', repo]);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "fatal: detected dubious ownership in repository" >&2\nexit 128\n', { mode: 0o755 });
  r = build(['--root', root, '--out', path.join(repo, 'x.lspack')], { PATH: bin + ':' + process.env.PATH });
  check(!r.ok && !fs.existsSync(path.join(repo, 'x.lspack')), 'the builder refuses when git answers with an error', r.text);
  fs.mkdirSync(path.join(repo, 'sub'));
  r = build(['--root', root, '--out', path.join(repo, 'sub/x.lspack')], { GIT_CEILING_DIRECTORIES: repo });
  check(!r.ok, 'a setting that hides the repository from git does not help', r.text);

  var out = path.join(TMP, 'out'), victim = path.join(TMP, 'victim.txt');
  fs.mkdirSync(out);
  fs.writeFileSync(victim, 'precious');
  fs.symlinkSync(victim, path.join(out, 'x.lspack.part.lspack'));
  r = build(['--root', root, '--out', path.join(out, 'x.lspack')]);
  check(fs.readFileSync(victim, 'utf8') === 'precious', 'a link in place of its temporary file leads nowhere', r.text.slice(0, 100));
  check(r.ok && fs.statSync(path.join(out, 'x.lspack')).isFile() && fs.readdirSync(out).length === 2, 'the content file is made and no temporary file is left', fs.readdirSync(out));
  fs.unlinkSync(path.join(out, 'x.lspack'));

  var many = path.join(root, 'content/ets-assets');
  for (i = 0; i < 5000; i++) fs.writeFileSync(path.join(many, 'n' + i + '.png'), 'x');
  r = build(['--root', root, '--out', path.join(out, 'x.lspack')]);
  check(!r.ok && !fs.existsSync(path.join(out, 'x.lspack')) && /5000/.test(r.text), 'more than 5000 files are refused, as on the phone', r.text);
  for (i = 0; i < 5000; i++) fs.unlinkSync(path.join(many, 'n' + i + '.png'));
  for (i = 0; i < 17; i++) { var f = path.join(many, 'big' + i + '.png'); fs.writeFileSync(f, 'x'); fs.truncateSync(f, 16 * 1048576); }
  r = build(['--root', root, '--out', path.join(out, 'x.lspack')]);
  check(!r.ok && !fs.existsSync(path.join(out, 'x.lspack')) && /256 MB/.test(r.text), 'more than 256 MB are refused, as on the phone', r.text);
  fs.rmSync(root, { recursive: true });
};

scenarios.standalone = async function () {
  // The installed app: standalone display mode, a system that says yes or no.
  for (var answer of [true, false]) {
    var d = await device({ script: 'navigator.storage.persisted = function () { return Promise.resolve(false); };' +
      'window.__asked = 0; navigator.storage.persist = function () { window.__asked++; return Promise.resolve(' + answer + '); };' +
      'var mm = window.matchMedia; window.matchMedia = function (q) { return /standalone/.test(q) ? { matches: true, addEventListener: function () {} } : mm.call(window, q); };' });
    var tab = await d.tab();
    await install(tab);
    await tab.go('#/library');
    await tab.until('the storage line', function () { return !!document.getElementById('pack-kept'); });
    var s = await tab.run(function () { return { asked: window.__asked, text: document.getElementById('pack-kept').textContent, install: !!document.getElementById('pack-install') }; });
    check(s.asked === 1 && (answer ? /has promised/ : /has not promised/).test(s.text) && !s.install && !tab.exceptions.length,
      'the installed app asks once to keep its data; the answer "' + (answer ? 'yes' : 'no') + '" is shown and is no error', s);
    await d.close();
  }
};

scenarios.cardimages = async function () {
  var d = await device(), tab = await d.tab();
  site.publish(new Deploy('A'));
  await install(tab);
  await tab.run(function () {
    PGRE.store.state.userCards = { 'user-en-1': { id: 'user-en-1', subject: 'english', front: 'f', back: '<img src="content/card-assets/cond-zero.jpg">' } };
    PGRE.store.save();
  });
  await tab.reload();
  await tab.until('the saved picture', async function () { return !!(await caches.match(location.origin + '/Life-Studio/content/card-assets/cond-zero.jpg', { cacheName: 'life-studio-pwa:/Life-Studio/:media' })); });
  await site.down();
  check(await tab.run(async function () {
    var i = new Image(); i.src = 'content/card-assets/cond-zero.jpg?v=9';
    try { await i.decode(); } catch (e) { return false; }
    return i.naturalWidth > 10;
  }), 'a public picture of the student\'s own card is there offline before it was ever shown');
  check(await tab.run(async function () { try { return (await fetch('content/card-assets/en-along.jpg')).ok === false; } catch (e) { return true; } }), 'a picture that was never saved fails without harm');
  await site.up();
  await d.close();
};

// A server that has the content files too. They are not stored, and an answer that
// nobody reads must not keep its connection from the files of the app: the answers
// to the download (not to the page's own script tags) begin and never end.
scenarios.content = async function () {
  var d = await device(), tab = await d.tab(), stuck = 0;
  site.fault = function (p, u, req) {
    if (p.indexOf('content/bank/') !== 0) return null;
    if (req.headers['sec-fetch-dest'] !== 'script' && stuck < 6) { stuck++; return 'stuck'; }
    return { status: 200, headers: { 'content-type': MIME.js }, body: '/* content */' };
  };
  await install(tab);
  check(stuck === 6, 'the download met six answers that never end', stuck);
  var s = await tab.run(look);
  check(s.state.current.healthy && s.state.current.files > 100, 'a server with content files: the installation is complete', s.state.current.files);
  check(await tab.run(async function (id) {
    return !(await (await caches.open('life-studio-pwa:/Life-Studio/:shell:' + id)).keys()).some(function (r) { return r.url.indexOf('/content/') > 0; });
  }, s.state.current.id), 'and no content file is stored');
  await d.close();
};

// The same for files that the app can do without: "not found" answers that begin and
// never end, for names in a script and for pictures of the student's cards.
scenarios.optional = async function () {
  var d = await device(), tab = await d.tab(), stuck = 0, six = [1, 2, 3, 4, 5, 6];
  var pictures = six.map(function (n) { return 'content/card-assets/no-' + n + '.png'; });
  site.publish(new Deploy('A', { patch: { 'js/app.js': function (t) { return t + '\n;[' + six.map(function (n) { return '"icons/no-' + n + '.png"'; }).join() + '];\n'; } } }));
  site.fault = function (p) { if (/\/no-\d\.png$/.test(p)) { stuck++; return 'stuck404'; } return null; };
  // Is there a free connection to the site? (a file that nobody keeps)
  function free() {
    return tab.run(function () {
      return Promise.race([fetch('/Other/data.json', { cache: 'no-store' }).then(function (r) { return r.ok; }),
        new Promise(function (r) { setTimeout(r, 8000, false); })]);
    });
  }
  async function met(what, n) { for (var i = 0; i < 100 && stuck < n; i++) await sleep(100); check(stuck === n, what, stuck); }
  await install(tab);
  check(stuck === 6, 'the download met six answers that never end', stuck);
  check((await tab.run(look)).state.current.healthy, 'six optional files are missing: the installation is complete');
  stuck = 0;
  await tab.run(function (paths) {
    PGRE.store.state.userCards = { 'user-en-1': { id: 'user-en-1', subject: 'english', front: 'f', back: paths.map(function (p) { return '<img src="' + p + '">'; }).join('') } };
    PGRE.store.save();
  }, pictures);
  await tab.reload();
  await met('the pictures of the cards are asked for in advance', 6);
  check(await free(), 'six of them are missing: the next request is answered');
  // Kept pictures that are more than a day old are asked for again behind the page.
  await tab.run(async function (paths) {
    var c = await caches.open('life-studio-pwa:/Life-Studio/:media');
    for (var p of paths) await c.put(new URL(p, location.href).href, new Response('x', { headers: { 'content-type': 'image/png', 'x-life-studio-at': '1' } }));
  }, pictures);
  stuck = 0;
  var shown = await tab.run(async function (paths) { var n = 0; for (var p of paths) if ((await (await fetch(p)).text()) === 'x') n++; return n; }, pictures);
  check(shown === 6, 'six old pictures come from the device', shown);
  await met('and are asked for again', 6);
  check(await free(), 'six of them are gone from the site: the next request is answered');
  await d.close();
};

scenarios.file = async function () {
  // A copy of the served files, opened as file://, exactly as on the Mac.
  var copy = path.join(TMP, 'mac');
  Object.keys(LISTED).filter(function (f) { return /^(?:js|css|fonts|vendor|icons|simulations)\/|^(?:index\.html|sw\.js|manifest\.webmanifest)$/.test(f); }).forEach(function (f) {
    fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true });
    fs.writeFileSync(path.join(copy, f), original(f));
  });
  var spy = 'window.__calls = []; if (window.caches) { ["open", "keys", "match", "has"].forEach(function (n) { var r = caches[n]; caches[n] = function () { __calls.push("caches." + n); return r.apply(caches, arguments); }; }); }' +
    'if (navigator.serviceWorker) { var reg = navigator.serviceWorker.register; navigator.serviceWorker.register = function () { __calls.push("register"); return reg.apply(navigator.serviceWorker, arguments); }; }' +
    'if (navigator.storage && navigator.storage.persist) { navigator.storage.persist = function () { __calls.push("persist"); return Promise.resolve(false); }; }';
  var d = await device({ script: spy }), tab = await d.tab();
  await tab.open('file://' + path.join(copy, 'index.html'));
  var s = await tab.run(function () { return { booted: !!(PGRE.store.state && document.getElementById('view').firstElementChild), pwa: JSON.stringify(PGRE.pwa), calls: window.__calls }; });
  check(s.booted && s.pwa === '{"enabled":false}' && !s.calls.length, 'file://: the app starts; no registration, no Cache Storage, no storage request', s);
  var empty = await walk(tab);
  check(!empty.length && !tab.exceptions.filter(function (e) { return e.indexOf('ERR_FILE_NOT_FOUND') < 0; }).length, 'file://: all pages open without an error', empty.concat(tab.exceptions));
  await tab.go('#/library');
  s = await tab.run(function () {
    return { box: !!document.getElementById('pack-box'), card: !!document.getElementById('pack-card'), drop: !!document.getElementById('dropzone'), files: !!document.getElementById('files-box'),
      keys: Object.keys(localStorage).filter(function (k) { return /^life-studio-p/.test(k); }), calls: window.__calls };
  });
  check(!s.box && !s.card && s.drop && s.files && !s.keys.length && !s.calls.length, 'file://: the Library is the one it was before', s);
  await tab.run(function () {
    var dt = new DataTransfer(); dt.items.add(new File(['LSPACK1\n'], 'life-studio-content.lspack'));
    document.getElementById('dropzone').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await sleep(300);
  check(await tab.run(async function () { return /for the iPhone app/.test(document.getElementById('toasts').innerText) && !(await PGRE.contentDB.all()).length; }), 'file://: a content file dropped here is named and not stored');
  await d.close();

  d = await device({ script: spy }); tab = await d.tab();
  await tab.open(site.origin + '/');
  s = await tab.run(function () { return { booted: !!document.getElementById('view').firstElementChild, pwa: JSON.stringify(PGRE.pwa), calls: window.__calls }; });
  check(s.booted && s.pwa === '{"enabled":false}' && !s.calls.length, 'a development server at the root of a loopback port gets no offline copy', s);
  await d.close();
};

/* ——— run ——— */

['SIGINT', 'SIGTERM'].forEach(function (sig) {
  process.on(sig, function () {
    if (chrome) chrome.kill('SIGKILL');
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    process.exit(130);
  });
});

(async function () {
  var names = Object.keys(scenarios).filter(function (n) { return !ONLY.length || ONLY.indexOf(n) >= 0; });
  try {
    await site.up();
    await startChrome();
    for (var i = 0; i < names.length; i++) {
      console.log('== ' + names[i]);
      site.reset();
      site.publish(new Deploy('A'));
      try { await scenarios[names[i]](); } catch (e) {
        check(false, names[i] + ': ' + (e && e.stack || e));
        try { await site.up(); } catch (e2) { /* it was up */ }
      }
    }
    console.log('== status bridge');
    check(bridge.answered === 0, 'nothing from ports 4789 and 4790 reached the browser (' + bridge.blocked + ' requests blocked)');
  } finally {
    if (chrome) {
      var gone = new Promise(function (r) { chrome.once('exit', r); });
      chrome.kill();
      await Promise.race([gone, sleep(5000)]);
    }
    try { await site.down(); } catch (e) { /* already down */ }
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
  failures.forEach(function (f) { console.log('  FAILED ' + f.split('\n')[0]); });
  process.exit(failures.length ? 1 : 0);
})();
