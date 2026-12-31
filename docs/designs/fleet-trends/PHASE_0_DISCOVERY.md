# Phase 0 · Requirements and decision matrix

[Domain glossary](DOMAIN_GLOSSARY.md) · [Approved scope and use cases](PHASE_0_SCENARIOS.md) · [Phase plan](FLEET_PHASE_PLAN.md)

**Phase 0 approved.** The pilot approved the scope, six use cases, glossary and discovery decisions below.

## Decisions established by the scope and glossary

| Requirement | Use cases | Decision |
| --- | --- | --- |
| Fleet membership | UC1–UC6 | The fleet comprises all aircraft with recordings in the open Telemetry Library. Membership does not depend on flight count or the current filters. |
| Data sources | UC1–UC6 | Use telemetry CSVs alone for flight and sensor data. The Telemetry Library identifies flights and owns their full intervals. |
| Traceability | UC1, UC2, UC3 | Trace each result to its aircraft, channel, contributing flights and CSV samples. For derived results, show the statistic and calculation. For findings, show the rule, effective settings and applicable reference. |
| Independent exploration | UC3 | Changing an exploratory selection leaves monitoring settings intact. |
| Identification | UC4 | Link aircraft aliases and track channels across recordings, even without a confirmed sensor association. |
| Flight integrity | UC4 | Refining an analysis window affects Trends alone and preserves the full recorded flight. |
| Sample eligibility | UC1–UC4 | Only the pilot marking an individual sample as an anomaly makes it ineligible. Preserve the original reading. Findings, dismissal, limited coverage and selection changes leave eligibility unchanged. |
| Equipment changes | UC4 | Start a new equipment period for affected sensors or channels and preserve unrelated history. |
| Monitoring settings | UC5 | Allow aircraft and sensor overrides of fleet defaults. Show the effective setting and its source. |
| Reporting | UC6 | Logbooks are exports only. Use the aircraft’s selected columns for Excel, Google Sheets and Markdown. Export choices leave analysis unchanged. |

## Discovery decisions

| ID | Use cases | Requirement | General decision | Answer |
| --- | --- | --- | --- | --- |
| D1 | UC1, UC2 | Detect concerns | Which patterns warrant a finding? | Monitoring rules can flag isolated spikes, sustained changes and gradual drift. A finding can arise from a single sample, a data point or a trend. |
| D2 | UC1, UC2 | Assess findings | Which details must be visible at a glance, and what can appear on demand? | At a glance, show the aircraft, channel, nature of the concern, observed value and unit, comparison reference, when the concern occurred and a coverage summary. On demand, show the monitoring rule, effective settings, calculation details, contributing flights and individual samples, and historical context. |
| D3 | UC1, UC2, UC3 | Show coverage | How should pilots see elapsed time, recorded flights, samples and data points behind a result? | For monitoring and exploration, show elapsed time, contributing flights out of recorded flights in the selection, and the data point count where applicable. For individual sample findings, show the sample count when more relevant. Provide sample counts, coverage by flight and gaps in the evidence on demand. |
| D4 | UC1, UC2, UC3 | Handle limited evidence | When should Trends show available data points but withhold a conclusion? | Show available data points and coverage. Always report a conclusion when the rule or comparison can be evaluated, even with limited coverage. Distinguish missing inputs that prevent evaluation from no concern detected. Let the pilot mark an individual finding as dismissed for any reason without changing sample eligibility. |
| D5 | UC2, UC3 | Analyze performance | Which statistics are essential for the first iteration? | Include minimum, maximum, mean, median, range, standard deviation and percentiles. Phase 1 defines the calculations and which percentiles to use. |
| D6 | UC1, UC2, UC3, UC4 | Define trend history | Which history contributes to a trend, and can pilots compare periods? | Defer period comparisons. Use the aircraft’s full recorded history for each trend. Only an equipment change restarts the trend for the affected sensors or channels, from the most recent applicable change. Keep earlier values available for inspection and unrelated trends continuous. |
| D7a | UC1, UC2 | Organize findings | How should the Fleet Health Inbox organize findings? | Use a collapsible hierarchy of Aircraft → Sensor → Channel → Finding. Keep channels and their findings accessible even without a confirmed sensor association. |
| D7b | UC1, UC3 | Scan the fleet | What should the separate Fleet Matrix show and how should pilots narrow it? | Show one row per aircraft without grouping. Keep sensor, channel and statistic detail out of the overview. Let pilots hide, reorder, sort by and filter on any of the nine [Fleet Matrix columns](#fleet-matrix-columns). Allow pilots to combine filters across columns and clear all filters at once. Filters narrow the view without changing trend calculations. |
| D7c | UC1, UC2 | Narrow the Inbox | Which filters or alternate views should the Inbox offer? | Use only the D7a hierarchy. Offer two filters, independently or together, by finding status (open, dismissed or all) and finding type (sample, data point or trend). |
| Q1 | UC1–UC6 | Define workload | What counts of aircraft, recordings, flights, channels and samples represent typical and large libraries? | Use the [representative workloads](#representative-workloads) for design and validation. Include recordings with zero, one and multiple flights in each library. |
| Q2 | UC1, UC2, UC3 | Set responsiveness expectations | How quickly should pilots be able to load, refresh and interact with results? | Aim for the [response-time targets](#response-time-targets) for each workload. Keep the interface responsive, show progress for operations taking more than one second, allow cancellation of lengthy analysis and preserve existing results during refresh. |

## Fleet Matrix columns

| Column | Meaning | Filter |
| --- | --- | --- |
| Aircraft | Aircraft identity. | Text search |
| Status | Overall monitoring status for the aircraft. | Select one or more statuses |
| Open findings | Count of undismissed findings across monitoring rules. | Numeric comparison |
| Flagged trends | Count of distinct trends behind open findings. Multiple findings on one trend count once here. | Numeric comparison |
| Tracked trends | Count of series monitored for trends. | Numeric comparison |
| Dismissed | Count of findings dismissed by the pilot. | Numeric comparison |
| Latest finding | Date of the most recent finding, including dismissed findings. | Date range |
| Last flight | Date of the most recent recorded flight. | Date range |
| Flights | Total number of recorded flights. | Numeric comparison |

## Representative workloads

These synthetic libraries describe typical and large workloads. They set no capacity limits.

| Measure | Typical | Large |
| --- | ---: | ---: |
| Aircraft | 5 | 50 |
| CSV recordings | 500 | 5,000 |
| Recorded flights | 500 | 5,000 |
| Average channels per recording | 20 | 40 |
| Average CSV rows per recording | 3,000 | 3,000 |
| Individual channel samples | 30,000,000 | 600,000,000 |

## Response-time targets

All eight timings are ideal targets. A slower result alone does not fail acceptance.

| Operation | Typical | Large |
| --- | ---: | ---: |
| Analyze the entire library for the first time | 5 s | 1 min |
| Open a previously analyzed fleet | 2 s | 4 s |
| Refresh with no changes | 1 s | 3 s |
| Process one new recording | Under 1 s | Under 1 s |
| Filter, sort or expand nodes | 100 ms | 200 ms |
| Open finding details | 200 ms | 500 ms |
| Display a trend chart | 300 ms | 1 s |
| Open the supporting flight in Telemetry | 1 s | 2 s |

## Deferred details

- **Phase 1** defines thresholds, calculations, percentiles, references, finding onset and recovery, dismissal behavior after reevaluation, and how findings determine aircraft status.
- **Phase 2** validates navigation, including how pilots explore an aircraft without a finding and reach channels without a confirmed sensor.
- **Phase 3** defines benchmark conditions and measures performance against Q1 and Q2.
- **Outside the first iteration** are period comparisons, optional radio model assistance and per-flight notes.
