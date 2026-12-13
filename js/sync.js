/* Sync between the user's own devices (Settings > Data > Sync between devices).

   A private GitHub repository is a dumb, versioned store ("the hub"). Version N
   is one commit without parents that holds one file, state.json, and the branch
   v/<N> points to it. Creating the branch v/<N+1> is the compare-and-swap: only
   one device can do it, the other one pulls, merges and tries again. The file
   is plain JSON text: whoever can read the repository can read the study data.
   A version of a build before format 2 holds state.b64 instead (gzip, then
   AES-256-GCM with a key only the paired devices have). It is still read, never
   written. The name differs on purpose: a build that knows only state.b64 finds
   no file in a newest version that is plain, so it waits, sends nothing and
   offers no way out. (A device that agreed on a plain version and then goes
   back to such a build sends sealed versions again; they are read.)

   The merge itself is js/sync-merge.js. What this device last agreed on with
   the hub is store.state._sync, inside the state, so that the study data and
   the agreement reach the disk in one write:
     { v, dev, n, seen, gen, ops, base }   agreed on version n
     + pending { op, n, gen, sha, base, ops }   a push whose answer is not in yet
     + taken: true                         took the synced data whole (join, new
                                           start) and has not pushed since
     { v, dev, n, seen, gen, paused: 'wipe' }   wiped or restored here: the user decides
     { ..., seed: true }                   starts the hub with this device's data
   No _sync: this device has not joined yet. It never pushes before it has.

   Nothing here runs, and no request is made, unless a device was connected. */
window.PGRE = window.PGRE || {};

PGRE.sync = (function () {
  'use strict';

  var M = PGRE.syncMerge;

  var CFG_KEY = 'life-studio-sync-config-v1';   // which repository; no secret
  var LAST_KEY = 'life-studio-sync-last-v1';    // { id, seen, at, pushed }
  var LEASE_KEY = 'life-studio-sync-lease-v1';  // only where Web Locks do not work
  var DB_NAME = 'life-studio-sync';             // IndexedDB: keys, safety copies
  var LOCK = 'life-studio-sync';
  var KEEP_VERSIONS = 30, KEEP_COPIES = 3, MAX_TRIES = 6;
  var MAX_UNPACKED = 20 * 1024 * 1024, MAX_PACKED = 30 * 1024 * 1024;

  // Milliseconds. A test sets window.__LS_SYNC_TIMING before the scripts load.
  var T = { debounce: 20000, maxWait: 120000, minPush: 60000, hidePush: 10000,
            poll: 60000, retry: 2000, timeout: 60000, upload: 180000, lease: 30000, calm: 600000, update: 45000 };
  Object.keys(window.__LS_SYNC_TIMING || {}).forEach(function (k) { T[k] = window.__LS_SYNC_TIMING[k]; });

  var cfg;                     // undefined: not read yet; null: not connected
  var sec = null;              // { key, canShow, token } of cfg
  var started = false, quiet = false;
  var stopped = null;          // automatic sync stands still: { code, text }
  var problem = '';            // plain words about a passing problem
  var notBefore = 0, hardWait = false, fails = 0, failingSince = 0, lostUploads = 0;
  var dirtySince = 0, lastChange = 0, cleanRev = -1, lastPoll = 0;
  var timer = null, autoRun = null, autoOpts = {}, working = '';
  var listCache = null;        // { etag, versions }
  var pulled = null;           // the newest version read: { n, sha, env }
  var unreadable = null;       // the newest version, which does not open here: { n, sha, e }
  var refused = null;          // the newest version, which opened but this build cannot use: { n, sha, format } (writerFormat)
  var maxGen = 0;              // the highest generation of a version that opened here
  // 'decrypt': a version that does not open with the key of this device
  // (damaged, of another pairing, or sealed by a build that seals another way).
  // It is not read again in this page, sync looks by itself for a newer one,
  // and Settings offers this device's data everywhere.
  // 'unusable': a version this build cannot use (it opened, but what is in it
  // is refused; or the file is too large): perhaps written by a newer or an
  // older build. Every round reads it again, and sync looks by itself for a
  // newer one. A version that names a newer data format is one too, even
  // where its checks pass (unseal). Settings offers this device's data
  // everywhere only where the writer is not newer (overUnusable): never over a
  // version that names a newer data format; over an older one only behind a
  // warning; without an envelope to read, only where the offline layer found
  // no newer build of Life Studio (newestBuild).
  var UNREADABLE = { decrypt: 1 };
  var LOOK = { decrypt: 1, unusable: 1 };
  var offer = null;            // not joined: what the hub holds (pulled, or { n: 0 })
  var deferred = false;        // a new start waits until the student leaves the task
  var adrift = false;          // joins again, because its last push is not in the synced data
  var listeners = [];

  function noop() {}
  function now() { return Date.now(); }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
  function delay(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }

  /* kind 'wait': try again later. kind 'stop': nothing automatic any more until
     the user acts. kind 'again': start the round again now. */
  function fault(kind, code, text, wait) {
    var e = new Error(text || code);
    e.sync = kind;
    e.code = code;
    e.wait = wait || 0;
    return e;
  }
  function stop(code, text) { return fault('stop', code, text); }
  function wait(code, text, ms) { return fault('wait', code, text, ms); }
  function again() { return fault('again', 'again', 'Another device or tab was faster. Sync tries again by itself.'); }
  function odd() { return wait('server', 'GitHub gave an unexpected answer. Sync tries again by itself.'); }

  /* ——— Bytes ——— */

  function randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }
  function randomId() { return toB64(randomBytes(12)).replace(/\+/g, '-').replace(/\//g, '_'); }
  function toB64(bytes) {
    var out = '', i;
    for (i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }
  function fromB64(text) {
    var bin = atob(text), out = new Uint8Array(bin.length), i;
    for (i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function toUrl64(bytes) { return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function fromUrl64(text) { return fromB64(text.replace(/-/g, '+').replace(/_/g, '/')); }
  function utf8(text) { return new TextEncoder().encode(text); }

  /* A small file can unpack to gigabytes: stop reading at the cap. */
  function gunzip(bytes) {
    var reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    var parts = [], size = 0;
    function next() {
      return reader.read().then(function (r) {
        if (r.done) return new Blob(parts).text();
        size += r.value.length;
        if (size > MAX_UNPACKED) {
          reader.cancel().catch(noop);
          throw unusable('The synced data is larger than this app accepts (20 MB).', true);
        }
        parts.push(r.value);
        return next();
      });
    }
    return next();
  }

  /* Sealed files only: the version number is bound to the ciphertext, so an
     old file put back under a new number does not open. In a plain file the
     number inside the envelope says so (checkEnvelope). */
  function bound(n) { return utf8('life-studio-sync:v1:' + n); }

  /* file: { plain, bytes } (fetchFile). A plain file needs no key. Of a sealed
     one, only a failure of AES-GCM itself says that the bytes do not open with
     this key. Past it the version opened, and a failure says that this build
     cannot use what is in it: written by a newer or an older build, perhaps. */
  function unseal(file, n, key) {
    var bytes = file.bytes;
    if (file.plain) return readEnvelope(Promise.resolve().then(function () { return plainText(bytes); }), n);
    var broken = 'The synced data could not be opened with the key of this device: it was damaged or changed, ' +
      'or it belongs to another pairing. Nothing was changed on this device.';
    if (bytes.length < 29) return Promise.reject(stop('decrypt', broken));
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: bound(n) },
      key, bytes.subarray(12)).then(function (packed) {
      return readEnvelope(gunzip(new Uint8Array(packed)), n);
    }, function () {
      throw stop('decrypt', broken);
    });
  }
  function plainText(bytes) {
    if (bytes.length > MAX_UNPACKED) throw unusable('The synced data is larger than this app accepts (20 MB).', true);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  /* reading: a promise of the text. */
  function readEnvelope(reading, n) {
    return reading.then(function (text) {
      return JSON.parse(text);
    }).catch(function (e) {
      throw e && e.sync ? e : unusable('The synced data is not a study state this app can use (it cannot be unpacked or read).', true);
    }).then(function (env) {
      // A version that names a newer data format: its rules may not be the
      // rules of this build, even where its checks pass. This build takes
      // nothing in and sends nothing until it is updated.
      var format = writerFormat(env);
      if (format !== null && format > M.FORMAT) throw newer(format);
      try { checkEnvelope(env, n); } catch (e) { e.format = format; throw e; }
      return env;
    });
  }
  function unusable(first, opened) {
    return stop('unusable', first + (opened ? ' It was opened, but this version of Life Studio ' +
      'cannot use what is in it.' : '') + ' It may come from a newer or an older version of Life Studio: updating ' +
      'Life Studio on this device and on your other devices may help. Nothing was changed on this device.');
  }

  function newer(format) {
    var e = stop('unusable', 'A newer version of Life Studio wrote the synced data. This version takes nothing in and ' +
      'sends nothing until it is updated: update Life Studio on this device. Nothing was changed on this device.');
    e.format = format;
    return e;
  }

  /* The data format of the build that wrote a version it opened (FORMAT in
     js/sync-merge.js): 0 when the envelope names none (a build from before the
     field), Infinity when it names none that this build can compare or the
     envelope is not of this layout (a newer build), null when the content is
     no envelope at all. Read on every version that opens. */
  function writerFormat(env) {
    if (!M.isObj(env)) return null;
    if (env.v !== 1) return Infinity;
    if (!M.own(env, 'format')) return 0;
    var f = env.format;
    return typeof f === 'number' && f >= 0 && Math.floor(f) === f ? f : Infinity;
  }

  function checkEnvelope(env, n) {
    var bad = !M.isObj(env) || env.v !== 1 ? 'format' : null;
    if (!bad && (env.n !== n || !(env.gen >= 1) || Math.floor(env.gen) !== env.gen)) bad = 'version';
    if (!bad && (!M.isObj(env.lastOps) || Object.keys(env.lastOps).some(function (k) {
      return k === '__proto__' || k === 'constructor' || k === 'prototype' || typeof env.lastOps[k] !== 'string';
    }))) bad = 'lastOps';
    if (!bad) bad = M.validate(env.state);
    if (bad) throw unusable('The synced data is not a study state this app can use (' + bad + ').', true);
  }

  /* ——— IndexedDB: the keys and the safety copies ——— */

  var dbOpen = null;
  function db() {
    if (dbOpen) return dbOpen;
    dbOpen = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        req.result.createObjectStore('copies', { keyPath: 'id', autoIncrement: true });
        req.result.createObjectStore('secrets', { keyPath: 'id' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = req.onblocked = function () { reject(new Error('IndexedDB is not available')); };
    }).catch(function (e) { dbOpen = null; throw e; });
    return dbOpen;
  }
  function inDb(store, mode, work, second) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var tx = d.transaction(store, mode), req = work(tx.objectStore(store));
        tx.oncomplete = function () { resolve(req ? req.result : undefined); };
        tx.onerror = tx.onabort = function () { reject(tx.error || new Error('IndexedDB write failed')); };
      });
    }).catch(function (e) {
      if (second) throw e;
      dbOpen = null;   // iOS drops the connection of an app that was put away: open it again
      return inDb(store, mode, work, true);
    });
  }

  /* The state data key and the access key must not lie in localStorage: every
     page under the same github.io account shares it. The data key is a
     CryptoKey that only the device which created it may export (for Show
     pairing code). The access key is stored encrypted with a key that nobody
     can export. A script of the same origin can still use both, and so decrypt
     the access key: this keeps plain text out of the storage, no more. */
  function keepSecrets(id, rawKey, canShow, token) {
    return Promise.all([
      crypto.subtle.importKey('raw', rawKey, 'AES-GCM', canShow, ['encrypt', 'decrypt']),
      lockToken(token)
    ]).then(function (got) {
      return inDb('secrets', 'readwrite', function (s) {
        return s.put({ id: id, key: got[0], canShow: canShow, lock: got[1].lock, iv: got[1].iv, token: got[1].token });
      });
    });
  }
  function lockToken(token) {
    return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(function (lock) {
      var iv = randomBytes(12);
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, lock, utf8(token)).then(function (ct) {
        return { lock: lock, iv: iv, token: ct };
      });
    });
  }
  function readSecrets(id) {
    return inDb('secrets', 'readonly', function (s) { return s.get(id); }).then(function (rec) {
      if (!rec) return null;
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, rec.lock, rec.token).then(function (plain) {
        return { key: rec.key, canShow: rec.canShow, token: new TextDecoder().decode(plain), rec: rec };
      });
    });
  }

  /* Full text of the state before this device gave it up. Kept are the
     newest three, the newest copy that holds work of this device the hub does
     not have (`own`), and the copy with the most study data (summary: answers
     and reviews, then xp, then the newer), at most five: a run of new starts
     with little or no data, from another device or from anyone who can
     write to the repository, can so never push out the last copy of real data. A copy
     equal to the newest one is not stored again. The numbers are in the
     summary, made with the copy, so keeping never reads an old text.
     `mine`: kept as own work whatever ownWork says (see takeOver). */
  function safetyCopy(why, mine) {
    var st = PGRE.store.state;
    var rec = { at: new Date().toISOString(), why: why, summary: summary(st), own: !!mine || ownWork(st),
      text: JSON.stringify(PGRE.store.withoutSync(st)) };
    return inDb('copies', 'readonly', function (s) { return s.getAll(); }).then(function (all) {
      var newest = all.length ? all[all.length - 1] : null;
      if (newest && newest.text === rec.text) {
        if (!rec.own || newest.own !== false) return all;
        newest.own = true;
        return inDb('copies', 'readwrite', function (s) { return s.put(newest); }).then(function () { return all; });
      }
      return inDb('copies', 'readwrite', function (s) { return s.add(rec); }).then(function (id) {
        rec.id = id;
        return all.concat([rec]);
      });
    }).then(function (all) {
      var keep = keptCopies(all);
      return Promise.all(all.filter(function (c) { return !keep[c.id]; }).map(function (c) {
        return inDb('copies', 'readwrite', function (s) { return s.delete(c.id); });
      }));
    }).catch(function () {
      throw stop('copy', 'A safety copy could not be stored on this device, so nothing was changed.');
    });
  }
  /* Study work of this device the hub does not have: its numbers or records
     differ from what it last agreed on, or it never agreed on anything (never
     synced, or paused after a wipe). Not the whole synced part: right after
     taking new data the app fills in settings, one-shot markers and today's
     card list, and every copy would count as own work. */
  var STUDY_NUMBERS = ['xp', 'q', 't', 'd', 'ts', 'm', 'rm'];
  var STUDY_RECORDS = ['attempts', 'sessions', 'exams', 'cards', 'notes', 'cardNotes', 'bookmarks', 'userCards',
    'formulaSuspended', 'mistakes', 'plan', 'achievements'];
  function ownWork(st) {
    var b = st && M.isObj(st._sync) ? st._sync.base : null;
    if (!M.isObj(b) || !M.isObj(b.f)) return true;
    var x = M.extractBase(st, true);
    function bag(fps) { return (String(fps || '').match(/[\s\S]{8}/g) || []).sort().join(''); }
    return STUDY_NUMBERS.some(function (k) { return M.canon(x[k]) !== M.canon(b[k]); }) ||
      STUDY_RECORDS.some(function (k) { return bag(x.f[k]) !== bag(b.f[k]); });
  }
  /* ids -> 1 of the copies to keep. A copy from before `own` counts as own. */
  function keptCopies(all) {
    var list = all.slice().sort(function (a, b) { return a.id - b.id; }), keep = {}, mine = null, rich = null;
    function size(c) { var s = M.isObj(c.summary) ? c.summary : {}; return [num(s.answers) + num(s.reviews), num(s.xp)]; }
    list.slice(-KEEP_COPIES).forEach(function (c) { keep[c.id] = 1; });
    list.forEach(function (c) {
      if (c.own !== false) mine = c;
      var a = size(c), b = rich ? size(rich) : null;
      if (!b || a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1])) rich = c;
    });
    if (mine) keep[mine.id] = 1;
    if (rich) keep[rich.id] = 1;
    return keep;
  }
  function safetyCopies() {
    if (!config() && !localStorage.getItem(LAST_KEY)) return Promise.resolve([]);
    return inDb('copies', 'readonly', function (s) { return s.getAll(); }).then(function (all) {
      return all.reverse().map(function (c) { return { id: c.id, at: c.at, why: c.why, summary: c.summary }; });
    }).catch(function () { return []; });
  }
  /* A restore like any other: on a connected device sync pauses and asks. */
  function restoreSafetyCopy(id) {
    return inDb('copies', 'readonly', function (s) { return s.get(id); }).then(function (rec) {
      if (!rec) throw new Error('This safety copy is gone.');
      return safetyCopy('before a safety copy was restored').then(function () {
        PGRE.store.importJSON(rec.text);
        if (PGRE.store._persistFailed) throw new Error('The restored copy could not be saved.');
        emit();
      });
    });
  }

  /* ——— What this device is connected to ——— */

  function readJSON(key) {
    try { return JSON.parse(localStorage.getItem(key)) || null; } catch (e) { return null; }
  }
  function config() {
    if (!cfg) {   // also after "not connected": another tab may have connected
      cfg = readJSON(CFG_KEY);
      if (!cfg || cfg.v !== 1 || !cfg.id || !cfg.owner || !cfg.repo) cfg = null;
    }
    return cfg;
  }
  /* For store.save(): asks the disk, because a tab can be behind. */
  function owns(s) {
    var c = readJSON(CFG_KEY);
    return !!c && !!s && s.dev === c.id;
  }
  function meta() {
    var s = PGRE.store.state && PGRE.store.state._sync;
    return config() && s && s.dev === cfg.id ? s : null;
  }
  function joined(s) { return !!(s && s.base && !s.paused); }

  function last() {
    var l = readJSON(LAST_KEY);
    return l && config() && l.id === cfg.id ? l : { id: config() ? cfg.id : '', seen: 0, at: 0, pushed: 0 };
  }
  function setLast(patch) {
    var l = last();
    Object.keys(patch).forEach(function (k) { l[k] = patch[k]; });
    try { localStorage.setItem(LAST_KEY, JSON.stringify(l)); } catch (e) { /* only a hint */ }
  }

  /* ——— The hub: GitHub's REST interface ——— */

  /* Every request carries the access key. Another address than GitHub's is for
     tests, and counts only on this computer. */
  function base() {
    var u = null;
    try { u = new URL(window.__LS_SYNC_API); } catch (e) { /* none, or not an address */ }
    return u && /^https?:$/.test(u.protocol) && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
      ? u.origin : 'https://api.github.com';
  }

  function call(method, path, opts) {
    opts = opts || {};
    var where = opts.where || cfg, token = opts.token || (sec && sec.token);
    var ctl = new AbortController();
    var alarm = setTimeout(function () { ctl.abort(); }, opts.timeout || T.timeout);
    var headers = { 'Authorization': 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28',
      'Accept': opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' };
    if (opts.body) headers['Content-Type'] = 'application/json';
    if (opts.etag) headers['If-None-Match'] = opts.etag;
    var url = base() + '/repos/' + encodeURIComponent(where.owner) + '/' + encodeURIComponent(where.repo) + path;
    var offline = wait('network', 'GitHub could not be reached. Your study data is safe on this device; ' +
      'sync tries again by itself.');
    return fetch(url, { method: method, headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: ctl.signal
    }).then(function (res) {
      if (res.status === 200 && opts.raw) {
        if (num(+res.headers.get('Content-Length')) > MAX_PACKED) {
          ctl.abort();   // every round asks again: do not fetch the rest each time
          throw unusable('The synced file is larger than this app accepts.');
        }
        return res.arrayBuffer().then(function (buf) { return { status: 200, bytes: new Uint8Array(buf) }; });
      }
      return res.text().then(function (body) {
        var data = null;
        try { data = body ? JSON.parse(body) : null; } catch (e) { data = null; }
        return { status: res.status, data: data, headers: res.headers };
      });
    }).then(function (r) {
      clearTimeout(alarm);
      return r;
    }, function (e) {
      clearTimeout(alarm);
      throw e && e.sync ? e : offline;
    }).then(function (r) {
      if (r.status < 400 || (opts.allow || []).indexOf(r.status) !== -1) return r;
      throw answerFault(r);
    });
  }

  function words(r) { return String((r.data && r.data.message) || ''); }
  function emptyRepo(r) { return /empty/i.test(words(r)); }
  function emptyFault() {
    return stop('empty-repo', 'The repository is empty. It must be created with a README file: on GitHub open the ' +
      'repository, add a README, then press Sync now.');
  }
  function answerFault(r) {
    var h = r.headers, after = h && parseFloat(h.get('Retry-After')), reset = h && parseFloat(h.get('X-RateLimit-Reset'));
    if (r.status === 401) {
      return stop('token', 'GitHub no longer accepts the access key of this device: it expired or was deleted. ' +
        'Create a new access key on GitHub, then press "Replace the access key" below and paste it. ' +
        'Your study data and the connection to your other devices stay as they are.');
    }
    if (r.status === 429 || r.status === 403) {
      // GitHub answers 403 both for "too many requests" and for "not allowed".
      var limited = after >= 0 || (h && h.get('X-RateLimit-Remaining') === '0') ||
        /rate limit|abuse|too many/i.test(words(r)) || r.status === 429;
      if (limited) {
        var ms = after >= 0 ? after * 1000
          : (h && h.get('X-RateLimit-Remaining') === '0' && reset > 0 ? reset * 1000 - now() : 60000);
        ms = Math.min(Math.max(ms, 1000), 3600000);
        return wait('rate', 'GitHub asked this device to wait. Sync goes on by itself at ' + clock(now() + ms) + '.', ms);
      }
      return stop('forbidden', 'The access key may not write to this repository. It needs the permission ' +
        '"Contents: Read and write" for it.');
    }
    if (r.status === 404) {
      return stop('missing', 'The repository was not found. Check its name, and that the access key may use it.');
    }
    if (r.status === 409 && emptyRepo(r)) return emptyFault();
    if (r.status >= 500 || r.status === 408) {
      return wait('server', 'GitHub has a problem at the moment. Your study data is safe on this device; ' +
        'sync tries again by itself.');
    }
    return stop('refused', 'GitHub refused the request (' + r.status + ').');
  }
  function clock(ms) {
    var d = new Date(ms), t = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString() + ' ' + t;
  }

  function refName(n) { return 'heads/v/' + ('000000000' + n).slice(-9); }

  /* Every version on the hub, oldest first: [{ n, sha }]. An unchanged list
     answers 304, which costs nothing. `fresh` asks without the memory. */
  function list(fresh, opts) {
    opts = opts || {};
    var versions = [], etag = null, pages = 0;
    function page(no) {
      return call('GET', '/git/matching-refs/heads/v/?per_page=100&page=' + no, {
        where: opts.where, token: opts.token,
        etag: no === 1 && !fresh && !opts.where && listCache ? listCache.etag : null
      }).then(function (r) {
        if (r.status === 304 && listCache) return listCache.versions;
        // Anything else than a list must not be read as "nothing there".
        if (r.status !== 200 || !Array.isArray(r.data)) throw odd();
        r.data.forEach(function (ref) {
          // GitHub names each branch and its commit with text. Anything else is
          // not its answer, and an object must never reach a regular expression:
          // turning it into text can run into an error of the browser.
          if (!M.isObj(ref) || typeof ref.ref !== 'string' || !M.isObj(ref.object) ||
              typeof ref.object.sha !== 'string') throw odd();
          var m = /^refs\/heads\/v\/(\d{9})$/.exec(ref.ref), sha = ref.object.sha;
          if (m && +m[1] > 0 && /^[0-9a-f]{40,64}$/.test(sha)) versions.push({ n: +m[1], sha: sha });
        });
        if (no === 1) etag = r.headers.get('ETag');
        if (/rel="next"/.test(r.headers.get('Link') || '') && ++pages < 50) { etag = null; return page(no + 1); }
        versions.sort(function (a, b) { return a.n - b.n; });
        if (!opts.where) listCache = etag ? { etag: etag, versions: versions } : null;
        return versions;
      });
    }
    return page(1);
  }
  function top(versions) { return versions.length ? versions[versions.length - 1] : { n: 0, sha: '' }; }

  /* The file of one version: state.json (plain), else state.b64 (sealed, from a
     build before format 2). opts: { where, token } while a device connects. */
  function fetchFile(version, opts) {
    function get(name) {
      return call('GET', '/contents/' + name + '?ref=' + version.sha,
        { raw: true, allow: [404], where: opts && opts.where, token: opts && opts.token }).then(function (r) {
        if (r.status !== 404 && !r.bytes) throw odd();
        return r.status === 404 ? null : { plain: name === 'state.json', bytes: r.bytes };
      });
    }
    return get('state.json').then(function (file) { return file || get('state.b64'); }).then(function (file) {
      if (!file) throw wait('gone', 'The newest synced version changed while it was read. Sync tries again by itself.');
      return file;
    });
  }

  /* Read, open and check one version. Changes nothing. A version that did
     not open with the key is not read again: the same commit holds the same
     bytes. One that opened but could not be used is read again: the build may
     be new since. `below`: a version below the newest one, which is not
     remembered as the one that does not open. */
  function pull(version, below) {
    if (pulled && pulled.n === version.n && pulled.sha === version.sha) return Promise.resolve(pulled);
    if (unreadable && unreadable.n === version.n && unreadable.sha === version.sha) return Promise.reject(unreadable.e);
    return fetchFile(version).then(function (file) {
      return unseal(file, version.n, sec.key);
    }).then(function (env) {
      pulled = { n: version.n, sha: version.sha, env: env };
      if (env.gen > maxGen) maxGen = env.gen;
      // Only a version that opened counts as seen: a damaged one that is taken
      // away again must not make every later list look old.
      if (version.n > last().seen) setLast({ seen: version.n });
      return pulled;
    }, function (e) {
      if (!below && e && e.sync === 'stop') {
        if (M.own(UNREADABLE, e.code)) unreadable = { n: version.n, sha: version.sha, e: e };
        else if (e.code === 'unusable') refused = { n: version.n, sha: version.sha, format: e.format === undefined ? null : e.format };
      }
      throw e;
    });
  }

  /* The file is plain text, so it goes only to a private repository. Asked
     before every upload, and again before the branch that makes an upload
     visible: a repository can be made public at any time. */
  function onlyPrivate() {
    return call('GET', '').then(function (r) {
      if (!M.isObj(r.data) || typeof r.data.private !== 'boolean') throw odd();
      if (!r.data.private) {
        throw stop('public', 'The repository is public: everybody can read the study data that is there already. ' +
          'No new version was published. Make it private on GitHub (Settings of the repository), then try again.');
      }
    });
  }

  /* File, tree, commit. Nobody sees them before a branch points to the commit. */
  function upload(bytes) {
    function sha(r) {
      if (r.status !== 201 || !r.data || !/^[0-9a-f]{40,64}$/.test(r.data.sha)) throw odd();
      return r.data.sha;
    }
    return call('POST', '/git/blobs', { timeout: T.upload, body: { content: toB64(bytes), encoding: 'base64' } }).then(function (r) {
      return call('POST', '/git/trees', { body: { tree: [{ path: 'state.json', mode: '100644', type: 'blob', sha: sha(r) }] } });
    }).then(function (r) {
      // A neutral name: without it GitHub writes the account's own into the commit.
      var who = { name: 'sync', email: 'sync@example.invalid' };
      return call('POST', '/git/commits', { body: { message: 'state', tree: sha(r), parents: [], author: who, committer: who } });
    }).then(sha);
  }

  /* Best effort, after a push whose result was seen in the list. */
  function prune(versions) {
    var old = versions.slice(0, -KEEP_VERSIONS).slice(0, 5);
    return old.reduce(function (chain, v) {
      return chain.then(function () { return call('DELETE', '/git/refs/' + refName(v.n), { allow: [404, 409, 422] }); });
    }, Promise.resolve()).catch(noop);
  }

  /* ——— The study data on this device ——— */

  /* Save first, then change memory: a save that fails leaves both as they
     were. Memory is changed in place, so a sitting or an answer row another
     part of the app holds stays the same object. */
  function commit(next, wholesale) {
    var store = PGRE.store, live = store.state, ok = false;
    if (wholesale) {   // other tabs must take it over, not merge it away
      next._epoch = store._maxEpoch() + 1;
    }
    store.state = next;
    quiet = true;
    try {
      store.migrate();
      store.normalizeRecallState();
      // A copy from a build before the review-log rule has `prev` on every
      // review row: too large for a phone (srs.slimReviewLog).
      if (PGRE.srs && PGRE.srs.slimReviewLog) PGRE.srs.slimReviewLog(store.state);
      // A refusal must not stop the student's own saves: the state on disk
      // is the one before, and it still fits.
      ok = store.save({ trial: true });
    } catch (e) { ok = false; }
    quiet = false;
    next = store.state;
    store.state = live;
    if (!ok) {
      throw stop('storage', 'This device has no room left to save the synced data. Nothing was changed.');
    }
    M.applyInPlace(live, next);
  }

  /* Change only `_sync`. */
  function setMeta(s) {
    var store = PGRE.store, had = store.state._sync;
    if (s) store.state._sync = s; else delete store.state._sync;
    quiet = true;
    var ok = store.save({ trial: true });
    quiet = false;
    if (ok) {
      // Another tab may have written in the same instant and won.
      if (!sameMeta(meta(), s)) throw again();
      return;
    }
    if (had) store.state._sync = had; else delete store.state._sync;
    throw stop('storage', 'This device has no room left to save. Sync stands still until there is room again.');
  }

  function sameMeta(a, b) {
    function key(s) { return s ? [s.dev, s.n, s.gen, s.paused, !!s.seed, s.pending && s.pending.op].join('|') : ''; }
    return key(a) === key(b);
  }
  /* The state may have changed while the round waited for an answer. */
  function unchanged(s) {
    PGRE.store.adoptDisk();
    if (!sameMeta(meta(), s)) throw again();
  }

  function agreed(n, gen, ops, b) {
    var had = PGRE.store.state._sync;
    var out = { v: 1, dev: cfg.id, n: n, seen: Math.max(n, last().seen), gen: gen, ops: ops, base: b,
      w: (had && had.w) || [] };   // the writes this state was made from (js/store.js)
    if (had && had.taken === true) out.taken = true;   // see takeOver
    return out;
  }

  function dirty() {
    var s = meta(), st = PGRE.store.state;
    if (!joined(s)) return !!(s && s.seed);
    if (st._rev === cleanRev) return false;
    if (M.hashOf(st) !== s.base.h) return true;
    cleanRev = st._rev;
    dirtySince = 0;
    return false;
  }

  function summary(st) {
    var days = Array.isArray(st.daysActive) ? st.daysActive.slice().sort() : [];
    return { xp: num(st.xp), reviews: (st.cardReviews || []).length, answers: (st.attempts || []).length,
      lastDay: days.length ? days[days.length - 1] : null };
  }
  function isEmpty(st) {
    function none(o) { return !o || !Object.keys(o).length; }
    return !num(st.xp) && none(st.attempts) && none(st.cardReviews) && none(st.userCards) && none(st.notes) &&
      none(st.cardNotes) && none(st.exams) && none(st.plan) && none(st.cards);
  }

  /* Is the student in the middle of something a repaint would disturb? */
  var PASSIVE = { '': 1, history: 1, analytics: 1, achievements: 1, 'study-time': 1, plan: 1, settings: 1, library: 1 };
  var REPAINT = { '': 1, history: 1, analytics: 1, achievements: 1, 'study-time': 1 };
  function screenName() { return String(location.hash || '').replace(/^#\/?/, '').split('/')[0]; }
  function busyScreen() {
    if (!M.own(PASSIVE, screenName())) return true;
    var a = document.activeElement;
    if (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) &&
        !(a.closest && a.closest('#sync-card'))) return true;
    return !!document.querySelector('dialog[open]');
  }
  function onExam() { return /^#\/exam\/run/.test(location.hash); }

  function repaint(theme, wholesale) {
    var busy = busyScreen(), st = PGRE.store.state;
    if (theme !== st.settings.theme && PGRE.applyTheme) PGRE.applyTheme(st.settings.theme);
    PGRE.store._notifyAdopted(busy);
    if (PGRE.refreshNavBadges) PGRE.refreshNavBadges();
    if (busy || !PGRE.route) return;
    if (!M.own(REPAINT, screenName()) && !(wholesale && screenName() !== 'settings')) return;
    var x = window.scrollX, y = window.scrollY;
    // The data is saved already: a screen that cannot draw it must not turn
    // the round into a failure and stop sync.
    try { PGRE.route(); } catch (e) { console.warn('Sync: the screen could not be drawn again:', e && e.message); }
    window.scrollTo(x, y);
  }

  /* ——— One round: pull, merge, push ——— */

  function round(opts) {
    return step(0, opts).then(function () {
      fails = 0;
      problem = '';
      if (stopped && stopped.look) stopped = null;   // a newer version opened
    });
  }

  function step(i, opts) {
    if (i >= MAX_TRIES) return Promise.reject(wait('busy', 'Other devices are syncing at the same moment. Sync tries again by itself.'));
    PGRE.store.adoptDisk();
    var s = meta();
    if (s && s.paused && !s.pending) return Promise.resolve();   // the user decides first
    return Promise.resolve(i ? delay(T.retry * (0.25 + Math.random()) * i) : null).then(function () {
      return list(i > 0);   // always past the browser's own cache: GitHub says max-age=60
    }).then(function (versions) {
      s = meta();
      var newest = top(versions);
      if (newest.n < Math.max(num(s && s.seen), last().seen)) {
        // A server that lags behind. Acting on it would undo newer work.
        if (i < 3) throw again();
        throw wait('stale', 'GitHub showed an older version than this device already knows. Sync tries again by itself.');
      }
      if (s && s.pending) return settle(s, versions).then(function () { throw again(); });
      if (!s || !(s.base || s.seed)) return look(newest);
      if (s.seed && newest.n) { setMeta(null); return look(newest); }   // another device was first
      offer = null;
      return (newest.n > s.n ? takeIn(newest) : Promise.resolve(true)).then(function (up) {
        if (!up) return;
        setLast({ at: now() });
        if (dirty() && (opts.force || pushDue())) return push(versions, opts);
      });
    }).catch(function (e) {
      if (e && e.sync === 'again') return step(i + 1, opts);
      throw e;
    });
  }

  /* Not joined: read what is there, change nothing, let the user choose. */
  function look(newest) {
    if (!newest.n) { offer = { n: 0 }; return Promise.resolve(); }
    return pull(newest).then(function (got) { offer = got; });
  }

  /* Resolves true when this device now holds version `version`. */
  function takeIn(version) {
    return pull(version).then(function (got) {
      var env = got.env, s = meta();
      if (!joined(s)) throw again();
      if (env.gen < s.gen) {
        throw stop('gen', 'The sync storage went back to an older start of the data. Nothing was changed on this device.');
      }
      if (env.gen > s.gen) return takeOver(got, s);
      unchanged(s);
      // Every version names the last push of each device that is part of it.
      // If ours is not, what this device believes to be agreed is not, and a
      // merge would silently drop what it sent. Ask as on a first join.
      var mine = s.ops && M.own(s.ops, cfg.id) ? s.ops[cfg.id] : null;
      if (mine && env.lastOps[cfg.id] !== mine) {
        setMeta(null);
        adrift = true;
        offer = got;
        return false;
      }
      var st = PGRE.store.state, theme = st.settings.theme, before = M.hashOf(st);
      var next = M.merge(st, env.state, s.base, { holdExams: onExam() });
      next._sync = agreed(version.n, env.gen, env.lastOps, M.extractBase(env.state));
      commit(next);
      if (M.hashOf(st) !== before) repaint(theme);
      return true;
    });
  }

  /* Another device started the data anew. Keep a safety copy, then take it.
     A start made in place of a version that did not open there (rescue) may
     lack work this device sent before: its copy is kept as own work, even
     with nothing unsent. Not every start: after a run of them, the copy with
     the unsent work of this device would give way to copies of synced data.
     And only when this device pushed since it last took the synced data
     (`taken`, set by replaceWith, cleared by accepted): before that, what it
     has of its own is what ownWork finds. The writer of a version marks it
     `rescue`, and anyone who can write to the repository can write one. */
  function takeOver(got, s) {
    if (busyScreen()) { deferred = true; return Promise.resolve(false); }
    var rescued = got.env.rescue === true;
    return replaceWith(got, s, rescued ? 'before another device replaced the data that could not be opened'
      : 'before another device replaced the data', null, rescued && s.taken !== true).then(function () { return true; });
  }

  function replaceWith(got, s, why, build, mine) {
    function attempt(i) {
      var rev = PGRE.store.state._rev;
      return safetyCopy(why, mine).then(function () {
        unchanged(s);
        var st = PGRE.store.state;
        if (st._rev !== rev && i < 3) return attempt(i + 1);   // studied meanwhile: copy that too
        var theme = st.settings.theme, env = got.env;
        var next = build ? build(st, env.state) : M.replace(st, env.state);
        next._sync = agreed(got.n, env.gen, env.lastOps, M.extractBase(env.state));
        next._sync.taken = true;
        commit(next, !build);
        deferred = adrift = false;
        offer = null;
        setLast({ at: now(), seen: Math.max(got.n, last().seen) });
        if (PGRE.applyPageWidth) PGRE.applyPageWidth(st.settings.pageWidth);
        repaint(theme, true);
      });
    }
    return attempt(0);
  }

  function pushDue() {
    var t = now();
    if (t < last().pushed + T.minPush) return false;
    return !dirtySince || t >= lastChange + T.debounce || t >= dirtySince + T.maxWait;
  }

  /* spec (only "everywhere"): { n, gen, ops, rescue } instead of the agreed ones. */
  function push(versions, opts, spec) {
    var s = meta(), snap = M.clone(M.syncedPart(PGRE.store.state));
    var bad = M.validate(snap);
    if (bad) {
      throw stop('own', 'The study data on this device has a part that sync cannot send (' + bad + '). ' +
        'Nothing was sent and nothing was changed.');
    }
    var at = spec || { n: s.n, gen: s.gen, ops: s.ops };
    var ops = {}, op = randomId();
    Object.keys(at.ops || {}).forEach(function (k) { ops[k] = at.ops[k]; });
    ops[cfg.id] = op;
    var pending = { op: op, n: at.n + 1, gen: at.gen, sha: '', base: M.extractBase(snap), ops: ops };
    var env = { v: 1, format: M.FORMAT, gen: pending.gen, n: pending.n, lastOps: ops, state: snap };
    if (at.rescue) env.rescue = true;   // see takeOver
    return onlyPrivate().then(function () { return upload(utf8(JSON.stringify(env))); }).then(function (sha) {
      unchanged(s);
      pending.sha = sha;
      var next = M.clone(meta());
      next.pending = pending;
      setMeta(next);       // on disk before anybody can see the version
      setLast({ pushed: now() });
      return settle(next, versions, true);
    });
  }

  /* Bring a push to its end: accepted, lost, or not known yet. Also after a
     reload, when the answer never arrived. Until then the old agreement stays
     next to the pending one, so nothing is counted twice or lost. */
  function settle(s, versions, justSent) {
    var p = s.pending, newest = top(versions);
    if (newest.n >= p.n) {
      return pull(newest).then(function (got) {
        unchanged(s);
        if (M.own(got.env.lastOps, cfg.id) && got.env.lastOps[cfg.id] === p.op) accepted(s);
        else dropped(s);
      });
    }
    return onlyPrivate().then(function () {
      return call('POST', '/git/refs', { body: { ref: 'refs/' + refName(p.n), sha: p.sha }, allow: [404, 409, 422] });
    }).then(function (r) {
      // Whatever the answer was, only the list tells who made the version, and
      // it can lag behind for a moment.
      function look(left) {
        return list(true).then(function (after) {
          return top(after).n < p.n && left ? delay(T.retry).then(function () { return look(left - 1); }) : after;
        });
      }
      if (r.status === 409 && emptyRepo(r)) throw emptyFault();
      return look(2).then(function (after) {
        unchanged(s);
        var max = top(after);
        // A number that was pruned can be created again, so a device with an
        // old list gets a "created" far below the newest version. Only being
        // the newest one counts, in a list that is not an old one itself.
        if (max.n < last().seen) throw wait('stale', 'GitHub showed an older version than this device already knows. Sync tries again by itself.');
        if (max.n === p.n && max.sha === p.sha) {
          accepted(s);
          return justSent ? prune(after) : null;
        }
        if (max.n === p.n) { dropped(s); throw again(); }
        if (max.n > p.n) throw again();      // read the newest one: it says whether ours is in it
        // Not in the list. What GitHub said decides only what to do about that.
        if (r.status === 201 || /already exists/i.test(words(r))) {
          throw wait('stale', 'GitHub has not shown the new version yet. Sync checks again by itself.');
        }
        if (/object does not exist/i.test(words(r))) {   // the upload is gone: send it anew, but not for ever
          dropped(s);
          if (++lostUploads < 3) throw again();
          lostUploads = 0;
        }
        throw stop('refused', 'GitHub did not accept the new version (' + r.status + '). Press Sync now to try again.');
      });
    });
  }
  function accepted(s) {
    var p = s.pending, a = agreed(p.n, p.gen, p.ops, p.base);
    lostUploads = 0;
    delete a.taken;   // this device's push got in
    setMeta(a);
    setLast({ at: now(), seen: Math.max(p.n, last().seen) });
    cleanRev = -1;
    if (!dirty()) dirtySince = 0;
    else { dirtySince = dirtySince || now(); lastChange = lastChange || now(); }
  }
  function dropped(s) {
    if (s.seed) { setMeta(null); return; }
    var next = M.clone(s);
    delete next.pending;
    setMeta(next);
  }

  /* ——— Only one tab syncs ——— */

  var BUSY = {};
  var tabId = Math.random().toString(36).slice(2);

  function exclusive(job) {
    var locks = null;
    try { locks = navigator.locks; } catch (e) { locks = null; }
    if (!locks || !locks.request) return leased(job);
    var entered = false;
    return locks.request(LOCK, { ifAvailable: true }, function (lock) {
      entered = true;
      return lock ? job() : BUSY;
    }).catch(function (e) {
      if (entered) throw e;
      return leased(job);   // Web Locks are refused here
    });
  }
  function leased(job) {
    var l = readJSON(LEASE_KEY);
    if (l && l.tab !== tabId && l.until > now() && l.until < now() + 2 * T.lease) return Promise.resolve(BUSY);
    function hold() {
      try { localStorage.setItem(LEASE_KEY, JSON.stringify({ tab: tabId, until: now() + T.lease })); } catch (e) { /* full: go on */ }
    }
    hold();
    return delay(30).then(function () {
      var mine = readJSON(LEASE_KEY);
      if (mine && mine.tab !== tabId) return BUSY;
      var beat = setInterval(hold, T.lease / 3);
      function done() {
        clearInterval(beat);
        var cur = readJSON(LEASE_KEY);
        if (cur && cur.tab === tabId) try { localStorage.removeItem(LEASE_KEY); } catch (e) { /* it expires */ }
      }
      return job().then(function (v) { done(); return v; }, function (e) { done(); throw e; });
    });
  }

  var queue = Promise.resolve();
  function serial(job) {
    var p = queue.then(job);
    queue = p.then(noop, noop);
    return p;
  }

  /* What the user asked for: wait for the other tab instead of giving up. */
  function userJob(label, job) {
    return serial(function () {
      working = label;
      emit();
      function tryIt(left) {
        return exclusive(job).then(function (v) {
          if (v !== BUSY) return v;
          if (left <= 0) throw sorry('Another tab of this browser is syncing. Try again in a moment.');
          return delay(500).then(function () { return tryIt(left - 1); });
        });
      }
      return tryIt(40);
    }).then(function (v) {
      working = '';
      schedule();
      emit();
      return v;
    }, function (e) {
      working = '';
      note(e);
      schedule();
      emit();
      throw e;
    });
  }

  /* Nothing automatic any more until the user acts. After a version that
     does not open, sync still looks at the list by itself (a 304 while it is
     the same): another device may start the data anew above it. After one
     that opened but could not be used, each round also reads it again. */
  function halted() { return !!stopped && !stopped.look; }

  function note(e) {
    if (!config() || !sec || (e && e.user)) return;
    if (e && e.sync === 'stop') {
      stopped = { code: e.code, text: e.message, look: M.own(LOOK, e.code) && (!M.own(UNREADABLE, e.code) || !!unreadable) };
      problem = '';
      return;
    }
    if (e && (e.sync === 'wait' || e.sync === 'again')) {
      if (!problem) failingSince = now();
      fails++;
      problem = e.message;
      hardWait = e.code === 'rate';
      // Connections to GitHub can stall in bursts: wait longer each time, and not in step.
      notBefore = now() + (e.wait || Math.min(T.poll * 10, T.retry * Math.pow(2, Math.min(fails, 8))) * (0.5 + Math.random() / 2));
      return;
    }
    stopped = { code: 'error', text: 'Sync stopped because of an error in the app. Your study data is safe on this device.' };
    console.warn('Sync stopped:', e && e.message);
  }

  function auto(opts) {
    if (!sec || !config() || halted() || now() < notBefore) { schedule(); return Promise.resolve(); }
    if (autoRun) {
      if (opts.force) autoOpts.force = true;   // the page is being hidden: send now
      return autoRun;
    }
    autoOpts = opts;
    autoRun = serial(function () {
      lastPoll = now();
      return exclusive(function () { return round(autoOpts); });
    }).catch(note).then(function () {
      autoRun = null;
      schedule();
      emit();
    });
    return autoRun;
  }

  function schedule() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!sec || !config() || halted()) return;
    var at = document.visibilityState === 'hidden' ? Infinity : lastPoll + T.poll;
    var s = meta();
    if (dirtySince && joined(s)) {
      at = Math.min(at, Math.max(Math.min(lastChange + T.debounce, dirtySince + T.maxWait), last().pushed + T.minPush));
    }
    if (s && s.pending) at = Math.min(at, lastPoll + T.retry);
    if (problem) at = Math.min(at, notBefore);
    if (at === Infinity) return;
    timer = setTimeout(function () { timer = null; auto({}); }, Math.max(0, Math.max(at, notBefore) - now()) + 20);
  }

  /* store.save() calls this after every successful write. */
  function noteSaved() {
    if (quiet || !sec || !config()) return;
    var t = now();
    if (!dirtySince) dirtySince = t;
    lastChange = t;
    schedule();
    if (meta() && meta().paused) emit();
  }

  function onHide() {
    if (!sec || !dirtySince || !joined(meta()) || now() < last().pushed + T.hidePush) return;
    auto({ force: true });
  }
  function onShow() { auto({}); }

  function bind() {
    if (started) return;
    started = true;
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') onHide(); else onShow();
    });
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', function (e) { if (e.persisted) onShow(); });
    window.addEventListener('online', function () {
      if (!hardWait) notBefore = 0;
      onShow();
    });
    window.addEventListener('hashchange', function () { if (deferred) setTimeout(onShow, 0); });
  }

  /* Read the keys of the connected repository and begin. */
  function begin() {
    if (!config()) return Promise.resolve();
    var mine = cfg;
    return readSecrets(mine.id).catch(function () { return null; }).then(function (got) {
      if (cfg !== mine) return;
      sec = got;
      stopped = null;
      problem = '';
      notBefore = 0;
      listCache = null;
      bind();
      emit();
      if (!sec) return;
      dirtySince = dirtySince || now();   // until the first round proves otherwise
      lastChange = lastChange || 1;
      return auto({});
    });
  }

  /* Called once from PGRE.boot. */
  function start() {
    window.addEventListener('storage', function (e) {
      if (!e || e.key !== CFG_KEY) return;
      cfg = undefined;
      forget();
      begin();
      emit();
    });
    if (!config()) return;
    // Schedules a disk backup at the start of a connected device, also when
    // nothing is saved. The text goes without this device's sync record.
    try {
      var raw = localStorage.getItem(PGRE.store.KEY);
      if (raw && PGRE.backup && PGRE.backup.noteCommitted) PGRE.backup.noteCommitted(PGRE.store.withoutSyncText(raw));
    } catch (e) { /* the disk backup is best effort */ }
    begin();
  }

  function forget() {
    sec = null;
    pulled = offer = listCache = unreadable = refused = null;
    maxGen = 0;
    stopped = null;
    problem = '';
    notBefore = 0;
    dirtySince = 0;
    deferred = adrift = false;
    cleanRev = -1;
  }

  /* ——— What the user does in Settings ——— */

  function sorry(text) { var e = new Error(text); e.user = true; return e; }

  function supported() {
    try {
      return !!(window.crypto && crypto.subtle && window.indexedDB && window.CompressionStream && window.DecompressionStream &&
        window.fetch && window.AbortController);
    } catch (e) { return false; }
  }

  function clean(owner, repo, token) {
    owner = String(owner || '').trim();
    repo = String(repo || '').trim();
    token = String(token || '').trim();
    if (!supported()) throw sorry('This browser is too old for sync.');
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner)) throw sorry('The owner is the GitHub user name, for example "my-name".');
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || /^\.+$/.test(repo)) throw sorry('The repository is its short name, for example "life-studio-data".');
    if (!/^[\x21-\x7e]{10,400}$/.test(token)) throw sorry('The access key is missing or contains spaces.');
    return { owner: owner, repo: repo, token: token };
  }

  /* Every answer to the user is one of the sentences above. An error of the
     app itself (or of the browser) is logged for whoever looks into it, and
     the user reads a plain sentence instead of its raw message. */
  var APP_ERROR = 'Sync did not finish because of an error in the app. Your study data is safe on this device; ' +
    'try again, or reload the page.';
  function tryJob(work) {
    return Promise.resolve().then(work).catch(function (e) {
      if (e && e.user) throw e;
      if (e && e.sync) throw sorry(e.message);
      console.warn('Sync:', e && e.message);
      throw sorry(APP_ERROR);
    });
  }
  /* Changes what this device is connected to, between two rounds. */
  function settingJob(work) {
    return tryJob(function () { return serial(work); }).then(function () { return begin(); });
  }
  /* Is this access key good for this repository? Asked before it is kept. */
  function listWith(c) {
    return list(true, { where: c, token: c.token }).catch(function (e) {
      throw e.code === 'token' ? sorry('GitHub did not accept this access key. Check that all of it was copied.') : e;
    });
  }

  function saveConfig(c) {
    localStorage.setItem(CFG_KEY, JSON.stringify(c));
    cfg = undefined;
    config();
  }

  /* First device: the key is made here. */
  function connect(owner, repo, token) {
    return settingJob(function () {
      if (config()) throw sorry('This device is connected already. Disconnect first.');
      var c = clean(owner, repo, token);
      return listWith(c).then(function (versions) {
        if (versions.length) {
          throw sorry('This repository already holds synced study data. On the device that started it, press ' +
            '"Show pairing code", and paste that code here.');
        }
        var id = randomId();
        return keepSecrets(id, randomBytes(32), true, c.token).then(function () {
          forget();
          saveConfig({ v: 1, id: id, owner: c.owner, repo: c.repo, rev: 1 });
        });
      });
    });
  }

  function checksum(payload) {
    return crypto.subtle.digest('SHA-256', utf8(payload)).then(function (d) {
      return toUrl64(new Uint8Array(d)).slice(0, 6);
    });
  }

  function pairingCode() {
    return tryJob(function () {
      if (!sec) throw sorry('This device is not connected.');
      if (!sec.canShow) throw sorry('Only the device that started the sync can show the pairing code.');
      return crypto.subtle.exportKey('raw', sec.key).then(function (raw) {
        var payload = toUrl64(utf8(JSON.stringify([cfg.owner, cfg.repo, sec.token, toUrl64(new Uint8Array(raw))])));
        return checksum(payload).then(function (sum) { return 'LS1.' + payload + '.' + sum; });
      });
    });
  }

  /* The code carries the repository, the access key and the data key. On a
     device that is connected to this repository it only renews the keys. */
  function usePairingCode(code) {
    return settingJob(function () {
      if (!supported()) throw sorry('This browser is too old for sync.');
      var m = /^LS1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{6})$/.exec(String(code || '').replace(/\s+/g, ''));
      var bad = sorry('This is not a complete pairing code. Copy it again on the other device.');
      if (!m) throw bad;
      return checksum(m[1]).then(function (sum) {
        if (sum !== m[2]) throw bad;
        var got, c, raw;
        try {
          got = JSON.parse(new TextDecoder().decode(fromUrl64(m[1])));
          c = clean(got[0], got[1], got[2]);
          raw = fromUrl64(String(got[3]));
        } catch (e) { throw bad; }
        if (raw.length !== 32) throw bad;
        var old = config();
        if (old && (old.owner !== c.owner || old.repo !== c.repo)) {
          throw sorry('This device is connected to another repository. Disconnect first.');
        }
        return listWith(c).then(function (versions) {
          if (!versions.length) return null;
          // What is there must open, before the keys replace anything here. A
          // plain version opens without the data key: nothing proves that key then.
          return Promise.all([
            crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']),
            fetchFile(top(versions), { where: c, token: c.token })
          ]).then(function (r) { return unseal(r[1], top(versions).n, r[0]); });
        }).then(function () {
          var id = old ? old.id : randomId();
          return keepSecrets(id, raw, false, c.token).then(function () {
            if (!old) forget();
            saveConfig({ v: 1, id: id, owner: c.owner, repo: c.repo, rev: (old ? num(old.rev) : 0) + 1 });
          });
        });
      });
    });
  }

  /* A new access key, nothing else: no joining again, no change to the data. */
  function replaceToken(token) {
    return settingJob(function () {
      var old = config();
      if (!old) throw sorry('This device is not connected.');
      var c = clean(old.owner, old.repo, token);
      return listWith(c).then(function () {
        return inDb('secrets', 'readonly', function (s) { return s.get(old.id); });
      }).then(function (rec) {
        if (!rec) throw sorry('The data key of this device is gone. Paste the pairing code of your other device instead.');
        return lockToken(c.token).then(function (t) {
          rec.lock = t.lock;
          rec.iv = t.iv;
          rec.token = t.token;
          return inDb('secrets', 'readwrite', function (s) { return s.put(rec); });
        });
      }).then(function () {
        saveConfig({ v: 1, id: old.id, owner: old.owner, repo: old.repo, rev: num(old.rev) + 1 });
      });
    });
  }

  /* The study data stays; only the connection and its keys go. */
  function disconnect() {
    return settingJob(function () {
      var old = config();
      if (!old) return;
      return inDb('secrets', 'readwrite', function (s) { return s.delete(old.id); }).catch(noop).then(function () {
        localStorage.removeItem(CFG_KEY);
        try { localStorage.setItem(LAST_KEY, JSON.stringify({ id: '', seen: 0, at: 0, pushed: 0 })); } catch (e) { /* a hint */ }
        cfg = null;
        forget();
        PGRE.store.adoptDisk();
        PGRE.store.save();   // drops _sync: nobody owns it any more
        emit();
      });
    });
  }

  function syncNow() {
    return tryJob(function () {
      if (!config()) throw sorry('This device is not connected.');
      if (!sec) throw sorry('The keys of this device are gone. Paste the pairing code again.');
      stopped = null;
      if (hardWait && now() < notBefore) throw sorry(problem);
      notBefore = 0;
      return userJob('Syncing…', function () { return round({ force: true }); });
    });
  }

  /* The answers to the questions Settings asks. */
  function choose(what) {
    return tryJob(function () {
      if (!sec || !config()) throw sorry('This device is not connected.');
      stopped = null;
      return userJob('Working…', function () { return decide(what, 0); }).then(function () {
        return auto({ force: true });
      });
    });
  }

  function decide(what, i) {
    PGRE.store.adoptDisk();
    var s = meta();
    if (joined(s)) throw sorry('This device has joined already.');
    var wiped = !!(s && s.paused);
    if (wiped !== (what === 'everywhere' || what === 'back')) throw sorry('This question is no longer open.');
    return list(true).then(function (versions) {
      var newest = top(versions);
      if (newest.n < Math.max(num(s && s.seen), last().seen)) {
        throw wait('stale', 'GitHub showed an older version than this device already knows. Try again in a moment.');
      }
      if (s && s.pending) {   // an earlier answer is still under way: finish it
        return settle(s, versions).catch(function (e) {
          if (!e || e.sync !== 'again') throw e;
        }).then(function () { if (!joined(meta()) && i < MAX_TRIES) return decide(what, i + 1); });
      }
      if (what === 'seed') {
        if (newest.n) return look(newest).then(function () { throw sorry('Another device has put its data there in the meantime. Choose again.'); });
        unchanged(s);
        setMeta({ v: 1, dev: cfg.id, n: 0, seen: 0, gen: 1, ops: {}, seed: true });
        return push(versions, {});
      }
      if (what === 'everywhere' && !newest.n) return sendEverywhere(versions, { n: 0, env: { gen: num(s.gen), lastOps: {} } }, s, i);
      if (!newest.n) { offer = { n: 0 }; throw sorry('There is no synced data yet.'); }
      return pull(newest).then(function (got) {
        if (what === 'everywhere') return sendEverywhere(versions, got, s, i);
        if (what === 'combine') {
          return replaceWith(got, s, 'before this device was combined with the synced data', function (st, theirs) {
            return M.merge(st, theirs, M.combineBase(st, theirs), { combine: true });
          });
        }
        return replaceWith(got, s, wiped ? 'before the synced data came back' : 'before this device took the synced data');
      });
    });
  }

  /* The newest version does not open here: damaged, of another pairing, or
     sealed by a build that seals another way. Or it opened, but this build
     cannot use it: then only where its writer is not newer (overUnusable).
     The way out is the WIPE rule's
     "Use this device's data everywhere": a version above it with a new start
     (generation), so every other device keeps a safety copy of its own data
     first and then takes this one. A generation is never above the number of
     its version, so one above that number is above every start so far, the
     unread one too. First this device takes in the newest version below the
     unreadable one that opens here, as a round takes in a version, so the
     work another device sent there is part of the new start. Not on a paused
     device: its data waits for the answer to the question of the wipe. */
  function rescue() {
    return tryJob(function () {
      if (!sec || !config()) throw sorry('This device is not connected.');
      return userJob('Working…', function () {
        PGRE.store.adoptDisk();
        var s = meta();
        if (s && s.paused) {
          throw sorry('Sync is paused on this device, because its progress was reset or restored. ' +
            'Use the data of another device that syncs instead: open Settings there.');
        }
        if (!joined(s)) throw sorry('This device has not joined the synced data yet. Choose this on a device that has.');
        return list(true).then(function (versions) {
          var newest = top(versions);
          if (newest.n < Math.max(num(s.seen), last().seen)) {
            throw wait('stale', 'GitHub showed an older version than this device already knows. Try again in a moment.');
          }
          var dead = [unreadable, refused].filter(function (u) {
            return u && u.n === newest.n && u.sha === newest.sha;
          })[0];
          if (!dead) throw sorry('The newest synced version is another one now. Press Sync now first.');
          return Promise.resolve(dead === refused ? overUnusable(refused) : null).then(function () {
            // A version below the newest one must not change what Settings says of the newest one.
            return catchUp(versions, newest).catch(function (e) {
              throw e && e.sync === 'stop' ? sorry(e.message) : e;
            });
          }).then(function () {
            s = meta();
            unchanged(s);
            var gen = Math.max(num(s.gen), maxGen, newest.n) + 1;
            return push(versions, {}, { n: newest.n, gen: gen, ops: M.isObj(s.ops) ? s.ops : {}, rescue: true });
          });
        });
      }).then(function () {
        stopped = null;
        unreadable = refused = null;
        emit();
        return auto({ force: true });
      });
    });
  }

  /* The way out over a version that opened but that this build cannot use
     overwrites what may be the work of a newer build of Life Studio, on every
     device. Its envelope names the data format of its writer (writerFormat):
     a newer one, never; this one, an older one or none, without an update
     check: this build is not older than the writer, whatever the site serves.
     Over an older one Settings first says to update the device that wrote it,
     and asks only behind a warning: its newest work is replaced and kept only
     in a safety copy there. Content that is no envelope names nothing: only
     where the offline layer looked at the site just now, and the look finished
     and found no newer build than the one this page runs
     (PGRE.pwa.checkForUpdate answers 'none'). Without the layer (file://, a
     plain development server) nothing here can tell. */
  var NEWER = 'A newer version of Life Studio wrote the synced data. Update Life Studio on this device, ' +
    'then press Sync now. Nothing was sent.';
  function overUnusable(r) {
    if (r.format === null) return newestBuild();   // no envelope to read: only the site can tell
    if (r.format > M.FORMAT) throw sorry(NEWER);
    return null;
  }

  function newestBuild() {
    var pwa = PGRE.pwa;
    if (!pwa || !pwa.enabled || typeof pwa.checkForUpdate !== 'function') {
      return Promise.reject(sorry('This copy of Life Studio cannot check by itself whether a newer version exists. ' +
        'Update the files of this copy, then reload this page. Or do this on a device with the installed app, ' +
        'which checks for updates first. Nothing was sent.'));
    }
    return Promise.race([
      Promise.resolve().then(function () { return pwa.checkForUpdate(); }),
      delay(T.update).then(function () { return 'unknown'; })
    ]).catch(function () { return 'unknown'; }).then(function (r) {
      if (r === 'ready') {
        throw sorry('An update of Life Studio is waiting on this device. Update first: press "Update now". Nothing was sent.');
      }
      if (r === 'barred') {
        throw sorry('A newer version of Life Studio did not start on this device, so the app went back to this version. ' +
          'The Library page can offer it again. Nothing was sent.');
      }
      if (r !== 'none') {
        throw sorry('This device could not check whether a newer version of Life Studio exists. Nothing was sent. ' +
          'Try again in a moment.');
      }
    });
  }

  /* The newest version above the agreement of this device and below `newest`
     that opens here and that this build can use, taken in as a round takes in
     a version. One that does not open, or that cannot be used, is passed over
     for the one below it, except one that names a newer format: it proves
     that a newer build exists, so the way out stops. Any other failure stops.

     A push of this device whose answer is not in: the versions read here say
     whether it is in. Only one push can make a number, and each version names
     the last push of every device that is part of it. So the push is in when
     a version at or above its number that opens here names it, even if its
     own version was pruned or does not open. None names it: it is not in what
     this device takes in, and its data goes out with the new start. */
  function catchUp(versions, newest) {
    var s = meta(), p = s.pending, found = null, named = false;
    var below = versions.filter(function (v) { return v.n > s.n && v.n < newest.n; }).reverse();
    function from(i) {
      if (i >= below.length || (found && (!p || named || below[i].n < p.n))) return Promise.resolve();
      return pull(below[i], true).then(function (got) {
        found = found || got;
        if (p && got.n >= p.n && M.own(got.env.lastOps, cfg.id) && got.env.lastOps[cfg.id] === p.op) named = true;
        return from(i + 1);
      }, function (e) {
        // One that names a newer format proves that a newer build exists: stop.
        if (e && e.code === 'unusable' && e.format > M.FORMAT) throw sorry(NEWER);
        if (e && e.sync === 'stop' && M.own(LOOK, e.code)) return from(i + 1);
        throw e;
      });
    }
    return from(0).then(function () {
      if (p) {
        unchanged(s);
        if (named) accepted(s); else dropped(s);
      }
      if (!found) return;
      return takeIn(found).then(function (up) {
        if (up) return;
        throw sorry(adrift
          ? 'This device and the synced data do not agree on what this device sent last. Choose above what this ' +
            'device should do, then try again. Nothing was sent.'
          : 'Another device started the data anew. This device takes that data when you leave the current page. ' +
            'Then try again. Nothing was sent.');
      });
    });
  }

  function sendEverywhere(versions, got, s, i) {
    if (got.env.gen > s.gen) {
      throw sorry('Another device has also started the data anew. Get the synced data back first, or ask this device again after that.');
    }
    unchanged(s);
    return push(versions, {}, { n: got.n, gen: s.gen + 1, ops: got.env.lastOps }).catch(function (e) {
      // Another device pushed ordinary changes first: once more, above them.
      if (e && e.sync === 'again' && i < MAX_TRIES) return delay(T.retry * Math.random()).then(function () { return decide('everywhere', i + 1); });
      throw e;
    });
  }

  /* ——— What Settings shows ——— */

  function ago(ms) {
    var s = Math.max(0, Math.round((now() - ms) / 1000));
    if (s < 60) return 'less than a minute ago';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' days ago';
  }

  function status() {
    var c = config(), s = meta(), st = PGRE.store.state || {};
    var out = { supported: supported(), connected: !!c, owner: c ? c.owner : '', repo: c ? c.repo : '',
      canShow: !!(sec && sec.canShow), working: working, mode: 'off', line: '', error: stopped ? stopped.code : '' };
    if (!c) { out.line = 'Not connected. Your progress stays on this device only.'; return out; }
    if (!sec) {
      out.mode = started ? 'nokey' : 'checking';
      out.line = started ? 'The keys of this device are gone. Paste the pairing code again; your study data is not affected.' : 'Checking…';
      return out;
    }
    if (s && s.paused && s.pending) {
      out.mode = 'on';
      out.line = 'The data of this device is being sent.';
    } else if (s && s.paused) {
      out.mode = 'paused';
      out.line = 'Sync is paused, because the progress on this device was reset or restored. Decide what should happen:';
    } else if (joined(s) || (s && s.seed)) {
      out.mode = 'on';
      var at = last().at;
      out.line = !at ? 'Connected.' : (problem ? 'Not synced since ' + clock(at) + '.' : 'Synced ' + ago(at) + '.');
      if (deferred) out.line += ' Another device started the data anew; this device takes it when you leave the current page.';
      else if (dirtySince && dirty()) out.line += ' The newest changes here are not sent yet.';
    } else if (offer && offer.n) {
      out.mode = 'join';
      out.here = summary(st);
      out.there = summary(offer.env.state);
      out.emptyHere = isEmpty(st);
      out.line = adrift
        ? 'This device and the synced data do not agree on what this device sent last, so nothing was merged. Choose what this device should do:'
        : 'There is synced data already. Choose what this device should do with it:';
    } else if (offer) {
      out.mode = 'empty';
      out.line = 'Connected. There is no synced data yet.';
    } else {
      out.mode = 'checking';
      out.line = 'Looking at the sync storage…';
    }
    if (stopped && stopped.look) {
      // Does not open with the key: the way out, on a device that syncs.
      // Opened, but this build cannot use it: an update may help. The way out
      // only where the writer is not newer (overUnusable). older: an older
      // build wrote it, and Settings asks for an update there first.
      if (M.own(UNREADABLE, stopped.code)) {
        out.unreadable = true;
        out.canRescue = joined(s);
      } else {
        out.unusable = true;
        // newer: a newer build wrote it. checkFirst: no envelope to read, so
        // the way out waits for the update check (newestBuild).
        out.newer = !!refused && refused.format !== null && refused.format > M.FORMAT;
        out.older = !!refused && refused.format !== null && refused.format < M.FORMAT;
        out.checkFirst = !!refused && refused.format === null;
        out.canRescue = joined(s) && !!refused && !out.newer && (!out.checkFirst || !!(PGRE.pwa && PGRE.pwa.enabled));
      }
      out.line = stopped.text + ' Sync looks again by itself for a newer version.';
    } else if (stopped) out.line = 'Sync stands still. ' + stopped.text;
    // A short outage is normal and passes by itself: no reason is shown yet.
    else if (problem && (hardWait || now() >= failingSince + T.calm)) out.line += ' ' + problem;
    out.waiting = !!problem;
    if (working) out.line = working;
    return out;
  }

  function emit() {
    listeners.slice().forEach(function (fn) { try { fn(); } catch (e) { /* a painter must not stop sync */ } });
  }
  function onChange(fn) {
    listeners.push(fn);
    return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
  }

  return {
    start: start,
    owns: owns,
    noteSaved: noteSaved,
    status: status,
    onChange: onChange,
    connect: connect,
    pairingCode: pairingCode,
    usePairingCode: usePairingCode,
    replaceToken: replaceToken,
    disconnect: disconnect,
    syncNow: syncNow,
    choose: choose,
    rescue: rescue,
    safetyCopies: safetyCopies,
    restoreSafetyCopy: restoreSafetyCopy
  };
})();
