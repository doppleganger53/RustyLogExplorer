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

## From samples to a series

| Term | Meaning |
| --- | --- |
| Sensor | A physical sensor or module that reports one or more channels. For example, a rudder servo can report current and voltage, and an ESC can report current and temperature. |
| Channel | A column of readings from a sensor in a recording. For example, the RUD servo reports current through `RUD curr(A)` and voltage through `RUD volt(V)`. |
| Sample | A single reading from a channel at a particular time, such as 7.63 V at 12:34:56. |
| Statistic | A calculation applied to a set of samples, such as the minimum, maximum, average or standard deviation. |
| Data point | The result of a statistic for a particular channel and flight or period, such as the minimum receiver voltage during Flight 42’s analysis window. |
| Value | The numerical result represented by a data point, such as 7.4 V for Flight 42’s minimum receiver voltage. |
| Series | An ordered collection of related data points, such as the minimum receiver voltage for each flight in chronological order. |
| Eligibility | Whether a data point meets the conditions for a particular analysis. A point can be eligible for one comparison and ineligible for another. |
| Coverage | How much evidence supports an analysis, including the time span, recorded flights, available data points and eligible data points. |

## Monitoring and exploration

| Term | Meaning |
| --- | --- |
| Monitoring | Applying saved rules to telemetry to identify conditions that warrant attention. |
| Exploration | Selecting, grouping and comparing data points or series to answer a pilot’s question independently of monitoring rules. |
| Comparison period | A range of dates or flights selected for analysis. It can span multiple equipment periods. |
| Reference | A value or set of data points used as the basis for a comparison. |
| Trend | A pattern of change in a series over time or across flights. |
| Finding | A result a monitoring rule flags for attention. A single sample, a data point or a trend can produce a finding. |
| Default | A setting that applies unless a more specific value takes precedence. |
| Override | A value chosen for a particular aircraft or sensor in place of an inherited setting. |

