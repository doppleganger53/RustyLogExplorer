# RustyLogExplorer

A desktop viewer for RC flight telemetry, built with Rust, Tauri and MapLibre. Browse aircraft recordings, compare telemetry channels and replay recorded GPS paths.

[Completed rewrite and roadmap](ROADMAP.md) · [Issues](https://github.com/doppleganger53/RustyLogExplorer/issues) · [Contributor workflow](AGENTS.md)

## Run on Windows x64

Download the Windows x64 installer from the [latest GitHub Release](https://github.com/doppleganger53/RustyLogExplorer/releases/latest). The app uses the Windows WebView2 runtime. For test builds, download the installer or portable executable from a [successful Windows Actions run](https://github.com/doppleganger53/RustyLogExplorer/actions/workflows/windows.yml?query=branch%3Amain).

### Keep Windows installations separate

Choose the **existing application folder** to upgrade and keep its data. For a second copy, choose a **new, empty folder** such as `RustyLogExplorer-Test`. Each installed copy has its own Start menu shortcut, Windows uninstall entry, database, settings, default flight logs and WebView2 storage. You can run copies side by side. Files you select yourself, including logbook folders and telemetry libraries, can still be shared. Use copies of those files when testing changes.

The installer records the installation identity in `rusty-instance.ini`. Use the installer to add another copy. Moving the folder or copying that file does not create an independent installation.

- New installs keep `rusty-state.sqlite3` under `%APPDATA%\io.github.doppleganger53.rustylogexplorer.i<id>` and browser data under the matching name in `%LOCALAPPDATA%`.
- Upgrading the registered 0.1.6 installation in place keeps the original folders without the suffix. Older installers predate these safeguards. Avoid running them over a newer installation.
- Uninstall keeps the profile by default. Reinstall in the same folder to reconnect it. Explicitly removing the profile also removes its default flight logs. Back them up first.
- Standalone Windows executables without an installation use a shared `.portable` profile. Use the installer for an isolated test copy.

### Experimental macOS build

On Apple silicon, download the arm64 app ZIP from the [latest release](https://github.com/doppleganger53/RustyLogExplorer/releases/latest) and extract it. The app has an ad hoc signature and no Apple notarization. Gatekeeper may block it. Windows speech synthesis is unavailable. Release checks cover startup and reading a telemetry sample on a GitHub-hosted Mac.

### Build from source

Use Node.js 24 LTS with its bundled npm for builds and development. The npm engine range also allows Node.js 22 from 22.13 and Node.js 23.4 or newer. On Windows, install stable Rust for `x86_64-pc-windows-msvc`, Microsoft C++ Build Tools with the Desktop development with C++ workload, and the Evergreen WebView2 runtime. Most current Windows installations already have WebView2. [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows)

From the repository root:

```powershell
npm ci
npm run tauri -- dev
```

Use **Open log** to choose a local ETHOS/OpenTX CSV or text LOG recording. UTF-8 is recommended. The reader replaces invalid UTF-8 sequences with the replacement character (U+FFFD), which can change sensor names or other text.

**Overlay** shows the selected channels together. Channels with the same trailing parenthesized unit and compatible ranges share a Y axis. **Edit groups** lets you choose channels separately from their visibility checkboxes, put them on one axis with **Group**, force independent axes with **Ungroup**, or restore automatic grouping with **Reset**. In **Tracks**, channels in the same group share a panel. Ungrouped channels each have their own panel. Hover for the recorded sample, click to pin, and use the arrow keys to step through source rows. Drag a shallow box to zoom time while keeping the current Y scales. Drag a taller box to zoom time and values together, or a narrow vertical box to zoom only the value scales. Shift-drag pans time. **Reset view** restores the full recording and automatic Y ranges.

`fixtures/midnight.csv` has duplicate sensor names and a missing value. `fixtures/grouping.csv` has two temperatures, cell and pack voltage, and two currents.

### Display units

Open **Settings** beside **Open log** to change the units for all aircraft and libraries. Changes apply to open recordings and are saved on this computer. **Restore defaults** selects automatic feet / miles, feet for altitude, mph, PSI and °F.

- Automatic distance uses feet through 1,000 ft and miles above that, or meters through 1,000 m and kilometers above that. A plotted scale keeps one unit across its range.
- Altitude stays in feet or meters at every height. Vertical speed follows it in ft/s or m/s. Speed controls horizontal ground and air speeds.
- Library cards and plot markers show converted temperatures to at most one decimal place. A narrow chart range may show extra digits on the axis to distinguish its endpoints.
- **As recorded** keeps the source unit. Unknown measurements and unsupported units stay as logged. Map calculations use their original geometry. Generated logbooks and CSV exports keep the source measurements regardless of display settings.

### Browse, compare and replay

- In **Library**, choose **Open library**. **Grouped** shows the logs for each aircraft under Flights, Non-flights and Other recordings. Expand an aircraft to see its newest flight day. Dates come from the recording, newest first, with **Unknown date** last. **List** sorts across aircraft. Use **Modified** to sort by filesystem time.
- Library saves recording summaries and detected flight intervals in its local SQLite database. On refresh or restart it reuses matching entries and checks new or changed active files in the background. The recording count’s tooltip shows how many summaries were cached, checked and archived. Detailed readings and plots load when you preview a log.
- Press **Ctrl+F** to search aircraft, filenames and dates. **Filters** combines GPS, flying site and inclusive recording dates. You can also hide generic numeric and unreadable files. Files appear while the app checks them in the background. Clear the search and filters to restore your previous expansion.
- Click a filename or row to preview the first detected flight. The grouped row shows its start time and the preview shows the full interval. For a log with several flights, pick another flight above the duration. **View whole recording** includes ground time and **Back to flight** restores the last selection. If no flight was detected, the preview shows the recording. Times use the recorded clock in US 12-hour format. Durations retain seconds.
- Click a measurement card or its marker to locate the extreme on the preview chart. The card’s **›** button opens **Telemetry** at that exact reading. In **Telemetry summary**, toggle channels and click the chart to move the shared cursor. The arrow keys step between samples and channels, and **Inspect sample** opens the selected reading. **Open Telemetry** and **Flight Map** use the displayed interval.
- **Choose metrics** saves up to four source readings per aircraft in this library. Use **Clear all** and **Save** to hide the cards and chart. **Use defaults** restores automatic choices.
- Use **Open recording** on a file row to open the full recording directly. Hover over a row or focus it with the keyboard to reveal its checkbox. Check logs to show **Actions** for comparing, archiving, restoring or classifying them. **Clear** clears the checked set. You can keep previewing other files without changing it.
- Double-click a log row or the filename under its preview to open that entire recording alone in **Telemetry**. This clears loaded comparisons and leaves the Library checkboxes unchanged.
- To compare several logs, check them and click **Compare** on the row you want as primary. All other checked logs matching the current filters join the comparison. You can also choose an unchecked row as primary, or use **Actions → Compare selected logs** to make the first checked log primary. This opens the full recordings with **Relative** alignment. With no logs checked, **Compare** uses the current Telemetry recording as primary.
- When both left and right receiver batteries are recorded, the default preview shows them separately alongside VFR and transmitter voltage. You can still choose altitude or another reading under **Choose metrics**.
- An **excluded readings** warning means some source rows have unreliable fields. The viewer keeps the row numbers and unaffected values, shows gaps in the chart and excludes suspect readings from extrema. It checks for negative battery voltage, VFR outside 0–100% and changes in the sensor columns of ETHOS recordings. If the sensor order appears to have changed, the viewer may leave sensor readings unavailable for the rest of the recording even if the column count returns to normal. The source file stays unchanged.
- In **Telemetry**, open **Summary** for recorded duration and available altitude, voltage and link readings. Each matching sensor is listed separately. Select a reading to inspect its source row. Use **Extrema** to inspect minima and maxima for the whole recording, the visible range, or the selected flight. A **pan** label means the value is outside the visible range.
- Choose **Load Compare** to replace the comparison set with one recording. **Absolute** aligns full timestamps, including the date. **Relative** aligns the starts of the recordings. The inspector shows the nearest comparison row, its offset from the primary sample, and the difference between their readings. With timed recordings, a cursor outside the comparison interval has no counterpart.
- Open **Flight Map** with a GPS recording loaded. Zoom the telemetry chart to limit the replay interval. Choose a sensor to color the path, scrub or play the recording, switch camera presets, or use the measurement tool to add ground points. Choose **Offline grid** to replay or measure without requesting map tiles.
- **Telemetry** and **Flight Map** show the active recording’s folder beside its filename. Select the folder to reveal the full path. Browsing another Library leaves the open recording unchanged.
- When a flight is open, compare the aircraft and original interval with the replay bounds at the scrubber. Both use elapsed time from the recording start. An outside-flight warning follows the cursor. **Restore Flight … interval** returns to the original interval. A directly opened recording has no originating flight.
- During replay, the map identifies estimated and unavailable GPS readings. Leaving Flight Map pauses playback so you can inspect the same sample in Telemetry.
- In **Library**, choose **Import Sloppy database** and select the old `state.sqlite3` (normally in `%APPDATA%\SloppyLogExplorer`). Rusty copies site names, notes and remembered review decisions into its own app data. Repeat imports keep already-saved entries. Site maps use imported site metadata. Flight Logs uses imported review decisions when the output folder matches the one in Sloppy.

### Site heatmaps and reception history

Opening a library starts the site index in the background. **Site maps** includes active loose CSV, text LOG and Spektrum TLM recordings, plus supported members inside ZIP archives. Archiving removes a log or aircraft from live maps and history. An aircraft identified only inside a TLM recording may require one initial read to identify it. Subsequent scans skip that known archived aircraft. Site names, notes and history grid origins survive even when every recording at a site is archived.

Site maps skips ETHOS sticks, pots, sliders, external inputs, switches and output channels when indexing sensors and generating maps. The first scan after this update rebuilds older channel lists for active recordings. Open a recording in **Telemetry** to view its controls.

- **Flying site.** The picker shows how many recordings each site contains and the latest indexed date. If your open recording belongs to an indexed site, you can jump directly to it.
- **Combined heatmap.** Choose a date range and channel, then choose **Generate Heatmap**. If a filter is invalid, the status explains how to fix it and identifies the last generated map. Changing the grid between 2 m and 5 m regenerates the heatmap automatically. Each recording contributes one median per occupied cell. The 3D view groups readings into height bands using GPS or barometric altitude.
- **Normalize.** Choose a second channel for ratio or difference. For dB power correction, choose a signal in dB or dBm and a power reference in mW or W. The map shows the corrected value in dB.
- **Reception history.** Choose an aircraft, radio link or channel, step through days or months, and pin a cell to inspect subsequent visits. Carry history forward with the selected half-life. Switch to the offline grid to inspect measurements without downloading tiles.
- **Visible range.** In Heatmap and History, drag either end of the color bar to hide cells outside the selected range. Drag the band to move both limits together. Use arrow keys on a handle or Shift+arrow to move both. Double-click the bar to show all cells, including readings beyond the color scale.
- Distance settings change the grid labels while the cells stay 2 m or 5 m across. Height bands follow the altitude setting. The 1×/5× control changes how tall the cubes appear, preserving the membership of each band. Normalization uses the original measurements.

The viewer remembers explicit channel selections locally. When a new file contains any of those labels, it plots the matches. Otherwise it suggests up to five channels using the same priorities as SloppyLogExplorer. Suggestions leave the saved choices intact until you change them.

### Aircraft logbooks and non-flight archives

#### Monitor the fleet

Open **Trends** to see **Fleet health**.

- **Unread** opens by default. It shows unread open findings from unmuted sensors, including **Watch**. The navigation badge counts only **Critical** and **Investigate** incidents in Unread.
- **Active** shows all open findings. Use the checkbox to mark a finding read or unread. The circle with a slash mutes a sensor while scoring continues. In either grouping, expand **Muted** at the bottom of Active to find and unmute sensors.
- **History** shows closed findings. **Review event** covers only the evidence shown. Marking an event read keeps it open.

Expand an aircraft for its findings, or choose **All findings** to scan the whole queue. Search by aircraft, sensor or subsystem. **Fleet matrix** includes quiet aircraft and gaps in coverage. Select a cell to inspect its channels. An unavailable or learning sensor has insufficient evidence for an in-range assessment.

Filter the queue or matrix by **Critical**, **Investigate** or **Watch**. The matrix includes all open findings, even on muted sensors. A cell keeps its highest status and shows a second label when your filter matches another finding. Select it to open the match. In the matrix, **Text size** remembers your choice of **Compact**, **Regular** or **Large**.

Choose a sensor, then click a point or use the arrow keys to pin a flight. Switch channels to look at the same flight, including any missing readings. **Last 20** includes gaps. **All flights** shows earlier equipment periods. **Since change** starts with the first flight on the current setup.

- **Evidence** shows the rule, supporting flights and reference members. A raw extreme is a single sample. The sustained reading comes from a complete time-weighted window. Separate continuous events require an uninterrupted run, so a brief dip and a sustained change can tell different stories.
- **Mark explained** keeps a known exception visible on the chart, in the flight list and in Telemetry. Add an optional reason, preview the effect and choose **Apply**. Only that sensor reading skips trend analysis. Independent events and Critical checks still apply. Use **Edit explanation** and choose **Automatic** to restore normal scoring, or **Undo** to reverse the last edit.
- Select a **Gradual drift** finding to see its dashed trendline. It uses the median of the 66 pairwise slopes across the 12 comparable flights that last met the drift rule. Skipped flights remain on the timeline. **Show drift** brings the fitted span back into view after panning or zooming.
- **Open In Telemetry** pins the original reading. **Add related channels** brings in available companions. **Compare vs. Baseline** aligns an eligible reference flight at its own event, including when both flights share a recording. The two clocks are independent. **Back to Trends** restores your selection. Your saved Telemetry presets stay intact.
- **Flight list** lets you check earlier readings. **Data quality** can exclude an ordinary reading or include a short flight. Including a flight keeps invalid channels and narrower exclusions out of the reference. **Equipment log** starts a new period for a sensor, subsystem or aircraft. Preview changes before applying them. **Undo** restores earlier settings.

#### How findings work

A learned trend starts with seven clean, qualified flights. The eighth can cast the first vote. A rolling rule opens Watch at two hits and Investigate at three within the most recent five qualified follow-ups. Consecutive rules require two eligible hits in a row. A gradual drift can open a separate Watch. A typical flight needs at least 45 seconds, 75% coverage of both rows and flight time, and a complete window under comparable operating conditions. Continuous events can still appear during learning and on short flights.

An open incident holds the affected reference. Inspect the event before marking it reviewed. A flat VFR trace can reflect repeated samples. Trends checks for nearby updates on the same link and labels uncertain spans **unverified**. Verified portions can lie inside those spans. Only verified evidence contributes to alerts. **Context only** means a channel provides supporting readings without a monitoring rule.

**Fleet defaults**, **Profile** and **Sensor rule** let you change a rule at increasing levels of specificity. A reset removes the local override. Hardware Critical limits start unset. Only configure them for the intended sensor and equipment period. In the matrix, confirm calculated channels and their source information before sharing settings. **Link history** previews the effects of connecting names for the same aircraft. **Updates** routes pending decisions to Flight Logs and lets you compare conflicting sources for Trends.

#### Automatic library updates

On reopening a library, **Trends** shows its last verified display while it checks for changes. Inspection and edits require a current scan. Upgrading preserves previous settings and evidence separately, then remeasures recordings for sustained references. Check **Updates** for settings that need review. Using an older version keeps its changes separate from the newer history.

Routine checks compare file metadata and reuse saved analyses. Trends reads new or changed recordings and files whose cached measurements are missing, invalid or incompatible. It also checks logbooks, decisions, archive membership and deletions. Allow time for copies to finish. Locked files are retried when readable. The update button beside **Settings** reports how many recordings Trends read and how many it analyzed. Other features such as inspection and Site maps load their own data.

Use **Full refresh** in Trends or **Refresh** in Library to read and verify every active recording. Trends checks up to eight recordings at a time. Choose **Cancel refresh** in Trends to keep the previous results. Work already in progress can finish before the next scan starts. File identity and change times can detect replacements that retain the original size and last-write time. On drives with limited file metadata, unexplained folder activity can trigger extra content checks. If a sync provider preserves all available metadata and sends no notification, use Full refresh after a replacement. Unchanged content can still reuse its analysis.

Newly confirmed or accepted flights appear as **In app** in Flight Logs and contribute to Trends. A duplicate copy adds no flight. Pending, unresolved, rejected and archived sources do not contribute. Choosing a source in Trends leaves Flight Logs decisions unchanged.

Use **Review flights** to inspect uncertain intervals and revise decisions. Only an explicit save writes Markdown. **Saved** identifies entries already in a book. Automatic analysis does not move files, overwrite notes or replace a pending save plan.

#### Explore an aircraft

Open **Flight Logs** and select an aircraft. **History** includes saved flights and accepted additions. The optional preview includes unresolved candidates for inspection. Choosing a sensor does not change the Markdown columns.

- To find a low link reading, choose the VFR channel, **Min**, **Below** and a threshold, then sort lowest first. Select a value to inspect its first occurrence in that flight. Use the arrow keys on the chart to step through samples. Average is the arithmetic mean of usable samples. The inspector also identifies the range for the whole recording.
- Select two rows to compare a shared sensor by elapsed percentage of each flight. The first flight controls the cursor. Matching names and source units are required. A gap means a reading is unavailable. If different recordings match one entry, open it and choose a source to inspect. Ambiguous readings do not contribute to aggregate results.
- **Trends** compares the mean of the selected per-flight statistic before and after a date. Each flight has equal weight. Add a local equipment change or event in the inspector to mark a date. Events and sensor preferences stay in this app, scoped to the library and logbook folder. Saving pilot notes updates the maintained Markdown entry.
- **Statistics** lists sensor coverage and extremes for the matching flights. **Export CSV** in History exports the filtered rows and selected sensor in recorded units to a new CSV file. To export the maintained columns instead, use **Manage logbooks**.

Flight Logs uses stick movement to detect flights. It skips the ETHOS stick, pot, slider, external input, switch and channel banks when computing sensor readings, including custom maxima. Open the original recording in **Telemetry** to see these controls.

Only active recordings contribute readings. Open **Manage logbooks** to look up an archived source. Repeated sensor headers can be inspected by column within one recording. They are excluded from trends and paired comparisons because their order can change between backups.

#### Refresh from backups

Choose **Refresh flight logs** to review changes for saving. The progress bar shows elapsed time and, during analysis, the current aircraft, recording and file count. **Cancel review** stops analysis without writing logbooks.

Select a name to inspect its proposed changes. Check the aircraft to update, then choose **Save ready aircraft**. Only the checked, ready books are appended. Resolve uncertain flights or leave those aircraft on hold. Choices are remembered immediately, independently of saving the logbook. Pending keeps the flight on hold until you decide.

An earlier flight or new metric column can require a rebuild. Review that aircraft separately, check the changes to rows, columns and notes, and approve only if the proposed replacement is correct. If a source or book changed during review, refresh again before saving.

#### Manage logbooks and archives

- In **Library**, right-click an aircraft in **Grouped**, or select one or more recordings in either layout and open **Actions**. **Archive** and **Restore** change membership in this library. Files stay in place. Restoring an aircraft leaves individually archived recordings in Archive. Manual flight classifications affect Library grouping only. **Use automatic detection** restores grouping by detected candidates, including tentative flights.
- **Archive** shows the last known inventory and excludes archived recordings and aircraft from automatic analysis. Older archives without a saved summary show **Not indexed**. Click a log to read its current details explicitly. Open and Compare also remain available. Restore an aircraft to discover files added in its archived folders. A single log restored separately becomes active immediately.
- To move files on disk, open **Archive** and choose **Move to non-flight telemetry…**. Review the paths before confirming. The app requires evidence of ground activity and checks for overlap with maintained Flight Logs. It verifies each copy before removing its source. Files moved here remain available in Archive under `non-flight telemetry` with their original folder structure. **Restore** moves them back. An occupied destination keeps the source in place.
- In **Flight Logs**, use **Choose output folder** to work with maintained Sloppy Markdown logs. Under **Manage logbooks**, select aircraft and choose **Review flights**. The review shows which recording it is analyzing. **Cancel review** keeps the last completed review and any draft pilot notes. Resolve uncertain candidates before saving. A reviewed append keeps the existing table, rows and pilot notes.
- Use **Inspect telemetry** on a review candidate to open its exact recording and interval. **Back to review** returns to the candidate with your pending decisions.
- Open a maintained logbook to edit pilot notes, export its current columns and rows to CSV, or reopen a flight in its detected telemetry interval. If more than one source matches, choose the recording to open. While exploring Telemetry or Flight Map, use **Restore Flight … interval** to return to that flight’s bounds or **Back to logbook** to return to its entry.
- Use **Review rebuild** to review a regenerated table, new metric columns, removed rows and unmatched notes. Approve the rebuild separately. Configure per-aircraft metrics under **Telemetry settings**.
- **Flight Logs** reviews only active recordings. If an aircraft has archived logs, the rebuild preview identifies protected historical rows. Unmatched flights retain their pilot notes and previous metric columns. Existing logbooks remain available when an entire aircraft is archived.
- Open **Archive non-flight logs** after reviewing flights. Eligible ground recordings appear checked. Recordings reached through junctions or symbolic links are listed as exclusions and stay in place. Uncheck files to keep, then confirm **Archive checked logs**. Moved files retain their relative folders under `non-flight telemetry` in the library.

### Voice packs

Open **Voice Pack** to load or create a two-column CSV of spoken prompts and WAV filenames. Edit either field and select a column heading to sort. **Save CSV** and **Generate WAV Files** use the completed rows in the displayed order. Draft rows stay visible and can be completed later.

Choose an output folder to generate local Windows speech with the default desktop voice. A missing `.wav` extension is added. Rusty validates all names and renders the pack to staging files before replacing existing voice files.

### Model Explorer

**Models** keeps the open log and its comparison separate from the model you are inspecting. Source builds use the [ETHOS decoder in this repository](src-tauri/crates/ethos-model/Cargo.toml). [Format evidence](docs/models/FORMAT.md) · [Decoder attribution](NOTICE.md)

M4 verification starts at **ETHOS 1.6.2** and covers only the [ten listed board and file format pairs](docs/models/COMPATIBILITY.md#m4-verification-scope) for X20 Pro AW, X20RS and X20S. You can still inspect earlier recognized formats read-only on a best-effort basis. Check **Coverage limits** before treating a missing connection as absent.

1. Choose **Open model** and select an ETHOS `.bin` file or a model inside a ZIP. Open **Diagrams** for Control, Sensors and Special functions. Select an input or channel to trace its connections. Use **List** and search to browse the saved settings. The [model navigation guide](docs/models/TRACE.md) covers selection, modes and diagnostics.
2. In **Model settings**, choose a section or filter by field or value. Select a row to see its byte offset and stored bytes. **Compare backup** shows the earlier value on the left and current value on the right. Try [throttle-after.bin](fixtures/models/throttle-after.bin) as current and [throttle-before.bin](fixtures/models/throttle-before.bin) as earlier. Filtering for `6803` shows four changes to `6802`.
3. Open **Dependencies** from a setting or a matched difference, or press **/** in Dependencies to find an object by name, slot or path. The selected object sits between **Used by** and **Uses**. Arrows point from the stored setting to its target. Pick a card to recenter, **+** to expand a branch, or a connector label to inspect the exact setting. **Back to dependencies** restores your view. Use **Back** and **Forward** to revisit objects, **Expand** for more space or **List** to review all references.
4. **Find models** searches folders and ZIPs for a hexadecimal Physical ID or Application ID. **Backup history** traces adjacent dated backups from ZIPs and loose `radio/models/` trees. Confirm ambiguous matches before comparing. ZIP members, history comparisons and newly supported profiles are read only.
5. For eligible loose X20 Pro AW 0.1.37 models, open **Manage sensors**. Check one slot or select a sensor name to select matching IDs. Stage ID changes, add or duplicate sensors, or review a deletion and its dependencies. **Preview edits** shows the proposed copy. **Save copy** requires a new `.bin` filename and verifies the result. Staged changes remain in memory until discarded or the app closes. Check the copy in ETHOS before use.

Dependencies includes staged edits. Storage slots start at 0. Output channels, screens and widget positions start at 1. Stored settings can be disabled. The graph cannot establish live behavior or whether an object is safe to remove. Select the unresolved count to review unverified targets and **Coverage limits** for decoder gaps. **Health check** lists confirmed missing references and duplicate S.Port keys separately. [Dependency coverage](docs/models/DEPENDENCIES.md)

Use the standalone `ethos-model` CLI for terminal workflows such as full or per-object graph export in text or JSON, scripted copy repair and batch health checks with exit codes. [CLI commands](https://github.com/doppleganger53/sloppy-ethos/blob/8272e8129a6848305845c37584cde3f63ed8ac7e/model-inspector/README.md#command-line) · [Standalone Windows builds](https://github.com/doppleganger53/sloppy-ethos/actions/workflows/ethos-model-inspector.yml)

## Test and package

```powershell
cargo fmt --all --manifest-path src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path src-tauri/Cargo.toml -p ethos-model -p ethos-model-validation
npm test
npm run tauri -- build --ci --bundles nsis -- --locked
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol
```

The NSIS installer is under `src-tauri/target/release/bundle/nsis/`. The same release build produces `src-tauri/target/release/rusty-log-explorer.exe`. Windows CI builds both and saves them as a workflow artifact. [Windows workflow](.github/workflows/windows.yml)

### Packaged acceptance checks

Use the [packaged QA guide](tools/qa/README.md) to pick checks for the affected workflow. See the [Windows workflow](.github/workflows/windows.yml) for the CI jobs and the evidence they upload.

The [Model Explorer checks](tools/qa/README.md#model-explorer-verification) cover fixture integrity, portable runtime tests and optional firmware replay. The app build and portable tests use checked-in fixtures and run without the FrSky WebSimulator.

Run Smoke, Library or Models in Windows Sandbox with synthetic data and working files outside the checkout. [Optional local Sandbox checks](tools/qa/local-sandbox/README.md)

### CI check selection

The [selection policy](tools/ci/policy.json) classifies paths on pull requests and across the entire push to `main`. Check selection runs local link and anchor checks on all tracked Markdown files, even when only source files change. Git ignore rules, GitHub issue templates and standalone documentation require only selection and verification. The installer bundles `NOTICE.md`, so changes to it trigger the full build checks. A mixed change combines the checks for all of its paths.

On PRs, feature directories select their packaged checks and share one Windows build. Release tooling selects the build and release preview. Shared or unknown inputs select the full Windows suite and the release preview in PRs. Build-affecting pushes to `main` run the full Windows suite. An empty or unavailable diff also selects the full Windows suite.

Edit the policy and its routing tests when a feature directory starts serving another workflow. A directory may select multiple packaged checks. Shared fixtures, app entry points, build configuration, and installer resources use the full Windows path.

**PR verification** passes when every selected check succeeds and the other checks are skipped. The **Select checks** job lists the selected jobs and the paths that triggered them. The release workflow accepts manual dispatches from `main` and reuses the exact commit's verified installer when available.

## Release a Windows build

Review the [Windows and macOS dependency inventories and bundled notices](docs/third-party.md) before publishing.

Set `[package].version` in [Cargo.toml](src-tauri/Cargo.toml) and refresh `Cargo.lock` with `cargo check --manifest-path src-tauri/Cargo.toml`. Tauri uses the Cargo version for the app, the NSIS installer and the WebView User-Agent.

1. Select a commit on `main` with a successful [Windows CI run](https://github.com/doppleganger53/RustyLogExplorer/actions/workflows/windows.yml?query=branch%3Amain). Open [Desktop release candidate](https://github.com/doppleganger53/RustyLogExplorer/actions/workflows/windows-release.yml), dispatch from `main`, and enter that full commit SHA and the intended `vX.Y.Z` tag.
2. The version must be higher than the version of the most recently **published stable GitHub Release**. A patch bump such as `0.1.0` to `0.1.1` satisfies the gate even when the app changes. The published tag must resolve to an ancestor of the selected commit, and the proposed tag must match the Cargo version and be unused. Docs-only changes can skip a release.
3. Review the successful **manual dispatch** and its artifact before publishing. The workflow reuses a retained package with provenance from a successful Windows CI push for that exact `main` commit. If the package is missing, expired, or predates CI provenance, the workflow builds the selected source. The Windows runner verifies the NSIS filename, both product versions, WebView startup and identity, and a synthetic telemetry reading from the extracted app. It verifies the uploaded ZIP and installer SHA-256 and reports both hashes and the artifact ID. Check the receipt for the selected commit, tag and baseline. The receipt identifies the originating CI artifact when reused. If the stable baseline changed after the run, dispatch again. Pull-request artifacts are marked as test builds.
4. **Model Explorer smoke test.** In an isolated Windows environment with protections enabled, run the app extracted from the checked installer. Open disposable copies of at least two genuine supported models. Compare names, field captions, slots and channel numbers with the same models in ETHOS on a radio or simulator. Include a duplicate or unnamed object where available. For each model, follow a dependency through the browser, graph, list and details. Confirm the jump opens the exact setting on the intended object.
   Record the executable SHA-256, model count, anonymized results and any discrepancies. Confirm the input hashes are unchanged. Keep model files, their hashes, names, paths and screenshots private.
5. **macOS package.** Only a manual release dispatch from `main` runs `macos-latest`, after Windows verification succeeds. PR previews and pushes use no Mac runner. The job builds the same commit for Apple silicon, compiles the desktop tests without running them, archives the app and checks the extracted signature, version, architecture and license resources. Download the macOS artifact and compare the inner `RustyLogExplorer_X.Y.Z_arm64.app.zip` SHA-256 with the run summary. Confirm that the hosted smoke test launched the extracted app with a visible window, opened `fixtures/midnight.csv` through the WebView and read the expected values at 1.5 seconds. Check the bundled notices against the macOS dependencies. The experimental app is ad hoc signed, lacks Apple notarization and may be blocked by Gatekeeper. Windows speech synthesis is unavailable.
6. After approval, create the [GitHub Release](https://github.com/doppleganger53/RustyLogExplorer/releases) at the verified commit. Attach the checked NSIS installer and the inner macOS app ZIP. Include the macOS limitations, release notes and a link to the candidate run. Verify the published tag resolves to that commit and both downloaded assets match their recorded SHA-256 values.

## License

RustyLogExplorer source is GPL-3.0-or-later. The desktop executable includes the GPL-3.0-only ETHOS model library and is distributed under GPL version 3. See [LICENSE](LICENSE) and [third-party notices](NOTICE.md).
