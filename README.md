# RustyLogExplorer

A Windows x64 desktop viewer for RC flight telemetry, built with Rust, Tauri and MapLibre. The first milestone opens ETHOS/OpenTX CSV and text log recordings so a pilot can select sensors and inspect recorded samples.

[Roadmap and all six milestones](ROADMAP.md) · [Open milestone issues](https://github.com/doppleganger53/RustyLogExplorer/issues?q=is%3Aissue+is%3Aopen+Milestone+in%3Atitle) · [Contributor and agent workflow](AGENTS.md)

## Run on Windows x64

To try a built copy, open a [successful Windows build on main](https://github.com/doppleganger53/RustyLogExplorer/actions/workflows/windows.yml?query=branch%3Amain). Download and extract the `RustyLogExplorer-Windows-x64` artifact. Run the executable directly or use the installer in `bundle/nsis/`. Both use the shared Windows WebView2 runtime.

### Build from source

Install Node.js 22.12 or newer with npm, stable Rust for `x86_64-pc-windows-msvc`, Microsoft C++ Build Tools with the Desktop development with C++ workload, and the Evergreen WebView2 runtime. Most current Windows installations already have WebView2. [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows)

From the repository root:

```powershell
npm ci
npm run tauri -- dev
```

Use **Open log** to choose a local UTF-8 ETHOS/OpenTX CSV or text LOG recording. Select channels to plot on synchronized tracks. Hover for the recorded sample, click to pin, and use the arrow keys to step through source rows. Drag across a range to zoom or Shift-drag to pan. `fixtures/midnight.csv` is a small synthetic recording with duplicate sensor names and a missing value. The separate map check uses controlled fixture data; real-flight map replay is tracked in [milestone 2](https://github.com/doppleganger53/RustyLogExplorer/issues/2).

## Test and package

```powershell
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build --ci --bundles nsis -- --locked
```

The NSIS installer is under `src-tauri/target/release/bundle/nsis/`. The same release build produces `src-tauri/target/release/rusty-log-explorer.exe`. Windows CI builds both and saves them as a workflow artifact. [Windows workflow](.github/workflows/windows.yml)

### Packaged acceptance checks

1. Open `fixtures/midnight.csv` via the native picker. Inspect both voltage channels. The second sample is 1.5 s, 16.7 V and 11.3 V, with missing current. The next sample is 2 s, 16.6 V and 11.2 V.
2. Generate a larger fixture at a new path with `node tools/make-qa-log.mjs dense.csv`. Inspect zero-based rows 12001, 12002 and 12003 for a 4.2 V dip, a missing voltage reading and a 130 A current spike. Supply a larger row count as the second argument for repeatable timing runs.
3. Open the map check, play the elevated sensor-colored path, and rotate or pitch the map to pick each of the two vertically stacked reception cells. Switch basemaps and confirm the camera and overlays persist. Warm the synthetic imagery tile, enable offline mode, restart the app and return to the map. Verify a persistent cache hit with zero provider requests.
4. Time opening a recording through its first inspectable chart. For pan and zoom record the revision, release profile, viewport, channels, row count and method. Browser animation callback intervals are a proxy for presented frames. Report measurements and limitations with the milestone issue.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE) and [third-party notices](NOTICE.md).
