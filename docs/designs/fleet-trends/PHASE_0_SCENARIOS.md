# Phase 0 · Goals, scope and use cases

**Scope and use cases approved** · [Domain glossary](DOMAIN_GLOSSARY.md) · [Guiding principles](FLEET_GUIDING_PRINCIPLES.md) · [Phase plan](FLEET_PHASE_PLAN.md)

## Problem and goals

Pilots who log telemetry want to review it occasionally or regularly for concerning readings and trends that may signal declining equipment performance. They also want to explore questions of their own, such as whether receiver voltage has become less stable since an equipment change.

Trends is optional. Its intended users understand their aircraft and telemetry. They need to scan the fleet efficiently, compare series and inspect the evidence when a result warrants attention.

The fleet includes every aircraft with a recording in the open Telemetry Library, even if the Library has identified no flights for that aircraft. Filters narrow the view without changing fleet membership or the history used for trends.

Priorities for the first iteration, highest first.

1. **Detect** concerning readings and developing trends that warrant investigation.
2. **Explore** performance across the aircraft’s recorded history independently of findings.
3. **Maintain** meaningful comparisons with minimal effort as aircraft, equipment and monitoring needs change.
4. **Report** flight history through configurable logbook exports.

## Logging and analysis frequency

A pilot might record every flight and review the fleet monthly. Another might record only selected flights and inspect each one immediately. Both should be able to use the available history.

Show **coverage** in terms of elapsed time, recorded flights, samples and data points. An aircraft might have ten recorded flights spanning 90 days. If only six contain samples for the selected voltage channel, the series of per-flight minima contains six data points. The total number of flights flown may be unknown.

## Responsibilities

| Area | Owns |
| --- | --- |
| Telemetry Library | Determine what counts as a flight and its full interval. Browse, inspect and compare telemetry. |
| Trends | Use the Fleet Health Inbox to investigate findings and the Fleet Matrix to scan status and counts across aircraft. Let pilots explore performance independently of findings and trace results to the underlying readings. |
| Fleet Management | Identify aircraft, sensors and channels, refine comparisons and configure monitoring and logbook columns. |

Telemetry CSVs are the sole input for flight and sensor data. Apply the same workflow to every sensor. A channel can be tracked across recordings without a confirmed sensor association.

Trends use the aircraft’s full recorded history. Only an equipment change restarts a trend, and only for the affected sensors or channels. The pilot can still inspect values from before the change.

An analysis window selects part of one recorded flight. Neither that selection nor an equipment change alters sample eligibility. Only the pilot can exclude an individual sample from analysis by marking it as an anomaly. The original sample and full recorded flight remain intact.

## High-level use cases

The pilot is the primary actor.

| Use case | Trigger and pilot intent | Observable success | Goal |
| --- | --- | --- | --- |
| UC1 · Assess fleet health | Does anything in the available data warrant attention? | The pilot can scan findings across aircraft, see how recent the evidence is and distinguish no detected concern from insufficient data. | 1 |
| UC2 · Investigate a finding | What triggered this finding, and does it warrant inspection? | The pilot can inspect the monitoring rule and the sample, data point or trend behind the finding, open the contributing samples in Telemetry and return to the same selection. | 1 |
| UC3 · Explore performance | Has receiver voltage become less stable since a change, even without a finding? | The pilot can select a channel and statistic, follow the trend since the last applicable equipment change, inspect earlier values and trace data points to flights and samples without changing monitoring settings. | 2 |
| UC4 · Maintain comparable history | Which data belongs together after a rename or equipment change? | The pilot can link aliases, identify channels, refine an analysis window, mark an equipment change or mark one sample as an anomaly while preserving unrelated history. | 3 |
| UC5 · Configure analysis | Which monitoring settings should apply to this aircraft or sensor? | The pilot can see the effective setting and its source, adjust a default or override it at the intended scope, and verify the effect. | 3 |
| UC6 · Export a logbook | How do I produce a flight record for this aircraft? | Excel, Google Sheets or Markdown contains the selected columns for that aircraft. Export choices leave analysis unchanged. | 4 |

## Fleet Management scope

| Task | Scope | Example |
| --- | --- | --- |
| **Identify** | Link aircraft aliases and identify channels from CSV columns. Associate channels with a sensor when known. | Group two names for the same trainer and label its voltage and RPM channels. |
| **Resolve** | Refine a flight’s analysis window, mark an equipment change or mark an individual sample as an anomaly. | Start the window after warm-up. When the motor is replaced, start a new equipment period for RPM and keep voltage history continuous. |
| **Configure** | Set monitoring defaults, override them by aircraft or sensor, and choose logbook columns per aircraft. | Change the fleet voltage threshold while keeping the trainer’s override. Export voltage and RPM without changing Trends. |

Period comparisons, optional radio model assistance and per-flight notes are deferred. The [discovery matrix](PHASE_0_DISCOVERY.md) tracks decisions within the approved scope.
