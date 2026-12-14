# Model dependencies and health checks

This matrix covers the offline ETHOS 1.6.8 decoder for model format `0.1.37`.
**Uses** follows the settings stored on the selected object.
**Used by** follows those same links in reverse. Each link identifies
the referring field. Slots in square brackets start at zero. Names and
registration keys help identify objects but do not determine which ones match.

Open `layout-references.bin` in **Models**, choose **Dependencies** and press
**/** to find `telemetry.sensors[1]`. Select `timers[0]` under **Used by**, then
`screens[0].widgets[1]`. The timer's `start_condition` uses the sensor and the
Value widget's `source` uses the timer. Follow **Uses** to trace those stored
settings back. [Fixture](../../fixtures/models/layout-references.bin)

## Relationship coverage

Packed sources can refer to logic switches (category 13), trims (14, 15),
output channels (16), variables (17), timers (21), telemetry slots (22, 23),
flight modes (24) and Lua source registrations (29). Curve selectors 2–51
point to curve slots 0–49. Inline Expo may itself use a source.

| Object | Outgoing links | Incoming links and limits |
| --- | --- | --- |
| Timers | Start, reset, custom stop and counting sources | Timer sources, including Value and Timer logs widgets |
| Curves | Source-valued offsets, Expo operands and point coordinates | Default and conditional mix selectors, custom output selectors |
| Logic switches | Inputs and active condition | Logic switch sources, including references from other switches |
| Variables | Default, limits, rates, action conditions and operands, including Repurpose trim targets | Variable sources |
| Flight modes | Active condition and fade operands | Flight mode sources and per-mode trim rows. Mix mode masks stay opaque. |
| Physical and extra trims | Custom conditions, per-mode rows and extra trim triggers | Trim sources and cross-trim assignments. Throttle input trim selectors `65535` (Default) and `65534` (None) do not link to a trim slot. Extra trim member numbering remains unresolved. |
| Output channels | Offset, limit and center sources, framed curve and source operands | Channel sources, mix destinations, Channels widgets and verified RF or trainer spans |
| Mixes | Active condition, inputs, actions, weights, rates, curve selectors and output assignments | No packed source identifies a mix directly. A destination link goes **from the mix to its output**. |
| Sensors | Reset source on each variant, calculated inputs and arithmetic operands | Telemetry value and alive sources. S.Port, DIY and calculated sensors share the same slot sequence. |
| Screens and widgets | Value, Timer logs, GPS map, LiPo and Line chart sources, including pause, and Channels widget assignments | Widget identity includes both screen and widget slot. Layout membership is not a reference. |
| Lua sources, tasks and widgets | External code and configuration blobs are opaque | A Lua source operand can identify a stored registration. A matching key alone does not establish a link to another object or prove a script is installed. |
| Special functions | Conditions, reset targets, audio element sources, vario source and identified failsafe module | Go to screen selector numbering is unverified. External files and other models are not opened. |
| RF, trainer and global trim settings | Racing, trainer and instant-trim conditions, trainer destinations and verified channel spans | Span links use the decoded external PPM/SBUS or trainer Slave range. RF enablement is a preference. |

Mix destinations and Channels widgets store **CH1 as 1**. The corresponding
slot is `channels[0]`. Zero is unassigned. Only the counted widget positions
are active. Packed channel sources already use slot indices.
Links describe stored settings, including disabled ones. They cannot tell
whether a condition ever fires or an output is used in flight.

## Static mix signal links

The trace follows three directed relationships from saved mix settings.

| Role | Direction | Referring setting |
| --- | --- | --- |
| Value | Source → mix | `mixes[i].input` or a source-valued `mixes[i].offset` on Offset mixes (key 32) |
| Value | Stick → stock mix | On the X20 Pro AW, `mixes[i].key` identifies the implicit stick function for Aileron (4), Elevator (5) and Rudder (6). |
| Activation | Condition source → mix | `mixes[i].active_condition` |
| Destination | Mix → output channel | `mixes[i].channels[j].index` |

For these three stock mixes, following **Value input · From mix type** opens the saved mix key. The key identifies a function regardless of stick mode. Other boards do not inherit this mapping. [Glider fixture](../../fixtures/models/category-glider.bin)

A single control can drive multiple mixes. A channel used as a source shares the same node as that channel when it is a destination. Traversal in either direction follows every reachable link, including cycle edges. Each link retains its exact referring path and stored value. Unknown controls and missing slots retain their links and their resolution status. Unassigned settings and always-enabled conditions add no controlling-source link. [Physical source identities](CONTROLS.md)

The trace includes direct decoded fields on completed mix records. Non-Free mix records can have additional implicit inputs and unmodeled parameters. Mix actions, weights, curves and flight-mode masks are outside this initial view. The declared count, completed record count, partial mix paths and decoder stop are reported so unavailable records are visible. The stored references still drive Health and edit safeguards. [Switched mix fixture](../../fixtures/models/controls/controls-trace.bin)

## Interpreting findings

- **Missing** means the slot exceeds a decoded collection's bounds. An absent
  collection or a slot the decoder could not reach is **unresolved**. Lua
  source members without a matching registration also remain unresolved.
- **No known references** means the graph found no links in that direction.
  Health checks list unreferenced curves, logic switches, variables and timers
  as information only when the graph has no coverage notes. This is never a
  recommendation to delete an object.
- **Coverage notes** identify unsupported sections, unknown sources, Lua,
  external file references and opaque parameters. When the decoder knows an
  operand's framing inside a parameter block, the link uses the narrowest
  available field, sometimes the whole `.parameters` row. Opaque bytes are
  never scanned for plausible slot numbers.

Radio controls, trainer inputs, system events, external scripts and physical
equipment are outside the model slot inventory. Implicit behavior such as
logging a whole class of sources does not create individual slot links.
The format evidence and schema catalog describe the remaining opaque fields.
The standalone CLI documents health report formats and exit codes. [Format evidence](FORMAT.md) · [Schema catalog](SCHEMA_CATALOG.md) · [CLI health reports](https://github.com/doppleganger53/sloppy-ethos/blob/8272e8129a6848305845c37584cde3f63ed8ac7e/model-inspector/README.md#health-reports)
