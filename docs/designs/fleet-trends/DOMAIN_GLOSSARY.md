# Fleet and Trends domain glossary

## Flight history

| Term | Meaning |
| --- | --- |
| Fleet | The collection of aircraft with recordings in the currently opened telemetry library. |
| Aircraft | The physical aircraft whose performance the pilot follows over time. |
| Alias | Another name used for the same aircraft in its recording history. |
| Recording | A telemetry CSV file. A recording can contain zero, one or several flights. |
| Recorded flight | A flight identified by the Telemetry Library, including its full start and end times. |
| Analysis window | The part of one flight used for trend analysis. Adjusting it leaves the Library flight intact. |
| Equipment period | The span of flights over which a particular equipment configuration applies to one or more sensors or channels. |

## Telemetry

| Term | Meaning |
| --- | --- |
| Sensor | A physical device or module that reports one or more channels. |
| Channel | A distinct quantity represented by a column of samples in a recording. A channel retains its identity across recordings and can be tracked without a confirmed sensor association. |
| Sample | A single reading from a channel at a particular time. |
| Value | The numerical magnitude of a sample or data point. |
| Unit | The unit of measurement associated with a value. |
| Anomaly | A pilot-applied mark that excludes an individual sample from analysis while preserving the recorded reading. |
| Eligibility | Every sample is eligible for analysis unless the pilot explicitly marks it as an anomaly. |

## Analytics

| Term | Meaning |
| --- | --- |
| Statistic | A calculation applied to a set of samples or data points to produce a summary value. |
| Data point | The result of a statistic for a specific channel and flight or period, together with the context that identifies it. |
| Series | An ordered collection of data points representing the same channel and statistic across flights or periods. |
| Aggregation | The process of combining samples or data points into a summary using a statistic. |
| Coverage | The extent of the evidence available for an analysis, expressed in elapsed time, recorded flights, samples and data points. |

## Monitoring and exploration

| Term | Meaning |
| --- | --- |
| Monitoring | Applying saved rules to telemetry to identify conditions that warrant attention. |
| Exploration | Selecting, grouping, filtering and comparing data points or series to answer a pilot’s question independently of monitoring rules. |
| Comparison period | A range of dates or flights selected for analysis. It can span multiple equipment periods. |
| Reference | A value or set of data points used as the basis for a comparison. |
| Trend | A pattern of change in a series over time or across flights. |
| Monitoring rule | A condition used to evaluate samples, data points or trends for potential concerns. |
| Threshold | A value or boundary used by a monitoring rule to evaluate a condition. |
| Finding | A result a monitoring rule flags for attention. A single sample, a data point or a trend can produce a finding. |

## Configuration

| Term | Meaning |
| --- | --- |
| Default | A setting that applies unless a more specific value takes precedence. |
| Override | A setting explicitly chosen for a particular scope in place of an inherited setting. |
| Effective setting | The value that applies after resolving defaults and overrides. |
| Scope | The aircraft, sensors, channels or equipment periods to which a setting applies. |
