# Physical sources and stock control profiles

The inventory describes English stock controls, including controls absent from the saved assignments. It cannot establish installed expansion hardware, the configured stick mode or a complete list of uses in a partially decoded file. A stick name identifies a function. The radio determines the corresponding physical axis.

| Stock control | X20S · 0581 | X20RS · 1581 | X20 Pro AW · 1381 |
| --- | --- | --- | --- |
| Analog members 0–5 | Rudder, Elevator, Throttle, Aileron, Pot1, Pot2 | Same | Same |
| Pot3, Slider left, Slider right | 6, 7, 8 | 8, 9, 10 | 8, 9, 10 |
| Switches | SA–SJ | SA–SJ | SA–SL |
| Middle position offered | SA–SE and SG | SA–SE and SG | SA–SE |
| Trim buttons 0–3 | LH, LV, RV, RH | Same | Same |
| Additional trim buttons | None | T5, T6 horizontal | T5, T6 vertical |
| Named only by firmware API, outside stock switch/analog inventory | — | Ext1/2, SK/SL | Ext1/2, SM/SN |

Category 8 identifies analog inputs. Category 9 is a proportional switch value. Category 10 uses three member numbers per switch, starting at SA member 0, in up, middle, down order. A middle assignment outside the picker retains its parent switch and carries radio configuration uncertainty. Expansion members also carry configuration uncertainty. Other unverified members keep the raw identity with unknown member status. Option bit 0 inverts each tested physical source, including negation for switch conditions. Bit 3 selects Edge for switch positions and trim buttons. Unverified options retain their original bits.

- Category 12 identifies FS1–FS6. No group behavior or live button state is inferred.
- On X20 Pro AW 1.6.8 with SG configured as 3-POS, category 10 member 19 option 0 selected the middle weight, curve and audio action. Moving to the lower position selected the next rows. Trace this saved activation on 0.1.37 while retaining the hardware check. The stock inventory stays two-position and the model alone cannot confirm the radio setup.
- Category 15 uses two members per trim button, left/right or down/up. Category 14 identifies trim function values by saved slot. The first four are Rudder, Elevator, Throttle, Aileron. Cross-trim assignments are separate from the values used by the mixes. Never derive the first four physical button identities from the function slots alone.
- Categories 18 and 19 identify Gyro X/Y axes and Gyro Left/Right/Up/Down respectively. They remain separate inputs. Category 20 identifies external Trainer1–Trainer16. Trainer connection and signal availability are unknown. Trainer channels are excluded from stock control inventory.
- Categories 17 and 29 use indexed variable and Lua source references. The model can name a Lua source without establishing script behavior. Missing variables and unresolved Lua references retain distinct dependency statuses.
- Availability must consider assignment coverage and uncertainty separately. The five candidate groups are switches, pots, function switches, sticks and sliders.

## Three-board evidence

Each profile was exercised independently in ETHOS 1.6.8 FCC WebSimulator revision `a6b30b5e`, using a fresh in-memory radio for each capture and reopen. The [synthetic saves](../../fixtures/models/m4/controls) all matched their reopened versions after normalizing the runtime counter and CRC. Evidence here is for format 0.1.37. Other decoder paths must establish equivalent category, member and key semantics before applying these identities. These captures do not establish historical firmware coverage or completeness of the signal graph.

- `plane` uses the default Airplane wizard. With simulator analog inputs 0–3 set to 12, 25, 37, 50, firmware reported Rudder, Elevator, Throttle, Aileron values 123, 379, 256, 512 and CH1–CH5 values 512, 379, 256, 123, −512 on every board. The Ailerons, Elevators and Rudders links use keys 4, 5 and 6 respectively. Throttle key 16 uses its saved input operand. Switching Trim from On to Off individually for those three implicit mixes changed one byte from 0 to 1 in each case, excluding CRC and runtime. Absolute offsets were 427, 461, 538 on X20S and 446, 480, 557 on X20RS and X20 Pro AW.
- `cross` changes Stick Rudder to Trim Elevator in Trims → Cross trim. Rows 0 and 1 then both select trim slot 1.
- On each board in 1.6.8, reverse cross-trim rows 0–3 in `plane` and set trim defaults to 20, 40, 60, 80. With the same stimulus as above, CH1–CH4 read 592, 419, 316, 143. Each increment follows the stick function's own trim. For 0.1.37, trace the value via the mix's Trim or Default input trim selector. Keep the cross-trim assignment in Dependencies. This test does not establish the effect of pressing a particular physical button.
- `inputs` and `extra` use the [timer setter technique](../../fixtures/models/controls/cases.cjs), with option 1 on each assignment. In timer start/reset order the category/member pairs are `8/6 10/19 12/5 15/5 18/0 19/1` and `20/15 14/0 15/8 9/10 8/8 8/3`. X20S substitutes `15/6 9/9` for the two unavailable members in the latter sequence. The live API reported the saved identities and names. The native Free mix active-condition picker established the stock switch positions independently of API names.

The decoder and desktop snapshot expose `physicalSources` by exact referring field path. Each entry carries its raw category, member and options and its stable source ID for that board. A resolved control has a second stable ID shared across repetitions, proportional and position references to a switch, and source options. The encoded source IDs still distinguish those assignments. The existing settings fields, dependencies and write checks retain their original data.

## Cross-trim checks on four additional profiles

Start with a fresh Airplane wizard model in each matching WebSimulator. Compare zero trims with defaults of 20, 40, 60, 80 for Rudder, Elevator, Throttle and Aileron. For those nonzero defaults, test both the original cross-trim rows 0, 1, 2, 3 and the reversed rows 3, 2, 1, 0. The [synthetic inputs and SHA-256 hashes](../../fixtures/models/m4/trims) cover the reversed case. These are wizard saves with the trim fields patched, runtime counter normalized to zero and CRC recalculated. Firmware observations preceded counter normalization.

With category 8 members 0–3 reading 123, 379, 256, 512, both assignments produced identical category 14 values (20, 40, 60, 80) and identical channel changes relative to zero trims.

| Board | Format | WebSimulator revision | CH1–CH5 changes |
| --- | --- | --- | --- |
| X20S and X20RS, tested separately | 0.1.35 | 1.6.4 `16a51301` | +80, +40, +60, +20, −80 |
| X20RS | 0.2.20 | 26.1.0 `76905fec` | −80, +40, +60, +20, +80 |
| X20RS | 0.2.22 | 26.1.2 `ca464ac3` | −80, +40, +60, +20, +80 |

These mixes use the same functional trim rule as 0.1.37, including Throttle with Default selected. On unmeasured profiles a missing or divergent cross-trim assignment leaves the implicit trim path incomplete. Explicit trim selectors retain their saved targets.

## Native cross-trim checks on seven historical profiles

The [native ETHOS experiment](https://github.com/doppleganger53/RustyLogExplorer/issues/102#issuecomment-7752798038) tested each board and stored format separately. Each [synthetic reversed case](../../fixtures/models/m4/trims) below combines a matching native blank model with stock conventional mixes from the 1.6.4 controls.

| Board | Stored format | Standalone ETHOS simulator |
| --- | --- | --- |
| X20S | 0.1.23 | 1.5.13 |
| X20S | 0.1.28 | 1.5.18 |
| X20S | 0.1.31 | 1.6.0 |
| X20S | 0.1.33 | 1.6.1 |
| X20S, X20RS and X20 Pro AW | 0.1.34 | 1.6.3 |

With all four analog functions neutral, the zero control read zero on every trim and CH1–CH5. Both normal (0, 1, 2, 3) and reversed (3, 2, 1, 0) cross-trim assignments gave the same category 14 values of 20, 40, 60, 80 for Rudder, Elevator, Throttle and Aileron. CH1–CH5 changed by **+80, +40, +60, +20, −80** in both cases.

On these seven profiles, follow the function's trim value for Ailerons (key 4), Elevators (5) and Rudders (6) with **Trim On**. For Throttle (16), this rule requires **Default input trim** and the stock Throttle input (category 8, member 2, options 0). Keep physical cross-trim assignments in Dependencies. The experiment did not test other mix types, explicit selectors or physical trim button motion.

All 21 native resaves matched the inputs outside the final runtime word and header CRC. The decoder also matched 30 trim and mix fields per resave. The X20S 1.5.19 attempt gave no usable readback. The evidence for its shared 0.1.28 format comes from 1.5.18.

## Earlier X20 Pro AW captures

The stock analog, switch and switch-position pickers were inspected on the pinned X20 Pro AW FCC ETHOS 1.6.8 WebSimulator (`a6b30b5e`). Synthetic Lua experiments assigned known category, member and option combinations in timer slots and asserted the firmware's live names and raw identities. This uses the firmware setter to exercise packed source storage, including members hidden by the stock picker. Each fixture was reopened and resaved in a fresh 1.6.8 instance. The reread matched after normalizing the runtime counter and CRC. ETHOS 26.2.0 (`0a6b337c`) independently read the persisted source categories, members and options through its converted JSON. The binary layout and stock picker evidence are from 1.6.8. [Runtime pins and normalization](FORMAT.md) · [Control cases](../../fixtures/models/controls/cases.cjs) · [Capture manifest](../../fixtures/models/controls/manifest.json)

`controls-trace.bin` was created in the native 1.6.8 Mixes menu. Its first Free mix reads Aileron, enables under SA middle and writes CH1. Its second Free mix uses the same Aileron source, is always enabled and writes CH2. Read-back checks the saved control and condition identities plus the one-based output numbers. These are static assignments.

Replay from the repository root with extracted pinned runtimes and a new output directory.

```powershell
$replay = Join-Path $env:TEMP "ethos-controls-$([guid]::NewGuid())"
node fixtures/models/controls/generate.cjs "$sim168" "$replay" "$sim2612" "$sim2620"
node fixtures/models/verify-replay.cjs fixtures/models/controls "$replay"
```

## Saved source options

Native 1.6.8 menus exposed **Invert** and **Edge** independently for switch positions, trim buttons and logical-switch conditions. In an AND operation, selecting Edge changed the first operand from `0A 00 00 00` to `0A 08 00 00` and left the other operand intact. Edge conditions are excluded from level-based position contradictions.

On X20 Pro AW, X20RS and X20S, the ETHOS 1.6.8 variable action editor retained category 12 member 2 (FS3) when selecting Edge and Invert. The option byte changed from 0 to 8 for Edge and 9 for Edge with Invert. A fresh reopen on each board preserved the assignment. With option 9 the action also changed the stored variable value, moving the condition one byte later. Compare by field path. Both selections refer to the same switch. The reader interprets bit 3 on function switches for variable action conditions on these 0.1.37 profiles.

On X20RS ETHOS 1.6.4 (WebSimulator revision `16a51301`, format 0.1.35), the synthetic `var-action-switch` case used FS3 as the condition for adding 3. The editor saved `0C 08 02 00` for Edge and `0C 09 02 00` for Edge with Invert. Each fresh instance showed the same selections and resaved the same source bytes. The inverted case changed the default from 0 to 3 and moved the condition from offset 304 to 305. This extends Edge support only to FS3 variable action conditions on this profile. Other option bits beyond Invert and Edge stay unknown. These checks establish neither edge timing nor behavior on 0.1.34.

| [Synthetic capture](../../fixtures/models/m4/controls/) | SHA-256 |
| --- | --- |
| `x20rs-35-option8-reopen.bin` | `323d634a444c628af9d85731ebd625f2c9e288134ee668d35fc52b78148dd975` |
| `x20rs-35-option8.bin` | `c061a9ca3de2a87f031454bd75f81617e9fe1bcbbcc5e9c8bb3b2ce2f8f1d15a` |
| `x20rs-35-option9-reopen.bin` | `6653619b498d70cc9b1bc9b54d9623c8d9716427983125255434048f3122e6a4` |
| `x20rs-35-option9.bin` | `48978d32c4aa2146a342aa16867fef24a86232cf85ecb319f8f4f23ab21686a0` |

On the three 1.6.8 boards changing a logical switch activation from `0D 00 00 00` to `0D 01 00 00` reversed the receiving switch's state under both tested input states. With FM0 and FM1, category 24 returned +100 in the selected mode and −100 otherwise. Option 1 reversed both results. A negative mode value can still affect a comparison.

On all three 1.6.8 boards, both 1.6.4 boards and X20RS 26.1.0/26.1.2, a driven CH64 read +1024 normally and −1024 with option 1. A variable fixed at +12% applied as the input or the active offset produced +123 and −123 at the destination. The Lua variable accessor returned the same value under both options, so check the output when repeating that experiment. Matching-board conversions preserved the tested historical category 16 and 17 assignments.

For a numeric telemetry source, options 2 and 4 select the minimum and maximum. On 1.6.8, 8 retained the original name and 10 displayed the minimum in a widget, comparison and Play value. Preserve bit 3 without inferring a numeric Edge trigger. Live min/max accumulation is outside these checks.

Category 14 extra trim members follow the board's stock trims. Named shared extra trims with distinct values appeared at members 4–7 on X20S and 6–9 on X20RS and X20 Pro AW. Members 4 and 5 on the latter boards remain T5 and T6.

### ETHOS 1.6.3 Boolean AND operands

The [X20RS](../../fixtures/models/m4/controls/x20rs-34-and.bin) and
[X20S](../../fixtures/models/m4/controls/x20s-34-and.bin) controls use
format 0.1.34, logical key 10 and zero-based operand slots. With the
underlying event inactive, category 27 option 1 changed false to true
while the numeric reading stayed −100. The measured inverted operands
are X20RS Throttle cut (member 1) in slot 1, X20RS Throttle active
(member 2) in slots 1 and 3, and X20S Throttle active in slot 3.
With all peers true, LS1 was true and CH1 read 819. Option 0, a false
peer or a numeric Greater comparison (key 3) gave zero. All 22 cases
repeated on reopen with the same payload apart from runtime and CRC.

### ETHOS 1.6.3 analog and function switch options

On [X20S](../../fixtures/models/m4/controls/x20s-34-abs08.bin), compare
category 8 members 0, 1 and 3 with options 0 and 8 as operand 0 of
absolute Greater (key 5) with a threshold of 50. At −85%, −20%, +20%
and +85%, both options read −870, −205, +205 and +870. LS1 enabled CH1
at 819 for both outer positions and left it at zero for both inner
positions. At threshold 10, the sequence −20%, −5%, 0%, +5%, +20%,
+5%, −20% gave −205, −51, 0, 51, 205, 51, −205 with both options.
CH1 read 819 only at ±20% and zero elsewhere. All twelve cases
repeated on reopen. Keep option 8 as a saved
numeric option in this comparison without inferring an Edge trigger.

On [X20RS](../../fixtures/models/m4/controls/x20rs-34-fs38.bin), use FS3
(category 12 member 2) as the condition for a variable action adding 3.
Monitor the variable on CH1. Compare the default and saved on and off
states in twelve cases. Options 0 and 8 were active when on, 1 and 9
when off. The opposite states gave zero.

| Active condition | CH1 on load | CH1 on reopen |
| --- | --- | --- |
| Level (0 or 1) | 15, 31, 61 | 77, 92, 123 |
| Edge (8 or 9) | 3, 3, 3 | 6, 6, 6 |

These samples distinguish repeated increments from a single increment
while held. Live physical switch transitions and timing remain untested.

Timer starts can read the Throttle active event, category 27 member 2. A controlled inactive event kept the timer at zero. Inverting the start condition advanced the timer with an Always off reset, while an Always on reset held it at zero. Two 0.0.51 timer starts mapped to that event on conversion only. Right and Left in the tested direction conditions refer to the sign of the mix signal. A 50% Right action scaled the positive stimulus and left the negative one untouched, with the opposite result for Left.
