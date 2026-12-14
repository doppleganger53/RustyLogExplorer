# Model coverage inventory

## First decoder rescan

The [first #118 comparison](https://github.com/doppleganger53/RustyLogExplorer/issues/118) paired M2 (`3fa0615`) with the five priority fixes (`c1f2f5e`). **95 of 389 accepted files decoded without warnings**, up from 78. Of the 210 targeted stops, 17 finished and 193 reached a later blocker. The remaining 101 original stops stayed unchanged. None of the 78 previously clean files regressed.

All 187 source hashes matched before and after reading. All 5,036 occurrences matched in order, including 802 distinct payloads. Discovery found one additional source outside the baseline. It was excluded unread. The same 4,647 headers were rejected. All 389 accepted occurrences round-tripped byte for byte. The identity rule below applies throughout.

| M2 first stop | Identities | Files | Payloads | Finished | Later stops by file count |
| --- | ---: | ---: | ---: | ---: | --- |
| #109 Multimodule | 8 | 85 | 18 | 16 | Timer audio 20, mix 29 17, sensor variant 6 in 18 and variant 7 in 14 |
| #110 S.Port `0210/0` | 8 | 56 | 21 | 0 | `0840/0` in 37 and `0200/0` in 19 |
| #111 Ele => Camber | 4 | 31 | 13 | 1 | `0DC0/1` in 30 |
| #112 Rud => Ele | 3 | 20 | 5 | 0 | Mix 31 in 18 and `0700/0` in 2 |
| #113 S.Port `0300/255` | 2 | 18 | 7 | 0 | `0700/0` in 18 |

The 17 new clean results represent three identities and seven payloads. The 193 later stops represent 21 identities and 57 payloads. A later offset establishes progress through the file. Firmware checks establish which settings the decoder can report.

### Remaining first stops after the five fixes

Each count is **identities / files / distinct payloads**. All accepted files use format `0.1.37`. X20 Pro AW (`1381`) had 11 / 65 / 24 warning-free results and X20RS (`1581`) had 3 / 30 / 5. There were 36 / 294 / 89 remaining stops across both boards. An identity can appear in more than one row.

| Section and reason | X20 Pro AW | X20RS |
| --- | ---: | ---: |
| S.Port `0840/0` | 2 / 7 / 2 | 2 / 30 / 7 |
| Timers, audio action | 2 / 20 / 6 | 2 / 14 / 4 |
| S.Port `0700/0` | 3 / 13 / 5 | 1 / 17 / 6 |
| S.Port `0200/0` | 3 / 12 / 8 | 1 / 7 / 4 |
| Mix key 29 | 1 / 11 / 5 | 2 / 20 / 3 |
| S.Port `0DC0/1` | 2 / 22 / 8 | 1 / 8 / 4 |
| Mix key 31 | 2 / 17 / 5 | 1 / 12 / 2 |
| Functions, Play audio count 74 | 1 / 7 / 2 | 1 / 10 / 3 |
| Telemetry, variant 7 | 2 / 14 / 2 | — |
| S.Port `0510/0` | 2 / 4 / 4 | — |
| Telemetry, variant 6 | — | 1 / 18 / 2 |
| Mix key 32 | 1 / 9 / 3 | — |
| S.Port `0720/0` | 1 / 9 / 1 | — |
| Mixes, tag `66` | 1 / 9 / 1 | — |
| S.Port `0DD0/0` | 1 / 3 / 1 | — |
| Mixes, source `61` | 1 / 1 / 1 | — |

## Historical M1 and M2 comparison

The same 5,036 model files were read at the M1 baseline (`982c81e`), after the two mix changes, after adding the audio wait and ADC3, and after verifying the remaining sensor identities needed by the regression case. The 187 input files retained their SHA-256 hashes, as did every model payload. Each pass used the same ordered list of members. All 389 files accepted by the header checks round-tripped byte for byte.

| Result | M1 models | M1 files | M2 models | M2 files |
| --- | ---: | ---: | ---: | ---: |
| All inputs | 153 | 5,036 | 153 | 5,036 |
| Unsupported header | 122 | 4,647 | 122 | 4,647 |
| Accepted header | 47 | 389 | 47 | 389 |
| Accepted with a decoder stop | 46 | 382 | 39 | 311 |
| Accepted without warnings | 2 | 7 | 11 | 78 |
| Any rejection or stop | 152 | 5,029 | 147 | 4,958 |

A file is a loose model under the radio models folder or an individual model member in a backup ZIP. The scan covered 62 loose files and 4,974 members of 125 backups, including three archives with no matching members. The files comprised 802 distinct byte sequences. ZIP members were read in memory.

A model identity combines the board word with the trimmed, case-folded filename stem. This distinguished concurrent same-name models within backups. It can split a model across renames or boards, and can combine reused filenames on the same board. An identity can have different outcomes across backups. File counts add across the groups below, while model counts can overlap.

## Reading the result

| Decoder progress | What the pilot can verify |
| --- | --- |
| Before telemetry | The count is unknown. The warning identifies the record, type and reason when available. |
| Inside telemetry | The view reports completed records against the declared count. The incomplete collection cannot be compared or edited. |
| Through telemetry | The count includes S.Port, DIY and calculated records. Only a complete collection can establish zero sensors. |
| Through telemetry with a later stop | The sensor count remains valid. Health describes the remaining limit, and the existing safeguards on references and writing copies still apply. |

Find S.Port ID lists unread and partial collections as unsupported. Only a verified search can classify a model as unaffected. ZIP members and backup history stay read-only. A settings comparison omits telemetry when either side lacks a complete collection and explains the omission. An ordinary setting is reported as added or removed only when the side missing it decoded fully. [Packaged coverage checks](../../tools/qa/models/coverage.mjs)

## What changed

The regression model first stopped at mix key 26. After decoding both Rud => Ail and Camber it reached a Play audio element. Decoding Wait duration and ADC3 then exposed S.Port `0400/0` at slot 5. With independently measured layouts for the remaining records, all 30 names and identities agreed in order with ETHOS. There were 26 S.Port, four DIY and no calculated records. The 26.2.0 JSON omits the GPS and GPS clock sub-IDs. Direct 1.6.8 Lua read-back confirmed 255 for both. The two converted display units are separate from these stored identities.

The 29 files initially stopped by either mix then reached a function element (20 files) or mix key 31 (nine files). The remaining stops include unsupported RF modules, mixes, audio and telemetry. No warning means the parser reached the end of its supported layout. Opaque fields and limitations of reference checks still apply. [Controlled saves and firmware evidence](FORMAT.md) · [Synthetic cases](../../fixtures/models/complex/manifest.json)

## First stop by board and model format

Each row follows the same files between passes. Board words and S.Port application IDs are hexadecimal. S.Port sub-IDs are decimal. A dash in the last column means the first result stayed the same. Unknown tags and counts are observations at the stop, and can also reflect an earlier layout mismatch.

| Board | Format | First result at M1 | Models | Files | First result at M2 |
| --- | --- | --- | ---: | ---: | --- |
| `0581` | 0.0.51 | Unsupported format | 5 | 10 | — |
| `0581` | 0.1.11 | Unsupported format | 13 | 97 | — |
| `0581` | 0.1.15 | Unsupported format | 10 | 22 | — |
| `0581` | 0.1.16 | Unsupported format | 8 | 17 | — |
| `0581` | 0.1.17 | Unsupported format | 13 | 180 | — |
| `0581` | 0.1.19 | Unsupported format | 19 | 243 | — |
| `0581` | 0.1.22 | Unsupported format | 16 | 176 | — |
| `0581` | 0.1.23 | Unsupported format | 3 | 5 | — |
| `0581` | 0.1.28 | Unsupported format | 7 | 39 | — |
| `0581` | 0.1.31 | Unsupported format | 4 | 24 | — |
| `0581` | 0.1.33 | Unsupported format | 7 | 31 | — |
| `0581` | 0.1.34 | Unsupported format | 25 | 190 | — |
| `0581` | 0.1.35 | Unsupported format | 4 | 13 | — |
| `0581` | 0.1.37 | Unsupported board | 4 | 23 | — |
| `1381` | 0.1.34 | Unsupported format | 1 | 1 | — |
| `1381` | 0.1.37 | Function element | 2 | 18 | No warning |
| `1381` | 0.1.37 | Function element | 1 | 1 | S.Port 0510/0 |
| `1381` | 0.1.37 | Function element | 1 | 3 | S.Port 0DD0/0 |
| `1381` | 0.1.37 | Functions, collection count 74 exceeds 64 | 1 | 7 | — |
| `1381` | 0.1.37 | Mix 23 | 3 | 23 | — |
| `1381` | 0.1.37 | Mix 26 | 1 | 9 | Mix 31 |
| `1381` | 0.1.37 | Mix 26 | 1 | 2 | No warning |
| `1381` | 0.1.37 | Mix 26 | 2 | 11 | S.Port 0210/0 |
| `1381` | 0.1.37 | Mix 27 | 2 | 8 | — |
| `1381` | 0.1.37 | Mix 29 | 1 | 11 | — |
| `1381` | 0.1.37 | Mix 31 | 1 | 2 | — |
| `1381` | 0.1.37 | Mix 32 | 1 | 9 | — |
| `1381` | 0.1.37 | Mixes, expected record tag 01, found 66 | 1 | 9 | — |
| `1381` | 0.1.37 | Mixes, source encoding 61 | 1 | 1 | — |
| `1381` | 0.1.37 | No warning | 2 | 7 | — |
| `1381` | 0.1.37 | RF module 15 | 4 | 36 | — |
| `1381` | 0.1.37 | S.Port 0210/0 | 1 | 1 | — |
| `1381` | 0.1.37 | S.Port 0300/255 | 1 | 1 | — |
| `1381` | 0.1.37 | S.Port 0500/0 | 1 | 2 | No warning |
| `1381` | 0.1.37 | S.Port 0510/0 | 1 | 3 | — |
| `1381` | 0.1.37 | S.Port 0700/0 | 1 | 9 | — |
| `1381` | 0.1.37 | S.Port 0720/0 | 1 | 9 | — |
| `1381` | 0.1.37 | S.Port F104/0 | 4 | 24 | No warning |
| `1381` | 0.1.37 | S.Port F104/0 | 2 | 7 | S.Port 0210/0 |
| `1381` | 0.1.37 | S.Port F104/0 | 1 | 1 | S.Port 0700/0 |
| `1381` | 0.1.37 | Timer audio action | 1 | 9 | — |
| `1581` | 0.1.22 | Unsupported format | 14 | 184 | — |
| `1581` | 0.1.23 | Unsupported format | 24 | 495 | — |
| `1581` | 0.1.28 | Unsupported format | 28 | 643 | — |
| `1581` | 0.1.33 | Unsupported format | 11 | 109 | — |
| `1581` | 0.1.34 | Unsupported format | 49 | 1,773 | — |
| `1581` | 0.1.35 | Unsupported format | 22 | 349 | — |
| `1581` | 0.1.37 | Function element | 1 | 7 | No warning |
| `1581` | 0.1.37 | Functions, collection count 74 exceeds 64 | 1 | 10 | — |
| `1581` | 0.1.37 | Mix 21 | 1 | 3 | S.Port 0210/0 |
| `1581` | 0.1.37 | Mix 23 | 1 | 8 | — |
| `1581` | 0.1.37 | Mix 26 | 1 | 4 | S.Port 0210/0 |
| `1581` | 0.1.37 | Mix 27 | 1 | 12 | — |
| `1581` | 0.1.37 | Mix 29 | 1 | 3 | — |
| `1581` | 0.1.37 | RF module 15 | 4 | 49 | — |
| `1581` | 0.1.37 | S.Port 0300/255 | 1 | 17 | — |
| `1581` | 0.1.37 | S.Port F104/0 | 1 | 18 | No warning |
| `1581` | 0.1.37 | S.Port F104/0 | 2 | 30 | S.Port 0210/0 |
| `1581` | 0.1.37 | Timer audio action | 1 | 5 | — |
| `1581` | 0.2.20 | Unsupported format | 10 | 20 | — |
| `1581` | 0.2.22 | Unsupported format | 1 | 3 | — |
