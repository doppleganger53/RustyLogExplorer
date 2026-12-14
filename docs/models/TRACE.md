# First two-way trace

## Prototype decision

The first prototype used a synthetic aircraft with Aileron feeding CH1 and CH2, a switch enabling the CH1 mix, and an independent Elevator path. Starting at either end preserved the left-to-right arrangement. Focusing the CH1 branch kept its sibling visible. The setting action opened the saved field, and returning restored both the selected route and keyboard focus.

Two separate headless Edge sessions exercised the prototype at 1280 × 650 and 1920 × 980 CSS pixels. At both sizes the diagram and details fit together. The short view left 920 × 396 pixels for the graph and 282 × 396 for details. A grayscale check distinguished the solid value arrows from the dashed activation lines and diamond ends. Keyboard checks included branch focus, Escape, and returning to the originating control from a setting.

We chose HTML controls with SVG connectors after these checks. Fixed columns keep nodes in place while the pilot switches direction, and native buttons provide keyboard focus. For this scope, adding a graph layout dependency would still leave the application responsible for field navigation, branch context and the textual descriptions of conditions.

These observations came from automated and agent walkthroughs. They establish no human usability or screen-reader results. The prototype tested one contributing mix per output. Longer lists of contributors and navigation by assistive technology remain questions for a future review.

## Focusing a trace

Select an input, mix or destination to show only the nodes and links in its trace. The three columns close up around the remaining cards. Selecting another card traces from that card. **Whole model** and the Windows Back action (including the mouse Back button and Alt+Left) return directly to the full diagram. There is no step-by-step trace history.

Output cards show the channel number and the name saved in ETHOS Outputs. An unnamed channel shows only its number. **Back to signal flow** from an exact setting still returns to the same selection.

## Interpreting a trace

Read the arrows as relationships in the saved configuration. A mix can read a stick value, depend on a switch condition and write to one or more channels. Following a channel back to the switch explains when the mix can be enabled. It does not establish a switch's current position or a live channel value. Use the [stored references](DEPENDENCIES.md) for dependency and edit checks.

## Repeat the packaged walkthrough

Use the [synthetic trace model](../../fixtures/models/controls/controls-trace.bin) from the [firmware captures](CONTROLS.md). This save uses **SA middle**. The earlier mock-up used SA up.

1. Open the file in **Models** and select **Signal flow**. Choose **Aileron**. Two Free mixes write to CH1 and CH2. The dashed line with a diamond identifies the SA condition on the first mix.
2. Focus the CH1 branch. The CH2 branch disappears. Exit branch focus and check that the original branch control regains keyboard focus.
3. Select **CH1**. Confirm its incoming mix has Aileron as the value and SA middle as the activation condition. CH2 and its mix should be absent.
4. Open the condition's **Setting**. Check `mixes[0].active_condition` and the saved bytes `0A 00 01 00`. Choose **Back to signal flow**. The CH1 selection and keyboard focus on the same setting action should return.
5. Use Back to restore both branches. Select the first mix, then CH1. Choose **Whole model** to restore both branches again.
6. Open the [synthetic Multi model](../../fixtures/models/category-multi.bin) to see how the view identifies partial coverage. Confirm that CH1 shows Roll and CH2 shows Pitch. Five decoded mixes do not imply all their relationships are known.

[Packaged checks](../../tools/qa/models/signal-trace.mjs) use keyboard activation in the extracted application. The [signal link contract](DEPENDENCIES.md#static-mix-signal-links) explains which fields are in scope.
