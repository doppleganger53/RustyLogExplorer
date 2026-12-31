# Start Phase 1 · Fleet and Trends

Copy this prompt into a fresh RustyLogExplorer session.

```text
Start Phase 1 of the RustyLogExplorer Fleet and Trends redesign. Phase 0 is approved. Work on the conceptual domain model and analytical rules only. Leave UI prototypes, storage design and implementation for later phases.

Check the Git root, branch and working tree. Read AGENTS.md and preserve local edits. The design branch is docs/fleet-trends-design. Use the latest local files in docs/designs/fleet-trends/ as the source of truth.

Read FLEET_GUIDING_PRINCIPLES.md, DOMAIN_GLOSSARY.md, PHASE_0_SCENARIOS.md, PHASE_0_DISCOVERY.md including its deferred details, and the Phase 1 section of FLEET_PHASE_PLAN.md. Check for any Phase 1 work already present and resume at the first unresolved decision.

If starting fresh, draft a concise conceptual diagram from the approved facts. Show ownership, identities, relationships and cardinalities. Flag unknowns. Start the discussion with channel identity across recordings. What evidence should let a pilot treat two CSV columns as the same channel when a name or position changes?

For each decision that affects pilot behavior, briefly explain the goal, practical choices, trade-offs and your recommendation. Ask one focused question and wait for my answer. Never assume a default. Record each agreed answer in the relevant Phase 1 document before moving on. Keep decisions general across aircraft and channels. Use small synthetic examples when helpful and keep real telemetry private.

Preserve the approved boundaries.
- Use telemetry CSVs alone. Every aircraft with a recording in the open Telemetry Library belongs to the fleet. The Library identifies flights and owns their full intervals. Channels can be tracked without a confirmed sensor.
- Keep sample eligibility, selection and coverage separate. Only a pilot marking an individual sample as an anomaly excludes it. Preserve the reading. Report every calculable conclusion with coverage and distinguish missing inputs from no detected concern.
- Use full aircraft history. Only the latest applicable equipment change restarts an affected trend. Earlier values remain inspectable. Period comparisons are deferred.
- Preserve independent exploration, the hierarchical Inbox and the one-row-per-aircraft Fleet Matrix. Follow D7a–D7c for their distinct filters and grouping. Keep Fleet Management to Identify, Resolve and Configure. Logbooks are exports only. Q2 timings are ideal targets.

Complete the four Phase 1 deliverables in the design folder.
1. Conceptual diagram and any necessary shared glossary updates.
2. Statistics catalog for all seven D5 statistics, including inputs, grain, dimensions, units, calculations, aggregation, coverage and traceability to CSV samples.
3. Business rules covering references, thresholds, finding onset and recovery, dismissal after reevaluation, aircraft status and counts, equipment changes, setting precedence, recomputation, temporary filters and exports.
4. Reproducible worked examples for an isolated event, gradual change, exploration without a finding, a pilot-marked anomaly and missing inputs that prevent evaluation. Show inputs, calculations and expected results.

Check the Phase 1 exit criteria against the approved use cases and decisions. Verify the examples, run python -B tools/ci/checks.py docs and git diff --check, and summarize unresolved items. Stop for my review before Phase 2. Leave changes unstaged and uncommitted. Do not push or update a PR.
```
