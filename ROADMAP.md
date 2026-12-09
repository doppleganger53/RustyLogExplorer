# RustyLogExplorer roadmap

Build a Windows x64 Rust desktop app that lets pilots inspect their telemetry, review flights and generate voice packs. Match the selected SloppyLogExplorer workflows first. Improve performance before reducing installed size and keep the desktop interface modern and maintainable.

GitHub issues carry the current status, verification and next task for each milestone. The README and [agent instructions](AGENTS.md) explain how to contribute from a fresh checkout.

## Milestones

| Milestone | Working result and verification |
|---|---|
| [1. Inspect one flight](https://github.com/doppleganger53/RustyLogExplorer/issues/1) | Establish the standalone repository, build and test instructions, and Windows packaging. Open a log, plot selected channels and inspect an exact sample. Check the existing fixtures, collect first timings and exercise the early MapLibre example. |
| [2. Browse, compare and replay](https://github.com/doppleganger53/RustyLogExplorer/issues/2) | Decide the legacy database import scope at kickoff. Open a large library, find recordings by aircraft, compare matching channels and replay a recorded GPS path. Verify alignment, playback, measurements and camera behavior against reference cases. |
| [3. Site heatmaps and reception history](https://github.com/doppleganger53/RustyLogExplorer/issues/3) | Index the library, combine flights, switch 2D and 3D views and scrub reception history. Match grid results and map controls, then record scan, refresh and generation times. |
| [4. Flight logbooks and non-flight archives](https://github.com/doppleganger53/RustyLogExplorer/issues/4) | Independently test detection, pilot review, append, notes, rebuild review, CSV export and file moves on disposable copies. |
| [5. Voice packs](https://github.com/doppleganger53/RustyLogExplorer/issues/5) | Load and save a voice-pack CSV and generate playable WAV files on Windows. This work can proceed independently once packaging exists. |
| [6. Performance tuning](https://github.com/doppleganger53/RustyLogExplorer/issues/6) | Compare correct workflows with the reference app, prioritize measured slow operations and verify identical outputs after each change. |

## First runnable milestone

Open one loose ETHOS/OpenTX CSV or text LOG file in the packaged Windows app, choose telemetry channels, pan or zoom, and inspect original recorded samples with the cursor. One agent owns the reader and another owns the viewer. An independent tester checks the packaged app against known source rows.

- A time-only log that crosses midnight retains its fractional seconds. At 1.5 seconds the example reads 16.7 V and at 2 seconds it reads 16.6 V.
- Duplicate sensor names remain individually selectable. Missing data, a voltage dip and a current spike remain visible and traceable to the correct source rows.
- Exercise MapLibre in WebView2 with standalone fixture data: a sensor-colored elevated track, playback, and two cells at different heights over the same location. Check camera and overlays across basemap switches, and persistence of previously cached raster imagery when offline. Full library-backed heatmaps belong to milestone 3.
- Record the packaged checks, initial timings and repeatable workload in the implementation PR and [milestone issue](https://github.com/doppleganger53/RustyLogExplorer/issues/1).

## Retained features

- **1.** **Open and browse logs** — Open an ETHOS/OpenTX CSV or text `.log` and browse a local library grouped by aircraft.

- **2.** **Inspect telemetry** — Plot selected channels, zoom, read values at the cursor, inspect raw samples and see summary statistics.

- **3.** **Compare two flights** — Overlay matching channels, align by clock or elapsed time, and read the difference at the cursor.

- **4.** **Replay a GPS flight** — Follow a flight in 2D or 3D, color its path by a sensor, inspect readings during playback and measure ground distance.

- **5.** **Combine flights on a site heatmap** — Detect and name flying sites, then map a sensor across flights in 2D cells or 3D altitude bands. Optionally normalize against another sensor.

- **6.** **Explore reception history** — Step through days or months at a site, compare radio links and pin a cell to see when it was measured again.

- **7.** **Maintain an aircraft logbook** — Detect and review flights, append Markdown rows, preserve pilot notes, choose metrics, export CSV and reopen a flight’s source interval. Rebuilds have a separate review.

- **8.** **Archive non-flight recordings** — Review eligible files and move selected ones out of the active library while preserving their folder structure.

- **14.** **Build voice packs** — Edit voice-pack CSV entries and generate WAV files with local text-to-speech.

The standard viewer opens loose CSV and text LOG files. Site indexing and reception history also support ZIP members and Spektrum TLM. [SloppyLogExplorer source used for the inventory](https://github.com/doppleganger53/SloppyLogExplorer/tree/ba1659f4bf4568e3ec1cee118451005618ed55dc)

## Excluded features

Google Sheets sync, recording-level annotations and linked video, SD-card sync, battery health tracking and switch aliases are outside this rewrite. Pilot notes in the retained aircraft logbook remain in scope.

## Desktop architecture

Start with Tauri and MapLibre GL JS. Rust owns the input data and source row identity. A TypeScript viewer uses uPlot and the same Windows WebView2 host as the map. Keep the Rust reader independent of the UI so an alternative chart can use the same inputs and lookups. Adapt the existing Qt-to-map communication as needed. Preserve the map capabilities of the reference app.

## Performance

On the reference Windows x64 PC, target 95% of displayed chart frames within 16.7 ms during continuous pan or zoom on a representative large recording. Cursor inspection should return the original sample. A repeatable miss identifies work to investigate after functional parity.

| Workflow | What to time | What must still match |
|---|---|---|
| Process a large library | Time from opening the folder to a browsable aircraft list, then separately to a ready site index. Test an initial scan, an unchanged refresh and a refresh after adding or changing files. | Aircraft and recording counts, skipped or duplicate files under the same rules, and flying-site assignments. |
| Load a flight | Time from choosing the file until selected channels are drawn and the cursor can inspect a sample. Record app launch separately. | Channel identities, timestamps, sample values, gaps and peaks. |
| Generate a heatmap | Time from Generate to a usable overlay for the same site, recordings, grid size and filters. Record the 2D overlay and the 3D view separately. | Included flights, occupied cells or cubes and aggregate values. |

For the three workflows, seek repeatable improvement over SloppyLogExplorer. Use the same PC, source files, settings and cache conditions, and record the reference revision with the timings. Establish baselines as each feature lands. Set further numerical targets from those results. For a repeated 2D heatmap, distinguish a warmed process or filesystem from a saved result. For repeated 3D queries, record whether the app reused the same computed volume. Keep tile loading conditions consistent across runs.

Profile a repeatable miss after functional parity. If the chart or its data transfer is still responsible after a focused fix, compare egui using the same Rust reader and recordings. Keep MapLibre for both designs.

## Deferred decision

At the start of milestone 2, decide whether to import user-entered data from SloppyLogExplorer's database, including site names, site notes and remembered flight-review decisions. Record the decision here. Existing recordings and maintained Markdown logbooks with pilot notes are in scope for their respective milestones.
