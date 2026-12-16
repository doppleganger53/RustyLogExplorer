# Model dependencies and health checks

The tables below describe the saved-reference and signal views. See [format coverage](COMPATIBILITY.md) for the supported profiles.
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

Packed sources can refer to logic switches (category 13), trim values (14),
output channels (16), variables (17), timers (21), telemetry slots (22, 23),
flight modes (24) and Lua source registrations (29). Curve selectors 2–51
point to curve slots 0–49. Inline Expo may itself use a source.

| Object | Outgoing links | Incoming links and limits |
| --- | --- | --- |
| Timers | Start, reset, custom stop and counting sources | Timer sources, including Value and Timer logs widgets |
| Curves | Source-valued offsets, Expo operands and point coordinates | Default and conditional mix selectors, custom output selectors |
| Logic switches | Inputs and active condition | Logic switch sources, including references from other switches |
| Variables | Default, limits, rates, action conditions and operands, including Repurpose trim targets | Variable sources |
| Flight modes | Active condition and fade operands | Flight mode sources and per-mode trim rows. The separate signal graph uses the saved mode mask. |
| Physical and extra trims | Custom conditions, per-mode rows and extra trim triggers | Trim sources and cross-trim assignments. Throttle input trim selectors `65535` (Default) and `65534` (None) do not link to a trim slot. Extra trim members start at 4 on X20S and 6 on X20RS and X20 Pro AW. |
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

[Diagrams](TRACE.md) follow the effect of a saved assignment. For example, the value from a timer can feed a widget. Dependencies shows the widget storing a reference to the timer. Keeping these directions separate protects comparison and editing.

| Role | Example | Evidence |
| --- | --- | --- |
| Value | Stick → mix | The saved key for a stock Ailerons, Elevators or Rudders mix, the input operand for Throttle and Free mixes, or the source-valued offset for Offset mixes |
| Activation | Switch → logical switch → action | Each input, operator and active condition remains inspectable, even when several consumers share the same chain |
| Modifier | Curve or variable → mix | Each assignment keeps its setting, including repeated uses of a curve. A conditional rate has its own condition |
| Destination | Mix → channel | Each saved channel entry in its original order. A channel can also supply other mixes |

A source has one identity per board and control. A use carries its position, options, inversion and field. Category 15 identifies a physical trim button and direction. Category 14 reads a trim value. The default trim of a stock stick follows the cross-trim assignment. See [control evidence](CONTROLS.md).

The mix mask has one inclusion bit per saved flight mode, starting at FM0. Multiple enabled modes are alternatives. Selecting a mode removes known exclusions and retains unknowns. A flight-mode value in a comparison can matter even when that mode is inactive. An always-enabled condition has no controlling switch. An unset condition and an unread condition are different states.

A [repurposed trim](https://ethos-doc.frsky-rc.com/model-setup/variables-vars/#repurposed-trim) adjusts the variable under its saved condition. A saved object can be inspected even when its body is incomplete. A partial mix header alone supplies no routes. Completed sensor slots preceding an unsupported record may supply read-only signal details. The incomplete collection remains unavailable for comparison, sensor editing and fleet searches. Unknown identities and unresolved options stay visible.

## Missing X20S trim references

Seven output-reaching uses had no stored trim definition. Synthetic X20S
simulator controls retained the raw category 14 references (options 0) across
save and reopen. Missing members had blank source names and read zero.

| Format and firmware | Saved use | Monitor result and controls |
| --- | --- | --- |
| 0.1.34, 1.6.3 | Free member 4 with no extras | CH1 read 0 as with unset. Defining member 4 gave 40. |
| 0.1.34, 1.6.3 | Throttle member 4 with no extras | At inputs −819, 0, 819, CH3 followed the input as with None. A defined trim of 40 gave −553, 148, 848. Default gave −571, 138, 846. |
| 0.1.34, 1.6.3 | Three Always Repurpose actions with no extras, members 4 and 5 at step 10 and member 4 at step 2 | Moving SA through the configured up and down triggers left the variable at 8 and CH2 at 82 for missing or unset targets. Defining the addressed trim with those triggers moved CH2 to 92 (step 10) or 84 (step 2), then back to 82. |
| 0.1.35, 1.6.4 | Free member 5 with one extra | CH1 read 0 as with unset. Member 4 gave 40. Defining member 5 gave 48. |
| 0.1.37, 1.6.8 | [Throttle member 9](../../fixtures/models/m4/controls/x20s-37-orphan-throttle.bin) with four stock and four extra trims | At inputs −1024, 0, 1024, CH3 followed the input as with None. Member 7 at 64 gave −704, 160, 1024. Default gave −748, 138, 1024. |

Both Throttle tests used low-position trim. The last case keeps the raw
`trims[9]` address as **Missing**. The measured response does not establish
an alias for None or any defined trim. The mix remains partial.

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
