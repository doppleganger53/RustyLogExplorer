# X20RS native 0.2.20 and 0.2.22 evidence

Inspection and comparison only. The decoder reads the original bytes. Firmware conversion is confined to the separate verification process.

| Header | Matching X20RS FCC WebSimulator | Native observations | Limit |
| --- | --- | --- | --- |
| 0.2.20 | [26.1.0](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.1.0/X20RS-FCC-WebSimulator.zip), 76905fec | 11 genuine models compared through the last record | One additional 24-destination Free mix has a firmware warning |
| 0.2.22 | [26.1.2](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.1.2/X20RS-FCC-WebSimulator.zip), ca464ac3 | One genuine model compared through the last record | Narrow genuine sample |

## Reproduce the synthetic checks

Extract the two archives above and the [26.2.0 comparison runtime](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.2.0/X20RS-FCC-WebSimulator.zip) into separate directories. Run from the repository root with each argument pointing at the directory containing the JS and WASM files. The replay checks their SHA-256 digests before loading them and uses a fresh firmware process and memory filesystem per read.

~~~text
node fixtures/models/m4/modern/replay.cjs <26.1.0-dir> <26.1.2-dir> <26.2.0-dir>
cargo test --locked --manifest-path src-tauri/Cargo.toml -p ethos-model --test m4_modern
~~~

Each fixture started from the matching firmware’s default plane, with synthetic records inserted into the corresponding collection and length and CRC recomputed. The committed bytes are the matching firmware’s own save. The replay requires no conversion on native load and checks the next save byte for byte from the beginning of the payload to the last four bytes, the changing runtime counter. It checks the original counter against the native JSON.

* **16** contains Free mixes with every output count from 1 through 16. A bit set for the first output of each group of eight verifies both inversion bytes. A Weight action and a Play audio function follow, checking the subsequent boundaries.
* **stock** uses keys 4, 5, 6 and 17. The curve list stores curve then condition. The weight list stores condition then value. The ordered destinations are CH6 and CH5. Trim byte 1 disables trim, followed by differential 25.
* **trainer** supplies a Bluetooth input block with 16 rows, a separate enabling source and distinct channel conditions. The saved Bluetooth tab starts disabled. Saved input settings can be present when the trainer link list is empty.

## Trainer state and row modes

On each matching X20RS FCC simulator, open the trainer fixture and select Model → Trainer. The Bluetooth tab shows State disabled, Trainer mode Master and FS3 as the active condition. Enable State and save. Excluding CRC and runtime, only byte 47 (decimal, zero-based) changes from 0 to 2. The separate settings type remains 2. In the channel editor, CH1 shows OFF despite its saved Rudder destination. CH2 shows Add Elevator and CH3 shows Replace Throttle. The native JSON reports calculation modes 0, 1 and 2 respectively. Unknown mode values retain their raw number without a label.

The cable control in the Rust test moves the two disabled cable bytes after the Bluetooth input block and changes the selected link from 1 to 0. Both native menus then show Trainer cable. Enabling State changes only byte 45 from 0 to 2 outside CRC and runtime. Removing the sole link and setting the count to zero on the original fixture leaves the stored input block intact, but both native menus show no configured trainer. The tests recompute length and CRC for altered inputs. These observations establish saved configuration, without testing a live trainer connection or evaluating its switch conditions.

## Evidence boundaries

The native 26.1.x JSON covers the model, trainer, trims, output settings, RF, logic, curves, variables, timers, sensors, checklist and runtime. It omits mix, function and screen collections. For those collections the replay checks a separate, explicitly converted 26.2.0 read. On genuine inputs selected comparisons included counts, names, numeric source members, ordered channel assignments, conditions and sensor IDs where supplied. These comparisons do not establish every source option or prove live operation.

Both layouts have trainer settings before the plane options. The verified variants use an empty Bluetooth connection, empty, cable-only or Bluetooth-only trainer links, and absent or 16-row input settings. After the sensor list, two bytes precede the main screen collection. The observed glasses layout has zero widgets or one source widget. The checklist follows its two option bytes. Only empty Lua registration lists were established. Unverified variants stop at the first unsupported record.

## Test and Offset destinations

On both matching X20RS simulators the Outputs count for Test (key 31) and Offset (key 32) stepped from 16 to 15, back to 16 and stayed at 16 after another increase. Single-mix synthetic models with 1 and 16 assignments opened and retained their settings on resave. Both versions showed Invalid data at 17, 23, 24 and 25 assignments for both keys.

The [synthetic tests](../../src-tauri/crates/ethos-model/tests/m4_destinations.rs) splice the stock Test or Offset header into each 16-output fixture. Test carries eight timing and range bytes. Offset carries +80 and one inversion byte per group of up to eight assignments. The reader retains the existing 1–64 storage range and stops outside it. Above 16, saved assignments remain visible with a warning and cannot establish verified routes. The editor cap applies even where a specific width has no load test. Earlier profiles retain their existing rules.

## A carried-over Free mix

Native 26.1.0 offered at most 16 destinations in the editor. ETHOS 26.1.0 and 26.2.0 showed an invalid-data dialog for a saved 24-destination configuration. The 0.2.20 reader recognizes the specific stored layout, shows a firmware warning and keeps it read-only. This does not establish that ETHOS will open or execute it.

The record matched the corresponding historical Free mix byte for byte. Two disposable copies retained the first and last 16 assignments respectively, with the matching inversion bytes. A third split the assignments into 16 and 8. These passed native resave and the converted settings checks. All 581 decoded fields after the affected record agreed across the overlapping subsets.

The [regression test](../../src-tauri/crates/ethos-model/tests/m4_destinations.rs) constructs a synthetic example from the 16-output fixture. The exception requires a function switch, exactly 24 assigned channels, an analog stick operand, Add, three flag bytes and one unconditional constant Weight action without rates. A different shape stops at the count. The exception does not apply to 0.2.22.
