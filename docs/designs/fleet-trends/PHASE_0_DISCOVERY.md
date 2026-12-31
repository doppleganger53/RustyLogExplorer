# Phase 0 · Requirements and decision matrix

[Domain glossary](DOMAIN_GLOSSARY.md) · [Approved scope and use cases](PHASE_0_SCENARIOS.md) · [Phase plan](FLEET_PHASE_PLAN.md)

**The scope, use cases and glossary are approved.** Review one open decision at a time. Each answer applies to all use cases listed in its row.

## Decisions established by the scope and glossary

| Requirement | Use cases | Decision |
| --- | --- | --- |
| Fleet membership | UC1–UC6 | The fleet comprises all aircraft with recordings in the open Telemetry Library. Membership does not depend on flight count or the current filters. |
| Traceability | UC1, UC2, UC3 | Trace findings and series to their channels, contributing flights and CSV samples. |
| Independent exploration | UC3 | Changing an exploratory selection leaves monitoring settings intact. |
| Identification | UC4 | Link aircraft aliases and track channels across recordings, even without a confirmed sensor association. |
| Flight integrity | UC4 | The Library owns the full recorded flight. Refining its analysis window affects Trends alone. |
| Sample eligibility | UC1–UC4 | Every sample is eligible unless the pilot marks that individual sample as an anomaly. Preserve the original reading. A finding alone never excludes a sample. |
| Equipment changes | UC4 | Start a new equipment period for affected sensors or channels and preserve unrelated history. |
| Monitoring settings | UC5 | Allow aircraft and sensor overrides of fleet defaults. Show the effective setting and its source. |
| Reporting | UC6 | Use the aircraft’s selected columns for Excel, Google Sheets and Markdown. Export choices leave analysis unchanged. |

## Decisions to review

Record the agreed answer in the last column. Phase 1 defines the detailed calculations and rules.

| ID | Use cases | Requirement | General decision | Answer |
| --- | --- | --- | --- | --- |
| D1 | UC1, UC2 | Detect concerns | Which patterns warrant a finding, such as a spike, sustained change or gradual drift? | All  |
| D2 | UC1, UC2 | Assess findings | Which details must be visible at a glance, and what can appear on demand? | Open |
| D3 | UC1, UC2, UC3 | Show coverage | How should pilots see elapsed time, recorded flights, samples and data points behind a result? | Open |
| D4 | UC1, UC2, UC3 | Handle limited evidence | When should Trends show available data points but withhold a conclusion? | Open |
| D5 | UC2, UC3 | Analyze performance | Which statistics are essential for the first iteration? | Open |
| D6 | UC3 | Select comparison periods | Should pilots select by date range, flight count, equipment period or a combination? | Open |
| D7 | UC3 | Explore results | Which attributes should pilots be able to filter or group by? | Open |
| Q1 | UC1–UC6 | Define workload | What counts of aircraft, recordings, flights, channels and samples represent typical and large libraries? | Open |
| Q2 | UC1, UC2, UC3 | Set responsiveness expectations | What wait times are acceptable for loading, refreshing and interacting with results? | Open |
