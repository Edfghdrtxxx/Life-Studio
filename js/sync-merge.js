/* Three-way merge of two copies of the study state (js/sync.js, and two tabs
   of one synced browser in js/store.js). Works on copies: no DOM, no storage,
   no network.

   merge(local, remote, base) answers "the remote copy, plus what changed here
   since `base`". A side that did not change since base never decides, so a
   device without new edits ends up with exactly the remote copy and has
   nothing to send back.

   base (extractBase) is what both sides last agreed on. It holds the numbers
   the counters need and one 8-character fingerprint per record and per
   deletion marker, not the records: a record whose fingerprint is in base is
   unchanged since then. Nothing here compares the clocks of two devices
   where base can decide.

   _rev and _epoch count writes and wipes of ONE browser. They decide nothing
   here: a fresh install can carry a higher `_epoch` than an old store, so
   comparing them would replace real data with an empty app. */
window.PGRE = window.PGRE || {};

PGRE.syncMerge = (function () {
  'use strict';

  // Stay on the device that wrote them; never leave it.
  var DEVICE_KEYS = ['timer', '_rev', '_epoch', '_sync', 'lastFormulaReceipt'];
  var DEVICE_SETTINGS = ['pageWidth', 'sidebarFolded', 'skyMotion', 'recallSubject'];

  // Merged by the rules of store._mergeFromDisk (see sharedRules below).
  var SHARED = ['tombstones', 'reviewUndos', 'cards', 'notes', 'cardNotes', 'bookmarks',
    'formulaSuspended', 'userCards', 'formulaDay', 'formulaPinFacts', 'formulaStudy',
    'formulaStudyEnd', 'lastAgentReceipt', 'packReceipts', 'contentMeta', 'daysActive'];
  var TIED = ['cards', 'notes', 'cardNotes', 'bookmarks', 'formulaSuspended', 'userCards'];
  var MAPS = ['plan', 'flags', 'achievements', 'migrations', 'settings', 'mistakes'];
  var LISTS = ['attempts', 'sessions', 'exams'];
  var MERGED_HERE = ['created', 'xp', 'questions', 'topics', 'studyLog', 'timerStats', 'today',
    'reviewMonths', 'streak', 'formulaCheckIn', 'focusSessions', 'log', 'cardReviews',
    'formulaQuarantine'].concat(MAPS, LISTS);

  var REVIEW_CAP = 8000;   // srs.gradeCard keeps the same number of rows
  var FOCUS_CAP = 300;     // js/timer.js
  var LOG_CAP = 60;        // store.log
  var MAX_DEPTH = 60;
  var MAX_NODES = 4000000;
  var CAP = 1e9;           // above any real count: xp, seconds, answers (validate)
  var MAX_EXAM = 1000;     // questions in one sitting; the longest format has 100

  function own(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }
  function get(o, k) { return own(o, k) ? o[k] : undefined; }
  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return isObj(v) ? v : {}; }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function badKey(k) { return k === '__proto__' || k === 'constructor' || k === 'prototype'; }
  function text(v) { return v == null ? '' : String(v); }

  function keysOf(a, b) {
    var seen = Object.create(null), out = [];
    [a, b].forEach(function (o) {
      if (!isObj(o)) return;
      Object.keys(o).forEach(function (k) {
        if (badKey(k) || seen[k]) return;
        seen[k] = 1;
        out.push(k);
      });
    });
    return out;
  }

  /* Text of a value that does not depend on key order. */
  function canon(v) {
    if (v === null || typeof v !== 'object') {
      var s = JSON.stringify(v);
      return s === undefined ? 'null' : s;
    }
    var parts = [], i;
    if (Array.isArray(v)) {
      for (i = 0; i < v.length; i++) parts.push(canon(v[i]));
      return '[' + parts.join(',') + ']';
    }
    var keys = Object.keys(v).sort();
    for (i = 0; i < keys.length; i++) {
      if (v[keys[i]] === undefined || typeof v[keys[i]] === 'function') continue;
      parts.push(JSON.stringify(keys[i]) + ':' + canon(v[keys[i]]));
    }
    return '{' + parts.join(',') + '}';
  }

  function same(a, b) { return canon(a) === canon(b); }

  /* 48-bit fingerprint as 8 characters. Not cryptographic: it only answers
     "did this record change", on data the user's own devices wrote. */
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  function fp(str, seed) {
    var h1 = 0xdeadbeef ^ (seed || 0), h2 = 0x41c6ce57 ^ (seed || 0), ch, i;
    for (i = 0; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    var out = '', a = h1 >>> 8, b = h2 >>> 8;
    for (i = 18; i >= 0; i -= 6) out += B64.charAt((a >>> i) & 63);
    for (i = 18; i >= 0; i -= 6) out += B64.charAt((b >>> i) & 63);
    return out;
  }
  function recFp(key, rec) { return fp(key + ' ' + canon(rec)); }

  function mapFps(map) {
    var out = '';
    Object.keys(obj(map)).forEach(function (k) { out += recFp(k, map[k]); });
    return out;
  }
  /* Deletion markers: one fingerprint per map, key and time. */
  function deadFp(map, key, at) { return recFp(JSON.stringify([map, key]), at); }
  function deadFps(dead) {
    var out = '';
    keysOf(dead).forEach(function (m) {
      keysOf(get(dead, m)).forEach(function (k) { out += deadFp(m, k, dead[m][k]); });
    });
    return out;
  }
  function listFps(list) {
    var out = '';
    arr(list).forEach(function (rec) { out += recFp('', rec); });
    return out;
  }
  function fpSet(fps) {
    var set = Object.create(null);
    if (typeof fps === 'string') {
      for (var i = 0; i + 8 <= fps.length; i += 8) set[fps.substr(i, 8)] = 1;
    }
    return set;
  }

  /* ——— What travels, and what both sides agreed on ——— */

  function syncedPart(state) {
    var out = {};
    Object.keys(state).forEach(function (k) {
      if (DEVICE_KEYS.indexOf(k) === -1) out[k] = state[k];
    });
    if (isObj(out.settings)) {
      var s = {};
      Object.keys(out.settings).forEach(function (k) {
        if (DEVICE_SETTINGS.indexOf(k) === -1) s[k] = out.settings[k];
      });
      out.settings = s;
    }
    return out;
  }

  function hashOf(state) {
    var all = canon(syncedPart(state));
    return fp(all, 1) + fp(all, 2);
  }

  function otherKeys(state) {
    var out = {};
    Object.keys(state).forEach(function (k) {
      if (DEVICE_KEYS.indexOf(k) === -1 && SHARED.indexOf(k) === -1 && MERGED_HERE.indexOf(k) === -1) {
        out[k] = state[k];
      }
    });
    return out;
  }

  function emptyBase() {
    return { v: 1, xp: 0, q: {}, t: {}, d: {}, ts: [0, 0], m: {}, today: null, rm: {}, f: {} };
  }

  function counts(map, fields, flag) {
    var out = {};
    keysOf(map).forEach(function (k) {
      var rec = obj(map[k]);
      out[k] = fields.map(function (f) { return num(rec[f]); });
      if (flag) out[k].push(rec[flag] ? 1 : 0);
    });
    return out;
  }

  var Q_FIELDS = ['attempts', 'correct'];
  var T_FIELDS = ['attempted', 'correct', 'xp'];
  var M_FIELDS = ['misses', 'solves'];

  function extractBase(state, noHash) {
    var b = emptyBase();
    b.xp = num(state.xp);
    b.q = counts(state.questions, Q_FIELDS, 'firstCorrect');
    b.t = counts(state.topics, T_FIELDS);
    b.m = counts(state.mistakes, M_FIELDS);
    keysOf(state.studyLog).forEach(function (k) { b.d[k] = num(state.studyLog[k]); });
    b.ts = [num(get(state.timerStats, 'sessions')), num(get(state.timerStats, 'seconds'))];
    b.today = isObj(state.today) ? clone(state.today) : null;
    b.rm = clone(obj(state.reviewMonths));
    MAPS.concat(TIED).forEach(function (k) { b.f[k] = mapFps(state[k]); });
    LISTS.forEach(function (k) { b.f[k] = listFps(state[k]); });
    b.f.formulaDay = recFp('', state.formulaDay === undefined ? null : state.formulaDay);
    b.f.other = mapFps(otherKeys(state));
    b.f.dead = deadFps(state.tombstones);
    b.f.userIds = '';   // which card has which number; editing does not change it
    keysOf(state.userCards).forEach(function (k) { b.f.userIds += recFp(k, get(state.userCards[k], 'createdAt')); });
    if (!noHash) b.h = hashOf(state);
    return b;
  }

  /* Base for "Combine both" on a device that never synced. Two unrelated
     histories add up. A device that holds a copy of the same history (a
     restored export keeps `created`) must not count it twice, so there the
     smaller value counts as already shared. Where both sides have a setting,
     the synced one stands. */
  function combineBase(local, remote) {
    var b = emptyBase();
    b.f.settings = mapFps(local.settings);
    if (typeof local.created !== 'string' || local.created !== remote.created) {
      b.f.userIds = '';
      return b;
    }
    return shareLower(b, extractBase(local, true), extractBase(remote, true));
  }

  /* Of every number the smaller one counts as shared, so that the merge keeps
     the larger one. */
  function shareLower(b, lb, rb) {
    function low(x, y) {
      if (typeof x === 'number' && typeof y === 'number') return Math.min(x, y);
      if (Array.isArray(x) && Array.isArray(y)) return x.map(function (v, i) { return low(v, y[i]); });
      if (isObj(x) && isObj(y)) {
        var out = {};
        keysOf(x).forEach(function (k) { if (own(y, k)) out[k] = low(x[k], y[k]); });
        return out;
      }
      return x === y ? x : null;
    }
    ['xp', 'q', 't', 'd', 'ts', 'm', 'rm', 'today'].forEach(function (k) { b[k] = low(lb[k], rb[k]); });
    return b;
  }

  /* A base written by an older or a newer version can lack a counter section
     (or hold one of another shape). What it does not say is unknown: of the
     two values the smaller one counts as shared, as in combineBase, so nothing
     is ever counted twice. A key missing inside a present section still means
     "new since base": both sides' values add. */
  var COUNTER_PARTS = { xp: 'number', q: 'map', t: 'map', d: 'map', ts: 'list', m: 'map', rm: 'map', today: 'day' };
  function knownPart(b, k) {
    var v = get(b, k), kind = COUNTER_PARTS[k];
    if (kind === 'number') return typeof v === 'number' && isFinite(v);
    if (kind === 'list') return Array.isArray(v);
    if (kind === 'day') return v === null || isObj(v);
    return isObj(v);
  }
  function fillBase(b, l, r) {
    var missing = Object.keys(COUNTER_PARTS).filter(function (k) { return !knownPart(b, k); });
    if (!missing.length) return b;
    var low = shareLower(emptyBase(), extractBase(l, true), extractBase(r, true)), out = {};
    Object.keys(b).forEach(function (k) { if (!badKey(k)) out[k] = b[k]; });
    missing.forEach(function (k) { out[k] = low[k]; });
    return out;
  }

  /* ——— Counters ——— */

  function add(l, r, b) {
    if (l === b) return r;
    if (r === b) return l;
    var v = l + r - b;
    if (v !== Math.round(v)) v = Math.round(v * 1e6) / 1e6;
    return v < 0 ? 0 : v;
  }

  function mergeCounterMap(l, r, base, fields, flag) {
    var out = {};
    keysOf(l, r).forEach(function (k) {
      var lr = isObj(get(l, k)) ? l[k] : null, rr = isObj(get(r, k)) ? r[k] : null;
      var b = get(base, k);
      if (!Array.isArray(b)) b = null;
      if (lr && rr) {
        fields.forEach(function (f, i) { rr[f] = add(num(lr[f]), num(rr[f]), b ? num(b[i]) : 0); });
        if (flag && !!lr[flag] !== !!rr[flag]) {
          var was = b ? !!b[fields.length] : false;
          rr[flag] = !!lr[flag] !== was ? !!lr[flag] : !!rr[flag];
        }
        out[k] = rr;
        return;
      }
      var only = lr || rr;
      if (!only) return;
      if (b) {
        // The other side removed the record (an answer taken back). What is
        // left is what this side added since.
        var left = false;
        fields.forEach(function (f, i) {
          var v = num(only[f]) - num(b[i]);
          if (v > 0) left = true;
          only[f] = v > 0 ? v : 0;
        });
        if (!left) return;
      }
      out[k] = only;
    });
    return out;
  }

  function mergeNumberMap(l, r, base) {
    var out = {};
    keysOf(l, r).forEach(function (k) {
      out[k] = add(num(get(l, k)), num(get(r, k)), num(get(base, k)));
    });
    return out;
  }

  /* reviewMonths: review rows past the newest 8000 fold into month totals, in
     order, so when both sides are past that line the rows one side folded
     include those of the other. Adding would count them twice. */
  function mergeMonths(l, r, base, bothFull) {
    var out = {};
    keysOf(l, r).forEach(function (month) {
      var lm = obj(get(l, month)), rm = obj(get(r, month)), bm = obj(get(base, month));
      out[month] = {};
      keysOf(lm, rm).forEach(function (sub) {
        var ls = obj(get(lm, sub)), rs = obj(get(rm, sub)), bs = obj(get(bm, sub));
        out[month][sub] = {};
        keysOf(ls, rs).forEach(function (f) {
          var lv = num(get(ls, f)), rv = num(get(rs, f)), bv = num(get(bs, f));
          out[month][sub][f] = bothFull ? Math.max(lv, rv) : add(lv, rv, bv);
        });
      });
    });
    return out;
  }

  function union(first, more) {
    var seen = Object.create(null), out = [];
    arr(first).concat(arr(more)).forEach(function (v) {
      var k = canon(v);
      if (seen[k]) return;
      seen[k] = 1;
      out.push(v);
    });
    return out;
  }

  /* Today's counters. Another date is another day: the later day stands. */
  function mergeToday(l, r, base) {
    if (!isObj(l)) return r;
    if (!isObj(r)) return l;
    if (l.date !== r.date) return text(l.date) > text(r.date) ? l : r;
    var b = isObj(base) && base.date === l.date ? base : {};
    var out = r;
    ['answered', 'correct', 'planTasks', 'examAnswered'].forEach(function (f) {
      out[f] = add(num(l[f]), num(r[f]), num(b[f]));
    });
    ['run', 'bestRun'].forEach(function (f) {
      var lv = num(l[f]), rv = num(r[f]), bv = num(b[f]);
      out[f] = lv === bv ? rv : (rv === bv ? lv : Math.max(lv, rv));
    });
    out.notesVisited = !!(l.notesVisited || r.notesVisited);
    out.topics = union(r.topics, l.topics);
    out.claimed = union(r.claimed, l.claimed);
    var lq = l.qotd === undefined ? null : l.qotd, rq = r.qotd === undefined ? null : r.qotd;
    var bq = b.qotd === undefined ? null : b.qotd;
    if (same(rq, bq) && !same(lq, bq)) out.qotd = lq;          // only this side changed it
    else if (!same(lq, bq) && !same(rq, bq)) out.qotd = lq || rq;
    return out;
  }

  function dayNumber(day) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(day));
    return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : null;
  }

  /* Two runs of study days that touch or overlap are one run: three days on
     the Mac and the next day on the phone make four. With `days`, the merged
     study days (daysActive, a union), the streak is also at least the run of
     them that ends on the last study day (store.touchDay): a day only one
     device knows can join two runs that neither device's own run reaches
     (days 1 and 3 here, day 2 there make three). */
  function mergeStreak(l, r, days) {
    if (!isObj(l)) return r;
    if (!isObj(r)) return l;
    var ld = dayNumber(l.lastDay), rd = dayNumber(r.lastDay);
    var out = ld != null && (rd == null || ld > rd) ? l : r;
    var cur = num(out.current);
    if (ld != null && rd != null && num(l.current) > 0 && num(r.current) > 0) {
      var ls = ld - num(l.current) + 1, rs = rd - num(r.current) + 1;
      if (ls <= rd + 1 && rs <= ld + 1) cur = Math.max(ld, rd) - Math.min(ls, rs) + 1;
    }
    var last = dayNumber(out.lastDay);
    if (days && last != null) {
      var had = Object.create(null), run = 0;
      arr(days).forEach(function (d) { var n = dayNumber(d); if (n != null) had[n] = 1; });
      while (had[last - run]) run++;
      if (run > cur) cur = run;
    }
    var best = Math.max(num(l.best), num(r.best), cur);
    out.current = cur;
    out.best = best;
    return out;
  }

  /* ——— Keyed records and lists ——— */

  /* opts.both(key, localRec, remoteRec) decides when both sides changed. */
  function mergeMap(l, r, baseFps, opts) {
    var set = fpSet(baseFps), out = {};
    keysOf(l, r).forEach(function (k) {
      var inL = own(l, k), inR = own(r, k);
      if (inL && inR) {
        if (opts.always) out[k] = same(l[k], r[k]) ? r[k] : opts.both(k, l[k], r[k]);
        else if (same(l[k], r[k]) || set[recFp(k, l[k])]) out[k] = r[k];
        else if (set[recFp(k, r[k])]) out[k] = l[k];
        else out[k] = opts.both(k, l[k], r[k]);
      } else if (opts.keep || !set[recFp(k, inL ? l[k] : r[k])]) {
        out[k] = inL ? l[k] : r[k];
      }   // else: unchanged here and gone there, so the other side removed it
    });
    return out;
  }

  /* opts.id, opts.order   identity and sort key of a record
     opts.base, opts.del   base fingerprints; records can be removed
     opts.hold(rec)        this device's copy stands, whatever the other says
     opts.both(l, r)       decides when both sides changed */
  function mergeList(l, r, opts) {
    var set = fpSet(opts.base), out = [], extra = [];
    var lIdx = Object.create(null), rIds = Object.create(null);
    function ids(list, each) {
      var seen = Object.create(null);
      arr(list).forEach(function (rec) {
        if (!isObj(rec)) return;
        var id = opts.id(rec), n = seen[id] = (seen[id] || 0) + 1;
        each(n > 1 ? id + ' ' + n : id, rec);
      });
    }
    function held(rec) { return !!opts.hold && opts.hold(rec); }
    ids(l, function (id, rec) { lIdx[id] = rec; });
    ids(r, function (id, rec) {
      rIds[id] = 1;
      var mine = lIdx[id];
      if (!mine) {
        if (!(opts.del && set[recFp('', rec)])) out.push(rec);   // else: removed here
      } else if (held(mine)) out.push(mine);
      else if (same(mine, rec) || set[recFp('', mine)]) out.push(rec);
      else if (set[recFp('', rec)]) out.push(mine);
      else out.push(opts.both ? opts.both(mine, rec) : rec);
    });
    ids(l, function (id, rec) {
      if (rIds[id]) return;
      if (opts.del && set[recFp('', rec)] && !held(rec)) return;   // removed there
      extra.push(rec);
    });
    if (extra.length) out = sortList(out.concat(extra), opts.order, opts.id);
    return out;
  }

  /* One order, whichever device merges: the sort key, then the record's
     identity, then its whole text. A tie broken by position would depend on
     the side that merged, and two devices would never agree. */
  function sortList(list, key, id) {
    return list.map(function (rec) { return { rec: rec, k: key(rec), id: text(id(rec)) }; })
      .sort(function (a, b) {
        if (a.k !== b.k) return a.k < b.k ? -1 : 1;
        if (a.id !== b.id) return a.id < b.id ? -1 : 1;
        var x = canon(a.rec), y = canon(b.rec);
        return x < y ? -1 : x > y ? 1 : 0;
      })
      .map(function (x) { return x.rec; });
  }

  function newest(rec, fields) {
    var at = '';
    fields.forEach(function (f) { if (typeof rec[f] === 'string' && rec[f] > at) at = rec[f]; });
    return at;
  }

  function bothMistakes(l, r) {
    var ln = num(l.misses) + num(l.solves), rn = num(r.misses) + num(r.solves);
    var stamps = ['lastTouchedAt', 'lastMissedAt', 'lastSolvedAt'];
    var la = newest(l, stamps), ra = newest(r, stamps);
    var win = ln !== rn ? (ln > rn ? l : r) : (la !== ra ? (la > ra ? l : r) : (canon(l) > canon(r) ? l : r));
    if (Array.isArray(l.wrongPicks) || Array.isArray(r.wrongPicks)) {
      win = clone(win);
      win.wrongPicks = union(r.wrongPicks, l.wrongPicks);
    }
    return win;
  }

  function mergeMistakes(l, r, b) {
    var out = mergeMap(l, r, b.f.mistakes, { both: function (k, lv, rv) {
      return isObj(lv) && isObj(rv) ? bothMistakes(lv, rv) : (lv || rv);
    } });
    keysOf(out).forEach(function (k) {
      var lr = get(l, k), rr = get(r, k);
      if (!isObj(lr) || !isObj(rr) || !isObj(out[k])) return;
      var had = get(b.m, k), rec = clone(out[k]);
      M_FIELDS.forEach(function (f, i) {
        if (!own(lr, f) && !own(rr, f)) return;
        rec[f] = add(num(lr[f]), num(rr[f]), Array.isArray(had) ? num(had[i]) : 0);
      });
      out[k] = rec;
    });
    return out;
  }

  function bothAttempts(l, r) {
    var ln = (l.confidence ? 1 : 0) + (arr(l.tags).length ? 1 : 0);
    var rn = (r.confidence ? 1 : 0) + (arr(r.tags).length ? 1 : 0);
    return ln > rn ? l : r;
  }

  function bothSessions(l, r) {
    if (!!l.endedAt !== !!r.endedAt) return l.endedAt ? l : r;
    return num(l.answered) > num(r.answered) ? l : r;
  }

  /* One sitting open on two devices: a submitted copy stands; otherwise the
     answers of both are kept, and the copy with more time on it decides where
     they differ. */
  function bothExams(l, r) {
    if (!!l.submittedAt !== !!r.submittedAt) return l.submittedAt ? l : r;
    if (l.submittedAt) return r;
    var top = num(l.durationSec) > num(r.durationSec) ? l : r, low = top === l ? r : l;
    var out = clone(top);
    ['answers', 'qSec'].forEach(function (f) {
      if (!isObj(top[f]) && !isObj(low[f])) return;
      var m = {};
      keysOf(top[f], low[f]).forEach(function (k) { m[k] = own(top[f], k) ? top[f][k] : low[f][k]; });
      out[f] = m;
    });
    out.flags = union(top.flags, low.flags);
    return out;
  }

  var ID = {
    attempts: function (a) { return a.ts + '|' + a.qid + '|' + a.sid; },
    sessions: function (s) { return s.id ? 'i' + s.id : canon(s); },
    exams: function (e) { return e.id ? 'i' + e.id : canon(e); },
    focusSessions: function (s) { return s.startedAt + '|' + s.endedAt; },
    log: function (l) { return l.ts + '|' + l.kind + '|' + l.text; },
    cardReviews: function (r) { return r.op ? 'o' + r.op : canon(r); }
  };

  /* Review rows in order: the day, then the time inside the review's own id. */
  function reviewKey(r) {
    var t = parseInt(text(r.op).split('-')[0], 36);
    return text(r.d) + ' ' + ('0000000000000000' + (isFinite(t) ? t : 0)).slice(-16);
  }

  /* srs.foldReviewRows, on a plain map instead of the live state. */
  function foldRows(months, rows) {
    rows.forEach(function (r) {
      if (!r || r.n !== 1 || typeof r.d !== 'string' || r.d.length < 7) return;
      var mk = r.d.slice(0, 7);
      var sub = (PGRE.cardSubjectId ? PGRE.cardSubjectId(r.id) : 'physics') || 'physics';
      if (!own(months, mk)) months[mk] = {};
      if (!own(months[mk], sub)) months[mk][sub] = { yR: 0, yA: 0, mR: 0, mA: 0 };
      var rec = months[mk][sub], again = r.g === 'again';
      if (r.m) { rec.mR++; if (again) rec.mA++; }
      else { rec.yR++; if (again) rec.yA++; }
    });
  }

  /* A list at its cap has folded everything older than its first row. Such a
     row on the other side is already in the month totals: drop it here, or it
     would be folded a second time. */
  function mergeReviews(l, r, undos) {
    var lFloor = l.length >= REVIEW_CAP ? reviewKey(l[0]) : '';
    var rFloor = r.length >= REVIEW_CAP ? reviewKey(r[0]) : '';
    var lIds = Object.create(null), rIds = Object.create(null);
    l.forEach(function (x) { if (isObj(x)) lIds[ID.cardReviews(x)] = 1; });
    r.forEach(function (x) { if (isObj(x)) rIds[ID.cardReviews(x)] = 1; });
    var mine = l.filter(function (x) {
      return isObj(x) && (rIds[ID.cardReviews(x)] || !(rFloor && reviewKey(x) < rFloor));
    });
    var theirs = r.filter(function (x) {
      return isObj(x) && (lIds[ID.cardReviews(x)] || !(lFloor && reviewKey(x) < lFloor));
    });
    return mergeList(mine, theirs, { id: ID.cardReviews, order: reviewKey, both: slimmer })
      .filter(function (x) { return !(x.op && own(undos, x.op)); });
  }
  /* One review on both sides, with and without `prev` (srs.slimReviewLog
     drops it where no undo can use it any more): the row without it, on
     both devices, so the two never trade it back and forth. */
  function slimmer(l, r) { return own(l, 'prev') && !own(r, 'prev') ? r : (own(r, 'prev') && !own(l, 'prev') ? l : r); }

  /* The rules two tabs of one browser already use are right for these parts:
     cards, notes, the student's own cards, bookmarks, deletion markers, undone
     reviews, today's list, its pins and the open study session. The remote
     copy is the live side, so a tie keeps it. Before the rules run, what only
     one side changed since base is decided here, three-way, without clocks:
     - a record both hold and only one side changed: the other copy goes, as
       the rules break a tie by "keep mine", which would send two devices back
       and forth forever;
     - a record only one side holds, unchanged there since base: the other side
       removed it (a deletion marker, or an undone first grade), and the
       removal stands;
     - a record only one side holds, changed there since base, against a
       deletion marker on the other side: the change stands and the marker
       goes (a deletion can be done again, a lost change cannot be had back);
     - a deletion marker only one side holds, unchanged there since base: the
       other side wrote the record again, and the marker goes.
     The rules would weigh the record's time against the marker's: two device
     clocks, hours apart on a phone with a wrong clock. Without a base for
     these parts (Combine, two tabs without a shared text) the rules decide. */
  function sharedRules(l, r, b) {
    var store = PGRE.store, scratch = Object.create(store), mine = {}, theirs = {};
    SHARED.forEach(function (k) {
      if (own(l, k)) mine[k] = l[k];
      if (own(r, k)) theirs[k] = r[k];
    });
    var ld = get(mine, 'tombstones'), rd = get(theirs, 'tombstones');
    TIED.forEach(function (name) {
      var lm = mine[name], rm = theirs[name], fps = get(b.f, name), set = fpSet(fps);
      if (!isObj(lm) || !isObj(rm)) return;
      var lDead = get(ld, name), rDead = get(rd, name);
      keysOf(lm, rm).forEach(function (k) {
        var inL = own(lm, k), inR = own(rm, k), dead;
        if (inL && inR) {
          if (same(lm[k], rm[k])) return;
          if (set[recFp(k, lm[k])]) delete lm[k];
          else if (set[recFp(k, rm[k])]) delete rm[k];
        } else if (typeof fps === 'string') {
          dead = inL ? rDead : lDead;
          if (set[recFp(k, inL ? lm[k] : rm[k])]) delete (inL ? lm : rm)[k];
          else if (isObj(dead) && own(dead, k)) delete dead[k];
        }
      });
    });
    var agreed = fpSet(get(b.f, 'dead'));
    if (typeof get(b.f, 'dead') === 'string' && isObj(ld) && isObj(rd)) {
      keysOf(ld, rd).forEach(function (m) {
        var lm = get(ld, m), rm = get(rd, m);
        if (!isObj(lm) || !isObj(rm)) return;
        keysOf(lm, rm).forEach(function (k) {
          var inL = own(lm, k), side = inL ? lm : rm;
          if (inL !== own(rm, k) && agreed[deadFp(m, k, side[k])]) delete side[k];
        });
      });
    }
    var day = fpSet(b.f.formulaDay);
    if (!same(mine.formulaDay, theirs.formulaDay)) {
      if (day[recFp('', mine.formulaDay === undefined ? null : mine.formulaDay)]) delete mine.formulaDay;
      else if (day[recFp('', theirs.formulaDay === undefined ? null : theirs.formulaDay)]) delete theirs.formulaDay;
    }
    var quarantine = union(r.formulaQuarantine, l.formulaQuarantine);
    if (quarantine.length) theirs.formulaQuarantine = quarantine;
    scratch.state = theirs;
    scratch._mergeFromDisk(mine);
    var out = {};
    SHARED.concat(['formulaQuarantine']).forEach(function (k) {
      if (theirs[k] !== undefined) out[k] = theirs[k];
      else if (own(l, k) || own(r, k)) out[k] = null;
    });
    return out;
  }

  /* A new card of the student's own gets the next free number, so two devices
     that are apart give the same number to two different cards. The other
     device's card is published already; this device's card takes a new number,
     together with its schedule, its reviews and its places in today's list.
     A deletion marker can only mean a card its device knew, so a marker on the
     one side and a card made since base on the other are two cards as well.
     Not so a marker both sides agreed on: a new card never takes the number
     of a deleted one, so the card on the other side is the same card, kept
     there by a later edit (base forgets a card once it is deleted).
     Changes l, which is a copy. */
  function separateUserCards(l, r, b) {
    var ids = get(b.f, 'userIds'), known = fpSet(ids), agreed = fpSet(get(b.f, 'dead'));
    var lDead = obj(get(l.tombstones, 'userCards')), rDead = obj(get(r.tombstones, 'userCards'));
    function made(id, card) { return isObj(card) && !!card.createdAt && !known[recFp(id, card.createdAt)]; }
    function newDead(dead, id) { return own(dead, id) && !agreed[deadFp('userCards', id, dead[id])]; }
    keysOf(l.userCards, lDead).forEach(function (id) {
      var mine = get(l.userCards, id), theirs = get(r.userCards, id), m = /^(user-[a-z]+-)\d+$/.exec(id), clash;
      if (isObj(mine) && isObj(theirs)) clash = mine.createdAt !== theirs.createdAt && made(id, mine);
      else clash = ids !== undefined && (mine ? newDead(rDead, id) && made(id, mine) : !own(rDead, id) && newDead(lDead, id) && made(id, theirs));
      if (!m || !clash) return;
      var top = 0;
      [l, r].forEach(function (st) {
        keysOf(st.userCards).concat(keysOf(st.cards), keysOf(get(st.tombstones, 'userCards'))).forEach(function (k) {
          if (k.indexOf(m[1]) === 0 && /^\d+$/.test(k.slice(m[1].length))) top = Math.max(top, +k.slice(m[1].length));
        });
      });
      var fresh = m[1] + (top + 1);
      ['userCards', 'cards', 'cardNotes', 'formulaSuspended', 'formulaDay', 'formulaStudy'].forEach(function (k) {
        if (own(l, k)) l[k] = renamed(l[k], id, fresh);
      });
      if (own(lDead, id)) lDead = l.tombstones.userCards = renamed(lDead, id, fresh);
      var rows = Object.create(null);
      arr(r.cardReviews).forEach(function (x) { if (isObj(x)) rows[ID.cardReviews(x)] = 1; });
      l.cardReviews = arr(l.cardReviews).map(function (x) {
        return isObj(x) && x.id === id && !rows[ID.cardReviews(x)] ? renamed(x, id, fresh) : x;
      });
      ['formulaPinFacts', 'reviewUndos'].forEach(function (k) {
        keysOf(l[k]).forEach(function (op) { if (!own(r[k], op)) l[k][op] = renamed(l[k][op], id, fresh); });
      });
    });
  }
  function renamed(v, from, to) {
    if (v === from) return to;
    if (Array.isArray(v)) return v.map(function (x) { return renamed(x, from, to); });
    if (!isObj(v)) return v;
    var out = {};
    Object.keys(v).forEach(function (k) { out[k === from ? to : k] = renamed(v[k], from, to); });
    return out;
  }

  /* opts.tabs       two tabs of one browser: device-only parts merge too
     opts.combine    first join, "Combine both": see combineBase
     opts.holdExams  a sitting is on screen: never change it or take it away */
  function merge(local, remote, base, opts) {
    opts = opts || {};
    var l = clone(local), r = clone(remote), b = isObj(base) ? fillBase(base, l, r) : emptyBase(), out;
    if (!isObj(b.f)) b.f = {};
    if (!opts.tabs) separateUserCards(l, r, b);

    out = mergeMap(otherKeys(l), otherKeys(r), b.f.other, { both: function (k, lv) { return lv; } });
    var shared = sharedRules(l, r, b);
    Object.keys(shared).forEach(function (k) { out[k] = shared[k]; });

    out.created = typeof l.created === 'string' && (typeof r.created !== 'string' || l.created < r.created)
      ? l.created : r.created;

    // Counters: both sides' changes add up.
    out.xp = add(num(l.xp), num(r.xp), num(b.xp));
    out.questions = mergeCounterMap(obj(l.questions), obj(r.questions), b.q, Q_FIELDS, 'firstCorrect');
    out.topics = mergeCounterMap(obj(l.topics), obj(r.topics), b.t, T_FIELDS);
    out.studyLog = mergeNumberMap(l.studyLog, r.studyLog, b.d);
    out.timerStats = isObj(r.timerStats) ? r.timerStats : {};
    ['sessions', 'seconds'].forEach(function (f, i) {
      out.timerStats[f] = add(num(get(l.timerStats, f)), num(get(r.timerStats, f)), num(arr(b.ts)[i]));
    });
    out.mistakes = mergeMistakes(obj(l.mistakes), obj(r.mistakes), b);
    out.today = mergeToday(l.today, r.today, b.today);
    out.streak = mergeStreak(l.streak, r.streak, out.daysActive);
    out.formulaCheckIn = mergeStreak(l.formulaCheckIn, r.formulaCheckIn);

    // Per key: the side that changed since base.
    out.plan = mergeMap(l.plan, r.plan, b.f.plan, { both: function (k, lv, rv) {
      var win = opts.combine && !(lv && lv.done) ? rv : lv;
      if (!isObj(win)) return lv || rv;
      win = clone(win);
      if ((lv && lv.xpGranted) || (rv && rv.xpGranted)) win.xpGranted = true;
      return win;
    } });
    out.flags = mergeMap(l.flags, r.flags, b.f.flags, { both: function (k, lv, rv) {
      if (k === 'matchBest' && isObj(lv) && isObj(rv)) {
        var m = {};
        keysOf(lv, rv).forEach(function (p) {
          var x = get(lv, p), y = get(rv, p);
          m[p] = typeof x === 'number' && typeof y === 'number' ? Math.min(x, y) : (x === undefined ? y : x);
        });
        return m;
      }
      return opts.combine ? (rv || lv) : lv;
    } });
    var earliest = function (k, lv, rv) {
      return typeof lv === 'string' && (typeof rv !== 'string' || lv < rv) ? lv : rv;
    };
    out.achievements = mergeMap(l.achievements, r.achievements, b.f.achievements, { always: true, both: earliest });
    // A one-shot marker is never taken away: without `ankiReset2026` the next
    // load() would wipe every card schedule.
    out.migrations = mergeMap(l.migrations, r.migrations, b.f.migrations, { always: true, keep: true, both: earliest });
    var ls = opts.tabs ? obj(l.settings) : obj(syncedPart({ settings: obj(l.settings) }).settings);
    var rs = opts.tabs ? obj(r.settings) : obj(syncedPart({ settings: obj(r.settings) }).settings);
    out.settings = mergeMap(ls, rs, b.f.settings, { both: function (k, lv) { return lv; } });
    if (!opts.tabs) keepDeviceSettings(out, l);

    // Logs: union by identity.
    out.attempts = mergeList(l.attempts, r.attempts, { id: ID.attempts, base: b.f.attempts, del: true,
      both: bothAttempts, order: function (a) { return text(a.ts); } });
    out.sessions = mergeList(l.sessions, r.sessions, { id: ID.sessions, base: b.f.sessions, del: true,
      both: bothSessions, order: function (s) { return text(s.startedAt); } });
    out.exams = mergeList(l.exams, r.exams, { id: ID.exams, base: b.f.exams, del: true, both: bothExams,
      hold: function (e) { return !!opts.holdExams && !e.submittedAt; },
      order: function (e) { return text(e.startedAt); } });
    out.focusSessions = mergeList(l.focusSessions, r.focusSessions, { id: ID.focusSessions,
      order: function (s) { return text(s.endedAt); } }).slice(-FOCUS_CAP);
    out.log = newestFirst(mergeList(l.log, r.log, { id: ID.log, order: function () { return 0; } }), r.log);
    var lRev = arr(l.cardReviews), rRev = arr(r.cardReviews);
    out.cardReviews = mergeReviews(lRev, rRev, obj(out.reviewUndos));
    out.reviewMonths = mergeMonths(obj(l.reviewMonths), obj(r.reviewMonths), b.rm,
      lRev.length >= REVIEW_CAP && rRev.length >= REVIEW_CAP);
    if (out.cardReviews.length > REVIEW_CAP) {
      foldRows(out.reviewMonths, out.cardReviews.slice(0, out.cardReviews.length - REVIEW_CAP));
      out.cardReviews = out.cardReviews.slice(-REVIEW_CAP);
    }

    if (opts.tabs) mergeDeviceParts(out, l, r);
    else DEVICE_KEYS.forEach(function (k) { if (own(l, k)) out[k] = l[k]; });
    return out;
  }

  function keepDeviceSettings(out, l) {
    DEVICE_SETTINGS.forEach(function (k) { if (own(l.settings, k)) out.settings[k] = l.settings[k]; });
  }

  function newestFirst(list, before) {
    if (list.length === arr(before).length) return list;
    return list.map(function (rec, i) { return { rec: rec, k: text(rec.ts), i: i }; })
      .sort(function (a, b) { return a.k < b.k ? 1 : a.k > b.k ? -1 : a.i - b.i; })
      .map(function (x) { return x.rec; })
      .slice(0, LOG_CAP);
  }

  /* Two tabs of one browser also share what never leaves the device. `l` is
     this tab, `r` the newer write on disk. */
  function mergeDeviceParts(out, l, r) {
    var t = Object.create(PGRE.store);
    t.state = { timer: l.timer };
    t._mergeFromDisk({ timer: r.timer });
    if (own(l, 'timer') || own(r, 'timer')) out.timer = t.state.timer || r.timer;
    var lf = l.lastFormulaReceipt || null, rf = r.lastFormulaReceipt || null;
    out.lastFormulaReceipt = !lf || (rf && text(rf.exportedAt) > text(lf.exportedAt)) ? rf : lf;
    var sync = pickSync(l._sync, r._sync);
    if (sync) out._sync = sync;
    out._rev = l._rev;
    out._epoch = l._epoch;
  }

  /* Two tabs' `_sync`: the copy with the higher hub version. Where they agree
     a push that is under way stands, then the newer write (r). */
  function pickSync(l, r) {
    if (!isObj(l)) return isObj(r) ? r : null;
    if (!isObj(r)) return l;
    if (num(l.n) !== num(r.n)) return num(l.n) > num(r.n) ? l : r;
    // r was written on top of l, so it knows what became of l's push.
    var knows = Array.isArray(l.w) && Array.isArray(r.w) && r.w.indexOf(l.w[0]) !== -1;
    return l.pending && !knows ? l : r;
  }

  /* This tab's live state absorbs a newer write of a sibling tab. `_sync` and
     the numbers it belongs to must move together, so this is three-way against
     the newest text both were made from. Without such a text, the larger of
     two numbers stands (never counted twice); records of both are kept.
     texts: what this tab wrote or read, [{ w: its write, line: all its writes, text }] */
  function mergeTabs(live, disk, texts) {
    var next = tabMerge(live, disk, texts, 0);
    if (!next) {
      var lb = extractBase(live, true), rb = extractBase(disk, true);
      var base = shareLower(live._sync && pickSync(live._sync, disk._sync) === live._sync ? rb : lb, lb, rb);
      // Nothing is known of the records: all are new, and the clocks of this
      // one browser decide between a record and its deletion marker.
      TIED.concat(LISTS, ['mistakes', 'plan', 'flags', 'achievements', 'dead']).forEach(function (k) { delete base.f[k]; });
      next = joined(live, disk, base, true);
    }
    applyInPlace(live, next);
  }

  function line(st) { return arr(get(get(st, '_sync'), 'w')); }

  /* Both lists begin with their newest write, and only the oldest may fall off. */
  function joined(l, r, base, combine) {
    var next = merge(l, r, base, { tabs: true, combine: combine }), a = line(r), b = line(l), w = [], i;
    for (i = 0; i < a.length || i < b.length; i++) w.push(a[i], b[i]);
    if (next._sync) next._sync.w = union(w.filter(Boolean)).slice(0, 64);
    return next;
  }

  function tabMerge(l, r, texts, depth) {
    var a = line(l), b = line(r);
    function has(list, w) { return list.indexOf(w) !== -1; }
    var shared = texts.filter(function (t, i) {
      return has(a, t.w) && has(b, t.w) && !texts.some(function (u, j) { return j > i && u.w === t.w; });
    });
    // A write both hold that this tab never saw: no text here is the newest.
    if (!shared.length || depth > 4 || a.some(function (w) {
      return has(b, w) && !shared.some(function (t) { return has(t.line, w); });
    })) return null;
    var heads = shared.filter(function (t) {
      return !shared.some(function (u) { return u !== t && has(u.line, t.w); });
    });
    // Two tabs that merged each other at the same time share two newest texts.
    // What both were made from is then the merge of these.
    var x = heads.reduce(function (done, t) {
      var st = JSON.parse(t.text);
      return done === undefined ? st : done && tabMerge(done, st, shared, depth + 1);
    }, undefined);
    return x ? joined(l, r, tabBase(x, l._sync, r._sync)) : null;
  }

  /* Both sides may also have taken in the same version of the hub since x, each
     by itself. What that version brought is then shared as well. */
  function tabBase(x, ls, rs) {
    var b = extractBase(x, true), xs = x._sync, m = isObj(ls) && isObj(rs) && num(rs.n) < num(ls.n) ? rs : ls;
    if (!isObj(ls) || !isObj(rs) || !isObj(xs) || !isObj(m.base) || !isObj(xs.base) ||
        ls.gen !== rs.gen || ls.gen !== xs.gen || !(num(m.n) > num(xs.n))) return b;
    function shift(v, was, is) {
      if (isObj(v) || isObj(is)) {
        var out = {};
        keysOf(v, is).forEach(function (k) { out[k] = shift(get(v, k), get(was, k), get(is, k)); });
        return out;
      }
      if (Array.isArray(v) || Array.isArray(is)) {
        return arr(is).concat(arr(v).slice(arr(is).length)).map(function (u, i) { return shift(arr(v)[i], arr(was)[i], arr(is)[i]); });
      }
      return typeof v === 'number' || typeof is === 'number' ? num(v) - num(was) + num(is) : (is === undefined ? v : is);
    }
    ['xp', 'q', 't', 'd', 'ts', 'm', 'rm'].forEach(function (k) { b[k] = shift(b[k], xs.base[k], m.base[k]); });
    var day = function (t) { return isObj(t) ? t.date : null; };
    b.today = day(b.today) === day(m.base.today) ? shift(b.today, day(xs.base.today) === day(b.today) ? xs.base.today : null, m.base.today)
      : (text(day(m.base.today)) > text(day(b.today)) ? m.base.today : b.today);
    Object.keys(m.base.f).forEach(function (k) { b.f[k] = text(b.f[k]) + text(m.base.f[k]); });
    return b;
  }

  /* The remote copy replaces this device's data. What belongs to the device
     stays, and so do its one-shot markers (see merge). */
  function replace(local, remote) {
    var l = clone(local), out = clone(syncedPart(remote));
    out.migrations = mergeMap(l.migrations, out.migrations, '', { always: true, keep: true,
      both: function (k, lv, rv) { return rv; } });
    out.settings = obj(out.settings);
    keepDeviceSettings(out, l);
    DEVICE_KEYS.forEach(function (k) { if (own(l, k)) out[k] = l[k]; });
    return out;
  }

  /* Write `next` into `live` without replacing the objects other code holds:
     the exam room keeps its sitting, a drill keeps the answer row it may have
     to take back. */
  function applyInPlace(live, next) {
    Object.keys(live).forEach(function (k) { if (!own(next, k)) delete live[k]; });
    Object.keys(next).forEach(function (k) {
      // `_sync` is replaced: js/sync.js holds the old one to see that it changed.
      if (!badKey(k)) live[k] = k === '_sync' ? next[k] : put(get(live, k), next[k], get(ID, k));
    });
    return live;
  }
  function put(have, want, id) {
    if (have === want) return have;
    if (isObj(have) && isObj(want)) {
      Object.keys(have).forEach(function (k) { if (!own(want, k)) delete have[k]; });
      Object.keys(want).forEach(function (k) { if (!badKey(k)) have[k] = put(get(have, k), want[k]); });
      return have;
    }
    if (Array.isArray(have) && Array.isArray(want)) {
      var idx = Object.create(null), list;
      if (id) have.forEach(function (rec) { if (isObj(rec)) (idx[id(rec)] || (idx[id(rec)] = [])).push(rec); });
      list = want.map(function (rec) {
        var found = id && isObj(rec) ? (idx[id(rec)] || []).shift() : null;
        return found ? put(found, rec) : rec;
      });
      have.length = 0;
      list.forEach(function (rec) { have.push(rec); });
      return have;
    }
    return want;
  }

  /* ——— Is this a study state? Returns null, or what is wrong with it ——— */

  /* The data format of this build, written into every version it sends
     (js/sync.js). Raise it by one in the same change whenever what this build
     accepts or writes changes so that an older build could refuse it: validate
     below and what it reads (SPEC, Q_FIELDS, T_FIELDS, M_FIELDS, ...), the
     types of store.defaults() it reads, or unseal in js/sync.js and what it
     reaches. An older build then takes nothing in from such a version and
     offers no way out over it, which would overwrite the newer build's work on
     every device. node tools/test-sync-format.js fails until the number is
     raised. A change to how a version is sealed or packed, or to a size cap, is
     not protected by this number: an older build cannot read the envelope. */
  var FORMAT = 1;

  function scan(root) {
    var stack = [[root, 0]], nodes = 0;
    while (stack.length) {
      var top = stack.pop(), v = top[0], depth = top[1];
      if (v === null || typeof v !== 'object') continue;
      if (depth > MAX_DEPTH) return 'nested too deep';
      var keys = Object.keys(v);
      nodes += keys.length;
      if (nodes > MAX_NODES) return 'too many entries';
      for (var i = 0; i < keys.length; i++) {
        if (!Array.isArray(v) && badKey(keys[i])) return 'a forbidden entry name';
        stack.push([v[keys[i]], depth + 1]);
      }
    }
    return null;
  }

  /* null, or what is wrong: the part, and where there is one the record
     ("row 12" of a list, "entry "q7"" of a map) and its field, so whoever
     looks finds it at once: "attempts, row 1203, field correct". */
  function validate(st) {
    var out = problems(st, 1);
    return out.length ? out[0] : null;
  }

  /* Every problem of a state that sync would refuse to send, for whoever
     looks before connecting a device (in the browser console:
     PGRE.syncMerge.check()). `state` is the live state by default; what
     never leaves the device is not looked at. An empty list: nothing. */
  function check(state) {
    if (state === undefined) state = PGRE.store && PGRE.store.state;
    if (!isObj(state)) return ['not a study state'];
    var copy;
    try { copy = clone(syncedPart(state)); } catch (e) { return ['not a study state']; }
    return problems(copy, 200);
  }

  function problems(st, max) {
    var out = [];
    function bad(what) { if (out.length < max) out.push(what); return out.length >= max; }
    if (!isObj(st)) return ['not a study state'];
    var wrong = scan(st);
    if (wrong) return [wrong];
    if (typeof st.xp !== 'number' || !isFinite(st.xp) || st.xp < 0 || st.xp > CAP) return ['xp'];
    if (!isObj(st.today)) return ['today'];
    var d = PGRE.store.defaults(), i, k;
    for (k in d) {
      if (!own(d, k) || DEVICE_KEYS.indexOf(k) !== -1 || !own(st, k)) continue;
      if (Array.isArray(d[k]) ? !Array.isArray(st[k]) : (isObj(d[k]) && !isObj(st[k]))) return [k];
    }
    // A state from this app always carries these; their absence would make
    // load() treat the data as older than it is and reset parts of it.
    var need = ['questions', 'topics', 'cards', 'settings', 'attempts', 'sessions', 'exams',
      'daysActive', 'cardReviews', 'studyLog', 'migrations'];
    for (i = 0; i < need.length; i++) if (!own(st, need[i])) return [need[i]];
    if (!own(st.migrations, 'ankiReset2026')) return ['migrations, entry "ankiReset2026"'];

    function isNum(v) { return typeof v === 'number' && isFinite(v); }
    // A counter of this app never comes near CAP; a larger one is not real,
    // and a loop or a sum over it must not freeze the page.
    function isCount(v) { return isNum(v) && v >= 0 && v <= CAP; }
    function plain(v) { return v === null || typeof v !== 'object'; }
    function notNull(v) { return v != null && !Array.isArray(v); }
    function optObj(v) { return v == null || isObj(v); }
    function strOrNull(v) { return v == null || typeof v === 'string'; }
    function isStr(v) { return typeof v === 'string'; }
    // An id is also used as the name of an entry somewhere in the app.
    function isId(v) { return typeof v === 'string' && !badKey(v); }
    function every(test) {
      return function (v) {
        if (Array.isArray(v)) return v.every(test);
        return isObj(v) && Object.keys(v).every(function (key) { return v[key] == null || test(v[key]); });
      };
    }
    var TYPE = {
      s: isStr, id: isId, n: isNum, c: isCount, b: function (v) { return typeof v === 'boolean'; }, o: isObj,
      ids: function (v) { return Array.isArray(v) && v.every(isId); },
      strs: function (v) { return Array.isArray(v) && v.every(isStr); },
      nums: function (v) { return Array.isArray(v) && v.every(isNum); },
      numMap: function (v) { return !Array.isArray(v) && every(isNum)(v); },
      strMap: function (v) { return !Array.isArray(v) && every(isStr)(v); },
      topicRows: function (v) { return !Array.isArray(v) && every(shaped({ right: 'n', total: 'n' }))(v); }
    };
    /* The type of each field this app writes into such a record. A field may
       be absent or null: an older record lacks a newer field. */
    var SPEC = {
      // gamify.recordAnswer / recordExamAnswer, srs.setLastAssess.
      attempts: { ts: 's', qid: 'id', topic: 'id', picked: 'n', answer: 'n', correct: 'b', ms: 'n',
        sid: 'id', mode: 's', confidence: 's', tags: 'strs', assess: 'o' },
      // exam-engine create, submit, markGuessed. The format is text: one this
      // version does not know is shown under a plain name (js/view-exam.js).
      exams: { id: 'id', startedAt: 's', submittedAt: 's', format: 's', source: 's', title: 's',
        seed: 'n', order: 'ids', answers: 'numMap', flags: 'ids', guessed: 'ids', guessOrigin: 'strMap',
        cursor: 'n', paused: 'b', durationSec: 'n', qSec: 'numMap', limitSec: 'n', raw: 'n', total: 'n',
        scaledEst: 'n', scaledOfficial: 'b', missing: 'n', perTopic: 'topicRows' },
      mistakes: { lastPick: 'n', wrongPicks: 'nums', srs: 'o' },
      userCards: { id: 's', kind: 's', subject: 's', front: 's', back: 's', note: 's', name: 's',
        createdAt: 's', updatedAt: 's' },
      // A note was once its bare text; now { text, updatedAt } (js/notes.js).
      notes: { text: 's', updatedAt: 's' },
      cardNotes: { text: 's', updatedAt: 's' },
      sessions: { id: 'id', mode: 's', topicId: 's', label: 's', pack: 's', startedAt: 's', endedAt: 's',
        planned: 'n', answered: 'n', correct: 'n', xp: 'n' },
      focusSessions: { startedAt: 's', endedAt: 's', seconds: 'n', goalMin: 'n', met: 'b' },
      cardReviews: { d: 's', id: 's', g: 's', op: 's' },
      log: { kind: 's', text: 's', xp: 'n', ts: 's' },
      // The schedule of one Recall card (state.cards[id]): srs.gradeCard,
      // migrateEasy10, requeueCuratedCards, the soft pins, and
      // store.normalizeRecallState (_quarantined, _dueRepaired). NaN reaches
      // the stored text as null. Other fields reach no page and stay free.
      cards: { reps: 'c', lapses: 'c', interval: 'c', ease: 'c', reviews: 'c', due: 's', lastGrade: 's',
        lastReviewedAt: 's', lastReviewedDay: 's', scheme: 's', lastReviewOpId: 's', softHold: 'b',
        _quarantined: 's', _dueRepaired: 's' }
    };
    var COUNTED = { questions: Q_FIELDS, topics: T_FIELDS, mistakes: M_FIELDS };
    /* '' when every field of the record has its type, else the first that has not. */
    function fieldOf(spec, rec) {
      for (var f in spec) if (own(spec, f) && rec[f] != null && !TYPE[spec[f]](rec[f])) return f;
      return '';
    }
    function shaped(spec) {
      return function (rec) { return isObj(rec) && fieldOf(spec, rec) === ''; };
    }
    function counted(fields) {
      return function (rec) {
        return isObj(rec) && fields.every(function (f) { return rec[f] == null || isCount(rec[f]); });
      };
    }
    function months(m) {
      return isObj(m) && Object.keys(m).every(function (sub) {
        return isObj(m[sub]) && Object.keys(m[sub]).every(function (f) { return isCount(m[sub][f]); });
      });
    }
    var exam = shaped(SPEC.exams);
    // A sitting in progress always has its questions (exam-engine create);
    // the exam room cannot open one without them.
    function sittingField(e) {
      if (e.order != null && !(Array.isArray(e.order) && e.order.length <= MAX_EXAM)) return 'order';
      if (e.submittedAt == null && !Array.isArray(e.order)) return 'order';
      if (!optObj(e.answers)) return 'answers';
      if (e.flags != null && !Array.isArray(e.flags)) return 'flags';
      return '';
    }
    function sitting(e) { return exam(e) && sittingField(e) === ''; }
    function noteRec(v) { return isStr(v) || shaped(SPEC.notes)(v); }
    /* The card before a grade (cardReviews[].prev, reviewUndos[].prev): an
       undo, or a merge that applies one (store._mergeFromDisk), puts it back
       in cards. '' when it is absent, null or a card record. */
    function prevField(rec) {
      if (!isObj(rec) || rec.prev == null) return '';
      if (!isObj(rec.prev)) return 'prev';
      var f = fieldOf(SPEC.cards, rec.prev);
      return f ? 'prev.' + f : '';
    }
    var rules = {
      questions: counted(Q_FIELDS), topics: counted(T_FIELDS),
      mistakes: function (v) { return counted(M_FIELDS)(v) && shaped(SPEC.mistakes)(v); },
      cards: shaped(SPEC.cards),
      userCards: shaped(SPEC.userCards),
      notes: noteRec, cardNotes: noteRec,
      bookmarks: plain, formulaSuspended: plain,
      studyLog: isCount, timerStats: isCount, achievements: plain, migrations: plain, settings: plain,
      daysActive: function (v) { return typeof v === 'string'; },
      attempts: function (a) { return shaped(SPEC.attempts)(a) && typeof a.ts === 'string'; },
      sessions: shaped(SPEC.sessions),
      exams: sitting,
      focusSessions: shaped(SPEC.focusSessions),
      cardReviews: function (v) { return shaped(SPEC.cardReviews)(v) && prevField(v) === ''; },
      log: shaped(SPEC.log),
      contentMeta: isObj,
      tombstones: isObj, reviewUndos: function (v) { return isObj(v) && prevField(v) === ''; },
      formulaPinFacts: isObj, packReceipts: notNull,
      reviewMonths: months
    };
    /* The field of a refused record, or '' when the record as a whole is wrong. */
    function fieldWhy(part, rec) {
      if (!isObj(rec)) return '';
      var list = COUNTED[part] || [], j, f;
      for (j = 0; j < list.length; j++) if (rec[list[j]] != null && !isCount(rec[list[j]])) return list[j];
      if (SPEC[part] && (f = fieldOf(SPEC[part], rec))) return f;
      if (part === 'attempts' && typeof rec.ts !== 'string') return 'ts';
      if (part === 'exams') return sittingField(rec);
      if (part === 'cardReviews' || part === 'reviewUndos') return prevField(rec);
      return '';
    }
    for (k in rules) {
      if (st[k] == null) continue;
      if (typeof st[k] !== 'object') { if (bad(k)) return out; continue; }
      var list = st[k], keys = Object.keys(list);
      for (i = 0; i < keys.length; i++) {
        if (rules[k](list[keys[i]])) continue;
        var at = Array.isArray(list) ? 'row ' + keys[i] : 'entry ' + JSON.stringify(String(keys[i]).slice(0, 40));
        var field = fieldWhy(k, list[keys[i]]);
        if (bad(k + ', ' + at + (field ? ', field ' + field : ''))) return out;
      }
    }
    var objects = ['reviewUndos', 'formulaPinFacts', 'formulaDay', 'formulaStudy', 'formulaStudyEnd',
      'lastAgentReceipt'];
    for (i = 0; i < objects.length; i++) if (!optObj(st[objects[i]]) && bad(objects[i])) return out;
    var t = st.today;
    // gamify.recordAnswer adds the question's topic as it is: null for a
    // question without one.
    function topicList(v) { return Array.isArray(v) && v.every(function (x) { return x === null || isId(x); }); }
    var todayField = !strOrNull(t.date) ? 'date' : (t.topics != null && !topicList(t.topics)) ? 'topics'
      : (t.claimed != null && !Array.isArray(t.claimed)) ? 'claimed'
      : (!optObj(t.qotd) || (t.qotd && !shaped({ qid: 'id', correct: 'b', picked: 'n' })(t.qotd))) ? 'qotd' : '';
    if (!todayField) {
      ['answered', 'correct', 'run', 'bestRun', 'planTasks', 'examAnswered'].some(function (f) {
        if (t[f] != null && !isCount(t[f])) todayField = f;
        return !!todayField;
      });
    }
    if (todayField && bad('today, field ' + todayField)) return out;
    var day = st.formulaDay;
    if (day) {
      var dayField = (day.reviewIds != null && !TYPE.ids(day.reviewIds)) ? 'reviewIds'
        : (day.newIds != null && !TYPE.ids(day.newIds)) ? 'newIds' : '';
      if (dayField && bad('formulaDay, field ' + dayField)) return out;
    }
    var runs = ['streak', 'formulaCheckIn'];
    for (i = 0; i < runs.length; i++) {
      var run = st[runs[i]];
      if (run == null) continue;
      var runField = !strOrNull(run.lastDay) ? 'lastDay' : (run.current != null && !isCount(run.current)) ? 'current'
        : (run.best != null && !isCount(run.best)) ? 'best' : '';
      if (runField && bad(runs[i] + ', field ' + runField)) return out;
    }
    for (k in d.settings) {
      if (own(d.settings, k) && own(st.settings, k) && st.settings[k] != null &&
          (typeof st.settings[k] !== typeof d.settings[k] ||
           (typeof st.settings[k] === 'number' && !isFinite(st.settings[k]))) && bad('settings, field ' + k)) return out;
    }
    return out;
  }

  return {
    DEVICE_KEYS: DEVICE_KEYS,
    DEVICE_SETTINGS: DEVICE_SETTINGS,
    own: own,
    isObj: isObj,
    clone: clone,
    canon: canon,
    syncedPart: syncedPart,
    hashOf: hashOf,
    extractBase: extractBase,
    combineBase: combineBase,
    merge: merge,
    mergeTabs: mergeTabs,
    pickSync: pickSync,
    replace: replace,
    applyInPlace: applyInPlace,
    FORMAT: FORMAT,
    validate: validate,
    check: check
  };
})();
