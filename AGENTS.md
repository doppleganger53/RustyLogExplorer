# Working in RustyLogExplorer

The standalone GitHub repository is the source of truth. Read [ROADMAP.md](ROADMAP.md), the [README](README.md) and the active milestone issue before starting. Verify the Git root and status. Keep reference repositories read-only.

## Agent assignments

Use the exact model and reasoning effort in this table. Preserve the table verbatim across plan changes unless the user revises it. The planning role uses the model ID `gpt-6.2-astra` and `xhigh` effort. Give each worker a bounded task, owned files, acceptance criteria and relevant references. The main orchestrator integrates and verifies the combined result.

| Work | Model | Reasoning | Deliverable |
|---|---|---|---|
| Locate reference behavior and test fixtures | `gpt-6.2-sol` | `medium` | Source locations, expected outputs and gaps. Use `gpt-6-luna` at `low` for mechanical inventories with a known format. |
| Plan a milestone or a Rust-to-UI interface | `gpt-6.2-astra` | `xhigh` | A short task split, data contract and acceptance checks. |
| Implement a bounded feature | `gpt-6.2-sol` | `high` | Working reader, chart, map or logbook change with targeted tests. |
| Independently verify behavior | `gpt-6.2-sol` | `high` | Reproduce the user workflow in the packaged app, check sample accuracy and report regressions. Use a separate agent from the implementer. |
| Inspect Windows appearance and interactions | `gpt-6.1-terra` | `medium` | Check layout, focus, DPI scaling and chart or map gestures against the acceptance criteria. |
| Diagnose a difficult problem across components | `gpt-6.2-astra` | `xhigh` | Use measurements to isolate a persistent bottleneck or resolve conflicting correctness evidence. Escalate only when the result would change the implementation. |

## GitHub workflow

- From milestone 2 onward, plan independent workstreams at kickoff. Record owners, dependencies, shared contracts and acceptance cases in the milestone issue. Dispatch work concurrently where it saves time. Keep one owner for a shared interface and integrate dependent changes in order. Independent QA can capture the Sloppy baseline while implementation proceeds, then test the combined Rust build.
- Each roadmap milestone has one tracking issue. Keep acceptance checks, linked PRs, blockers and the next task there. Use a separate linked issue for a defect or follow-up that needs an independent fix or outlives the milestone.
- Use a short-lived branch and a linked draft PR for each reviewable change. Summarize behavior, tests, known gaps and the last verified commit.
- Run the same build and automated tests from the README on Windows CI for PRs and default-branch pushes. Use synthetic or generated fixtures in Git and CI. Keep personal telemetry, coordinates, local paths and credentials off GitHub.
- For a packaged desktop change, exercise the user workflow in the actual app. Distinguish parser, browser, packaged and performance evidence. Document enough in the PR for someone else to reproduce each result.
- Every milestone requires a direct SloppyLogExplorer-to-RustyLogExplorer comparison. Independent QA first inventories the reference workflow's controls and defaults. Follow the [milestone acceptance procedure](ROADMAP.md#like-for-like-milestone-acceptance) and record evidence in its issue or PR before closing it.
- When an acceptance criterion has plausible competing interpretations or conflicting evidence, ask the user to review the specific case and wait for their decision on that check. Record their resolution and retest. Unrelated work may continue.
- At handoff, update the active issue with the branch or PR, verified revision, results, blockers and next task. Close the milestone once acceptance passes and its changes have merged. Update the roadmap for scope decisions.
- Check notices before adapting reference code or assets. Preserve required licenses and attribution. Keep the repo buildable without Codex, a sibling checkout or private fixtures.
