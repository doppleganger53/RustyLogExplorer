# Optional Windows Sandbox QA

Use a disposable Windows desktop to check a trusted packaged build with synthetic data. This is an opt-in development tool. No other build, test, release or agent workflow needs it. Local evidence supplements [packaged Windows QA](../README.md) and does not replace CI or required reviews.

## First run

Use Windows 11 x64 Pro, Enterprise or Education, 24H2 or newer, with virtualization, enough memory for an 8 GB guest, Git and Python 3.11+. The guest needs WebView2. Run the following in a normal PowerShell session from the checkout root.

1. Check `wsb list`. If unavailable, follow [Microsoft's Windows Sandbox setup](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-install/), restart if requested, then open Windows Sandbox once to let Windows install its client. Close that empty guest. The launcher never enables features, restarts Windows or drives the host desktop.
2. Run setup explicitly. It downloads the pinned x64 Node 22 and embedded Python 3.12 guest binaries from their publishers and checks SHA-256 before caching them. See [the launcher](run.py) for exact versions, URLs and hashes.
3. Use [the normal release build](../../../README.md#test-and-package) or pass the extracted `rusty-log-explorer.exe` from a trusted NSIS build. The launcher never builds the app or runs the installer.

```powershell
$qa = 'tools/qa/local-sandbox/run.py'
python -B $qa setup
python -B $qa smoke
python -B $qa library
```

The default executable is `src-tauri/target/release/rusty-log-explorer.exe`. For a separate package, use `python -B $qa smoke --exe "$appDir/rusty-log-explorer.exe"` with `$appDir` set to the extraction directory. Build again after changing application code. The printed checkout revision identifies the QA sources and the SHA-256 identifies the actual binary.

- **smoke** opens the native picker, previews a synthetic log without GPS and follows the receiver minimum to the exact sample.
- **library** runs the [existing Library suite](../library/check.mjs) including the map, comparison, migration, archive, preview and restart checks.
- **Offline tooling tests** run with `python -B tools/qa/local-sandbox/test_run.py -b`. They need no setup, guest, package or network.

## While a check runs

The [Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli) opens a visible client that may take focus on launch. Keep the client connected and unminimized. You can work in other windows. Avoid typing or clicking in the guest. A disconnected guest may never start the logon command.

Only the staged input folder (read-only) and that run's evidence folder (writable) are shared. Networking and clipboard redirection are disabled. The launcher adapts the hosted-runner precondition in the staged JavaScript only. It checks the Sandbox user, guest directory and run ID. Only the guest configures WebView2 and permits the restarted picker to take focus. No Computer Use skill or GitHub credentials are needed.

## Results and troubleshooting

- Check the command exit code and printed run directory under `%LOCALAPPDATA%\RustyLogExplorer-QA\sandbox\runs`. The input manifest records the revision and hashes. The evidence folder contains guest and process logs, screenshots, a suite report and a final receipt. Trust a pass only when the host verifier exits successfully. Nothing is uploaded.
- If no receipt appears, check `guest.log` and the client. A missing guest WebView2 runtime requires an updated Sandbox image. Use `--timeout 900` for a slower machine (default 600 seconds). The launcher stops its own guest on success, failure or timeout. After a forced interruption, compare `wsb list` with the ID in `input/run.json` and stop only that ID with `wsb stop --id <id>`.
- Rerun `setup` after switching revisions or on a missing or corrupt cache entry. Versions are keyed by digest. Guest scripts and fixtures are always staged directly from the active checkout. If the hosted guard changes, review the local adapter instead of setting CI environment variables.
- After closing the guest, remove completed run directories when their evidence is no longer useful. The separate `sandbox/cache` directory can be removed and recreated by setup. Preserve other local files.
