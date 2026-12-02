#!/usr/bin/env node
/* PGRE.gamify.levelInfo (js/gamify.js). A synced state can carry any xp, and
   Today shows the level, so the level must be found without a loop that runs
   once per level: xp = 1e300 must not freeze the page. The answer must stay
   exactly what the old loop gave.

   Run: node tools/test-level-info.js */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');

var root = path.resolve(__dirname, '..');
var src = fs.readFileSync(path.join(root, 'js', 'gamify.js'), 'utf8');
var passed = 0, failed = 0;
function assert(ok, what, detail) {
  if (ok) { passed++; return; }
  failed++;
  console.log('  FAIL — ' + what + (detail === undefined ? '' : '  [' + detail + ']'));
}

var ctx = { console: console, Math: Math };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx);
var g = ctx.PGRE.gamify;

/* The loop gamify.js had before: the definition of the level. */
function oldLevel(xp) {
  var n = 1;
  while (50 * (n + 1) * n <= xp) n++;
  return n;
}

// Every xp a student can really reach, one by one.
var wrong = 0, firstWrong = null, x;
for (x = 0; x <= 200000; x++) {
  var got = g.levelInfo(x);
  if (got.level !== oldLevel(x)) { wrong++; if (firstWrong === null) firstWrong = x + ': ' + got.level + ' vs ' + oldLevel(x); }
}
assert(wrong === 0, 'every xp from 0 to 200000 gives the level of the old loop', wrong + ' differ, first ' + firstWrong);

// Up to 1e9: around each threshold, and spread at random.
wrong = 0; firstWrong = null;
var samples = [];
for (var n = 2; 50 * n * (n - 1) <= 1e9; n += 7) {
  var t = 50 * n * (n - 1);
  samples.push(t - 1, t - 0.5, t, t + 0.5, t + 1);
}
var seed = 7;
for (var i = 0; i < 20000; i++) { seed = (seed * 1103515245 + 12345) % 2147483648; samples.push(Math.floor(seed / 2147483648 * 1e9)); }
samples.push(1e9, 999999999.5, -1, -1e9, 0.5, 99.999, 100);
samples.forEach(function (v) {
  var a = g.levelInfo(v).level, b = oldLevel(v);
  if (a !== b) { wrong++; if (firstWrong === null) firstWrong = v + ': ' + a + ' vs ' + b; }
});
assert(wrong === 0, samples.length + ' values up to 1e9 give the level of the old loop', wrong + ' differ, first ' + firstWrong);

// The other fields of the answer are unchanged for an ordinary xp.
var five = JSON.stringify(g.levelInfo(1234));
assert(five === JSON.stringify({ level: 5, title: 'Molecule', into: 234, span: 500, next: 1500, pct: 47 }), 'xp 1234: level, title, progress', five);

// Hostile values: an answer, quickly, and no error.
[1e300, Number.MAX_VALUE, Infinity, -Infinity, NaN, 1e18, 2e9].forEach(function (v) {
  var t0 = Date.now(), res = null, err = null;
  try {
    // A separate run with a time limit: the old loop never ends for these.
    ctx.__v = v;
    res = vm.runInContext('JSON.stringify(PGRE.gamify.levelInfo(__v))', ctx, { timeout: 1000 });
  } catch (e) { err = e.message; }
  assert(err === null, 'xp ' + v + ': answers without an error within a second', err);
  assert(Date.now() - t0 < 1000, 'xp ' + v + ': quickly', (Date.now() - t0) + ' ms');
});

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
