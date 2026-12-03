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
     Comments, white space and the wording of messages (see words()) do not
     count. Run with --show to list them.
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
   add a line { format, scheme, fingerprint } at the end of HISTORY below. When
   only the way this file takes the fingerprint changes, and no file in js/
   changes in the same change, raise SCHEME instead and add a line with the
   same format. Put the code of the scheme before into SCHEMES: each scheme
   with a line of the format in use must stay there (the test fails without
   it), and must still give the value recorded for it, so a new scheme cannot
   hide a change of the checks. Schemes 1 and 2 read the wording of messages:
   what they give on the code without wording is in withoutWording of the
   line of scheme 3 (taken while they still gave the values of their own
   lines; --values prints it). Once FORMAT is raised, the schemes before the
   one in use can go. Never change a line that is there: a build with that
   format exists. A fingerprint may come again under another format (a change
   taken back).

   Run: node tools/test-sync-format.js [--show] [--values] */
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
  { format: 1, scheme: 3, fingerprint: '3241b33b0fdedde5',
    withoutWording: { 1: 'bcd4c05151357de7', 2: '3241b33b0fdedde5' } }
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

/* The code without the wording of its messages: each quoted text with a
   letter and white space in it becomes '~' (comments, regular expressions,
   'use strict' and a text of only spaces and signs stay). A message can then
   change without a raise of FORMAT; a quoted name or type ('__proto__',
   'string', 'b') still counts. Scheme 3 takes the fingerprint of this.
   `change`, for the checks below, gives another text for each message. */
function words(text, change) {
  var out = '', i = 0, n = text.length, last = '';
  while (i < n) {
    var ch = text[i], two = text.substr(i, 2), end;
    if (two === '//' || two === '/*') {
      end = two === '//' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2) + 2;
      if (end < 2) end = n;
      out += text.slice(i, end); i = end; continue;
    }
    if (ch === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.indexOf(last) >= 0 || /\breturn\s*$/.test(out))) {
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
      out += /\s/.test(inner) && /[A-Za-z]/.test(inner) && inner !== 'use strict' ? (change ? change(quoted) : '\'~\'') : quoted;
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

var SAMPLE = JSON.parse(JSON.stringify(require('./sync-format-sample.js')));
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

/* Scheme 1 (format 1, 2026-12-02): fixed lists of lines and functions. Kept
   while a line of it has the format in use: a line of a newer scheme with the
   same format is only right while this one still gives its recorded value. */
function scheme1(mergeText, syncText) {
  function fn(text, name) {
    var start = text.indexOf('\n  function ' + name + '(');
    if (start === -1) throw new Error('no function ' + name);
    return text.slice(start, text.indexOf('\n  }\n', start) + 4);
  }
  function line(text, start) {
    var at = text.indexOf('\n  ' + start);
    if (at === -1) throw new Error('no line ' + start);
    return text.slice(at, text.indexOf('\n', at + 1));
  }
  var defaults = load(mergeText).store.defaults();
  var merge = ['var DEVICE_KEYS', 'var MAX_DEPTH', 'var MAX_NODES', 'var CAP', 'var MAX_EXAM', 'function own(',
    'function isObj(', 'function badKey('].map(function (s) { return line(mergeText, s); }).join('') +
    ['scan', 'validate', 'problems'].map(function (n) { return fn(mergeText, n); }).join('');
  return sha(bare(merge) + '\n' + bare(fn(syncText, 'checkEnvelope')) + '\n' +
    types(defaults) + '|settings|' + types(defaults.settings || {}));
}
/* Scheme 2 (format 1, 2026-12-02): scheme 3 with the wording of messages. */
function scheme2(mergeText, syncText) { return fingerprint(mergeText, syncText, { wording: true }).value; }
var SCHEMES = { 1: scheme1, 2: scheme2 };

/* What is wrong with a history: each line adds one to the format (a raise),
   or one to the scheme with the same format (the same checks, taken another
   way); the last line is the format and scheme in use and has the value taken
   now; each older scheme with a line of the format in use is still in
   SCHEMES, and still gives the value recorded for it. `older` holds what the
   kept schemes give on the code without wording. Schemes 1 and 2 read the
   wording, so their own lines do not hold that value: for them the first
   line of the format that notes it in withoutWording counts, and a later
   line cannot note it anew. */
var WORDING = { 1: 1, 2: 1 };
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
  var inUse = history.filter(function (h) { return h.format === format; }), missing = {};
  inUse.forEach(function (h) {
    var sc = h.scheme || 1;
    if (sc !== scheme && !(older && Object.prototype.hasOwnProperty.call(older, sc))) missing[sc] = 1;
  });
  Object.keys(missing).forEach(function (sc) {
    out.push('scheme ' + sc + ' has a line with format ' + format + ', so its code must stay in SCHEMES');
  });
  Object.keys(older || {}).forEach(function (sc) {
    var mine = inUse.filter(function (h) { return (h.scheme || 1) === +sc; }).slice(-1)[0];
    if (!mine || +sc === scheme) return;
    var noted = WORDING[sc] && inUse.filter(function (h) {
      return h.withoutWording && typeof h.withoutWording[sc] === 'string';
    })[0];
    var want = noted ? noted.withoutWording[sc] : mine.fingerprint;
    if (want !== older[sc]) {
      out.push('scheme ' + sc + ' no longer gives ' + want + ' for format ' + format + ' (now ' + older[sc] +
        '): the checks changed, so raise FORMAT');
    }
  });
  return out;
}

var MERGE = read('js/sync-merge.js'), SYNC = read('js/sync.js');
var PGRE = load(MERGE), FORMAT = PGRE.syncMerge.FORMAT;
var now = fingerprint(MERGE, SYNC);
if (process.argv.indexOf('--show') >= 0) console.log(now.names.join('\n'));
var older = {};   // the kept schemes, on the code without wording
Object.keys(SCHEMES).forEach(function (sc) { older[sc] = SCHEMES[sc](words(MERGE), words(SYNC)); });
if (process.argv.indexOf('--values') >= 0) console.log(JSON.stringify({ fingerprint: now.value, withoutWording: older }));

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
rules('a new scheme with the same format, while the older scheme still gives its value', [
  { format: 1, fingerprint: 'a' }, { format: 1, scheme: 2, fingerprint: 'c' }], 1, 2, 'c', { 1: 'a' }, true);
rules('a new scheme cannot hide a change that the older scheme sees', [
  { format: 1, fingerprint: 'a' }, { format: 1, scheme: 2, fingerprint: 'c' }], 1, 2, 'c', { 1: 'x' }, false);
rules('a line cannot raise the format and the scheme at once', [
  { format: 1, fingerprint: 'a' }, { format: 2, scheme: 2, fingerprint: 'c' }], 2, 2, 'c', {}, false);
rules('a format cannot be left out', [
  { format: 1, fingerprint: 'a' }, { format: 3, fingerprint: 'c' }], 3, 1, 'c', {}, false);
var THREE = [{ format: 1, fingerprint: 'a' }, { format: 1, scheme: 2, fingerprint: 'c' },
  { format: 1, scheme: 3, fingerprint: 'd', withoutWording: { 1: 'a2', 2: 'c2' } }];
rules('a new scheme cannot take an older scheme of the format in use out of SCHEMES', THREE, 1, 3, 'd', { 1: 'a2' }, false);
rules('an older scheme can go once the format is raised', [
  { format: 1, fingerprint: 'a' }, { format: 1, scheme: 2, fingerprint: 'c' }, { format: 2, scheme: 2, fingerprint: 'e' }],
  2, 2, 'e', {}, true);
rules('schemes 1 and 2 give what was noted for them without wording', THREE, 1, 3, 'd', { 1: 'a2', 2: 'c2' }, true);
rules('a change that scheme 1 sees without wording', THREE, 1, 3, 'd', { 1: 'x', 2: 'c2' }, false);
rules('a later line cannot note a value without wording anew', THREE.concat([
  { format: 1, scheme: 4, fingerprint: 'f', withoutWording: { 1: 'a3', 2: 'c3' } }]), 1, 4, 'f', { 1: 'a3', 2: 'c3', 3: 'd' }, false);
rules('a note cannot replace the line of scheme 3', THREE.concat([
  { format: 1, scheme: 4, fingerprint: 'f', withoutWording: { 3: 'x' } }]), 1, 4, 'f', { 1: 'a2', 2: 'c2', 3: 'x' }, false);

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
check('... and scheme 2, which reads the wording, sees that change', scheme2(reworded[0], reworded[1]) !== scheme2(MERGE, SYNC));
check('... and the kept schemes do not see it on the code without wording', Object.keys(SCHEMES).every(function (sc) {
  return SCHEMES[sc](words(reworded[0]), words(reworded[1])) === older[sc];
}));
differs('a quoted name still counts', MERGE, swap(SYNC, "k === '__proto__'", "k === '__proto_x'"));
var sample = "'use strict'; var a = x + ' ' + 'b'; throw y('Too big: ' + n); // it's 'a note'\n" +
  "var r = /'[^']* x/g; /* 'not code' */ return \"two words\";";
check('words(): only quoted text with a letter and white space changes', words(sample) ===
  "'use strict'; var a = x + ' ' + 'b'; throw y('~' + n); // it's 'a note'\n" +
  "var r = /'[^']* x/g; /* 'not code' */ return '~';", words(sample));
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
