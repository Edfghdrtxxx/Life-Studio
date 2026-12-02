/* Mock-exam engine — the model behind the timed simulator (UI lives in
   js/view-exam.js). Owns: question-draw (weighted current format / verbatim
   legacy replay), the in-progress exam record, scoring, the raw→scaled
   estimate, and submission (which commits answers to the attempt log + mistake
   book and awards the completion XP). Loaded synchronously by index.html (the
   <script> tag right before view-exam.js); the dynamic-injector fallback in
   view-exam.js is dormant under that load order. */
window.PGRE = window.PGRE || {};

PGRE.examEngine = (function () {

  /* ——— Formats ——— */
  var FORMAT_META = {
    '70x120':  { questions: 70,  minutes: 120, label: '70 questions · 120 min' },
    '100x170': { questions: 100, minutes: 170, label: '100 questions · 170 min' }
  };

  /* What a sitting's format is called. A sitting synced from another device
     can name a format this version does not know (a later one): it is still
     listed, under a plain name, instead of breaking the screen. */
  function formatLabel(format) {
    return Object.prototype.hasOwnProperty.call(FORMAT_META, format) ? FORMAT_META[format].label : 'Other format';
  }

  /* Official GRE Physics content weights (ETS test-content outline), keyed on
     this app's topic ids. Order is the draw/report order. Sums to 100. */
  var WEIGHTS = [
    { topic: 'cm', weight: 20 }, { topic: 'em', weight: 18 }, { topic: 'qm', weight: 13 },
    { topic: 'th', weight: 10 }, { topic: 'at', weight: 10 }, { topic: 'sp', weight: 9 },
    { topic: 'ow', weight: 8 },  { topic: 'sr', weight: 6 },  { topic: 'lb', weight: 6 }
  ];

  /* ——— Raw → scaled score estimate ———
     GRE Physics scaled scores run 200–990 in 10-point steps. ETS does not
     publish a single official conversion; each released practice book
     (GR8677, GR9277, GR9677, GR0177, GR1777) prints its own raw→scaled table
     and they differ test to test. The anchors below are a hand-averaged
     "lookalike" of those published tables, expressed against FRACTION CORRECT
     so it works for both the 70- and 100-question formats. It is an ESTIMATE
     ONLY — treat it as a ballpark, not an ETS-equated score. Linear
     interpolation between anchors, rounded to the nearest 10, clamped 200–990. */
  var SCALE_ANCHORS = [
    [1.00, 990], [0.85, 940], [0.70, 870], [0.55, 790], [0.45, 730],
    [0.35, 660], [0.25, 590], [0.15, 510], [0.08, 450], [0.00, 380]
  ];

  function scaledEstimate(raw, total) {
    if (!total) return null;
    var f = raw / total, a = SCALE_ANCHORS, scaled;
    if (f >= a[0][0]) scaled = a[0][1];
    else if (f <= a[a.length - 1][0]) scaled = a[a.length - 1][1];
    else {
      for (var i = 0; i < a.length - 1; i++) {
        var hi = a[i], lo = a[i + 1];
        if (f <= hi[0] && f >= lo[0]) {
          var t = (f - lo[0]) / (hi[0] - lo[0]);
          scaled = lo[1] + t * (hi[1] - lo[1]);
          break;
        }
      }
    }
    scaled = Math.round(scaled / 10) * 10;
    return Math.max(200, Math.min(990, scaled));
  }

  /* ——— Seeded RNG (mulberry32) — reproducible draws per seed ——— */
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function newSeed() {
    return (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
  }

  /* Largest-remainder apportionment of `total` questions across the weights,
     so the per-topic counts always sum to exactly `total`. */
  function allocate(total) {
    var rows = WEIGHTS.map(function (w) {
      var exact = total * w.weight / 100;
      return { topic: w.topic, n: Math.floor(exact), frac: exact - Math.floor(exact) };
    });
    var used = rows.reduce(function (s, r) { return s + r.n; }, 0);
    var left = total - used;
    var byFrac = rows.slice().sort(function (a, b) { return b.frac - a.frac; });
    for (var i = 0; i < left; i++) byFrac[i % byFrac.length].n += 1;
    var map = {};
    rows.forEach(function (r) { map[r.topic] = r.n; });
    return map;
  }

  /* Weighted mocks use the default practice pool, which already includes
     questions from submitted intact exams and excludes unsat ones. */
  function drawPool() {
    return PGRE.allQuestions();
  }

  function buildWeighted(seed) {
    var pool = drawPool();
    var need = FORMAT_META['70x120'].questions;
    if (pool.length < need) return null;

    var rand = rng(seed);
    var seen = PGRE.store.state.questions; // qid -> record; presence == attempted
    var byTopic = {};
    pool.forEach(function (q) { (byTopic[q.topic] = byTopic[q.topic] || []).push(q); });

    function shuffleSeed(arr) {
      var b = arr.slice();
      for (var i = b.length - 1; i > 0; i--) {
        var j = Math.floor(rand() * (i + 1));
        var tmp = b[i]; b[i] = b[j]; b[j] = tmp;
      }
      return b;
    }
    // unseen questions first, each group shuffled by the seed
    function unseenFirst(arr) {
      var unseen = [], done = [];
      arr.forEach(function (q) {
        var rec = typeof PGRE.questionRecord === 'function' ? PGRE.questionRecord(q.id) : seen[q.id];
        (rec ? done : unseen).push(q);
      });
      return shuffleSeed(unseen).concat(shuffleSeed(done));
    }

    var alloc = allocate(need);
    var chosen = [], taken = {};
    WEIGHTS.forEach(function (w) {
      var want = alloc[w.topic] || 0;
      unseenFirst(byTopic[w.topic] || []).slice(0, want).forEach(function (q) {
        chosen.push(q); taken[q.id] = true;
      });
    });
    // topics short on questions leave a gap — fill it from the rest of the bank
    if (chosen.length < need) {
      var rest = pool.filter(function (q) { return !taken[q.id]; });
      unseenFirst(rest).slice(0, need - chosen.length).forEach(function (q) {
        chosen.push(q); taken[q.id] = true;
      });
    }
    // interleave topics like a real sitting
    var order = shuffleSeed(chosen).slice(0, need).map(function (q) { return q.id; });
    return { order: order, format: '70x120', source: 'weighted', title: null };
  }

  /* ——— Draw: verbatim replay (book sample exams + released ETS exams) ——— */
  /* Every replayable exam, real ETS releases first. Both banks are gitignored
     content files, so reads stay guarded against absence. */
  function replayList() {
    return (PGRE.ETS_EXAMS || []).concat(PGRE.BOOK_EXAMS || []);
  }

  function examById(id) {
    var list = replayList();
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
    // Back-compat: 'x1'..'x3' predate exam ids and mean BOOK_EXAMS by position.
    var idx = { x1: 0, x2: 1, x3: 2 }[id];
    return idx != null ? ((PGRE.BOOK_EXAMS || [])[idx] || null) : null;
  }

  function legacyExam(source) {
    var ex = examById(source);
    if (!ex || !ex.questions || !ex.questions.length) return null;
    return {
      order: ex.questions.map(function (q) { return q.id; }),
      format: FORMAT_META[ex.format] ? ex.format : '100x170',
      source: source,
      title: ex.title || 'Released exam'
    };
  }

  /* Official raw→scaled conversion for replayed exams that carry their
     practice book's published table ({raw, scaled} rows). Exact row lookup;
     null when the exam has no table or the raw value isn't in it — callers
     fall back to the estimate. */
  function officialScaled(raw, source) {
    var ex = source ? examById(source) : null;
    var rows = ex && ex.scale;
    if (!rows || !rows.length) return null;
    for (var i = 0; i < rows.length; i++) if (rows[i].raw === raw) return rows[i].scaled;
    return null;
  }

  /* GR0877 p.89, GR0177 p.71, GR9677 p.73: the published table is indexed
     by C − I/4, rounded to the nearest whole number (half rounds up: 36.5 → 37).
     Unanswered questions are omitted. Tables start at raw 0 (negative C − I/4
     uses that floor). GR1777 p.5 and ets2024 / GR1775 p.4–5 index by number
     correct. */
  var FORMULA_RAW_SOURCES = { gr9677: 1, gr0177: 1, gr0877: 1 };

  function usesFormulaRaw(source) {
    return !!(source && FORMULA_RAW_SOURCES[source]);
  }

  function formulaRaw(correct, incorrect) {
    var c = Number(correct);
    var w = Number(incorrect);
    if (!isFinite(c) || !isFinite(w) || c < 0 || w < 0) return null;
    var r = Math.round(c - w / 4);
    return r < 0 ? 0 : r;
  }

  function incorrectFromRecord(exam) {
    if (!exam || exam.raw == null || !exam.answers || !exam.order) return null;
    var answered = 0;
    exam.order.forEach(function (qid) {
      if (exam.answers[qid] != null) answered += 1;
    });
    var incorrect = answered - exam.raw;
    if (!isFinite(incorrect) || incorrect < 0) return null;
    return incorrect;
  }

  function tableRaw(source, correct, incorrect) {
    if (usesFormulaRaw(source)) return formulaRaw(correct, incorrect);
    return correct;
  }

  /* Read-only scaled score for results/history. Recomputes formula-raw
     sittings from stored number-correct plus answers; never writes. */
  function scaleDisplay(exam) {
    if (!exam) return { scaled: null, official: false, rule: 'estimate', stale: false, tableRaw: null };
    var source = exam.source;
    var stored = exam.scaledEst;
    if (usesFormulaRaw(source)) {
      var incorrect = incorrectFromRecord(exam);
      if (incorrect == null || exam.raw == null) {
        return { scaled: stored, official: !!exam.scaledOfficial, rule: 'old', stale: true, tableRaw: exam.raw };
      }
      var fRaw = formulaRaw(exam.raw, incorrect);
      var looked = fRaw == null ? null : officialScaled(fRaw, source);
      if (looked != null) {
        return { scaled: looked, official: true, rule: 'formula', stale: false, tableRaw: fRaw };
      }
      return { scaled: stored, official: !!exam.scaledOfficial, rule: 'old', stale: true, tableRaw: fRaw };
    }
    var nRaw = exam.raw;
    var official = nRaw == null ? null : officialScaled(nRaw, source);
    if (official != null) {
      return { scaled: official, official: true, rule: 'correct', stale: false, tableRaw: nRaw };
    }
    return { scaled: stored, official: false, rule: 'estimate', stale: false, tableRaw: nRaw };
  }

  /* Is there enough content to start this format/source right now? */
  function canStart(format, source) {
    if (source || format === '100x170') {
      var built = legacyExam(source);
      return built ? { ok: true } : { ok: false, need: 0, have: 0, legacy: true };
    }
    var have = drawPool().length;
    var need = FORMAT_META['70x120'].questions;
    return have >= need ? { ok: true } : { ok: false, need: need, have: have, legacy: false };
  }

  /* ——— The in-progress record lives in state.exams (submittedAt == null).
     Only one may be active; creating a new one drops any prior unfinished one. */
  function active() {
    var arr = PGRE.store.state.exams;
    for (var i = arr.length - 1; i >= 0; i--) if (!arr[i].submittedAt) return arr[i];
    return null;
  }

  function byId(id) {
    var arr = PGRE.store.state.exams;
    for (var i = arr.length - 1; i >= 0; i--) if (arr[i].id === id) return arr[i];
    return null;
  }

  function history() {
    return PGRE.store.state.exams.filter(function (x) { return x.submittedAt; })
      .slice().sort(function (a, b) { return a.submittedAt < b.submittedAt ? 1 : -1; });
  }

  function create(config) {
    var seed = newSeed();
    var built = config.source ? legacyExam(config.source) : buildWeighted(seed);
    if (!built) return null;
    var s = PGRE.store.state;
    // drop any earlier unfinished exam — only one active sitting at a time
    s.exams = s.exams.filter(function (x) { return x.submittedAt; });
    var meta = FORMAT_META[built.format];
    var exam = {
      id: 'ex-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36),
      startedAt: new Date().toISOString(),
      submittedAt: null,
      format: built.format,
      source: built.source,
      title: built.title,
      seed: seed,
      order: built.order,
      answers: {},        // qid -> choice index
      flags: [],          // [qid]
      cursor: 0,          // resume position
      paused: false,
      durationSec: 0,     // elapsed seconds (advances only while running)
      qSec: {},           // qid -> seconds on screen while the clock ran (see Per-question time)
      limitSec: meta.minutes * 60,
      raw: null, total: built.order.length, scaledEst: null, perTopic: null
    };
    s.exams.push(exam);
    PGRE.store.save();
    return exam;
  }

  function discard(exam) {
    var s = PGRE.store.state;
    s.exams = s.exams.filter(function (x) { return x !== exam; });
    PGRE.store.save();
  }

  /* Persist a choice on the in-progress sitting. Returns false when the
     store cannot write so the room keeps the on-screen selection. */
  function persistAnswer(exam, idx) {
    if (!(typeof PGRE.store.canWrite === 'function' ? PGRE.store.canWrite() : true)) {
      PGRE.persistWarning(true);
      return false;
    }
    if (!exam || exam.submittedAt) return false;
    var qid = exam.order[exam.cursor];
    if (exam.answers[qid] === idx) delete exam.answers[qid];
    else exam.answers[qid] = idx;
    PGRE.store.save();
    return true;
  }

  /* ——— Per-question time ———
     `exam.qSec` maps a qid to the seconds that question was on screen while
     the clock ran. It is a running total: leaving a question and coming back
     adds to the same entry. The room (js/view-exam.js) calls dwellSync on
     every change that can start or stop the count: another question, Pause
     and Resume, a hidden or shown tab, leaving the room. Exactly one span is
     open at a time, and a span counts only while the clock runs, the sitting
     is not paused, and the tab is visible. Submit closes the last span and
     writes each total to that question's attempt row as `ms`. A sitting saved
     before this field existed has no qSec: questionSec reads null for every
     question and its attempt rows keep `ms: null`. */
  var dwellSpan = null;   // { exam, qid, at } while one question is being timed

  /* Add the open span to its question and close it. Returns the seconds added. */
  function dwellClose(now) {
    var s = dwellSpan;
    dwellSpan = null;
    if (!s) return 0;
    if (typeof now !== 'number') now = Date.now();
    var sec = (now - s.at) / 1000;
    if (!(sec > 0) || !isFinite(sec) || s.exam.submittedAt) return 0;
    var m = s.exam.qSec;
    if (!m || typeof m !== 'object' || Array.isArray(m)) m = s.exam.qSec = {};
    var before = typeof m[s.qid] === 'number' && isFinite(m[s.qid]) ? m[s.qid] : 0;
    m[s.qid] = Math.round((before + sec) * 1000) / 1000;
    return sec;
  }

  /* Close any open span, then open one on the question at exam.cursor when
     gate = { running, visible } says the count may run. */
  function dwellSync(exam, gate, now) {
    if (typeof now !== 'number') now = Date.now();
    dwellClose(now);
    if (!exam || exam.submittedAt || exam.paused || !gate || !gate.running || !gate.visible) return false;
    var qid = exam.order && exam.order[exam.cursor];
    if (!qid) return false;
    dwellSpan = { exam: exam, qid: qid, at: now };
    return true;
  }

  /* Move the open span's seconds into qSec without ending it, so a periodic
     save and a reload keep the latest time. No span open: nothing happens. */
  function dwellFlush(now) {
    var s = dwellSpan;
    if (!s) return false;
    return dwellSync(s.exam, { running: true, visible: true }, now);
  }

  /* Seconds recorded for one question, or null when there is none. */
  function questionSec(exam, qid) {
    var m = exam && exam.qSec;
    var v = (m && typeof m === 'object' && !Array.isArray(m)) ? m[qid] : null;
    return (typeof v === 'number' && isFinite(v) && v > 0) ? v : null;
  }


  function diskBlob() {
    try { return localStorage.getItem(PGRE.store.KEY); } catch (e) { return null; }
  }

  /* Put the pre-submit heap back, on the same exam object the room holds,
     so submittedAt stays empty and a later Submit files the answers once. */
  function undoFailedSubmit(exam, snap) {
    var prior = null;
    var i;
    var snapExams = snap.exams || [];
    for (i = 0; i < snapExams.length; i++) {
      if (snapExams[i] && exam && snapExams[i].id === exam.id) prior = snapExams[i];
    }
    var restored = JSON.parse(JSON.stringify(snap));
    if (exam && prior) {
      var keys = Object.keys(exam);
      for (i = 0; i < keys.length; i++) delete exam[keys[i]];
      keys = Object.keys(prior);
      for (i = 0; i < keys.length; i++) exam[keys[i]] = prior[keys[i]];
      var list = restored.exams || [];
      for (i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === exam.id) list[i] = exam;
      }
    }
    PGRE.store.state = restored;
  }

  /* Score, commit every question to the log + mistake book (no per-answer XP),
     award the flat completion bonus, and finalize the record. */
  function submit(exam) {
    var retrying = false;
    if (!exam || exam.submittedAt) return exam;
    if (!(typeof PGRE.store.canWrite === 'function' ? PGRE.store.canWrite() : true)) {
      // This sitting is still unsubmitted, so Submit is asking to record it.
      // The study-time flush on the same click can fail the write before
      // this runs. Try again, including that case.
      retrying = true;
      PGRE.store._persistFailed = false;
    }
    // The question on screen gets its time up to this click. Closed before
    // the snapshot, so a refused write puts that time back with the rest.
    if (dwellSpan && dwellSpan.exam === exam) dwellClose(Date.now());
    var snap = JSON.parse(JSON.stringify(PGRE.store.state));
    var diskBefore = diskBlob();
    var perTopic = {}, raw = 0, missing = 0, answered = 0, incorrect = 0;
    exam.order.forEach(function (qid) {
      var q = PGRE.questionById(qid);
      if (!q) { missing += 1; return; }
      var picked = exam.answers[qid] != null ? exam.answers[qid] : null;
      if (picked != null) answered += 1;
      var correct = picked === q.answer;
      if (correct) raw += 1;
      else if (picked != null) incorrect += 1;
      var pt = perTopic[q.topic] || { right: 0, total: 0 };
      pt.total += 1; if (correct) pt.right += 1;
      perTopic[q.topic] = pt;
      // durable attempt row + mistake-book upkeep, WITHOUT recordAnswer's XP;
      // ms is the question's recorded time, null when the sitting has none
      var sec = questionSec(exam, qid);
      PGRE.gamify.recordExamAnswer(q, correct, sec == null ? null : Math.round(sec * 1000),
        { picked: picked, sid: exam.id });
    });
    exam.raw = raw;
    exam.total = exam.order.length;
    // qids the bank no longer resolves — still in total (scored as wrong), but
    // surfaced on the results hero. Absent on older records; read it as 0.
    exam.missing = missing;
    exam.perTopic = perTopic;
    exam.scaledEst = scaledEstimate(raw, exam.total);
    // Replayed released exams score on their own published ETS table instead
    var lookup = tableRaw(exam.source, raw, incorrect);
    var official = lookup == null ? null : officialScaled(lookup, exam.source);
    if (official != null) { exam.scaledEst = official; exam.scaledOfficial = true; }
    exam.paused = false;
    exam.submittedAt = new Date().toISOString();

    PGRE.store.touchDay(); // sitting a full exam counts as a study day
    // crit-mass ("Answer 30 questions in a single day"): exam answers bypass
    // td.answered (recordExamAnswer keeps the day counters practice-only), so we
    // bank this sitting's answered count into td.examAnswered and set marathonDay
    // from practice + exam combined. This covers both the full-sitting case and a
    // day split across a sub-30 exam plus sub-30 practice (35 total still unlocks).
    PGRE.store.rollDay(); // ensure td is today's before crediting the counter
    var td = PGRE.store.state.today;
    td.examAnswered = (td.examAnswered || 0) + answered;
    if (td.answered + td.examAnswered >= 30) PGRE.store.state.flags.marathonDay = true;
    PGRE.gamify.addXP(150 + raw, '· mock exam complete'); // +150 completion, +1 / correct
    PGRE.store.log('exam', 'Mock exam: ' + raw + ' / ' + exam.total + ' (' +
      formatLabel(exam.format) + ')', 150 + raw);
    PGRE.gamify.checkAchievements();
    // A retry sets the flag so a successful save clears the failure toast.
    if (retrying) PGRE.store._persistFailed = true;
    PGRE.store.save();
    if (typeof PGRE.store.canWrite === 'function' && !PGRE.store.canWrite() &&
        diskBlob() === diskBefore) {
      undoFailedSubmit(exam, snap);
      // save() skips the toast when the flag was already set for this retry.
      if (typeof PGRE.persistWarning === 'function') PGRE.persistWarning(true);
      return exam;
    }
    // A flag the sitter answered correctly is a lucky guess: file it now, once
    // the submit is on disk. Unmarking on the results page still works.
    if (!(typeof PGRE.store.canWrite === 'function') || PGRE.store.canWrite()) {
      markFlaggedGuessed(exam);
    }
    return exam;
  }

  /* ——— Guess marks on a submitted exam's results ———
     A correct answer the sitter marks as guessed files through the same
     lucky-guess path practice uses (srs.markLucky / unmarkLucky), so the
     mistake book gets one kind of entry. The mark itself lives on the exam
     (`guessed` qid list). Absence means not marked — old sittings have no
     field and stay unmarked. `guessOrigin` remembers whether this mark
     created the book entry, reopened or flagged an older one, or found an
     open lucky guess already filed. Unmark drops a filing this screen
     created and restores the review date. An open lucky guess keeps its
     flag; its date still moves, the way a practice Guessed chip does. An
     archived lucky guess is reopened, not left in the archive. */
  function guessIds(exam) {
    return (exam && Array.isArray(exam.guessed)) ? exam.guessed : [];
  }

  function isMarkedGuess(exam, qid) {
    return guessIds(exam).indexOf(qid) !== -1;
  }

  function correctOnExam(exam, qid) {
    var q = PGRE.questionById(qid);
    if (!exam || !q || !exam.answers) return false;
    var picked = exam.answers[qid] != null ? exam.answers[qid] : null;
    return picked === q.answer;
  }

  function flaggedCorrectIds(exam) {
    if (!exam || !exam.flags) return [];
    return exam.flags.filter(function (qid) { return correctOnExam(exam, qid); });
  }

  function examAttemptRow(exam, qid) {
    var arr = (PGRE.store.state && PGRE.store.state.attempts) || [];
    for (var i = arr.length - 1; i >= 0; i--) {
      var a = arr[i];
      if (a && a.qid === qid && a.sid === exam.id && a.mode === 'exam') return a;
    }
    return null;
  }

  function writeRefused() {
    if (typeof PGRE.store.canWrite === 'function' && !PGRE.store.canWrite()) {
      if (typeof PGRE.persistWarning === 'function') PGRE.persistWarning(true);
      return true;
    }
    return false;
  }

  function canonical(qid) {
    return typeof PGRE.canonicalQid === 'function' ? PGRE.canonicalQid(qid) : qid;
  }

  function markGuessed(exam, qid) {
    if (!exam || !exam.submittedAt || !qid) return false;
    if (writeRefused()) return false;
    if (!correctOnExam(exam, qid)) return false;
    if (isMarkedGuess(exam, qid)) return true;
    if (!Array.isArray(exam.guessed)) exam.guessed = [];
    if (!exam.guessOrigin || typeof exam.guessOrigin !== 'object' || Array.isArray(exam.guessOrigin)) {
      exam.guessOrigin = {};
    }
    // A duplicate id files under its canonical question (PGRE.canonicalQid).
    var mkId = canonical(qid);
    var mk = PGRE.store.state.mistakes[mkId];
    // 'already' only when the open book already shows this lucky guess.
    // An archived one is 'existing' so markLucky takes it out of the archive.
    var origin = !mk ? 'created' : (mk.lucky && !mk.archivedAt ? 'already' : 'existing');
    exam.guessOrigin[qid] = origin;
    exam.guessed.push(qid);
    if (PGRE.srs) {
      if (origin !== 'already' && typeof PGRE.srs.markLucky === 'function') {
        PGRE.srs.markLucky(mkId);
      }
      // Practice always rewrites the date, including a guess that was already lucky.
      if (typeof PGRE.srs.applyAssessSchedule === 'function') {
        PGRE.srs.applyAssessSchedule(mkId, { guess: true });
      }
    }
    var row = examAttemptRow(exam, qid);
    if (row) row.confidence = 'guess';
    PGRE.store.save();
    return true;
  }

  function unmarkGuessed(exam, qid) {
    if (!exam || !exam.submittedAt || !qid) return false;
    if (writeRefused()) return false;
    if (!isMarkedGuess(exam, qid)) return false;
    var origin = exam.guessOrigin && exam.guessOrigin[qid];
    exam.guessed.splice(exam.guessed.indexOf(qid), 1);
    if (exam.guessOrigin) delete exam.guessOrigin[qid];
    if (PGRE.srs) {
      if (origin !== 'already' && typeof PGRE.srs.unmarkLucky === 'function') {
        PGRE.srs.unmarkLucky(canonical(qid));
      }
      // Restores baseDue. A created entry is already gone, so this is a no-op there.
      // An already-lucky entry keeps the flag and only gets its date back.
      if (typeof PGRE.srs.applyAssessSchedule === 'function') {
        PGRE.srs.applyAssessSchedule(canonical(qid), {});
      }
    }
    var row = examAttemptRow(exam, qid);
    if (row && row.confidence === 'guess') row.confidence = null;
    PGRE.store.save();
    return true;
  }

  /* One action: every flagged question that was also answered correctly.
     Wrong and blank flags are not guesses. Already-marked questions stay. */
  function markFlaggedGuessed(exam) {
    if (!exam) return 0;
    var n = 0;
    flaggedCorrectIds(exam).forEach(function (qid) {
      if (isMarkedGuess(exam, qid)) return;
      if (markGuessed(exam, qid)) n += 1;
    });
    return n;
  }

  return {
    FORMAT_META: FORMAT_META,
    WEIGHTS: WEIGHTS,
    SCALE_ANCHORS: SCALE_ANCHORS,
    scaledEstimate: scaledEstimate,
    formulaRaw: formulaRaw,
    usesFormulaRaw: usesFormulaRaw,
    scaleDisplay: scaleDisplay,
    examById: examById,
    canStart: canStart,
    poolSize: function () { return drawPool().length; },
    create: create,
    active: active,
    byId: byId,
    history: history,
    submit: submit,
    persistAnswer: persistAnswer,
    dwellSync: dwellSync,
    dwellFlush: dwellFlush,
    dwellClose: dwellClose,
    questionSec: questionSec,
    discard: discard,
    isMarkedGuess: isMarkedGuess,
    flaggedCorrectIds: flaggedCorrectIds,
    markGuessed: markGuessed,
    unmarkGuessed: unmarkGuessed,
    markFlaggedGuessed: markFlaggedGuessed
  };
})();

/* Flush any callbacks queued by view-exam.js while this engine was loading. */
(function () {
  var q = PGRE._examReadyQ || [];
  PGRE._examReadyQ = [];
  q.forEach(function (cb) { try { cb(); } catch (e) { console.error(e); } });
})();
