# Attribution and third-party notices

RustyLogExplorer is licensed under GPL-3.0-or-later. It is a Rust rewrite of [SloppyLogExplorer](https://github.com/doppleganger53/SloppyLogExplorer), also licensed under GPL-3.0-or-later. SloppyLogExplorer credits [Ethos_LogView](https://github.com/BladeScraper-Designs/Ethos_LogView), GPLv3, for the original parsing and plotting direction. See [upstream notices](https://github.com/doppleganger53/SloppyLogExplorer/blob/ba1659f4bf4568e3ec1cee118451005618ed55dc/NOTICE.md).

The Rust reader and fixture checks follow reference behavior at `ba1659f4bf4568e3ec1cee118451005618ed55dc`. The map check adapts elevated Mercator flight-path rendering and the IndexedDB imagery-protocol design from `sloppy_log_explorer/gps_map_renderer.py` and `sloppy_log_explorer/imagery_tiles.py` at `f6e0f0f5a1a7cb477f4464cac534fa49d49b9808` (same source tree). Its track, cells and local raster tile are synthetic.

The distributed viewer includes [MapLibre GL JS](https://github.com/maplibre/maplibre-gl-js) (BSD-3-Clause), [uPlot](https://github.com/leeoniya/uPlot) (MIT), and [Tauri](https://github.com/tauri-apps/tauri) (MIT or Apache-2.0). See the accompanying `licenses/` files for notices. Resolved dependency versions are in `package-lock.json` and `src-tauri/Cargo.lock`.
