/* Life Studio offline layer (service worker). Registered by js/pwa.js on https
   only (and on a loopback test server under /Life-Studio/), never on file://.

   THE FILE LIST. The app has no build step, so this file reads the list from
   the site itself: every script and stylesheet tag of a fresh index.html, every
   url() in those stylesheets, every script that a script injects at runtime
   (x.src = 'js/...'), and other quoted asset paths in the scripts.

   ONE DEPLOY = ONE VERSION. All files of a deploy go into one new cache, past the
   browser's HTTP cache. The version counts only when every required file arrived
   and index.html is still the same at the end; otherwise it is deleted and nothing
   has changed. A finished version waits as `ready`. One write of the state record
   makes it `current`, and only the user's tap causes that write. A page keeps the
   version it started with until it is reloaded, so old and new files never meet.

   THE CDN. GitHub Pages keeps each file up to 10 minutes on its edge servers
   (max-age=600) and ignores the query string there (observed 2026-12-01), so no
   request of ours can force a new copy, and right after a deploy some files are new
   and others old. All files of one deploy carry the same Last-Modified. A file whose
   date differs from that of index.html therefore stops the download while the newer
   date is less than SPREAD old; after SPREAD every edge copy has expired. The time
   is the server's (the Date header, new at each answer of the CDN): the clock of a
   device can be wrong. A version that was taken with different dates is downloaded
   once more later, to be sure.

   A BROKEN DEPLOY. If the page reports that the app did not start, booted() repairs
   what it can. A page that hangs, leaves or was closed reports nothing: after
   MAX_STARTS starts without a report a small page from this file asks the user. A
   page that was only closed early looks the same, so nothing is chosen for the user.

   NO USABLE COPY (stored files are missing, or the user asked for a new download):
   the app comes from the site, and the next look replaces the copy. The old copy is
   given up only when the new one is complete.

   WHAT IT ANSWERS. Same-origin GET requests inside its own folder. Everything
   else (api.github.com, other projects on the same origin, POST, range requests)
   is left to the browser. All project sites of one github.io account share one
   origin, so the cache names carry the folder, and a cache is deleted only by a
   name from this layer's own records, never by listing the caches of the origin. */
'use strict';

var BASE = new URL('./', self.location.href);
var PREFIX = 'life-studio-pwa:' + BASE.pathname + ':';   // js/pwa.js uses the same
var META = PREFIX + 'meta';          // small JSON records: state, pack, one per open page
var SHELL = PREFIX + 'shell:';       // + version id: the files of one deploy
var MEDIA = PREFIX + 'media';        // public card images, kept after their first use
var STATE_KEY = BASE.href + '__life-studio/state';
var PACK_KEY = BASE.href + '__life-studio/pack';      // written by js/pwa.js
var CLIENT_KEY = BASE.href + '__life-studio/page/';

// Pages that no other file links to, kept for offline use as well.
var EXTRA = ['simulations/oscillator.html'];
var CARD_IMAGE = /^content\/card-assets\/[\w.-]+\.(?:png|jpe?g|svg|gif|webp)$/i;
var PARALLEL = 6;
var MAX_STARTS = 3;
var PATIENCE = 15000;      // for an answer of the site
var SPREAD = 15 * 60000;
var DAY = 86400000;

/* ——— small helpers ——— */

function noop() {}

function readJSON(key) {
  return caches.open(META).then(function (c) { return c.match(key); })
    .then(function (r) { return r ? r.json() : null; });
}

function writeJSON(key, value) {
  return caches.open(META).then(function (c) {
    return c.put(key, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }));
  });
}

function readState() {
  return readJSON(STATE_KEY).then(function (s) {
    s = s || {};
    // current: in use; previous: the one before it; ready: complete, waits for
    // the user; bad: did not start, offered again only by hand; starts: how many in
    // a row have not reported a good start; stored: the id of every version whose
    // cache may exist (the only names cleanup() may delete).
    return { current: s.current || null, previous: s.previous || null, ready: s.ready || null, bad: s.bad || null,
      starts: s.starts || 0, stored: s.stored || [] };
  });
}

// One change of the state record at a time. A failed read rejects: it must never
// be taken for "nothing installed" and written back.
var chain = Promise.resolve();
function updateState(change) {
  var p = chain.then(readState).then(function (s) {
    var before = JSON.stringify(s);
    var out = change(s);
    return JSON.stringify(s) === before ? out
      : writeJSON(STATE_KEY, s).then(function () { return out; });
  });
  chain = p.catch(noop);
  return p;
}

function hex(buf) {
  return Array.prototype.map.call(new Uint8Array(buf), function (b) {
    return ('0' + b.toString(16)).slice(-2);
  }).join('');
}
function sha256(buf) { return crypto.subtle.digest('SHA-256', buf).then(hex); }
function sha256Text(text) { return sha256(new TextEncoder().encode(text)); }

function typeOf(path) {
  var m = /\.([a-z0-9]+)$/i.exec(path);
  return m ? m[1].toLowerCase() : '';
}

// A stored file as the page gets it. Without no-cache the browser may keep it in its
// memory over a reload and not ask again, also when a program has changed it.
function served(hit) {
  if (!hit) return hit;
  var headers = new Headers(hit.headers);
  headers.set('cache-control', 'no-cache');
  return hit.arrayBuffer().then(function (buf) { return new Response(buf, { headers: headers }); });
}

function fromVersion(id, path) {
  return caches.match(BASE.href + path, { cacheName: SHELL + id, ignoreVary: true }).then(served).catch(noop);
}

function intact(v) {
  return caches.has(SHELL + v.id).then(function (has) {
    if (!has) return false;
    return caches.open(SHELL + v.id).then(function (c) { return c.keys(); })
      .then(function (keys) { return keys.length >= v.files; });
  }).catch(function () { return false; });
}

function usable(v) { return v && !v.redo ? intact(v) : Promise.resolve(false); }

/* ——— downloading one deploy ——— */

// Past the browser's HTTP cache. A redirect is an error: no file of the app
// redirects, a hotel login page does. The time limit is for a network that never
// answers: a look that waits forever would hold up every later one.
function fetchFresh(path, query, limit) {
  var ctl = new AbortController();
  setTimeout(function () { ctl.abort(); }, limit || 60000);
  return fetch(BASE.href + path + query, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: ctl.signal });
}

// An answer that nobody reads: left open, it holds a connection.
function drop(res) {
  if (res && res.body) res.body.cancel().catch(noop);
}

// The stored index.html names its version, so that a page can report which one it
// is. Nothing then depends on page ids, which older browsers lack.
var HEAD = /<head[^>]*>/i;
function named(text, id) {
  return new TextEncoder().encode(text.replace(HEAD, function (tag) {
    return tag + '<meta name="life-studio-version" content="' + id + '">';
  }));
}

function modified(res) { return Date.parse(res.headers.get('last-modified') || '') || 0; }

function fetchIndex() {
  return fetchFresh('index.html', '', PATIENCE).then(function (res) {
    if (!res.ok) throw new Error('index.html answered ' + res.status);
    return res.arrayBuffer().then(function (buf) {
      var text = new TextDecoder().decode(buf);
      if (text.indexOf('id="view"') < 0 || text.indexOf('js/app.js') < 0 || !HEAD.test(text)) {
        throw new Error('index.html is not the Life Studio page');
      }
      return sha256(buf).then(function (sha) {
        return { buf: buf, text: text, sha: sha, modified: modified(res),
          now: Date.parse(res.headers.get('date') || '') || Date.now(),
          mark: res.headers.get('last-modified') || res.headers.get('etag') || '',
          type: res.headers.get('content-type') || 'text/html' };
      });
    });
  });
}

// { path, query } of a reference inside the app's folder, or null.
function inApp(ref, from) {
  if (!ref || /^(?:data|blob|javascript|mailto|about):/i.test(ref) || ref.charAt(0) === '#') return null;
  var url;
  try { url = new URL(ref, BASE.href + from); } catch (e) { return null; }
  if (url.origin !== BASE.origin || url.pathname.indexOf(BASE.pathname) !== 0) return null;
  var path = url.pathname.slice(BASE.pathname.length);
  return path ? { path: path, query: url.search } : null;
}

// What a file needs. need: its absence makes the whole deploy unusable.
function references(path, text) {
  var out = [], m, re, kind = typeOf(path);
  function add(ref, from, need) {
    var r = inApp(ref, from);
    if (r) out.push({ path: r.path, query: r.query, need: need });
  }
  if (kind === 'html') {
    text = text.replace(/<!--[\s\S]*?-->/g, '');
    re = /<(?:script|link|img)\b[^>]*?\b(?:src|href)\s*=\s*"([^"]+)"/gi;
    while ((m = re.exec(text))) add(m[1], path, path === 'index.html');
  } else if (kind === 'css') {
    text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\(\s*(?:"data:[^"]*"|'data:[^']*'|data:[^)]*)\s*\)/g, '');
    re = /url\(\s*["']?([^"')]+)["']?\s*\)|@import\s+["']([^"']+)["']/g;
    while ((m = re.exec(text))) {
      // .woff and .ttf only repeat the .woff2 face beside them for browsers
      // that are too old to run a service worker.
      if (!/\.(?:woff|ttf)(?:[?#]|$)/i.test(m[1] || m[2])) add(m[1] || m[2], path, true);
    }
  } else if (kind === 'js') {
    re = /(\.src\s*=\s*)?["']((?:js|css|vendor|fonts|icons|simulations)\/[\w.\/-]+\.(?:js|css|html|svg|png|jpe?g|webp|woff2)(?:\?v=[\w.-]+)?)["']/g;
    // An injected script with a ?v= token is part of the app; any other quoted
    // path may be a mere mention, so a missing file is not an error.
    while ((m = re.exec(text))) add(m[2], 'index.html', !!m[1] && m[2].indexOf('?v=') > 0);
  }
  return out;
}

var EXPECTED_TYPE = { js: /javascript/i, css: /text\/css/i, html: /text\/html/i };

function stage() {
  var id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  var name = SHELL + id;
  var listed = {}, sums = [], absent = [], bytes = 0, files = 0, mixed = false;
  var queue = [], running = 0, stopped = false, cache, first;
  stagingId = id;

  function enqueue(list) {
    list.forEach(function (item) {
      if (Object.prototype.hasOwnProperty.call(listed, item.path)) return;
      listed[item.path] = true;
      queue.push(item);
    });
  }

  function keep(path, query, buf, type, stored) {
    return sha256(buf).then(function (sha) {
      sums.push(path + ' ' + query + ' ' + sha);
      bytes += buf.byteLength;
      files += 1;
      return cache.put(BASE.href + path, new Response(stored || buf, {
        headers: { 'content-type': type, 'x-life-studio-query': query }
      }));
    });
  }

  function one(item) {
    var isContent = item.path.indexOf('content/') === 0;   // book content comes from the pack
    return fetchFresh(item.path, item.query).then(function (res) {
      if (isContent) drop(res);
      if (!res.ok) {
        if ((res.status === 404 || res.status === 410) && (isContent || !item.need)) {
          if (isContent) absent.push(item.path);
          else drop(res);
          return;
        }
        throw new Error(item.path + ' answered ' + res.status);
      }
      if (isContent) return;
      var date = modified(res);
      if (date && first.modified && date !== first.modified) {
        if (first.now - Math.max(date, first.modified) < SPREAD) throw new Error('a deploy is still spreading (' + item.path + ')');
        mixed = true;
      }
      var type = res.headers.get('content-type') || 'application/octet-stream';
      var expected = EXPECTED_TYPE[typeOf(item.path)];
      if (res.type !== 'basic' || (expected && !expected.test(type))) {
        throw new Error(item.path + ' came back as ' + type);
      }
      return res.arrayBuffer().then(function (buf) {
        if (!buf.byteLength) throw new Error(item.path + ' is empty');
        if (EXPECTED_TYPE[typeOf(item.path)]) enqueue(references(item.path, new TextDecoder().decode(buf)));
        return keep(item.path, item.query, buf, type);
      });
    });
  }

  function drain() {
    return new Promise(function (resolve, reject) {
      (function pump() {
        if (stopped) return;
        if (!queue.length && !running) { resolve(); return; }
        while (queue.length && running < PARALLEL) {
          running += 1;
          one(queue.shift()).then(function () { running -= 1; pump(); }, function (err) {
            stopped = true;
            reject(err);
          });
        }
      })();
    });
  }

  return updateState(function (s) { s.stored.push(id); }).then(function () {
    return caches.open(name);
  }).then(function (c) {
    cache = c;
    return fetchIndex();
  }).then(function (index) {
    first = index;
    listed['index.html'] = true;
    enqueue(references('index.html', index.text));
    enqueue(EXTRA.map(function (path) { return { path: path, query: '', need: false }; }));
    return keep('index.html', '', index.buf, index.type, named(index.text, id));
  }).then(drain).then(function () {
    // A deploy that landed during the download makes a mixture of two deploys.
    return fetchIndex();
  }).then(function (last) {
    if (last.sha !== first.sha || last.mark !== first.mark) throw new Error('the site changed during the download');
    return cache.keys();
  }).then(function (keys) {
    if (keys.length !== files) throw new Error('not every file was stored');
    return sha256Text(sums.sort().join('\n'));
  }).then(function (fingerprint) {
    return { id: id, fingerprint: fingerprint, indexSha: first.sha, mark: first.mark, files: files, bytes: bytes,
      at: Date.now(), absent: absent, healthy: false,
      doubt: mixed ? first.now : 0 };       // the server's time, when the files had different dates
  }).catch(function (err) {
    stopped = true;
    return caches.delete(name).catch(noop).then(function () { throw err; });
  });
}

/* ——— looking for a new deploy ——— */

var stagingId = null;      // a download in progress, protected from cleanup
var checking = null;

function check() {
  if (!checking) {
    checking = lookForDeploy().then(function (result) {
      stagingId = null;
      return cleanup().then(function () { return result; });
    }, function (err) {
      stagingId = null;
      return cleanup().then(function () { throw err; });
    });
    checking.then(function () { checking = null; }, function () { checking = null; });
  }
  return checking;
}

function lookForDeploy() {
  return Promise.all([readState(), fetchIndex()]).then(function (got) {
    return usable(got[0].current).then(function (whole) { return got.concat(whole); });
  }).then(function (got) {
    var s = got[0], site = got[1], replace = !got[2];
    var have = s.ready || s.current;
    function same(v) { return !!v && v.indexSha === site.sha && v.mark === site.mark; }
    // The same deploy again, now that every edge copy of the time before it has expired.
    var again = same(have) && !!have.doubt && site.now - have.doubt >= SPREAD;
    if (!replace && !again && (same(have) || same(s.bad))) return same(have) ? 'same' : barred(s);
    return stage().then(function (v) {
      return updateState(function (st) {
        // Nothing changed in the files themselves: remember the new date of the
        // deploy, and let cleanup() drop the copy.
        function equal(old) {
          if (!old || old.fingerprint !== v.fingerprint) return false;
          old.indexSha = v.indexSha; old.mark = v.mark; old.doubt = again ? 0 : v.doubt;
          return true;
        }
        if (!st.current || (replace && s.current && st.current.id === s.current.id)) { st.current = v; st.ready = null; return 'installed'; }
        if (equal(st.current)) { st.ready = null; return 'same'; }
        if (equal(st.ready)) return 'same';
        if (equal(st.bad)) return barred(st);
        st.ready = v;
        return 'ready';
      });
    }).then(function (result) {
      if (result === 'ready') tellPages({ type: 'life-studio-update-ready' });
      return result;
    });
  });
}

/* The site serves the version that this device took back because it did not
   start. It is a newer build than the one in use, so the answer is not 'same':
   js/pwa.js checkForUpdate must not call it "no newer build". */
function barred(s) {
  return s.current && s.bad && s.current.id === s.bad.id ? 'same' : 'barred';
}

function tellPages(message) {
  self.clients.matchAll({ type: 'window' }).then(function (list) {
    list.forEach(function (c) { c.postMessage(message); });
  }).catch(noop);
}

// Delete the versions of our own list that nothing uses.
function cleanup() {
  return Promise.all([readState(), self.clients.matchAll({ type: 'window', includeUncontrolled: true }),
    caches.open(META).then(function (c) { return c.keys(); })]).then(function (got) {
    var s = got[0], alive = Object.create(null), keep = Object.create(null);
    got[1].forEach(function (c) { alive[c.id] = true; });
    [s.current, s.previous, s.ready].forEach(function (v) { if (v) keep[v.id] = true; });
    if (stagingId) keep[stagingId] = true;
    var pages = got[2].map(function (req) { return req.url; }).filter(function (u) { return u.indexOf(CLIENT_KEY) === 0; });
    return Promise.all(pages.map(function (key) {
      return readJSON(key).then(function (rec) {
        var id = decodeURIComponent(key.slice(CLIENT_KEY.length));
        // A page that is still loading is not in the list yet.
        if (rec && (alive[id] || Date.now() - rec.at < 60000)) { keep[rec.version] = true; return; }
        delete pageVersion[id];
        return caches.open(META).then(function (c) { return c.delete(key); });
      });
    })).then(function () {
      var gone = s.stored.filter(function (id) { return !keep[id]; });
      return Promise.all(gone.map(function (id) { return caches.delete(SHELL + id); })).then(function () {
        return updateState(function (st) {
          st.stored = st.stored.filter(function (id) { return gone.indexOf(id) < 0; });
        });
      });
    });
  }).catch(noop);
}

/* ——— which version a page runs on ——— */

var pageVersion = Object.create(null);

function rememberPage(clientId, versionId) {
  if (!clientId) return Promise.resolve();
  pageVersion[clientId] = versionId;
  return writeJSON(CLIENT_KEY + encodeURIComponent(clientId), { version: versionId, at: Date.now() }).catch(noop);
}

function versionOfPage(clientId) {
  if (!clientId) return Promise.resolve(null);
  if (pageVersion[clientId]) return Promise.resolve(pageVersion[clientId]);
  // The browser stops a service worker when it is idle; the record survives.
  return readJSON(CLIENT_KEY + encodeURIComponent(clientId)).then(function (rec) {
    if (rec) pageVersion[clientId] = rec.version;
    return rec ? rec.version : null;
  }).catch(function () { return null; });
}

/* ——— answering requests ——— */

var letIn = false;      // the user chose on the page of askUser(): the next start is not stopped

// Count this start; the count ends when a page reports a good start.
function beginStart() {
  var pass = letIn;
  letIn = false;
  function plan(s) { return { ask: s.starts >= MAX_STARTS && !pass, version: s.current }; }
  return updateState(function (s) {
    var p = plan(s);
    if (!p.ask) s.starts += 1;
    return p;
  }).catch(function () { return readState().then(plan); });    // the storage is full
}

function rollBack(s) {
  s.bad = s.current;
  s.current = s.previous;
  s.previous = null;
  s.starts = 0;
}

function useReady(s) {
  s.previous = s.current;
  s.current = s.ready;
  s.ready = null;
  s.starts = 0;
}

// The site, but not for ever: a network that never answers gives an error response.
function fromSite(request) {
  return Promise.race([fetch(request), new Promise(function (resolve) {
    setTimeout(function () { resolve(Response.error()); }, PATIENCE);
  })]);
}

function serveStart(event) {
  return beginStart().then(function (plan) {
    var v = plan.version;
    if (plan.ask) return askUser();
    function fromCopy() {
      return (v ? fromVersion(v.id, 'index.html') : Promise.resolve(null)).then(function (hit) {
        if (!hit) return noAnswer();
        return rememberPage(event.resultingClientId, v.id).then(function () { return hit; });
      });
    }
    return usable(v).then(function (whole) {
      if (whole) return fromCopy();
      return fromSite(event.request).then(function (res) {
        if (!res.ok && (v || res.type === 'error')) return fromCopy();
        return rememberPage(event.resultingClientId, 'the site').then(function () { return res; });
      }, fromCopy);
    });
  });
}

/* ——— the page from this file: no file of the app, no content file ——— */

function smallPage(title, lead, choices) {
  var html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Life Studio</title>' +
    '<style>:root{color-scheme:light dark}body{font:17px/1.45 -apple-system,system-ui,sans-serif;max-width:34em;margin:0 auto;' +
    'padding:calc(24px + env(safe-area-inset-top)) 20px 24px}h1{font-size:1.3em}button{display:block;width:100%;min-height:48px;' +
    'margin:18px 0 0;font:inherit;font-weight:600}small{display:block;margin-top:4px;font-size:.85em}</style></head>' +
    '<body><main id="start-choice"><h1>' + title + '</h1><p>' + lead + '</p>' +
    choices.map(function (c) {
      return '<div' + (c.hidden ? ' hidden' : '') + '><button type="button" data-choice="' + c.what + '">' + c.label + '</button><small>' + c.note + '</small></div>';
    }).join('') + '<p id="start-error" role="alert"></p></main><script>(' + function () {
      var sw = navigator.serviceWorker;
      document.addEventListener('click', function (e) {
        var what = e.target.getAttribute && e.target.getAttribute('data-choice'), ch = new MessageChannel();
        if (!what) return;
        function failed() { document.getElementById('start-error').textContent = 'This did not work. Close the app, open it again, and try again.'; }
        ch.port1.onmessage = function (m) { if (m.data && m.data.error) failed(); else location.reload(); };
        if (sw.controller) sw.controller.postMessage({ type: 'choose', what: what }, [ch.port2]); else location.reload();
      });
      sw.addEventListener('message', function (e) {
        var b = document.querySelector('[data-choice="update"]');
        if (b && e.data && e.data.type === 'life-studio-update-ready') b.parentNode.hidden = false;
      });
      sw.startMessages();
    } + ')();</script></body></html>';
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

// The only version, and it has never started: perhaps a stored file is damaged.
function doubtful(s) { return !!s.current && !s.current.healthy && !s.previous; }

function askUser() {
  return Promise.all([readState(), readJSON(PACK_KEY).catch(noop)]).then(function (got) {
    var s = got[0], pack = got[1];
    var choices = [{ what: 'again', label: 'Try again', note: doubtful(s) ? 'Downloads the app again, if its site answers.' : 'Changes nothing.' }];
    if (pack && !pack.off) {
      choices.push({ what: 'nopack', label: 'Start without the question bank',
        note: 'It stays on this device, switched off. The Library page switches it on again.' });
    }
    choices.push({ what: 'update', label: 'Use the waiting update', note: 'A newer version of the app is on this device.', hidden: !s.ready });
    if (s.previous) {
      choices.push({ what: 'before', label: 'Use the version before',
        note: 'The present version is put aside. The Library page can offer it again.' });
    }
    return smallPage('The app did not finish starting', 'This happened several times in a row. If you only closed the app very quickly, ' +
      'choose &ldquo;Try again&rdquo;. None of these choices deletes your progress.', choices);
  });
}

// There is no copy to start from, and the site did not answer. This was not a start.
function noAnswer() {
  return updateState(function (s) { s.starts = Math.max(0, s.starts - 1); }).catch(noop).then(function () {
    return smallPage('The app is not on this device', 'Its site did not answer. Connect this device to the network, then try again. Your progress is not affected.',
      [{ what: 'again', label: 'Try again', note: '' }]);
  });
}

// What the user chose there. After it, one more start without a report asks again.
function choose(what) {
  letIn = true;
  return (what === 'nopack' ? packOff() : Promise.resolve()).then(function () {
    return updateState(function (s) {
      if (what === 'update' && s.ready) useReady(s);
      else if (what === 'before' && s.previous) rollBack(s);
      else if (what === 'again' && doubtful(s)) s.current.redo = true;
      s.starts = MAX_STARTS - 1;
      return {};
    });
  }).catch(function (err) {
    if (what === 'again') return {};       // the storage is full; letIn is enough
    throw err;
  });
}

function serveOtherPage(event, path) {
  return readState().then(function (s) {
    return s.current && !s.current.redo ? fromVersion(s.current.id, path).then(function (hit) {
      return hit ? rememberPage(event.resultingClientId, s.current.id).then(function () { return hit; }) : null;
    }) : null;
  }).then(function (hit) { return hit || fetch(event.request); });
}

function serveFile(event, path, search) {
  return versionOfPage(event.clientId).then(function (id) {
    if (id) return fromVersion(id, path);
    // A page that did not start from a stored version (the very first visit, or a
    // browser without page ids): an equal ?v= token means an equal file.
    return readState().then(function (s) {
      return [s.current, s.previous, s.ready].filter(function (v) { return v && !v.redo; }).reduce(function (p, v) {
        return p.then(function (hit) {
          return hit || fromVersion(v.id, path).then(function (r) {
            return r && (!search || r.headers.get('x-life-studio-query') === search) ? r : null;
          });
        });
      }, Promise.resolve(null));
    });
  }).then(function (hit) { return hit || fromSite(event.request); });
}

function notFound() { return new Response('', { status: 404, statusText: 'Not in the content file' }); }

function fromPack(path) {
  return readJSON(PACK_KEY).then(function (pack) {
    if (!pack || pack.off) return null;
    return caches.match(BASE.href + path, { cacheName: pack.cache, ignoreVary: true }).then(served);
  }).catch(function () { return null; });
}

function serveContent(event, path) {
  return fromPack(path).then(function (hit) {
    if (hit) return hit;
    if (CARD_IMAGE.test(path)) return serveCardImage(event, path);
    return Promise.all([readState(), versionOfPage(event.clientId)]).then(function (got) {
      // The public site has no book content, and the download of this version saw
      // that. Answer at once: a start must not wait for a weak network.
      var v = [got[0].current, got[0].previous].filter(function (x) { return x && x.id === got[1]; })[0] || got[0].current;
      if (v && v.absent.indexOf(path) >= 0) return notFound();
      return fetch(event.request).catch(notFound);
    });
  });
}

function saveCardImage(path) {
  return fetch(BASE.href + path, { cache: 'no-cache', redirect: 'error' }).then(function (res) {
    if (!res.ok || !/^image\//.test(res.headers.get('content-type') || '')) return res;
    return res.arrayBuffer().then(function (buf) {
      var headers = { 'content-type': res.headers.get('content-type'), 'x-life-studio-at': String(Date.now()) };
      return caches.open(MEDIA).then(function (c) { return c.put(BASE.href + path, new Response(buf, { headers: headers })); })
        .catch(noop).then(function () { return new Response(buf, { headers: headers }); });
    });
  });
}

function serveCardImage(event, path) {
  return caches.match(BASE.href + path, { cacheName: MEDIA, ignoreVary: true }).catch(noop).then(function (hit) {
    if (!hit) return saveCardImage(path);
    if (Date.now() - Number(hit.headers.get('x-life-studio-at')) > DAY) keepAlive(event, saveCardImage(path).then(drop));
    return hit;
  });
}

// waitUntil after an event has ended throws in some browsers; the work goes on anyway.
function keepAlive(event, promise) {
  try { event.waitUntil(promise.catch(noop)); } catch (e) { promise.catch(noop); }
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  var url = new URL(req.url);
  if (url.origin !== BASE.origin || url.pathname.indexOf(BASE.pathname) !== 0) return;
  var path;
  try { path = decodeURIComponent(url.pathname.slice(BASE.pathname.length)); } catch (e) { return; }
  if (path === 'sw.js' || path.indexOf('__life-studio/') === 0) return;

  var answer;
  if (req.mode === 'navigate') {
    if (path === '' || path === 'index.html') {
      answer = serveStart(event);
      event.waitUntil(answer.then(check).catch(noop));
    } else {
      answer = path.indexOf('content/') === 0 ? serveContent(event, path) : serveOtherPage(event, path);
    }
  } else if (path.indexOf('content/') === 0) {
    answer = serveContent(event, path);
  } else {
    answer = serveFile(event, path, url.search);
  }
  // An error of this layer must never be worse than having no layer.
  event.respondWith(answer.catch(function () { return fetch(req); }));
});

/* ——— life cycle ——— */

self.addEventListener('install', function (event) {
  // A changed sw.js does not touch the installed version.
  event.waitUntil(readState().then(function (s) {
    if (s.current) return;
    return stage().then(function (v) {
      return updateState(function (st) { if (!st.current) st.current = v; });
    }).then(function () { stagingId = null; });
  }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(cleanup().then(function () { return self.clients.claim(); }));
});

/* ——— messages from js/pwa.js ——— */

function apply() {
  return readState().then(function (s) {
    if (!s.ready) return { applied: false };
    return intact(s.ready).then(function (whole) {
      return updateState(function (st) {
        if (!st.ready || st.ready.id !== s.ready.id) return { applied: false };
        if (whole) useReady(st);
        st.ready = null;
        return { applied: whole, failed: !whole };
      });
    });
  });
}

// Switch the content file off; true when that changed something. js/pwa.js changes the
// record under the same lock. An import that ran meanwhile made another content file,
// which is not the one that was in use.
function packOff() {
  return readJSON(PACK_KEY).then(function (seen) {
    if (!seen || seen.off) return false;
    function off() {
      return readJSON(PACK_KEY).then(function (pack) {
        if (!pack || pack.off || pack.cache !== seen.cache) return false;
        pack.off = true;
        return writeJSON(PACK_KEY, pack).then(function () { return true; });
      });
    }
    return navigator.locks ? navigator.locks.request(PREFIX + 'pack', off) : off();
  });
}

// The page says whether the app started. After a failed start, the first of these
// that applies: a version that has never started is taken back; the content file is
// switched off; a waiting update is used (it may hold the repair, and the user cannot
// reach its button). The content file comes first, or the update would get its blame.
// id: the version that the page runs on; empty when the page came from the site.
function booted(client, ok, id) {
  return versionOfPage(client && client.id).then(function (known) {
    if (id && !known && client) return rememberPage(client.id, id);
  }).then(function () {
    return updateState(function (s) {
      var runs = !!id && !!s.current && s.current.id === id;
      if (ok) {
        s.starts = 0;
        if (runs) s.current.healthy = true;
      } else if (runs) {
        if (s.current.healthy || !s.previous) return { more: true };
        rollBack(s);
        return { reload: true };
      }
      return { reload: false };
    });
  }).then(function (out) {
    if (!out.more) return out;
    return packOff().then(function (done) {
      return updateState(function (s) {
        if (done) { s.starts = 0; return { reload: true }; }
        if (!s.ready || !s.current || s.current.id !== id) return { reload: false };
        useReady(s);
        return { reload: true };
      });
    });
  });
}

// Download the app again, from the next start on, and use no stored file of it any
// more. Only when the site answers: offline the stored app is all there is.
function replace() {
  return fetchIndex().then(function () {
    return updateState(function (s) {
      if (s.current) s.current.redo = true;
      s.previous = s.ready = null;
    });
  }).then(function () { return caches.delete(MEDIA); }).then(function () { return { replaced: true }; });
}

// Offer the barred version again. The look goes on after the answer.
function unbar(event) {
  return updateState(function (s) { s.bad = null; }).then(function () {
    keepAlive(event, Promise.resolve(checking).catch(noop).then(check));
    return {};
  });
}

// Save the card images that the student's cards use, before they are needed.
function warm(paths) {
  return (paths || []).slice(0, 200).reduce(function (p, path) {
    return p.then(function () {
      if (!CARD_IMAGE.test(path)) return;
      return fromPack(path).then(function (hit) {
        return hit || caches.match(BASE.href + path, { cacheName: MEDIA, ignoreVary: true }).catch(noop);
      }).then(function (hit) { if (!hit) return saveCardImage(path).then(drop).catch(noop); });
    });
  }, Promise.resolve()).then(function () { return {}; });
}

function status() {
  return updateState(function (s) {
    var v = s.current, undone = !!s.bad && !s.bad.told;
    if (undone) s.bad.told = true;       // the user hears of it once
    // version: the id that a page from this copy names (js/pwa.js checkForUpdate).
    return { installed: v ? { at: v.at, files: v.files, bytes: v.bytes } : null, version: v ? v.id : '', ready: !!s.ready,
      undone: undone, barred: !!s.bad };
  });
}

self.addEventListener('message', function (event) {
  var m = event.data || {}, job = null;
  if (m.type === 'status') job = status();
  else if (m.type === 'check') job = check().then(function (r) { return { result: r }; });
  else if (m.type === 'apply') job = apply();
  else if (m.type === 'booted') job = booted(event.source, m.ok === true, typeof m.version === 'string' ? m.version : '');
  else if (m.type === 'choose') job = choose(m.what);
  else if (m.type === 'replace') job = replace();
  else if (m.type === 'unbar') job = unbar(event);
  else if (m.type === 'warm') job = warm(m.paths);
  else if (m.type === 'take-over') job = Promise.resolve(self.skipWaiting()).then(function () { return {}; });
  if (!job) return;
  event.waitUntil(job.then(function (out) {
    if (event.ports[0]) event.ports[0].postMessage(out);
  }, function (err) {
    if (event.ports[0]) event.ports[0].postMessage({ error: String(err && err.message || err) });
  }));
});
