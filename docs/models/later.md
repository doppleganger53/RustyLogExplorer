# Historical ETHOS records, 0.1.22 through 0.1.35

These are inspection profiles. The common reader uses the saved version for the differences below. It never invokes ETHOS during inspection. It retains the original bytes and offsets, including the unmodified source tag at the beginning of each operand.

## Evidence by combination

Each row summarizes a separate comparison of a genuine saved file with matching-board [ETHOS 1.6.8](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/1.6.8) and [26.2.0](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/26.2.0) FCC WebSimulators. Each ran with a fresh in-memory filesystem. The former read and saved the file as 0.1.37. The latter reported the settings as JSON. Both are upgrade observations. Only the 0.1.35 fixtures below also have a native writer check.

The final column counts mixes whose saved mode bitsets were checked against JSON activeFlightModes in a second experiment. On disposable copies the first six masks were set to alternating bits, the first and second bits, the last bit and no bits, respectively. The remaining masks were left alone. Both the mix count and ordered lists of enabled mode indices matched for all 268 mixes. The 20 low bits are indexed from zero. A set bit includes the mode.

| Board | Format | Distinguishing checks | Mode masks |
|---|---|---|---:|
| X20S | 0.1.22 | Short outputs, whole-percent curve Y, no runtime | 25 |
| X20S | 0.1.23 | Short outputs, whole-percent curve Y, runtime | 13 |
| X20S | 0.1.28 | Output delay count, tenths for Y, shifted sources | 19 |
| X20S | 0.1.31 | Unshifted sources, longer Multimodule tail, two telemetry flags | 13 |
| X20S | 0.1.33 | Shorter Multimodule tail, third telemetry flag | 9 |
| X20S | 0.1.34 | Three telemetry flags, output and mix order | 10 |
| X20S | 0.1.35 | Native two-mode Free mix and readback | 20 |
| X20RS | 0.1.22 | Short outputs, XJT Lite tail, no runtime | 31 |
| X20RS | 0.1.23 | Short outputs, XJT Lite tail, runtime | 31 |
| X20RS | 0.1.28 | Output delay count, shifted sources, longer Multimodule tail | 31 |
| X20RS | 0.1.33 | Shorter Multimodule tail, third telemetry flag | 11 |
| X20RS | 0.1.34 | Throttle to rudder weight and destination, Multimodule variants | 20 |
| X20RS | 0.1.35 | Native two-mode Free mix and readback | 28 |
| X20 Pro AW | 0.1.34 | Same payload through the settings before the runtime on resave | 7 |

## Record differences

- **Outputs and curves.** At 22 and 23 the direct curve is followed by two saved parameter bytes, with no intervening delay count. Nonzero trailing parameters made the location of the added count distinguishable. The newer writer scaled stored integer custom Y coordinates by ten while preserving their percentage. At 28 and above the count is present and the Y scale is ten.
- **Operands.** Controlled source tags 16 through 28 were compared in corresponding fields after upgrade. Through 28 the categories 19 through 28 move up by one in the common vocabulary. For example saved 21 addresses telemetry and 23 addresses a flight mode. The original member and options remain unchanged. At 31 and above those tags stay in place.
- **Inverted mix conditions.** In all 14 combinations, setting a logic switch and flight mode active condition to member zero with option 1 preserved the option and member in both the 1.6.8 save and 26.2.0 JSON. The native 1.6.4 Mixes menu on both boards showed Test and FM0 with option 0, then !Test and !FM0 with option 1. This experiment added a named AND switch to the synthetic model. All eight 1.6.4 settings payloads survived reopening and saving unchanged apart from runtime. This establishes the displayed inversion, without simulating switch state.
- **Radio.** With the [pinned multi script](../../fixtures/models/decoder/rf/manifest.json) loaded, type 15 has an additional opaque two-byte pair at 22, 23, 28 and 31. The same difference appeared with X20RS external type 2 protocol 0 at 22 and 23. Comparing the subsequent flight-mode counts and records with the firmware save confirmed alignment. Type 15 protocol 6 subprotocol 0 also matched at 33 and 34, and subprotocol 1 at 34. The 29-byte record survived the save unchanged in each of those variants.
- **Telemetry and screens.** At 22 and 23 S.Port 0100 sub-ID 0 has a two-byte suffix. The newer writer inserted one byte before the next sensor. At 22 through 31 the two flags after the sensors lead directly to the screen count. At 33 and above there is a third byte. Nine additional 22, 23 and 28 readbacks matched 27 per-screen widget counts and 82 recognized source or pause operands. Unknown and omitted JSON operands were excluded.
- **Runtime.** Five paired 22 and 23 payloads across both boards were identical up to the four extra bytes in 23. The 22 files end after the Lua lists. The counter in 23 and later matched JSON runTime before the simulator saved the model.

## Native regression fixtures

The two [synthetic fixtures](../../fixtures/models/m4/later) came from [ETHOS 1.6.4](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/1.6.4), revision 16a51301.

| Board | FCC WebSimulator ZIP SHA-256 |
|---|---|
| X20S | 0ccd69c0bd73caf8cab8bfc3319bd153c8f2c5747a43560d12024b900727fadb |
| X20RS | 8c501127036aebc64341e2a9bebc1d399f7c68cf99a9cf4e279f1a9db5848415 |

Starting from default settings, add a flight mode, save, reopen, add a Free mix and save again. Each file round-tripped through the native writer with only the runtime and CRC normalized. The [tests](../../src-tauri/crates/ethos-model/tests/m4_later.rs) also assemble partial streams with specific historical boundaries and unknown records.

## Limits

These checks establish specific saved fields and boundaries. They do not certify entire traces. The 26.2.0 JSON sometimes reverses paired destinations, reports fade times in seconds and exposes raw timer values. Keep the original destination order. Unknown sensor types and unsupported mixes can still stop traversal before later settings. No write eligibility is extended.
