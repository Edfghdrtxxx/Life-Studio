/* The installed app: registers the offline layer (sw.js), shows "Update ready", and
   keeps the content file (the pack made by tools/build-content-pack.js) in Cache
   Storage, from which sw.js answers content/... requests. The Library page
   (js/view-content.js) draws the controls.

   It runs on https only. On a loopback test server it runs only under /Life-Studio/
   (the path of the public site), so that a development server never gets a page
   from an offline copy. On file:// nothing runs: PGRE.pwa.enabled is false.

   PACK FILE: "LSPACK1\n", ten digits (header length), "\n", the header as JSON
   { format, created, files: [{ path, size, sha256 }] }, then the files' bytes in
   that order. The import reads one file at a time, so the memory it needs is the
   largest file and not the whole pack. A pack counts only after every file matched
   its SHA-256 and was stored; until then the pack before it stays in use.

   The SHA-256 values travel inside the same file. They find damage; they cannot
   tell who made the file, and the scripts in it run with the full rights of the
   app. The check code (a digest of the header, hence of every file) is for that:
   the Mac prints it, the Library shows it without its last four characters, and
   the user types those from the Mac. */
window.PGRE = window.PGRE || {};

PGRE.pwa = (function () {
  var loopback = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  var here = location.protocol === 'https:' ||
    (location.protocol === 'http:' && loopback && location.pathname.indexOf('/Life-Studio/') === 0);
  if (!here || !navigator.serviceWorker || !window.caches || !(window.crypto && crypto.subtle)) return { enabled: false };

  var BASE = new URL('./', location.href);
  var PREFIX = 'life-studio-pwa:' + BASE.pathname + ':';   // sw.js uses the same
  var META = PREFIX + 'meta';
  var PACK_KEY = BASE.href + '__life-studio/pack';
  var PACK_LIST_KEY = BASE.href + '__life-studio/pack-caches';
  var MARKER = 'life-studio-pack-v1';                      // localStorage: a pack was installed here
  var CHECK_EVERY = 10 * 60000;
  var CHECK_LIMIT = 30000;                                 // checkForUpdate waits no longer

  var MAGIC = 'LSPACK1\n';
  var FRONT = MAGIC.length + 11;                           // + ten digits + newline
  var MAX_HEADER = 2 * 1048576, MAX_FILE = 16 * 1048576, MAX_PACK = 256 * 1048576, MAX_FILES = 5000;
  var ALLOWED = /^content\/(?:bank\/[\w-][\w.-]*\.js|(?:book-assets|ets-assets|card-assets)\/[\w-][\w.-]*\.(?:png|jpe?g|svg|gif|webp))$/;
  var TYPES = { js: 'text/javascript; charset=utf-8', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    svg: 'image/svg+xml', gif: 'image/gif', webp: 'image/webp' };

  var registration = null, lastCheck = 0, readyToast = null, readyPutOff = false;
  var kept = 'unknown';    // has the system promised to keep this app's data?
  var installedApp = navigator.standalone === true ||
    !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches);

  function noop() {}

  /* ——— the service worker ——— */

  function register() {
    return navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' }).then(function (reg) {
      registration = reg;
      reg.onupdatefound = function () {
        var fresh = reg.installing;
        if (fresh) fresh.onstatechange = function () { if (fresh.state === 'installed' && reg.active) showReady(); };
      };
    }).catch(noop);
  }

  function worker() {
    return navigator.serviceWorker.controller || (registration && registration.active) || null;
  }

  function ask(message, limit) {
    var w = worker();
    if (!w) return Promise.resolve({});
    return new Promise(function (resolve) {
      var ch = new MessageChannel();
      ch.port1.onmessage = function (e) { resolve(e.data || {}); };
      setTimeout(function () { resolve({}); }, limit || 8000);
      w.postMessage(message, [ch.port2]);
    });
  }

  // Ask the site now whether a newer build is out, and wait for the answer. 'none':
  // the look finished, found no newer build, and this page runs the build in use;
  // 'ready': an update waits; 'barred': the site serves the build that this device
  // took back because it did not start (a newer build all the same; the Library page
  // can offer it again); 'unknown': no answer within the time limit, the look failed,
  // or this page is not the build in use (another tab started an update, or the copy
  // was made anew): a new start of the app helps. Only 'none' means "no newer build".
  // Sync asks before it offers to overwrite a version whose writer it cannot read
  // (js/sync.js).
  function checkForUpdate() {
    return ask({ type: 'check' }, CHECK_LIMIT).then(function (out) {
      if (out.result === 'ready') return 'ready';
      if (out.result === 'barred') return 'barred';
      if (out.result !== 'same') return 'unknown';
      // 'same' also when an update waits already: the site is the waiting version.
      return ask({ type: 'status' }).then(function (s) {
        if (s.ready || (registration && registration.waiting)) return 'ready';
        var page = document.querySelector('meta[name="life-studio-version"]');    // written by sw.js
        return page && s.version && page.content === s.version ? 'none' : 'unknown';
      });
    }).catch(function () { return 'unknown'; });
  }

  // A start looks for a new deploy by itself (sw.js); this is for an app that stays open.
  function lookForUpdate() {
    if (Date.now() - lastCheck < CHECK_EVERY) return;
    lastCheck = Date.now();
    register().then(function () {
      if (registration && registration.active) {
        registration.update().catch(noop);
        ask({ type: 'check' });
      }
    });
  }

  /* ——— "Update ready": never a reload that the user did not ask for ——— */

  // A control over the answer buttons would be in the way, so it waits for another page.
  function studying() {
    return document.body.classList.contains('exam-fullscreen') ||
      /^#\/(?:practice|exam|mistakes|formulas|focus|concepts|build)\b/.test(location.hash);
  }

  function placeReady() {
    if (readyToast) readyToast.style.display = studying() ? 'none' : '';
  }

  function showReady() {
    if (readyPutOff || (readyToast && readyToast.isConnected)) return;
    readyToast = PGRE.toast('<strong>Update ready.</strong> Your progress stays as it is.' +
      '<span style="display:flex;gap:8px;margin-top:8px">' +
      '<button type="button" class="btn btn-sm" id="pwa-update" style="background:var(--bg);color:var(--ink)">Update now</button>' +
      '<button type="button" class="btn btn-sm" id="pwa-later" style="background:none;color:inherit;border-color:currentColor">Later</button></span>',
      'info', true);
    if (!readyToast) return;
    readyToast.id = 'pwa-ready';
    readyToast.addEventListener('click', function () { readyPutOff = true; });   // PGRE.toast closes it
    readyToast.querySelector('#pwa-update').addEventListener('click', applyUpdate);
    placeReady();
  }

  function applyUpdate() {
    return ask({ type: 'apply' }).then(function (out) {
      var waiting = registration && registration.waiting;
      if (!waiting) return out.applied;
      return new Promise(function (resolve) {
        navigator.serviceWorker.addEventListener('controllerchange', function () { resolve(true); });
        setTimeout(function () { resolve(true); }, 4000);
        waiting.postMessage({ type: 'take-over' });
      });
    }).then(function (done) {
      if (done) location.reload();
      else PGRE.toast('The update could not be used. The app keeps its present version.', 'error');
    });
  }

  /* ——— the content pack ——— */

  function readMeta(key) {
    return caches.open(META).then(function (c) { return c.match(key); })
      .then(function (r) { return r ? r.json() : null; });
  }

  function writeMeta(key, value) {
    return caches.open(META).then(function (c) {
      return c.put(key, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }));
    });
  }

  function sha256(buf) {
    return crypto.subtle.digest('SHA-256', buf).then(function (sum) {
      return Array.prototype.map.call(new Uint8Array(sum), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    });
  }

  // An error whose text is written for the user.
  function refusal(text) { var e = new Error(text); e.plain = true; return e; }
  var INCOMPLETE = 'The file is incomplete. Copy it to this device again.';
  var NO_LIST = 'The list of contents in this file cannot be read.';

  function read(file, from, to) {
    return file.slice(from, to).arrayBuffer().catch(function () {
      throw refusal('The file could not be read. Copy it to this device again.');
    });
  }

  // The header of a pack file, with every check that does not need the bodies.
  function inspect(file) {
    var start;
    return read(file, 0, FRONT).then(function (buf) {
      var text = new TextDecoder().decode(buf);
      if (text.slice(0, MAGIC.length) !== MAGIC || !/^\d{10}\n$/.test(text.slice(MAGIC.length))) {
        throw refusal('This is not a Life Studio content file.');
      }
      var length = Number(text.slice(MAGIC.length, FRONT - 1));
      start = FRONT + length;
      if (!length || length > MAX_HEADER || file.size > MAX_PACK) throw refusal('The file is too large for a content file.');
      if (start > file.size) throw refusal(INCOMPLETE);
      return read(file, FRONT, start);
    }).then(function (buf) {
      var head = null;
      try { head = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)); } catch (e) { /* refused below */ }
      if (!head || head.format !== 1 || !Array.isArray(head.files) || !head.files.length ||
          head.files.length > MAX_FILES || typeof head.created !== 'string' ||
          !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(head.created) || isNaN(Date.parse(head.created))) {
        throw refusal(NO_LIST);
      }
      var at = start, seen = Object.create(null);
      var files = head.files.map(function (f) {
        if (!f || typeof f.path !== 'string' || !ALLOWED.test(f.path) || seen[f.path]) {
          throw refusal('The file contains an entry that does not belong in a content file.');
        }
        if (typeof f.size !== 'number' || Math.floor(f.size) !== f.size || f.size < 1 || f.size > MAX_FILE ||
            typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) {
          throw refusal(NO_LIST);
        }
        seen[f.path] = true;
        at += f.size;
        return { path: f.path, sha256: f.sha256, from: at - f.size, to: at };
      });
      if (at > file.size) throw refusal(INCOMPLETE);
      if (at < file.size) throw refusal('The file has extra data at its end.');
      return sha256(buf).then(function (sum) {
        return { code: sum.slice(0, 20).toUpperCase().match(/.{4}/g).join('-'),
          created: head.created, files: files, bytes: file.size };
      });
    });
  }

  // One change of the pack at a time, across tabs too.
  function alone(job) {
    if (!navigator.locks) return job();
    return navigator.locks.request(PREFIX + 'pack', { ifAvailable: true }, function (lock) {
      if (!lock) throw refusal('Another tab is changing the content file. Try again in a moment.');
      return job();
    });
  }

  // Delete the pack caches of our own list, except `keep`.
  function tidy(keep) {
    return readMeta(PACK_LIST_KEY).then(function (list) {
      return Promise.all((list || []).filter(function (n) { return n !== keep; })
        .map(function (n) { return caches.delete(n); }));
    }).then(function () { return writeMeta(PACK_LIST_KEY, keep ? [keep] : []); });
  }

  function save(cache, file, item) {
    return read(file, item.from, item.to).then(function (buf) {
      if (buf.byteLength !== item.to - item.from) throw refusal(INCOMPLETE);
      return sha256(buf).then(function (sum) {
        if (sum !== item.sha256) throw refusal('A part of the file is damaged. Copy it to this device again.');
        var ext = /\.(\w+)$/.exec(item.path)[1];
        var headers = { 'content-type': TYPES[ext], 'x-content-type-options': 'nosniff' };
        // An SVG opened as a page of its own must not run as a page of this site.
        if (ext === 'svg') headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
        return cache.put(BASE.href + item.path, new Response(buf, { headers: headers }));
      });
    });
  }

  // code: the one the user saw and completed; the file must still be that file.
  function importPack(file, code, progress) {
    return alone(function () {
      var name = PREFIX + 'pack:' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      var old = null, oldKnown = false, head = null;
      return readMeta(PACK_KEY).then(function (rec) {
        old = rec && rec.cache;
        oldKnown = true;
        return tidy(old);                        // leftovers of an import that was cut off
      }).then(function () { return inspect(file); }).then(function (h) {
        if (h.code !== code) throw refusal('The file changed after it was checked. Choose it again.');
        head = h;
        return writeMeta(PACK_LIST_KEY, old ? [old, name] : [name]);
      }).then(function () { return caches.open(name); }).then(function (cache) {
        return head.files.reduce(function (p, item, i) {
          return p.then(function () {
            if (progress) progress(i + 1, head.files.length);
            return save(cache, file, item);
          });
        }, Promise.resolve()).then(function () { return cache.keys(); });
      }).then(function (keys) {
        if (keys.length !== head.files.length) throw refusal('The device did not store every part of the file.');
        // The switch is this one record: before it the old pack is in use, after it the new one.
        return writeMeta(PACK_KEY, { cache: name, code: head.code, created: head.created, files: head.files.length,
          bytes: head.bytes, imported: new Date().toISOString(), off: false });
      }).then(function () {
        try { localStorage.setItem(MARKER, JSON.stringify({ created: head.created })); } catch (e) { /* only a reminder */ }
        return tidy(name).catch(noop);
      }, function (err) {
        return (oldKnown ? tidy(old).catch(noop) : Promise.resolve()).then(function () {
          if (err && err.plain) throw err;
          throw refusal(err && err.name === 'QuotaExceededError'
            ? 'There is not enough free space on this device.'
            : 'The import stopped: ' + String(err && err.message || err) + '.');
        });
      });
    });
  }

  function forgetPack() { try { localStorage.removeItem(MARKER); } catch (e) { /* only a reminder */ } }

  // A program in the file could have changed the stored files of the app, so they are
  // downloaded again (see replace() in sw.js). True when the site answered.
  function removePack() {
    return alone(function () {
      return caches.open(META).then(function (c) { return c.delete(PACK_KEY); })
        .then(function () { forgetPack(); return tidy(null); });
    }).then(renewApp);
  }

  function renewApp() {
    return ask({ type: 'replace' }, 20000).then(function (out) {
      if (out.replaced && readyToast) readyToast.remove();      // the waiting update is gone too
      return !!out.replaced;
    });
  }

  // Turn on again a pack that sw.js turned off.
  function usePack() {
    return alone(function () {
      return readMeta(PACK_KEY).then(function (rec) {
        if (!rec) return;
        rec.off = false;
        return writeMeta(PACK_KEY, rec);
      });
    });
  }

  // What is installed. lost: a pack was installed here and the system removed it,
  // or a part of it.
  function packState() {
    var marker = false;
    try { marker = !!localStorage.getItem(MARKER); } catch (e) { /* only a reminder */ }
    return readMeta(PACK_KEY).catch(function () { return null; }).then(function (rec) {
      if (!rec) return { pack: null, lost: marker };
      return caches.has(rec.cache).then(function (has) {
        return has ? caches.open(rec.cache).then(function (c) { return c.keys(); }) : [];
      }).catch(function () { return []; }).then(function (keys) {
        return keys.length >= rec.files ? { pack: rec, lost: false } : { pack: null, lost: true };
      });
    });
  }

  /* ——— start ——— */

  // WebKit decides by itself (being on the Home Screen helps); a refusal is normal.
  function askToKeepData() {
    if (!navigator.storage || !navigator.storage.persisted) return Promise.resolve();
    return navigator.storage.persisted().then(function (yes) {
      return yes || !installedApp || !navigator.storage.persist ? yes : navigator.storage.persist();
    }).then(function (yes) { kept = yes ? 'yes' : 'no'; }).catch(noop);
  }
  var keptKnown = askToKeepData();

  // PGRE.boot has run by the load event. Tell the worker whether the app started.
  // A good start is reported a second later: a page that a script reloads or leaves
  // at the end of its start is gone by then, and has not started.
  function reportStart() {
    if (!navigator.serviceWorker.controller) return Promise.resolve();
    var view = document.getElementById('view');
    var ok = !!(PGRE.store && PGRE.store.state && view && view.firstElementChild);
    var meta = document.querySelector('meta[name="life-studio-version"]');    // written by sw.js
    return new Promise(function (resolve) { setTimeout(resolve, ok ? 1000 : 0); }).then(function () {
      return ask({ type: 'booted', ok: ok, version: meta ? meta.content : '' });
    }).then(function (out) {
      if (!out.reload) return;
      location.reload();                // the app did not start, so nothing is lost
      return new Promise(noop);         // nothing more on this page
    });
  }

  // Keep the public images of the student's own cards for offline use.
  function saveCardImages() {
    var w = worker(), cards = PGRE.store && PGRE.store.state && PGRE.store.state.userCards;
    if (!w || !cards) return;
    var found = JSON.stringify(cards).match(/content\/card-assets\/[\w.-]+\.(?:png|jpe?g|svg|gif|webp)/gi) || [];
    var paths = found.filter(function (p, i) { return found.indexOf(p) === i; });
    if (paths.length) w.postMessage({ type: 'warm', paths: paths });
  }

  window.addEventListener('load', function () {
    setTimeout(function () {
      lastCheck = Date.now();
      reportStart().then(register).then(function () {
        navigator.serviceWorker.ready.then(saveCardImages);
        return ask({ type: 'status' });
      }).then(function (s) {
        if (s.undone) {
          PGRE.toast('The update did not finish starting, so the app returned to the version before it. Your progress is not affected. ' +
            'The Library page can offer the update again.', 'info', true);
        }
        if (s.ready || (registration && registration.waiting)) showReady();
        return packState();
      }).then(function (s) {
        if (s.lost) {
          PGRE.toast('The question bank is no longer on this device: the system removed the saved content file. ' +
            'Your progress is not affected. <a href="#/library" style="color:inherit;text-decoration:underline">Open Library to import it again</a>', 'info', true);
        } else if (s.pack && s.pack.off) {
          PGRE.toast('The question bank is switched off, so that the app can start. Your progress is not affected. ' +
            '<a href="#/library" style="color:inherit;text-decoration:underline">Open Library to change this</a>', 'info', true);
        }
      });
    }, 0);
  });

  navigator.serviceWorker.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'life-studio-update-ready') { readyPutOff = false; showReady(); }
  });
  window.addEventListener('hashchange', placeReady);
  window.addEventListener('online', lookForUpdate);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') { lookForUpdate(); saveCardImages(); }
  });

  return {
    enabled: true,
    installedApp: installedApp,
    inspect: inspect,
    importPack: importPack,
    removePack: removePack,
    renewApp: renewApp,
    usePack: usePack,
    unbar: function () { return ask({ type: 'unbar' }); },
    forgetPack: forgetPack,
    applyUpdate: applyUpdate,
    checkForUpdate: checkForUpdate,
    // Everything the Library page shows.
    info: function () {
      return Promise.all([packState(), ask({ type: 'status' }), keptKnown]).then(function (got) {
        return { pack: got[0].pack, lost: got[0].lost, app: got[1].installed || null, kept: kept, barred: !!got[1].barred,
          updateReady: !!got[1].ready || !!(registration && registration.waiting) };
      });
    }
  };
})();
