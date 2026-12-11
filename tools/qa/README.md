# Packaged Windows QA

Choose the checks for the behavior you changed. Test the Windows package from the revision under review. Record the build, inputs, actions and results in the PR. Use synthetic fixtures and disposable copies for write tests. For a specific SloppyLogExplorer compatibility question, use the same inputs and starting state in both apps and record both revisions. See the [completed rewrite acceptance record](../../ROADMAP.md#like-for-like-milestone-acceptance) for the original expectations.

## Choose a workflow

The [Windows workflow](../../.github/workflows/windows.yml) runs RustyLogExplorer against synthetic inputs and checked-in expectations. The [release candidate workflow](../../.github/workflows/windows-release.yml) builds the selected source, checks the installer and launches its extracted app for a startup and telemetry smoke test. See the [release procedure](../../README.md#release-a-windows-build) for the version gate and publication review.

| Changed workflow | Procedure or Windows CI job |
| --- | --- |
| Telemetry chart, native picker, or axis grouping | [Chart and map diagnostics](#chart-and-map-diagnostics) and **Packaged chart comparison** |
| Library, comparison, and Flight Map replay | [Browse, compare and replay checks](milestone-2.md) and **Packaged library, compare and replay** |
| Map requests, attribution, cache, and offline behavior | **Packaged OpenStreetMap request and cache comparison**, which exercises Flight Map and Site maps with [controlled tiles](rusty-m6-osm.mjs) |
| Site heatmaps and reception history | **Packaged site heatmap and reception history** checks indexed sources, values, painted views and cache behavior with the [site-map expectations](site-map-expectations.json). |
| Flight logbooks, archive, and junctions | **Packaged flight logbook and archive** uses [flight-log expectations](flight-log-expectations.json) and disposable data to verify logbook changes, archive moves and junction exclusions. See the [archive test](rusty-m4-packaged.mjs) and [source reopening test](rusty-m4-open-source.mjs). |
| Voice packs and WAV generation | **Packaged voice packs** checks the native workflow, output CSV, distinct and playable WAV data, and cancellation and retry. |
| Performance claim or regression | [Windows performance checks](m6-performance.md). Match the workload and timing boundaries and record cache and display conditions. |

## Optional compatibility checks

The site-map and flight-log expectations record synthetic observations from the pinned Sloppy revision `ba1659f4bf4568e3ec1cee118451005618ed55dc` in [Windows run 48609482449](https://github.com/doppleganger53/RustyLogExplorer/actions/runs/48609482449). The site-map fixture retains deterministic index, value, viewport and control expectations and enough repeated queries to check cache reuse. The flight-log fixture retains the reviewed rows, schema and archive outcomes. Review any changes to those expectations against the synthetic fixture or reproduce them with the reference app.

For a fresh side-by-side comparison, use the [site-map](m3-acceptance.md) or [voice-pack](m5-acceptance.md) recipes. For flight logs, run `make-m4-fixtures.py`, then `sloppy-m4-reference.py` on that fixture followed by `rusty-m4-packaged.mjs` with the same output directory and the optional expectations argument omitted. The reference scripts and [matched benchmarks](m6-performance.md) are available for targeted investigations.

## Chart and map diagnostics

Run these commands and cases from the repository root.

For a repeatable reference baseline, run `tools/qa/sloppy-m1-reference.py <SloppyLogExplorer-checkout> --dense <generated-dense.csv>` using that checkout’s Python environment. To measure zoom behavior, run `tools/qa/sloppy-m1-box-zoom.py <SloppyLogExplorer-checkout>` in the same environment. These helpers use the shared fixtures and disposable reference app state. They report the reference revision, chart behavior and measured bounds. Record the two revisions, inputs and paired observations in the PR.

The Windows **Packaged chart comparison** job launches the executable extracted from the NSIS installer on an isolated runner. It exercises the file picker and grouping controls against the recorded [Sloppy reference observations](sloppy-m1-reference.json). The workflow uploads its comparison evidence. Refresh the reference file by running the reference helper and reviewing any changed expectation before replacing it.

1. Open `fixtures/midnight.csv` via the native picker. Inspect both voltage channels. The second sample is 1.5 s, 16.7 V and 11.3 V, with missing current. The next sample is 2 s, 16.6 V and 11.2 V.
2. Generate a larger fixture at a new path with `node tools/make-qa-log.mjs dense.csv`. Inspect zero-based rows 12001, 12002 and 12003 for a 4.2 V dip, a missing voltage reading and a 130 A current spike. Supply a larger row count as the second argument for repeatable timing runs.
3. Start the executable with `--map-diagnostics` to show **Map check**. Open it, play the elevated sensor-colored path, and rotate or pitch the map to pick each of the two vertically stacked reception cells. Switch basemaps and confirm the camera and overlays persist. Warm the synthetic imagery tile, enable offline mode, restart the app and return to the map. Verify a persistent cache hit with zero provider requests.
4. If the change concerns performance, time opening a recording through its first inspectable chart. For pan and zoom record the revision, release profile, viewport, channels, row count and method. Browser animation callback intervals are a proxy for presented frames. Record measurements and limitations in the PR.
5. Open `fixtures/grouping.csv` in both apps and select all six sensors. In Overlay, confirm two shared Y axes (temperature and current) and independent cell and pack voltage axes. In Rusty Tracks, confirm one plot per shared group and one per ungrouped channel. Manually group pack voltage and motor current, ungroup them, then reset. Verify membership, value scales, and each sensor's reading at 1.5 s in both layouts. Check another filename with the same headers for session override behavior.
6. On those same four axes, compare a shallow horizontal drag, a taller rectangle in both directions, and a vertical drag. Check the time scale and each value scale against its previous range. Verify a shallow drag after a taller box keeps the narrowed value ranges, and **Reset view** restores every scale.
