# Fleet and Trends redesign

**Guiding principles · Design draft** · [Phase plan](FLEET_PHASE_PLAN.md)

A pilot should be able to add recordings, see what changed across the fleet and trace a finding to the flight that explains it. Routine imports should require no configuration. When a decision is necessary, ask once and reuse the answer wherever it applies.

## Give each task one home

| Where | What the pilot does |
| --- | --- |
| **Telemetry Library** | Browse recordings, inspect a flight and compare telemetry. Open the exact interval behind a finding and return with the investigation intact. |
| **Trends** | Use **Fleet Health** to prioritize findings and **Fleet Matrix** to spot patterns. Inspect evidence, references, gaps and changes over time. Preserve both views and refine them. |
| **Fleet Management** | Resolve aircraft, flight and sensor data issues. Manage equipment history, defaults, exceptions and each aircraft's logbook columns. Use the same tools at first setup and later. |

There is **no separate Flight Log workspace** in the target design. A logbook is an on-demand export of flight history. Per-flight note editing is deferred until the shared flight model and trend analysis are established. Preserve existing notes and historical records through the transition.

## Give every flight a stable identity

Use one relational SQLite model for the facts and decisions shared by all three areas.

- **Aircraft** retain their identity through renames. Radio model names and filenames are evidence for matching. Keep aliases and their history.
- **Recordings and flights** have different identities. One recording can contain several flights. Multiple copies or competing recordings can describe one flight. Keep the source intervals and resolve conflicts once.
- **Sensors** have meaning beyond a column label. Retain the raw header, unit, column position and recording layout. Map channels to sensor roles and installations for the flights where that interpretation applies.
- **Decisions** belong to the aircraft, flight, sensor or period they affect. Moving a file, changing an export column or rebuilding analysis must preserve them.

Store relationships, configuration, measurements and review decisions in queryable rows with explicit keys and constraints. Keep raw samples in the recordings. A serialized cache is acceptable only if it can be discarded and rebuilt without losing pilot work.

## Separate evidence, interpretation and analysis

Preserve what was recorded, what the pilot confirmed and what the analysis concluded as distinct facts. An accepted flight can appear in a logbook even when one sensor lacks enough evidence for a trend. Explain the missing evidence without treating it as a health finding.

For example, replacing an RPM sensor can start a new comparison period for RPM alone. Keep earlier readings, other sensors' references and the flight count intact. Every finding should lead back to its contributing flights, measurements, applicable rule and reference.

## Ask for the fewest useful decisions

| Task | Pilot question | Examples |
| --- | --- | --- |
| **Identify** | What does this represent? | Link an aircraft alias, distinguish duplicate channels, confirm a calculation. |
| **Resolve** | Which evidence applies, and when? | Accept a flight, choose between recordings, exclude a bad reading, mark an equipment change. |
| **Configure** | Which behavior should apply? | Set a monitoring threshold, change a default, choose export columns. |

Group repeated cases by the decision they share. Show the evidence, affected flights and consequences before applying a change. Allow deferral, correction and undo. Reopen a decision only when new evidence calls it into question.

Keep actionable data issues in Fleet Management and health findings in Trends. A gap that needs no pilot action belongs alongside the affected reading. Link directly to the relevant editor and preserve the selected flight on return.

## Make defaults predictable

Start with sensible defaults by sensor role. Allow fleet, aircraft and sensor overrides where applicable. Bind equipment-specific limits to the relevant installation period. Show the effective value, its source and how to restore inheritance. A bulk edit preserves explicit exceptions unless the pilot includes them.

## Make Model Explorer assistance optional

During setup, compare the model name inferred from a telemetry filename with Model Explorer's aircraft links and backup history. Where decoding supports it, use sensor units, sources and calculation inputs to suggest mappings. On later imports, flag changes that could invalidate a mapping, such as a different formula under the same sensor name.

Keep model access read-only. A matching name can suggest an aircraft. Applying a model's sensor configuration to historical flights also requires evidence of the applicable revision and period. Show uncertainty and let the pilot confirm, narrow or dismiss a suggestion. A calculated average and its input are related evidence. Never count them as independent measurements.

The complete workflow must work with telemetry alone. Missing, unsupported or ambiguous models must never block an import or silently change prior decisions.

## Keep exports independent

Configure columns per aircraft in Fleet Management. Use the same flight selection, column order and values for **Excel (.xlsx), Google Sheets and Markdown**. Export only on request. Only an explicit Google Sheets export sends logbook data to Google.

Changing a layout, editing an exported document or losing access to a destination must have no effect on flight acceptance, sensor mappings or Trends. Ongoing synchronization and document editing are outside this redesign.
