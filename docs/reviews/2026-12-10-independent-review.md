# Independent project review — December 10, 2026

The original review begins below. Repository links have been made relative. Its line references describe the reviewed snapshot and may drift. The review's recommendations are historical. [Milestone 6](https://github.com/doppleganger53/RustyLogExplorer/issues/6) records the current scope and evidence.

## Validation notes

- Flight Logs and Telemetry share the CSV table opener. Their encoding, header naming and timestamp handling differ. Validate the resulting Open source workflow with synthetic files before changing parser behavior.
- Aircraft inference precedence differs by view. Confirm the intended grouping against Sloppy and existing logbooks. Preserve the archive move guard when testing junction-hosted recordings.
- OpenStreetMap bypasses the app's imagery cache. Verify the packaged client's request headers and HTTP cache behavior. The public tile service restricts offline use. [OSM Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/)
- The pinned rusqlite version configures a five-second busy timeout on connection open. A missing explicit setting does not establish an immediate lock failure. [rusqlite 0.43.0 source](https://github.com/rusqlite/rusqlite/blob/v0.43.0/src/inner_connection.rs)
- Site scans and queries already support cancellation. Flight review and voice generation have busy feedback. They lack per-file progress and cancellation.
- ZIP/TLM support limited to site workflows is documented. Voice CSV sorting matched the accepted reference workflow. The measured Milestone 6 cases did not establish a repeatable production bottleneck.

## Original review

### Executive Summary

**RustyLogExplorer** is a well-engineered desktop port with a clear high-level split: Rust owns file I/O, source-row identity, site clustering, flight classification, and atomic file replacement, while a lightweight vanilla TypeScript frontend drives `uPlot` and `MapLibre GL JS` without framework bloat. Particularly strong patterns include:
- **Defensive filesystem publication & rollback**: Staging files, SHA-256 TOCTOU checks, `MoveFileExW` without overwrite, and Windows handle locks in [logbook.rs](../../src-tauri/src/logbook.rs#L636-L695), [flight_archive.rs](../../src-tauri/src/flight_archive.rs#L155-L223), and [voice_synthesis.rs](../../src-tauri/src/voice_synthesis.rs#L165-L259).
- **Stale-request cancellation**: Monotonic generation/revision counters across [main.rs](../../src-tauri/src/main.rs#L24-L103), [sites.rs](../../src-tauri/src/sites.rs#L18-L31), and frontend views prevent out-of-order async UI corruption.
- **End-to-end parity verification**: Automated packaged-app acceptance comparisons against `SloppyLogExplorer` in [windows.yml](../../.github/workflows/windows.yml).

At the same time, several substantive concerns in **architecture**, **feature design**, and **implementation patterns** stand out—especially entering **Milestone 6 (Performance tuning)** and long-term maintenance.

---

### 1. Architecture Concerns

#### A. Divergent Dual Parsers & Aircraft Naming Rules Across Subsystems
- **Two independent CSV/header/timestamp parsers**: [telemetry.rs](../../src-tauri/src/telemetry.rs#L96-L205) (`Recording::parse`) and [records.rs](../../src-tauri/src/flight_detection/records.rs#L221-L293) (`flight_detection::records::load`) duplicate table loading with subtle behavioral mismatches:
  - **UTF-8 strictness mismatch**: `Recording::open` ([telemetry.rs](../../src-tauri/src/telemetry.rs#L91)) uses `fs::read_to_string` (failing hard on any non-UTF-8 byte, such as a Latin-1 `0xB0` degree symbol in `Temp(°C)`), whereas `flight_detection` ([records.rs](../../src-tauri/src/flight_detection/records.rs#L227)) uses `String::from_utf8_lossy`. A flight can be detected, reviewed, and logged in **Flight Logs**, yet fail to open when clicking **Open source** into **Telemetry**.
  - **Header deduplication mismatch**: `unique_labels` ([telemetry.rs](../../src-tauri/src/telemetry.rs#L319-L339)) avoids colliding with pre-existing `.1` headers and preserves empty names, while `deduplicate_headers` ([records.rs](../../src-tauri/src/flight_detection/records.rs#L304-L327)) synthesizes `Unnamed: {index}` and can collide with literal suffixed column names.
  - **Timestamp grammar mismatch**: `flight_detection` ([records.rs](../../src-tauri/src/flight_detection/records.rs#L347-L428)) accepts compact ISO dates (`%Y%m%d`), ISO week dates, and comma-decimal fractional seconds (`12:00:00,500`), whereas [telemetry.rs](../../src-tauri/src/telemetry.rs#L558-L587) does not—causing a reopened flight to fall back to `SampleIndex`.
- **Conflicting aircraft inference precedence**:
  - `library::model_from_path` ([library.rs](../../src-tauri/src/library.rs#L186-L215), shared by **Library** and **Site maps**) prioritizes the **top-level subfolder** first, then falls back to a timestamped filename prefix.
  - `flight_detection::infer_aircraft` ([flight_detection.rs](../../src-tauri/src/flight_detection.rs#L91-L115), used by **Flight Logs**) prioritizes the **timestamped filename prefix** first, then falls back to the subfolder.
  - Files like `RadioLogs/Edge540-2026-03-01.csv` appear under aircraft `RadioLogs` in **Library** and **Site maps**, but under `Edge540` in **Flight Logs**.

#### B. Single-Threaded Re-Parsing, Zero Recording Cache, and In-Memory CSV Round-Trips
- **Sequential full-library disk & CPU passes**: Library indexing ([site_index.rs](../../src-tauri/src/site_index.rs#L189-L242)), heatmap/history aggregation ([site_aggregate.rs](../../src-tauri/src/site_aggregate.rs#L425-L498), [site_aggregate.rs](../../src-tauri/src/site_aggregate.rs#L819-L853)), flight log review ([flight_logs.rs](../../src-tauri/src/flight_logs.rs#L252-L265)), and logbook source lookup ([flight_logs.rs](../../src-tauri/src/flight_logs.rs#L684-L708)) all iterate files **serially on a single thread** without bounded worker parallelism (e.g., `rayon`).
- **No parsed data reuse across site queries**: `SiteSession` only caches one `serde_json::Value` result per `QueryKind` ([sites.rs](../../src-tauri/src/sites.rs#L18-L31)). Changing a date filter, switching channel/grid size, or toggling 2D -> 3D re-opens every matching loose file or ZIP archive, decompresses entries, and parses all columns of every recording (`Recording::parse` -> `SiteData::parse`) from scratch. Similarly, clicking **Open source** on a single logbook row re-runs full SHA-256 + flight detection across every file for that aircraft ([flight_logs.rs](../../src-tauri/src/flight_logs.rs#L694-L705)).
- **Serialize-to-CSV-then-reparse anti-pattern**: Both Spektrum binary decoding in [tlm.rs](../../src-tauri/src/site_index/tlm.rs#L49-L60) and sparse text probing in [sample.rs](../../src-tauri/src/site_index/sample.rs#L206-L277) format decoded values into `StringRecord`s, write them through `csv::WriterBuilder` into an in-memory UTF-8 CSV buffer, and immediately re-parse that CSV text through `SiteData::parse` -> `Recording::parse` (including scanning the buffer across 3 candidate delimiters in `detect_table` at [telemetry.rs](../../src-tauri/src/telemetry.rs#L287-L311)).

#### C. JSON IPC Payload Amplification & Untyped `serde_json::Value` Boundaries
- **Redundant timeline serialization on every channel toggle**: `plot_channels` ([telemetry.rs](../../src-tauri/src/telemetry.rs#L222-L238)) clones and JSON-encodes `x`, `clock_seconds`, `elapsed_seconds`, and `source_rows` (`(0..len).collect()`) every time the user checks or unchecks a channel—and again when `FlightMap` loads marker channels ([flight-map.ts](../../src/flight-map.ts#L457)). On a 100k-row flight, toggling one channel serializes hundreds of thousands of redundant JSON numbers across WebView2 IPC instead of transferring timeline vectors once per `open_log` (or using binary `tauri::ipc::Response` buffers).
- **Untyped JSON blobs in Site IPC**: Unlike `telemetry` and `flight_logs`, [sites.rs](../../src-tauri/src/sites.rs#L150-L260) and [site_aggregate.rs](../../src-tauri/src/site_aggregate.rs#L587-L639) construct untyped `serde_json::Value` trees with inconsistent casing (`snake_case` in `site_combined` vs. `camelCase` in `site_history`), and deep-clone the entire JSON value tree on cache store and cache hit just to set `payload["cacheHit"]` ([sites.rs](../../src-tauri/src/sites.rs#L185-L196)).

#### D. Fragmented SQLite Connection & Schema Lifecycle
- `rusty-state.sqlite3` is opened ad-hoc across [legacy.rs](../../src-tauri/src/legacy.rs#L143), [store.rs](../../src-tauri/src/site_index/store.rs#L26), and [flight_logs.rs](../../src-tauri/src/flight_logs.rs#L138):
  - `legacy::import` omits `busy_timeout` ([legacy.rs](../../src-tauri/src/legacy.rs#L143)), so running **Import Sloppy database** while a background `site_index` scan is committing its `IMMEDIATE` transaction can fail immediately with `SQLITE_BUSY`.
  - WAL mode (`PRAGMA journal_mode = WAL`) is not enabled, and schema DDL / `PRAGMA table_info` migrations are scattered across request handlers instead of a single startup migration gated by `PRAGMA user_version`.

---

### 2. Feature Design Concerns

- **Eager background site indexing on app startup**: Restoring `rusty-log-explorer.library-root` from `localStorage` on boot ([library.ts](../../src/library.ts#L219-L224) -> [main.ts](../../src/main.ts#L78-L81)) immediately triggers a full `site_index` scan (walking folders, reading ZIP directories, SHA-256 hashing same-size files, probing uncached logs) even when the user only opened the app to inspect one loose CSV or build a voice pack.
- **Missing progress feedback & cancellation on heavy tasks**: Long-running commands (`site_index`, `site_combined`, `flight_log_review`, `generate_voice_pack`) emit no progress events (`N of M files`), and neither `flight_log_review` ([flight_logs.rs](../../src-tauri/src/flight_logs.rs#L525-L545)) nor `generate_voice_pack` ([voice_pack.rs](../../src-tauri/src/voice_pack.rs#L39-L50)) supports cancellation.
- **Cross-view format asymmetry (`.tlm` and `.zip`)**: **Site maps** indexes `.zip` archives and Spektrum `.tlm` files ([source.rs](../../src-tauri/src/site_index/source.rs#L372-L380)), whereas **Library**, **Telemetry**, **Flight Map**, and **Flight Logs** only recognize loose `.csv` and `.log` files. Recordings visible in a site's history/heatmap cannot be opened in the chart or flight replay views.
- **Voice Pack editor UX pitfalls**:
  - **Destructive auto-sort on open**: [voice-pack.ts](../../src/voice-pack.ts#L66) initializes `sorting` to `{ key: "text", direction: "descending" }` and calls `sortRows()` immediately upon opening a CSV ([voice-pack.ts](../../src/voice-pack.ts#L177)), silently overwriting the CSV's original row order on the next save.
  - **No row deletion**: Rows added via **Add Item** or loaded from CSV have no delete control ([voice-pack.ts](../../src/voice-pack.ts#L103-L126)); users can only blank out fields to turn them into unsaved draft rows that remain in the table for the rest of the session.
  - **No voice/rate selection or audio preview**: Speech synthesis hardcodes the default Windows SAPI token at rate `+2`/`+3` ([sapi.rs](../../src-tauri/src/voice_synthesis/sapi.rs#L49-L66)).
- **QA fixture view in production navigation & uncached OSM tile usage**:
  - `Map check` (`#map-check` in [main.ts](../../src/main.ts#L23)) ships a Milestone 1 synthetic QA harness and bundled test JPEG directly in the production top navigation bar.
  - `https://tile.openstreetmap.org/{z}/{x}/{y}.png` ([flight-map-basemaps.ts](../../src/flight-map-basemaps.ts#L8)) bypasses the IndexedDB `flight-imagery://` cache used for NAIP/GIBS, risking OSM desktop tile-usage throttling and breaking offline viewing when the default OSM basemap is active.

---

### 3. Implementation Pattern Concerns

- **Canvas & WebGL interaction hotspots (Milestone 6)**:
  - **Per-segment Canvas2D strokes in Flight Map**: On every MapLibre camera move/zoom/pitch frame, [flight-map-layer.ts](../../src/flight-map-layer.ts#L115-L154) projects every GPS fix on the CPU and executes two separate `beginPath() / stroke()` calls per fix (ground shadow + air segment). Dense multi-hour GPS logs (20k–50k fixes) trigger tens of thousands of Canvas2D state changes per frame.
  - **Full `uPlot` teardown on view/group/compare changes**: `Viewer.renderChart` ([viewer.ts](../../src/viewer.ts#L654-L692)) destroys and recreates every `uPlot` instance, series statistics pass, and inspector DOM subtree when toggling `Overlay`/`Tracks`, editing groups, or switching `Absolute`/`Relative` comparison alignment. Additionally, when `<details data-axis-ranges>` is open, `onRangesChanged` rebuilds DOM nodes inside uPlot's `draw` hook on every pan/zoom frame ([telemetry-chart.ts](../../src/telemetry-chart.ts#L498), [viewer.ts](../../src/viewer.ts#L746-L761)).
  - **Linear `O(N_cubes)` 3D raycasting on `mousemove`**: While 2D picking uses a `WeakMap` spatial lookup (`groundIndex`), 3D hover picking in [reception-cubes.js](https://github.com/doppleganger53/RustyLogExplorer/blob/937585c165c57e3e43be46f95ea8b1c5097f298a/src/sites/reception-cubes.js#L420-L433) tests ray-AABB intersection against every cube in every active layer on every `mousemove` without `(x, y)` column indexing or frustum/grid traversal.
- **Unchecked JS modules + private MapLibre internals**:
  - [history-model.js](https://github.com/doppleganger53/RustyLogExplorer/blob/937585c165c57e3e43be46f95ea8b1c5097f298a/src/sites/history-model.js) (306 lines) and [reception-cubes.js](https://github.com/doppleganger53/RustyLogExplorer/blob/937585c165c57e3e43be46f95ea8b1c5097f298a/src/sites/reception-cubes.js) (473 lines) are plain JavaScript excluded from `tsc` checking (`checkJs` is off in [tsconfig.json](../../tsconfig.json)), relying on hand-written `.d.ts` files that can silently drift.
  - [sites/map.ts](../../src/sites/map.ts#L182) reads private MapLibre internals (`this.map.style?.tileManagers?.[id]?.getRenderableIds()`), which is brittle across minor `maplibre-gl` upgrades, and [sites-view.ts](../../src/sites-view.ts#L595) unconditionally exposes `window.__rustySitesQa` in release builds.
- **Junction traversal vs. archive validation mismatch**:
  - [library.rs](../../src-tauri/src/library.rs#L61-L65) explicitly follows Windows directory junctions (`follow_junction`), so junction-mounted recordings are scanned into **Flight Logs** reviews. However, [flight_archive.rs](../../src-tauri/src/flight_archive.rs#L330-L357) (`plain_directories`) checks `fs::symlink_metadata(directory)?.is_dir()`, which evaluates to `false` on Windows reparse points/junctions—silently disqualifying junction-hosted ground logs in `flight_archive::eligible` ([flight_archive.rs](../../src-tauri/src/flight_archive.rs#L59)).
- **Test & CI maintainability**:
  - `npm test` in [package.json](../../package.json#L13) hardcodes 5 specific `.test.mjs` filenames (new test files won't run automatically), leaving `sites/`, `flight-logs.ts`, `library.ts`, and `voice-pack.ts` covered only by heavyweight Windows GUI jobs in [windows.yml](../../.github/workflows/windows.yml#L131-L244) that repeatedly install uncached `PyQt6`/`pandas`/`numpy` wheels.

---

### Recommended Priorities

1. **Immediate / Milestone 6 (Performance)**
   - Construct `SiteData` directly in `tlm.rs` and `sample.rs` instead of round-tripping through CSV serialization/re-parsing, and parallelize per-file library/site/flight-detection work across a bounded thread pool.
   - Cache compact per-recording site columns/fixes (or decoupling timeline arrays from `plot_channels` / binary IPC responses) so channel toggles and 2D/3D heatmap queries avoid redundant disk reads and large JSON array transfers.
   - Batch same-color segments (or move path rendering to a WebGL custom layer) in [flight-map-layer.ts](../../src/flight-map-layer.ts) and index 3D cubes by `(x, y)` column in [reception-cubes.js](https://github.com/doppleganger53/RustyLogExplorer/blob/937585c165c57e3e43be46f95ea8b1c5097f298a/src/sites/reception-cubes.js).
2. **Short-Term Correctness & Architecture Cleanup**
   - Unify CSV decoding, UTF-8 lossy fallback, timestamp parsing, and aircraft-name inference rules (or explicitly document where SloppyLogExplorer parity requires divergent behavior).
   - Centralize SQLite connection setup (`busy_timeout`, `WAL`, `PRAGMA user_version` migrations) and replace `serde_json::Value` returns in `sites.rs` / `site_aggregate.rs` with typed `Serialize` structs.
   - Convert `history-model.js` and `reception-cubes.js` to checked TypeScript, gate `Map check` / `window.__rustySitesQa` behind a dev/QA flag if acceptable under your acceptance workflow, and switch `npm test` to a test glob.
