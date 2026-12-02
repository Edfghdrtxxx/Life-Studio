#!/usr/bin/env node
/* Browser copy still refreshes every 20 saves until a verified disk snapshot;
   a bare {"ok":true} ack does not delete it. Run: node tools/test-store-backup.js */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');
var crypto = require('crypto');

var root = path.resolve(__dirname, '..');
var storeSrc = fs.readFileSync(path.join(root, 'js', 'store.js'), 'utf8');
var backupSrc = fs.readFileSync(path.join(root, 'js', 'backup.js'), 'utf8');
var statusSrc = fs.readFileSync(path.join(root, 'js', 'status.js'), 'utf8');

// Page addresses. The Mac's local copy (file://, a page this computer
// serves) reaches the disk backup helper; the published site and the phone
// do not, and send nothing.
var AT = {
  loopback: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:9', href: 'http://127.0.0.1:9/' },
  localhost: { protocol: 'http:', hostname: 'localhost', origin: 'http://localhost:8000', href: 'http://localhost:8000/index.html' },
  file: { protocol: 'file:', hostname: '', origin: 'null', href: 'file:///home/student/Life-Studio/index.html' },
  https: { protocol: 'https:', hostname: 'student.github.io', origin: 'https://student.github.io', href: 'https://student.github.io/Life-Studio/' },
  lan: { protocol: 'http:', hostname: '192.168.1.20', origin: 'http://192.168.1.20:8000', href: 'http://192.168.1.20:8000/Life-Studio/' }
};

var passed = 0;
var failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ok  — ' + msg); }
  else { failed++; console.log('  FAIL — ' + msg); }
}

var disk = {};
// The characters the localStorage double holds in all, like a phone's
// storage; 0 is no limit. A write past it throws, as a full browser does.
var quota = 0;
function used(except) {
  var n = 0;
  for (var k in disk) if (k !== except) n += disk[k].length;
  return n;
}
function makeSandbox(fetchImpl, opts) {
  opts = opts || {};
  var webcrypto = crypto.webcrypto;
  var heard = {};
  function listen(type, fn) { (heard[type] = heard[type] || []).push(fn); }
  var sandbox = {
    console: console,
    localStorage: {
      getItem: function (k) { return k in disk ? disk[k] : null; },
      setItem: function (k, v) {
        v = String(v);
        if (quota && used(k) + v.length > quota) {
          var full = new Error('The quota has been exceeded.');
          full.name = 'QuotaExceededError';
          throw full;
        }
        disk[k] = v;
      },
      removeItem: function (k) { delete disk[k]; }
    },
    window: {
      addEventListener: listen,
      fetch: fetchImpl,
      crypto: webcrypto,
      location: opts.location || AT.loopback
    },
    document: opts.document || { addEventListener: listen, visibilityState: 'visible' },
    crypto: webcrypto,
    TextEncoder: TextEncoder,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Promise: Promise,
    Date: Date,
    JSON: JSON,
    Uint8Array: Uint8Array
  };
  sandbox.window.PGRE = {};
  sandbox.PGRE = sandbox.window.PGRE;
  sandbox.window.document = sandbox.document;
  sandbox.window.localStorage = sandbox.localStorage;
  vm.createContext(sandbox);
  // The order of index.html: backup.js loads before status.js.
  vm.runInContext(storeSrc, sandbox);
  vm.runInContext(backupSrc, sandbox);
  vm.runInContext(statusSrc, sandbox);
  sandbox.heard = heard;
  return sandbox;
}

function todayStr() {
  var d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function seedStore(tab) {
  tab.PGRE.store.load();
  tab.PGRE.store.state.today.date = todayStr();
  tab.PGRE.store.state.migrations = { ankiReset2026: 'x', planRebuild2026: 'x', easy10: 'x' };
}

function snapId(digest) {
  return 'snap-20261020T120000Z-rev-1-' + String(digest).slice(0, 12);
}

function waitUntil(pred, label) {
  var tries = 0;
  function step() {
    if (pred()) return Promise.resolve();
    tries += 1;
    if (tries > 50) return Promise.reject(new Error(label || 'timeout'));
    return new Promise(function (r) { setTimeout(r, 20); }).then(step);
  }
  return step();
}

function main() {
  console.log('\nwithout a verified disk snapshot, save still refreshes the browser copy');
  disk = {};
  var tab = makeSandbox(function () { return Promise.reject(new Error('no helper')); });
  seedStore(tab);
  tab.PGRE.backup.endpoint = 'http://127.0.0.1:1/pgre-backup';
  for (var i = 0; i < 25; i++) {
    tab.PGRE.store.state.xp = i;
    tab.PGRE.store.save();
  }
  assert(!!disk['pgre-state-v1-backup'],
    'twenty successful saves still write pgre-state-v1-backup before a verified snapshot');
  assert(typeof JSON.parse(disk['pgre-state-v1-backup']).xp === 'number',
    'the browser copy is valid JSON progress');
  assert(!!disk['pgre-state-v1'], 'the primary key is still written');
  assert(tab.PGRE.store.canWrite(), 'a disk-backup failure leaves canWrite true');
  assert(tab.PGRE.store._persistFailed === false, '_persistFailed stays false');

  console.log('\nleftover browser copy still restores');
  var leftover = JSON.parse(disk['pgre-state-v1']);
  leftover.xp = 777;
  leftover.migrations = { ankiReset2026: 'x', planRebuild2026: 'x', easy10: 'x' };
  disk['pgre-state-v1-backup'] = JSON.stringify(leftover);
  tab.PGRE.store.state.xp = 1;
  var restored = tab.PGRE.store.restoreBackup();
  assert(restored === true, 'restoreBackup returns true for a leftover copy');
  assert(tab.PGRE.store.state.xp === 777, 'restoreBackup imports the leftover xp');

  console.log('\na bare ok:true reply does not delete the browser copy');
  disk = {};
  var fake = makeSandbox(function () {
    return Promise.resolve({
      ok: true,
      json: function () { return Promise.resolve({ ok: true }); }
    });
  });
  seedStore(fake);
  fake.PGRE.backup.setToken('unit-token');
  fake.PGRE.backup.endpoint = 'http://127.0.0.1:4790/pgre-backup';
  disk['pgre-state-v1-backup'] = JSON.stringify(fake.PGRE.store.state);
  fake.PGRE.store.state.xp = 5;
  fake.PGRE.store.save();
  return new Promise(function (r) { setTimeout(r, 80); }).then(function () {
    assert(!!disk['pgre-state-v1-backup'],
      'an {"ok":true} reply without a written snapshot leaves the browser copy');
    assert(!fake.PGRE.backup.hasVerifiedSnapshot(),
      'a bare ok:true reply is not a verified snapshot');

    console.log('\na verified snapshot removes the leftover copy');
    disk = {};
    var lastDigest = null;
    var ackSandbox = makeSandbox(function (url, opts) {
      if (opts && opts.method === 'POST') {
        var body = JSON.parse(opts.body);
        lastDigest = body.sha256;
        return Promise.resolve({
          ok: true,
          json: function () {
            return Promise.resolve({
              ok: true,
              id: snapId(body.sha256),
              savedAt: '2026-10-20T12:00:00Z',
              sha256: body.sha256,
              counts: { attempts: 0, cards: 0, cardReviews: 0, mistakes: 0, exams: 0 }
            });
          }
        });
      }
      return Promise.resolve({
        ok: true,
        json: function () {
          if (String(url).indexOf('id=') !== -1) {
            return Promise.resolve({
              sha256: lastDigest,
              blob: disk['pgre-state-v1'],
              writtenAt: '2026-10-20T12:00:00Z'
            });
          }
          return Promise.resolve({ ok: true, snapshots: [] });
        }
      });
    });
    seedStore(ackSandbox);
    ackSandbox.PGRE.backup.setToken('unit-token');
    ackSandbox.PGRE.backup.endpoint = 'http://127.0.0.1:4790/pgre-backup';
    disk['pgre-state-v1-backup'] = JSON.stringify(ackSandbox.PGRE.store.state);
    ackSandbox.PGRE.store.state.xp = 5;
    ackSandbox.PGRE.store.save();
    return waitUntil(function () {
      return ackSandbox.PGRE.backup.hasVerifiedSnapshot();
    }, 'no verified ack').then(function () {
      assert(!!ackSandbox.PGRE.backup.lastAck.verified, 'the client records a verified acknowledgement');
      assert(!('pgre-state-v1-backup' in disk),
        'the leftover browser copy is removed only after a verified snapshot');
      assert(!!disk['pgre-state-v1'], 'the primary key remains');

      console.log('\na later save is copied within the five-minute window');
      ackSandbox.PGRE.backup.INTERVAL_MS = 40;
      var firstSha = ackSandbox.PGRE.backup.lastAck.sha256;
      ackSandbox.PGRE.store.state.xp = 9;
      ackSandbox.PGRE.store.save();
      assert(ackSandbox.PGRE.backup.lastAck.sha256 === firstSha,
        'the later save does not wait for a second ack on the same turn');
      return new Promise(function (r) { setTimeout(r, 120); }).then(function () {
        assert(ackSandbox.PGRE.backup.lastAck.sha256 !== firstSha,
          'a changed save is copied after the backup interval');
        assert(ackSandbox.PGRE.backup.hasVerifiedSnapshot(),
          'the later copy is still a verified snapshot');

        // No save since the page load: both calls read the stored text itself.
        console.log('\nthe stored text leaves without the sync record');
        disk = {};
        var sent = [];
        var raw = makeSandbox(function (url, opts) {
          if (opts && opts.method === 'POST') sent.push(JSON.parse(opts.body));
          var last = sent[sent.length - 1];
          return Promise.resolve({
            ok: true,
            json: function () { return Promise.resolve({ ok: true, id: snapId(last.sha256), sha256: last.sha256 }); }
          });
        });
        raw.PGRE.backup.setToken('unit-token');
        raw.PGRE.backup.endpoint = 'http://127.0.0.1:1/pgre-backup';
        disk['pgre-state-v1'] = '{"xp":3,"_rev":1,"_sync":{"v":1,"n":4}}';
        function clean(body) {
          return !!body && body.blob === '{"xp":3,"_rev":1}' &&
            body.sha256 === crypto.createHash('sha256').update(body.blob).digest('hex');
        }
        return raw.PGRE.backup.backupNow().then(function (r) {
          assert(r.ok && r.verified && clean(sent[0]), 'Back up now sends no sync record, and the checksum fits what it sends');
          raw.PGRE.backup.lastAck = null;
          return raw.PGRE.backup.restoreSnapshot('snap-x');
        }).then(function () {
          assert(sent.length === 2 && clean(sent[1]), 'the copy before a restore has no sync record either');
        });
      });
    });
  });
}

/* A synced state that does not fit (store.save with opts.trial, from
   js/sync.js): the browser copy of the progress gives way only when the state
   then fits. A save that does not fit even without the copy is refused, and
   the copy is put back as it was, for a trial save and for the student's own. */
function trialSave() {
  console.log('\na save that does not fit keeps the browser copy; one that fits without it goes through');
  // grow: the new state is this many copies larger than the stored one.
  function setup(grow) {
    disk = {};
    quota = 0;
    var tab = makeSandbox(function () { return Promise.reject(new Error('no helper')); });
    seedStore(tab);
    tab.PGRE.sync = { owns: function () { return true; }, noteSaved: function () {} };
    tab.PGRE.store.state._sync = { v: 1, n: 1 };
    tab.PGRE.store.save();
    var copy = JSON.stringify(tab.PGRE.store.withoutSync(tab.PGRE.store.state));
    disk['pgre-state-v1-backup'] = copy;
    // Room for what is stored now and a little more.
    quota = used('') + 100;
    tab.PGRE.store.state.filler = new Array(Math.ceil(copy.length * grow)).join('x');
    return { tab: tab, main: disk['pgre-state-v1'], copy: copy };
  }

  // Half a copy larger: it fits only without the browser copy.
  var a = setup(0.5);
  var big = JSON.stringify(a.tab.PGRE.store.state).length;
  assert(big + a.copy.length > quota && big <= quota,
    'the new state fits only without the browser copy (' + big + ' characters, room for ' + quota + ')');
  var ok = a.tab.PGRE.store.save({ trial: true });
  assert(ok === true, 'a trial save that fits without the browser copy goes through');
  assert(JSON.parse(disk['pgre-state-v1']).filler === a.tab.PGRE.store.state.filler, 'the new synced state is stored');
  assert(!('pgre-state-v1-backup' in disk), 'the browser copy gave way to it');

  // Two copies larger: it does not fit even without the browser copy.
  var c = setup(2);
  var huge = JSON.stringify(c.tab.PGRE.store.state).length;
  var others = used('') - c.main.length - c.copy.length;
  assert(others + huge > quota,
    'the new state does not fit even without the browser copy (' + huge + ' characters, room for ' + (quota - others) + ')');
  var rev = c.tab.PGRE.store.state._rev;
  ok = c.tab.PGRE.store.save({ trial: true });
  assert(ok === false, 'the trial save is refused');
  assert(disk['pgre-state-v1-backup'] === c.copy, 'the browser copy is still there after the refused trial save');
  assert(disk['pgre-state-v1'] === c.main, 'the stored state is the one before');
  assert(c.tab.PGRE.store.canWrite(), 'a refused trial save leaves canWrite true');
  assert(c.tab.PGRE.store.state._rev === rev, 'a refused trial save counts no write');

  var d = setup(2);
  ok = d.tab.PGRE.store.save();
  assert(ok === false, 'the student\'s own save that does not fit is refused');
  assert(disk['pgre-state-v1-backup'] === d.copy, 'the browser copy is still there after the refused own save');
  assert(!d.tab.PGRE.store.canWrite(), 'a refused own save sets the warning');

  var b = setup(0.5);
  var own = b.tab.PGRE.store.save();
  assert(own === true, 'the student\'s own save of a state that fits without the copy goes through');
  assert(!('pgre-state-v1-backup' in disk), 'the student\'s own save gives the browser copy up for room');
  assert(JSON.parse(disk['pgre-state-v1']).filler === b.tab.PGRE.store.state.filler, 'the new state is stored');
  quota = 0;
}

/* No request to the disk backup helper leaves a page that is not the Mac's
   local copy: not after a save, not from Back up now, not from the checks
   (list, read back, restore) and not when the page is hidden. */
function where(name) {
  console.log('\nthe disk backup at ' + AT[name].href);
  disk = {};
  quota = 0;
  var sent = [];
  var tab = makeSandbox(function (url, o) {
    sent.push(((o && o.method) || 'GET') + ' ' + url);
    return Promise.reject(new Error('no helper'));
  }, { location: AT[name] });
  seedStore(tab);
  tab.PGRE.backup.setToken('unit-token');
  function settle() { return new Promise(function (r) { setTimeout(r, 30); }); }
  var steps = [
    ['a save', function () { tab.PGRE.store.state.xp = 3; tab.PGRE.store.save(); }],
    ['Back up now', function () { return tab.PGRE.backup.backupNow(); }],
    ['the snapshot list', function () { return tab.PGRE.backup.list(); }],
    ['reading a snapshot back', function () { return tab.PGRE.backup.fetchSnapshot('snap-x'); }],
    ['a restore', function () { return tab.PGRE.backup.restoreSnapshot('snap-x'); }],
    ['leaving the page', function () {
      tab.PGRE.backup.lastAck = null;
      (tab.heard.pagehide || []).forEach(function (fn) { fn(); });
    }]
  ];
  var counts = [];
  return steps.reduce(function (p, step) {
    return p.then(function () {
      var n0 = sent.length;
      return Promise.resolve(step[1]()).then(settle).then(function () { counts.push([step[0], sent.length - n0]); });
    });
  }, Promise.resolve()).then(function () {
    return { tab: tab, sent: sent, counts: counts };
  });
}

function offTheMac() {
  return ['https', 'lan'].reduce(function (p, name) {
    return p.then(function () { return where(name); }).then(function (r) {
      r.counts.forEach(function (c) {
        assert(c[1] === 0, c[0] + ' sends nothing (' + c[1] + ' requests)');
      });
      assert(r.tab.PGRE.backup.lastError === null, 'no "Disk backup failed" warning, the helper is not missing here');
      return r.tab.PGRE.backup.backupNow().then(function (res) {
        assert(res && res.ok === false && /only in the Mac/.test(res.error),
          'Back up now answers that the disk backup works only in the Mac\'s local copy');
      });
    });
  }, Promise.resolve()).then(function () {
    return ['file', 'loopback', 'localhost'].reduce(function (p, name) {
      return p.then(function () { return where(name); }).then(function (r) {
        r.counts.forEach(function (c) {
          assert(c[1] > 0, c[0] + ' still asks the helper (' + c[1] + ' requests)');
        });
        assert(r.sent.every(function (u) { return u.indexOf('http://127.0.0.1:4790/pgre-backup') !== -1; }),
          'every request goes to the helper on this Mac');
      });
    }, Promise.resolve());
  });
}

/* Settings › Data on an address that is not the Mac's local copy: the card
   says so, its controls are gone, and opening it asks nothing. */
function fakeCard() {
  var els = {};
  function el(id) {
    var e = { id: id, hidden: false, textContent: '', innerHTML: '', value: '',
      listeners: 0, addEventListener: function () { this.listeners++; } };
    els[id] = e;
    return e;
  }
  ['backup-status', 'backup-warning', 'backup-token-input', 'backup-now-btn', 'backup-refresh-btn',
    'backup-list', 'backup-restore-confirm'].forEach(el);
  els['backup-warning'].hidden = true;
  els['backup-restore-confirm'].hidden = true;
  var row = el('btn-row');
  els['backup-now-btn'].parentNode = row;
  els['backup-refresh-btn'].parentNode = row;
  var label = el('backup-token-label');
  var card = el('disk-backup-card');
  card.querySelector = function (sel) { return sel === '.backup-token-label' ? label : null; };
  var doc = {
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: function () {},
    getElementById: function (id) { return els[id] || null; }
  };
  return { doc: doc, els: els, card: card, row: row, label: label };
}

function settingsCard() {
  console.log('\nthe Disk backup card in Settings > Data');
  return ['https', 'loopback'].reduce(function (p, name) {
    return p.then(function () {
      disk = {};
      quota = 0;
      var sent = 0;
      var ui = fakeCard();
      var tab = makeSandbox(function () { sent++; return Promise.reject(new Error('no helper')); },
        { location: AT[name], document: ui.doc });
      tab.PGRE.backup.setToken('unit-token');
      tab.PGRE.backup.wireLibrary(ui.card);
      return new Promise(function (r) { setTimeout(r, 30); }).then(function () {
        var text = ui.els['backup-status'].textContent;
        if (name === 'https') {
          assert(/works only in the Mac's local copy/.test(text), 'at ' + AT[name].origin + ' the card says the disk backup works only in the Mac\'s local copy: "' + text + '"');
          assert(ui.els['backup-token-input'].hidden && ui.label.hidden && ui.row.hidden && ui.els['backup-list'].hidden,
            'its token field, buttons and snapshot list are hidden');
          assert(sent === 0, 'opening the card asks nothing (' + sent + ' requests)');
        } else {
          assert(!/works only in the Mac's local copy/.test(text), 'at ' + AT[name].origin + ' the card shows the backup state: "' + text + '"');
          assert(!ui.els['backup-token-input'].hidden && !ui.label.hidden && !ui.row.hidden && !ui.els['backup-list'].hidden,
            'its token field, buttons and snapshot list are there');
          assert(ui.els['backup-now-btn'].listeners === 1, 'Back up now is wired');
          assert(sent === 1, 'opening the card lists the snapshots (' + sent + ' request)');
        }
      });
    });
  }, Promise.resolve());
}

main().then(function () {
  trialSave();
  return offTheMac();
}).then(function () {
  return settingsCard();
}).then(function () {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}).catch(function (err) {
  console.error(err.stack || err);
  process.exit(1);
});
