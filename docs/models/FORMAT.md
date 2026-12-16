# X20 Pro AW model format evidence

The public fixtures contain synthetic settings captured with **ETHOS 1.6.8**. The [fixture manifest](../../fixtures/models/manifest.json) records file hashes, requested and accepted values, diagnostics and byte differences. Byte ranges use zero-based offsets with the end excluded. [Variant and enum catalog](SCHEMA_CATALOG.md)

## Reproduce the corpus

Run from the RustyLogExplorer repository root. Portable tests use the checked-in corpus and skip firmware tests when their runtime variables are unset. [Test commands](../../tools/qa/README.md#model-explorer-verification)

For replay, use Node.js 20 or newer and extract FrSky's X20 Pro AW FCC WebSimulator runtime outside the checkout. Use the 1.6.8 runtime to generate models. Optional 26.1.2 read-back checks saved telemetry through JSON. Optional 26.2.0 read-back also exposes mixes, functions, screens and Lua registrations. The runtime adapter verifies the extracted `X20PROAW_FCC.js` and `X20PROAW_FCC.wasm` against pinned digests. [1.6.8 WebSimulator](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/1.6.8/X20PROAW-FCC-WebSimulator.zip) · [26.1.2 WebSimulator](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.1.2/X20PROAW-FCC-WebSimulator.zip) · [26.2.0 WebSimulator](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.2.0/X20PROAW-FCC-WebSimulator.zip)

Set `$sim168` to the extracted 1.6.8 runtime directory. Use a new output directory for each replay.

```powershell
$replay = Join-Path $env:TEMP "ethos-replay-$([guid]::NewGuid())"
node fixtures/models/generate.cjs "$sim168" "$replay" --case servo-addresses
node fixtures/models/verify-replay.cjs fixtures/models "$replay" --partial
```

Repeat `--case ID` to select several cases. The generator adds their comparison baselines and seed models automatically. For a full replay, omit `--case ID` and `--partial`. To include newer firmware checks, pass the extracted 26.1.2 and 26.2.0 runtime directories as the third and fourth positional arguments to `generate.cjs`, before any `--case` flags. The legacy runtime alone can regenerate the binaries and manifest.

The experiments use the matching firmware's published Lua API and native menus. Lua registration runs before the simulator reads the model. The generator opens the experiment tool after preflight. Every experiment starts with a new in-memory filesystem and waits for a model write on shutdown. [Experiment definitions](../../fixtures/models/cases.cjs) · [Runtime adapter](../../fixtures/models/simulator/runtime.cjs)

| ETHOS | Reported revision | Model format written | ZIP SHA-256 |
| --- | --- | --- | --- |
| 1.6.8 | `a6b30b5e` | `0.1.37` | `efe70e0e2c529951772108d8fe4535059273464276e740640963ba8d6cd0ab12` |
| 26.1.2 | `ca464ac3` | `0.2.22` | `4e4c3588fce7a5ff8407a34cd41471cdf2016ea3ca7e48faca7353399f2fa82d` |
| 26.2.0 | `0a6b337c` | `0.2.29` | `5df9c74f9267bccb121a7c145109d59ed89ae977a2deca5645c3be0a5528cbf9` |

The final four payload bytes are the model runtime counter. Their unsigned little-endian value agreed with the newer firmware's `runTime` field, including 111 before normalization and 0 after it. The generator sets that counter to zero on public fixtures and refreshes the header CRC to make repeated experiments comparable. Two independent default model saves reproduced the original 450-byte default after this normalization.

### Model categories

All five 1.6.8 wizard categories use the same X20 Pro AW board word and `0.1.37` version. Their prefixes and mixes differ. The stock models below were created in independent disposable radio profiles. Each before/after sensor pair starts from the same saved stock file. [Category experiments](../../fixtures/models/categories.cjs)

| Legacy category | Firmware-created configurations checked |
| --- | --- |
| 0 · Airplane | Synthetic fixtures and two local pilot backups. |
| 1 · Glider | Stock three-mix model, named four-sensor repair pair, and four-flap model with a fourth mix. |
| 2 · Helicopter | Stock Flybarless model, named four-sensor repair pair, and a three-servo 135° swash model. |
| 3 · Multi | Stock five-mix model, named four-sensor repair pair, and Roll mapped to channel 6. |
| 4 · Other | Empty stock model and named four-sensor repair pair. The 26.2.0 JSON oracle represents this category as 99. The editor retains the original legacy byte. |

On all four additional categories the native Windows CLI repaired the selected `03/6803` sensors to `03/6802`. Each output matched the separate firmware-generated target exactly, with only four ID bytes and the checksum changed. The 1.6.8 firmware loaded and resaved each exported copy.

**Fresh Multi wizard results.** Independent wizard initializations produced `01`, `87` and `DF` in the byte containing the throttle-cut sticky flag. Bit 0 remained set. Ordinary 1.6.8 reopen/resave and actual standalone repairs preserved the complete source byte. Snapshot SHA-256 values identify the captured files. Across fresh builds, the checker reports the observed values and offsets and allows only the high bits at that public fixture's measured offset and its CRC to differ. Both sides of a Multi sensor pair must retain the entire byte from that run's stock file. Other fixtures require byte-identical replay. [Replay checker](../../fixtures/models/verify-replay.cjs)

## X20RS read-only comparison

Format `0.1.37` X20RS models use board word `0x1581`. A stock ETHOS 1.6.8 X20RS FCC save verifies that internal RF module type 12 has three stored band records. The codec decodes verified fields and reports unsupported variants with their offsets, preserving the rest as opaque bytes. Additional read-only profiles are listed in the [compatibility matrix](COMPATIBILITY.md). Editing remains available for the previously verified X20 Pro AW models.

The separate controls corpus documents verified X20 Pro AW analog and switch identities and option handling. [Physical source evidence and replay](CONTROLS.md)

## External Multimodule

Separate X20 Pro AW and X20RS FCC 1.6.8 saves place type `15` in the external slot. Turning the module off changes its selector to `FF` and preserves its slot settings. The original verified protocols are Spektrum (`6`) and FlySky AFHDS 2A (`28`). See the [X20RS protocol 21 extension](rf21.md). Each registers six subprotocols (`0..=5`). Other unverified protocols and subprotocols and type 15 in the internal slot stop decoding. X20RS remains read-only.

| Slot-relative bytes | Evidence on both boards |
| --- | --- |
| 0–20 | The usual module header through failsafe mode. Saves varied enable, protocol, channel start and count. |
| 21–25 | A subprotocol byte and four little-endian option bytes take the place of the three receiver labels. Selecting DSMX changed the subprotocol to `03`. Toggling options produced `80 80 00 03`. |
| 26–27 | One stored band with antenna and power. The converted view contains additional default bands. |
| 28 onward | A packed racing-mode condition. When unset it takes one byte, followed immediately by two flight modes and a Free mix in the test models. |

The [captures and hashes](../../fixtures/models/decoder/rf/manifest.json) came from native menus. For protocol 28 the replay narrows the chooser to two registrations while retaining their definitions. Separate byte probes changed the stored antenna and power and replaced the unset condition with a four-byte switch position. ETHOS 1.6.8 reopened and resaved the probes. The 26.2.0 conversion confirmed the fields and the following records at the shifted boundary.

For the [RF replay](../../fixtures/models/decoder/rf/replay.cjs), supply the X20 Pro AW runtimes above and extracted X20RS FCC WebSimulators for [1.6.8](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/1.6.8/X20RS-FCC-WebSimulator.zip) and [26.2.0](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.2.0/X20RS-FCC-WebSimulator.zip). Set `$modules` to a directory containing FrSky's [1.6.8 multi/main.lua](https://github.com/FrSkyRC/ETHOS-Feedback-Community/blob/3566188cc979bb43db78ea64f42567e8c6f0cc47/lua/modules/multi/main.lua) with the original line endings. Keep these files outside the checkout. The script checks their hashes before staging the module in memory.

```powershell
node fixtures/models/decoder/rf/replay.cjs "$sim168" "$sim2620" "$rs168" "$rs2620" "$modules"
```

## Fields and experiment coverage

| File structure | Verified with | Observations |
| --- | --- | --- |
| Header | All fixtures and independent CRC vector | `FRSK`, marker 1, version bytes 00 01 25, little-endian payload length, board word `0x1381`, payload CRC-16/XMODEM. ASCII `123456789` has CRC `0x31C3`. |
| Model label | `default`, `name-short`, `name-long` | Absolute byte 18 gives the stored byte count. Text follows and shifts subsequent fields. Empty stored name displays as “New model”. Firmware truncates inputs at 15 bytes, including UTF-8 sequences spanning that boundary. |
| Model bitmap | `bitmap-path`, `bitmap-max`, `bitmap-clear` | A 16-byte slot stores up to 15 UTF-8 filename bytes followed by NUL. Native clearing replaced the first byte and preserved the old trailing bytes. The model contains a reference to the separate image. |
| Output channel | `channel` | Output index 1 named “Flap left”, center +3, limits −72/+83, inverted. Matching Lua read-back and converted JSON agree. |
| Curve | `curve` | A native “none” curve named “Bench rate” changes the counted data before timers. Other types require individual evidence. |
| Timer | `timer`, `layout-references` | Timer 1 has down direction, start 173, alarm 37. Timer 0 in the second fixture refers to telemetry slot 1. Lua and converted JSON confirm the slot. |
| S.Port identity | `throttle-before`, `throttle-after`, `layout-references` | Four slots retain band 1, module 0, Physical ID `03` and sub-IDs 0, 1, 2, 4. Independently building them with Application ID `6802` instead of `6803` changes exactly bytes 366, 402, 447, 487 and checksum bytes 14, 15. Duplicate names occur on different module/band/sub-ID combinations. |
| S.Port variants | `sensor-variants`, `servo-addresses` | The first experiment creates 47 keys for receiver voltage, signal quality, RSSI and servo measurements. The second independently exercises 19 further servo address/sub-ID pairs. Different identities can select different trailing fields. |
| Order and key conflicts | `throttle-reordered`, `id-conflict` | Independent firmware saves swap slots, add/remove measurements, and create two “Twin” rows with matching module, band, sub-ID and Physical ID. Changing either twin to its peer's Application ID would collide. |
| Other sensor kinds | `diy`, `calculated-consumption`, `calculated-custom`, `calculated-operation` | The DIY key carries tag 2. Native calculated Consumption and Custom use tag 1 with subtypes 0 and 6. Default sources, a persistent flag and an operation count have different shapes. |
| Timer actions and limits | `timer-audio-one`, `timer-audio-three`, `timer-limits` | Ordered countdown value, countdown beep and named sound file, individual haptic flags, minimum and maximum signed 32-bit times. |
| Flight modes, mixes, logic switches, functions and variables | `flight-mode`, `free-mix`, `logic-switch`, `special-function`, `variable` | Independent default insertions identify each byte span. Firmware JSON confirms the second mode, free mix and 100% weight action, comparison switch, disabled Reset and variable bounds. Other variants need matching evidence. |
| Physical and extra trims | `trim-range-*`, `extra-trim-*` | Physical and extra trim ranges run from 0% to 100%. Extra trims add a name and separate Up/Down source references to the shared trim settings. Captures include the four menu modes, FS1 triggers and a second trim following a variable-length name. [Trim and trainer experiments](../../fixtures/models/trim-trainer.cjs) |
| Trainer | `trainer`, `trainer-master-*`, `trainer-slave-*`, `trainer-trim-sensors-*` | The eight Master/Slave and cable/Bluetooth/external SBUS/external CPPM combinations have native save/load evidence. Master stores 16 channel mappings with condition, operation, signed weight and destination. Slave stores start and count. The external-module settings survived ordinary 1.6.8 reloads. Converted 26.2 JSON can omit them when the module is disabled. |
| Radio modules | `rf-*` | Coverage includes internal ACCESS/ACCST, TD and TW plus tested XJT Lite, R9M Lite, Twin Lite Pro, PPM and SBUS variants. The standalone tests verified span edits for enabled external PPM (4–16 channels) and SBUS (16 channels) on the plane fixture with empty receiver slots. Receiver names and the XJT D16 failsafe menu are browsable. Physical binding, transmission, and failsafe behavior require a radio. [RF experiments](../../fixtures/models/radio.cjs) |
| Checklist | `checklist`, `checklist-sa-down`, `checklist-sa-none`, `checklist-failsafe` | The low two switch bits encode all four SA choices. The failsafe reminder has its own byte. Firmware-generated variants verify that edits preserve other switch bits. |
| Screen and widget data | `screen`, `widget-title`, `widget-timer-source`, `timer-widget`, `chart-widget`, `gps-widget`, `lipo-widget`, `channels-widget`, `text-widget` | Two layouts, counted widget slots, indices, per-widget fields and timer source references. A Value widget supports a zero-based `Timer N`, `Telemetry N` or `None` reference. The codec checks the selected target exists. |
| Checklist and chart limits | `checklist-throttle-*`, `chart-period-*`, `chart-auto`, `chart-manual`, `chart-inverted`, `chart-min-*`, `chart-max-*` | The checklist accepts a throttle threshold of −100 to +100. Chart intervals use 10 ms units (5–100), with a separate inversion flag. Auto range omits the two signed manual limits. For an unassigned source, manual bounds are −1024 to +1024 and may be equal. Source-dependent bound edits need a matching source experiment. |
| External Lua references | `lua-references`, `widget-reference` | The synthetic references are `FxTask`, `FxSrc` and `FxView`. The codec preserves length-delimited configuration bytes. The Lua implementation and assets reside outside the model. |
| Telemetry flags | `telemetry-competition`, `telemetry-bluetooth` | Independent toggle experiments identify the first two bytes after sensors. Competition remains read-only because the firmware clears the telemetry collection when it is enabled. |
| Remaining 0.1.37 structure variants | `logic-abs-gt`, `logic-abs-lt`, `logic-delta`, `logic-abs-delta`, `logic-range`, `logic-sticky`, `logic-edge`, `sf-*`, `calc-*`, `mix-action-*`, `screen-3x2`, `screen-3x3` | Decodes all 15 logic switch keys (including `min_duration`, `max_duration`, `confirm_on`, `confirm_off`, and `check_interval` after `negative` on Delta/`\|Delta\|`), all 11 special function keys (`0..=3`, `5..=11`), all 7 calculated sensor formulas (`0..=6`), DIY sensor keys and `lost_delay`, all 6 free-mix actions (`0..=5`) and `operation` (`Add`/`Multiply`/`Replace`), timer `persistent`/`stored_value`/`custom_stop`, trim `step` (`0..=6`) and `play_audio`, RF `module_types` and band `enabled`, channel `default` (`Custom`/`Default`), and all 15 screen layout enums (`0..=14`). [Structure variant experiments](../../fixtures/models/structures.cjs) |

A firmware experiment establishes the values it exercised. Sensor names, bitmap text and other opaque bytes can contain misleading byte patterns. A matching text fragment supplies no evidence that an offset belongs to a sensor entry. [Model Explorer support](../../README.md#model-explorer) · [Historical field capability matrix](FIELD_CAPABILITY_MATRIX.md)

### Record-type coverage matrix (`0.1.37`, X20 Pro AW FCC)

The decoder attaches unlabelled bytes to the next decoded field as `.preceding_bytes`. The path can change when a list is empty or an optional field is absent. Any remaining bytes at the end appear as `model.trailing_bytes`.

| Structure | Fixture IDs | Decoded keys & enums | Optional/variable fields & cross-references | Remaining opaque bytes |
| --- | --- | --- | --- | --- |
| Model settings | `default`, `name-*`, `bitmap-*`, `category-*` | `model.type` (`0..=4`), `model.swash_type` (`4`), `model.name`, `model.bitmap`, `model.runtime` | Variable-length `model.name` (0–15 UTF-8 bytes); category-specific `model.airframe_options` width (4/6/8/9 bytes) | `model.airframe_options`, `model.additional_controls` (2 bytes) |
| Timers | `timer`, `timer-audio-*`, `timer-limits`, `layout-references`, `actions/aw-*` | `mode` (`Up`/`Down`), `persistent` (`Off`/`On`/`Manual reset`), `custom_stop` (`Off`/`On`), `audio_actions` (`countdown_value`/`countdown_beep`/`play_file`/`play_value`) | Optional `stored_value` (`i32`) when `persistent != 0`; optional `stop_condition` when `custom_stop != 0`; source refs to telemetry/switches/timers | `name.preceding_bytes` (1 byte) |
| Channels | `channel`, `output-limits` | `default` (`Custom`/`Default`), `invert` (`Off`/`On`), `limit_min`, `limit_max`, `center`, `name` | Single-byte `Default` slot vs expanded custom channel record | `channels[i].parameters` (variable curve/slow/delay framing) |
| Trims | `trim`, `trim-range-*`, `extra-trim-*` | `step` (`0..=6`: `Exponential`..`Custom`), `mode` (`0..=3`: `Shared`/`Per flight mode`/`Custom`/`Off`), `play_audio` (`Off`/`On`) | Per-mode `default`/`lines`; extra trims add `name`, `trigger_up`, `trigger_down` | Custom line count before the first condition (`lines[0].condition.preceding_bytes` when present) |
| RF system | `rf-*`, [Multimodule](#external-multimodule) | `rf.module_types` (`Off` or module name), `type`, `protocol`, `enabled` (`Off`/`On`), `failsafe_mode` (XJT D16 and FlySky AFHDS 2A `0..=4`), `bands[*].enabled`, `channel_range` | Module-specific band list (`[0]`, `[0,2]`, `[0,1,2]`), three receiver labels or Multimodule subprotocol and options | `rf.modules[i].flags` (4 bytes), `enabled.preceding_bytes` (1 byte), unresolved failsafe values |
| Flight modes | `flight-mode` | `name`, `audio`, `active_condition`, `fade_in`, `fade_out` | Counted collection (`flight_modes.count`), cross-referenced by category `24` | `active_condition.preceding_bytes` (1 byte) |
| Mixes | `free-mix`, `mix-action-*`, `category-*`, `mix-camber*`, `mix-rud-to-ail*`, `k23-*`, `k27-*`, `boundary/*`, `mix-followup/*`, `k16-*` | `key` (`1`, `4..=18`, `20..=23`, `26`, `27`, `29`, `31`, `32`), `operation` (`Add`/`Multiply`/`Replace`), Free actions (`Curve`/`Weight`/`Differential`/`Offset`/`Slow`/`Trim`), `cut.sticky` | Counted Free actions and rates, curve selectors, trim refs and the mix fields below | `name.preceding_bytes` (1 byte), `parameters` on older non-free variants, upper seven bits of the Throttle Sticky byte |
| Curves | `curve`, `curve-*` | `type` (`None`/`Expo`/`Function`/`Custom`), `function` (`0..=6`), `easy_mode` (`Off`/`On`), `smooth` (`Off`/`On`), `points` | Easy mode (Y only) vs explicit X/Y (`2..=21` points), curve slot references (`2..=51`) | `name.preceding_bytes` (1 byte) |
| Logic switches | `logic-*` | `key` (`1..=15`: `Around`..`Edge`), `negative`/`confirm_on`/`confirm_off` (`Off`/`On`), `delay_on`/`delay_off`/`min_duration`/`max_duration`, `check_interval` | `values` (`2..=9` inputs), trailing `check_interval` (`u8` tenths) on `Delta` (`7`) and `\|Delta\|` (`8`) | `delay_on.preceding_bytes` (1 byte) |
| Variables | `variable`, `var-*` | `default`, `minimum`, `maximum`, `rates`, `actions` (`Assign`..`Repurpose`) | Counted `rates` (0–9) and `actions` (0–10); `Repurpose` adds `Trim` target + `step` | `name.preceding_bytes` (1 byte) |
| Special functions | `special-function`, `sf-*`, `special-audio-wait*`, `actions/aw-*` | `key` (`0..=3`, `5..=11`), `enabled`/`confirmation`/`write_*`/`center_silent` (`Off`/`On`), `module` (`Internal`/`External`) | Play audio elements (up to 74 tested). Wait duration (`2`) adds one byte in tenths of a second. Wait condition (`3`) adds a packed source. | `enabled.preceding_bytes` (1 byte), audio element counts, tags and padding in `.preceding_bytes`, `timing` (8 bytes on `Play audio`/`Play haptic`/`Play text`) |
| Trainer | `trainer`, `trainer-*` | `mode` (`Off`/`Master`/`Slave`), `link` (`0..=3`), Master `channels[0..16].mode` (`Off`/`Add`/`Replace`), `destination`, `active_condition`, Slave `channel_range` | Role-dependent body (0 bytes for `Off`, 16 channel rows for `Master`, start/count for `Slave`) | None |
| Telemetry | `throttle-*`, `sensor-variants`, `servo-addresses`, `xact-*`, `diy`, `calculated-*`, `calc-*`, `telemetry-*`, `sport-adc3-tail`, `sport-suffix-matrix*`, `sport-conditions/*` | `variant` (`S.Port`/`Calculated`/`DIY`), `formula` (`0..=6`), `display_unit` labels (`0..=45`), `operations[*].operator` (`Add`), `persistent`/`invert`/`competition` (`Off`/`On`), `bluetooth` (`None`/`Telemetry`) | S.Port catalog suffix widths, DIY `lost_delay`, Calculated optional `stored_value` (`Consumption`/`Trip`) and `sources` (`1..=4` on `Multi LiPo`) and `operations` (`Custom`) | `telemetry.additional_flags` (1 byte), S.Port `parameters`, Calculated `key_reserved` (6 bytes), DIY trailing `parameters` (10 bytes) |
| Checklist | `checklist`, `checklist-*` | `switches.sa` (`No check`/`Up`/`Middle`/`Down`), `failsafe` (`Off`/`On`), `throttle_value` | Counted `pot_values` | High switch bits in `checklist.switches`, `analog_checks`, `function_switches` remain raw integers |
| Lua references | `lua-references`, `widget-reference` | `lua.sources`, `lua.tasks`, widget `FxView` 8-byte ASCII keys | Length-delimited `configuration` blobs | `configuration` payload bytes (owned by external Lua script) |
| Screens & widgets | `screen`, `screen-*`, `*-widget`, `widget-*`, `chart-*` | `layout` (`0..=14`: `1+3 with trims`..`2x3 with trims`), widget `key` (`0..=9` + Lua key), `title`/`reversed_order`/`vertical`/`inverted`/`auto_range` (`Off`/`On`), Value `source` | Counted screens & widgets; `auto_range == 0` includes manual `maximum`/`minimum` (`i32`) | `screens.selection` (1 byte), Lua widget `configuration` |

## Camber and Rud => Ail mixes

Synthetic saves from the pinned X20 Pro AW FCC ETHOS 1.6.8 native Mixes menus establish the layouts for `0.1.37`. The 26.2.0 `0.2.29` conversion corroborates the saved settings as JSON. The [complex fixture manifest](../../fixtures/models/complex/manifest.json) records the seed, comparison and expected read-back for each [menu replay](../../fixtures/models/complex/cases.cjs). Matching 1.6.8 reopens and resaves reproduced the captures after runtime and CRC normalization.

To replay the selected mix captures, use a fresh output directory and the extracted runtimes from [Reproduce the corpus](#reproduce-the-corpus). The generator recreates historical seeds in memory.

```powershell
node fixtures/models/complex/generate.cjs "$sim168" "$replay" "$sim2612" "$sim2620" --case mix-camber-rud-to-ail-settings --case mix-camber-rud-to-ail-telemetry
node fixtures/models/verify-replay.cjs fixtures/models/complex "$replay" --partial
```

| Stored order | Evidence |
| --- | --- |
| Common mix header | Little-endian `u32` key (`21` Camber or `26` Rud => Ail), tag `01`, byte-counted name, four-byte flight mode mask and packed activation source. Renaming Rud => Ail to `Rud => AilQ` leaves the key intact. Changing activation from Always on to FS1 changes `01 00 00 00` to `0C 00 00 00`. Each set bit includes the corresponding zero-based flight-mode slot. Unused bits are preserved. |
| Curve | Default selector followed by a little-endian `u16` count and that many `(selector, packed condition)` pairs. Selector `02` refers to `curves[0]` in the Bench curve captures. The conditional Rud => Ail capture adds `01 00 02 0C 00 00 00` after the default selector in place of an empty count. |
| Destinations | A byte count followed by one byte per output. `00` means unassigned, `04` selects CH4 and `03` selects CH3. The Camber menu saved counts from 1 to 12 and Rud => Ail from 1 to 4. |
| Camber input | One packed operand after the destinations. Unassigned is `00`. Assigning the first analog member saves `08 00 00 00`. Rud => Ail shows a fixed Rudder source in the native list and proceeds directly to the weights in the file. |
| Weights | One packed operand per output, in output order. Default values use `81 0A` (Camber) and `81 32` (Rud => Ail). Changing only the first weight to −200 or +200 expands that operand to `82 38 FF` or `82 C8 00`. |

`mix-camber-rud-to-ail-settings` saves both mixes before a named curve. `mix-camber-rud-to-ail-telemetry` adds both to the four-sensor S.Port seed and retains their order and IDs. The decoder reads the records sequentially and exposes their fields read-only.

### Ele => Camber and Rud => Ele

On X20 Pro AW FCC 1.6.8, adding **Ele => Camber** saves key `23`. The menu allowed one to eight destinations. The packed input after the destinations changed from Elevator (`08 00 01 00`) to Rudder (`08 00 00 00`) in a separate save. **Rud => Ele** saves key `27` with one to four destinations. The native list shows Rudder, but the record goes directly from destinations to weights. Signal flow links the fixed Rudder function through the saved mix key. Stored parameter bytes can overlap decoded fields. Signal coverage reports a gap only when a relationship remains unverified.

Both use the header, curve and weight encodings above. Independent saves changed activation to FS1, selected a conditional curve and reassigned outputs. In `k23-k27-k26-curves` the three records occupy byte ranges [284, 326), [326, 357) and [357, 391). The named curve follows. The telemetry pair retains four S.Port sensors. The [menu replay](../../fixtures/models/decoder/mix/generate.cjs) checks native resaves and the 26.2.0 converted settings against the [recorded expectations](../../fixtures/models/decoder/mix/manifest.json).

```powershell
node fixtures/models/decoder/mix/generate.cjs "$sim168" "$replay" "$sim2612" "$sim2620"
node fixtures/models/verify-replay.cjs fixtures/models/decoder/mix "$replay"
```

### Additional mix layouts

The X20 Pro AW FCC 1.6.8 saves below use the common header through activation. Destination lists store a byte count and one channel byte per assignment. The decoder identifies verified implicit inputs from the saved mix type. These inputs do not have a separate source operand. [Key 17 evidence and limits](multi.md#aileron-to-flaps)

| Key and native mix | Body after activation, in stored order |
| --- | --- |
| `18` Ail => Rud, `29` Thr => Ele | Curve, 1–4 destinations, one packed weight per destination. Both inputs are implicit. |
| `20` Butterfly | Curve, 1–12 destinations, packed input, one packed weight per destination. |
| `22` Flaps => Ele | Curve, 1–4 destinations, one packed weight per destination, then packed input. |
| `31` Test mix | 1–64 destinations, then eight single bytes. Slow up/down and the final up/mid/down delays use tenths of a second. Between them are minimum, maximum and offset in whole percent. Minimum and offset have signed values. The native menu saved maximum values from 0 to +100. |
| `32` Offset | 1–64 destinations, packed offset, then one reversal bit per assignment starting at bit 0, rounded up to whole bytes. Reversing assignments 8 and 9 saves `80 01`. A negative source and a reversed assignment are separate settings. |

The [boundary captures](../../fixtures/models/decoder/boundary/manifest.json) explain two earlier errors. Reading a fixed seven operands for Butterfly or three for Flaps => Ele consumed part of the next record. The apparent source `61` and tag `66` came from the next mix name. The [follow-up captures and replay](../../fixtures/models/decoder/mix-followup/README.md) check subsequent mixes, curves and telemetry. For keys 31 and 32, only native 1.6.8 resaves verified the 64-assignment cases. The 26.2.0 conversion did not confirm either maximum.

**Ailerons order (key 4).** In three Glider saves the 1.6.8 editor matched the stored assignment order. The 26.2.0 conversion reversed each pair in both the converted file and JSON. For example, changing only Output1 took the native list from `02 01 05` to `02 04 05` and the converted list from `02 05 01` to `02 05 04`. Use the native order for format `0.1.37`.

**Historical trim references.** The [native cross-trim checks on seven historical profiles](CONTROLS.md#native-cross-trim-checks-on-seven-historical-profiles) distinguish the saved physical assignment from the functional value consumed by keys 4, 5 and 6 with Trim On and key 16 with Default input trim and the stock Throttle input (category 8, member 2, options 0). This evidence applies only to read-only signal tracing on the listed board and format pairs.

**Throttle (key 16).** The [menu captures](../../fixtures/models/decoder/throttle/manifest.json) put the packed input before the curve, its conditional selectors and the destination list. Cut stores its condition, trigger and idle operands, then a flags byte. Only bit 0 describes Sticky. Hold stores its condition and value. The low-position trim byte precedes the input trim source. `0E 00 FF FF` (Default) and `0E 00 FE FF` (None) are selectors. The combined save retains a logical-switch curve condition and a following Free mix.

Use fresh replay directories. The [Throttle verifier](../../fixtures/models/decoder/throttle/verify.cjs) checks each corpus and allows only the variable upper Sticky bits and corresponding CRC differences between fresh wizard saves. Unchanged model round trips preserve the entire byte.

```powershell
$cases = 'fixtures/models/decoder'
node "$cases/boundary/generate.cjs" "$sim168" "${replay}-boundary" "$sim2612" "$sim2620"
node fixtures/models/verify-replay.cjs "$cases/boundary" "${replay}-boundary"
node "$cases/throttle/generate.cjs" "$sim168" "${replay}-throttle" "$sim2612" "$sim2620"
node "$cases/throttle/verify.cjs" "${replay}-throttle"
```

### Signed packed constants

The native X20 Pro AW FCC 1.6.8 Logic editor writes tag `1E` followed by a signed little-endian 32-bit integer for a large pressure threshold. A value of one billion uses `1E 00 CA 9A 3B`. The operand ends before the activation condition. Its bytes do not refer to a sensor or other object.

The [controlled saves and constructed probes](../../fixtures/models/decoder/threshold/manifest.json) check positive and negative boundaries, a following logic switch and telemetry. Separate probes placed the same representation in a Free mix weight, an analog comparison, timer operands and variable bounds. Native resaves and 26.2.0 read-back confirmed those values. The older decoder also accepts `83` for compatibility. The experiments did not establish it as a native encoding.

```powershell
node fixtures/models/decoder/threshold/replay.cjs "$simRoot"
```

## Play audio Wait duration

The 1.6.8 native Play audio editor writes a Wait duration element as `02` followed by one unsigned byte in tenths of a second. The same saves converted by 26.2.0 report `duration` values `0`, `10`, `11` and `100` for 0, 1.0, 1.1 and 10.0 seconds. Separate synthetic byte probes at `101` and `255` survived matching 1.6.8 resaves and 26.2.0 read-back, so the decoder reads the full byte range. The native control offers 0–10 seconds.

The `special-audio-wait-value` and `special-audio-wait-file` captures place a Play value or Play file immediately after Wait duration, followed by eight timing bytes and the rest of the model. Both models contain ADC3 and servo voltage. The formerly unsupported `special-audio-wait-condition` capture now decodes as an unset condition. [Generation cases](../../fixtures/models/complex/telemetry.cjs)

### Timer Play value and Play audio Wait condition

On X20 Pro AW and X20RS FCC 1.6.8, tag `03` has two distinct layouts in the [action captures](../../fixtures/models/decoder/actions/manifest.json).

- **Timer audio** uses `03` for Play value, followed by little-endian `u16` start and step and one haptic byte (0 or 1). There is no filename or source. A mixed sequence places it between Play file and Countdown beep. The timer action limit remains 10.
- **Play audio** (special function key 3) uses `03` for Wait condition followed by a packed source. The editor saved `03 00` for unset and `03 0C 00 00 00` for FS1. The little-endian `u16` after mode counts elements within this function. Eight opaque timing bytes follow the sequence.

Synthetic sequences of 64, 65 and 74 elements survived native resave on both boards. The 26.2.0 conversion confirmed the elements, following Screenshot function and ADC3 sensor. **74 is the tested decoder ceiling** for this sequence. The firmware maximum remains unknown. Larger counts and unknown tags stop decoding.

For the [action replay](../../fixtures/models/decoder/actions/replay.cjs), set `$simRoot` to the parent of the X20 Pro AW `1.6.8` and `26.2.0` directories and use the [X20RS runtimes](#external-multimodule) above.

```powershell
node fixtures/models/decoder/actions/replay.cjs "$simRoot" "$rs168" "$rs2620"
```

## Telemetry collection

The default file's 16-bit little-endian slot count begins at offset 353. A five-byte model label moves it to 358. Adding a timer name and assigning its telemetry source also moves it. Each record has an eight-byte key, a one-byte name length, its text and a type-dependent body. The source slot is its index in the original ordered collection.

| Offset within the S.Port key | Encoding |
| --- | --- |
| 0 | Variant 0 for S.Port |
| 1 | Module index, verified with internal 0 and external 1 |
| 2 | Band, verified with 0 and 1 |
| 3 | Raw receiver routing byte. Bit meanings need a controlled receiver-index experiment. |
| 4 | Sub-ID |
| 5 | Physical ID |
| 6..8 | Little-endian Application ID |

After the text, the first 11 bytes hold a display unit, decimal count, flags and two 32-bit limits. The reset source follows. A missing source is one zero byte. The observed telemetry and switch-position references store a one-byte category, one option byte and a two-byte little-endian member. A timer referencing telemetry slot 1 stored `16 00 01 00`. Variable and arithmetic operands need additional framing.

The S.Port catalog ([`src-tauri/crates/ethos-model/src/sport_catalog.rs`](../../src-tauri/crates/ethos-model/src/sport_catalog.rs)) defines the record suffix lengths after the reset source, including the two-byte lost-sensor delay. Equal lengths can encode different fields. In a controlled read-back, substituting `0100` for `F010` changed a 10,000 ms warning delay to 12,839 ms.

### VFAS and LiPo

X20 Pro AW FCC 1.6.8 saves ten bytes after the reset source for `0210/0` (VFAS) and `0300/255` (LiPo), including the lost-sensor delay. Each [isolated record](../../fixtures/models/decoder/sport/manifest.json) matches its copy between ADC3 and a servo voltage sensor. Both neighbors match the control. The following checklist retains its −100 throttle threshold.

After reopening each save, a separate 1.6.8 Lua tool looked up sensors by slot. It read back `00` for VFAS and `FF` for LiPo. The 26.2.0 JSON omits the LiPo sub-ID. Only these exact pairs use the new layout entries. Their parameters stay opaque and the editable address range stays unchanged.

Run the [S.Port replay](../../fixtures/models/decoder/sport/replay.cjs) with the parent of the extracted `1.6.8` and `26.2.0` directories.

```powershell
node fixtures/models/decoder/sport/replay.cjs "$simRoot"
```

### S.Port identities used by conditions

The [X20 Pro AW FCC captures](../../fixtures/models/decoder/sport-conditions/manifest.json) cover each exact pair alone and between known records in both orders. Native 1.6.8 slot read-back and 26.2.0 conversion confirm order and identity. Widths include the lost-sensor delay. The following checklist retains its −100 throttle threshold.

| Bytes after reset | Application ID / Sub-ID |
| --- | --- |
| 2 | `0110/0`, `0200/0`, `0700/0`, `0710/0`, `0720/0`, `0730/0`, `0730/1`, `0840/0`, `0D9E/1`, `0DBE/0`, `0DBE/1`, `0DC0/1`, `0DD0/0`, `0E68/0` |
| 7 | `0510/0` |
| 10 | `0DEE/0`, `0DEE/1` |

The existing two-byte `0DD0/1` entry stays separate. A complete list verifies slot identities while parameter coverage remains partial. The decoder preserves the suffixes as opaque `parameters`. Unknown pairs leave the list incomplete. The existing X20 Pro AW Physical ID edit rules apply. These entries add no Application ID ranges or creation templates.

```powershell
node fixtures/models/decoder/sport-conditions/replay.cjs "$simRoot"
```

### ADC3 and additional S.Port identities

ADC3 is `0900/0`. The `sport-adc3-tail` fixture identifies its two-byte suffix as `10 27` (`10000` in 26.2.0 JSON), immediately followed by the servo voltage record. The 1.6.8 Lua API rejected the separate `0900/1` creation attempt. `0910/0` is ADC4.

Individual 1.6.8 saves of the catalog entries below matched byte-for-byte in the `sport-suffix-matrix` and `sport-suffix-matrix-reverse` collections after accounting for the deliberately assigned Physical IDs. The comparison included the next records and trailing sections. Independent 26.2.0 read-back corroborated names, order and identities. [Complex fixture manifest](../../fixtures/models/complex/manifest.json)

| Bytes after reset | Application ID / Sub-ID |
| --- | --- |
| 2 | `0900/0`, `0910/0`, `0F10/2`, `0F30/1`, `0800/255`, `0830/0`, `0850/255`, `1030/1`, `1030/2`, `0A00/0` |
| 3 | `0F30/0`, `0820/0` |
| 6 | `0400/0`, `0410/0` |
| 7 | `0500/0` |
| 10 | `0F10/0`, `0F10/1`, `F104/0`, `1030/0` |

The native GPS and GPS clock records use Sub-ID `FF` (`255`). Converted JSON omits that Sub-ID and renumbers their display units from saved `48` and `49` to `55` and `56`. The decoder retains the original byte values. These new identities are inspectable, and the Application ID writer still requires a verified compatible address family.

FrSky documents the XACT address range in its [telemetry manual](https://ethos-doc.frsky-rc.com/model-setup/telemetry/). The `xact-matrix` fixture covers all 96 address and Sub-ID combinations supported by the inspector. `xact-matrix-remap` independently saves the same records with their Application IDs rotated by one. The pinned X20 Pro AW FCC ETHOS 1.6.8 simulator produced both. Replacing the ID bytes and checksum reproduces the remapped fixture exactly.

## Historical standalone milestones

### Sensor collection changes

The desktop app appends complete records to the counted telemetry collection. New S.Port entries use the display fields and protocol payload of a matching firmware-discovered Application ID and sub-ID from the public corpus. Paste copies the complete encoded record. Export checks S.Port keys against the original model and preserves the source file.

The [reference coverage matrix](DEPENDENCIES.md) lists decoded source operands, curve selectors and fixed slot relationships. The dependency browser and the health check share these links. Cascade can remove verified counted records and clear widget slots. A retained packed reference keeps its source category and options while its member follows the target's new slot. The writer checks the resulting counts and reference stream after reopening. Fixed settings, opaque Lua and incomplete formats can block deletion.

### Curves, logical switches and variables

| Native experiment | On-disk observation and read-back |
| --- | --- |
| Custom curves | After the packed offset and point count, the first byte is Easy mode and the next is Smooth. Easy mode stores Y only. Explicit X uses whole percentages and Y uses tenths. The native UI supports 2–21 points and endpoint X values of −100 and +100. Equal neighbouring X values make a step. ETHOS clamped requested Y values of ±125.5% to ±100%. [Curve experiments](../../fixtures/models/curves.cjs), [FrSky curve controls](https://ethos-doc.frsky-rc.com/model-setup/curves/) |
| Curve selectors and dependencies | A free mix used its default curve and an FS1 conditional curve. Native movement from slot 0 to slots 1 and 4 changed both stored selectors from 2 to 3 and 6. Removing the referenced curve cleared both selectors to zero while keeping the condition and the other curves. Inline Expo uses selector 1 followed by a packed operand. The existing curve also retained its mix reference when resized 3 → 5 → 2 points. |
| Expo and function curves | Expo offset uses tenths, exponent and weight use whole units. The corpus exercises signed ±125 for exponent/weight and ±125.5% for offset. Seven function menu selections are recorded. Calling the 1.6.8 Lua Expo offset setter on another curve type changes it to Expo. |
| Logical switches | Native controls verify equality, greater/less-than, Boolean AND/OR/XOR and timer generator. The Boolean functions use 2–9 source operands. SA, SB and FS1 have independent category/member references. The analog threshold menu gave −100% and +100%. The timer duration menu gave 0.1–175.0 seconds, stored in tenths. Inversion and the two delay fields have separate controlled captures. [Logical switch experiments](../../fixtures/models/logic.cjs) |
| Variables | Each conditional rate stores its condition and value. The first eight action operators share the same framing. Repurpose adds an explicit trim source and step. The native step menu gave −1000 and +1000 raw units. Adding and removing the first of two rows preserved the remaining row. A variable can store up to 9 conditional rates and 10 actions on this firmware. [Variable experiments](../../fixtures/models/variables.cjs) |

| Issue | Current evidence and scope |
| --- | --- |
| #124 · Fixtures | The manifest inventories the public 1.6.8 captures from all five wizard categories and records each file's digest, payload length, CRC and board. Independent runtime read-backs confirm the requested settings. |
| #125 · Codec and CLI | The offline reader opens the X20 Pro AW `0.1.37` configurations listed above and exposes typed paths, exact byte ranges and opaque data. A supported unchanged model serializes byte-for-byte. |
| #126 · Comparison and repair | The four Application ID differences are reproducible in the public and local acceptance pairs. Selected repairs preserve independent bytes. The writer rejects new key conflicts and Application ID changes outside the compatible XACT family defined by the catalog. |
| #127 · Desktop | Windows x64 desktop and CLI share inspection, comparison, staging, validation and exclusive copy export. The package includes an example backup/current pair. |
| #128 · Schema coverage | Verified `0.1.37` X20 Pro AW FCC structures cover model settings, timers, channels, trims, RF profiles, flight modes, mixes (including all six free-mix actions), curves, all 15 logic switch keys, variables, all 11 special function keys, trainer, S.Port/DIY/all 7 calculated telemetry formulas with `display_unit` (`0..=45`), checklist, Lua registrations, and all 15 screen layouts and widgets. Remaining opaque bytes and unresolved enums (such as non-XJT failsafe modes, `model.airframe_options`, S.Port trailing bytes, and Lua script blobs) are explicitly marked and tracked in the coverage matrix above. |
| #129 · Same-format editing (retired in #137) | Historical single-field encoders were verified on these fixtures and then removed in the [#137 read-first slim-down](https://github.com/doppleganger53/sloppy-ethos/blob/8272e8129a6848305845c37584cde3f63ed8ac7e/model-inspector/docs/REDUNDANCY_REVIEW.md) because native ETHOS / simulator menus already edit those settings; the decoder and fixtures remain intact. |
| #130 · Optional validation | Real firmware loaded and resaved disposable copies in 1.6.8. Explicit tests of 26.1.2 and 26.2.0 detect conversions. Saved exports remain separate from disposable read-backs. |
| #131 · Distribution | The plane milestone at `c20b9da` passed the hosted portable codec, Windows build and clean-Windows package jobs. The smoke test opens the examples, compares, stages and exports through the GUI and packaged CLI. This run verified a test package. [Hosted run](https://github.com/doppleganger53/sloppy-ethos/actions/runs/46085294357) |

## Optional firmware read-back

Use the extracted runtime directories from [Reproduce the corpus](#reproduce-the-corpus). To save a read-back, set `$readback` to a new `.bin` path and append `--readback "$readback"` to the adapter command. Set `$sim2612` and `$sim2620` to the corresponding extracted directories if you want to run those firmware tests.

```powershell
node fixtures/models/simulator/validate.cjs "$sim168" fixtures/models/throttle-after.bin
$env:ETHOS_EDITOR_SIM_168 = $sim168
$env:ETHOS_EDITOR_SIM_2612 = $sim2612
$env:ETHOS_EDITOR_SIM_2620 = $sim2620
node --test fixtures/models/simulator/runtime.test.cjs
```

The standalone adapter emits a JSON report with the firmware revision, read/write diagnostics, warnings, source and resulting formats, and changed byte ranges. A successful `ok` or `converted` report requires fresh firmware read and write diagnostics plus validation of the resulting model header and checksum. The 26.1.2 and 26.2.0 adapters report conversion to `0.2.22` and `0.2.29`, respectively. A requested read-back file must have a fresh name. Normalization can change runtime counters and firmware-managed settings.

The optional `ethos-model-validation` crate adds decoded differences for a `0.1.37` read-back. Conversion reports contain byte ranges because the converted formats are outside decoder coverage.

Validation consumers using `default_adapter()` look for `simulator/validate.cjs` beside their executable. Debug builds fall back to `fixtures/models/simulator/validate.cjs` in the source checkout. For a release consumer, place `validate.cjs`, `runtime.cjs` and `worker.cjs` together in the executable's `simulator/` directory. The source-tree adapter command above also runs directly without a Rust executable. [Validation crate](../../src-tauri/crates/ethos-model-validation/src/lib.rs)

The experiments use FrSky's published Lua and WebSimulator APIs. The results on this page describe simulator and standalone Inspector runs. [1.6.8 Lua reference](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/1.6.8/lua-doc.zip) · [WebSimulator API](https://github.com/FrSkyRC/ethos-tools/blob/f0a24ec3a2d9f3949d8fc521fd21d4001c8ee912/simulation/wasm_simulator.md) · [Pinned evidence](https://github.com/doppleganger53/sloppy-ethos/blob/8272e8129a6848305845c37584cde3f63ed8ac7e/model-inspector/FORMAT.md)
