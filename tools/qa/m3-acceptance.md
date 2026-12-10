# Site heatmap and reception history acceptance

The **Packaged site heatmap and reception history** Windows job runs the executable extracted from the NSIS
installer with [recorded expectations](site-map-expectations.json). The job uploads `packaged-m3.json`
and screenshots in `RustyLogExplorer-site-map`. For a compatibility investigation, run a fresh reference
capture at [`ba1659f`](https://github.com/doppleganger53/SloppyLogExplorer/tree/ba1659f4bf4568e3ec1cee118451005618ed55dc)
and pass its JSON to the packaged runner.

## Inputs and expected observations

[The fixture generator](make-m3-fixtures.py) writes a disposable library with 128 loose browsable CSV/LOG files, including 120
generated no-GPS files. The site scan sees 135 sources across two sites. The library also contains
a loose Spektrum TLM, a ZIP with a TLM, two same-named members, a loose file duplicated in the
archive, an undated LOG, and a broken ZIP. No personal recordings or coordinates are required.

| Case | Pinned reference |
|---|---|
| Scan phases | Initial 135 scanned. Unchanged 135 cached and zero scanned. Replacing the archive, removing the preferred loose copy and inserting a recording yields 6 scanned, 129 cached and 1 removed. The archive copy is promoted and both same-named member ordinals remain distinct. |
| Site metadata | The original name and multiline notes are imported. Editing them and refreshing retains the site identity and History origin while the live center moves. |
| Combined for January 1 | One 5 m ground cell at 55% with 102 readings and two recordings. Two GPS cubes at 60% (101 readings, two recordings) and 20% (one reading, one recording). Independent 2 m, GPS, barometric, ratio, clamped ratio, difference and dB power results are in the reference JSON. |
| History | Select Aether Glider, 2.4 GHz + 900 MHz, VFR 2.4G(%) and 5 m. Jan 1 to Jan 31 at 50% is a date blend. Pin the ground cell at 0 m east and north. Jan 31 carry with a 30-day half-life reads 37.5% on the ground and 40% in the 30–35 m GPS cube. Both retain Jan 31 as last measured when moving to Sep 1. Monthly periods are January, September and October. The October GPS volume has zero heights among its two ground readings. |
| Imagery and offline grid | Warm an intercepted synthetic tile and confirm its return with the provider unavailable. History's offline grid has no raster source, and the camera and pin survive basemap and dimension switches. |
| Altitude at 1× and 5× | The 100 ft and 110 ft inputs convert to 30.48 m and 33.528 m before quantization. At 2 m resolution they occupy 30–32 m and 32–34 m bands. A true-size band is 2 m thick and a 5× band is 10 m thick on screen. A 10 ft interval through the vertical transform spans 3.048 m and 15.24 m respectively. The pinned Sloppy heatmap presents the 1× case. |

## Measuring and comparing results

Keep the synthetic workload, channel, dates, grid, 1100×700 viewport and local raster conditions
fixed. Each scan trial uses a new library root, then refreshes it unchanged and after the same
addition, removal and ZIP replacement. Both legs hash file contents before the initial and changed scans
to verify the recordings stay unchanged. The OS filesystem cache is not flushed. The scan and generation
runs execute sequentially.

- **Packaged command results** compare the exact source inventory, grounding and cube values, per-flight
  grids, date attribution and coverage with the pinned reference implementation.
- **Visible workflow results** exercise the packaged controls, map pointer events, geometry, History
  timeline and raster cache. Reference browser observations use the pinned Qt source and renderer offscreen.
- **Timings** distinguish browse availability, index readiness, query completion, overlay readiness and
  cached 3D redraw. The source and package use different desktop runtimes. Report these timing boundaries
  alongside the measured values. Treat device and display outcomes separately when viewport or runtime
  conditions differ.

For reference capture, use the pinned checkout's Python environment. Run the packaged leg on an
isolated GitHub-hosted Windows runner.

```powershell
python tools/qa/sloppy-m3-reference.py $sloppyCheckout --output $resultsJson
node tools/qa/rusty-m3-packaged.mjs $packagedExe $resultsJson $output $buildSha
```

The reference helper archives the pinned source into a temporary directory, uses disposable app state,
and opens Qt offscreen.
