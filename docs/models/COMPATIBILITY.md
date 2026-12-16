# ETHOS model compatibility

## M4 verification scope

The [Model Explorer roadmap](https://github.com/doppleganger53/RustyLogExplorer/issues/90)
sets **ETHOS 1.6.2** as the minimum for verified M4 support. Only these ten
board and file format pairs are in scope. The header stores the board word
and three format bytes. It cannot identify the exact firmware release.
For example, both ETHOS 1.6.2 and 1.6.3 wrote 0.1.34.

| File format | Boards | Matching ETHOS used for comparison |
| --- | --- | --- |
| 0.1.34 | X20S, X20 Pro AW, X20RS | 1.6.3 |
| 0.1.35 | X20S, X20RS | 1.6.4 |
| 0.1.37 | X20S, X20 Pro AW, X20RS | 1.6.8 |
| 0.2.20 | X20RS | 26.1.0 |
| 0.2.22 | X20RS | 26.1.2 |

These comparisons do not establish compatibility with untested releases.
The 16 earlier pairs below retain best-effort, read-only inspection outside
M4 acceptance. A recognized header selects a reader. Check individual paths
for unread sections and unresolved relationships.

Only eligible loose X20 Pro AW 0.1.37 files allow edits. Sensor editing
requires complete telemetry. **Save copy** verifies a new file and leaves
the original unchanged. ZIP members and history comparisons are read-only.

## All observed pairs

| Board | File formats | Pairs |
| --- | --- | ---: |
| X20S (0581) | 0.0.51, 0.1.11, 0.1.15, 0.1.16, 0.1.17, 0.1.19, 0.1.22, 0.1.23, 0.1.28, 0.1.31, 0.1.33, 0.1.34, 0.1.35, 0.1.37 | 14 |
| X20 Pro AW (1381) | 0.1.34, 0.1.37 | 2 |
| X20RS (1581) | 0.1.19, 0.1.22, 0.1.23, 0.1.28, 0.1.33, 0.1.34, 0.1.35, 0.1.37, 0.2.20, 0.2.22 | 10 |

The [inventory baseline](https://github.com/doppleganger53/RustyLogExplorer/issues/131)
spans 5,127 occurrences, 839 distinct binaries, 26 pairs and 16 formats.
Keep both groups in regression checks.

| Group | Pairs | Distinct binaries | Occurrences |
| --- | ---: | ---: | ---: |
| M4 scope | 10 | 492 | 2,843 |
| Earlier formats | 16 | 347 | 2,284 |

Count loose files under radio/models and ZIP members under models in memory,
deduplicate by SHA-256 of original bytes and group by the original header.
Report changed counts separately. Signature, marker, length and CRC are
checked before record decoding. Unsupported pairs fail.

## Recording coverage

For each pair record distinct inputs, source occurrences, byte-preserving
round trips, rejection reasons, first decode stop (path, offset and reason),
and which paths were checked against matching native ETHOS. Report separately:

- **Verified path** — saved contributors, conditions, modifiers, operations
  and destinations agree with ETHOS and have source field ranges.
- **Incomplete path** — any required relationship or verification is missing.
  Preserve known settings and mark unread sections. A missing count cannot
  establish an empty collection or an unused control.
- **Unrelated warning** — document the affected setting and why it cannot
  change the verified path. A warning alone cannot establish this distinction.

[Matrix acceptance](https://github.com/doppleganger53/RustyLogExplorer/issues/105)
also requires representative genuine models and packaged interaction checks.
The synthetic captures below cover 0.1.37 framing and saved settings only.

## Controlled 0.1.37 evidence

[Three synthetic saves](../../fixtures/models/m4/matrix) use independent
ETHOS FCC 1.6.8 WebSimulator sessions (startup revision a6b30b5e).
The X20S runtime identified itself as X20S and wrote board bytes 81 05.
Only the final four runtime bytes were zeroed and payload CRC recomputed.
A fresh native reopen and save reproduced each normalized file exactly.
Separate ETHOS FCC 26.2.0 (0a6b337c) conversions to 0.2.29 confirmed
two flight modes and one Free mix, unset input and output, Always on,
Add and weight 100 in JSON. Conversion was a secondary check only.

| Board | Internal type / offset | Mode count | Mix key | Weight |
| --- | --- | --- | --- | --- |
| X20S | 8 / 151 | 255–256 | 271–274 | 305–306 |
| X20 Pro AW | 11 / 167 | 274–275 | 290–293 | 324–325 |
| X20RS | 12 / 167 | 274–275 | 290–293 | 324–325 |

Offsets are decimal from file start, inclusive. The X20S internal module
stores two band records (indices 0 and 1). To distinguish them from the
three bands exposed by converted JSON, two constructed probes enabled the
module at offset 150. Bytes 196–200 were respectively 01 01 01 02 01
and 02 00 00 01 00, with CRC recomputed. Each survived native reopen.
Converted JSON followed those bytes as band 0 power, band 1 enable,
antenna and power, then tandemFlexMode. Band 2 remained unchanged.
The racing condition begins at 201, the external module at 202.

To repeat, use the [RF replay](../../fixtures/models/decoder/rf/replay.cjs)
through its modes and markers saves. Start fresh with each board's default
model. Use the same two tap sequences in isolated sessions, reopening the
first save for the second sequence. For X20S use X20S_FCC.js and its
matching WASM, require startup board X20S in a disposable copy of the
[worker](../../fixtures/models/simulator/worker.cjs), and pass boardWord
0x0581 to the runtime. Verify the official X20S FCC archive SHA-256:

- [1.6.8](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/1.6.8/X20S-FCC-WebSimulator.zip) · 1e20b5a38f6d8bb8fa9dc62896193a258dfd02223c9ca97a85f4010b649f5ab6
- [26.2.0](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/download/26.2.0/X20S-FCC-WebSimulator.zip) · 9545c911da9e89b07a132689b8e9986319bc3ab946f930c2b12d83e9146786c8

[Regression checks](../../src-tauri/crates/ethos-model/tests/m4_matrix.rs)
verify field provenance, byte preservation, read-only handling, unknown
module stops, unsupported pairs, truncation and CRC rejection.

## Historical external RF records

The early and later format comparisons identified two additional stored
bytes immediately before the racing condition in verified external
Multimodule layouts through 0.1.31 and in X20RS XJT Lite D16 on 0.1.22
and 0.1.23. Preserve them as opaque. A one-byte unset racing source ends
these records at 31 and 50 bytes respectively. The 0.1.33–35 Multimodule
examples use 29 bytes with that same source. A longer source changes the
end offset. The [module tests](../../src-tauri/crates/ethos-model/src/radio.rs)
check representative boundaries. Protocol labels come from FrSky's
[pinned registrations](https://github.com/FrSkyRC/ETHOS-Feedback-Community/blob/3566188cc979bb43db78ea64f42567e8c6f0cc47/lua/modules/multi/main.lua).
A conversion that disables a module can corroborate downstream framing
but cannot confirm its original protocol settings. Record any missing
native evidence even for pairs outside M4 acceptance.

## Format-specific evidence

- [Early readers](early.md) and [screen layouts](tail.md) cover 0.0.51 and 0.1.11 through 0.1.19.
- [Historical records](later.md) cover 0.1.22 through 0.1.35.
- [Base layout](FORMAT.md), [RF protocol 21](rf21.md), [sensor variants](variants.md) and [S.Port pairs](sport.md) describe the 0.1.37 evidence and measured historical differences.
- [Native 0.2.x records](modern.md) describe the X20RS layouts and the firmware warning on a carried-over Free mix.
- [Physical controls](CONTROLS.md) and [Multi and helicopter inputs](multi.md) describe the tests behind the graph.

The [destination fixtures](../../fixtures/models/m4/destinations/) record native 9, 17 and 24-output Free mixes. With reversals on the first and last assignments, the flags were `01 01`, `01 00 01` and `01 00 80` respectively. Each group of eight destinations uses one byte. A Weight action follows. All counts from 1 through 24 reopened with the same payload excluding the runtime in 1.6.4 and 1.6.8 X20S and X20RS controls.

Each flight-mode mask uses positive inclusion bits. Native editors on all seven matching WebSimulator profiles wrote `FF FF FF FF` for both defined modes, `FD FF FF FF` for FM0 only and `FE FF FF FF` for FM1 only. Both disabled left `FC FF FF FF` on 1.6.8. The defined slots determine whether the mix applies. Fade constants 5 and 15 display as 0.5 and 1.5 seconds in native editors. Preserve packed source operands separately.
