# Phase 0 · Goals, scope and use cases

**Scope and use cases approved** · [Domain glossary](DOMAIN_GLOSSARY.md) · [Guiding principles](FLEET_GUIDING_PRINCIPLES.md) · [Phase plan](FLEET_PHASE_PLAN.md)

## Problem and goals

Pilots who log telemetry want to review it occasionally or regularly for concerning readings and trends that may signal declining equipment performance. They also want to explore questions of their own, such as whether receiver voltage has become less stable since an equipment change.

Trends is optional. Its intended users understand their aircraft and telemetry. They need to scan a fleet efficiently, compare measurements and inspect the evidence when a result warrants attention.

Priorities for the first iteration, highest first.

1. **Detect** concerning readings and developing trends that warrant investigation.
2. **Explore** performance across flights, time periods and equipment configurations, independently of alerts.
3. **Maintain** meaningful comparisons with minimal effort as aircraft, equipment and monitoring needs change.
4. **Report** flight history through configurable logbook exports.

## Logging and analysis frequency

A pilot might record every flight and review the fleet monthly. Another might record only selected flights and inspect each one immediately. Both should be able to use the available history.

Keep **elapsed time**, **recorded flights** and **qualifying observations** distinct. For example, a 90-day selection might contain ten recorded flights, only six of which have comparable voltage readings. Show those limits alongside the result. The total number of flights flown during those 90 days may be unknown.

## Responsibilities

| Area | Owns |
| --- | --- |
| Telemetry Library | Determine what counts as a flight and its full interval. Browse, inspect and compare telemetry. |
| Trends | Use Fleet Health to surface findings and Fleet Matrix to explore performance. Let pilots trace either view to the underlying readings. |
| Fleet Management | Identify aircraft and sensors, refine comparisons and configure monitoring and logbook columns. |

Telemetry CSVs are the sole input for flight and sensor data. Apply the same workflow to every sensor. A trend window changes only the time span used for analysis. The Library flight and raw samples remain intact.

## High-level use cases

The pilot is the primary actor.

| Use case | Trigger and pilot intent | Observable success | Goal |
| --- | --- | --- | --- |
| UC1 · Assess fleet health | Does anything in the available data warrant attention? | The pilot can scan findings across aircraft, see how recent the evidence is and distinguish no detected concern from insufficient data. | 1 |
| UC2 · Investigate a finding | What triggered this finding, and does it warrant inspection? | The pilot can inspect the measurement, rule and comparison behind a finding, open the contributing samples in Telemetry and return to the same selection. | 1 |
| UC3 · Explore performance | Has receiver voltage become less stable since a change, even though no alert fired? | The pilot can select the sensor, compare periods, see which flights contributed and inspect individual readings without changing monitoring settings. | 2 |
| UC4 · Maintain comparable history | Which readings belong together after a rename, a change in operating conditions or an equipment change? | The pilot can associate the right readings, refine a trend window or mark an equipment change while leaving unrelated history intact. | 3 |
| UC5 · Configure analysis | Which monitoring settings should apply to this aircraft or sensor? | The pilot can see the effective value and its source, adjust a default or override it at the intended scope, and verify the effect. | 3 |
| UC6 · Export a logbook | How do I produce a flight record for this aircraft? | Excel, Google Sheets or Markdown contains the selected columns for that aircraft. Export choices leave analysis unchanged. | 4 |

## Fleet Management scope

| Task | Scope | Example |
| --- | --- | --- |
| **Identify** | Link aircraft aliases and identify sensors from CSV columns. | Group two names for the same trainer and label its voltage and RPM channels. |
| **Resolve** | Refine an anomalous flight’s analysis window and mark equipment changes. | Start the window after warm-up. When the motor is replaced, start a new RPM comparison period and keep voltage history continuous. |
| **Configure** | Set monitoring defaults, override them by aircraft or sensor, and choose logbook columns per aircraft. | Change the fleet voltage threshold while keeping the trainer’s override. Export voltage and RPM without changing Trends. |

Optional radio model assistance and per-flight notes are deferred. The [discovery matrix](PHASE_0_DISCOVERY.md) tracks decisions within the approved scope.
