# Phase 0 · Fleet decisions and workflows

**Proposed for review** · [Guiding principles](FLEET_GUIDING_PRINCIPLES.md) · [Phase plan](FLEET_PHASE_PLAN.md)

Start with the pilot's task. Use **Identify**, **Resolve** and **Configure** as actions available in context. A pilot looking at an aircraft should be able to do all three without moving through three separate setup screens.

The examples below are synthetic. This inventory covers observed workflow patterns and a source review. It does not establish detector accuracy, model matching accuracy or packaged UI behavior.

## What deserves attention?

| Situation | Default behavior | Where it belongs |
| --- | --- | --- |
| Established mapping and ordinary import | Apply prior decisions and make new accepted flights available. | No prompt |
| Competing sources or an uncertain flight | Hold only the affected result. Show what choosing each option changes. | Fleet Management, needs a decision |
| An optional mapping or new capability | Show what confirming it could enable. Allow the pilot to defer it indefinitely. | Fleet Management, suggested setup |
| Missing samples, insufficient load or too little history | Explain which condition failed and what remains usable. | Beside the reading in Trends |
| A monitored value changes | Show the event or trend, its evidence and the relevant period. | Fleet Health and Fleet Matrix |

Group work by the **decision that would resolve it**. A battery setup may affect several derived measures over many flights. Show one proposal with the affected measures underneath. Split it when the source, installation, relevant period or pilot choice differs. Keep unrelated decisions independent even when the message text matches.

## Scenarios

| Action | Example | App responsibility | Pilot decision and visible result |
| --- | --- | --- | --- |
| Identify an aircraft | A radio profile is renamed or copied to a second radio. | Compare known aliases, model links, dates and recorded channels. | Confirm whether histories belong together. Preserve original names and every flight. |
| Identify a source | Two probes have the same label. One is empty in some recordings. | Show raw positions, units, populated intervals and candidate model slots. | Confirm the physical probe where possible. Leave the other unresolved. Recheck changed layouts. |
| Identify a calculation | A channel called “Cell” takes its input from receiver voltage. | Show the calculation, input and revision when available. | Confirm its meaning and period. Keep it distinct from a measured cell minimum. |
| Resolve flight membership | One recording contains several flights and an uncertain interval. Another has no detected flight. | Expose intervals independently. Retain recordings with no candidate in the Library. | Review only uncertain intervals. Accepting one leaves its neighbors alone. No detection alone never justifies moving a file. |
| Resolve competing evidence | A corrected copy also changes an unrelated sensor. | Collapse identical copies. Compare differences between competing versions of the same interval. | Select the source or defer. Count the flight once and retain the alternatives. |
| Resolve a change over time | A sensor keeps its name but changes device and scale. | Compare earlier and later telemetry and dated model evidence. Suggest the first affected flight. | Confirm which channels changed and when. Retain previous readings and unaffected references. |
| Resolve a bad reading | A single probe drops out during a valid flight. | Distinguish a detector limitation from a pilot exclusion. Preview the effect on references and findings. | Exclude the reading if warranted. Keep the flight and other channels available. |
| Resolve historical records | A saved entry uses an old name or its recording is archived. | Suggest matches using time and duration. Preserve notes, numbers and unmatched rows. | Confirm doubtful links. Retain history even when analysis is unavailable. |
| Configure monitoring | A fleet default changes while one installation has a special limit. | Show effective values, inheritance and exceptions. Preview actual affected periods. | Apply the change at the intended scope, preserve exceptions or restore inheritance. |
| Configure an export | Two aircraft need different logbook columns. | Preview one ordered set of rows per aircraft for all destinations. | Choose columns and export to Excel, Google Sheets or Markdown. Flight decisions and analysis stay unchanged. |

## Boundaries that matter

**Aircraft, recording and flight are separate.** A folder can describe an archive batch while the filename describes the aircraft. The Library can compare files. History can select two flights, and Trends already reads two intervals independently, even from one recording. Preserve arbitrary interval selection in Telemetry before retiring History. Test opening the third flight and comparing it with the first from the same file, including returning to the original finding.

**A radio model is supporting evidence.** Offer assistance at initial setup and when relevant fields change. Compare the fields used by a particular mapping across candidate revisions. Identical relevant fields can support a common suggestion even when the files differ. If they disagree, show the differing inputs and affected flights. A backup date bounds the available evidence. It cannot establish the installation date. Keep the telemetry-only path available. See [model assistance investigation #178](https://github.com/doppleganger53/RustyLogExplorer/issues/178).

**A flight can be accepted, omitted from a particular analysis and absent from an old logbook at the same time.** Explain each outcome independently. A confirmed sensor mapping cannot supply missing load evidence or create samples. Reviewing an alert must never silently exclude data.

## Proposed disposition of current workflows

| Decision | Workflows and destination |
| --- | --- |
| **Keep** | Library browsing, recording comparison, archive and restore. Telemetry inspection. Fleet Health, Fleet Matrix, pinned investigation, reference comparison and finding review in Trends. |
| **Move** | Flight selection, interval comparison and filtered telemetry CSV export to Telemetry. Period comparisons and sensor statistics to Trends. Candidate review, source conflicts, aliases, installations, mappings, exclusions, defaults and per-aircraft logbook columns to Fleet Management. Keep shortcuts from the relevant reading. |
| **Defer** | New per-flight note editing. Preserve existing notes, dated events and unmatched historical rows during migration. |
| **Retire** | The separate Flight Logs workspace, redundant review scans, routine book append and rebuild, and dependence on a saved book or output folder to establish flight history. Keep explicit exports and preserve original files. |

## Where the current app keeps the evidence

| Area | Identity and saved state to account for in migration |
| --- | --- |
| [Library](../../../src-tauri/src/library.rs) and [archive state](../../../src-tauri/src/library/state.rs) | Folder or filename grouping, recording paths, archive membership, moves and selected metrics. |
| [Flight detection](../../../src-tauri/src/flight_detection.rs), [candidate identity](../../../src-tauri/src/flight_detection/identity.rs) and [review](../../../src-tauri/src/flight_logs.rs) | Timestamped filename before folder fallback. Decisions use the output directory and a candidate ID that includes detection and metric settings. |
| [History](../../../src/flight-history/workspace-model.ts), [preferences](../../../src/flight-history/workspace.ts) and [book settings](../../../src-tauri/src/logbook/settings.rs) | Book rows match by aircraft, displayed start and duration, with further source checks. Markdown holds numbers and notes. Browser storage holds local events and preferences. A separate settings file holds column choices. |
| [Trends feed](../../../src-tauri/src/flight_logs/trends/feed.rs), [sensor identity](../../../src-tauri/src/flight_logs/trends/model.rs) and [saved state](../../../src-tauri/src/flight_logs/trends/session/cached.rs) | Interval identity includes aircraft, digest, timestamps and source rows. Series use label, unit and role or metric. Preserve scoped decisions, overrides, boundaries, reviews and audit history independently of cached displays. |
| [Model Explorer](../../../src-tauri/src/models/library.rs) | Normalized names suggest matches. Model name and board normally key saved links and dismissals. A link alone cannot select a particular backup revision. |

Before Phase 1, review the proposed workflow destinations and which cases deserve a prompt. Schema choices and historical matching rules remain open.
