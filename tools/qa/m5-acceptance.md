# Voice-pack acceptance

The standard Windows job runs the packaged RustyLogExplorer workflow and
checks the saved CSV and generated WAV data against the synthetic fixture.
For a voice or behavior compatibility investigation, run the paired procedure below.

Run SloppyLogExplorer at [`ba1659f`](https://github.com/doppleganger53/SloppyLogExplorer/tree/ba1659f4bf4568e3ec1cee118451005618ed55dc)
and the RustyLogExplorer executable extracted from its NSIS installer sequentially on the same isolated Windows runner.
Capture both revisions, the executable hash and the shared input hashes. Use a separate output folder for each app.

## Matched actions

| Action | Expected evidence |
|---|---|
| Open `input.csv` in **Voice Pack** | Both canonical headers and all four rows load. The BOM, Unicode draft, quoted comma, doubled quotes and partially completed rows survive. Record the initial order, then sort by prompt ascending, filename descending, and filename ascending. |
| Edit, add and save | Change `ALPHA.WAV` to say “Battery reserve is six minutes.” Add a fifth draft by filling just its prompt. With filename ascending, save `saved.csv`. It contains the two completed rows in that order with trimmed fields and canonical headers. Open the saved file again. |
| Open malformed inputs and cancel | An invalid UTF-8 CSV reports a read error and preserves the previous table. The incorrectly cased prompt header loads with an empty prompt. Verify what happens when generation has no completed rows. Cancel open, save and output selection with a populated table and record the resulting state. |
| Try invalid filenames | Reject parent traversal, a subdirectory, case-insensitive duplicates after extension normalization, a device name, a forbidden character and a trailing dot. Each case starts with a valid `keep.wav` and records its hash before and after. |
| Generate WAV files | Generate into an empty directory with the system's default desktop voice and the effective Sloppy rate and volume. Expect exactly `ALPHA.WAV` and `zulu.wav`. Evidence includes sample format, frame counts, durations and full WAV and PCM SHA-256 per filename. |

Compare PCM hashes under matched voice settings and generate in saved row order with one voice instance for the batch. The local file-only SAPI probe matched both Sloppy PCM hashes in that order. Generating `zulu.wav` first, or using a fresh voice for that entry, shortened it by 161 frames with all voice settings held constant. A hash difference requires review of the spoken prompts and engine settings. The automated steps render to files without playing them.

## Pinned reference

The helper archives the pinned Git object to a temporary directory and uses disposable app state. It runs the actual Qt table, cell editor, buttons and handlers offscreen. The file and folder picker responses are scripted and the message boxes are recorded. The Rusty leg exercises the native dialogs in the extracted Windows package.

On the hosted runner, install the same pinned Qt, NumPy, pandas and Plotly dependencies used for milestone 4, plus the speech stack. Use new directories for `m5-inputs` and `m5-sloppy`.

```powershell
python -m pip install pyttsx3==2.99 comtypes==1.4.16 pywin32==312
python tools/qa/make-m5-fixtures.py $env:RUNNER_TEMP/m5-inputs
python tools/qa/sloppy-m5-reference.py sloppy-reference $env:RUNNER_TEMP/m5-inputs $env:RUNNER_TEMP/m5-sloppy
```

Add `--source-only` for a headless check of the pinned CSV reader and WAV helper without Qt. The source-only check reads the expected edited CSV and supplies no table or dialog evidence.

`sloppy-m5.json` records the installed voice tokens, OS and SAPI versions, the native defaults and the effective `pyttsx3` settings. On the local Windows source probe, `pyttsx3` 2.99 selected Microsoft David Desktop at 200 WPM, which mapped to SAPI rate 2 at volume 100. A new SAPI voice had native rate 0. Match the effective reference rate on the runner and record its measured defaults there.

The local pinned helper rendered both prompts as non-silent mono 22,050 Hz PCM16, then timed out before publishing either WAV. The worker records progress before synthesis, and the parent inspects staged and published files after the child exits or times out. The hosted reference returned an empty-WAV error on `ALPHA.WAV` in both the Qt and source-only probes. The pilot accepted the direct SAPI comparison for this specific hosted failure.

## Packaged Rusty comparison

On the hosted runner, use the executable extracted from the NSIS installer. Pass the shared fixture directory from the reference run and the packaged revision.

```powershell
node tools/qa/rusty-m5-packaged.mjs $packagedExe $env:RUNNER_TEMP/m5-inputs $env:RUNNER_TEMP/m5-rusty $env:GITHUB_SHA
python tools/qa/compare-m5-voice.py $env:RUNNER_TEMP/m5-inputs $env:RUNNER_TEMP/m5-sloppy $env:RUNNER_TEMP/m5-rusty $env:RUNNER_TEMP/m5-paired.json
```

The Rusty helper uses the native dialogs, including confirming the suggested `audio_list.csv` in a disposable copy's directory, and retains that CSV as `saved.csv`. It records the actual voice token, rate and volume from the generation result in the application and keeps the generated WAVs. Preserve these files and both apps' JSON evidence with the paired comparison. A `review-required` result leaves the affected checks pending for [milestone 5](https://github.com/doppleganger53/RustyLogExplorer/issues/5).

For the [Milestone 6 progress check](https://github.com/doppleganger53/RustyLogExplorer/issues/6), the same Rusty helper opens a separate three-prompt CSV and cancels active generation after the first rendered prompt. The output starts with one known WAV. The check compares its SHA-256 before and after cancellation, verifies staging and lock cleanup, and retries through the native picker. The retry must publish all three WAVs. See `activeCancellation` in `rusty-m5.json`.

For the approved empty-first-WAV case, run `python tools/qa/sapi-m5-control.py INPUTS CONTROL_OUTPUT` on the same runner. Pass `--direct-sapi CONTROL_OUTPUT` to the comparison. An `accepted-direct-sapi` result requires the packaged outputs to match the control byte for byte with the same voice, rate and volume. The paired evidence records the empty first WAV and zero Sloppy publications.
