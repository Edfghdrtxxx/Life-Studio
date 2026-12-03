#!/usr/bin/env node
/* The data format number, FORMAT in js/sync-merge.js. Every version that
   sync sends names the format of the build that wrote it. A build takes
   nothing in from a version that names a newer format, and offers no way out
   over it (js/sync.js unseal, overUnusable): its rules may not be the rules of
   the newer build. That holds only if FORMAT is raised whenever what a build
   accepts changes. This test takes a fingerprint of all of it:
   - the structure: in js/sync.js, unseal and every declaration it reaches
     (gunzip and its size cap, checkEnvelope, writerFormat, ...); in
     js/sync-merge.js, the source of each export those reach through M (as the
     page exports it: a wrapper counts) and every declaration that reaches
     (validate, problems with its SPEC table, Q_FIELDS, T_FIELDS, M_FIELDS,
     ...). A name counts as reached when the code uses it, not after a dot.
     Comments, white space and the wording of messages in error calls and
     returns (see words()) do not count. Run with --show to list them.
   - the type of each part of PGRE.store.defaults() and of each setting there,
     which problems() compares a state with;
   - the behaviour: validate on tools/sync-format-sample.js (made-up data)
     and on variants of it: each value of another type, each field taken out,
     a field added to each record. Whether each passes is recorded.

   FORMAT protects only a version whose envelope this build can read. A change
   to how a version is sealed or packed, or to a size cap, stops an older
   build before it reads the envelope: there only the update check decides
   (20_docs/Project Docs/IPHONE-SYNC.md, Known open items).

   When the fingerprint changes: raise FORMAT in js/sync-merge.js by one, and
   add a line { format, scheme, fingerprint } at the end of HISTORY below.
   Never change a line that is there: a build with that format exists. A
   fingerprint may come again under another format (a change taken back).

   To change how this file takes the fingerprint (SCHEME), in a change where
   no file in js/ changes:
   1. Keep the scheme in use, N, as a frozen copy: from the commit that added
      its line, take this file as tools/sync-format-schemeN.js and the sample
      as tools/sync-format-schemeN-sample.js (git show COMMIT:tools/...), and
      add  N: require('./sync-format-schemeN.js').value  to SCHEMES. Never
      edit a kept copy.
   2. Change this file, raise SCHEME by one, and add a line with the same
      format and the new fingerprint.
   Each scheme from 3 on with a line of the format in use must stay in
   SCHEMES and still give the value of its line, or the test fails: a new
   scheme cannot hide a change of the checks. Once FORMAT is raised, the kept
   copies can go.

   Run: node tools/test-sync-format.js [--show] */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');
var crypto = require('crypto');

var ROOT = path.resolve(__dirname, '..');

var SCHEME = 3;
var HISTORY = [
  { format: 1, fingerprint: '663beaf7ac4be112' },   // scheme 1
  { format: 1, scheme: 2, fingerprint: '4144a7a8b71cd244' },
  { format: 1, scheme: 3, fingerprint: '6fe63522062bed8c' }
];

var passed = 0, failed = 0;
function check(what, ok, detail) {
  if (ok) { passed++; console.log('  ok  — ' + what); return; }
  failed++;
  console.log('  FAIL — ' + what + (detail === undefined ? '' : '  ' + JSON.stringify(detail)));
}

function read(f) { return fs.readFileSync(path.join(ROOT, f), 'utf8'); }

/* js/store.js and a text of js/sync-merge.js in a fresh page. */
function load(mergeText) {
  var noStore = { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} };
  var sandbox = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout, Promise: Promise,
    localStorage: noStore,
    window: { addEventListener: function () {}, indexedDB: null, localStorage: noStore }
  };
  sandbox.window.PGRE = {};
  sandbox.PGRE = sandbox.window.PGRE;
  vm.createContext(sandbox);
  vm.runInContext(read('js/store.js'), sandbox, { filename: 'js/store.js' });
  vm.runInContext(mergeText, sandbox, { filename: 'js/sync-merge.js' });
  return sandbox.PGRE;
}

/* Code without comments and white space. */
function bare(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1').replace(/\s+/g, '');
}
function kind(v) { return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v; }
function types(o) { return Object.keys(o).sort().map(function (k) { return k + ':' + kind(o[k]); }).join(','); }
function sha(text) { return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16); }

/* The code without the wording of its messages. A quoted text with a letter
   and white space in it becomes '~' only where it is surely a message:
   - inside the arguments of a call to one of SINKS (any depth: a + or a ?:
     there builds the message);
   - as the whole value of a return: return 'text'; or return ['text'];
   Every other text counts, also a message elsewhere (var broken = '...' in
   js/sync.js unseal, var at = '...' in js/sync-merge.js problems): a change
   of wording there needs a raise, a change of data never passes. A text of
   one word counts everywhere (stop('unusable', ...) gives a code that sync
   decides on). Comments, regular expressions and template texts (`...`)
   stay as they are. Scheme 3 takes the fingerprint of this. `change`, for
   the checks below, gives another text for each message. */
var SINKS = ['unusable', 'stop', 'wait', 'fault', 'sorry', 'bad', 'Error'];
var SINK = new RegExp('(?:^|[^\\w$.])(?:' + SINKS.join('|') + ')\\s*$');
function templateEnd(text, i) {   // i: the opening `; gives the index after the closing one
  var j = i + 1, n = text.length;
  while (j < n) {
    var c = text[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '`') return j + 1;
    if (c === '$' && text[j + 1] === '{') {
      var depth = 1;
      j += 2;
      while (j < n && depth) {
        var d = text[j];
        if (d === '`') { j = templateEnd(text, j); continue; }
        if (d === '\'' || d === '"') {
          j++;
          while (j < n && text[j] !== d && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
        } else if (d === '{') depth++;
        else if (d === '}') depth--;
        j++;
      }
      continue;
    }
    j++;
  }
  return n;
}
function words(text, change) {
  var out = '', i = 0, n = text.length, last = '', open = [];   // S: a call to a sink, P: other (, B: {
  while (i < n) {
    var ch = text[i], two = text.substr(i, 2), end;
    if (two === '//' || two === '/*') {
      end = two === '//' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2) + 2;
      if (end < 2) end = n;
      out += text.slice(i, end); i = end; continue;
    }
    if (ch === '`') { end = templateEnd(text, i); out += text.slice(i, end); i = end; last = ch; continue; }
    if (ch === '(') open.push(SINK.test(out.slice(-40)) ? 'S' : 'P');
    else if (ch === '{') open.push('B');
    else if (ch === ')' || ch === '}') open.pop();
    if (ch === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.indexOf(last) >= 0 || /\breturn\s*$/.test(out.slice(-20)))) {
      var j = i + 1, inClass = false;   // a regular expression
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '[') inClass = true; else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) break;
        j++;
      }
      out += text.slice(i, j + 1); i = j + 1; last = '/'; continue;
    }
    if (ch === '\'' || ch === '"') {
      var k = i + 1;
      while (k < n && text[k] !== ch && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
      var quoted = text.slice(i, k + 1), inner = quoted.slice(1, -1);
      var inSink = open.join('').replace(/^.*B/, '').indexOf('S') >= 0;   // no { since the call: not a function body
      var message = inSink ||
        (/(?:^|[^\w$.])return\s*\[?\s*$/.test(out.slice(-30)) && /^\s*\]?\s*;/.test(text.slice(k + 1, k + 20)));
      out += message && /\s/.test(inner) && /[A-Za-z]/.test(inner) ? (change ? change(quoted) : '\'~\'') : quoted;
      i = k + 1; last = ch; continue;
    }
    out += ch;
    if (!/\s/.test(ch)) last = ch;
    i++;
  }
  return out;
}

/* ——— The structure ——— */

/* The statements of a module, two spaces in: each from a line that starts a
   declaration (or a comment, or the return of the exports) to the next. */
function chunks(text) {
  var out = [], cur = null;
  text.split('\n').forEach(function (l) {
    if (/^(\S|  (var |function |return |\/\*|\/\/))/.test(l)) { cur = { i: out.length, text: '' }; out.push(cur); }
    if (cur) cur.text += l + '\n';
  });
  var byName = {};
  out.forEach(function (c) {
    c.code = c.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1').trim();
    declared(c.code).forEach(function (n) { byName[n] = c; });
  });
  return { list: out, byName: byName };
}
/* The names a statement declares: function NAME, or var A = ..., B = ... */
function declared(code) {
  var m = /^function ([A-Za-z_$][\w$]*)\(/.exec(code);
  if (m) return [m[1]];
  if (!/^var /.test(code)) return [];
  var names = [], depth = 0, start = 4, q = null;
  for (var i = 4; i < code.length; i++) {
    var ch = code[i];
    if (q) { if (ch === '\\') i++; else if (ch === q) q = null; continue; }
    if (ch === '\'' || ch === '"') q = ch;
    else if ('([{'.indexOf(ch) >= 0) depth++;
    else if (')]}'.indexOf(ch) >= 0) depth--;
    else if (!depth && (ch === ',' || ch === ';')) {
      var n = /^\s*([A-Za-z_$][\w$]*)/.exec(code.slice(start, i));
      if (n) names.push(n[1]);
      start = i + 1;
      if (ch === ';') break;
    }
  }
  return names;
}
var WORDS = ('break case catch continue default delete do else false finally for function if in instanceof new null ' +
  'return switch this throw true try typeof undefined var void while').split(' ');
/* The names a piece of code uses: not after a dot, not inside text. */
function used(code) {
  var plain = code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, '""');
  var out = {};
  (plain.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) || []).forEach(function (n) { if (WORDS.indexOf(n) < 0) out[n] = 1; });
  return Object.keys(out);
}
/* The statements of a module that `roots` reach, in file order. */
function reach(mod, roots) {
  var seen = {}, todo = roots.slice();
  while (todo.length) {
    var c = mod.byName[todo.shift()];
    if (!c || seen[c.i]) continue;
    seen[c.i] = c;
    todo = todo.concat(used(c.code));
  }
  return Object.keys(seen).map(Number).sort(function (a, b) { return a - b; }).map(function (i) { return seen[i]; });
}

/* What a build accepts, as text: the statements of js/sync.js that unseal
   reaches; the exports of js/sync-merge.js they use through M (their source as
   the page sees it), and the statements of js/sync-merge.js those reach. */
function structure(mergeText, syncText, PGRE) {
  var S = chunks(syncText), Mx = chunks(mergeText), ex = PGRE.syncMerge;
  var inSync = reach(S, ['unseal']), out = [], names = [];
  var viaM = {};
  inSync.forEach(function (c) {
    out.push(bare(c.code));
    names.push('js/sync.js ' + declared(c.code).join(', '));
    (c.code.match(/\bM\.([A-Za-z_$][\w$]*)/g) || []).forEach(function (m) { viaM[m.slice(2)] = 1; });
  });
  var roots = [];
  Object.keys(viaM).sort().forEach(function (name) {
    if (name === 'FORMAT') return;   // the number itself
    var v = ex[name], src = typeof v === 'function' ? v.toString() : JSON.stringify(v);
    out.push(name + '=' + bare(src));
    names.push('export ' + name);
    roots = roots.concat(used(src));
  });
  reach(Mx, roots).forEach(function (c) {
    out.push(bare(c.code));
    names.push('js/sync-merge.js ' + declared(c.code).join(', '));
  });
  return { text: out.join('\n'), names: names };
}

/* ——— The behaviour ——— */

/* This file reads sync-format-sample.js; a kept copy sync-format-schemeN.js
   reads its own copy, sync-format-schemeN-sample.js. */
var ME = path.basename(__filename, '.js');
var SAMPLE = JSON.parse(JSON.stringify(require('./' + (ME === 'test-sync-format' ? 'sync-format' : ME) + '-sample.js')));
/* The sample and its variants, always in the same order: each value of
   another type, each field taken out, a field added to each record. */
function variants(sample) {
  var out = [sample];
  function at(root, keys) { var o = root; keys.forEach(function (k) { o = o[k]; }); return o; }
  function variant(keys, change) {
    var copy = JSON.parse(JSON.stringify(sample));
    change(at(copy, keys.slice(0, -1)), keys[keys.length - 1]);
    out.push(copy);
  }
  (function walk(v, keys) {
    if (keys.length) {
      variant(keys, function (o, k) {
        var x = o[k];
        o[k] = typeof x === 'number' ? 'text' : typeof x === 'string' ? 7 : typeof x === 'boolean' ? 'yes' : x === null ? {} : 7;
      });
      if (!Array.isArray(at(sample, keys.slice(0, -1)))) variant(keys, function (o, k) { delete o[k]; });
    }
    if (v && typeof v === 'object') {
      if (!Array.isArray(v)) variant(keys.concat(['zzAdded']), function (o, k) { o[k] = 'text'; });
      Object.keys(v).forEach(function (k) { walk(v[k], keys.concat([k])); });
    }
  })(sample, []);
  return out;
}
var VARIANTS = variants(SAMPLE);
function behaviour(validate) {
  return VARIANTS.map(function (v) {
    var r;
    try { r = validate(JSON.parse(JSON.stringify(v))); } catch (e) { r = 'threw'; }
    return r == null ? '1' : '0';
  }).join('');
}

/* ——— The fingerprint ——— */

function fingerprint(mergeText, syncText, opts) {
  if (!(opts && opts.wording)) { mergeText = words(mergeText); syncText = words(syncText); }   // scheme 3
  var PGRE = load(mergeText), defaults = (opts && opts.defaults) || PGRE.store.defaults();
  var s = structure(mergeText, syncText, PGRE);
  var parts = [s.text, types(defaults) + '|settings|' + types(defaults.settings || {})];
  if (!(opts && opts.quick)) parts.push(behaviour(PGRE.syncMerge.validate));
  return { value: sha(parts.join('\n')), names: s.names, structure: sha(parts.slice(0, 2).join('\n')) };
}

/* The kept schemes: N: require('./sync-format-schemeN.js').value (see the
   top of this file). Schemes 1 and 2 read the wording of messages and are not
   kept: on the code of their last lines (js/ as at 4600f5e, the commit that
   added line 2) they gave 663beaf7ac4be112 and 4144a7a8b71cd244, the values
   of those lines, on the commit that added the line of scheme 3, so the
   checks did not change with scheme 3; and scheme 3 reads all they read. */
var SCHEMES = {};

/* What is wrong with a history: each line adds one to the format (a raise),
   or one to the scheme with the same format (the same checks, taken another
   way); the last line is the format and scheme in use and has the value taken
   now; each older scheme from 3 on with a line of the format in use is kept
   in SCHEMES (`older`: what each kept scheme gives now), and still gives the
   value of its line. */
function historyProblems(history, format, scheme, now, older) {
  var out = [];
  history.forEach(function (h, i) {
    var sc = h.scheme || 1, p = history[i - 1], psc = p && (p.scheme || 1);
    if (!(typeof h.fingerprint === 'string' && h.fingerprint)) out.push('line ' + (i + 1) + ' has no fingerprint');
    if (!p) { if (h.format !== 1 || sc !== 1) out.push('line 1 is not format 1, scheme 1'); return; }
    var raise = h.format === p.format + 1 && sc === psc, anew = h.format === p.format && sc === psc + 1;
    if (!raise && !anew) out.push('line ' + (i + 1) + ' does not add one to the format or to the scheme');
  });
  var last = history[history.length - 1];
  if (!last || last.format !== format || (last.scheme || 1) !== scheme) {
    out.push('the last line is not format ' + format + ', scheme ' + scheme);
  } else if (last.fingerprint !== now) {
    out.push('the checks changed: raise FORMAT in js/sync-merge.js to ' + (format + 1) + ', and add { format: ' +
      (format + 1) + ', scheme: ' + scheme + ", fingerprint: '" + now + "' } at the end of HISTORY. Raise SCHEME " +
      'instead only when no file in js/ changed and only the way this file takes the fingerprint did (see the top of this file)');
  }
  history.forEach(function (h) {
    var sc = h.scheme || 1;
    if (h.format !== format || sc === scheme || sc === 1 || sc === 2) return;   // schemes 1 and 2: see SCHEMES
    if (!older || !Object.prototype.hasOwnProperty.call(older, sc)) {
      out.push('scheme ' + sc + ' has a line with format ' + format + ', so a copy of it must stay in SCHEMES');
    } else if (older[sc] !== h.fingerprint) {
      out.push('scheme ' + sc + ' no longer gives ' + h.fingerprint + ' for format ' + format + ' (now ' + older[sc] +
        '): the checks changed, so raise FORMAT. Or its copy (tools/sync-format-scheme' + sc + '.js, or its sample ' +
        'file) was changed: a kept copy is never edited; take it again from the commit that added the line of scheme ' + sc);
    }
  });
  return out;
}

module.exports = { value: function (mergeText, syncText) { return fingerprint(mergeText, syncText).value; } };
if (require.main !== module) return;   // a kept copy: only its fingerprint

var MERGE = read('js/sync-merge.js'), SYNC = read('js/sync.js');
var PGRE = load(MERGE), FORMAT = PGRE.syncMerge.FORMAT;
var now = fingerprint(MERGE, SYNC);
if (process.argv.indexOf('--show') >= 0) console.log(now.names.join('\n'));
var older = {};
Object.keys(SCHEMES).forEach(function (sc) { older[sc] = SCHEMES[sc](MERGE, SYNC); });

console.log('\nThe format number');
check('FORMAT is a whole number from 1', typeof FORMAT === 'number' && FORMAT >= 1 && Math.floor(FORMAT) === FORMAT, FORMAT);
var wrong = historyProblems(HISTORY, FORMAT, SCHEME, now.value, older);
check('HISTORY: what this build accepts is what its last line recorded', !wrong.length, wrong);

console.log('\nThe rules of HISTORY');
function rules(what, history, format, scheme, value, olderValues, ok) {
  var got = historyProblems(history, format, scheme, value, olderValues);
  check(what, ok ? !got.length : got.length > 0, got);
}
rules('a change taken back: the same fingerprint under a later format', [
  { format: 1, fingerprint: 'a' }, { format: 2, fingerprint: 'b' }, { format: 3, fingerprint: 'a' }], 3, 1, 'a', {}, true);
rules('the last line must have the value taken now', [
  { format: 1, fingerprint: 'a' }, { format: 2, fingerprint: 'b' }], 2, 1, 'a', {}, false);
rules('a line cannot raise the format and the scheme at once', [
  { format: 1, fingerprint: 'a' }, { format: 2, scheme: 2, fingerprint: 'c' }], 2, 2, 'c', {}, false);
rules('a format cannot be left out', [
  { format: 1, fingerprint: 'a' }, { format: 3, fingerprint: 'c' }], 3, 1, 'c', {}, false);
var FOUR = [{ format: 1, fingerprint: 'a' }, { format: 1, scheme: 2, fingerprint: 'b' },
  { format: 1, scheme: 3, fingerprint: 'c' }, { format: 1, scheme: 4, fingerprint: 'd' }];
rules('schemes 1 and 2 need no copy', FOUR.slice(0, 3), 1, 3, 'c', {}, true);
rules('a new scheme, while the kept copy of the one before still gives its value', FOUR, 1, 4, 'd', { 3: 'c' }, true);
rules('a new scheme cannot hide a change that the kept copy sees', FOUR, 1, 4, 'd', { 3: 'x' }, false);
rules('a new scheme cannot leave the one before out of SCHEMES', FOUR, 1, 4, 'd', {}, false);
rules('nor an older one of the format in use', FOUR.concat([{ format: 1, scheme: 5, fingerprint: 'e' }]), 1, 5, 'e', { 4: 'd' }, false);
rules('a kept copy can go once the format is raised', FOUR.concat([{ format: 2, scheme: 4, fingerprint: 'e' }]), 2, 4, 'e', {}, true);

console.log('\nThe fingerprint sees what it must, and only that');
var quick = fingerprint(MERGE, SYNC, { quick: true }).structure;
function swap(text, from, to) {
  return text === null || text.indexOf(from) === -1 ? null : text.replace(from, to);
}
function differs(what, merge, sync, defaults) {
  if (merge === null || sync === null) return check(what, false, 'its text is not in the file any more: update this check');
  check(what, fingerprint(merge, sync, { quick: true, defaults: defaults }).structure !== quick);
}
function same(what, merge, sync) {
  if (merge === null || sync === null) return check(what, false, 'its text is not in the file any more: update this check');
  check(what, fingerprint(merge, sync, { quick: true }).structure === quick);
}
differs('a field type of the SPEC table', swap(MERGE, "correct: 'b'", "correct: 's'"), SYNC);
differs('a part that problems() requires', swap(MERGE, "'daysActive', 'cardReviews'", "'daysActive'"), SYNC);
differs('the limit of entries', swap(MERGE, 'var MAX_NODES = 4000000;', 'var MAX_NODES = 8000000;'), SYNC);
differs('Q_FIELDS gains a field', swap(MERGE, "var Q_FIELDS = ['attempts', 'correct'];", "var Q_FIELDS = ['attempts', 'correct', 'seen'];"), SYNC);
differs('M_FIELDS gains a field', swap(MERGE, "var M_FIELDS = ['misses', 'solves'];", "var M_FIELDS = ['misses', 'solves', 'guesses'];"), SYNC);
differs('T_FIELDS drops xp', swap(MERGE, "var T_FIELDS = ['attempted', 'correct', 'xp'];", "var T_FIELDS = ['attempted', 'correct'];"), SYNC);
differs('the exported validate wrapped in a stricter check', swap(MERGE, '    validate: validate,',
  '    validate: function (st) { return st && st.extra ? "extra" : validate(st); },'), SYNC);
differs('the envelope check', MERGE, swap(SYNC, "k === '__proto__' || ", ''));
differs('a new refusal in unseal after checkEnvelope', MERGE, swap(SYNC, 'try { checkEnvelope(env, n); }',
  'try { checkEnvelope(env, n); if (env.extra) throw unusable("extra", true); }'));
differs('the size cap', MERGE, swap(SYNC, 'var MAX_UNPACKED = 20 * 1024 * 1024', 'var MAX_UNPACKED = 40 * 1024 * 1024'));
var other = JSON.parse(JSON.stringify(PGRE.store.defaults()));
other.settings.theme = 1;
differs('the type of a setting in store.defaults()', MERGE, SYNC, other);
other = JSON.parse(JSON.stringify(PGRE.store.defaults()));
other.newPart = [];
differs('a new part of store.defaults()', MERGE, SYNC, other);
same('a comment or white space does not count', swap(MERGE, '  function validate(st) {', '  // a note\n  function validate(st)  {'),
  swap(SYNC, '  function checkEnvelope(env, n) {', '  /* a note */\n  function checkEnvelope(env, n) {'));
same('the merge itself does not count', swap(MERGE, '  function merge(', '  function merge2(x) { return x; }\n  function merge('), SYNC);
same('the way out does not count', MERGE, swap(SYNC, '  function rescue() {', '  function rescue2() { return 1; }\n  function rescue() {'));
function reword(quoted) { return quoted[0] + 'In other words, ' + quoted.slice(1); }
var reworded = [words(MERGE, reword), words(SYNC, reword)];
same('the wording of the messages does not count', reworded[0], reworded[1]);
check('... though it changes the code: messages in ' + SINKS.join(', ') + ' and returns',
  reworded[0] !== MERGE && reworded[1] !== SYNC &&
  fingerprint(reworded[0], reworded[1], { quick: true, wording: true }).structure !==
  fingerprint(MERGE, SYNC, { quick: true, wording: true }).structure);
differs('a quoted name still counts', MERGE, swap(SYNC, "k === '__proto__'", "k === '__proto_x'"));
var counted = [
  "if (env.app !== 'Life Studio') x();", "var KEY = 'life studio key';", "o['a b'] = 1;", "var o = { 'a b': 1 };",
  "if (s.indexOf('a b') >= 0) x();", "switch (s) { case 'a b': x(); }", "var p = new RegExp('a b');",
  "throw unusable('one');", "throw stop('code', `a b ${'c d'}`);", "x.stop('a b');",
  "wait('x', function () { return y === 'a b'; });", "return 'a b' + x;", "e.message = 'a b';"];
check('words(): a text with a space counts outside a message position', counted.filter(function (c) {
  return words(c) !== c;
}).length === 0, counted.filter(function (c) { return words(c) !== c; }));
var blanked = [
  ["throw unusable('Too big: ' + n, true);", "throw unusable('~' + n, true);"],
  ["return stop('code', a ? 'b c' : 'd e');", "return stop('code', a ? '~' : '~');"],
  ["if (x) bad(k + ', field ' + f);", "if (x) bad(k + '~' + f);"],
  ["throw new Error(\"two words\");", "throw new Error('~');"],
  ["return 'nested too deep';", "return '~';"], ["return ['not a study state'];", "return ['~'];"],
  ["// it's 'a note'\nvar r = /'[^']* x/g; /* 'not code' */ bad('a b');", "// it's 'a note'\nvar r = /'[^']* x/g; /* 'not code' */ bad('~');"]];
check('words(): a text with a letter and a space becomes ~ in a message position', blanked.every(function (b) {
  return words(b[0]) === b[1];
}), blanked.filter(function (b) { return words(b[0]) !== b[1]; }).map(function (b) { return words(b[0]); }));
check('the behaviour is the same on the code without wording',
  behaviour(load(words(MERGE)).syncMerge.validate) === behaviour(PGRE.syncMerge.validate));
var bits = behaviour(PGRE.syncMerge.validate);
check('the behaviour: the sample passes, and so do some variants and not others',
  bits[0] === '1' && bits.indexOf('0') > 0 && bits.indexOf('1', 1) > 0, [bits.length, bits.slice(0, 40)]);
check('the behaviour sees a check that refuses more', behaviour(function (st) {
  return PGRE.syncMerge.validate(st) || (st.xp === 4321 ? 'xp' : null);
}) !== bits);
var looser = swap(MERGE, "var T_FIELDS = ['attempted', 'correct', 'xp'];", "var T_FIELDS = ['attempted', 'correct'];");
check('the behaviour sees T_FIELDS drop xp', looser !== null && behaviour(load(looser).syncMerge.validate) !== bits);

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
