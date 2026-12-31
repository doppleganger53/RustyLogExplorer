# Continue Fleet and Trends discovery

Copy the following prompt into a fresh RustyLogExplorer session.

```text
Continue Phase 0 of the RustyLogExplorer Fleet and Trends redesign. Work on requirements discovery only. I will review and commit the changes.

Check the Git root, branch and working tree. Read AGENTS.md and preserve local edits. The design work started on docs/fleet-trends-design. Use the latest local files under docs/designs/fleet-trends/ as the source of truth.

Read DOMAIN_GLOSSARY.md, FLEET_GUIDING_PRINCIPLES.md, PHASE_0_SCENARIOS.md, the Phase 0 section of FLEET_PHASE_PLAN.md and PHASE_0_DISCOVERY.md.

I approved the scope, six use cases and glossary. The remaining work is the discovery matrix. When this prompt was written, D1–D7 and Q1–Q2 were open. Check the matrix and resume at the first unanswered row. If D1 is still open, start with “Which patterns warrant a finding?” Help me distinguish a single sample, a data point and a trend. Leave thresholds and detailed calculations for Phase 1.

For each decision, briefly state the pilot’s goal, outline practical choices and trade-offs, and give your recommendation. Ask one focused question and wait for my answer. Never assume a default. Record each agreed answer in the matrix before moving on. Keep decisions general across aircraft and channels. Use a concise example only when it helps resolve a choice.

Keep these boundaries in view.
- Design from the approved requirements. Avoid importing implementation details or building workflows around rare exceptions.
- The fleet includes all aircraft with recordings in the open Telemetry Library, even if no flights were identified. The Library owns flight identification and full intervals.
- Use telemetry CSVs alone. Channels can be tracked without a confirmed sensor association. Only the pilot marking an individual sample as an anomaly makes it ineligible. A finding, limited coverage or a change in selection never does.
- Support monitoring and independent exploration for informed pilots. Keep Fleet Management to Identify, Resolve and Configure. Logbooks are exports only.
- Keep real telemetry private and use synthetic examples in repository documents.

After the last decision, check the Phase 0 exit criteria, run the documentation checks and summarize any unresolved constraints or explicitly deferred details. Stop for my review before Phase 1. Leave changes unstaged and uncommitted. Do not push or update a PR.
```
