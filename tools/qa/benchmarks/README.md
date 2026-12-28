# Windows benchmarks

Run benchmarks on GitHub-hosted Windows with the generated fixtures. Each benchmark measures both applications sequentially on the same runner. The library and heatmap benchmarks alternate app order across trials.

## Trends refresh

Use [trends.ps1](trends.ps1) on Windows with PowerShell 7.3 or newer after `npm ci` and `npm run build`. Run it from the checkout root with the storage type of the temporary directory.

```powershell
./tools/qa/benchmarks/trends.ps1 -Storage 'local NVMe, NTFS' -Files 128 -Rows 3600
```

The release test uses generated recordings and a copy of the same starting database for each trial. It measures the backend refresh through publication. It compares cached Full refresh, missing measurements, unchanged incremental refresh and one new recording. The runner alternates configurations, excludes the warm-up and reports five measured trials with memory peaks and snapshot checks. The script header explains how to include a baseline build. Measure UI response separately in a packaged app.

## Choose a package

Use a successful [Windows workflow run](https://github.com/doppleganger53/RustyLogExplorer/actions/workflows/windows.yml) with a retained `RustyLogExplorer-Windows-x64-ci-<attempt>` artifact. Use the full commit from its `ci-provenance.json`. For a push to `main`, the run's head SHA is the packaged commit. Pull request runs package the merge commit.

```powershell
$buildRun = '<successful main-branch Windows run ID>'
$buildSha = gh run view $buildRun --json headSha --jq .headSha
gh workflow run benchmark-library.yml -f "build_run_id=$buildRun" -f "build_sha=$buildSha"
```

Use the same inputs with `benchmark-heatmap.yml` or `benchmark-dense-log.yml`. Each workflow verifies the CI receipt and package hashes and saves `package-provenance.json`. Report the package revision, harness revision, benchmark run and any timing-boundary differences with each result.

## Paired workloads

| Workflow | Timed action | Checks and conditions |
| --- | --- | --- |
| Matched library open and refresh | Open a fresh synthetic library, refresh unchanged, then refresh after adding one recording. Record browse and site-index readiness separately. | Match the 992 × 728 client at DPR 1 and pre-read the same files. Check 1,008/1,008/1,009 browsable recordings, 1,014/1,014/1,015 indexed inputs, cache reuse and both site memberships. Sloppy is the pinned Qt source with the runner dependencies. |
| Packaged dense log and installed size | Confirm the same file in each native picker and time to an inspectable chart. Record app launch and persistent app-file sizes separately. | Use the generated 85,343-row CSV, Voltage, Current and RSSI, and a 992 × 728 client at DPR 1. Check the 4.2 V dip, missing voltage and 130 A spike at zero-based rows 12,001–12,003. Record each plot's actual dimensions. Compare the Rusty NSIS installation with Sloppy's pinned PyInstaller one-file build and release documents. |
| Matched heatmaps | Time Generate Heatmap through a pickable 2D overlay. Time fresh and repeated 3D selection separately. | Use the shared site-map fixture, 5 m grid, controlled tiles and 1100 × 700 draw buffers at DPR 1 under D3D11 WARP. Verify four ground cells, all eight GPS height bands and settled 3D screenshots. Sloppy is the pinned Qt source with the runner dependencies. |

Before timing the heatmap, the harness selects automatic m / km and altitude in metres in Rusty builds with Settings. This matches Sloppy's metre-based hover readouts. It reserves a minimum of 72 CSS pixels for Rusty's summary so the two-line 3D coverage report fits without resizing the map during a trial. Each phase still checks the actual canvas and drawing buffer dimensions.

Size manifests count persistent app files. Shared WebView2, per-user state, transient PyInstaller extraction and download size are outside those totals.
