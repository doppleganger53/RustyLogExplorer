# Working in RustyLogExplorer

The standalone GitHub repository is the source of truth. Check the Git root and working tree before editing. Read the relevant issue when one exists. Keep reference checkouts read-only, follow [third-party notices](NOTICE.md), and preserve a build that works from a fresh checkout. Use synthetic fixtures and keep personal telemetry, coordinates, local paths, and credentials out of GitHub.

## Find the instructions for your task

| Task | Start here |
| --- | --- |
| Build, test, or package the app | [Windows build prerequisites](README.md#build-from-source) and [test commands](README.md#test-and-package) |
| Verify a changed desktop workflow or check Sloppy compatibility | [Packaged QA by workflow](tools/qa/README.md) |
| Change or verify the local ETHOS decoder | [Model Explorer checks](tools/qa/README.md#model-explorer-verification) and [format evidence](docs/models/FORMAT.md) |
| Set up or run optional local Windows Sandbox QA | [Local Sandbox guide](tools/qa/local-sandbox/README.md) |
| Investigate a performance change | [Windows benchmark procedures](tools/qa/benchmarks/README.md) |
| Publish an installer | [Release a Windows build](README.md#release-a-windows-build) |
| Look up an existing compatibility decision or rewrite result | [Completed rewrite](ROADMAP.md) |

## Track and verify work

Develop Model Explorer and ETHOS decoder fixes in RustyLogExplorer. Track them under the [Model Explorer roadmap](https://github.com/doppleganger53/RustyLogExplorer/issues/90). The [standalone Inspector retirement](https://github.com/doppleganger53/sloppy-ethos/issues/164) is tracked separately.

Local Sandbox QA is optional. When requested, check availability, provision or refresh the external working files using the guide, and report the tested executable and results. If unavailable, continue with the usual verification routes. Never fall back to driving the host desktop. Local runs cannot replace required QA, review or CI.

- Use an issue when work needs triage, a decision, or multiple PRs. A small, self-contained change can go straight to a PR. Use a short-lived branch and open a draft PR. Link any issue that tracks it.
- When working an issue, maintain the open status appropriately (Backlog/In-progress/In-review)
- Use targeted checks for routine changes. Exercise changed desktop behavior in the packaged app. Require independent packaged Windows QA for higher-risk changes such as moving files, migrations, or writing existing logbooks. Use disposable data for write checks.
- Require the **PR verification** check to pass before merging. See [CI check selection](README.md#ci-check-selection) when changing workflow ownership. Use a fresh Sloppy comparison for a specific compatibility question. Use benchmarks when reviewing a relevant performance claim.
- Record the verified revision, checks, and known gaps in the PR. Distinguish parser, browser, packaged app, and timing results. Update the linked issue when it needs a decision or follow-up. Ask the maintainer to resolve competing acceptance expectations and rerun the affected check after the decision.
