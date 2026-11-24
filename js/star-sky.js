/* Star chart, moving (PGRE.starSky): the motion of Claude Code's Star Chart
   backdrop, redrawn on a canvas behind the page.

   Source: the theme-examples plugin for Claude Code (claude-plugins-official
   0.6.0, hooks/scenes/star-chart/scene.ts), Apache License 2.0, full text in
   css/backdrops/LICENSE. Changed for Life Studio: the plugin draws the scene
   with a GPU shader that only Claude Code runs, so this file ports the
   shader's numbers to Canvas 2D shapes. Ported: the star places, the three
   drawing hands that rule figure lines between stars and let them fade, the
   star glints, the meteor with its wake, dotted tail and copper dust, two
   faint shooting specks, the three planets on the dotted ecliptic, and, in
   the margins beside the page, the dotted copper lines from nearby stars to
   the pointer, the copper the pointer lends nearby figure lines, and the
   graduated circle a press sets down. Left out: the thread that joins two to
   four touch points, the slow breathing of the fine specks, and the shader's
   per-pixel softening of edges.

   The parts that never move (ground, arcs, numerals, letters, clusters,
   ecliptic dots, fine specks, star bodies) stay a picture,
   css/backdrops/star-chart-base.svg, which tools/build-star-chart-base.js
   cuts from the full still css/backdrops/star-chart.svg. <html data-sky=
   "moving"> swaps the page to that picture only while this loop runs; at
   any other time, including when this file fails, the full still shows.

   Runs while the Star chart theme is on, settings.skyMotion is not 'static'
   and the system does not ask for reduced motion; it rests while a mock exam
   is full screen. At most 30 frames a second; the browser pauses it in a
   hidden tab. Coordinates are the shader's: a chart 1512 by 945 points, y
   up, centred over the window and cropped as the picture is (cover). */
window.PGRE = window.PGRE || {};

PGRE.starSky = (function () {
  var W = 1512, H = 945;
  var CELL = 120;         // one star lives in every cell of this many points
  var REACH = 175;        // a pointer rules lines to the stars this near
  var GLOW = 210;         // and lends copper to the figure lines this near
  var CLEAR = 12;         // lines stop this short of a star
  var HAND = 7;           // and this short of the pointer
  var FIGURE = 240;       // a drawing hand rules the lines of stars this near its spot
  var METEOR_EVERY = 21, METEOR_LEAD = 5.5, METEOR_SPEED = 50;
  var FRAME_MS = 1000 / 30;
  var BASE_URL = 'css/backdrops/star-chart-base.svg';
  var INK = { line: '#3d4a6b', star: '#212942', copper: '#bd542e', starRgb: '33,41,66' };
  var ECL = { x: 529, y: -1040, r: 1600, from: 1.9077, span: 0.9984 };
  var STAR_BIG = [0.147, 0.989, 1.543, 0.912, -0.411, 2.056];
  var TAU = Math.PI * 2;

  /* ---- the shader's numbers ------------------------------------------ */

  // The scene's integer mixer, with 32-bit wrapping multiplies.
  function weave(x, y) {
    var h = (Math.imul(x, 0x2d8a61b7) + Math.imul(y, 0x6e13c94d) + 1309) | 0;
    h = h ^ (h >>> 9) ^ (h >>> 22);
    h = Math.imul(h, 0x3b52a7e9);
    h = h ^ (h >>> 12) ^ (h << 7);
    h = Math.imul(h, 0x51f6d24b);
    return h ^ (h >>> 14);
  }
  function low(h) { return (h & 0xffff) / 65536; }
  function high(h) { return (h >>> 16) / 65536; }
  function sat(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
  function smooth(a, b, x) { var u = sat((x - a) / (b - a)); return u * u * (3 - 2 * u); }
  function fract(x) { return x - Math.floor(x); }
  function mod(x, y) { return x - y * Math.floor(x / y); }
  function ease(was, goal, up, down, dt) {
    return was + (goal - was) * (1 - Math.exp(-dt * (goal > was ? up : down)));
  }

  // Where the star of cell (i, j) is, on the chart.
  function starPos(i, j) {
    var h = weave(i, j);
    return [(i + 0.05 + 0.9 * low(h)) * CELL, (j + 0.05 + 0.9 * high(h)) * CELL];
  }

  // The pointer's reach is kept per cell for i and j from -1 to 14.
  var G0 = -1, GN = 16;
  function cellKey(i, j) {
    var a = i - G0, b = j - G0;
    return a < 0 || b < 0 || a >= GN || b >= GN ? -1 : b * GN + a;
  }

  var stars = [], lines = [];
  var gx = new Float32Array(GN * GN), gy = new Float32Array(GN * GN);
  var glowR = new Float32Array(GN * GN), glowG = new Float32Array(GN * GN);
  (function build() {
    var i, j, s;
    for (j = -1; j < GN - 1; j++) for (i = -1; i < GN - 1; i++) {
      s = starPos(i, j);
      gx[cellKey(i, j)] = s[0];
      gy[cellKey(i, j)] = s[1];
    }
    // The drawn stars: cells i from -1 to 13, j from -1 to 8.
    for (j = -1; j <= 8; j++) for (i = -1; i <= 13; i++) {
      s = starPos(i, j);
      var h3 = weave(weave(i, j), 19);
      var rank = low(h3);
      stars.push({ x: s[0], y: s[1], key: cellKey(i, j), rank: rank, every: 7 + 12 * high(h3),
                   kind: rank < 0.16 ? 'big' : rank > 0.58 ? 'ring' : 'mid',
                   tip: rank < 0.16 ? 10.5 : 6.6 });
      // Each star's one figure line: even columns may rule east, north-east,
      // north or north-west; odd ones east or north.
      var h2 = weave(weave(i, j), 7);
      var pick = low(h2);
      var q = mod(i, 2) < 0.5 ? Math.floor(pick * 4) : Math.floor(pick * 2) * 2;
      var dx = q < 1.5 ? 1 : q < 2.5 ? 0 : -1;
      var dy = q < 0.5 ? 0 : 1;
      var e = starPos(i + dx, j + dy);
      var vx = e[0] - s[0], vy = e[1] - s[1], len = Math.sqrt(vx * vx + vy * vy);
      lines.push({ x: s[0], y: s[1], ux: vx / Math.max(len, 0.01), uy: vy / Math.max(len, 0.01),
                   len: len, rank: high(h2), a: cellKey(i, j), b: cellKey(i + dx, j + dy) });
    }
  })();

  /* ---- the window ------------------------------------------------------ */

  var w = 0, h = 0, z = 1, dpr = 1;
  // A place in the part of the chart that shows: (0, 0) its bottom left.
  function inView(sx, sy) {
    return [W / 2 + (sx - 0.5) * w / z, H / 2 + (sy - 0.5) * h / z];
  }

  /* ---- the three drawing hands ------------------------------------------ */

  var HAND_PERIOD = [34, 43, 55], HAND_LEAD = [12, 10.5, 0];
  var HAND_SEED = [8, 12, 130], HAND_SIDE = [0, 1, 1];
  // Each hand picks a spot in a side margin and rules the lines near it
  // outward, then the figure fades. The first figures stand where the still
  // shows them; later ones keep to the part of the chart that shows.
  function handsAt(t) {
    var out = [];
    for (var k = 0; k < 3; k++) {
      var tt = t + HAND_LEAD[k];
      var turn = Math.floor(tt / HAND_PERIOD[k]);
      var hs = weave(turn, HAND_SEED[k]);
      var mx = 0.04 + 0.2 * low(hs);
      var sx = mod(turn + HAND_SIDE[k], 2) > 0.5 ? 1 - mx : mx;
      var sy = 0.18 + 0.64 * high(hs);
      var seed = turn < 0.5 ? [sx * W, sy * H] : inView(sx, sy);
      out.push({ x: seed[0], y: seed[1], tau: tt - turn * HAND_PERIOD[k] });
    }
    return out;
  }

  // The two hands with the strongest claim on a line: [strength, share
  // ruled] for each, strongest first.
  function figureAt(line, hands) {
    var a1 = 0, g1 = 0, a2 = 0, g2 = 0;
    for (var k = 0; k < 3; k++) {
      var hd = hands[k];
      var dist = Math.sqrt((line.x - hd.x) * (line.x - hd.x) + (line.y - hd.y) * (line.y - hd.y));
      var member = (1 - smooth(0.7 * FIGURE, FIGURE, dist)) * (line.rank <= 0.85 ? 1 : 0);
      var g = sat((hd.tau - 1 - (6 * dist) / FIGURE) / 1.8);
      var a = member * (1 - smooth(20, 27, hd.tau)) * (g >= 0.001 ? 1 : 0);
      if (a > a1) { a2 = a1; g2 = g1; a1 = a; g1 = g; }
      else if (a > a2) { a2 = a; g2 = g; }
    }
    return [a1, g1, a2, g2];
  }

  /* ---- drawing ------------------------------------------------------------ */

  var canvas = null, ctx = null;

  // An engraved stroke from lo to hi along (ux, uy) from (x, y): its ends
  // taper over their first 17 points, as a burin's cut does.
  function cut(x, y, ux, uy, lo, hi, half) {
    if (hi <= lo) return;
    var L = Math.min(1 / 0.06, (hi - lo) / 2);
    var mid = half * (0.6 + 0.4 * sat(L * 0.06)), end = half * 0.6;
    var nx = -uy, ny = ux;
    var at = [lo, lo + L, hi - L, hi], wd = [end, mid, mid, end];
    ctx.beginPath();
    for (var k = 0; k < 4; k++) ctx.lineTo(x + ux * at[k] + nx * wd[k], y + uy * at[k] + ny * wd[k]);
    for (k = 3; k >= 0; k--) ctx.lineTo(x + ux * at[k] - nx * wd[k], y + uy * at[k] - ny * wd[k]);
    ctx.closePath();
    ctx.fill();
  }

  function dot(x, y, r) {
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, TAU);
  }

  function drawFigures(hands) {
    for (var n = 0; n < lines.length; n++) {
      var L = lines[n];
      var f = figureAt(L, hands);
      var la = L.a < 0 ? 0 : glowR[L.a], lb = L.b < 0 ? 0 : glowR[L.b];
      var lit = Math.min(la, lb);
      if (f[0] + lit < 0.004) continue;
      var full = L.len - CLEAR;
      var ruled = [[f[0], CLEAR + (full - CLEAR) * f[1], f[1]], [f[2], CLEAR + (full - CLEAR) * f[3], f[3]]]
        .filter(function (r) { return r[0] > 0.004 && r[1] > CLEAR; })
        .sort(function (p, q) { return q[1] - p[1]; });
      // Where two hands share a line, the eye gets the stronger ink at each
      // place: the longer cut first, then the shorter one only to make up
      // the difference where it is stronger.
      ctx.fillStyle = INK.line;
      if (ruled.length) {
        var A = 0.85 * ruled[0][0];
        ctx.globalAlpha = A;
        cut(L.x, L.y, L.ux, L.uy, CLEAR, ruled[0][1], 0.6);
        if (ruled[1] && ruled[1][0] > ruled[0][0]) {
          ctx.globalAlpha = (0.85 * ruled[1][0] - A) / (1 - A);
          cut(L.x, L.y, L.ux, L.uy, CLEAR, ruled[1][1], 0.6);
        }
      }
      // The burin at the tip while it rules, and the burr it throws up to
      // either side, which stays where it fell and fades as the tip moves on.
      ctx.fillStyle = INK.copper;
      for (var r = 0; r < ruled.length; r++) {
        var s = ruled[r][0], to = ruled[r][1], share = ruled[r][2];
        if (share <= 0.002 || share >= 0.998) continue;
        var tx = L.x + L.ux * to, ty = L.y + L.uy * to, nx = -L.uy, ny = L.ux;
        ctx.globalAlpha = s;
        ctx.beginPath();
        ctx.moveTo(tx + L.ux * 2, ty + L.uy * 2);
        ctx.lineTo(tx + nx * 2, ty + ny * 2);
        ctx.lineTo(tx - L.ux * 2, ty - L.uy * 2);
        ctx.lineTo(tx - nx * 2, ty - ny * 2);
        ctx.closePath();
        ctx.fill();
        for (var m = Math.floor((to - 40) / 10); m * 10 < to; m++) {
          for (var side = 0; side < 2; side++) {
            var u = m * 10 + (side ? 7.5 : 2.5);
            var behind = to - u;
            if (behind < 1 || behind >= 40 || u < CLEAR) continue;
            var v = side ? -2.4 : 2.4;
            ctx.globalAlpha = s * 0.8 * (1 - behind / 40);
            ctx.beginPath();
            dot(L.x + L.ux * u + nx * v, L.y + L.uy * u + ny * v, 0.9);
            ctx.fill();
          }
        }
      }
      // The chart's own lines near a pointer show in copper.
      if (lit > 0.004) {
        ctx.globalAlpha = 0.9 * lit;
        cut(L.x, L.y, L.ux, L.uy, CLEAR, full, 0.55);
      }
    }
  }

  // A star with four long points and four short ones, from the shader's two
  // edges per eighth (unit normal and offset each).
  function pointedPath(S) {
    var tip = S[2] / S[0];
    var diag = S[5] / (S[3] + S[4]);
    var det = S[0] * S[4] - S[1] * S[3];
    var va = (S[2] * S[4] - S[1] * S[5]) / det, vb = (S[0] * S[5] - S[2] * S[3]) / det;
    var oct = [[tip, 0], [va, vb], [diag, diag], [vb, va]];
    ctx.beginPath();
    for (var turn = 0; turn < 4; turn++) {
      for (var k = 0; k < 4; k++) {
        var p = oct[k], c = [1, 0, -1, 0][turn], s = [0, 1, 0, -1][turn];
        ctx.lineTo(p[0] * c - p[1] * s, p[0] * s + p[1] * c);
      }
    }
    ctx.closePath();
  }

  // The stars' glories and rays. Now and then one flares; the ones a
  // pointer reaches flare too. Their bodies are in the picture.
  function drawStars(t) {
    ctx.strokeStyle = INK.star;
    ctx.fillStyle = INK.star;
    ctx.lineWidth = 0.9;
    for (var n = 0; n < stars.length; n++) {
      var S = stars[n];
      var flare = Math.sin(Math.PI * sat((fract(t / S.every + S.rank * 7.3) * S.every) / 2.6));
      var reach = Math.max(flare * flare, S.key < 0 ? 0 : glowG[S.key]);
      var glory = S.kind === 'big' ? 0.85 : S.kind === 'mid' ? 0.85 * reach : reach;
      var r0 = S.tip + 2.5, r1 = S.tip + 5 + 7 * reach;
      if (glory > 0.01 && r1 > r0) {
        ctx.globalAlpha = glory;
        ctx.beginPath();
        for (var k = 0; k < 16; k++) {
          var an = Math.PI / 16 + k * Math.PI / 8, c = Math.cos(an), s = Math.sin(an);
          ctx.moveTo(S.x + c * r0, S.y + s * r0);
          ctx.lineTo(S.x + c * r1, S.y + s * r1);
        }
        ctx.stroke();
      }
      if (S.kind !== 'ring' && reach > 0.01) {
        var b = S.tip - 0.5, apex = S.tip + 9 * reach * 0.85;
        ctx.globalAlpha = 1;
        ctx.beginPath();
        for (var d = 0; d < 4; d++) {
          var ax = [1, 0, -1, 0][d], ay = [0, 1, 0, -1][d];
          ctx.moveTo(S.x + ax * b - ay * 0.65, S.y + ay * b + ax * 0.65);
          ctx.lineTo(S.x + ax * apex, S.y + ay * apex);
          ctx.lineTo(S.x + ax * b + ay * 0.65, S.y + ay * b - ax * 0.65);
          ctx.closePath();
        }
        ctx.fill();
      }
    }
  }

  // The meteor: an eight-point head, five engraved strokes in its wake, a
  // dotted tail whose dots shrink with age, and copper dust drifting off.
  function drawMeteor(t) {
    var turn = Math.floor((t + METEOR_LEAD) / METEOR_EVERY);
    var tau = t + METEOR_LEAD - turn * METEOR_EVERY;
    var life = smooth(0, 1, tau) * (1 - smooth(10.5, 12, tau));
    if (life < 0.004) return;
    var hh = weave(turn, 4934), h2 = weave(hh, 99);
    var mx = 0.07 + 0.13 * low(hh);
    var sx = mod(turn, 2) > 0.5 ? 1 - mx : mx, sy = 0.85 + 0.2 * high(hh);
    var st = turn < 0.5 ? [sx * W, sy * H] : inView(sx, sy);
    var ang = -Math.PI / 2 + (low(h2) - 0.5) * 0.7;
    var ux = Math.cos(ang), uy = Math.sin(ang), nx = -uy, ny = ux;
    var uh = METEOR_SPEED * tau;
    function px(u, v) { return st[0] + ux * u + nx * v; }
    function py(u, v) { return st[1] + uy * u + ny * v; }

    ctx.fillStyle = INK.copper;
    var seed = h2 >>> 22;
    for (var layer = 0; layer < 3; layer++) {
      var gap = 5 + 2 * layer;
      for (var k2 = Math.max(0, Math.floor((uh - 7 * METEOR_SPEED) / gap)); k2 * gap <= uh; k2++) {
        var hk = weave(k2, seed + layer * 57);
        var uk = (k2 + 0.2 + 0.6 * low(hk)) * gap;
        var age = (uh - uk) / METEOR_SPEED;
        if (age < 0 || age > 7) continue;
        var vk = (high(hk) - 0.5) * 2 * (3 + 18 * sat(age / 7));
        ctx.globalAlpha = 0.85 * life * (1 - age / 7);
        ctx.beginPath();
        dot(px(uk, vk), py(uk, vk), 0.9 + 0.7 * fract(low(hk) * 9.1));
        ctx.fill();
      }
    }

    ctx.fillStyle = INK.star;
    ctx.globalAlpha = 0.9 * life;
    ctx.beginPath();
    for (var k = 0; (k + 0.5) * 13 <= uh - 14; k++) {
      var at = (k + 0.5) * 13;
      var young = sat(1 - (uh - 14 - at) / METEOR_SPEED / 6);
      if (young < 0.001) continue;
      dot(px(at, 0), py(at, 0), 0.7 + 2.3 * young);
    }
    ctx.fill();

    ctx.lineWidth = 0.9;
    for (var lane = -2; lane <= 2; lane++) {
      var wl = 84 - 28 * Math.abs(lane), from = uh - 12, to = Math.max(0, uh - wl);
      if (from <= to) continue;
      var v = lane * 3.2;
      var grad = ctx.createLinearGradient(px(from, v), py(from, v), px(uh - wl, v), py(uh - wl, v));
      grad.addColorStop(0, 'rgba(' + INK.starRgb + ',1)');
      grad.addColorStop(sat((wl / 2 - 12) / (wl - 12)), 'rgba(' + INK.starRgb + ',1)');
      grad.addColorStop(1, 'rgba(' + INK.starRgb + ',0)');
      ctx.strokeStyle = grad;
      ctx.globalAlpha = 0.7 * life;
      ctx.beginPath();
      ctx.moveTo(px(from, v), py(from, v));
      ctx.lineTo(px(to, v), py(to, v));
      ctx.stroke();
    }

    ctx.save();
    ctx.translate(px(uh, 0), py(uh, 0));
    ctx.rotate(ang);
    ctx.globalAlpha = life;
    pointedPath(STAR_BIG);
    dot(0, 0, 1.5);
    ctx.fill('evenodd');
    ctx.restore();
  }

  // Two faint shooting specks, each a head with a short row of dots left on
  // its path, gone in a breath.
  var SPARK_EVERY = [4.7, 7.3], SPARK_LEAD = [2.2, 4.1];
  function drawSparks(t) {
    ctx.fillStyle = INK.star;
    for (var n = 0; n < 2; n++) {
      var tt = t + SPARK_LEAD[n];
      var turn = Math.floor(tt / SPARK_EVERY[n]);
      var tau = tt - turn * SPARK_EVERY[n];
      var life = Math.sin(Math.PI * sat(tau / 1.3));
      if (life < 0.01) continue;
      var hh = weave(turn, n * 31 + 7), h2 = weave(hh, 3);
      var heading = -Math.PI / 2 + (low(h2) - 0.5) * 2.2;
      var o = inView(0.03 + 0.94 * low(hh), 0.2 + 0.8 * high(hh));
      var ux = Math.cos(heading), uy = Math.sin(heading);
      var uh = 90 * tau;
      ctx.globalAlpha = 0.8 * life;
      ctx.beginPath();
      dot(o[0] + ux * uh, o[1] + uy * uh, 1.3);
      for (var a = 3; a <= uh - 2; a += 6) {
        var back = uh - a;
        if (back > 46) continue;
        dot(o[0] + ux * a, o[1] + uy * a, 1.2 * (1 - back / 46));
      }
      ctx.fill();
    }
  }

  // Three planets creep along the ecliptic: a ringed one, a crescent, and
  // one with a moon, each with a few dots in its wake.
  var PLANET_PERIOD = [140, 230, 330], PLANET_START = [0.1, 0.815, 0.67];
  function drawPlanets(t) {
    ctx.fillStyle = INK.copper;
    ctx.strokeStyle = INK.copper;
    for (var n = 0; n < 3; n++) {
      var along = fract(t / PLANET_PERIOD[n] + PLANET_START[n]);
      var a = smooth(0, 0.03, along) * (1 - smooth(0.97, 1, along)) * 0.9;
      if (a < 0.004) continue;
      var turn = ECL.from - along * ECL.span;
      var dx = Math.sin(turn), dy = -Math.cos(turn);
      ctx.save();
      ctx.transform(dx * 1.8, dy * 1.8, -dy * 1.8, dx * 1.8,
                    ECL.x + ECL.r * Math.cos(turn), ECL.y + ECL.r * Math.sin(turn));
      ctx.globalAlpha = a;
      ctx.lineWidth = 0.9;
      if (n === 0) {
        // the ring's far half passes behind the disc
        ctx.beginPath();
        ctx.ellipse(0, 0, 7.2, 7.2 / 2.8, 0, 0, 1.12);
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(0, 0, 7.2, 7.2 / 2.8, 0, 2.02, Math.PI);
        ctx.stroke();
        ctx.beginPath();
        dot(0, 0, 3);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(0, 0, 7.2, 7.2 / 2.8, 0, Math.PI, TAU);
        ctx.stroke();
      } else if (n === 1) {
        ctx.save();
        ctx.beginPath();
        dot(0, 0, 4.2);
        ctx.clip();
        ctx.beginPath();
        dot(0, 0, 4.2);
        dot(1.9, 0.9, 3.7);
        ctx.fill('evenodd');
        ctx.restore();
      } else {
        ctx.beginPath();
        dot(0, 0, 2.6);
        dot(6.8 * Math.cos(t * 0.7), 6.8 * Math.sin(t * 0.7), 1);
        ctx.fill();
        ctx.globalAlpha = a * 0.7;
        ctx.beginPath();
        for (var k = 0; k < 10; k++) dot(6.8 * Math.cos(k * Math.PI / 5), 6.8 * Math.sin(k * Math.PI / 5), 0.45);
        ctx.fill();
      }
      for (var back = 2.5; back < 20; back += 5) {
        ctx.globalAlpha = a * (1 - back / 26);
        ctx.beginPath();
        dot(-(8.5 + back), 0, 1 - back / 40);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  /* ---- the pointer, in the margins beside the page ----------------------- */

  var ptr = { on: false, client: null, x: 0, y: 0, age: 0, gone: 99, down: false, pressAge: 0 };

  // How much the pointer counts: it eases in when it comes and out over the
  // second after it leaves the margins.
  function hold() { return (1 - smooth(0, 1, ptr.gone)) * smooth(0, 0.2, ptr.age); }
  function pull(sx, sy) {
    var r = Math.sqrt((ptr.x - sx) * (ptr.x - sx) + (ptr.y - sy) * (ptr.y - sy)) / REACH;
    return sat(1 - r * r * r * r);
  }

  function updatePointer(dt) {
    if (ptr.on) { ptr.age += dt; ptr.gone = 0; }
    else ptr.gone += dt;
    if (ptr.down) ptr.pressAge += dt;
    if (ptr.client) {
      ptr.x = (ptr.client[0] - w / 2) / z + W / 2;
      ptr.y = (h / 2 - ptr.client[1]) / z + H / 2;
    }
    var hd = hold();
    for (var k = 0; k < gx.length; k++) {
      var lit = 0, fan = 0;
      if (hd > 0) {
        var d = Math.sqrt((ptr.x - gx[k]) * (ptr.x - gx[k]) + (ptr.y - gy[k]) * (ptr.y - gy[k])) / GLOW;
        lit = sat(1 - d * d * d) * hd;
        fan = pull(gx[k], gy[k]) * hd;
      }
      glowR[k] = ease(glowR[k], lit, 5, 1.3, dt);
      glowG[k] = ease(glowG[k], fan, 6, 4, dt);
    }
  }

  // The stars near the pointer rule hairlines to it, with a row of dots
  // running toward it slowly.
  function drawFan(t) {
    var hd = hold();
    if (hd < 0.004) return;
    var ci0 = Math.floor(ptr.x / CELL - 0.5) - 1, cj0 = Math.floor(ptr.y / CELL - 0.5) - 1;
    ctx.fillStyle = INK.copper;
    for (var b = 0; b < 4; b++) for (var a = 0; a < 4; a++) {
      var key = cellKey(ci0 + a, cj0 + b);
      var s = starPos(ci0 + a, cj0 + b);
      var alpha = Math.min(pull(s[0], s[1]) * hd, key < 0 ? 0 : glowG[key]);
      if (alpha < 0.004) continue;
      var vx = ptr.x - s[0], vy = ptr.y - s[1], len = Math.sqrt(vx * vx + vy * vy);
      var end = len - HAND;
      if (end <= CLEAR) continue;
      var ux = vx / len, uy = vy / len;
      ctx.globalAlpha = 0.9 * alpha * 0.4;
      cut(s[0], s[1], ux, uy, CLEAR, end, 0.3);
      ctx.globalAlpha = 0.9 * alpha;
      ctx.beginPath();
      for (var u = CLEAR + mod(7 * (0.5 + 0.9 * t) - CLEAR, 7); u <= end; u += 7) {
        dot(s[0] + ux * u, s[1] + uy * u, 1.15);
      }
      ctx.fill();
    }
  }

  // A press sets a pair of dividers down: a graduated copper circle about the
  // pointer, inked over the first half second of the press.
  function drawDividers() {
    if (!ptr.down) return;
    var wgt = hold() * smooth(0.1, 0.5, ptr.pressAge);
    if (wgt < 0.004) return;
    ctx.save();
    ctx.translate(ptr.x, ptr.y);
    ctx.globalAlpha = 0.8 * wgt;
    ctx.strokeStyle = INK.copper;
    ctx.fillStyle = INK.copper;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.arc(0, 0, 58, 0, TAU);
    for (var k = 0; k < 24; k++) {
      var an = k * Math.PI / 12, c = Math.cos(an), s = Math.sin(an);
      var r1 = k % 3 === 0 ? 65 : 61.5;
      ctx.moveTo(c * 58, s * 58);
      ctx.lineTo(c * r1, s * r1);
    }
    ctx.stroke();
    ctx.beginPath();
    for (k = 0; k < 60; k++) dot(51 * Math.cos(k * Math.PI / 30), 51 * Math.sin(k * Math.PI / 30), 0.7);
    ctx.fill();
    ctx.restore();
  }

  /* ---- the loop ------------------------------------------------------------ */

  var raf = 0, wait = 0, running = false, starting = false, bound = false;
  var t = 0, last = 0, frames = 0;
  var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  function draw(dt) {
    updatePointer(dt);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr * z, 0, 0, -dpr * z, dpr * (w / 2 - (W / 2) * z), dpr * (h / 2 + (H / 2) * z));
    ctx.lineCap = 'butt';
    drawFigures(handsAt(t));
    drawPlanets(t);
    drawFan(t);
    drawDividers();
    drawStars(t);
    drawSparks(t);
    drawMeteor(t);
    ctx.globalAlpha = 1;
    frames++;
  }

  function resize() {
    if (!canvas) return;
    var root = document.documentElement;
    w = root.clientWidth || window.innerWidth;
    h = root.clientHeight || window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    z = Math.max(w / W, h / H);
  }

  function tick(now) {
    raf = 0;
    if (!running) return;
    // A full-screen mock exam covers the sky: look again in a second.
    if (document.body.classList.contains('exam-fullscreen')) {
      last = 0;
      wait = setTimeout(function () { wait = 0; if (running) raf = requestAnimationFrame(tick); }, 1000);
      return;
    }
    if (last && now - last < FRAME_MS - 1) { raf = requestAnimationFrame(tick); return; }
    var dt = last ? Math.min((now - last) / 1000, 0.1) : 0;
    last = now;
    t += dt;
    draw(dt);
    raf = requestAnimationFrame(tick);
  }

  function inMargin(target) {
    return target === document.documentElement || target === document.body ||
      !!(target && target.id === 'main');
  }

  function bind() {
    if (bound) return;
    bound = true;
    window.addEventListener('resize', function () { if (running) { resize(); draw(0); } });
    document.addEventListener('pointermove', function (e) {
      if (!running) return;
      if (inMargin(e.target)) {
        if (!ptr.on) { ptr.on = true; ptr.age = 0; }
        ptr.client = [e.clientX, e.clientY];
      } else {
        ptr.on = false;
        ptr.down = false;
      }
    }, { passive: true });
    document.addEventListener('pointerdown', function (e) {
      if (!running || !inMargin(e.target)) return;
      if (!ptr.on) { ptr.on = true; ptr.age = 0; }
      ptr.client = [e.clientX, e.clientY];
      ptr.down = true;
      ptr.pressAge = 0;
    }, { passive: true });
    ['pointerup', 'pointercancel'].forEach(function (type) {
      document.addEventListener(type, function () { ptr.down = false; }, { passive: true });
    });
    document.addEventListener('pointerout', function (e) {
      if (!e.relatedTarget) { ptr.on = false; ptr.down = false; }   // left the window
    }, { passive: true });
    window.addEventListener('blur', function () { ptr.on = false; ptr.down = false; });
  }

  function ensureCanvas() {
    if (canvas) return true;
    var c = document.createElement('canvas');
    if (!c.getContext) return false;
    c.id = 'sky';
    c.setAttribute('aria-hidden', 'true');
    document.body.insertBefore(c, document.body.firstChild);
    canvas = c;
    ctx = c.getContext('2d');
    return !!ctx;
  }

  function wanted() {
    if (document.documentElement.dataset.theme !== 'star-chart') return false;
    var st = PGRE.store && PGRE.store.state;
    if (st && st.settings && st.settings.skyMotion === 'static') return false;
    return !(reduce && reduce.matches);
  }

  // Draw the first frame before the picture swaps, so nothing goes missing
  // for a frame.
  function begin() {
    running = true;
    t = 0;
    last = 0;
    bind();
    resize();
    draw(0);
    document.documentElement.dataset.sky = 'moving';
    raf = requestAnimationFrame(tick);
  }

  function start() {
    if (running || starting || !ensureCanvas()) return;
    starting = true;
    var img = new Image();
    img.onload = function () { starting = false; if (wanted() && !running) begin(); };
    img.onerror = function () { starting = false; };   // the full still stays
    img.src = BASE_URL;
  }

  function stop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    if (wait) clearTimeout(wait);
    raf = wait = 0;
    delete document.documentElement.dataset.sky;
    ptr.on = ptr.down = false;
    if (ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  // Start or stop to match the theme, the saved choice and the system's
  // reduced-motion setting. PGRE.applyTheme and Settings call this.
  function sync() {
    if (wanted()) start();
    else stop();
  }

  if (reduce) {
    if (reduce.addEventListener) reduce.addEventListener('change', sync);
    else if (reduce.addListener) reduce.addListener(sync);
  }

  return {
    sync: sync,
    running: function () { return running; },
    frames: function () { return frames; },
    // the pure numbers, for tools/build-star-chart-base.js and the tests
    model: { W: W, H: H, CLEAR: CLEAR, stars: stars, lines: lines, starPos: starPos,
             handsAt: handsAt, figureAt: figureAt }
  };
})();
