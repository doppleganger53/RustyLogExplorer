# Legacy mix replay

The [manifest](manifest.json) covers 23 synthetic X20 Pro AW FCC (0x1381) saves in format 0.1.37. The generator uses the stock Mixes menu in pinned ETHOS 1.6.8 (a6b30b5e). A fresh native process reopens each model and must reproduce the complete save after normalizing the final runtime counter and checksum. ETHOS 26.1.2 checks the runtime and 26.2.0 (0a6b337c) checks the converted mix objects and following curve or sensor count. Each process uses an in-memory radio filesystem.

Follow [runtime setup](../../../../docs/models/FORMAT.md#reproduce-the-corpus) and use a new output directory. Run from the repository root.

```powershell
$cases = 'fixtures/models/decoder/mix-followup'
node "$cases/generate.cjs" "$sim168" "$replay" "$sim2612" "$sim2620"
node fixtures/models/verify-replay.cjs "$cases" "$replay"
node "$cases/native-max.cjs" "$sim168"
```

All spans below are zero-based with exclusive ends. The Bench curve seed has an empty mix list at 282. The four-sensor seed has its count at 287.

| Case | Measured settings and alignment |
| --- | --- |
| k29-k26-curves | Thr => Ele [284,320) stores a default curve and an FS1-conditioned curve, then one destination and its packed weight. Rud => Ail [320,354) precedes the curve count at 354. A separate FS1 activation and −200 weight moves the same count to 350. |
| k31-k26-curve | Test mix [284,319) stores FS1 and four destinations. Its last eight bytes are slow up/down in tenths of a second, minimum, maximum and offset in whole percent, then up/mid/down delays in tenths. Rud => Ail ends at 353. Unset activation occupies one byte instead of four. |
| k32-k18-k26-curves | Offset [284,310) stores one CH4 destination, a packed +200 and a one-byte reverse mask. Ail => Rud [310,342) stores CH3 and a +200 weight. Rud => Ail ends at 376. Keys 18 and 29 have implicit inputs and one weight per destination (1–4). |
| k32-negative-channel | FS1, CH4, negative CH2 and reversed first assignment are separate fields. The source options byte is 01. The reversal bits follow the operand in assignment order, one byte per eight slots rounded up. Slots 8 and 9 reversed produce 80 01. |
| k32-k18-telemetry | Offset and Ail => Rud span [289,313) and [313,344). The following sections retain four sensors. |

The separate native maximum probes reproduce 64 assignments for Test mix and Offset, including the eight-byte Offset mask. ETHOS 26.2.0 did not confirm opening either maximum capture. The two hashes in the native check cover legacy resaves only.
