#!/usr/bin/env node
/* A stand-in for the part of GitHub's REST interface that js/sync.js uses, for
   tests. It listens on 127.0.0.1 only and never talks to GitHub.

     GET    /repos/{o}/{r}                                 only name and private
     GET    /repos/{o}/{r}/git/matching-refs/heads/v/      list, ETag, pages
     GET    /repos/{o}/{r}/contents/state.json?ref={sha}   raw bytes (state.b64: a sealed version)
     POST   /repos/{o}/{r}/git/blobs | trees | commits | refs
     DELETE /repos/{o}/{r}/git/refs/heads/v/{n}

   Measured on GitHub and copied here: creating a branch that exists answers 422
   "Reference already exists" (also with the same commit), creating one for a
   commit that is not there 422 "Object does not exist"; a create that was cut off
   may or may not have been stored; the number of a deleted version can be created
   again (201); a deleted version stays readable by its commit; a list without any
   version is 200 []; list answers carry max-age=60.

   As a module:  var hub = createMockHub({ token: '...' }); await hub.listen();
   By hand:      node tools/mock-github-hub.js [port]
   Faults:       hub.fault({ method, path, times, ... }), see `fault` below. */
'use strict';

var http = require('http');
var crypto = require('crypto');

// Checked against the headers api.github.com sends. A request header outside
// this list makes the browser refuse the request, as it would on GitHub.
var ALLOW_HEADERS = 'Authorization, Content-Type, If-Match, If-Modified-Since, If-None-Match, If-Unmodified-Since, ' +
  'Accept-Encoding, X-GitHub-OTP, X-Requested-With, User-Agent, GraphQL-Features, X-Github-Next-Global-ID, ' +
  'X-GitHub-Api-Version, X-Fetch-Nonce, Copilot-Integration-Id, DD-CLIENT-TOKEN, X-Client-Application, ' +
  'X-Experiment-Commit-Agent-Version, Idempotency-Key';
var EXPOSE_HEADERS = 'ETag, Link, Location, Retry-After, X-GitHub-OTP, X-RateLimit-Limit, X-RateLimit-Remaining, ' +
  'X-RateLimit-Used, X-RateLimit-Resource, X-RateLimit-Reset, X-OAuth-Scopes, X-Accepted-OAuth-Scopes, X-Poll-Interval';

function sha1(data) { return crypto.createHash('sha1').update(data).digest('hex'); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function createMockHub(opts) {
  opts = opts || {};
  var hub = {
    owner: opts.owner || 'tester',
    repo: opts.repo || 'study-data',
    token: opts.token || 'mock-token-' + crypto.randomBytes(8).toString('hex'),
    empty: !!opts.empty,          // a repository without any commit: 409 everywhere
    conflictStatus: 422,          // what creating an existing ref answers (422 or 409)
    readOnly: false,              // the token may not write: 403
    private: true,                // the repository is private
    blobs: new Map(), trees: new Map(), commits: new Map(), refs: new Map(),
    requests: [],                 // every request, in order
    faults: [],
    url: null
  };
  var snapshots = [];             // ref lists as they were, for a lagging answer

  hub.writes = function () {
    return hub.requests.filter(function (r) { return r.method !== 'GET' && r.method !== 'OPTIONS'; }).length;
  };
  hub.versions = function () {
    return Array.from(hub.refs.keys()).map(function (k) {
      var m = /^refs\/heads\/v\/(\d{9})$/.exec(k);
      return m ? +m[1] : 0;
    }).filter(Boolean).sort(function (a, b) { return a - b; });
  };
  hub.ref = function (n) { return 'refs/heads/v/' + String(n).padStart(9, '0'); };
  function entryOf(n) {
    var c = hub.commits.get(hub.refs.get(hub.ref(n)));
    return c && hub.trees.get(c.tree)[0];
  }
  hub.bytes = function (n) { var e = entryOf(n); return e ? hub.blobs.get(e.sha) : null; };
  hub.fileName = function (n) { var e = entryOf(n); return e ? e.path : null; };
  /* Put a version there directly, as another device (or an attacker) would.
     bytes.plain: a plain version (state.json), else a sealed one. */
  hub.putVersion = function (n, bytes) {
    var blob = sha1('blob' + crypto.randomBytes(8).toString('hex'));
    var tree = sha1('tree' + blob), commit = sha1('commit' + blob);
    hub.blobs.set(blob, Buffer.from(bytes));
    hub.trees.set(tree, [{ path: bytes.plain ? 'state.json' : 'state.b64', sha: blob }]);
    hub.commits.set(commit, { tree: tree, parents: [] });
    snapshots.push(new Map(hub.refs));
    hub.refs.set(hub.ref(n), commit);
    return commit;
  };
  hub.removeVersion = function (n) { hub.refs.delete(hub.ref(n)); };

  /* { method, path (RegExp), times: 1, skip: 0 } plus one of
       status, headers, body   answer this instead
       dropBefore: true        cut the connection, nothing happened
       dropAfter: true         do it, then cut the connection without an answer
       dropThen: ms            cut the connection, do it so much later
       stale: true             (list) show the refs as before the last change
       view: fn(Map)           (list) show what fn makes of the refs, e.g. a list
                               so old that every version in it was pruned since
       delay: ms               answer late
       before: async fn        do something first, e.g. let a rival create the ref */
  hub.fault = function (rule) {
    var r = Object.assign({ times: 1, skip: 0 }, rule);
    hub.faults.push(r);
    return r;
  };
  hub.clearFaults = function () { hub.faults.length = 0; };
  function takeFault(method, path) {
    for (var i = 0; i < hub.faults.length; i++) {
      var f = hub.faults[i];
      if (f.method && f.method !== method) continue;
      if (f.path && !f.path.test(path)) continue;
      if (f.skip > 0) { f.skip--; continue; }
      if (--f.times <= 0) hub.faults.splice(i, 1);
      return f;
    }
    return null;
  }

  function cors(extra) {
    return Object.assign({
      // Chrome repeats a request by itself when a kept-open connection breaks;
      // without this a cut connection would not reach the app.
      'Connection': 'close',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': EXPOSE_HEADERS,
      'X-RateLimit-Limit': '5000', 'X-RateLimit-Remaining': '4900',
      'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600)
    }, extra || {});
  }
  function json(res, rec, status, body, headers) {
    rec.status = status;
    res.writeHead(status, cors(Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {})));
    res.end(status === 304 || status === 204 ? undefined : JSON.stringify(body));
  }

  function answer(req, res, rec, body, fault) {
    var url = new URL(req.url, 'http://mock');
    var root = '/repos/' + hub.owner + '/' + hub.repo;
    if (req.headers.authorization !== 'Bearer ' + hub.token) {
      return json(res, rec, 401, { message: 'Bad credentials' });
    }
    if (url.pathname === root && req.method === 'GET') return json(res, rec, 200, { name: hub.repo, private: hub.private });
    if (url.pathname.indexOf(root + '/') !== 0) return json(res, rec, 404, { message: 'Not Found' });
    var path = url.pathname.slice(root.length);
    if (hub.empty) return json(res, rec, 409, { message: 'Git Repository is empty.' });
    if (hub.readOnly && req.method !== 'GET') {
      return json(res, rec, 403, { message: 'Resource not accessible by personal access token' });
    }
    var m, data = null;
    if (body) try { data = JSON.parse(body); } catch (e) { return json(res, rec, 400, { message: 'Problems parsing JSON' }); }

    if (req.method === 'GET' && path === '/git/matching-refs/heads/v/') {
      var refs = fault && fault.stale && snapshots.length ? snapshots[snapshots.length - 1] : hub.refs;
      if (fault && fault.view) refs = fault.view(new Map(hub.refs));
      var all = Array.from(refs.keys()).sort().map(function (k) {
        return { ref: k, node_id: 'x', url: '', object: { type: 'commit', sha: refs.get(k), url: '' } };
      });
      var size = +(url.searchParams.get('per_page') || 30), page = +(url.searchParams.get('page') || 1);
      var part = all.slice((page - 1) * size, page * size), etag = 'W/"' + sha1(JSON.stringify(part)) + '"';
      // As measured: a list may be kept for a minute, so the client must not.
      var headers = { ETag: etag, 'Cache-Control': 'private, max-age=60, s-maxage=60' };
      if (page * size < all.length) headers.Link = '<' + hub.url + path + '?per_page=' + size + '&page=' + (page + 1) + '>; rel="next"';
      if (req.headers['if-none-match'] === etag) return json(res, rec, 304, null, headers);
      return json(res, rec, 200, part, headers);
    }
    if (req.method === 'GET' && (m = /^\/contents\/(state\.(?:json|b64))$/.exec(path))) {
      var commit = hub.commits.get(url.searchParams.get('ref'));
      var entry = commit && (hub.trees.get(commit.tree) || []).find(function (t) { return t.path === m[1]; });
      if (!entry) return json(res, rec, 404, { message: 'Not Found' });
      var bytes = hub.blobs.get(entry.sha);
      rec.status = 200;
      res.writeHead(200, cors({ 'Content-Type': 'application/vnd.github.raw+json', 'Content-Length': bytes.length }));
      return res.end(bytes);
    }
    if (req.method === 'POST' && path === '/git/blobs') {
      if (!data || data.encoding !== 'base64' || typeof data.content !== 'string') return json(res, rec, 422, { message: 'Invalid request.' });
      var buf = Buffer.from(data.content, 'base64'), blob = sha1(buf);
      hub.blobs.set(blob, buf);
      return json(res, rec, 201, { sha: blob, url: '' });
    }
    if (req.method === 'POST' && path === '/git/trees') {
      var items = (data && data.tree) || [];
      if (!items.length || items.some(function (t) { return !hub.blobs.has(t.sha) || t.mode !== '100644' || t.type !== 'blob'; })) {
        return json(res, rec, 422, { message: 'tree.sha is not valid' });
      }
      var tree = sha1(JSON.stringify(items));
      hub.trees.set(tree, items);
      return json(res, rec, 201, { sha: tree, tree: items });
    }
    if (req.method === 'POST' && path === '/git/commits') {
      if (!data || !hub.trees.has(data.tree) || !data.message || !Array.isArray(data.parents)) return json(res, rec, 422, { message: 'Tree SHA does not exist' });
      var sha = sha1(JSON.stringify(data) + crypto.randomBytes(8).toString('hex'));
      hub.commits.set(sha, { tree: data.tree, parents: data.parents });
      return json(res, rec, 201, { sha: sha, tree: { sha: data.tree }, parents: data.parents });
    }
    if (req.method === 'POST' && path === '/git/refs') {
      if (!data || !/^refs\/heads\/v\/\d{9}$/.test(data.ref)) return json(res, rec, 422, { message: 'Reference name is not valid' });
      if (!hub.commits.has(data.sha)) return json(res, rec, 422, { message: 'Object does not exist' });
      if (hub.refs.has(data.ref)) return json(res, rec, hub.conflictStatus, { message: 'Reference already exists' });
      snapshots.push(new Map(hub.refs));
      hub.refs.set(data.ref, data.sha);
      return json(res, rec, 201, { ref: data.ref, object: { type: 'commit', sha: data.sha } });
    }
    if ((m = /^\/git\/refs\/(heads\/v\/\d{9})$/.exec(path)) && req.method === 'DELETE') {
      if (!hub.refs.has('refs/' + m[1])) return json(res, rec, 422, { message: 'Reference does not exist' });
      hub.refs.delete('refs/' + m[1]);
      rec.status = 204;
      res.writeHead(204, cors());
      return res.end();
    }
    return json(res, rec, 404, { message: 'Not Found' });
  }

  var server = http.createServer(function (req, res) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', async function () {
      var body = Buffer.concat(chunks).toString('utf8');
      var rec = { method: req.method, url: req.url, headers: Object.assign({}, req.headers), body: body, status: 0, at: Date.now() };
      if (req.method === 'OPTIONS') {
        hub.requests.push(rec);
        rec.status = 204;
        res.writeHead(204, {
          'Connection': 'close', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': ALLOW_HEADERS,
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE',
          'Access-Control-Expose-Headers': EXPOSE_HEADERS, 'Access-Control-Max-Age': '86400'
        });
        return res.end();
      }
      hub.requests.push(rec);
      var fault = takeFault(req.method, req.url);
      if (fault && fault.before) await fault.before();
      if (fault && fault.delay) await sleep(fault.delay);
      if (fault && fault.dropBefore) return req.socket.destroy();
      if (fault && fault.status) return json(res, rec, fault.status, fault.body || { message: 'injected' }, fault.headers);
      if (fault && (fault.dropAfter || fault.dropThen)) {
        // Do the work with a response nobody receives.
        var work = function () { answer(req, { writeHead: function () {}, end: function () {} }, rec, body, fault); };
        if (fault.dropThen) setTimeout(work, fault.dropThen); else work();
        return req.socket.destroy();
      }
      answer(req, res, rec, body, fault);
    });
  });

  hub.listen = function (port) {
    return new Promise(function (resolve, reject) {
      server.on('error', reject);
      server.listen(port || 0, '127.0.0.1', function () {
        hub.url = 'http://127.0.0.1:' + server.address().port;
        resolve(hub.url);
      });
    });
  };
  hub.close = function () {
    return new Promise(function (resolve) {
      if (server.closeAllConnections) server.closeAllConnections();
      server.close(function () { resolve(); });
    });
  };
  return hub;
}

module.exports = { createMockHub: createMockHub };

if (require.main === module) {
  var hub = createMockHub({});
  hub.listen(parseInt(process.argv[2] || '0', 10)).then(function (url) {
    console.log('Mock hub on ' + url);
    console.log('In the app, before its scripts load: window.__LS_SYNC_API = "' + url + '"');
    console.log('User name ' + hub.owner + ', repository ' + hub.repo + ', access key ' + hub.token);
  });
}
