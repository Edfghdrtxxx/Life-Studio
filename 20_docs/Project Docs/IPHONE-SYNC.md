# Life Studio on iPhone with automatic sync: the contract

Code: `js/sync.js`, `js/sync-merge.js`, `sw.js`, `js/pwa.js`. Each has its own header comment.

## Architecture
1. The iPhone app is this same web app, added to the Home Screen from an https page (GitHub Pages, project path `/Life-Studio/`), working offline. The Mac keeps using the file:// page unchanged.
2. Devices sync through a PRIVATE GitHub repository used as a dumb versioned store ("hub"). Everything stored there is encrypted on the device (gzip, then AES-256-GCM; random 256-bit key, shared between the user's devices by a pairing code). GitHub sees only ciphertext.
3. Sync is inert unless configured. With no sync config the app must behave byte-for-byte as before (no network, no new keys in state).

## Hub protocol (GitHub REST, base URL configurable for tests via window.__LS_SYNC_API, which counts only with the host 127.0.0.1 or localhost)
- A version N is an ORPHAN commit (no parents) with one file `state.b64`, pointed to by ref `refs/heads/v/<N, zero-padded to 9>`.
- List: GET /repos/{o}/{r}/git/matching-refs/heads/v/ with `cache: 'no-store'` and If-None-Match (304 = nothing new). Latest = max N.
- Pull: GET /repos/{o}/{r}/contents/state.b64?ref=<commit sha>, Accept: application/vnd.github.raw+json.
- Push (compare-and-swap): POST git/blobs -> git/trees -> git/commits (parents: []) -> git/refs creating v/<N+1>. 201 = candidate accepted, then RE-LIST and require that our commit is the max version; otherwise treat as conflict. 422 = conflict: pull, merge, retry (bounded, with jitter).
- Never accept a max version lower than the highest version this device has seen (stale replica): wait and retry.
- Prune best effort: keep the newest 30 versions. Never prune when the re-list check failed.
- Throttle: push debounce 20 s after the last local change, at most one push per 60 s, immediate attempt on page hide. Pull on start, on visible, on online, and every 60 s while visible. Respect Retry-After and rate-limit headers. 401/403/404 stop automatic sync and show a plain message.
- The envelope (before encryption) is `{ v:1, gen, n, lastOps: {deviceId: opId}, state }`. AES-GCM additional data binds the string `life-studio-sync:v1:` + N so a ciphertext cannot be replayed under another version number. On decrypt failure or failed validation: change nothing locally, stop, plain error.

## Merge
- Cross-device merge is a THREE-WAY merge against `base` = what this device last agreed with the hub. The existing store._mergeFromDisk is for two tabs of one browser and must not decide these fields:
  - Counters add both sides' changes (local + remote - base): xp, questions.*.attempts/correct, topics.*, studyLog.*, timerStats.*, mistakes misses/solves, same-day `today` counters, reviewMonths.
  - settings: per key, the side that changed from base wins; both changed -> local wins.
  - plan, flags, achievements, migrations: per key three-way, deletions respected (achievements: earliest timestamp).
- Append-only logs union by identity; caps kept. cards / notes / userCards / bookmarks / cardNotes / formulaSuspended / formulaDay / formulaStudy / pin facts / reviewUndos / tombstones: the existing rules of _mergeFromDisk are right; reuse them.
- NEVER synced, always device-local: `timer`, `_rev`, `_epoch`, `_sync`, `lastFormulaReceipt`, settings.pageWidth, settings.sidebarFolded, settings.skyMotion, settings.recallSubject.
- `_rev` and `_epoch` NEVER decide anything across devices. Reason: an old store can have _epoch 0, while a fresh install bumps _epoch to 1 in load() (ankiReset2026 -> resetFormulaCards). Using _epoch across devices would replace real data with an empty app. `tools/test-sync-chrome.js` tests this case.
- `base`, hub version, generation, pending push live in `state._sync` INSIDE the state blob, so state and base reach disk in one write (a crash at any instant must not double-count). `base` holds only what the three-way rules need, not the whole state. `_sync` is stripped from exportJSON, the status payload, agent receipts, backups sent to the helper, and uploads. When two tabs merge (`store._mergeSyncedTab`), `_sync` takes the copy with the higher hub version, never "live wins".
- Lost push response: before the branch is created, `_sync.pending` (push id `op`, version, base, upload) is saved; the envelope carries lastOps[deviceId] = op. On the next pull, if the hub holds that op, pending.base becomes base.
- Only one tab syncs at a time (Web Locks where they work on file://, else a localStorage lease with expiry).
- JOIN rule: a device that has never synced pulls first. Hub empty -> it may seed the hub. Hub not empty -> the user chooses in plain words: "Use the synced data on this device" (local copy saved first as a safety copy, then replaced; the default on an empty device) or "Combine both". It can never push before this.
- WIPE rule: after reset / restore / importJSON on a paired device, sync PAUSES and Settings asks: "Use this device's data everywhere" (new gen) or "Get the synced data back". A device that sees a newer gen stores a safety copy first, then adopts wholesale. Safety copies live in IndexedDB `life-studio-sync`, newest 3, restorable from Settings.
- Convergence: after both devices sync with no new local edits, a further round makes ZERO hub writes, and the synced parts of both states are deep-equal.
- Validate the remote state like importJSON (shape, types, size cap 20 MB unpacked), reject `__proto__` / `constructor` / `prototype` keys at any depth, never use user-controlled keys on objects with a prototype.

## Secrets
localStorage `life-studio-sync-config-v1` holds only which repository this device uses (owner, repo, device id) and no secret, because every page of one github.io account shares that localStorage. The data key and the access key are in IndexedDB `life-studio-sync`, never as plain text: the data key as a CryptoKey (only the device that started the sync may export it, for the pairing code), the access key encrypted with a key stored beside it. IndexedDB has the same scope as localStorage, so this does not stop a script of the same origin: it can decrypt the access key, use the data key, and on the first device export it. Neither is ever in `state`, exports, logs, toasts, console, URLs or the status payload. Pairing is a text code pasted INSIDE the installed app (the Home Screen app does not share storage with Safari), never a URL. The token travels only in the Authorization header to the API origin.

## iPhone layer
- manifest.webmanifest with relative start_url / scope, apple-touch-icon, sw.js at the root, js/pwa.js registers it only on https: (or localhost / 127.0.0.1). Never on file://.
- Service worker: handles same-origin GET only. Never touches api.github.com. The app shell works offline after first load. A new deploy must never mix old and new files (versioned cache, atomic switch); a broken update must not brick the app.
- Book/exam content is NOT on the public site. `tools/build-content-pack.js` makes one local file (gitignored output) from content/bank, book-assets, ets-assets and untracked card images. On the phone the Library page imports that file into Cache Storage and the service worker serves `content/...` requests from it. Without a pack the app must run normally with public cards only. Reject packs with paths outside `content/`.
- localStorage on iOS is about 5 MB per origin (UTF-16: about 2.6 million characters). The layer stores files in Cache Storage, not there.
