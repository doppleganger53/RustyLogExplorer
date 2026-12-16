# Navigate a saved ETHOS model

Choose **Models → Open model**. The Summary separates the identity, editing status and decoder coverage from the health of settings that could be checked. Counts open a section. An unread count means the reader did not establish how many records are present.

| Starting point | Next step |
| --- | --- |
| **Control** | Follow the arrows from the inputs on the left to the destinations. Pan, zoom or use the minimap to move across a large model. Use **Fit width** to read a dense overview and **Fit all** to locate a component. |
| **List** | Expand an ETHOS section to review its records and individual settings. Search the model by name, path or value. |
| **Sensors** | Follow sensors through calculations and conditions to their uses. The diagram hides sensors with no detected use. Expand the reset-only group to trace its members. Use **Manage sensors** for edits. |
| **Special functions** | Start with the actions on the left and follow their incoming arrows back to the triggers. Numbers count entries in this model only. ETHOS can list global functions first, shifting its SF numbers. Full traces still show the actions that use a selected control. Expand a group of connected logical switches to inspect its operators and shared branches. |

Use **Order by** in Control to align the diagram with saved **Mixes** order, group **Inputs** by type, or sort **Channels** by number. Changing the layout preserves the order of operations on each channel.

Each diagram starts with all connector types visible. Select a legend entry to hide or restore its lines. The layout closes gaps and omits boxes without visible connections. **Show all** restores every connector type. If a filter disconnects the selected object, its details stay open. Back restores the previous diagram's filters.

## Focusing a trace

In **Diagrams → Control**, select an input to follow its branches or a channel to review its incoming mixes in ETHOS order. Expand **Operation chain** for individual writes and overrides. Check **Control availability** on Summary before repurposing an input.

The overview uses a single line per box. A focused trace includes the switch position on that line when all visible uses agree. Hover or focus a box for its full label and role. Hover previews the paths through one object. Click or press Enter on an object to open the full trace. **Direct connections** limits it to one step. Expand individual neighbors there or return to **Full trace**. An output that also feeds another mix remains part of the graph.

Choose **Trace to…** to search for the other endpoint. Alternatively select two objects with Ctrl or Shift and choose **Show connections**. Either order works. The result follows verified links between the two endpoints. Expand a side condition or modifier for its other inputs. A missing route can reflect incomplete decoding.

Open a mix in the side panel or choose **Full page**. A setting opens its exact field and saved bytes. Each default or conditional curve assignment stays in saved order, even when the curve is reused. A preview joins the saved points. ETHOS smoothing and live interpolation are outside the preview. Curves used only by mixes appear in the drill-down. A curve on an output also appears in the overview.

**Back**, Alt+Left and the mouse Back button return one step. Use the breadcrumbs to revisit an earlier step. Select the originating diagram to restore its flight mode, ordering, filters, expanded groups, zoom, scroll position, focus and selected endpoints. This also works after changing modes in a trace or opening another trace from **Full page** or an exact setting. Choose **Clear pair** to remove the selection.

Staging an ID edit refreshes the model while keeping the investigation. A different model or a structural change that can renumber objects clears previous selections.

## Coverage and modes

Arrows distinguish values, activation conditions, modifiers and destinations. A selected flight mode hides verified exclusions. Conditional and unknown paths can remain. The model cannot establish a switch's current state, a Lua script's behavior or a live output. [Dependencies](DEPENDENCIES.md) follows stored references for inspection and edit checks.

Availability treats a proportional assignment as a use of the whole control. A negated position includes the other known positions. Moving a switch can pass through an assigned position. A potentially available position is a reason to inspect existing uses. Controls with no saved use appear first, under **Available inputs**. When a record or script could hide uses, the heading says **to verify** and the view explains the gap. Known assignments remain listed separately. [Write logs](https://ethos-doc.frsky-rc.com/model-setup/special-functions/#action-write-logs) can use an entire group of switches or analog controls through a single setting.

**Diagnostics** evaluates the full saved graph, even from a filtered view. A mix that requires FM0 but allows only FM1 appears inactive in All modes. Its activation and mode mask together explain why it cannot provide a verified route. A chain can also end at a mix whose saved output slots are all unassigned. Inspect the supporting settings and any other destinations, timers or audio effects. Incomplete coverage can make an apparently unused chain uncertain. Findings do not authorize removal.

## Repeat the packaged walkthrough

Open the [two-branch synthetic model](../../fixtures/models/controls/controls-trace.bin). Start at Aileron, then CH1. Open the SA middle condition on the first mix and check `mixes[0].active_condition` and `0A 00 01 00`. Return one step and check focus. Choose **Control** to recover both destinations. The [automated walkthrough](../../tools/qa/models/signal-trace.mjs) adds shared logic, repeated curves, a direct output curve, incomplete records and mode-specific assignments using [generated fixtures](../../tools/qa/models/drive.py).

See [control evidence](CONTROLS.md), the [board and format matrix](COMPATIBILITY.md) and [packaged QA instructions](../../tools/qa/README.md).

## Conditional settings

**Inverted** describes one use of a source. In AND (key 10), option 1 inverts Throttle cut or Throttle active (category 27, members 1 and 2) on X20 Pro AW 0.1.37 and X20RS 0.1.35, 0.1.37 and 0.2.20. Matching WebSimulator checks placed the event in the second and fourth inputs. With the event inactive, inversion made AND true only when all other inputs were true. The numeric value remained −100 with either option, so this evidence does not establish inversion in numeric comparisons.

On X20 Pro AW 0.1.37, **Telemetry active** (category 23) refers to the named sensor's activity. With an inactive sensor and the other AND input true, option 1 changed the result from false to true in either input position. In Line chart → Pause, **Invert** changed the saved option from 0 to 1 and persisted after reopening. These checks establish the saved condition only. They did not measure a live sensor transition or chart timing. A missing sensor remains missing.

A Free mix can have multiple actions. Each action has its own activation. In the X20RS 1.6.8, 26.1.0 and 26.1.2 checks, a zero input and an Offset action with +30% active and −20% inactive produced +307 and −205 as its gate changed. Disabling the whole mix removed both contributions.

[Weight and curve actions](https://ethos-doc.frsky-rc.com/model-setup/mixes/#weight-action) select the first matching rate in saved order. With a 20% default, FM0 at 45% and Always on at 75%, the two modes gave 461 and 768 at full input. Swapping the rows gave 768 in both. The default applies when no alternative matches. An unset curve condition selects no rate. A matching row with its curve set to None bypasses the default curve. Unread conditions stay uncertain. All modes retains each saved assignment for inspection.
