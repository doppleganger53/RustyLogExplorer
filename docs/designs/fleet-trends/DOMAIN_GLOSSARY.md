# Fleet and Trends domain glossary

**Draft for review** · [Scope and use cases](PHASE_0_SCENARIOS.md) · [Phase plan](FLEET_PHASE_PLAN.md)

Use these terms throughout discovery, design and verification. When a later decision changes a meaning, update this glossary and the affected requirements, examples and tests together.

## Flight history

| Term | Meaning |
| --- | --- |
| Fleet | The aircraft a pilot monitors or explores together. |
| Aircraft | The physical aircraft whose performance the pilot follows over time. |
| Alias | Another name used for the same aircraft in its recording history. |
| Recording | A telemetry CSV file. A recording can contain zero, one or several flights. |
| Recorded flight | A flight identified by the Telemetry Library, with its full start and end times. Shortened to **flight** when the context is clear. |
| Analysis window | The part of one flight used for trend analysis. Adjusting it leaves the Library flight intact. |
| Equipment period | The span of flights over which a particular equipment configuration applies. A change can start a new period for one sensor while others continue unchanged. |

## From telemetry to a result

| Term | Meaning |
| --- | --- |
| Channel | A column of sensor readings in a recording. Its label and unit describe the recorded data. |
| Sensor | A physical sensor or module that reports one  to many distinct channel outputs in the telemetry log. E.g. RUD curr(A), RUD volt(V),  report current and voltage from a servo sensor called RUD, or ESC current(A) ESC temp(F) report current and temperature from an ESC.    |
| Sample | One recorded value from a channel at a particular time. |
| Measure | A definition of what to calculate, including units and scope, such as minimum receiver voltage within a flight’s analysis window. |
| Measurement | The value of a measure for a specific set of samples, such as 7.4 V for one flight. |
| Observation | One item of evidence at the level being analyzed. For a comparison of per-flight minima, each observation is one flight’s minimum. |
| Qualifying observation | An observation that meets the conditions for a particular analysis. The same observation may qualify for one comparison and not another. |
| Coverage | The extent of available evidence for a result, including elapsed time, recorded flights and qualifying observations. |

## Monitoring and exploration

| Term | Meaning |
| --- | --- |
| Monitoring | Applying saved rules to telemetry to identify conditions that warrant attention. |
| Exploration | Selecting, grouping and comparing measurements to answer a pilot’s question independently of monitoring rules. |
| Comparison period | A range of dates or flights selected for analysis. It can span multiple equipment periods. |
| Reference | The value or set of observations against which a measurement or pattern is assessed. |
| Trend | A pattern of change in comparable measurements over time or across flights. |
| Finding | A result a monitoring rule flags for attention. A single reading or a trend can produce a finding. |
| Default | A setting that applies unless a more specific value takes precedence. |
| Override | A value chosen for a particular aircraft or sensor in place of an inherited setting. |

**Example.** A pilot selects 90 days containing ten recorded flights. Six have comparable receiver voltage measurements. For a comparison of per-flight minima, coverage is 90 days, ten recorded flights and six qualifying observations. The number of unrecorded flights is unknown.
