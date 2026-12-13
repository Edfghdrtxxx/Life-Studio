/* Settings (Life Studio, round 2 — §6.9): one page, three sections with
   jump links. Appearance: the named-theme picker (settings.theme). Study:
   new cards per day, cards per batch, direction, the daily time goal —
   moved out of the Recall Options box (A19, A39). Data: where progress
   lives, export and restore, disk backup, and the danger zone — moved out
   of the Library (A34); each reset downloads an export first, then asks to
   type RESET. Every control names the saved key it writes. */
window.PGRE = window.PGRE || {};
PGRE.views = PGRE.views || {};

PGRE.views.settings = (function () {

  function swatchHTML(theme, current) {
    var ui = PGRE.ui, s = theme.swatch || {};
    return '<button type="button" class="theme-swatch' + (current ? ' is-current' : '') + '"' +
      ' data-theme-pick="' + ui.esc(theme.id) + '" aria-pressed="' + (current ? 'true' : 'false') + '">' +
      '<span class="theme-swatch-page" style="background:' + ui.esc(s.bg || '#fff') + '">' +
        '<span class="theme-swatch-bar" style="background:' + ui.esc(s.accent || '#888') + '"></span>' +
        '<span class="theme-swatch-line" style="background:' + ui.esc(s.ink || '#000') + ';width:70%"></span>' +
        '<span class="theme-swatch-line" style="background:' + ui.esc(s.ink || '#000') + ';width:45%;opacity:.55"></span>' +
      '</span>' +
      '<span class="theme-swatch-name">' + ui.esc(theme.name) +
        (current ? ' <span class="theme-swatch-on">· in use</span>' : '') + '</span>' +
      '</button>';
  }

  function keyNote(k) {
    return '<div class="key">saved as <code>settings.' + k + '</code></div>';
  }

  /* ——— Appearance ——— */

  function appearanceHTML() {
    var current = PGRE.normalizeTheme
      ? PGRE.normalizeTheme(PGRE.store.state.settings.theme)
      : PGRE.store.state.settings.theme;
    var swatches = '';
    (PGRE.THEMES || []).forEach(function (t) {
      swatches += swatchHTML(t, t.id === current);
    });
    var w = PGRE.store.state.settings.pageWidth || 1040;
    var still = PGRE.store.state.settings.skyMotion === 'static';
    var motionChip = function (value, label, on) {
      return '<button type="button" class="focus-chip' + (on ? ' active' : '') + '" data-sky-motion="' +
        value + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + label + '</button>';
    };
    return '<div class="card" id="set-appearance"><span class="kicker">Appearance</span>' +
      '<h2>Theme</h2>' +
      '<p class="muted">Applies at once and is remembered in this browser. The sidebar ' +
      '“Light / dark” button flips between your light theme and Warm dark.</p>' +
      '<div class="theme-grid" id="theme-grid">' + swatches + '</div>' +
      keyNote('theme') +
      '<div class="set-row" id="sky-motion-row"' + (current === 'star-chart' ? '' : ' hidden') + '>' +
        '<div><b style="font-weight:500">Star chart picture</b>' +
        '<div class="d">Dynamic: stars glint, figure lines are drawn and fade, a meteor and ' +
        'three planets cross, and the margins beside the page answer the pointer. Static: ' +
        'the still picture. When your computer is set to reduce motion, the picture stays still.</div>' +
        keyNote('skyMotion') + '</div>' +
        '<div class="chip-row" role="group" aria-label="Star chart picture">' +
          motionChip('dynamic', 'Dynamic', !still) + motionChip('static', 'Static', still) +
        '</div></div>' +
      '<div class="set-row"><div><b style="font-weight:500">Page width</b>' +
        '<div class="d">The content column on every page. Narrower is easier to scan; ' +
        'wider fits more on one line. A small window always fits the window.</div>' +
        keyNote('pageWidth') + '</div>' +
        '<div class="width-ctl">' +
          '<input type="range" id="page-w" min="760" max="1600" step="20" value="' + w + '"' +
            ' aria-label="Page width in pixels">' +
          '<b id="page-w-val">' + w + ' px</b>' +
        '</div></div>' +
      '</div>';
  }

  /* ——— Study ——— */

  function stepperHTML(id, value) {
    return '<div class="stepper" data-step="' + id + '">' +
      '<button class="btn btn-ghost btn-sm" data-delta="-1" aria-label="Fewer">−</button>' +
      '<b>' + value + '</b>' +
      '<button class="btn btn-ghost btn-sm" data-delta="1" aria-label="More">+</button></div>';
  }

  function studyHTML() {
    var s = PGRE.store.state.settings;
    var goal = parseInt(s.dailyTargetMin, 10) || 0;
    var presets = [0, 60, 120, 180, 300];
    var chips = presets.map(function (m) {
      return '<button class="focus-chip' + (goal === m ? ' active' : '') +
        '" data-goal="' + m + '">' + (m ? m + ' min' : 'Off') + '</button>';
    }).join('');
    var custom = presets.indexOf(goal) < 0 && goal > 0 ? String(goal) : '';
    chips += '<span class="focus-chip focus-chip-custom">' +
      '<input id="set-goal-custom" class="focus-custom-in" type="number" min="15" max="480" step="15" ' +
      'inputmode="numeric" placeholder="min" aria-label="Custom daily goal minutes" ' +
      'value="' + custom + '"></span>';

    return '<div class="card" id="set-study"><span class="kicker">Study</span>' +
      '<h2>Daily review</h2>' +
      '<div class="set-row"><div><b style="font-weight:500">New cards per day</b>' +
        '<div class="d">Never-studied cards the review may start in one day, across all subjects. ' +
        'They come after the due cards. Due reviews are never capped. From 1 to 100.</div>' +
        keyNote('newCardsPerDay') + '</div>' +
        stepperHTML('newday', s.newCardsPerDay) + '</div>' +
      '<div class="set-row"><div><b style="font-weight:500">Cards per batch</b>' +
        '<div class="d">How many cards Start and Next pick at a time. Was “Formulas per day”. From 1 to 100.</div>' +
        keyNote('formulaDailyTarget') + '</div>' +
        stepperHTML('batch', s.formulaDailyTarget) + '</div>' +
      '<div class="set-row"><div><b style="font-weight:500">Direction</b>' +
        '<div class="d">Front to back: recall the answer. Back to front: see the answer and name what it belongs to.</div>' +
        keyNote('formulaReverse') + '</div>' +
        '<div class="seg" role="group" id="dir-toggle">' +
          '<button aria-pressed="' + (!s.formulaReverse) + '" data-dir="0">Front → back</button>' +
          '<button aria-pressed="' + (!!s.formulaReverse) + '" data-dir="1">Back → front</button></div></div>' +
      '<div class="card" style="margin-top:16px"><h2>Daily time goal</h2>' +
        '<div class="set-row"><div><b style="font-weight:500">Active minutes per day</b>' +
          '<div class="d">Time with a studio tab in use, plus the focus timer. The weekly line ' +
          'on Study time is this goal times 7.</div>' +
          keyNote('dailyTargetMin') + '</div>' +
          '<div class="chip-row" id="goal-chips">' + chips + '</div></div>' +
        '</div></div>';
  }
  /* ——— Other apps (report §14.3/§14.4) ——— */

  /* Connection state for the "Other apps" card: reads the shared
     js/study-sources.js cache only — the one-time setup never asks for the
     Maimemo token, which lives in the macOS Keychain and is never typed
     into or stored by the studio. */
  function otherAppsStatusHTML() {
    var ss = PGRE.studySources;
    var c = ss && ss.cached && ss.cached();
    if (!c) return '<span class="oa-set-state muted">Checking the status bridge…</span>';
    if (c.status !== 'ok') {
      return '<span class="oa-set-state">Not connected — the status bridge did not answer ' +
        'or has no study-sources file yet.</span>';
    }
    var stale = ss.freshness(c.data) === 'stale';
    var when = ss.fmtUpdated(ss.lastUpdatedAt(c.data)) || 'unknown';
    var today = ss.entryFor(c.data);
    var mm = ss.hasMaimemo(today);
    var nSess = ss.sessionsOf(today).length;
    var bits = [];
    bits.push(mm ? 'Maimemo: ' + (typeof today.maimemo.finished === 'number' ? today.maimemo.finished : 0) +
      ' of ' + (typeof today.maimemo.total === 'number' ? today.maimemo.total : '—') +
      ' words, ' + ss.fmtMin(ss.maimemoSec(today) / 60)
      : 'Maimemo: no numbers for today yet — open the app once');
    bits.push('Obsidian: ' + nSess + ' session' + (nSess === 1 ? '' : 's') + ' today');
    return '<span class="oa-set-state">' + (stale ? 'No update since ' + PGRE.ui.esc(when) +
      ' — the helper runs every 120 minutes.' : 'Connected — last update ' + PGRE.ui.esc(when) + '.') +
      ' <span class="muted">' + PGRE.ui.esc(bits.join(' · ')) + '</span></span>';
  }

  function paintOtherApps(res) {
    var el = document.getElementById('oa-set-status');
    if (el) el.innerHTML = otherAppsStatusHTML();
  }

  function otherAppsHTML() {
    return '<div class="card" id="set-other-apps"><span class="kicker">Other apps</span>' +
      '<h2>Maimemo and Obsidian</h2>' +
      '<p id="oa-set-status">' + otherAppsStatusHTML() + '</p>' +
      '<p class="muted">Life Studio can show your Maimemo minutes and words and today’s ' +
      'Obsidian learning sessions on Today and on Study time. A small helper on this Mac ' +
      'reads them every 120 minutes through the local status bridge. It reads only: it ' +
      'writes nothing to Maimemo, Obsidian or this app, and the Maimemo token lives in the ' +
      'macOS Keychain — it is never typed into or saved by the studio.</p>' +
      '<div class="set-row"><div><b style="font-weight:500">One-time setup</b>' +
        '<div class="d"><ol class="oa-steps">' +
        '<li>In Maimemo, turn on automatic sync, and open the app at least once a day.</li>' +
        '<li>Get the token in Maimemo: 我的 › 更多设置 › 实验功能 › 开放 API.</li>' +
        '<li>In Terminal, put the token in the Keychain — it prompts, so the token never ' +
          'lands in a file or in shell history:<br><code class="oa-cmd">security add-generic-password ' +
          '-s orbitos-maimemo-token -a maimemo -U -w</code></li>' +
        '<li>Install the helper’s launch job from the OrbitOS folder; it runs at login and ' +
          'then every 120 minutes:<br><code class="oa-cmd">mkdir -p ~/Library/LaunchAgents &amp;&amp; ' +
          'cp 99_System/Services/pgre-status-bridge/com.orbitos.study-sources.plist ' +
          '~/Library/LaunchAgents/ &amp;&amp; launchctl bootstrap "gui/$(id -u)" ' +
          '~/Library/LaunchAgents/com.orbitos.study-sources.plist</code></li>' +
        '</ol>The full guide is in the OrbitOS vault at ' +
        '<code>99_System/Services/pgre-status-bridge/README.md</code>.</div></div></div>' +
    '</div>';
  }

  /* ——— Data ——— */

  function dataHTML() {
    var origin = '';
    try { origin = location.origin + location.pathname; } catch (e) { origin = 'this address'; }
    return '<div class="card" id="set-data"><span class="kicker">Data</span>' +
      '<h2>Where your progress lives</h2>' +
      '<p class="muted">In this browser, at <code style="font-family:var(--mono);font-size:12px">' +
        PGRE.ui.esc(origin) + '</code>. Another address (localhost, 127.0.0.1) keeps separate, ' +
        'empty progress.</p>' +
      '<div class="btn-row">' +
        '<button class="btn btn-ghost" id="export-btn">Export progress</button>' +
        '<button class="btn btn-ghost" id="import-progress-btn">Restore from a file…</button>' +
        '<button class="btn btn-ghost" id="restore-backup-btn">Restore the browser safety copy</button>' +
        '<input type="file" id="progress-input" accept=".json" hidden>' +
      '</div>' +
      '<p class="meta" style="margin-top:8px">Export downloads one JSON file with every card schedule, ' +
        'review, streak and setting. Restoring a file replaces the progress here after you confirm.</p>' +
    '</div>' +
    (PGRE.sync ? syncHTML() : '') +
    '<div class="card" id="disk-backup-card"><h2>Disk backup</h2>' +
      '<p class="muted">Copies committed progress to versioned files on this Mac, outside the browser. ' +
      'A failed copy never undoes a grade.</p>' +
      '<p id="backup-status" class="muted"></p>' +
      '<p id="backup-warning" class="backup-warning" hidden></p>' +
      '<label class="backup-token-label" for="backup-token-input">Backup token</label>' +
      '<input type="password" id="backup-token-input" class="exam-date-input backup-token-input" autocomplete="off">' +
      '<div class="btn-row">' +
        '<button class="btn btn-ghost" id="backup-now-btn" type="button">Back up now</button>' +
        '<button class="btn btn-ghost" id="backup-refresh-btn" type="button">Refresh list</button>' +
      '</div>' +
      '<div id="backup-list"></div>' +
      '<div class="danger-confirm" id="backup-restore-confirm" hidden></div>' +
    '</div>' +
    '<div class="card danger-zone"><h2>Danger zone</h2>' +
      '<p class="muted">Each reset first downloads an export, then asks you to type RESET.</p>' +
      '<div class="set-row"><div><b style="font-weight:500">Reset card schedules</b>' +
        '<div class="d">Every card becomes never studied again. Exam scores and question attempts stay.</div></div>' +
        '<button class="btn btn-danger-ghost btn-sm" id="reset-cards-btn">Reset card schedules</button></div>' +
      '<div class="set-row"><div><b style="font-weight:500">Reset all progress</b>' +
        '<div class="d">XP, achievements, streaks, schedules, the mistake book. No undo except the export.</div></div>' +
        '<button class="btn btn-danger-ghost btn-sm" id="reset-all-btn">Reset all progress</button></div>' +
      '<div class="btn-row danger-confirm" id="reset-confirm" hidden></div>' +
    '</div>';
  }

  /* ——— Sync between devices (js/sync.js) ——— */

  function syncHTML() {
    return '<div class="card" id="sync-card"><h2>Sync between devices</h2>' +
      '<p class="muted">Keeps your devices on the same progress through a private GitHub repository of yours. ' +
        'The progress is stored there as plain text: whoever can open that repository can read it. Keep it private.</p>' +
      '<p id="sync-line" class="muted" role="status"></p>' +
      '<p id="sync-error" class="backup-warning" role="alert" hidden></p>' +
      '<div id="sync-body"></div>' +
      '<div id="sync-panel" hidden></div>' +
      '<div id="sync-copies"></div>' +
    '</div>';
  }

  function syncField(id, label, type, hint) {
    return '<label class="backup-token-label" for="' + id + '">' + label + '</label>' +
      '<input type="' + type + '" id="' + id + '" class="exam-date-input backup-token-input" ' +
        'autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"' +
        (hint ? ' placeholder="' + hint + '"' : '') + '>';
  }
  function syncButton(act, label, kind) {
    return '<button type="button" class="btn ' + (kind || 'btn-ghost') + '" data-sync="' + act + '">' + label + '</button>';
  }
  function syncSummary(s) {
    return s.xp + ' XP, ' + s.reviews + ' card reviews, ' + s.answers + ' answered questions, ' +
      (s.lastDay ? 'last study day ' + PGRE.ui.esc(s.lastDay) : 'no study day yet');
  }

  /* The newest synced version does not open here (st.unreadable), or it
     opened but this build cannot use it (st.unusable). One that names a newer
     data format (st.newer) was written by a newer build: no way out, only an
     update. One that names an older format (st.older) was written by an older
     build: an update of that device first; the way out only behind a further
     step and a warning, since it replaces that device's newest work. With the
     offline layer (https, the installed app) a reload keeps the present
     version: only "Update now" starts a waiting one. So an update comes first.
     Where the writer cannot be read (st.unreadable, or no envelope:
     st.checkFirst), the way out also waits until the layer looked at the site,
     and the look finished and found no newer build (`ready` false; null: no
     answer yet; 'failed': the look failed or did not answer; 'barred': the
     site serves a newer build that did not start here). On file:// a reload
     loads the newer files, but nothing there can tell whether a newer build
     exists: no way out over content that is no envelope. */
  var BARRED = '<p class="meta">A newer version of Life Studio did not start on this device, so the app went back to ' +
    'this version. The Library page can offer it again. Sync then looks again.</p>';
  function syncStuckHTML(st, ready) {
    var layer = !!(PGRE.pwa && PGRE.pwa.enabled), look = !!(st.unreadable || st.checkFirst);
    if (st.older) {
      return '<p class="meta">Another device runs an older version of Life Studio. It wrote the newest synced version, ' +
          'and this version cannot use what is in it.</p>' +
        '<p class="meta">Update Life Studio on that device first. What it sends after the update comes from the newer ' +
          'version, and this device takes it in by itself.</p>' +
        (st.canRescue
          ? '<details><summary>That device cannot be updated</summary>' +
              '<p class="meta">Then you can use this device&rsquo;s data everywhere. The newest work of the device with the ' +
                'older version is replaced: that device keeps it only in a safety copy.</p>' +
              '<div class="btn-row">' + syncButton('rescue', 'Use this device&rsquo;s data everywhere') + '</div></details>'
          : '');
    }
    if (st.newer) {
      return '<p class="meta">The newest synced version was written by a newer version of Life Studio. This version ' +
          'cannot use what is in it.</p>' +
        (layer && ready === true
          ? '<p class="meta">An update of Life Studio is waiting on this device. Update first. Sync then looks again.</p>' +
            '<div class="btn-row">' + syncButton('update', 'Update now', 'btn-primary') + '</div>'
          : layer && ready === 'barred' ? BARRED
          : '<p class="meta">Update Life Studio on this device' + (layer
            ? '. When the update has arrived, &ldquo;Update now&rdquo; appears here.'
            : ': update the files of this copy, then reload this page.') + ' Sync then looks again.</p>') +
        '<p class="meta">This device offers no way out here: it would replace that work on every device. Until then ' +
          'this device sends nothing, so the work of the newer version on your other devices is not overwritten. ' +
          'Your progress stays on this device.</p>';
    }
    var html = st.unreadable
      ? '<p class="meta">The newest synced version cannot be opened here. It may be damaged. Or another device may ' +
          'have written it with a newer or an older version of Life Studio.</p>'
      : '<p class="meta">The newest synced version opened here, but this version of Life Studio cannot use what is in it. ' +
          'Another device may have written it with a newer or an older version of Life Studio.</p>';
    if (!layer && st.unusable && look) {
      return html + '<p class="meta">This copy of Life Studio cannot check by itself whether a newer version exists. ' +
          'If another device has a newer version, update the files of this copy, then reload this page. Sync then looks again.</p>' +
        '<p class="meta">The version may also come from a device with an older version of Life Studio. ' +
          'Updating Life Studio on your other devices can help too.</p>' +
        '<p class="meta">If that does not help, open Settings on a device with the installed app. There you can make ' +
          'that device&rsquo;s data the synced data. The installed app checks for updates first.</p>';
    }
    if (!layer) {
      html += '<p class="meta">If another device has a newer version of Life Studio, update this device first: ' +
        'reload this page. Sync then looks again.</p>';
    } else if (ready === true) {
      html += '<p class="meta">An update of Life Studio is waiting on this device. Update first. Sync then looks again.</p>' +
        '<div class="btn-row">' + syncButton('update', 'Update now', 'btn-primary') + '</div>';
    } else if (ready === false) {
      html += '<p class="meta">No update of Life Studio is waiting on this device.</p>';
    } else if (ready === 'barred') {
      html += BARRED;
    } else if (ready === 'failed') {
      html += '<p class="meta">This device could not check whether an update of Life Studio is waiting. ' +
        'Close the app and open it again, then look here again.</p>';
    } else {
      html += '<p class="meta">Checking whether an update of Life Studio is waiting on this device…</p>';
    }
    html += '<p class="meta">The version may also come from a device with an older version of Life Studio. ' +
      'Updating Life Studio on your other devices can help too.</p>';
    if (layer && (look ? ready !== false : ready === true)) return html;
    if (st.canRescue) {
      return html + '<p class="meta">If that does not help, use this device&rsquo;s data everywhere. This device first ' +
          'takes in the newest synced version it can use. Then its data becomes the synced data, and each other ' +
          'device keeps a safety copy of its own data first.</p>' +
        '<div class="btn-row">' + syncButton('rescue', 'Use this device&rsquo;s data everywhere', 'btn-primary') + '</div>';
    }
    if (st.mode === 'paused') {
      return html + '<p class="meta">If that does not help, open Settings on another device that syncs. There you can ' +
        'make that device&rsquo;s data the synced data. This device cannot do it while sync is paused here.</p>';
    }
    return html + '<p class="meta">If that does not help, open Settings on a device that has synced before. ' +
      'There you can make that device&rsquo;s data the synced data.</p>';
  }

  function syncBodyHTML(st, ready) {
    if (!st.supported) return '<p class="meta">This browser is too old for sync.</p>';
    if (!st.connected) {
      return '<p class="meta">First device: create a private repository on GitHub with a README file, and an access ' +
          'key (fine-grained token) that has "Contents: Read and write" for this repository only.</p>' +
        syncField('sync-owner', 'GitHub user name', 'text', '') +
        syncField('sync-repo', 'Repository name', 'text', 'life-studio-data') +
        syncField('sync-token', 'Access key', 'password', '') +
        '<div class="btn-row">' + syncButton('connect', 'Connect') + '</div>' +
        '<p class="meta" style="margin-top:14px">Second device: press "Show pairing code" on the first one and paste the code here.</p>' +
        syncField('sync-code', 'Pairing code', 'password', '') +
        '<div class="btn-row">' + syncButton('pair', 'Connect with the pairing code') + '</div>';
    }
    var ask = '';
    if (st.mode === 'empty') {
      ask = '<div class="btn-row">' + syncButton('seed', 'Start syncing with the data on this device', 'btn-primary') + '</div>';
    } else if (st.mode === 'join') {
      ask = '<p class="meta">On this device: ' + syncSummary(st.here) + '.<br>Synced: ' + syncSummary(st.there) + '.</p>' +
        '<div class="btn-row">' +
          syncButton('use', 'Use the synced data on this device', st.emptyHere ? 'btn-primary' : '') +
          syncButton('combine', 'Combine both', st.emptyHere ? '' : 'btn-primary') +
        '</div>' +
        '<p class="meta">Before either one, a safety copy of this device is kept below.</p>';
    } else if (st.mode === 'paused') {
      ask = '<div class="btn-row">' +
          syncButton('back', 'Get the synced data back', 'btn-primary') +
          syncButton('everywhere', 'Use this device&rsquo;s data everywhere') +
        '</div>' +
        '<p class="meta">Your other devices keep their data until you decide.</p>';
    }
    if (st.unreadable || st.unusable) ask += syncStuckHTML(st, ready);
    return ask + '<div class="btn-row">' +
      syncButton('now', 'Sync now') +
      (st.canShow ? syncButton('show', 'Show pairing code') : '') +
      syncButton('token', 'Replace the access key') +
      (st.canShow ? '' : syncButton('paste', 'Paste pairing code')) +
      syncButton('off', 'Disconnect') +
      '</div><p class="meta">Repository: ' + PGRE.ui.esc(st.owner + '/' + st.repo) + '</p>';
  }

  function wireSync() {
    var card = document.getElementById('sync-card');
    if (!card || !PGRE.sync) return;
    var line = document.getElementById('sync-line'), error = document.getElementById('sync-error');
    var body = document.getElementById('sync-body'), panel = document.getElementById('sync-panel');
    var copies = document.getElementById('sync-copies');
    var drawn = null, drawnCopies = null, passing = false;
    var ready = null, asking = false, askedAt = 0;   // an update of Life Studio waits here (see syncStuckHTML)

    // Asked again while the newest version does not open or cannot be used,
    // at most once a minute: the offline layer looks at the site (info()
    // knows only an update that is downloaded already), and an update can
    // arrive while this page is open.
    function askUpdate() {
      if (asking || (ready !== null && Date.now() - askedAt < 60000)) return;
      asking = true;
      Promise.resolve().then(function () { return PGRE.pwa.checkForUpdate(); }).then(function (r) {
        return r === 'ready' ? true : r === 'none' ? false : r === 'barred' ? 'barred' : 'failed';
      }, function () { return 'failed'; }).then(function (r) {
        asking = false;
        askedAt = Date.now();
        if (r !== ready) { ready = r; paint(); }
      });
    }

    // Redraw a part only when it changed: what the student is typing stays.
    function paint() {
      if (!document.body.contains(card)) { off(); return; }
      var st = PGRE.sync.status();
      line.textContent = st.line;
      if (passing && !st.waiting && !st.working) say('');   // the connection is back
      if (!st.unreadable && !st.unusable) ready = null;
      else if (!st.older && PGRE.pwa && PGRE.pwa.enabled) askUpdate();   // an older writer: an update here does not help
      var key = JSON.stringify([st.supported, st.connected, st.mode, st.canShow, st.emptyHere, st.here, st.there,
        !!st.unreadable, !!st.canRescue, !!st.unusable, !!st.newer, !!st.older, !!st.checkFirst, ready]);
      if (key !== drawn) {
        drawn = key;
        body.innerHTML = syncBodyHTML(st, ready);
        hidePanel();
      }
      card.querySelectorAll('[data-sync], [data-synccopy]').forEach(function (b) { b.disabled = !!st.working; });
      PGRE.sync.safetyCopies().then(paintCopies);
    }
    function paintCopies(list) {
      var key = list.map(function (c) { return c.id; }).join();
      if (key === drawnCopies) return;
      drawnCopies = key;
      copies.innerHTML = !list.length ? '' : '<p class="meta" style="margin-top:14px">Safety copies on this device (the newest three, the last one with work not yet synced, and the one with the most study data):</p>' +
        '<ul class="backup-snap-list">' + list.map(function (c) {
          return '<li class="backup-snap"><span>' + PGRE.ui.esc(new Date(c.at).toLocaleString()) + ', ' + PGRE.ui.esc(c.why) +
            ': ' + syncSummary(c.summary) + '</span>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-synccopy="' + c.id + '">Restore</button></li>';
        }).join('') + '</ul>';
    }
    function hidePanel() {
      panel.hidden = true;
      panel.innerHTML = '';
    }
    function showPanel(html) {
      panel.innerHTML = html;
      panel.hidden = false;
    }
    function say(text) {
      error.textContent = text || '';
      error.hidden = !text;
      passing = !!text && !!PGRE.sync.status().waiting;
    }
    function value(id) {
      var el = document.getElementById(id);
      return el ? el.value : '';
    }
    function clear(id) {
      var el = document.getElementById(id);
      if (el) el.value = '';
    }
    function run(job, done) {
      say('');
      job.then(function (v) { if (done) done(v); paint(); }, function (e) {
        say(e && e.user ? e.message : 'That did not work. Your study data was not changed.');
        paint();
      });
    }

    var ACT = {
      connect: function () {
        run(PGRE.sync.connect(value('sync-owner'), value('sync-repo'), value('sync-token')));
      },
      pair: function () { run(PGRE.sync.usePairingCode(value('sync-code'))); },
      seed: function () { run(PGRE.sync.choose('seed')); },
      use: function () {
        if (!PGRE.sync.status().emptyHere &&
            !confirm('Replace the progress on this device with the synced data? A safety copy of this device is kept.')) return;
        run(PGRE.sync.choose('use'));
      },
      combine: function () { run(PGRE.sync.choose('combine')); },
      back: function () {
        if (!confirm('Replace the progress on this device with the synced data? A safety copy of this device is kept.')) return;
        run(PGRE.sync.choose('back'));
      },
      everywhere: function () {
        if (!confirm('Replace the progress on all your devices with the progress of this device? ' +
          'Each of them keeps a safety copy first.')) return;
        run(PGRE.sync.choose('everywhere'));
      },
      rescue: function () {
        if (!confirm('Make the data on this device the synced data for all your devices?\n\n' +
          (PGRE.sync.status().older ? 'Another device runs an older version of Life Studio and wrote the newest synced ' +
            'version. Its newest work is replaced: that device keeps it only in a safety copy.\n\n' : '') +
          'The synced data on GitHub becomes the data of this device. Each other device replaces its data with it ' +
          'on its next sync, after it keeps a safety copy of its own data.\n\n' +
          'The version that cannot be used here stays in your GitHub repository until 30 newer versions exist. ' +
          'After that it is deleted.')) return;
        run(PGRE.sync.rescue());
      },
      // The offline layer starts the waiting version and reloads the app.
      update: function () { PGRE.pwa.applyUpdate(); },
      now: function () { run(PGRE.sync.syncNow()); },
      show: function () {
        run(PGRE.sync.pairingCode(), function (code) {
          showPanel('<label class="backup-token-label" for="sync-code-out">Pairing code</label>' +
            '<textarea id="sync-code-out" class="exam-date-input" rows="4" readonly style="width:100%"></textarea>' +
            '<p class="meta">Whoever has this code can read and change your synced progress. Paste it only into ' +
              'Life Studio on your own device.</p>' +
            '<div class="btn-row">' + syncButton('copy', 'Copy') + syncButton('hide', 'Hide') + '</div>');
          document.getElementById('sync-code-out').value = code;
        });
      },
      copy: function () {
        var out = document.getElementById('sync-code-out');
        out.select();
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(out.value).catch(function () { document.execCommand('copy'); });
        } else document.execCommand('copy');
      },
      hide: hidePanel,
      token: function () {
        showPanel(syncField('sync-token-new', 'New access key', 'password', '') +
          '<p class="meta">Your study data and the connection to your other devices stay as they are.</p>' +
          '<div class="btn-row">' + syncButton('savetoken', 'Save the access key') + syncButton('hide', 'Cancel') + '</div>');
      },
      savetoken: function () {
        run(PGRE.sync.replaceToken(value('sync-token-new')), hidePanel);
        clear('sync-token-new');
      },
      paste: function () {
        showPanel(syncField('sync-code', 'Pairing code', 'password', '') +
          '<div class="btn-row">' + syncButton('repair', 'Use this code') + syncButton('hide', 'Cancel') + '</div>');
      },
      repair: function () { run(PGRE.sync.usePairingCode(value('sync-code')), hidePanel); },
      off: function () {
        if (!confirm('Disconnect this device? Its progress stays here and is no longer synced.')) return;
        run(PGRE.sync.disconnect());
      }
    };

    card.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-sync], [data-synccopy]');
      if (!b || b.disabled) return;
      var act = b.getAttribute('data-sync');
      if (act) { ACT[act](); return; }
      if (!confirm('Replace the progress on this device with this safety copy? The present state is kept as a new safety copy.')) return;
      run(PGRE.sync.restoreSafetyCopy(Number(b.getAttribute('data-synccopy'))), function () {
        PGRE.applyTheme(PGRE.store.state.settings.theme);
        if (PGRE.refreshNavBadges) PGRE.refreshNavBadges();
      });
    });
    var off = PGRE.sync.onChange(paint);
    paint();
  }

  /* ——— Wiring ——— */

  function downloadExport() {
    var blob = new Blob([PGRE.store.exportJSON()], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'life-studio-progress-' + PGRE.store.today() + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  }

  function wireAppearance() {
    var grid = document.getElementById('theme-grid');
    if (!grid) return;
    grid.querySelectorAll('.theme-swatch').forEach(function (b) {
      b.addEventListener('click', function () {
        PGRE.setTheme(b.getAttribute('data-theme-pick'));
        var skyRow = document.getElementById('sky-motion-row');
        if (skyRow) skyRow.hidden = b.getAttribute('data-theme-pick') !== 'star-chart';
        grid.querySelectorAll('.theme-swatch').forEach(function (o) {
          var on = o === b;
          o.classList.toggle('is-current', on);
          o.setAttribute('aria-pressed', on ? 'true' : 'false');
          var name = o.querySelector('.theme-swatch-name');
          if (name) {
            var theme = PGRE.themeEntry(o.getAttribute('data-theme-pick'));
            name.innerHTML = PGRE.ui.esc(theme.name) +
              (on ? ' <span class="theme-swatch-on">· in use</span>' : '');
          }
        });
      });
    });

    var slider = document.getElementById('page-w');
    if (slider) {
      var wVal = document.getElementById('page-w-val');
      slider.addEventListener('input', function () {
        // Live while dragging; the write lands on 'change' (release).
        var px = parseInt(slider.value, 10);
        PGRE.applyPageWidth(px);
        if (wVal) wVal.textContent = px + ' px';
      });
      slider.addEventListener('change', function () {
        PGRE.store.state.settings.pageWidth = parseInt(slider.value, 10);
        PGRE.store.save();
      });
    }

    var motion = document.querySelectorAll('[data-sky-motion]');
    motion.forEach(function (b) {
      b.addEventListener('click', function () {
        PGRE.store.state.settings.skyMotion = b.getAttribute('data-sky-motion');
        PGRE.store.save();
        if (PGRE.starSky) PGRE.starSky.sync();
        motion.forEach(function (o) {
          o.classList.toggle('active', o === b);
          o.setAttribute('aria-pressed', o === b ? 'true' : 'false');
        });
      });
    });
  }

  function wireStudy() {
    document.querySelectorAll('#set-study .stepper').forEach(function (box) {
      var kind = box.getAttribute('data-step');
      box.querySelectorAll('button').forEach(function (b) {
        b.addEventListener('click', function () {
          var s = PGRE.store.state.settings;
          var d = parseInt(b.getAttribute('data-delta'), 10);
          if (kind === 'newday') s.newCardsPerDay = PGRE.srs.clampTarget(s.newCardsPerDay + d);
          else s.formulaDailyTarget = PGRE.srs.clampTarget(s.formulaDailyTarget + d);
          PGRE.store.save();
          box.querySelector('b').textContent =
            (kind === 'newday' ? s.newCardsPerDay : s.formulaDailyTarget);
        });
      });
    });
    var dir = document.getElementById('dir-toggle');
    if (dir) dir.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        PGRE.store.state.settings.formulaReverse = b.getAttribute('data-dir') === '1';
        PGRE.store.save();
        dir.querySelectorAll('button').forEach(function (o) {
          o.setAttribute('aria-pressed', String(o === b));
        });
      });
    });
    function clampGoal(n) {
      n = parseInt(n, 10);
      if (!n || n <= 0) return 0;
      n = Math.round(n / 15) * 15;
      return Math.max(15, Math.min(480, n));
    }
    var chips = document.getElementById('goal-chips');
    if (chips) chips.querySelectorAll('[data-goal]').forEach(function (b) {
      b.addEventListener('click', function () {
        PGRE.store.state.settings.dailyTargetMin = parseInt(b.getAttribute('data-goal'), 10) || 0;
        PGRE.store.save();
        chips.querySelectorAll('[data-goal]').forEach(function (o) {
          o.classList.toggle('active', o === b);
        });
        var inp = document.getElementById('set-goal-custom');
        if (inp) inp.value = '';
      });
    });
    var inp = document.getElementById('set-goal-custom');
    if (inp) {
      inp.addEventListener('input', function () {
        var n = !inp.value ? 0 : clampGoal(parseInt(inp.value, 10));
        PGRE.store.state.settings.dailyTargetMin = n;
        if (chips) chips.querySelectorAll('[data-goal]').forEach(function (o) {
          o.classList.remove('active');
        });
      });
      inp.addEventListener('blur', function () {
        var n = PGRE.store.state.settings.dailyTargetMin;
        var presets = [0, 60, 120, 180, 300];
        inp.value = presets.indexOf(n) < 0 && n > 0 ? String(n) : '';
        PGRE.store.save();
      });
    }
  }

  function wireData() {
    var exp = document.getElementById('export-btn');
    if (exp) exp.addEventListener('click', downloadExport);

    var pInput = document.getElementById('progress-input');
    var impBtn = document.getElementById('import-progress-btn');
    if (impBtn && pInput) {
      impBtn.addEventListener('click', function () { pInput.click(); });
      pInput.addEventListener('change', function () {
        if (!pInput.files.length) return;
        var r = new FileReader();
        r.onload = function () {
          try {
            PGRE.store.importJSON(String(r.result));
            if (PGRE.store._persistFailed) {
              PGRE.toast('Backup loaded into this tab, but saving still fails — it is not on disk yet.', 'error', true);
              return;
            }
            var raw = null;
            try { raw = localStorage.getItem(PGRE.store.KEY); } catch (eRead) { raw = null; }
            if (!raw) {
              PGRE.toast('Restore failed: saved progress could not be read back.', 'error');
              return;
            }
            PGRE.applyTheme(PGRE.store.state.settings.theme);
            PGRE.applyPageWidth(PGRE.store.state.settings.pageWidth);
            PGRE.toast('Progress restored.', 'info');
            PGRE.route();
          } catch (e) {
            PGRE.toast('Restore failed: ' + PGRE.ui.esc(e.message), 'error');
          }
        };
        r.readAsText(pInput.files[0]);
        pInput.value = '';
      });
    }

    var rbBtn = document.getElementById('restore-backup-btn');
    if (rbBtn) rbBtn.addEventListener('click', function () {
      if (!confirm('Replace the current progress with the last browser safety copy? Progress saved after that copy will be lost.')) return;
      var ok = typeof PGRE.store.restoreBackup === 'function' && PGRE.store.restoreBackup();
      if (ok && PGRE.store._persistFailed) {
        PGRE.toast('Backup loaded into this tab, but saving still fails — it is not on disk yet.', 'error', true);
      } else if (ok) {
        PGRE.applyTheme(PGRE.store.state.settings.theme);
        PGRE.applyPageWidth(PGRE.store.state.settings.pageWidth);
        PGRE.toast('Backup restored.', 'info');
        location.hash = '#/';
      } else {
        PGRE.toast('No automatic backup found.');
      }
    });

    wireSync();

    if (PGRE.backup && typeof PGRE.backup.wireLibrary === 'function') {
      PGRE.backup.wireLibrary(document.getElementById('disk-backup-card'));
    }

    // Danger zone: export first, then type RESET in the inline confirm row.
    var confirmBox = document.getElementById('reset-confirm');
    var pending = null;
    function askReset(which) {
      downloadExport();
      pending = which;
      confirmBox.hidden = false;
      confirmBox.innerHTML =
        '<span class="danger-confirm-text">An export was downloaded. Type <b>RESET</b> to ' +
          (which === 'cards' ? 'reset every card schedule' : 'erase all progress') +
          '.</span>' +
        '<input type="text" id="reset-confirm-in" class="exam-date-input" autocomplete="off" ' +
          'placeholder="RESET" aria-label="Type RESET to confirm">' +
        '<button class="btn btn-danger" id="reset-yes" disabled>Confirm</button>' +
        '<button class="btn btn-ghost" id="reset-no">Cancel</button>';
      var input = document.getElementById('reset-confirm-in');
      var yes = document.getElementById('reset-yes');
      document.getElementById('reset-no').addEventListener('click', function () {
        pending = null;
        confirmBox.hidden = true;
      });
      input.addEventListener('input', function () {
        yes.disabled = input.value.trim() !== 'RESET';
      });
      yes.addEventListener('click', function () {
        var what = pending;
        pending = null;
        confirmBox.hidden = true;
        if (what === 'cards') {
          PGRE.store.resetFormulaCards();
          if (PGRE.refreshNavBadges) PGRE.refreshNavBadges();
          PGRE.toast('Formula cards reset to new.', 'info');
        } else if (what === 'all') {
          PGRE.store.reset();
          PGRE.applyTheme(PGRE.store.state.settings.theme);
          PGRE.applyPageWidth(PGRE.store.state.settings.pageWidth);
          PGRE.toast('Progress reset.', 'info');
          PGRE.route();
        }
      });
      input.focus();
    }
    var rc = document.getElementById('reset-cards-btn');
    if (rc) rc.addEventListener('click', function () { askReset('cards'); });
    var ra = document.getElementById('reset-all-btn');
    if (ra) ra.addEventListener('click', function () { askReset('all'); });
  }

  return {
    render: function () {
      // The toc chips jump to the section cards below.
      return '<h1 class="h1 sm">Settings</h1>' +
        '<p class="lead">Studio-wide choices. The exam date lives in Physics › Exam archive, as text.</p>' +
        '<div class="chip-row" style="margin:14px 0">' +
          '<button type="button" class="focus-chip" data-setgoto="set-appearance">Appearance</button>' +
          '<button type="button" class="focus-chip" data-setgoto="set-study">Study</button>' +
          '<button type="button" class="focus-chip" data-setgoto="set-other-apps">Other apps</button>' +
          '<button type="button" class="focus-chip" data-setgoto="set-data">Data</button>' +
        '</div>' +
        appearanceHTML() + studyHTML() + otherAppsHTML() + dataHTML();
    },
    mount: function () {
      document.querySelectorAll('[data-setgoto]').forEach(function (a) {
        a.addEventListener('click', function () {
          var el = document.getElementById(a.getAttribute('data-setgoto'));
          if (el) el.scrollIntoView({ block: 'start' });
        });
      });
      // Connection state for the "Other apps" card — the shared fetch
      // resolves 'off' when the bridge does not answer; the card then shows
      // "Not connected" above the setup steps.
      if (PGRE.studySources && PGRE.studySources.load) {
        PGRE.studySources.load().then(paintOtherApps);
      }
      wireAppearance();
      wireStudy();
      wireData();
    }
  };
})();
