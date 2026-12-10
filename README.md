# RustyLogExplorer

A Windows x64 desktop viewer for RC flight telemetry, built with Rust, Tauri and MapLibre. Browse aircraft recordings, compare telemetry channels and replay recorded GPS paths.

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

Use **Open log** to choose a local UTF-8 ETHOS/OpenTX CSV or text LOG recording. **Overlay** shows the selected channels together. Channels with the same trailing parenthesized unit and compatible ranges share a Y axis. **Edit groups** lets you choose channels separately from their visibility checkboxes, put them on one axis with **Group**, force independent axes with **Ungroup**, or restore automatic grouping with **Reset**. Choose **Tracks** for one panel per channel. Hover for the recorded sample, click to pin, and use the arrow keys to step through source rows. Drag a shallow box to zoom time while keeping the current Y scales. Drag a taller box to zoom time and values together, or a narrow vertical box to zoom only the value scales. Shift-drag pans time. **Reset view** restores the full recording and automatic Y ranges.

`fixtures/midnight.csv` has duplicate sensor names and a missing value. `fixtures/grouping.csv` has two temperatures, cell and pack voltage, and two currents.

### Browse, compare and replay

- In **Library**, choose **Open library**, expand an aircraft, then open a recording. The table shows recording counts, latest modification time and size. It starts sorted by latest modification. Select a column heading to change the sort.
- In **Telemetry**, choose **Load Compare** to overlay matching channels. **Absolute** aligns full timestamps, including the date. **Relative** aligns the starts of the two recordings. The cursor reports the primary reading minus the nearest comparison reading. With timed recordings, a cursor outside the comparison interval has no counterpart.
- Open **Flight Map** with a GPS recording loaded. Zoom the telemetry chart to limit the replay interval. Choose a sensor to color the path, scrub or play the recording, switch camera presets, or use the measurement tool to add ground points. Select **Offline grid** to view the track without requesting map tiles.
- In **Library**, choose **Import Sloppy database** and select the old `state.sqlite3` (normally in `%APPDATA%\SloppyLogExplorer`). Rusty copies site names, notes and remembered review decisions into its own app data. Repeat imports keep already-saved entries. Site maps use imported site metadata. Flight Logs uses imported review decisions when the output folder matches the one in Sloppy.

### Site heatmaps and reception history

Opening a library starts the site index in the background. **Site maps** includes loose CSV, text LOG and Spektrum TLM recordings, plus supported members inside ZIP archives. Refresh after changing the library. Indexed sites retain their names, notes and history grid origins across refreshes.

- **Combined heatmap.** Choose a site, date range, channel and 2 m or 5 m grid, then choose **Generate Heatmap**. Each recording contributes one median per occupied cell. Choose a reference channel for ratio, difference or dB power correction. The 3D view groups readings into height bands using GPS or barometric altitude.
- **Reception history.** Choose an aircraft, radio link or channel, step through days or months, and pin a cell to inspect subsequent visits. Carry history forward with the selected half-life. Switch to the offline grid to inspect measurements without downloading tiles.
- The 1×/5× height control changes how tall the cubes appear. It preserves the recorded units and the membership of each band.

The viewer remembers explicit channel selections locally. When a new file contains any of those labels, it plots the matches. Otherwise it suggests up to five channels using the same priorities as SloppyLogExplorer. Suggestions leave the saved choices intact until you change them.

### Aircraft logbooks and non-flight archives

- Open a library, then choose **Flight Logs**. Select aircraft and choose **Review flights**. The review shows which recording it is analyzing. **Cancel review** keeps the last completed review and any draft pilot notes. Resolve uncertain candidates before saving. A reviewed append keeps the existing table, rows and pilot notes. Use **Choose output folder** to work with maintained Sloppy Markdown logs.
- Open a maintained logbook to edit pilot notes, export its current columns and rows to CSV, or reopen a flight in its detected telemetry interval. If more than one source matches, choose the recording to open.
- Use **Review rebuild** to review a regenerated table, new metric columns, removed rows and unmatched notes. Approve the rebuild separately. Configure per-aircraft metrics under **Telemetry settings**.
- Open **Archive non-flight logs** after reviewing flights. Eligible ground recordings appear checked. Recordings reached through junctions or symbolic links are listed as exclusions and stay in place. Uncheck files to keep, then confirm **Archive checked logs**. Moved files retain their relative folders under `non-flight telemetry` in the library.

### Voice packs

Open **Voice Pack** to load or create a two-column CSV of spoken prompts and WAV filenames. Edit either field and select a column heading to sort. **Save CSV** and **Generate WAV Files** use the completed rows in the displayed order. Draft rows stay visible and can be completed later.

Choose an output folder to generate local Windows speech with the default desktop voice. A missing `.wav` extension is added. Rusty validates all names and renders the pack to staging files before replacing existing voice files.

## Test and package

```powershell
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
npm test
npm run tauri -- build --ci --bundles nsis -- --locked
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol
```

The NSIS installer is under `src-tauri/target/release/bundle/nsis/`. The same release build produces `src-tauri/target/release/rusty-log-explorer.exe`. Windows CI builds both and saves them as a workflow artifact. [Windows workflow](.github/workflows/windows.yml)

### Packaged acceptance checks

The [performance checks](tools/qa/m6-performance.md) explain how to select a verified Windows build for paired library, dense-log, installed-size and 3D heatmap benchmarks.

Run the matched SloppyLogExplorer and RustyLogExplorer cases from the [milestone acceptance procedure](ROADMAP.md#like-for-like-milestone-acceptance). Record both builds and outcomes. Refer conflicting evidence or ambiguous expectations to the user before judging the case.

The [browse, compare and replay checks](tools/qa/milestone-2.md) describe the 605-recording library, the reference capture and the isolated Windows package run. The feet-labeled fixture checks that changing vertical exaggeration changes the 3D path height while preserving the original sensor readout.

The [site-map checks](tools/qa/m3-acceptance.md) generate a mixed loose-file and ZIP library, capture pinned Sloppy results, and repeat the queries and visible map actions in the Windows package. The acceptance job runs the two applications sequentially and records index and generation timings separately from tile loading.

The [voice-pack checks](tools/qa/m5-acceptance.md) compare the CSV editor and Windows speech output with the pinned reference using synthetic prompts. Both apps write to disposable folders, and the packaged check records the WAVs without playing them.

For a repeatable reference baseline, run `tools/qa/sloppy-m1-reference.py <SloppyLogExplorer-checkout> --dense <generated-dense.csv>` using that checkout’s Python environment. To measure zoom behavior, run `tools/qa/sloppy-m1-box-zoom.py <SloppyLogExplorer-checkout>` in the same environment. These helpers use the shared fixtures and disposable reference app state. They report the reference revision, chart behavior and measured bounds. Attach the paired observations from the packaged Rust app to the milestone issue.

The Windows **Packaged chart comparison** job launches the executable extracted from the NSIS installer on an isolated runner. It exercises the file picker and grouping controls against the recorded [Sloppy reference observations](tools/qa/sloppy-m1-reference.json). The workflow uploads its comparison evidence. Refresh the reference file by running the reference helper and reviewing any changed expectation before replacing it.

1. Open `fixtures/midnight.csv` via the native picker. Inspect both voltage channels. The second sample is 1.5 s, 16.7 V and 11.3 V, with missing current. The next sample is 2 s, 16.6 V and 11.2 V.
2. Generate a larger fixture at a new path with `node tools/make-qa-log.mjs dense.csv`. Inspect zero-based rows 12001, 12002 and 12003 for a 4.2 V dip, a missing voltage reading and a 130 A current spike. Supply a larger row count as the second argument for repeatable timing runs.
3. Run the packaged executable with the `--map-diagnostics` option. Open **Map check**, play the elevated sensor-colored path, and rotate or pitch the map to pick each of the two vertically stacked reception cells. Switch basemaps and confirm the camera and overlays persist. Warm the synthetic imagery tile, enable offline mode, restart the app and return to the map. Verify a persistent cache hit with zero provider requests.
4. Time opening a recording through its first inspectable chart. For pan and zoom record the revision, release profile, viewport, channels, row count and method. Browser animation callback intervals are a proxy for presented frames. Report measurements and limitations with the milestone issue.
5. Open `fixtures/grouping.csv` in both apps and select all six sensors. Confirm two shared Y axes (temperature and current) and independent cell/pack voltage axes. Manually group pack voltage and motor current, ungroup motor current, then reset. Compare axis membership, scale and each sensor's reading at 1.5 s throughout. Check another filename with the same headers for session override behavior.
6. On those same four axes, compare a shallow horizontal drag, a taller rectangle in both directions, and a vertical drag. Check the time scale and each value scale against its previous range. Verify a shallow drag after a taller box keeps the narrowed value ranges, and **Reset view** restores every scale.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE) and [third-party notices](NOTICE.md).
