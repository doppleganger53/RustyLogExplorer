# Milestone 2 paired Windows checks

Generate the library with `python tools/qa/make-m2-fixtures.py <new-directory>`. It contains 605 eligible loose logs under three aircraft, including nested and root-level files, duplicate basenames, an uppercase `.CSV`, an irrelevant text file and two archive locations. The synthetic legacy database holds an active and an inactive named site with notes, and Accept/Reject decisions.

Refresh the reference with `python tools/qa/sloppy-m2-reference.py <SloppyLogExplorer-checkout> --output <new-reference.json>` from the reference project's Python environment. The script extracts the pinned source revision and uses fresh Qt state. It replaces the native Qt picker response with the fixture path and exercises the normal library, compare and Flight Map controls and web bridge. The offscreen WebEngine uses a temporary profile with network tiles blocked. It measures the camera targets with animation disabled. Review differences before replacing `sloppy-m2-reference.json`.

The Windows workflow runs `rusty-m2-packaged.mjs` against the executable extracted from the NSIS installer on a disposable runner. It uses the app's native Windows pickers and actual packaged WebView2 page, without a development server or app-side test hooks. The evidence contains the tested Git revision, installer-extracted binary hash, reference revision and observed values. A failed run saves the first error plus a screenshot and visible content when the WebView remains available.

| Case | Matched settings and expectation |
|---|---|
| Browse | At startup sort by Latest descending, then choose Model / Log. Check counts, collapsed groups, visible child sort and load `Aether Glider/primary.csv`. |
| Compare | Load `Aether Glider/Nested/comparison.log`. Check Absolute and Relative by stepping the inspector through the same rows. Row 3 ties in clock mode, choosing the earlier 18 V for −1.4 V. Relative selects 14 V for +2.6 V. Missing values, unmatched channels and out-of-range samples have no delta. |
| Flight Map | Play and scrub the six-second recording, switch Top, Ground and 3D, color by RSSI and display row 3 values of 16.6 V, 75 dB and 130 m. The source altitude remains 130 m while the path's render height at that point is 162 m with exaggeration and 42 m at true scale. Toggle imagery and check camera/cursor persistence. |
| Ground measurement | Use the ground projections of source rows 1, 3 and 5. The reference measures 112.629 m. Allow 1 m for picking screen coordinates in the Windows map. Undo and clear update the display. |
| Feet | The known reference behavior maps a 10 ft rise to 50 rendered meters at 5×. The milestone decision keeps the source readout in feet and converts before rendering, so expected render rise is 15.24 m at 5× and 3.048 m at 1×. |
| Migration | Open the synthetic SQLite database through the Library controls twice. Check counts, exact imported notes and decisions, idempotence and byte-for-byte preservation of the source. |

The fixture includes a GPS row with missing coordinates and a no-GPS recording. The automated comparison records selected controls and measurements. Full visual parity, native gesture feel, live imagery provider reliability, and matched performance are separate checks. The single reference list timing and packaged picker-to-list timing use different boundaries.
