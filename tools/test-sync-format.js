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
     Comments, white space outside quoted texts, and the wording of messages
     in error calls (see words()) do not count.
     Run with --show to list them. The test also fails on code that this
     reading would miss: code outside what it reads that writes to a name it
     reads, a comment line two spaces in inside a function, a var without its
     ;, a declaration after another on one line, a name declared twice, a
     const, let, class or async two spaces in, an export it reads that is not
     plain data, and a text that words() takes out in what it reads of
     js/sync-merge.js.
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
   no file in js/ changes (this test cannot check that):
   1. Before you change this file, keep the scheme in use, N, as a frozen
      copy: copy this file as tools/sync-format-schemeN.js and
      tools/sync-format-sample.js as tools/sync-format-schemeN-sample.js, as
      they are while the test passes. The test loads each kept copy by its
      number. Never edit a kept copy.
   2. Change this file, raise SCHEME by one, and add a line with the same
      format and the new fingerprint.
   Each scheme from 3 on with a line of the format in use must keep its copy
   and still give the value of its line, or the test fails: a new scheme
   cannot hide a change that the kept copy sees. A kept copy sees only what it
   reads, so a change to js/ in the same change as a new scheme can pass
   unseen. Once FORMAT is raised, the kept copies can go.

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
  { format: 1, scheme: 3, fingerprint: '8e5d7fc55ea96728' },
  { format: 2, scheme: 3, fingerprint: 'd99dceae54da5758' }
];

var passed = 0, failed = 0;
function check(what, ok, detail) {
  if (ok) { passed++; console.log('  ok  — ' + what); return; }
  failed++;
  console.log('  FAIL — ' + what + (detail === undefined ? '' : '  ' + JSON.stringify(detail)));
}

function read(f) { return fs.readFileSync(path.join(ROOT, f), 'utf8'); }

/* js/store.js and a text of js/sync-merge.js in a fresh page. A kept copy
   is given this loader (see value below), so a new browser name that
   js/store.js needs is added here only. */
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

/* Code without comments and without white space outside quoted texts. */
function bare(code) {
  return lex(code).map(function (p) {
    return p.kind === 'comment' ? '' : p.kind === 'code' ? p.text.replace(/\s/, '') : p.text;
  }).join('');
}
/* Code without comments. */
function strip(code) {
  return lex(code).map(function (p) { return p.kind === 'comment' ? '' : p.text; }).join('');
}
function kind(v) { return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v; }
function types(o) { return Object.keys(o).sort().map(function (k) { return k + ':' + kind(o[k]); }).join(','); }
function sha(text) { return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16); }

/* The code in pieces, in order: { kind, text, at, seen }. kind is comment,
   quote ('...' or "..."), template (`...`), regex, or code (one character);
   at is where the piece starts; seen is what the code before a later piece
   shows of it (a comment is a space, a text is empty quotes). */
function lex(text) {
  var out = [], i = 0, n = text.length, last = '', tail = '', end;
  function put(kind, to, seen) {
    out.push({ kind: kind, text: text.slice(i, to), at: i, seen: seen });
    tail = (tail + seen).slice(-30);
    i = to;
  }
  while (i < n) {
    var ch = text[i], two = text.substr(i, 2);
    if (two === '//' || two === '/*') {
      end = two === '//' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2) + 2;
      put('comment', end < 2 ? n : end, ' ');
    } else if (ch === '`') {
      put('template', templateEnd(text, i), '``'); last = ch;
    } else if (ch === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.indexOf(last) >= 0 ||
        /(?:^|[^\w$.])return\s*$/.test(tail)) && !/(?:\+\+|--)\s*$/.test(tail)) {
      var inClass = false;
      for (end = i + 1; end < n && text[end] !== '\n'; end++) {
        if (text[end] === '\\') end++;
        else if (text[end] === '[') inClass = true;
        else if (text[end] === ']') inClass = false;
        else if (text[end] === '/' && !inClass) break;
      }
      put('regex', end + 1, '/./'); last = '/';
    } else if (ch === '\'' || ch === '"') {
      for (end = i + 1; end < n && text[end] !== ch && text[end] !== '\n'; end++) if (text[end] === '\\') end++;
      put('quote', end + 1, '""'); last = ch;
    } else {
      put('code', i + 1, ch);
      if (!/\s/.test(ch)) last = ch;
    }
  }
  return out;
}

/* The code without the wording of its messages. A quoted text with a letter
   and white space in it becomes '~' only where it is surely a message:
   inside the arguments of a call to one of SINKS (any depth: a + or a ?:
   there builds the message), but not inside another call there, a function
   body or an arrow function, and only when it is not compared (===, !==, ==,
   !=, <, >, case), not a key (in, [...]), and not followed by a dot or a [.
   Every other text counts, also a message elsewhere: what validate returns
   (a returned text such as 'nested too deep' in js/sync-merge.js scan, the
   texts of bad(...) and var at = '...' in js/sync-merge.js problems), which
   code can compare, and var broken = '...' in js/sync.js unseal. A change of
   wording there needs a raise, a change of data never passes. A text of
   one word counts everywhere (stop('unusable', ...) gives a code that sync
   decides on). Comments, regular expressions and template texts (`...`)
   stay as they are. If the brackets do not pair up, words() takes nothing
   out. Scheme 3 takes the fingerprint of this. `change`, for the checks
   below, gives another text for each message. */
var SINKS = ['unusable', 'stop', 'wait', 'fault', 'sorry', 'Error'];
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
  /* open: one entry for each open bracket. S: the arguments of a call to a
     sink, C: of another call, P: other (, B: {. An arrow function adds B to
     the entry it is in. */
  var out = '', tail = '', open = [], lost = false;
  lex(text).forEach(function (p) {
    var t = p.text, top = open.length - 1;
    if (p.kind === 'code') {
      if (t === '(') open.push(SINK.test(tail) ? 'S' : /[\w$)\]]\s*$/.test(tail) ? 'C' : 'P');
      else if (t === '{') open.push('B');
      else if (t === ')' || t === '}') {
        var o = open.pop();
        if (!o || (t === '}') !== (o[0] === 'B')) lost = true;
      } else if (t === '>' && /=$/.test(tail) && top >= 0) open[top] += 'B';
    } else if (p.kind === 'quote') {
      var inner = t.slice(1, -1), before = tail.replace(/\s+$/, ''), after = text.substr(p.at + t.length, 20);
      var inSink = /S[^C]*$/.test(open.join('').replace(/^.*B/, ''));
      var beside = /(?:[=!]=|[<>]=?|(?:^|[^\w$.])(?:case|in)|[\w$)\]]\s*\[)$/.test(before) ||
        /^\s*(?:[=!]=|[<>]|in\b|instanceof\b|\.|\[)/.test(after);
      if (inSink && !beside && /\s/.test(inner) && /[A-Za-z]/.test(inner)) t = change ? change(t) : '\'~\'';
    }
    out += t;
    tail = (tail + p.seen).slice(-30);
  });
  return lost || open.length ? text : out;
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
    c.code = strip(c.text).trim();
    declared(c.code).forEach(function (n) { byName[n] = c; });
  });
  return { list: out, byName: byName };
}
/* The names a statement declares: function NAME, or var A = ..., B = ... */
function declared(code) {
  var m = /^function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(code);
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
  var plain = lex(code).map(function (p) { return p.kind === 'quote' ? '""' : p.text; }).join('');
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
   the page sees it, through w), and the statements of js/sync-merge.js those
   reach. */
function structure(mergeText, syncText, PGRE, w) {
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
    var v = ex[name], src = typeof v === 'function' ? w(v.toString()) : JSON.stringify(v, function (k, x) {
      return typeof x === 'function' || Object.prototype.toString.call(x) === '[object RegExp]' ? String(x) : x;
    });
    out.push(name + '=' + bare(src));
    names.push('export ' + name);
    roots = roots.concat(used(src));
  });
  var inMerge = reach(Mx, roots);
  inMerge.forEach(function (c) {
    out.push(bare(c.code));
    names.push('js/sync-merge.js ' + declared(c.code).join(', '));
  });
  return { text: out.join('\n'), names: names, files: { 'js/sync.js': [S, inSync], 'js/sync-merge.js': [Mx, inMerge] } };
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

/* opts: load (another loader), defaults (others than those of the page),
   quick (no behaviour), wording (the code with the wording of messages). The
   page and the behaviour run on the code as it is; only the structure is
   taken without the wording of messages (scheme 3). */
function fingerprint(mergeText, syncText, opts) {
  var o = opts || {}, PGRE = (o.load || load)(mergeText), defaults = o.defaults || PGRE.store.defaults();
  var w = o.wording ? function (t) { return t; } : words;
  var s = structure(w(mergeText), w(syncText), PGRE, w);
  var parts = [s.text, types(defaults) + '|settings|' + types(defaults.settings || {})];
  if (!o.quick) parts.push(behaviour(PGRE.syncMerge.validate));
  return { value: sha(parts.join('\n')), names: s.names, files: s.files, structure: sha(parts.slice(0, 2).join('\n')) };
}

/* What is wrong with a history: each line adds one to the format (a raise),
   or one to the scheme with the same format (the same checks, taken another
   way); the last line is the format and scheme in use and has the value taken
   now; each older scheme from 3 on with a line of the format in use has its
   kept copy (`older`: what each kept copy gives now), which still gives the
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
    out.push('the last line is not format ' + format + ', scheme ' + scheme + " (the fingerprint now: '" + now + "')");
  } else if (last.fingerprint !== now) {
    out.push('the checks changed: raise FORMAT in js/sync-merge.js to ' + (format + 1) + ', and add { format: ' +
      (format + 1) + ', scheme: ' + scheme + ", fingerprint: '" + now + "' } at the end of HISTORY. Raise SCHEME " +
      'instead only when no file in js/ changed and only the way this file takes the fingerprint did (see the top of this file)');
  }
  history.forEach(function (h) {
    var sc = h.scheme || 1;
    if (h.format !== format || sc === scheme || sc === 1 || sc === 2) return;   // schemes 1 and 2: see below
    if (!older || !Object.prototype.hasOwnProperty.call(older, sc)) {
      out.push('scheme ' + sc + ' has a line with format ' + format + ', so its kept copy must stay: tools/sync-format-scheme' +
        sc + '.js and tools/sync-format-scheme' + sc + '-sample.js');
    } else if (older[sc] !== h.fingerprint) {
      out.push('scheme ' + sc + ' no longer gives ' + h.fingerprint + ' for format ' + format + ' (now ' + older[sc] +
        '): the checks changed, so raise FORMAT. Or its copy (tools/sync-format-scheme' + sc + '.js, or its sample ' +
        'file) was changed: a kept copy is never edited; take it again from the commit that added the line of scheme ' + sc);
    }
  });
  return out;
}

/* A kept copy gives only its fingerprint, with the loader of the file in
   use. */
module.exports = {
  value: function (mergeText, syncText, loader) { return fingerprint(mergeText, syncText, { load: loader }).value; }
};
if (require.main !== module) return;

var MERGE = read('js/sync-merge.js'), SYNC = read('js/sync.js');
var PGRE = load(MERGE), FORMAT = PGRE.syncMerge.FORMAT;
var now = fingerprint(MERGE, SYNC);
if (process.argv.indexOf('--show') >= 0) console.log(now.names.join('\n'));
/* What each kept copy gives now. Schemes 1 and 2 read the wording of
   messages and are not kept: on the code of their last lines (js/ as at
   4600f5e, the commit that added line 2) they gave 663beaf7ac4be112 and
   4144a7a8b71cd244, the values of those lines, on the commit that added the
   line of scheme 3, so the checks did not change with scheme 3; and scheme 3
   reads all they read except the wording of messages in error calls. */
var older = {};
HISTORY.forEach(function (h) {
  var sc = h.scheme || 1, file = './sync-format-scheme' + sc + '.js';
  if (h.format !== FORMAT || sc < 3 || sc === SCHEME || older.hasOwnProperty(sc)) return;
  try { older[sc] = require(file).value(MERGE, SYNC, load); } catch (e) {
    if (!(e.code === 'MODULE_NOT_FOUND' && e.message.indexOf(file.slice(2)) >= 0)) older[sc] = 'an error: ' + e.message;
  }
});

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
rules('a new scheme cannot lose the kept copy of the one before', FOUR, 1, 4, 'd', {}, false);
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
var END = "\nfault('a b');";
check('words() pairs up the brackets of both files (else it takes nothing out)', [MERGE, SYNC].every(function (t) {
  return /\nfault\('~'\);$/.test(words(t + END));
}));
var rawMerge = chunks(MERGE).list, withWords = now.files['js/sync-merge.js'][1].filter(function (c) {
  return rawMerge[c.i].code !== c.code;
}).map(function (c) { return declared(c.code).join(', '); });
check('the declarations of js/sync-merge.js that the guard reads have no text that words() takes out (validate ' +
  'returns texts from them, and code can compare them: write such a text as one word, or in a call not named ' +
  SINKS.join(', ') + ')', !withWords.length, withWords);
same('the wording of the messages does not count', reworded[0], reworded[1]);
check('... though it changes the code: messages in ' + SINKS.join(', '), reworded[1] !== SYNC &&
  fingerprint(reworded[0], reworded[1], { quick: true, wording: true }).structure !==
  fingerprint(MERGE, SYNC, { quick: true, wording: true }).structure);
differs('a quoted name still counts', MERGE, swap(SYNC, "k === '__proto__'", "k === '__proto_x'"));
var counted = [
  "if (env.app !== 'Life Studio') x();", "var KEY = 'life studio key';", "o['a b'] = 1;", "var o = { 'a b': 1 };",
  "if (s.indexOf('a b') >= 0) x();", "switch (s) { case 'a b': x(); }", "var p = new RegExp('a b');",
  "throw unusable('one');", "throw stop('code', `a b ${'c d'}`);", "x.stop('a b');",
  "wait('x', function () { return y === 'a b'; });", "return 'a b' + x;", "e.message = 'a b';",
  "stop('x', f('a b'));", "stop(k === 'a b' ? 'x' : 'y');", "stop(k !== 'a b', 'x');", "stop('a b' == k);",
  "stop(CODES['a b']);", "stop('a b'.length);", "stop('a b' in o);", "wait('x', y => y + 'a b');",
  "x = 1; // wait\n(f, 'a b');", "return 'a b'; }", "fault('a b'));", "return 'nested too deep';",
  "return ['not a study state'];", "if (x) bad(k + ', field ' + f);"];
check('words(): a text with a space counts outside a message position', counted.filter(function (c) {
  return words(c) !== c;
}).length === 0, counted.filter(function (c) { return words(c) !== c; }));
var blanked = [
  ["throw unusable('Too big: ' + n, true);", "throw unusable('~' + n, true);"],
  ["return stop('code', a ? 'b c' : 'd e');", "return stop('code', a ? '~' : '~');"],
  ["if (x) fault(k + ', field ' + f);", "if (x) fault(k + '~' + f);"],
  ["throw new Error(\"two words\");", "throw new Error('~');"], ["stop('x', ['a b', 'c d']);", "stop('x', ['~', '~']);"],
  ["// it's 'a note'\nvar r = /'[^']* x/g; /* 'not code' */ fault('a b');", "// it's 'a note'\nvar r = /'[^']* x/g; /* 'not code' */ fault('~');"],
  ["var n = i++ / 2; fault('a b' + n / 2);", "var n = i++ / 2; fault('~' + n / 2);"],
  ["stop('x', (a ? 'b c' : 'd e'), String(n) + ' f g');", "stop('x', (a ? '~' : '~'), String(n) + '~');"]];
check('bare(): white space inside a quoted text counts', bare("x('a b');") !== bare("x('ab');") &&
  bare("x( 'a b' ) ; // 'c'") === bare("x('a b');"));
check('words(): a text with a letter and a space becomes ~ in a message position', blanked.every(function (b) {
  return words(b[0]) === b[1];
}), blanked.filter(function (b) { return words(b[0]) !== b[1]; }).map(function (b) { return words(b[0]); }));
var bits = behaviour(PGRE.syncMerge.validate);
check('the behaviour: the sample passes, and so do some variants and not others',
  bits[0] === '1' && bits.indexOf('0') > 0 && bits.indexOf('1', 1) > 0, [bits.length, bits.slice(0, 40)]);
check('the behaviour sees a check that refuses more', behaviour(function (st) {
  return PGRE.syncMerge.validate(st) || (st.xp === 4321 ? 'xp' : null);
}) !== bits);
var looser = swap(MERGE, "var T_FIELDS = ['attempted', 'correct', 'xp'];", "var T_FIELDS = ['attempted', 'correct'];");
check('the behaviour sees T_FIELDS drop xp', looser !== null && behaviour(load(looser).syncMerge.validate) !== bits);
same('a space before ( in a declaration does not count', swap(MERGE, 'function badKey(k)', 'function badKey (k)'), SYNC);
var withRe = [swap(MERGE, '    FORMAT: FORMAT,', '    FORMAT: FORMAT,\n    DEVICE_ID: /^[a-z]{1,40}$/,'),
  swap(SYNC, "typeof env.lastOps[k] !== 'string'", "typeof env.lastOps[k] !== 'string' || !M.DEVICE_ID.test(k)")];
check('a regular expression that the guard reads through M counts', withRe[0] !== null && withRe[1] !== null &&
  fingerprint(withRe[0], withRe[1], { quick: true }).structure !==
  fingerprint(withRe[0].replace('{1,40}', '{1,16}'), withRe[1], { quick: true }).structure);

console.log('\nEach statement is read whole');
/* chunks() takes each statement of a file to the next line, two spaces in,
   that starts a declaration or a comment, and declared() names what it
   declares. Code that breaks this can escape the guard: a comment line two
   spaces in, inside a function, cuts the function in two; a statement
   outside any declaration (Q_FIELDS.push(...);) joins a piece the guard may
   not read; a var without its ; declares no name. These checks fail on such
   code, so the guard does not pass it unseen. They do not change the
   fingerprint. */
function depths(code, stop) {   // walks the brackets; stop(char, depth, at) ends the walk with true
  var depth = 0, ended = false;
  lex(code).some(function (p) {
    if (p.kind !== 'code') return false;
    var c = p.text;
    if ('([{'.indexOf(c) >= 0) depth++;
    else if (')]}'.indexOf(c) >= 0) depth--;
    if (depth < 0) return (depth = NaN), true;
    return (ended = !!(stop && stop(c, depth, p.at))), ended;
  });
  return ended ? 0 : depth;   // 0: paired up (or stopped); NaN or more: not
}
/* The code after the first statement of a declaration: after its ; or, for
   a function, after the } that closes it. */
function afterFirst(code) {
  var fn = /^function\b/.test(code), opened = false, end = code.length;
  depths(code, function (c, d, at) {
    if (c === '{') opened = true;
    if (d === 0 && (fn ? c === '}' && opened : c === ';')) { end = at + 1; return true; }
    return false;
  });
  return code.slice(end).trim();
}
/* Whether code writes to a name: assigns to it or to a part of it, adds or
   takes one, calls a method that changes it, or deletes from it. Quoted texts
   are blanked first. */
var WRITE_OP = '\\s*(?:[-+*/%&|^]|<<|>>>?|\\*\\*|&&|\\|\\||\\?\\?)?=(?![=>])';
var PART = '(?:\\s*\\.\\s*[\\w$]+|\\s*\\[[^\\]]*\\])';
var CHANGES = 'push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear';
function writes(code, name) {
  var n = name.replace(/\$/g, '\\$'), pre = '(?<![\\w$.])', end = '(?![\\w$])';
  return new RegExp(pre + n + PART + '*' + WRITE_OP + '|(?:\\+\\+|--)\\s*' + n + end + '|' +
    pre + n + PART + '*\\s*(?:\\+\\+|--)|' + pre + n + PART + '*\\s*\\.\\s*(?:' + CHANGES + ')\\s*\\(|' +
    '\\bdelete\\s+' + n + end + '|\\bObject\\s*\\.\\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)' +
    '\\s*\\(\\s*' + n + end).test(lex(code).map(function (p) { return p.kind === 'quote' ? '""' : p.text; }).join(''));
}
/* The names a piece declares inside itself (var, a function name, a
   parameter, catch): a write to one of them is a write to its own name. */
function ownNames(code) {
  var out = {}, re = /(?:^|[^\w$.])var\s/g;
  while (re.exec(code)) declared('var ' + code.slice(re.lastIndex)).forEach(function (n) { out[n] = 1; });
  code.replace(/\bfunction\s*([\w$]*)\s*\(([^)]*)\)|\bcatch\s*\(\s*([\w$]+)/g, function (all, f, params, c) {
    [f, c].concat((params || '').split(',')).forEach(function (n) { n = (n || '').trim(); if (n) out[n] = 1; });
  });
  return out;
}
/* A declaration (or another form) that starts after the first statement of
   a piece, outside its brackets. */
function laterDeclaration(rest) {
  var depth = 0, before = '';
  return lex(rest).some(function (p) {
    var c = p.text, hit = false;
    if (p.kind === 'code') {
      if ('([{'.indexOf(c) >= 0) depth++; else if (')]}'.indexOf(c) >= 0) depth--;
      hit = depth === 0 && !/[\w$.]/.test(before) && /^(?:var|function|const|let|class|async)\b/.test(rest.slice(p.at));
    }
    before = p.seen.slice(-1);
    return hit;
  });
}
/* What keeps the guard from reading a file whole:
   - unpaired: a declaration it reads whose brackets do not pair up;
   - writes: code outside the declarations it reads (the exports too) that
     writes to a name it reads;
   - empty: a var or function statement that declares no name;
   - later: a declaration after the first statement of a piece;
   - twice: a name that two statements declare. */
function notWhole(files) {
  var out = { unpaired: [], writes: [], empty: [], later: [], twice: [] };
  Object.keys(files).forEach(function (file) {
    var readNames = {}, isRead = {}, seen = {};
    files[file][1].forEach(function (c) {
      isRead[c.i] = 1;
      declared(c.code).forEach(function (n) { readNames[n] = 1; });
      if (depths(c.code) !== 0) out.unpaired.push(file + ' ' + declared(c.code).join(', '));
    });
    files[file][0].list.forEach(function (c) {
      var names = declared(c.code), where = file + ': ' + c.code.split('\n')[0].slice(0, 60);
      if (/^(?:var|function)\b/.test(c.code) && !names.length) out.empty.push(where);
      if (names.length && laterDeclaration(afterFirst(c.code))) out.later.push(where);
      names.forEach(function (n) { if (seen[n]) out.twice.push(file + ' ' + n); seen[n] = 1; });
      if (isRead[c.i]) return;
      var own = ownNames(c.code), hit = Object.keys(readNames).filter(function (n) {
        return !own[n] && writes(c.code, n);
      });
      if (hit.length) out.writes.push(where + ' (writes ' + hit.join(', ') + ')');
    });
  });
  return out;
}
var whole = notWhole(now.files);
check('the brackets of each declaration that the guard reads pair up (a comment line two spaces in cuts a ' +
  'function: indent it as the code around it)', !whole.unpaired.length, whole.unpaired);
check('no code outside the declarations that the guard reads writes to a name it reads (the guard cannot see ' +
  'it: put it inside the declaration it changes)', !whole.writes.length, whole.writes);
check('each var and function statement declares a name, as declared() reads it (a var needs its ;)',
  !whole.empty.length, whole.empty);
check('no declaration starts after the first statement of a piece (start it on its own line, two spaces in)',
  !whole.later.length, whole.later);
check('no name is declared twice', !whole.twice.length, whole.twice);
var probes = [
  ['a statement outside a declaration', MERGE.replace('  function keepDeviceSettings(', "  Q_FIELDS.push('seen');\n  function keepDeviceSettings(")],
  ['a comment line two spaces in, inside problems()', MERGE.replace('    var t = st.today;', '  // the day\n    var t = st.today;')],
  ['a write inside the exports', MERGE.replace('    isObj: isObj,', '    isObj: (MAX_DEPTH = 600, isObj),')],
  ['a write in a function the guard does not read', MERGE.replace('  function keepDeviceSettings(', '  function widen() { MAX_DEPTH = 600; }\n  function keepDeviceSettings(')],
  ['a var without its ;', MERGE.replace(/var MAX_DEPTH = (\d+);/, 'var MAX_DEPTH = $1')],
  ['a declaration after another on one line', MERGE.replace('  function keepDeviceSettings(', '  var zz = 1; function extraBad(v) { return v; }\n  function keepDeviceSettings(')],
  ['a name declared twice', MERGE.replace('  function keepDeviceSettings(', '  var MAX_DEPTH;\n  function keepDeviceSettings(')]];
probes.forEach(function (p) {
  if (p[1] === MERGE) return check(p[0] + ' fails', false, 'its text is not in the file any more: update this check');
  var r = notWhole(fingerprint(p[1], SYNC, { quick: true }).files), n = 0;
  Object.keys(r).forEach(function (k) { n += r[k].length; });
  check('... and ' + p[0] + ' fails them', n > 0, r);
});
var harmless = [
  ['a local name like a read one', MERGE.replace('  function keepDeviceSettings(', '  function local(text) { var own = 1; own++; text = text + own; return text; }\n  function keepDeviceSettings(')],
  ['a table that a read list fills', MERGE.replace('  function keepDeviceSettings(', '  var IS_DEVICE = {};\n  function keepDeviceSettings(')
    .replace('  function keepDeviceSettings(', '  DEVICE_KEYS.forEach(function (k) { IS_DEVICE[k] = 1; });\n  function keepDeviceSettings(')]];
var base = 0;
Object.keys(whole).forEach(function (k) { base += whole[k].length; });
harmless.forEach(function (p) {
  if (p[1] === MERGE) return check(p[0] + ' passes', false, 'its text is not in the file any more: update this check');
  var r = notWhole(fingerprint(p[1], SYNC, { quick: true }).files), n = 0;
  Object.keys(r).forEach(function (k) { n += r[k].length; });
  check('... while ' + p[0] + ' adds nothing to them', n === base, r);
});
/* chunks() and declared() read only var and function declarations, two
   spaces in, as these files write them. */
var otherForm = [];
[['js/sync.js', SYNC], ['js/sync-merge.js', MERGE]].forEach(function (f) {
  f[1].split('\n').forEach(function (l, i) {
    if (/^  (?:const|let|class|async)\b|^  function(?! )|^\t+(?:var|function|const|let|class|async)\b/.test(l)) {
      otherForm.push(f[0] + ':' + (i + 1) + ' ' + l.trim().slice(0, 60));
    }
  });
});
check('each declaration two spaces in is var or function with a space (const, let, class and tabs are not read)',
  !otherForm.length, otherForm);
/* An export that the guard reads through M is a function, or plain data
   (objects, arrays, texts, finite numbers, true, false, null, regular
   expressions): another value (a Set, a Map, Infinity, a function inside an
   object) does not show in the fingerprint as it is. */
function plain(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return isFinite(v);
  if (typeof v !== 'object') return false;
  if (Object.prototype.toString.call(v) === '[object RegExp]') return true;
  var proto = Object.getPrototypeOf(v);
  if (!Array.isArray(v) && proto !== null && Object.getPrototypeOf(proto) !== null) return false;
  return Object.keys(v).every(function (k) { return plain(v[k]); });
}
var notPlain = now.names.filter(function (n) { return /^export /.test(n); }).map(function (n) { return n.slice(7); })
  .filter(function (n) { var v = PGRE.syncMerge[n]; return typeof v !== 'function' && !plain(v); });
check('each export that the guard reads is a function or plain data', !notPlain.length, notPlain);
check('... and a Set, Infinity or a function inside an object is not plain data', !plain(new Set()) &&
  !plain(Infinity) && !plain({ f: function () {} }) && plain({ a: [1, 'x', null, true, /x/] }));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
