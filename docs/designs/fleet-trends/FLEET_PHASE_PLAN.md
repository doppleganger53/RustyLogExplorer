# Fleet and Trends phase plan

**Design draft** · [Guiding principles](FLEET_GUIDING_PRINCIPLES.md)

Build one reliable flight history for Trends first. Keep browsing, inspection and comparison in the Telemetry Library. Deliver logbooks as exports once the underlying flight data is trustworthy.

The sequence below is proposed. Each phase ends with evidence for a decision about the next step. The first three phases are design and investigation only.

## 0. Inventory decisions and real workflows

[Scenario inventory and proposed workflow decisions](PHASE_0_SCENARIOS.md) · Ready for pilot review.

- Trace how the Library, Flight Logs, Trends and Model Explorer currently identify aircraft, flights and sensors. Locate saved decisions, overrides, notes and records that exist only in old logbooks.
- Walk through routine imports and exceptions. For each case, record what the app can infer, what only the pilot can decide and which views need the result.
- Check which Flight Logs tasks the Library already covers. Identify any gaps in opening the correct flight interval or comparing flights from one recording.

**Review** a short scenario list with expected outcomes and a keep, move, defer or retire decision for each current workflow. Use private data locally and synthetic examples in the repository.

## 1. Define the shared model and test model assistance

- Draw the relationships and constraints for aircraft, recordings, flight intervals, sensor installations, mappings, configuration, measurements and findings. Define how a saved decision survives rescans, renames and corrections.
- Specify which facts determine flight acceptance, eligibility for a particular analysis and inclusion in an export. Describe how to migrate existing records without depending on a logbook folder.
- Investigate [optional model assistance in #178](https://github.com/doppleganger53/RustyLogExplorer/issues/178). Compare telemetry alone with the same cases using Model Explorer's [aircraft links and backup history](../../../src-tauri/src/models/library.rs). Check [decoder coverage](../../models/COMPATIBILITY.md) before relying on any field.

**Review** the proposed relationships and a worked example from recording to finding. Decide which model evidence can save a step, which requires confirmation and which is too uncertain to use. An inconclusive result must leave the telemetry-only plan viable.

## 2. Prototype setup and ongoing maintenance

- Prototype **Identify**, **Resolve** and **Configure** in Fleet Management. Let a pilot skip setup, handle common cases together and return to deferred decisions.
- Demonstrate a new library and a later import with a changed sensor layout or model revision. Compare the effort with and without model assistance.
- Start from Fleet Health or Fleet Matrix, resolve an issue, preview the effect of a default change and return to the same flight. Include per-aircraft column selection and a logbook preview.

**Review** an interactive prototype with the pilot before implementation. Verify that routine imports need no intervention, exceptions survive bulk edits and the pilot can explain why a reading qualifies or does not. Label simulated results.

## 3. Build and verify the relational foundation

- Ingest recordings once into the shared model. Reconcile duplicates, competing intervals, archived sources and unmatched historical entries explicitly.
- Rehearse migration on disposable copies. Preserve decisions, existing notes, configuration and source evidence. Keep the old data available for rollback.
- Run the new model alongside the current implementation on matched inputs. Compare accepted flights, source selections and measurements by identity, including exceptions.

**Proceed when** every discrepancy is explained, ambiguous matches remain visible, repeating a migration creates no duplicates and rollback has been demonstrated.

## 4. Connect Trends, Fleet Management and Telemetry

- Move Fleet Health and Fleet Matrix to the shared history. Keep scoring behavior stable during the switch so data changes can be isolated. Refine investigation and navigation using the reviewed prototype.
- Deliver the shared maintenance tools, inherited defaults, impact previews and undo. Include only model assistance supported by the investigation and pilot review.
- Open the contributing flight interval in Telemetry and restore the investigation on return. Recompute affected analysis after corrections without discarding unrelated decisions.

**Verify** references, exclusions, findings and recovery against matched histories. Explain intentional differences. Compare first load, unchanged refresh and a single changed recording with the current app on the same workload.

## 5. Deliver logbook exports

- Use one per-aircraft column configuration and one set of export rows for Excel, Google Sheets and Markdown. Preview the aircraft, flights, columns and destination before writing.
- Define destination behavior for existing files or sheets, authorization failures and retries. Keep all external writes explicit.

**Verify** that the three outputs agree on flights, order, values, units and missing readings. Check that column changes, cancellations and failed exports leave flight decisions and analysis unchanged.

## 6. Retire superseded workflows

Remove the separate Flight Logs workspace and duplicate processing paths after their required functions have a verified home. Document migration, recovery and how to access historical material. Treat per-flight note editing as a later decision.

**Release when** independent packaged Windows QA has exercised migration, rollback and export writes on disposable data, the agreed scenarios pass and required CI is green. Retiring old code does not authorize deleting user files.

## Scenarios to carry through the phases

| Scenario | Expected outcome |
| --- | --- |
| Import a recording containing two flights, then add an identical copy | Two flights, each opening its own interval. No repeated decision. |
| Two different recordings claim the same flight | Show the conflict once. The chosen source is traceable across views and exports. |
| An aircraft is renamed and its newest backup changes a voltage formula | Preserve aircraft history. Limit a confirmed formula change to the applicable flights. |
| Two temperature columns share a name and later swap positions | Preserve both columns. Recheck the ambiguous mapping without disturbing unrelated sensors. |
| Replace one sensor, then change a fleet default | Only that sensor starts a new period. Explicit exceptions survive the default change. |
| An accepted flight lacks a required operating condition | Include the flight in the logbook. Explain why the affected trend has no qualifying reading. |
| Open a library with no model files and no existing logbooks | Complete setup, analysis and export from telemetry alone. |
