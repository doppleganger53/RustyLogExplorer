# Physical sources in X20 Pro AW models

Model Explorer resolves saved analog and switch sources for X20 Pro AW board `0x1381`, model format `0.1.37`. The catalog uses the English stock names observed on the X20 Pro AW FCC WebSimulator. The stick name is its function (for example Aileron). Identifying the transmitter's left or right stick axis requires the configured stick mode.

| Category | Verified stock members |
| --- | --- |
| `8` Analog | `0` Rudder, `1` Elevator, `2` Throttle, `3` Aileron, `4` Pot1, `5` Pot2, `8` Pot3, `9` Slider left, `10` Slider right |
| `9` Switch value | `0`–`11` SA–SL |
| `10` Switch position | `3 × switch member + position`, where `0` is up, `1` is middle, `2` is down. The stock picker offers middle for SA–SE and up/down for SA–SL. |

Bit `0x01` of the options byte inverts analog and proportional switch values and negates switch position conditions. The Free mix's active condition opens an **Invert** option, and the firmware displays `-Aileron`, `-SA` and `!SA-` for the tested settings. The exposure of inversion describes the saved source option. The operating state and transmitter calibration are outside this model data.

The stock menu omits Ext1/2, SM/SN, and SF–SL middle even though the Lua API can name and save those numbers. These members or positions carry `radio_configuration` uncertainty. Members outside the observed ranges carry `unknown_member`. X20RS assignments retain their encoded values and carry `unsupported_board`. Function switches, logical switches, trim assignments and other model sources remain in their own categories. Additional option bits are retained as `unknownOptions`. In particular, `0x08` on a switch position saves and adds a marker to the firmware's source name. Its behavior is outside the verified mapping.

The decoder and desktop snapshot expose `physicalSources` by exact referring field path. Each entry carries its raw category, member and options and its stable source ID for that board. A resolved control has a second stable ID shared across repetitions, proportional and position references to a switch, and source options. The encoded source IDs still distinguish those assignments. The existing settings fields, dependencies and write checks retain their original data.

## Firmware evidence

The stock analog, switch and switch-position pickers were inspected on the pinned X20 Pro AW FCC ETHOS 1.6.8 WebSimulator (`a6b30b5e`). Synthetic Lua experiments assigned known category, member and option combinations in timer slots and asserted the firmware's live names and raw identities. This uses the firmware setter to exercise packed source storage, including members hidden by the stock picker. Each fixture was reopened and resaved in a fresh 1.6.8 instance. The reread matched after normalizing the runtime counter and CRC. ETHOS 26.2.0 (`0a6b337c`) independently read the persisted source categories, members and options through its converted JSON. The binary layout and stock picker evidence are from 1.6.8. [Runtime pins and normalization](FORMAT.md) · [Control cases](../../fixtures/models/controls/cases.cjs) · [Capture manifest](../../fixtures/models/controls/manifest.json)

`controls-trace.bin` was created in the native 1.6.8 Mixes menu. Its first Free mix reads Aileron, enables under SA middle and writes CH1. Its second Free mix uses the same Aileron source, is always enabled and writes CH2. Read-back checks the saved control and condition identities plus the one-based output numbers. These are static assignments.

Replay from the repository root with extracted pinned runtimes and a new output directory.

```powershell
$replay = Join-Path $env:TEMP "ethos-controls-$([guid]::NewGuid())"
node fixtures/models/controls/generate.cjs "$sim168" "$replay" "$sim2612" "$sim2620"
node fixtures/models/verify-replay.cjs fixtures/models/controls "$replay"
```
