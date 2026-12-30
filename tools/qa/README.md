# Packaged Windows QA

Use the [Windows workflow](../../.github/workflows/windows.yml) to exercise the app extracted from its NSIS installer. Pick the row for the behavior you changed. Each check runs on an isolated Windows runner with synthetic recordings or disposable copies.

| Workflow | What the check exercises | Entry point |
| --- | --- | --- |
| Telemetry charts | Native file picker, channel grouping in Overlay and Tracks, pinned sample readings, zoom and reset, and stable geometry and scrolling at 150% scale | [Chart check](chart/check.ps1), [Overlay layout check](chart/overlay-layout.mjs) |
| Library, comparison and Flight Map | Library layouts, search, filters and sort, [automatic file arrivals and replacements](library/catalog.mjs), flight preview and summary jumps, display units across recordings and restarts, archive moves and restore, comparison, GPS replay, altitude, measurement and legacy import | [Library check](library/check.mjs) |
| Map tiles | Requests and attribution in Flight Map and Site maps, cache reuse, revalidation and offline behavior | [Map tile check](map-tiles/check.mjs) |
| Site maps | Index refresh, ground cells and height bands, grid changes during generation, progress, cancellation, history and cache reuse | [Site map check](site-maps/check.mjs) |
| Flight logs, Trends and archive | [Fleet alerts](flight-logs/fleet.mjs), [aircraft history and manual period comparison](flight-logs/history.mjs), coverage, sample inspection, comparison, selected refresh, review and cancel, append and rebuild, notes and CSV export, reopening sources, archive moves and junction exclusions | [Flight log check](flight-logs/check.mjs) |
| Voice packs | CSV editing, native dialogs, filename validation, generated WAV contents, progress, cancellation and retry | [Voice pack check](voice-pack/check.mjs) |
| Models | Decoded settings and ZIP comparisons, graph and list navigation, keyboard focus and scaling, health, fleet lookup, backup history, verified copy export and telemetry isolation with simulated file picker responses | [Model check](models/check.mjs) |

## Run and inspect a check

The optional Windows Sandbox launcher runs **smoke**, **Library** or **Models** in a disposable guest. Use a matching NSIS extraction for Models. Local results supplement the required Windows checks. [Setup, commands and evidence](local-sandbox/README.md)

Open a PR to run the [checks selected for its changed files](../../README.md#ci-check-selection). The workflow contains the exact commands and arguments for each check. Run the native picker, map gesture and write checks on a disposable Windows desktop. Use the [release candidate workflow](../../README.md#release-a-windows-build) to verify a distributable installer.

In the Actions run, open the job for the workflow you changed. Download its artifact to inspect the observations, screenshots and failure diagnostics. Record the tested revision, fixture, actions and result in the PR. A frontend unit test, a packaged interaction and a benchmark measure different things.

## Windows installer and profile checks

Use a disposable Windows account in an isolated VM. The extracted executable checks above exercise the shared `.portable` profile. To verify installer changes, run the actual installers with synthetic inputs. Record the installer and installed executable hashes, app versions and selected directories.

1. Install the previous single-profile release into folder A. Set an identifiable distance unit, open a synthetic library and exit.
2. Select a new folder B with the candidate installer. Confirm it describes a fresh install. Check that A is untouched, B starts empty and the two shortcuts and uninstall registrations target different folders. Save a different distance unit in B.
3. Install the candidate into A. Check the upgrade prompt and the original database, settings and browser storage. Run A and B together without a WebView user data override. Verify distinct window titles, units and WebView folders.
4. Reinstall B in place. Check that its identity and data survive. Try an older instance-aware installer against B and confirm refusal without changes. Never use a pre-isolation installer for this negative test.
5. Uninstall B with the default settings and reinstall to B. Check that the data returns. Uninstall B with data removal selected. Confirm B's registration, shortcuts, profile and browser data are gone, then reopen A and check its data and an external fixture.

For silent tests, pass `/S /D=<absolute folder>` with the unquoted folder last. The uninstaller takes `/S` to retain data or `/S /DELETEAPPDATA` to remove the selected profile. Wait for the registered uninstaller and its child to finish before rechecking files.

## Fixtures and expected results

Each workflow directory contains its check. Most keep their own fixture generator or expected values. Map tile checks reuse the [library fixture](library/fixtures.py). Shared helpers drive [packaged sessions](shared/packaged-session.mjs) and [controlled map tiles](shared/map-pixels.mjs). The [source fixtures](../../fixtures) include small recordings with known readings and missing values.

The fleet check uses a fresh WebView profile, synthetic recordings and an empty logbook folder. Seven flights establish a 1 A reference. Three 1.60 A sustained readings open an Investigate finding. The test checks keyboard disclosure, read and unread changes, undo, muted sensors in both groupings, flat and matrix navigation, missing sensor readings, pending decisions, source conflicts and independent event review.

Two intervals in one recording exercise raw anchors at rows 120 and 420, sustained windows, comparison with a reference flight, companion channels, preset preservation and return to the selected flight. The check previews excluding a qualified reading, applies and undoes rule and equipment edits, and verifies source and logbook hashes around Trends actions. An explicit Flight Logs save is tested separately.

The suite checks 1366×768, 1920×1080 and a compact viewport at 150% scaling. It exercises a locked book, recovery flights, a second aircraft with many findings, cancellation on a library switch and a read-only cached view during restart. The report distinguishes file reads from analyses. Full refresh reads the active recordings, reopening reuses them and adding one file reads only the new recording.

The matrix check verifies centering at wide widths and horizontal scrolling on compact screens. It combines search and severity and verifies that Compact text persists after restart. A separate 13-flight series rises by 0.10 A per flight. Selecting Watch opens the drift line even though the sensor also has an Investigate finding. Marking the last reading explained removes its trend vote while preserving the original readings and pin. Undo restores both findings.

Check a changed expectation against the synthetic input. When investigating compatibility with SloppyLogExplorer, run both apps with the same inputs and starting state, then record both revisions and the observed difference. The [completed rewrite record](../../ROADMAP.md#compatibility-records) links the original comparisons.

For a performance question, use the [benchmark guide](benchmarks/README.md) to select a workload and a verified package.

## Model Explorer verification

Run the decoder and validation crate tests from the standard test commands. From the repository root, verify the synthetic corpus and exercise the portable validation adapter with Node.js. [Standard test commands](../../README.md#test-and-package)

```powershell
node --test fixtures/models/simulator/runtime.test.cjs
node fixtures/models/verify-replay.cjs fixtures/models fixtures/models
```

The tests check fixture inventory, lengths and SHA-256 hashes against the manifest and verify model headers and checksums. The replay checker also checks the wizard seed and repair pairs. Firmware cases use the extracted runtimes when their environment variables are set. [Manifest](../../fixtures/models/manifest.json) · [Selected-case replay](../../docs/models/FORMAT.md#reproduce-the-corpus) · [Firmware read-back and adapter layout](../../docs/models/FORMAT.md#optional-firmware-read-back)

Run the [packaged Models check](models/check.mjs) on an isolated Windows desktop using a disposable extraction and synthetic data. It exercises ZIPs, comparison, dependency navigation and verified copy export alongside an open telemetry recording. Record the revision, CI run and attempt, installer and executable SHA-256 hashes, the checks run and any gaps. Record the firmware version and case IDs for replay runs.
