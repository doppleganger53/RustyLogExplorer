# RustyLogExplorer roadmap

RustyLogExplorer is a Windows x64 desktop app for telemetry, flight review, and voice packs. The initial rewrite matched selected SloppyLogExplorer workflows and measured performance across both apps. All six rewrite milestones are complete. The linked issues hold their verification and scope decisions.

Use [GitHub Issues](https://github.com/doppleganger53/RustyLogExplorer/issues) and [the contributor workflow](AGENTS.md) for ongoing fixes and features. For current procedures, see the [packaged QA guide](tools/qa/README.md) and [Windows release instructions](README.md#release-a-windows-build).

## Milestones

| Milestone | Working result and verification |
|---|---|
| [1. Inspect one flight](https://github.com/doppleganger53/RustyLogExplorer/issues/1) | Open a recording, plot channels together with automatic and manual Y-axis grouping, separate or reset groups, and inspect an exact sample. Verify the Windows package against SloppyLogExplorer, record initial timings and exercise the early MapLibre example. |
| [2. Browse, compare and replay](https://github.com/doppleganger53/RustyLogExplorer/issues/2) | Decide the legacy database import scope at kickoff. Open a large library, find recordings by aircraft, compare matching channels and replay a recorded GPS path. Verify alignment, playback, measurements and camera behavior against reference cases. |
| [3. Site heatmaps and reception history](https://github.com/doppleganger53/RustyLogExplorer/issues/3) | Index the library, combine flights, switch 2D and 3D views and scrub reception history. Match grid results and map controls, then record scan, refresh and generation times. |
| [4. Flight logbooks and non-flight archives](https://github.com/doppleganger53/RustyLogExplorer/issues/4) | Independently test detection, pilot review, append, notes, rebuild review, CSV export and file moves on disposable copies. |
| [5. Voice packs](https://github.com/doppleganger53/RustyLogExplorer/issues/5) | Load and save a voice-pack CSV and generate playable WAV files on Windows. This work can proceed independently once packaging exists. |
| [6. Performance tuning](https://github.com/doppleganger53/RustyLogExplorer/issues/6) | Compare correct workflows with the reference app, prioritize measured slow operations and verify original outputs. Close the independent review findings for source reopening, aircraft identity and junctions, OpenStreetMap, workflow progress and packaged QA. |

## Parallel implementation from milestone 2

The completed rewrite used the following workstreams. The milestone issues and linked PRs hold their dependencies, acceptance cases, and results.

- **Milestone 2.** Run library browsing, recording comparison/alignment and GPS replay as separate implementation workstreams once the shared recording/selection contracts are clear. The migration decision gates persistence work; independent replay or fixture work can proceed.
- **Milestone 3.** Separate index and site discovery, heatmap aggregation and rendering/history controls once the index and grid payloads are agreed. Integrate indexing and aggregation changes in dependency order.
- **Milestone 4.** Separate flight detection and review, logbook persistence/export and archive handling after agreeing on stable flight and recording identifiers. Give each writer its own disposable test library, then verify combined file effects.
- **Milestone 5.** CSV editing and Windows speech synthesis can proceed separately against the same entry schema. Keep this as one implementation task if splitting a small change would cost more time.
- **Milestone 6.** Profile correct workflows, then assign distinct measured bottlenecks to separate owners. Run matched timing experiments on the same reference machine sequentially so the measurements do not compete for resources.

## Like-for-like milestone acceptance

The rewrite inventory covered SloppyLogExplorer controls, defaults and edge cases. Paired checks used the same actions, inputs and starting state in both apps and disposable copies for writes. Performance comparisons matched hardware, viewport, build mode, cache state and timing boundaries.

The milestone issues and PRs record revisions, inputs and outcomes, including mismatched measurements and cases requiring a maintainer decision. These cases provide a baseline for future compatibility questions.

| Milestone | Matched comparison |
|---|---|
| [1](https://github.com/doppleganger53/RustyLogExplorer/issues/1) | Use the same loose CSV and text LOG in both viewers. Compare available/plotted channels, duplicate labels, original sample identity, timestamps and gaps, visible axes and trace membership, automatic groups, manual mixed-unit grouping, ungroup/reset, zoom and stepping. Compare the bounded map behaviors against the same controlled track/cells where applicable. |
| [2](https://github.com/doppleganger53/RustyLogExplorer/issues/2) | Use identical aircraft folders and recordings, clock/elapsed alignment, channels, cursor times, path controls and measurement points. Compare browsing counts, paired values/deltas and replay positions, altitude, camera and measured distance. |
| [3](https://github.com/doppleganger53/RustyLogExplorer/issues/3) | Use the same recording set, site, dates, grid, channel, normalization, height source and cache conditions. Compare indexed/skipped inputs, 2D cell and 3D cube positions/values, history periods, revisit/pin behavior and refresh results. |
| [4](https://github.com/doppleganger53/RustyLogExplorer/issues/4) | Run both apps against separate copies of the same starting library and maintained logbook. Apply the same review, append, note edit, rebuild and archive decisions. Compare intervals, rows, notes, schema, CSV and moved/retained files. |
| [5](https://github.com/doppleganger53/RustyLogExplorer/issues/5) | Use the same voice-pack CSV, text, voice, rate and output options. Compare entries after editing, output names and counts, playable WAV format and spoken prompts. Record engine/version and any engine-dependent differences. |
| [6](https://github.com/doppleganger53/RustyLogExplorer/issues/6) | Time the same user workflows on the same machine, recordings, channel selection, viewport, build class, cache state and timing boundaries. Compare visible results and data correctness as well as timings; mark mismatched probes separately. |

## First runnable milestone

The first packaged Windows milestone accepted loose ETHOS/OpenTX CSV and text LOG files, channel selection, pan and zoom, and inspection of original samples. The cases below were checked against the source rows and the reference viewer.

- A time-only log that crosses midnight retains its fractional seconds. At 1.5 seconds the example reads 16.7 V and at 2 seconds it reads 16.6 V.
- Duplicate sensor names remain individually selectable. Missing data, a voltage dip and a current spike remain visible and traceable to the correct source rows.
- On opening a file, reuse the previously selected channel labels present in it. If none match, choose up to five using SloppyLogExplorer’s preferred channels followed by source order. Compare clean, partial-match and no-match cases.
- Automatically share a Y axis for channels with the same unit and compatible ranges. Check two temperatures, cell and pack voltage, a manual mixed-unit group, forced separation and reset. Compare actual trace membership, scales and cursor readings in both viewers using the same file.
- Match the reference box-zoom gesture in milestone 1. A shallow drag zooms time while keeping the current Y scales; a taller box narrows both time and values. Verify grouped and independent axes, reverse drags, exact pinned readings and reset using the same fixture on both sides.
- Exercise MapLibre in WebView2 with the same standalone track and cells as the reference comparison. Check elevated track and playback, two cells at different heights, camera and overlays across basemap switches, and persistence of previously cached raster imagery when offline. The user chose shared map behaviors for milestone 1. Match the full Flight Map view and altitude presentation in milestone 2 and the heatmap views and altitude presentation in milestone 3.
- The implementation PR and [milestone issue](https://github.com/doppleganger53/RustyLogExplorer/issues/1) record the packaged checks, initial timings and repeatable workload.

## Retained features

- **1.** **Open and browse logs** — Open an ETHOS/OpenTX CSV or text `.log` and browse a local library grouped by aircraft.

- **2.** **Inspect telemetry** — Plot selected channels on automatic or user-selected shared axes, zoom, read values at the cursor, inspect raw samples and see summary statistics.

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

## Altitude presentation

Convert feet-labeled altitude to meters for 3D rendering. The original rewrite kept sensor readouts in their recorded units. Readouts now follow [Display units](README.md#display-units). Choose **As recorded** to keep the source unit. Every view that renders elevated geometry must let the pilot toggle true scale and vertical exaggeration, including Flight Map and the milestone 3 heatmaps. For a 10 ft rise, verify 3.048 m at true scale and 15.24 m at 5×.

In Flight Map, project the visible path, marker and readout using Sloppy's zoom- and pitch-dependent screen-space altitude rule at the same camera settings. Check the displayed marker position as well as the underlying height. This choice applies specifically to the Flight Map presentation.

## Legacy database import scope

At milestone 2 kickoff the user chose to import SloppyLogExplorer site names, site notes and remembered flight-review decisions. Preserve the site and review identities needed to use them in milestones 3 and 4. Existing recordings and maintained Markdown logbooks with pilot notes remain in scope for their respective milestones.
