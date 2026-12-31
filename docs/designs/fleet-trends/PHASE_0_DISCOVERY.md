# Phase 0 · Requirements and decision matrix

[Domain glossary](DOMAIN_GLOSSARY.md) · [Approved scope and use cases](PHASE_0_SCENARIOS.md) · [Phase plan](FLEET_PHASE_PLAN.md)

**Review the glossary first.** Each row links one general decision to the use cases it affects. The approved scope supplies the starting point. The choices below are prompts for discussion.

## Decisions established by the approved scope

| Requirement | Use cases | Decision |
| --- | --- | --- |
| Traceability | UC1, UC2, UC3 | Trace findings and comparisons to the contributing flights and CSV samples. |
| Independent exploration | UC3 | Changing an exploratory selection leaves monitoring settings intact. |
| Identification | UC4 | Link aircraft aliases and identify sensors from recorded channels. Treat all sensors consistently. |
| Flight integrity | UC4 | The Library owns the full flight. Refining an anomalous flight’s analysis window affects Trends alone. |
| Equipment changes | UC4 | Start a new period for affected sensors and preserve unrelated history. |
| Monitoring settings | UC5 | Allow aircraft and sensor overrides of fleet defaults. Show the effective setting and its source. |
| Reporting | UC6 | Use the aircraft’s selected columns for Excel, Google Sheets and Markdown. Export choices leave analysis unchanged. |

## Decisions to review

Record the agreed answer in the last column. Phase 1 defines the detailed calculations and rules.

| ID | Use cases | Requirement | General decision | Answer |
| --- | --- | --- | --- | --- |
| D1 | UC1, UC2 | Detect concerns | Which patterns warrant a finding, such as a spike, sustained change or gradual drift? | Open |
| D2 | UC1, UC2 | Assess findings | Which details must be visible at a glance, and what can appear on demand? | Open |
| D3 | UC1, UC2, UC3 | Show coverage | How should pilots see the age and amount of evidence behind a result? | Open |
| D4 | UC1, UC2, UC3 | Handle limited evidence | When should Trends show measurements but withhold a conclusion? | Open |
| D5 | UC2, UC3 | Measure performance | Which measures are essential for the first iteration? | Open |
| D6 | UC3 | Select comparison periods | Should pilots select by date range, flight count, equipment period or a combination? | Open |
| D7 | UC3 | Explore results | Which attributes should pilots be able to filter or group by? | Open |
| Q1 | UC1–UC6 | Define workload | What recording, flight and sensor counts represent typical and large fleets? | Open |
| Q2 | UC1, UC2, UC3 | Set responsiveness expectations | What wait times are acceptable for loading, refreshing and interacting with results? | Open |
