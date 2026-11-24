#!/usr/bin/env node
/* Writes css/backdrops/star-chart-base.svg: the Star chart still
   (css/backdrops/star-chart.svg) without the parts js/star-sky.js redraws
   while the backdrop moves. Removed, picked by structure:
     - in the figure-line group (<g class="line">): every path, which are the
       ruled figure lines; its first child, the cluster marks, stays;
     - in the copper group (<g class="copper">): everything after its first
       child, the ecliptic dots, which are the three planets and the
       meteor's copper dust;
     - in the second star group (<g class="star">, the star glyphs): the
       glories (class "g", which also holds the meteor's wake strokes), the
       rays (paths whose every outline has three corners), the meteor head
       (a pricked eight-point star whose centre is not a star's place), and
       the meteor's tail dots (circles with their own opacity).
   Checks that js/star-sky.js draws, at time zero, figure lines where the
   still has them, and fails when the counts differ from the ones written
   here, so a changed still is noticed.
   Run: node tools/build-star-chart-base.js */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');

var ROOT = path.resolve(__dirname, '..');
var SRC = path.join(ROOT, 'css', 'backdrops', 'star-chart.svg');
var OUT = path.join(ROOT, 'css', 'backdrops', 'star-chart-base.svg');

var box = {};
box.window = box;
vm.createContext(box);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'star-sky.js'), 'utf8'), box);
var model = box.PGRE.starSky.model;

var svg = fs.readFileSync(SRC, 'utf8');
var TAG = /<(\/?)([a-zA-Z]+)([^>]*?)(\/?)>/g;

// The direct children of the element whose start tag begins at `at`:
// [{ start, end, head }], `head` being the child's start tag.
function children(at) {
  TAG.lastIndex = at;
  var open = TAG.exec(svg);
  var out = [], depth = 0, start = 0, head = '', m;
  TAG.lastIndex = open.index + open[0].length;
  while ((m = TAG.exec(svg))) {
    if (m[1]) {
      if (depth === 0) return { out: out, close: m.index };
      depth--;
      if (depth === 0) out.push({ start: start, end: TAG.lastIndex, head: head });
    } else {
      if (depth === 0) { start = m.index; head = m[0]; }
      if (m[4]) { if (depth === 0) out.push({ start: start, end: TAG.lastIndex, head: head }); }
      else depth++;
    }
  }
  throw new Error('unclosed element at ' + at);
}

function nth(open, n) {
  var at = -1;
  for (var k = 0; k <= n; k++) {
    at = svg.indexOf(open, at + 1);
    if (at < 0) throw new Error('missing ' + open + ' #' + (n + 1));
  }
  return at;
}

var cuts = [];
var counts = { lines: 0, copper: 0, glories: 0, rays: 0, head: 0, tail: 0 };

children(nth('<g class="line">', 0)).out.forEach(function (c) {
  if (/^<path\b/.test(c.head)) { cuts.push(c); counts.lines++; }
});
children(nth('<g class="copper">', 0)).out.forEach(function (c, k) {
  if (k > 0) { cuts.push(c); counts.copper++; }
});

function isStarPlace(x, y) {
  return model.stars.some(function (s) {
    return Math.abs(s.x - x) < 0.2 && Math.abs(model.H - s.y - y) < 0.2;
  });
}
children(nth('<g class="star">', 1)).out.forEach(function (c) {
  var el = svg.slice(c.start, c.end);
  if (/^<path class="g"/.test(c.head)) { cuts.push(c); counts.glories++; return; }
  if (/^<circle opacity=/.test(c.head)) { cuts.push(c); counts.tail++; return; }
  if (!/^<path d="/.test(c.head)) return;
  var d = /d="([^"]+)"/.exec(el)[1];
  var outlines = d.split('M').filter(Boolean);
  var threeCorners = outlines.every(function (o) { return (o.match(/L/g) || []).length === 2 && !/A/.test(o); });
  if (threeCorners) { cuts.push(c); counts.rays++; return; }
  var prick = /M([-\d.]+) ([-\d.]+)A1\.5 /.exec(d);
  if (prick && !isStarPlace(+prick[1] - 1.5, +prick[2])) { cuts.push(c); counts.head++; }
});

// Expected from the 0.6.0 still. A change means the still changed: look at
// the new picture before trusting the cut.
// glories: 42 star glories and the meteor's 15 wake strokes; copper: the
// three planets and 125 dust specks.
var EXPECT = { lines: 18, copper: 128, glories: 57, rays: 15, head: 1, tail: 20 };
var bad = Object.keys(EXPECT).filter(function (k) { return counts[k] !== EXPECT[k]; });

// js/star-sky.js must draw the still's figure lines at time zero, or the
// page would change the moment the picture swaps.
var hands = model.handsAt(0);
var drawn = model.lines.filter(function (L) { return model.figureAt(L, hands)[0] > 0.02; }).length;
if (drawn !== EXPECT.lines) bad.push('figure lines drawn at time zero: ' + drawn);

if (bad.length) {
  console.error('star-chart-base: unexpected counts ' + JSON.stringify(counts) + '; ' + bad.join(', '));
  process.exit(1);
}

var out = '', from = 0;
cuts.sort(function (a, b) { return a.start - b.start; }).forEach(function (c) {
  out += svg.slice(from, c.start);
  from = c.end;
});
out += svg.slice(from);
out = out
  .replace('Changed for Life Studio: each light-dark() colour pair is replaced by its light colour. -->',
    'Changed for Life Studio: each light-dark() colour pair is replaced by its light colour, and\n' +
    '     tools/build-star-chart-base.js removed the parts js/star-sky.js draws while the\n' +
    '     backdrop moves (figure lines, star glories and rays, planets, meteor). -->')
  .replace(/<desc>[^<]*<\/desc>/,
    '<desc>The still parts of an engraved star chart: ground, coordinate arcs with hours in Roman numerals, ' +
    'fine specks, star bodies with letters beside the brighter ones, cluster marks and a dotted ecliptic.</desc>');
fs.writeFileSync(OUT, out);
console.log('wrote ' + path.relative(ROOT, OUT) + ' (' + out.length + ' bytes; removed ' + JSON.stringify(counts) + ')');
