/* Library — import the book markdown, map chapters to topics, manage local data.
   The real content parser is deferred until the actual file arrives
   (20_docs/Project Docs/DESIGN.md → Content pipeline); this view stores the raw markdown in
   IndexedDB, splits it naively on headings, and lets chapters be assigned to
   topic portals so their notes render there. */
window.PGRE = window.PGRE || {};
PGRE.views = PGRE.views || {};

PGRE.views.library = (function () {

  // ——— PDF viewer object-URL lifecycle ———
  // A blob: object URL leaks until revoked, and there is no unmount hook, so we
  // track the single open viewer at module scope and revoke on close / re-render
  // (top of refreshFiles) / leaving #/library (the hashchange listener below).
  var activeURL = null;    // the object URL backing the currently-open viewer
  var openViewer = null;   // its .pdf-viewer element (removed on close)
  var openBtn = null;      // its View button (restore label + detect a toggle-off tap)

  function closeViewer() {
    if (activeURL) { URL.revokeObjectURL(activeURL); activeURL = null; }
    if (openViewer && openViewer.parentNode) openViewer.parentNode.removeChild(openViewer);
    if (openBtn) openBtn.textContent = 'View';
    openViewer = null;
    openBtn = null;
  }

  function fileById(files, id) {
    for (var i = 0; i < files.length; i++) { if (files[i].id === id) return files[i]; }
    return null;
  }

  // The inline viewer: a tall frame around the browser's native PDF viewer plus an
  // "Open in new tab" link. Built as trusted app DOM — NEVER through
  // PGRE.renderMarkdown, whose sanitizer strips iframe/embed. `url` is our own
  // blob: object URL (no quotes/spaces), so it is safe to interpolate directly.
  function buildViewer(url) {
    var div = document.createElement('div');
    div.className = 'pdf-viewer';
    div.innerHTML =
      '<div class="pdf-frame"><iframe class="pdf-iframe" src="' + url + '" title="PDF preview"></iframe></div>' +
      '<div class="pdf-viewer-foot"><a class="btn btn-ghost" href="' + url + '" target="_blank" rel="noopener">Open in new tab ↗</a></div>';
    return div;
  }

  // A PDF record renders its own card (name / size / when + View + Remove) instead
  // of the chapter-mapping fileCard — PDFs are never split into sections.
  function pdfCard(f) {
    var ui = PGRE.ui;
    return '<div class="card file-card pdf-card" data-file="' + ui.esc(f.id) + '">' +
      '<div class="file-head"><h2>' + ui.esc(f.name) + '</h2>' +
      '<span class="muted">PDF · ' + Math.round((f.size || 0) / 1024) + ' KB · imported ' + ui.timeAgo(f.added) + '</span></div>' +
      '<div class="btn-row">' +
        '<button class="btn btn-ghost" data-view="' + ui.esc(f.id) + '">View</button>' +
        '<button class="btn btn-danger-ghost" data-del="' + ui.esc(f.id) + '">Remove file</button>' +
      '</div>' +
    '</div>';
  }

  function fileCard(f) {
    var ui = PGRE.ui;
    var html = '<div class="card file-card" data-file="' + ui.esc(f.id) + '">' +
      '<div class="file-head"><h2>' + ui.esc(f.name) + '</h2>' +
      '<span class="muted">' + Math.round(f.size / 1024) + ' KB · ' + (f.chapters || []).length + ' section' +
      ((f.chapters || []).length === 1 ? '' : 's') + ' · imported ' + ui.timeAgo(f.added) + '</span></div>' +
      '<p class="muted">Assign each section to a knowledge portal — it will render on that topic’s Notes tab.</p>' +
      '<table class="map-table"><thead><tr><th>Section</th><th>Portal</th></tr></thead><tbody>';
    (f.chapters || []).forEach(function (ch, idx) {
      html += '<tr><td>' + ui.esc(ch.title) + '</td><td><select data-ch="' + idx + '">' +
        '<option value="">— unassigned —</option>';
      PGRE.TOPICS.forEach(function (t) {
        var sel = f.mapping && f.mapping[idx] === t.id ? ' selected' : '';
        html += '<option value="' + t.id + '"' + sel + '>' + t.name + '</option>';
      });
      html += '</select></td></tr>';
    });
    html += '</tbody></table>' +
      '<div class="btn-row"><button class="btn btn-danger-ghost" data-del="' + ui.esc(f.id) + '">Remove file</button></div>' +
      '</div>';
    return html;
  }

  function refreshFiles() {
    var box = document.getElementById('files-box');
    if (!box) return;   // called after the user left the Library view
    closeViewer();      // drop any live object URL before the DOM below is rebuilt
    PGRE.contentDB.all().then(function (files) {
      // the formula deck (parser v2 output) shares the store but is not a book file
      files = files.filter(function (f) { return f.kind !== 'formula-deck'; });
      if (!files.length) {
        box.innerHTML = '<div class="card placeholder">' +
          '<p><strong>No content imported yet.</strong></p>' +
          '<p class="muted">This is where <em>Conquering the Physics GRE</em> lands when its markdown is ready. ' +
          'Drop the file above (or keep a copy in the <code>content/</code> folder). ' +
          'A proper parser — chapters, problems, solutions → question bank — is designed and will be built ' +
          'against the real file; see <code>20_docs/Project Docs/DESIGN.md</code>.</p></div>';
        return;
      }
      // PDFs render their own card; everything else keeps the chapter-mapping card.
      box.innerHTML = files.map(function (f) {
        return f.kind === 'pdf' ? pdfCard(f) : fileCard(f);
      }).join('');

      // PDF View buttons: toggle an inline native-PDF viewer open/closed. Only one
      // viewer is open at a time; opening another (or closing this one) revokes the
      // previous object URL via closeViewer().
      box.querySelectorAll('[data-view]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (openBtn === b) { closeViewer(); return; }   // tapping the open one closes it
          closeViewer();                                  // close/revoke any other open viewer
          var card = b.closest('[data-file]');
          if (!card) return;
          var rec = fileById(files, b.getAttribute('data-view'));
          if (!rec || !rec.blob) return;
          activeURL = URL.createObjectURL(rec.blob);
          openViewer = buildViewer(activeURL);
          card.appendChild(openViewer);
          openBtn = b;
          b.textContent = 'Hide';
        });
      });

      box.querySelectorAll('select[data-ch]').forEach(function (sel) {
        sel.addEventListener('change', function () {
          var fileId = sel.closest('[data-file]').getAttribute('data-file');
          PGRE.contentDB.get(fileId).then(function (f) {
            if (!f) return;
            f.mapping = f.mapping || {};
            var idx = parseInt(sel.getAttribute('data-ch'), 10);
            if (sel.value) f.mapping[idx] = sel.value; else delete f.mapping[idx];
            PGRE.contentDB.put(f).then(function () {
              PGRE.toast('Section mapping saved', 'info');
            }).catch(function () {
              PGRE.toast('Could not save the mapping — storage unavailable.', 'error');
              refreshFiles();   // snap the select back to what is actually stored
            });
          });
        });
      });

      box.querySelectorAll('[data-del]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm('Remove this imported file? (Your XP and progress are unaffected.)')) return;
          PGRE.contentDB.del(b.getAttribute('data-del')).then(refreshFiles);
        });
      });
    });
  }

  // ——— the content file of the installed app (js/pwa.js, loaded after this file) ———
  // Drawn only where the offline layer runs; the file:// page has no #pack-box.
  var candidate = null;    // { file, head } between "choose" and "import"

  function packOn() { return !!(PGRE.pwa && PGRE.pwa.enabled); }

  function when(t) {
    return new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function megabytes(n) { return (n / 1048576).toFixed(1) + ' MB'; }

  function packHTML(info) {
    var p = info.pack, html = '<div class="card" id="pack-card"><div class="file-head"><h2>Question bank on this device</h2></div>';
    if (p) {
      html += '<p id="pack-info"><strong>Installed:</strong> content file made ' + when(p.created) + ', ' + p.files +
        ' files, ' + megabytes(p.bytes) + '. Imported ' + when(p.imported) + '.</p>';
      if (p.off) {
        html += '<p class="uec-error" id="pack-off">It is switched off, because the app did not finish starting with it. ' +
          'Your progress is not affected. Make a new content file on the Mac and import it, or try this one again.</p>';
      }
    } else if (info.lost) {
      html += '<p class="uec-error" id="pack-lost">The content file is no longer on this device: the system removed it. ' +
        'Your progress is not affected, and the app works with the public cards and questions. Import the file again to get the question bank back.</p>';
    } else {
      html += '<p class="muted" id="pack-none">Not installed. The app works with the public cards and questions. To add the question bank, ' +
        'make the content file on your Mac, send it to this device (for example with AirDrop), and import it here.</p>';
    }
    html += '<div class="btn-row">' +
        '<button type="button" class="btn btn-primary" id="pack-pick">' + (p || info.lost ? 'Import a content file again…' : 'Import a content file…') + '</button>' +
        (p && p.off ? '<button type="button" class="btn btn-ghost" id="pack-use">Try it again</button>' : '') +
        (p ? '<button type="button" class="btn btn-danger-ghost" id="pack-remove">Remove</button>' : '') +
        (info.lost ? '<button type="button" class="btn btn-ghost" id="pack-forget">Do without it</button>' : '') +
        '<input type="file" id="pack-input" hidden></div>' +
      '<div id="pack-step" aria-live="polite" style="margin-top:12px"></div>';

    html += '<p class="muted" id="pack-app">' + (info.app
      ? 'Offline copy of the app: saved ' + when(info.app.at) + ' (' + info.app.files + ' files, ' + megabytes(info.app.bytes) + ').</p>' +
        '<p class="btn-row"><button type="button" class="btn btn-ghost" id="pack-renew">Download the app again</button>'
      : 'The offline copy of the app is not complete yet. Keep the app open for a moment while you are online.') + '</p>';
    if (info.barred) {
      html += '<div class="btn-row"><span id="pack-barred">A newer version of the app did not finish starting. It is not offered any more.</span>' +
        '<button type="button" class="btn btn-ghost" id="pack-unbar">Offer it again</button></div>';
    }
    if (info.updateReady) {
      html += '<div class="btn-row"><span>An update is ready.</span><button type="button" class="btn btn-ghost" id="pack-update">Update now</button></div>';
    }
    html += '<p class="muted" id="pack-kept">' + (info.kept === 'yes'
      ? 'Storage: the system has promised to keep the data of this app.'
      : info.kept === 'no'
        ? 'Storage: the system has not promised to keep the data of this app. This is normal. If it ever removes the content file, this page says so.'
        : 'Storage: this browser does not say whether it keeps the data of this app.') + '</p>';
    if (!PGRE.pwa.installedApp) {
      html += '<p class="muted" id="pack-install">This page runs in a browser tab. On the iPhone, add it to the Home Screen first (Share, then Add to Home Screen), ' +
        'and import the content file inside that app: the app and the Safari tab keep separate data.</p>';
    }
    return html + '</div>';
  }

  function refreshPack() {
    var box = document.getElementById('pack-box');
    candidate = null;
    if (!box) return Promise.resolve();
    return PGRE.pwa.info().then(function (info) {
      if (!box.isConnected) return;
      box.innerHTML = packHTML(info);
      onTap('pack-pick', function () { document.getElementById('pack-input').click(); });
      document.getElementById('pack-input').addEventListener('change', function () {
        if (this.files.length) checkPack(this.files[0]);
        this.value = '';
      });
      onTap('pack-remove', askRemovePack);
      onTap('pack-use', function () { PGRE.pwa.usePack().then(function () { packDone('The content file is switched on.'); }, packError); });
      onTap('pack-forget', function () { PGRE.pwa.forgetPack(); refreshPack(); });
      onTap('pack-update', PGRE.pwa.applyUpdate);
      onTap('pack-renew', function () {
        packStep('<p class="muted">Asking the site…</p>');
        PGRE.pwa.renewApp().then(function (yes) {
          if (yes) packDone('The app will be downloaded again.');
          else packError({ plain: true, message: 'The site did not answer. Connect this device to the network, then try again.' });
        });
      });
      onTap('pack-unbar', function () {
        PGRE.pwa.unbar().then(refreshPack).then(function () {
          packStep('<p>The app looks for this version now. When it is on this device, the app says that an update is ready.</p>');
        });
      });
    });
  }

  function onTap(id, run) {
    var el = document.getElementById(id);
    if (el) el.addEventListener('click', run);
  }

  // The place under the buttons: question, progress, result or error.
  function packStep(html) {
    var el = document.getElementById('pack-step');
    if (el) el.innerHTML = html;
  }

  function packDone(text) {
    packStep('<p id="pack-done"><strong>' + text + '</strong> Reload the app to see the change.</p>' +
      '<div class="btn-row"><button type="button" class="btn btn-primary" id="pack-reload">Reload now</button></div>');
    onTap('pack-reload', function () { location.reload(); });
  }

  function packError(err) {
    packStep('<p class="uec-error" id="pack-error">' +
      PGRE.ui.esc(err && err.plain ? err.message : 'This did not work. Try again.') + ' Nothing was changed.</p>');
  }

  // The last four characters of the code are not on this screen: they can come only
  // from the Mac, so typing them needs a look at the Mac.
  function checkPack(file) {
    packStep('<p class="muted">Reading the file…</p>');
    PGRE.pwa.inspect(file).then(function (head) {
      candidate = { file: file, head: head };
      packStep('<div class="danger-confirm" role="group" aria-label="Import this content file?">' +
        '<p><strong>Content file made ' + when(head.created) + '</strong>, ' + head.files.length + ' files, ' + megabytes(head.bytes) + '.</p>' +
        '<p>Check code: <strong id="pack-code" style="font-family:var(--mono)">' + PGRE.ui.esc(head.code.slice(0, -4)) + '</strong>' +
        '<input id="pack-typed" maxlength="4" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" ' +
        'aria-label="The last four characters of the check code" style="font:600 16px var(--mono);width:5.5em;padding:6px"></p>' +
        '<p>Compare this code with the one that your Mac printed. If it is the same, type the last four characters from the Mac.</p>' +
        '<p>A content file contains programs that run in this app and can read ' +
        'everything in it, including your progress and the sync key. Never import a file that someone else sent you.</p>' +
        '<div class="btn-row"><button type="button" class="btn btn-primary" id="pack-import">Import</button>' +
        '<button type="button" class="btn btn-ghost" id="pack-cancel">Cancel</button></div>' +
        '<p class="uec-error" id="pack-wrong" role="alert"></p></div>');
      onTap('pack-import', importPack);
      onTap('pack-cancel', function () { candidate = null; packStep(''); });
    }).catch(packError);
  }

  function importPack() {
    var c = candidate;
    if (!c) return;
    if (document.getElementById('pack-typed').value.trim().toUpperCase() !== c.head.code.slice(-4)) {
      document.getElementById('pack-wrong').textContent = 'These are not the last four characters of the check code of this file. ' +
        'If your Mac printed them, this is another file: do not import it. Nothing was changed.';
      return;
    }
    candidate = null;
    packStep('<p class="muted" id="pack-progress">Importing…</p>');
    PGRE.pwa.importPack(c.file, c.head.code, function (n, all) {
      var el = document.getElementById('pack-progress');
      if (el) el.textContent = 'Checking and saving file ' + n + ' of ' + all + '. Keep the app open.';
    }).then(refreshPack).then(function () { packDone('The question bank is on this device.'); }, packError);
  }

  function askRemovePack() {
    packStep('<div class="danger-confirm" role="group" aria-label="Remove the question bank?">' +
      '<span class="danger-confirm-text">Remove the question bank from this device, and download the app again? Your progress stays. ' +
      'If you do not trust the content file: this cannot undo what a program in it has already read, sent or changed.</span>' +
      '<div class="btn-row"><button type="button" class="btn btn-danger-ghost" id="pack-remove-yes">Remove</button>' +
      '<button type="button" class="btn btn-ghost" id="pack-remove-no">Cancel</button></div></div>');
    onTap('pack-remove-no', function () { packStep(''); });
    onTap('pack-remove-yes', function () {
      packStep('<p class="muted">Removing…</p>');
      PGRE.pwa.removePack().then(function (renewed) {
        return refreshPack().then(function () {
          packDone('The question bank was removed from this device. ' + (renewed ? 'The app will be downloaded again.'
            : 'The site did not answer, so the files of the app were not replaced. When you are online, tap “Download the app again” below.'));
        });
      }).catch(packError);
    });
  }

  function isPdf(file) {
    return /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  }

  // PDFs are stored, not parsed: IndexedDB keeps the Blob natively, and the native
  // browser viewer renders it later. No text extraction, no chapter split, and no
  // tome badge (that badge is about importing the book *text* that powers Notes) —
  // but the import is still logged like any other.
  function importPdf(file) {
    var rec = {
      id: 'f-' + Date.now(),
      kind: 'pdf',
      name: file.name,
      size: file.size,
      added: new Date().toISOString(),
      blob: file
    };
    PGRE.contentDB.put(rec).then(function () {
      PGRE.store.log('import', 'Imported ' + file.name, 0);
      PGRE.store.save();
      PGRE.toast('<strong>' + PGRE.ui.esc(file.name) + '</strong> imported — PDF ready to view', 'info');
      refreshFiles();
    }).catch(function () {
      PGRE.toast('Import failed — IndexedDB unavailable in this browser context.', 'error');
    });
  }

  function importFile(file) {
    if (/\.lspack$/i.test(file.name)) {
      if (packOn()) checkPack(file);
      else PGRE.toast('This content file is for the iPhone app. Nothing was imported.', 'info');
      return;
    }
    if (isPdf(file)) { importPdf(file); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      var rec = {
        id: 'f-' + Date.now(),
        name: file.name,
        size: file.size,
        added: new Date().toISOString(),
        text: text,
        chapters: PGRE.splitChapters(text),
        mapping: {}
      };
      PGRE.contentDB.put(rec).then(function () {
        PGRE.store.log('import', 'Imported ' + file.name, 0);
        PGRE.gamify.markTomeImported();
        PGRE.store.save();
        PGRE.toast('<strong>' + PGRE.ui.esc(file.name) + '</strong> imported — ' +
          rec.chapters.length + ' sections found', 'info');
        refreshFiles();
      }).catch(function () {
        PGRE.toast('Import failed — IndexedDB unavailable in this browser context.', 'error');
      });
    };
    reader.readAsText(file);
  }

  // Registered ONCE at module eval (like view-focus's zen cleanup): whenever the
  // hash leaves #/library, revoke any open PDF object URL — there is no unmount hook.
  window.addEventListener('hashchange', function () {
    if (!/^#\/library\b/.test(location.hash)) closeViewer();
  });

  return {
    render: function () {
      return '' +
      '<div class="card page-head"><h1>Library</h1>' +
        '<p class="muted">The physics book and handouts live here — imported markdown chapters and ' +
        'PDFs in IndexedDB, on this machine only. Data controls (export, restore, disk backup, ' +
        'resets) moved to <a href="#/settings">Settings › Data</a>.</p>' +
        '<div id="dropzone" class="dropzone">' +
          '<p><strong>Drop the book markdown or a PDF here</strong> (.md / .txt / .pdf)</p>' +
          '<p class="muted">or</p>' +
          '<button class="btn btn-primary" id="pick-btn">Choose a file…</button>' +
          '<input type="file" id="file-input" accept=".md,.markdown,.txt,.pdf" hidden>' +
        '</div>' +
      '</div>' +
      (packOn() ? '<div id="pack-box"></div>' : '') +
      '<div id="files-box"></div>';
    },

    mount: function () {
      refreshFiles();
      if (packOn()) refreshPack();

      var dz = document.getElementById('dropzone');
      var input = document.getElementById('file-input');
      document.getElementById('pick-btn').addEventListener('click', function () { input.click(); });
      input.addEventListener('change', function () {
        if (input.files.length) importFile(input.files[0]);
        input.value = '';
      });
      ['dragover', 'dragenter'].forEach(function (ev) {
        dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
      });
      dz.addEventListener('drop', function (e) {
        if (e.dataTransfer.files.length) importFile(e.dataTransfer.files[0]);
      });
    }
  };
})();
