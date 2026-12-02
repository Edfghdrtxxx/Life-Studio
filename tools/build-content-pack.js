#!/usr/bin/env node
/* Makes the content file for the iPhone app: the question bank and its pictures,
   which are not on the public site, in one file that the Library page imports.

   Run:  node tools/build-content-pack.js [--root <dir>] [--out <file.lspack>]
   Default output: <root>/content/life-studio-content.lspack

   In the file: content/bank/*.js, the images of content/book-assets and
   content/ets-assets, and the images of content/card-assets that git does not
   track (the tracked ones are on the public site). The format and its limits are
   described in js/pwa.js, which reads the file; keep both in step.

   The result holds copyrighted book and exam content. This tool writes it only to a
   path that git ignores, or outside any repository. */
'use strict';

var fs = require('fs');
var path = require('path');
var vm = require('vm');
var crypto = require('crypto');
var spawnSync = require('child_process').spawnSync;

var FOLDERS = [
  { dir: 'content/bank', name: /^[\w-][\w.-]*\.js$/ },
  { dir: 'content/book-assets', name: /^[\w-][\w.-]*\.(?:png|jpe?g|svg|gif|webp)$/ },
  { dir: 'content/ets-assets', name: /^[\w-][\w.-]*\.(?:png|jpe?g|svg|gif|webp)$/ },
  { dir: 'content/card-assets', name: /^[\w-][\w.-]*\.(?:png|jpe?g|svg|gif|webp)$/, untrackedOnly: true }
];
// The limits of the phone (js/pwa.js).
var MAX_FILE = 16 * 1048576, MAX_FILES = 5000, MAX_PACK = 256 * 1048576, MAX_HEADER = 2 * 1048576;

function fail(text) {
  console.error('STOPPED: ' + text);
  process.exit(1);
}

function git(dir, args) {
  // Settings of the caller (GIT_DIR and others) could point git at another repository.
  var env = Object.assign({}, process.env);
  Object.keys(env).forEach(function (k) { if (k.indexOf('GIT_') === 0) delete env[k]; });
  var out = spawnSync('git', ['-C', dir].concat(args), { encoding: 'utf8', env: env });
  return { status: out.error ? -1 : out.status, text: out.stdout || '' };
}

function insideRepository(dir) {
  while (!fs.existsSync(path.join(dir, '.git'))) {
    if (path.dirname(dir) === dir) return false;
    dir = path.dirname(dir);
  }
  return true;
}

function options(argv) {
  var opt = { root: path.resolve(__dirname, '..'), out: '' };
  for (var i = 0; i < argv.length; i++) {
    if ((argv[i] === '--root' || argv[i] === '--out') && argv[i + 1]) {
      opt[argv[i].slice(2)] = path.resolve(argv[++i]);
    } else fail('unknown option ' + argv[i] + '. Use --root <dir> and --out <file.lspack>.');
  }
  if (!opt.out) opt.out = path.join(opt.root, 'content', 'life-studio-content.lspack');
  return opt;
}

// The output may never become part of the public repository.
function checkOutput(out) {
  if (!/\.lspack$/.test(out)) fail('the output file must end in .lspack.');
  var dir = path.dirname(out);
  if (!fs.existsSync(dir)) fail('the folder ' + dir + ' does not exist.');
  dir = fs.realpathSync(dir);
  if (!insideRepository(dir)) return;
  // Both commands answer 0 for yes and 1 for no. Every other answer is an error.
  var file = path.join(dir, path.basename(out));
  var tracked = git(dir, ['ls-files', '--error-unmatch', '--', file]).status;
  var ignored = git(dir, ['check-ignore', '-q', '--', file]).status;
  if (tracked === 0) fail(file + ' is a tracked file.');
  if (ignored === 1) fail('git does not ignore ' + file + '.');
  if (tracked !== 1 || ignored !== 0) fail('git did not answer, so nothing shows that ' + file + ' stays out of the repository.');
}

function collect(root) {
  var files = [];
  FOLDERS.forEach(function (folder) {
    var dir = path.join(root, folder.dir);
    if (!fs.existsSync(dir)) return;
    var tracked = {};
    if (folder.untrackedOnly && insideRepository(fs.realpathSync(dir))) {
      var list = git(dir, ['ls-files', '-z', '--', '.']);
      if (list.status !== 0) fail('git did not say which files of ' + folder.dir + ' are public.');
      list.text.split('\0').forEach(function (f) { tracked['/' + path.basename(f)] = true; });
    }
    fs.readdirSync(dir, { withFileTypes: true }).sort(function (a, b) { return a.name < b.name ? -1 : 1; }).forEach(function (e) {
      if (e.name.charAt(0) === '.' || tracked['/' + e.name]) return;   // .DS_Store, .backups
      var rel = folder.dir + '/' + e.name;
      if (!e.isFile() || !folder.name.test(e.name)) fail(rel + ' does not belong in a content file. Move or rename it.');
      var body = fs.readFileSync(path.join(root, rel));
      if (!body.length) fail(rel + ' is empty.');
      if (body.length > MAX_FILE) fail(rel + ' is larger than 16 MB.');
      if (/\.js$/.test(rel)) {
        try { new vm.Script(body.toString('utf8'), { filename: rel }); } catch (err) { fail(rel + ' is not valid: ' + err.message); }
      }
      files.push({ path: rel, body: body });
    });
  });
  if (!files.length) fail('there is no content under ' + root + '/content.');
  if (files.length > MAX_FILES) fail('there are more than ' + MAX_FILES + ' files. The phone refuses that.');
  return files;
}

function main() {
  var opt = options(process.argv.slice(2));
  checkOutput(opt.out);
  var files = collect(opt.root);
  var header = Buffer.from(JSON.stringify({
    format: 1,
    created: new Date().toISOString(),
    files: files.map(function (f) {
      return { path: f.path, size: f.body.length, sha256: crypto.createHash('sha256').update(f.body).digest('hex') };
    })
  }));
  var front = Buffer.from('LSPACK1\n' + String(header.length).padStart(10, '0') + '\n');
  var size = files.reduce(function (n, f) { return n + f.body.length; }, front.length + header.length);
  if (size > MAX_PACK || header.length > MAX_HEADER) fail('the content file would be larger than 256 MB (or its list larger than 2 MB). The phone refuses that.');
  // A new file with a name that nobody can prepare. The rule in .gitignore covers it too.
  var tmp = opt.out + '.' + crypto.randomBytes(8).toString('hex') + '.part.lspack';
  try {
    fs.writeFileSync(tmp, Buffer.concat([front, header].concat(files.map(function (f) { return f.body; }))), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, opt.out);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    fail('the content file could not be written: ' + err.message);
  }

  var code = crypto.createHash('sha256').update(header).digest('hex').slice(0, 20).toUpperCase().match(/.{4}/g).join('-');
  var count = {};
  files.forEach(function (f) { var d = path.dirname(f.path); count[d] = (count[d] || 0) + 1; });
  Object.keys(count).forEach(function (d) { console.log('  ' + d + ': ' + count[d] + ' files'); });
  console.log('Content file: ' + opt.out + ' (' + (fs.statSync(opt.out).size / 1048576).toFixed(1) + ' MB, ' + files.length + ' files)');
  console.log('Check code:   ' + code);
  console.log('On the iPhone, the Library page shows this code without its last four characters. Continue only if the rest is the same: type those four there.');
}

main();
