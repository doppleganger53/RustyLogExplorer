# Early model evidence

The [synthetic tests](../../src-tauri/crates/ethos-model/tests/m4_early.rs) construct each layout from settings, exercise loose files and ZIP members, reject writes and check that an unknown mix leaves the following tables unread. They use a sentinel suffix and are unsuitable for loading into a radio.

Each row has an independent paired read in the matching board's FCC WebSimulator. [ETHOS 1.6.8](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/1.6.8) reported revision a6b30b5e and wrote 0.1.37. [ETHOS 26.2.0](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/26.2.0) reported revision 0a6b337c and supplied a separate model JSON view. The reader uses the original bytes. These checks do not establish native historical runtime or physical-radio behavior.

The table records the initial early-reader scan before the additional [variant](variants.md), [S.Port](sport.md) and [screen](tail.md) checks.

| Board | Format | Distinct inputs reaching telemetry | Complete sensor lists | Mode masks checked in one model |
| --- | --- | ---: | ---: | ---: |
| X20S | 0.0.51 | 9 | 8 | 11 |
| X20S | 0.1.11 | 25 | 13 | 17 |
| X20S | 0.1.15 | 10 | 6 | 17 |
| X20S | 0.1.16 | 8 | 4 | 10 |
| X20S | 0.1.17 | 13 | 6 | 19 |
| X20S | 0.1.19 | 35 | 20 | 25 |
| X20RS | 0.1.19 | 1 | 1 | 6 |

These counts measure initial reader progress. Before the additional sensor work, 43 lists stopped at unverified external variants 5–7 or S.Port identifiers F105 and 0E5F. Some converted lists lost entries. The later [screen checks](tail.md) reached the end of the checklist in 96 cases. The reader makes no trailing runtime claim. Changing the last four bytes in 0.1.11 produced a collection-size error in ETHOS.

## Differential checks

Start a fresh in-memory filesystem per read. Change a setting or insert a known sequence at a measured record boundary in a disposable buffer. Update payload length and CRC. Require the expected model, changed values and following records in the firmware output. Keep original ranges and saved order. Converted destinations can reverse order within a pair. Firmware JSON expresses fades in seconds while stored values are tenths.

- **All seven combinations.** Setting the first output to inverted with +95.6% and −96.5% limits, and RF start to 2, changed the corresponding saved settings. Set the first six masks to 0x55555, 0xAAAAA, 1, 2, 0x80000 and 0. Every mix's low 20 bits, including the remaining untouched masks, matched the indices in the 26.2.0 activeFlightModes array. Conversion may disable a Multimodule. In those cases the check established the following flight-mode and mix boundaries only.
- **0.0.51.** A single default mode with four zero trim values preceded the mixes. Four inserted mixes assigned channels 25 through 28. The firmware retained distinct aileron and elevator differential values stored on opposite sides of the output list. Separate throttle and free mixes retained cut, hold, switch input and destinations. Source classes 12–16 retained their numbers, 17 became 18 and 18–24 became 20–26. Class 25 also changed member. A three-point custom curve retained signed coordinate pairs. An Edge with delays 1 and 2 and minimum 10 became 0.1, 0.2 and 1 seconds. A play-value function retained its telemetry slot. A descending timer retained start 180, alarm 60 and separate start and reset switches. Implicit counting sources, generated actions, throttle input-trim selection and untested mode or curve forms remain incomplete.
- **0.1.11 through 0.1.19.** Ordered stock mixes confirmed the source class shift from 19–28 to 20–29. The 0.1.17 and 0.1.19 output tail 2A 00 gained a zero immediately before it on resave. Through 0.1.17, free mixes lost seven bytes after their first inversion byte while the operation and following weight survived. Flaps and key 30 retained the assigned weight and dropped three unused slots in a one-output experiment. In 0.1.19 key 30 took one weight for the same destination count. The later reader also confirmed the Thr to Rud identity by firmware readback.
- **All six early 0.1.x combinations.** A five-point custom curve retained whole-percent ordinates after the upgrade scaled them by ten. A Boolean switch's timing bytes 1, 2, 3 and 4 became four little-endian words. Its negative flag, comment and following Screenshot condition survived. Older flags differ from 0.1.19. A named variable with default 55, limits ±100 and conditional assignment 14 gained an empty comment. A descending timer retained two switch conditions, a custom stop and an analog counting source.

Matching readbacks verify the tested settings only. Unverified options, missing sensor relationships and unknown content after telemetry remain open for signal-path acceptance.

## X20S 0.0.51 mode and throttle checks

In separate ETHOS 26.2.0 readbacks of disposable buffers, changing the last two bytes of the single default mode to 5 and 8 yielded fade-in 0.5 s and fade-out 0.8 s. Swapping 128 and 255 swapped 12.8 s and 25.5 s. The original four zero trim values and following mix list remained intact.

After the throttle hold condition, the signed little-endian hold value occupies four bytes. With low bytes 9C FF, changing the high word from FFFF to 0001 or FFFE changed −100 to 130972 or −65636. Independently changing the last four bytes to 01 00 00 00, 00 01 00 00, 00 00 02 00 or 00 00 00 80 yielded lowPositionTrim values 1, 256, 131072 and 2147483648. Only 0 and 1 have display labels.

The converted inputTrim stayed at trim member −1 across those probes and changes to the cut flags and analog input options. No separate saved selector was established. The reader leaves input_trim absent.
