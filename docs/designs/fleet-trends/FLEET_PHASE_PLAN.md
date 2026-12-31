# Fleet and Trends phase plan

[Guiding principles](FLEET_GUIDING_PRINCIPLES.md) · [Domain glossary](DOMAIN_GLOSSARY.md) · [Scope and use cases](PHASE_0_SCENARIOS.md) · [Discovery matrix](PHASE_0_DISCOVERY.md)

**Phase 0 is in progress.** The pilot has approved the scope and use cases. Review the domain glossary next, then resolve open requirements in the discovery matrix.

## 0. Discover needs and agree on scope

Use the approved goals and use cases to bound discovery. Establish the vocabulary first. Then review one general decision at a time, using representative telemetry where it helps distinguish the choices. Record each answer once for all affected use cases.

Maintain the glossary throughout the project. When a definition changes, check the requirements, design artifacts and tests that use it.

### Exit Criteria:

- **[Scope and use cases](PHASE_0_SCENARIOS.md)** — Pilot-approved goals, priorities, responsibilities and deferrals. Each use case identifies the pilot’s question, the goal it serves and an observable success condition.
- **[Domain glossary](DOMAIN_GLOSSARY.md)** — Agreed definitions for discovery, including the distinctions between flight and analysis window, channel and sensor, and recorded flights and qualifying observations.
- **[Requirements and decision matrix](PHASE_0_DISCOVERY.md)** — Link each requirement to its use cases and record the decision. Resolve choices that affect scope or constrain the design. Assign any remaining detail to a later phase.
- **Quality requirements in the matrix** — Representative fleet sizes, response-time expectations, data integrity constraints and the evidence needed to trace a result.

## 1. Define the domain and analytical rules

Build the conceptual model from the [glossary](DOMAIN_GLOSSARY.md) and agreed discovery decisions. Define identity, relationships, cardinalities and ownership. Document how aliases, equipment changes and settings affect history.

Use the following questions to define analytical behavior before choosing a storage layout.

| Concept | Decision to make |
| --- | --- |
| Grain | What does one observation represent at each step from raw sample to flight measurement to fleet summary? |
| Dimensions | How can pilots select, group and compare data by aircraft, flight, time, sensor and equipment period? |
| Measures | Which values answer the approved questions? Specify units, time windows and definitions for each measure, including any sustained values or measures of variability. |
| Aggregation | How are results combined across flights? For example, should a longer flight carry more weight in a period average? |
| Comparability | Which measurements can share a reference? How do operating conditions, analysis windows and equipment changes affect eligibility? |
| Coverage | How do elapsed time, recorded flights and qualifying observations affect the conclusion? Define behavior for sparse, missing and stale data. |
| Lineage | How can a pilot trace a summary or finding to its contributing flights, source samples, settings and calculation? |

Define how references are formed, when findings appear or clear, which settings take precedence and which results an edit recomputes. Distinguish temporary exploration filters from saved monitoring rules. Specify which data each export uses.

### Exit Criteria:

- **Conceptual diagram** — Identities, ownership, relationships and cardinalities using the shared glossary. Add any terms introduced by the analytical rules to the glossary.
- **Measure catalog** — For each measure, specify grain, dimensions, units, calculation, aggregation, eligibility, coverage and lineage back to CSV samples.
- **Business rules** — Reference selection, finding onset and recovery, equipment boundaries, setting precedence, recomputation after edits, temporary filters and export selection.
- **Worked examples** — Inputs, calculation steps and expected results for an isolated event, gradual change, exploration without an alert and insufficient evidence. The pilot and developer can reproduce each result and verify agreement across views.

## 2. Design and validate the pilot experience

Prototype finding investigation (UC2) and independent exploration (UC3) using private telemetry. Let the pilot start in Fleet Health or Fleet Matrix, narrow the selection, inspect a contributing flight in Telemetry and return. Include a window adjustment, an equipment change, a monitoring override and an export. Label simulated results.

Evaluate the prototype with an informed pilot.

- **Information density.** Can the pilot scan aircraft, values, units, changes and coverage together at the intended screen sizes?
- **Exploration.** Can the pilot filter, sort, group and compare measurements efficiently without changing monitoring rules?
- **Context.** Do the selected aircraft, sensor, flight, period and filters survive a trip to the underlying evidence and back?
- **Progressive disclosure.** Are the comparison and its limits clear at a glance, with rules, calculations and contributing samples accessible on demand?
- **Responsiveness.** Exercise representative large selections and identify interactions that need measurement against real queries in Phase 3.

### Exit Criteria:

- **Interaction flows** — Entry points, actions, visible results and return paths for UC1–UC6. Specify which selections persist, what appears at a glance and what opens on demand.
- **Interactive prototype** — Finding investigation and independent exploration using private telemetry, plus an anomalous flight window adjustment, equipment change, monitoring override and export. Clearly label simulated results.
- **Pilot review record** — Approved workflows, outcomes against the five evaluation criteria above, and interactions requiring performance tests. Update the Phase 1 rules and worked examples for any agreed behavior changes.

## 3. Design the implementation and verification strategy

- Define component responsibilities and dependencies. Record consequential design decisions with the alternatives considered and the trade-offs that drove the choice.
- Map the domain to a relational schema with keys, constraints and transaction boundaries. Keep measurements and settings queryable. Define the shared calculation and query contracts that support findings, interactive comparisons and drill-down to CSV samples.
- Define contracts for Library flight data, Fleet Management edits and exports. Trace a new recording and a settings change through the system, including refresh, interruption and retry.
- Set measurable targets for first load, incremental refresh, filtering, grouping and drill-down. Test representative queries against typical and large histories before committing to indexing or caching strategies.
- Link each use case to its business rules, expected results and planned tests. Use synthetic fixtures in the repository and keep personal telemetry local.

### Exit Criteria:

- **Architecture diagram and decision records** — Component responsibilities, dependencies, alternatives considered, trade-offs and evidence supporting consequential choices.
- **Relational schema and data dictionary** — Tables, columns, types, keys, constraints and transaction boundaries. Identify authoritative inputs, derived results and when each must be recomputed.
- **Interface contracts and sequence diagrams** — Inputs, outputs and failure behavior for Library data, fleet edits, analysis queries and exports. Trace import and settings changes through refresh, interruption and retry.
- **Performance study** — Workload sizes, target and measured response times for each operation above, and the resulting indexing or caching decisions.
- **Verification plan** — Map every approved use case to business rules, fixtures, expected results and planned tests. Define testable acceptance criteria for the first increment.

## 4. Implement and verify in increments

| Increment | Use cases | End-to-end acceptance |
| --- | --- | --- |
| Shared measurements | UC1, UC2, UC3 | Follow a Library flight through one measurement to a comparison and back to the CSV samples. Reprocessing unchanged input produces the same result. |
| Monitoring and investigation | UC1, UC2 | Distinguish findings from insufficient evidence. Inspect the supporting rule, reference and flight in Telemetry, then return to the investigation. |
| Exploratory analysis | UC3 | Compare two periods without an alert. Verify values and coverage against the worked example. Returning from Telemetry restores the selection and monitoring stays unchanged. |
| Fleet Management | UC4, UC5 | Exercise Identify, Resolve and Configure. Verify the intended results change, unrelated results stay stable and settings survive restart. |
| Logbook exports | UC6 | Excel, Google Sheets and Markdown agree on selected columns, rows, values and units. A failed export leaves analysis unchanged. |

Verify each increment against the worked examples and the packaged desktop workflow before building on it.

### Exit Criteria:

- **Design updates for each increment** — Record any departures from the approved design, their rationale and the affected rules, diagrams, contracts or examples. Keep those artifacts consistent with the implementation.
- **Automated acceptance tests** — Synthetic inputs, expected outputs and assertions covering the use cases assigned to the increment, including which results must remain unchanged.
- **Increment verification record** — Tested revision, packaged workflow, expected and observed results, and test outcomes. Demonstrate that the increment meets its acceptance criteria before starting dependent work.

## 5. Validate the release

Run the approved use cases together on a representative fleet. Verify that processing the same recordings in one batch or over several reviews produces the same analytical results for the same settings and evaluation date. Check sparse histories, performance targets and recovery after interruption. Validate external writes with disposable destinations.

### Exit Criteria:

- **Release acceptance report** — Candidate revision, end-to-end results for UC1–UC6, pilot acceptance and links to passing required QA and CI checks.
- **Analytical validation report** — Matched inputs, settings, evaluation date and results demonstrating equivalent batch and incremental analysis. Include sparse-history cases and measured performance against the Phase 3 targets.
- **Recovery and limitations record** — Interruption and retry results, export checks against disposable destinations, and any remaining limitations with their effect on pilots.
