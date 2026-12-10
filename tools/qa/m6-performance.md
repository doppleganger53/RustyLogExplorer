# Milestone 6 Windows performance checks

Run each comparison on GitHub-hosted Windows with the generated fixtures. Each benchmark runs its paired applications sequentially on the same runner and alternates app order across trials. Use [the milestone issue](https://github.com/doppleganger53/RustyLogExplorer/issues/6) for historical observations and scope decisions.

## Choose a package

Use a completed, successful [Windows workflow run](https://github.com/doppleganger53/RustyLogExplorer/actions/workflows/windows.yml) with a retained `RustyLogExplorer-Windows-x64-ci-<attempt>` artifact. Earlier runs used `RustyLogExplorer-Windows-x64`. Use the full SHA checked out by the desktop packaging job. The run's headSha works for a main-branch push. In a pull request run, the API can report the branch head while the job builds the merge revision. Use the commit from `ci-provenance.json` or the full SHA following `git log -1 --format=%H` in the desktop job's checkout log.

```powershell
$buildRun = '48564761380'
$buildSha = gh run view $buildRun --json headSha --jq .headSha
gh workflow run m6-library-benchmark.yml -f "build_run_id=$buildRun" -f "build_sha=$buildSha"
```

Use the same inputs with m6-heatmap-benchmark.yml or m6-dense-and-size.yml. The example selects the post-PR #17 build. Set the run ID to the version you intend to measure. Each workflow verifies the package and includes package-provenance.json in its evidence. Report the package revision, harness revision, benchmark run and any timing-boundary differences with each result.

## Paired workloads

| Workflow | Timed action | Checks and conditions |
| --- | --- | --- |
| Matched library open and refresh | Open a fresh synthetic library, refresh unchanged, then refresh after adding one recording. Record browse and site-index readiness separately. | Match the 992 × 728 client at DPR 1 and pre-read the same files. Check 1,008/1,008/1,009 browsable recordings, 1,014/1,014/1,015 indexed inputs, cache reuse and both site memberships. Sloppy is the pinned Qt source with the runner dependencies. |
| Packaged dense log and installed size | Confirm the same file in each native picker and time to an inspectable chart. Record app launch and persistent app-file sizes separately. | Use the generated 85,343-row CSV, Voltage, Current and RSSI, and a 992 × 728 client at DPR 1. Check the 4.2 V dip, missing voltage and 130 A spike at zero-based rows 12,001–12,003. Record each plot's actual dimensions. Compare the Rusty NSIS installation with Sloppy's pinned PyInstaller one-file build and release documents. |
| Matched heatmaps | Time Generate Heatmap through a pickable 2D overlay. Time fresh and repeated 3D selection separately. | Use the shared M3 fixture, 5 m grid, controlled tiles and 1100 × 700 draw buffers at DPR 1 under D3D11 WARP. Verify four ground cells, all eight GPS height bands and settled 3D screenshots. Sloppy is the pinned Qt source with the runner dependencies. |

The size manifests include the packaged app files. Shared WebView2, per-user state and transient PyInstaller extraction sit outside those totals. Download size is a separate measurement. The [M3 comparison](https://github.com/doppleganger53/RustyLogExplorer/issues/3#issuecomment-7571637943) reports the earlier 2D query and overlay timings, which used different Generate and readiness boundaries. Standard Windows CI checks current-package 2D aggregates and visible behavior.

## Hosted display diagnostics

Chart displayed-frame qualification accepts the same package inputs. The native Windows display qualification workflow runs a standalone positive control. Both are optional dispatches. A hosted runner that cannot attribute displayed events leaves the frame target ungraded. The authorized 165 Hz result in the milestone issue applies to its recorded package and local setup. Keep private local traces outside GitHub.
