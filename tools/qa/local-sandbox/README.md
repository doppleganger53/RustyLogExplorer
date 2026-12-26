# Optional Windows Sandbox QA

Use a disposable Windows desktop to check a trusted packaged build with synthetic data. This is an opt-in development tool. No other build, test, release or agent workflow needs it. Local evidence supplements [packaged Windows QA](../README.md) and does not replace CI or required reviews.

## First run

Use Windows 11 x64 Pro, Enterprise or Education, 24H2 or newer, with virtualization, enough memory for an 8 GB guest, Git and Python 3.11+. The guest needs WebView2. Run the following in a normal PowerShell session from the checkout root.

1. Check `wsb list`. If unavailable, follow [Microsoft's Windows Sandbox setup](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-install/), restart if requested, then open Windows Sandbox once to let Windows install its client. Close that empty guest. The launcher never enables features, restarts Windows or drives the host desktop.
2. Run setup explicitly. It downloads the pinned x64 Node.js 24 LTS and embedded Python 3.12 guest binaries from their publishers and checks SHA-256 before caching them. See [the launcher](run.py) for exact versions, URLs and hashes.
3. Build the app separately or extract a trusted NSIS installer before running a check. [Build and package commands](../../../README.md#test-and-package)

```powershell
$qa = 'tools/qa/local-sandbox/run.py'
python -B $qa setup
python -B $qa smoke
python -B $qa library
```

Smoke and Library default to `src-tauri/target/release/rusty-log-explorer.exe`. To use a separate package, set `$appDir` to its extraction directory and pass `--exe "$appDir/rusty-log-explorer.exe"`. Build again after changing application code. The printed checkout revision identifies the QA sources and the SHA-256 identifies the actual binary.

- **smoke** opens the native picker, previews a synthetic log without GPS and follows the receiver minimum to the exact sample. `smoke.json` records the guest Node.js version.
- **library** runs the [existing Library suite](../library/check.mjs) including the map, comparison, migration, archive, preview and restart checks.
- **Offline launcher tests** run with `python -B tools/qa/local-sandbox/test_run.py -b`. They need no setup, guest, package or network.

## Synthetic Models check

Set `$appDir` to the NSIS extraction from a build of the matching QA checkout. Keep `rusty-log-explorer.exe` beside `NOTICE.md`, `LICENSE` and the `licenses/` folder. Models requires an explicit executable path and checks the bundled files against the checkout.

```powershell
python -B $qa models --exe "$appDir/rusty-log-explorer.exe"
```

The [Models suite](../models/check.mjs) exercises ZIPs, comparison, dependency navigation, verified copy export and telemetry isolation using synthetic inputs and simulated file picker responses. Run the [genuine-model release smoke test](../../../README.md#release-a-windows-build) separately. Keep private models out of this launcher.

## Trusted-build opt-in

If the guest blocks startup of a known test build, use a trusted checkout and obtain the expected executable SHA-256 from independently verified build evidence. For a verified CI package, use `executable` in the matching `models.json` report. Set `$expectedSha256` to the 64-character hexadecimal digest and confirm it matches the extracted file before opting in.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath "$appDir/rusty-log-explorer.exe"
python -B $qa models --exe "$appDir/rusty-log-explorer.exe" --trusted-build-sha256 "$expectedSha256"
```

The flag works with `smoke`, `library` and `models`. It requests that Smart App Control be turned off across the entire disposable guest for that run. The launcher requires the guest to start in **On** and verifies **Off** before launching the executable. The SHA-256 pins the test executable and is checked before staging, in the guest and in the final evidence. Use only trusted QA tools and synthetic fixtures in the offline guest. The default uses normal guest protections. All launcher policy changes are guest-only. [Microsoft Smart App Control FAQ](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions)

## While a check runs

The [Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli) opens a visible client that may take focus on launch. Keep the client connected and unminimized. You can work in other windows. Avoid typing or clicking in the guest. A disconnected guest may never start the logon command.

Only the staged input folder (read-only) and that run's evidence folder (writable) are shared. Networking and clipboard redirection are disabled. The launcher adapts the hosted-runner precondition in the staged JavaScript only. It checks the Sandbox user, guest directory and run ID. Only the guest configures WebView2 and permits the restarted picker to take focus. Use the staged synthetic fixtures and keep private files and credentials on the host.

## Results and troubleshooting

The guest prefers a registered WebView2 runtime with an executable. If the machine registration points to a missing executable and no registered user runtime works, the guest selects the newest installed machine runtime under `Program Files (x86)\Microsoft\EdgeWebView\Application`. It sets `BrowserExecutableFolder` for `rusty-log-explorer.exe` only, leaves existing policies intact and downloads nothing. On fallback, `result.json` records the original `registeredWebview` and selected `webview` versions.

- Check the command exit code and printed run directory under `%LOCALAPPDATA%\RustyLogExplorer-QA\sandbox\runs`. The input manifest records the revision and hashes. The evidence folder contains guest and process logs, screenshots, a suite report and a final receipt. Trust a pass only when the host verifier exits successfully. Nothing is uploaded.
- For a trusted-build run, the receipt records the guest policy state before and after the request, the policy refresh result, the executable and payload digests, and the isolation checks. Check `guest.log` and `result.json` if the digest, guest protections or policy refresh checks stop the run. Models evidence also includes input and exported copy hashes in `models.json`.
- If no receipt appears, check `guest.log` and the client. A missing guest WebView2 runtime requires an updated Sandbox image. Use `--timeout 900` for a slower machine (default 600 seconds). The launcher stops its own guest on success, failure or timeout. After a forced interruption, compare `wsb list` with the ID in `input/run.json` and stop only that ID with `wsb stop --id <id>`.
- Rerun `setup` after switching revisions or on a missing or corrupt cache entry. Versions are keyed by digest. Guest scripts and fixtures are always staged directly from the active checkout. If the hosted guard changes, review the local adapter instead of setting CI environment variables.
- After closing the guest, remove completed run directories when their evidence is no longer useful. The separate `sandbox/cache` directory can be removed and recreated by setup. Preserve other local files.
