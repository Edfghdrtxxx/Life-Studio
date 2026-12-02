#!/usr/bin/env node
/* The data format number, FORMAT in js/sync-merge.js. Every version that
   sync sends names the format of the build that wrote it, and an older build
   offers no way out over a version that names a newer one (js/sync.js
   overUnusable): the way out would overwrite the newer build's work on every
   device. That holds only if FORMAT is raised whenever what a build accepts
   changes. This test takes a fingerprint of all of it:
   - js/sync-merge.js: the validation (scan, validate, problems with its SPEC
     table) and the names and limits it reads (DEVICE_KEYS, MAX_DEPTH,
     MAX_NODES, CAP, MAX_EXAM, own, isObj, badKey);
   - the type of each part of PGRE.store.defaults() and of each setting there,
     which problems() compares a state with;
   - js/sync.js: checkEnvelope.
   Comments and white space do not count.

   FORMAT protects only a version whose envelope this build can read. A change
   to how a version is sealed or packed, or to a size cap, stops an older
   build before it reads the envelope: there only the update check decides
   (20_docs/Project Docs/IPHONE-SYNC.md, Known open items).

   When the fingerprint changes: raise FORMAT in js/sync-merge.js by one, and
   add a line { format, fingerprint } at the end of HISTORY below. Never change
   a line that is there: a build with that format exists.

   Run: node tools/test-sync-format.js */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');
var crypto = require('crypto');

var ROOT = path.resolve(__dirname, '..');

var HISTORY = [
  { format: 1, fingerprint: '663beaf7ac4be112' }
];

var passed = 0, failed = 0;
function check(what, ok, detail) {
  if (ok) { passed++; console.log('  ok  — ' + what); return; }
  failed++;
  console.log('  FAIL — ' + what + (detail === undefined ? '' : '  ' + JSON.stringify(detail)));
}

function read(f) { return fs.readFileSync(path.join(ROOT, f), 'utf8'); }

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
  ['js/store.js', 'js/sync-merge.js'].forEach(function (f) {
    vm.runInContext(read(f), sandbox, { filename: f });
  });
  return sandbox.PGRE;
}

/* A top-level function of a module (two spaces in): from its name to its
   closing brace. */
function fn(text, name) {
  var start = text.indexOf('\n  function ' + name + '(');
  if (start === -1) throw new Error('no function ' + name);
  var end = text.indexOf('\n  }\n', start);
  if (end === -1) throw new Error('no end of function ' + name);
  return text.slice(start, end + 4);
}
/* A declaration on one line. */
function line(text, start) {
  var at = text.indexOf('\n  ' + start);
  if (at === -1) throw new Error('no line ' + start);
  return text.slice(at, text.indexOf('\n', at + 1));
}
/* Code without comments and white space. */
function bare(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1').replace(/\s+/g, '');
}
function kind(v) { return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v; }
function types(o) { return Object.keys(o).sort().map(function (k) { return k + ':' + kind(o[k]); }).join(','); }

function parts(merge, sync, defaults) {
  return {
    merge: ['var DEVICE_KEYS', 'var MAX_DEPTH', 'var MAX_NODES', 'var CAP', 'var MAX_EXAM', 'function own(',
      'function isObj(', 'function badKey('].map(function (s) { return line(merge, s); }).join('') +
      ['scan', 'validate', 'problems'].map(function (n) { return fn(merge, n); }).join(''),
    sync: fn(sync, 'checkEnvelope'),
    defaults: types(defaults) + '|settings|' + types(defaults.settings || {})
  };
}
function fingerprint(merge, sync, defaults) {
  var p = parts(merge, sync, defaults);
  return crypto.createHash('sha256').update(bare(p.merge) + '\n' + bare(p.sync) + '\n' + p.defaults).digest('hex').slice(0, 16);
}

var PGRE = load();
var MERGE = read('js/sync-merge.js'), SYNC = read('js/sync.js'), DEFAULTS = PGRE.store.defaults();
var now = fingerprint(MERGE, SYNC, DEFAULTS);
var FORMAT = PGRE.syncMerge.FORMAT;

console.log('\nThe format number');
check('FORMAT is a whole number from 1', typeof FORMAT === 'number' && FORMAT >= 1 && Math.floor(FORMAT) === FORMAT, FORMAT);
check('HISTORY counts up by one from 1, and no fingerprint comes twice', HISTORY.every(function (h, i) {
  return h.format === i + 1 && HISTORY.filter(function (o) { return o.fingerprint === h.fingerprint; }).length === 1;
}), HISTORY);
var last = HISTORY[HISTORY.length - 1];
check('FORMAT is the format of the last line of HISTORY', last.format === FORMAT, { FORMAT: FORMAT, last: last.format });
check('what this build accepts is what that line recorded', now === last.fingerprint,
  now === last.fingerprint ? undefined : 'it changed: raise FORMAT in js/sync-merge.js to ' + (last.format + 1) +
    ', and add { format: ' + (last.format + 1) + ", fingerprint: '" + now + "' } at the end of HISTORY in tools/test-sync-format.js");

console.log('\nThe fingerprint sees what it must, and only that');
function differs(what, merge, sync, defaults) {
  check(what, fingerprint(merge, sync, defaults) !== now);
}
function swap(text, from, to) {
  if (text.indexOf(from) === -1) throw new Error('not found: ' + from);
  return text.replace(from, to);
}
differs('a field type of the SPEC table', swap(MERGE, "correct: 'b'", "correct: 's'"), SYNC, DEFAULTS);
differs('a part that problems() requires', swap(MERGE, "'daysActive', 'cardReviews'", "'daysActive'"), SYNC, DEFAULTS);
differs('the limit of entries', swap(MERGE, 'var MAX_NODES = 4000000;', 'var MAX_NODES = 8000000;'), SYNC, DEFAULTS);
differs('the envelope check', MERGE, swap(SYNC, "k === '__proto__' || ", ''), DEFAULTS);
var other = JSON.parse(JSON.stringify(DEFAULTS));
other.settings.theme = 1;
differs('the type of a setting in store.defaults()', MERGE, SYNC, other);
other = JSON.parse(JSON.stringify(DEFAULTS));
other.newPart = [];
differs('a new part of store.defaults()', MERGE, SYNC, other);
check('a comment or white space does not count', fingerprint(swap(MERGE, '  function validate(st) {', '  // a note\n  function validate(st)  {'),
  swap(SYNC, '  function checkEnvelope(env, n) {', '  /* a note */\n  function checkEnvelope(env, n) {'), DEFAULTS) === now);
check('the merge itself does not count', fingerprint(swap(MERGE, '  function merge(', '  function merge2(x) {}\n  function merge('),
  SYNC, DEFAULTS) === now);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
