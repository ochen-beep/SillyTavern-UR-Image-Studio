# Changelog

Notable changes to UR Image Studio. Versions follow `manifest.json` /
`package.json`. The 0.9.x line was never tagged; its detailed history lives
in the git log.

## [Unreleased]

### Changed
- Gallery shards now hold 50 cards (about 250 KB) instead of 250, and
  shards written by older builds are repacked once at startup: changing one
  card uploads a small shard instead of the whole ~1.45 MB index.
- Storage now requires SillyTavern 1.20 or newer (declared via
  `minimum_client_version`): stores discover their files through the
  `/api/files/list` route instead of maintaining a manifest. Deletions are
  recorded as tombstones, so a record deleted in one tab no longer
  resurrects in another.
- The Stage 1 context budget field moved from the Generate tab (Advanced) to
  Settings → Behavior: a global Stage 1 concern, not a per-post generation
  parameter. Same field id and clamping contract; the context-block toggles
  stay on the Generate tab.
- Reference pool tiles (uris-pool-grid) share one 96px minimum everywhere
  (tab, mobile grid, picker dialogs); tiles no longer shrink when the window
  widens (auto-fill packed an extra column before).
- Folder long-press/context menu: the «Правка…» item works on mobile too —
  it renames via an input modal instead of the desktop-only inline editor.

### Added
- Seed as a first-class generation parameter: «Seed» field in Дополнительно
  (empty = random, 0 is a valid seed), persisted per chat or globally, carried
  through drafts, queue dedup fingerprint, PNG sidecar and the bridge API
  (`URIS.generate({ seed })`, garbage is a loud INVALID_PARAMS). The field is
  shown only for model/provider combinations that accept a seed (manifest
  first, then provider contract).
- Visual aspect ratio picker: tile grid with mini proportion previews under a
  trigger, per-model aspect/size filtering by manifest and family tables,
  square-first canonical order.
- OpenRouter probe reads the dedicated image catalog
  (`/api/v1/images/models`, 69 models) with per-model manifests; seed/size
  travel on the wire only when the manifest declares them.
- Pollinations: seed (request and extraBody) and the documented 360p/4k
  resolution tiers.
- GPT-image resolution tiers on manifest-less gateways: 1K/2K/4K arithmetic
  (verified live: 2048x1152, 3840x2160, 1216x2160 exact on elysium/DDT).
- `complexity` extraBody opt-in for gpt-image-2.6 connections.
- Seed determinism verified live on pollinations: same seed+prompt returns
  byte-identical images.

### Fixed
- A page reload landing inside the connection-card save debounce (400 ms) no
  longer loses the typed API key: the field commit saves immediately and a
  sync localStorage stash survives unload, restored on the next form render.
- Seed 0 no longer collapses to "random" when saved as a generation default.
- The params row (Размер/Quality/Seed) renders at one height/width/font.

## [0.10.0] — 2026-11-29

### Added
- Data Maid shield: URIS-owned store files and binaries are registered with
  ST's attachment registry so the maid's file scan stops listing them.
- One-time background migration: legacy reference/thumbnail binaries in
  user/images are copied to protected user/files storage; originals stay
  until the orphan sweep removes them.
- Generation metadata is embedded into result PNGs (iTXt sidecar); the
  gallery can restore cards from embedded signatures («Восстановить
  карточки»).
- Backup format v10: gallery cards travel with the backup
  (merge/replace/rollback).
- Folder-first gallery view: the character folder is the source of truth,
  cards are metadata.
- Post carousel: paid cards attach to the originating post; inline shells
  render as a single post plate with a cover carousel and origin retry.
- Launcher: story items with identity guard and forced reruns, hold and
  right-click action menus.
- Chat references can be pinned to every generation; request bodies are
  fitted per provider with a learned 413 budget.
- Reference storage v4: suitable sources pass through byte-identical
  (≤2048px, ≤8 MB), others re-encode at 2048px/JPEG 0.95; aggregate
  reference budget 50→128 MB.
- Templates import/export via text files and zip.
- Settings: per-chat picture display controls.
- Bridge: the auto-refs resolver persists and is on by default.
- Settings → «Ничьи файлы»: orphan sweep over URIS_Refs/URIS_Thumbs with a
  report list and a confirmed batch delete.
- `clean` lifecycle hook: extension removal wipes URIS-owned server data
  after an explicit confirmation.
- CI: GitHub Actions runs the suite on Node 22/24; this CHANGELOG.
- Ingest thumbnails: pool tiles and the picker decode a 512px webp instead
  of the full edge-1024 image; old records fall back automatically.

### Fixed
- Queue row retry («Повторить») runs the same duplicate-run guard as the
  manual submit: a double click or a retry with the auto-retry copy queued
  can no longer pay twice for one image.
- Stop holds the automation slot: a parked payload no longer drains after
  the Stop button; a new real trigger works as before.
- A second browser tab no longer binds automation or the inline scanner —
  paid pipelines used to run once per tab; the done-fingerprint is re-read
  between the paid stages as well.
- The first automation after page load captures the chat config at trigger
  time, not after the cold pipeline import (no more wrong-chat config).
- Sharded stores: the unload flush counts failed shard sends and suppresses
  the manifest; a manifest naming a missing shard rebuilds from the scan
  instead of bricking the session readonly.
- file-store re-reads a corrupt document and parks its text in a `.corrupt`
  side file before repairing — a transient truncation no longer erases
  templates and presets silently.
- openai-images: a 5xx on the JSON leg stops the dialect chain — no paid
  img2img leg on an ambiguous outcome.
- References: a pool tile whose file vanished (e.g. ST's Data Maid cleanup)
  shows a «Файл потерян» badge; generation fails with a typed error naming
  the exact card.
- Secrets (query-string keys, Bearer headers, userinfo, extraBody key
  fields) are scrubbed at the log-buffer, netdump and backup boundaries.
- Transport failures name the endpoint they hit (method + origin/path, no
  query).
- A failed store write throttles its repeated warn alongside the toast —
  the diagnostic log ring no longer floods on a dead server.

### Changed
- settings.json shed ~30%: the shield registry stores bare urls (no dead
  name field) and no longer tracks user/images entries ST never read; the
  dead settings-blob templates copy is dropped after imports and on init.
- WARN/ERROR log lines live in their own ring — an INFO flood can no longer
  evict them from the diagnostic dump.
- Imported references carrying an external image URL lose it (the URL used
  to ride every tile's `<img src>` and the generation-time fetch).
- A manual submit confirms when the same post already has a generation in
  flight outside the queue.
- README capped at 80 lines; honest limitations (Data Maid, auto-retry,
  two-tab merge) moved to USER_GUIDE.md.
- `auto_update` stays off: updates land only when you press
  «Check for updates» / Update.

## [0.9.8] — 2026-10-30

### Added
- Automation rework: CHARACTER/USER_MESSAGE_RENDERED triggers with a one-slot
  coalescing queue (latest-wins parking) and auto-fingerprint skip on
  unchanged content.
- Stage 1 history depth as a compact 0-100 number field; new base-mode
  scene instruction (art director mode).
- Context menus for pool tiles and generation panel previews; resizable
  folder sidebar.

### Fixed
- Security hardening: crop dialog validates its image source at the sink via
  URL parse; bracket-level sanitize, crypto ids, prototype-pollution guard.
- Refs: importing refreshes the folder sidebar immediately; drag no longer
  triggers native text selection.

### Performance
- Startup: lazy tab modules and handler-only imports.
- Content-visibility on gallery cards and pool tiles; refs grid event
  delegation, search debounce, measured tile dimensions.

### Refactor
- References UI split into mobile stack, folder sidebar, pool picker and a
  shared editor body; CSS split into component sheets; settings panel
  extracted from the entry point.
