# Attribution and third-party notices

RustyLogExplorer is licensed under GPL-3.0-or-later. It is a Rust rewrite of [SloppyLogExplorer](https://github.com/doppleganger53/SloppyLogExplorer), also licensed under GPL-3.0-or-later. SloppyLogExplorer credits BladeScraper-Designs' [Ethos_LogView](https://github.com/doppleganger53/Ethos_LogView/tree/449030c42d9b5bf3189eb12983cc19dabc272c82), GPLv3, for the original parsing and plotting direction. See [upstream notices](https://github.com/doppleganger53/SloppyLogExplorer/blob/ba1659f4bf4568e3ec1cee118451005618ed55dc/NOTICE.md).

The Rust reader and fixture checks follow reference behavior at `ba1659f4bf4568e3ec1cee118451005618ed55dc`. Telemetry Y-axis grouping, the box-zoom gesture and preferred channel selection adapt the rules from `sloppy_log_explorer/plotting.py`, `sloppy_log_explorer/main_window.py` and `sloppy_log_explorer/analysis.py` in that revision under GPL-3.0-or-later. The map check adapts elevated Mercator flight-path rendering and the IndexedDB imagery-protocol design from `sloppy_log_explorer/gps_map_renderer.py` and `sloppy_log_explorer/imagery_tiles.py` at `f6e0f0f5a1a7cb477f4464cac534fa49d49b9808` (same source tree). Its track, cells and local raster tile are synthetic.

The library, comparison and Flight Map workflows follow or adapt SloppyLogExplorer's `library.py`, `analysis.py`, `parser.py`, `plotting.py`, `gps_map_renderer.py`, `gps_measurement.py` and `map_basemaps.py` at the same pinned revision under GPL-3.0-or-later. The legacy importer uses rusqlite with bundled SQLite. See [rusqlite's MIT license](licenses/rusqlite.txt).

The site heatmaps and reception history adapt SloppyLogExplorer's `reception_map_renderer.py`, `assets/history-model.js`, `assets/history-viewer.html`, and `assets/reception-cubes.js` at `ba1659f4bf4568e3ec1cee118451005618ed55dc` under GPL-3.0-or-later. The index, TLM pairing and aggregation follow `history_sources.py`, `spektrum_history.py`, `storage.py`, `reception.py`, `heatmap_cubes.py`, and `history_cells.py` in that revision. ZIP reading uses [rc-zip-sync and rc-zip](licenses/rc-zip.txt) by Amos Wenger. ZIP central-directory dates use [rawzip](licenses/rawzip.txt) and duplicate detection uses [RustCrypto SHA-2](licenses/sha2.txt).

Aircraft logbook detection, persistence and archiving adapt SloppyLogExplorer's `_flight_log_engine.py` and `flight_logs.py` at `ba1659f4bf4568e3ec1cee118451005618ed55dc` under GPL-3.0-or-later. The legacy review identity uses Unicode case folding from [caseless](https://github.com/unicode-rs/rust-caseless) (MIT).

The voice-pack CSV and editor follow SloppyLogExplorer's `voice.py` and `main_window.py` at `ba1659f4bf4568e3ec1cee118451005618ed55dc` under GPL-3.0-or-later. On Windows, speech generation uses SAPI through the [windows](https://github.com/microsoft/windows-rs) crate (MIT or Apache-2.0). Hound checks rendered WAV data ([Apache-2.0 license](licenses/hound.txt)). [tempfile](https://github.com/Stebalien/tempfile) stages the files before publication (MIT or Apache-2.0).

Model Explorer incorporates the `ethos-model` decoder, its tests, the optional `ethos-model-validation` crate, synthetic fixtures, simulator tooling and format evidence from ETHOS Model Inspector at revision `8272e8129a6848305845c37584cde3f63ed8ac7e`. The imported material is GPL-3.0-only. [Pinned source](https://github.com/doppleganger53/sloppy-ethos/tree/8272e8129a6848305845c37584cde3f63ed8ac7e/model-inspector)

The decoder links into the desktop application. The combined executable is distributed under GPL-3.0-only and both desktop distributions include this notice and the license text. RustyLogExplorer's own source is GPL-3.0-or-later. Backup archive handling uses `zip` (MIT) and `typed-path` (MIT or Apache-2.0). [GPL version 3](LICENSE) · [zip](licenses/zip.txt) · [typed-path](licenses/typed-path.txt)

The distributed viewer includes [MapLibre GL JS](https://github.com/maplibre/maplibre-gl-js) (BSD-3-Clause), [uPlot](https://github.com/leeoniya/uPlot) (MIT), and [Tauri](https://github.com/tauri-apps/tauri) (MIT or Apache-2.0). See the accompanying `licenses/` files for notices. Resolved dependency versions are in `package-lock.json` and `src-tauri/Cargo.lock`.

## Windows x64 and macOS on Apple silicon

Both distributions include the same notice files. For macOS, read the [Apple silicon supplement](licenses/macOS.txt) with the [base inventory](licenses/third-party.txt). The supplement lists Windows entries to exclude and gives the additional Mac crates and their MIT notices. Both platforms use the same JavaScript bundle dependencies and bundled SQLite.

The [third-party inventory and full notices](licenses/third-party.txt) list the Windows runtime crates, native components and JavaScript packages, including code embedded by MapLibre. Match each package to its numbered license texts and attributions. The inventory includes dependencies that the linker may remove. Build-only tools and procedural macros are excluded.

Serde credits Erick Tryzelaar and David Tolnay. The Serde and serde_json MIT texts are reproduced as supplied. Tao credits the Tauri Programme within The Commons Conservancy and the winit contributors. The WebView2 Rust bindings and Microsoft's static loader have separate notices. SQLite is in the public domain.

The unmodified option-ext 0.2.0 source is available under MPL 2.0 from [crates.io](https://static.crates.io/crates/option-ext/option-ext-0.2.0.crate). Its license is included in the inventory.
