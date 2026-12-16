# S.Port records on referenced telemetry paths

These are inspection-only additions. Lengths start after the reset source, include the lost-sensor delay and leave the entire suffix opaque. No new application-ID range, defaults, edits or sensor copies are enabled. Unmeasured combinations still stop at the record.

## Native saves

[Fixtures and normalized SHA-256 hashes](../../fixtures/models/m4/sport) cover format 0.1.37 on X20 Pro AW (aw), X20RS (rs) and X20S (s). For the four groups below, both orders on all three boards matched the isolated record bytes, including the key, name and reset source. Those groups account for 46 isolated saves and 24 mixed saves. The tests check the following telemetry flags, checklist throttle of −100, read-only sensor behavior, lossless bytes, unknown discriminators and every short suffix.

| Group | Application ID / decimal sub-ID in forward order | Corresponding suffix lengths in bytes |
| --- | --- | --- |
| mixed | 0B60/1, 0F20/0, 0E5F/0, 0302/255, 0401/0, 0B30/0, 0303/255, 0E6C/0 | 2, 10, 10, 10, 6, 2, 10, 2 |
| additional | 0B50/1, 0F20/1, 0E5F/1, 0D9F/1, 0600/0, 0B30/1, 0D8E/0, 0D90/0 | 2, 10, 2, 2, 2, 2, 2, 2 |
| following | 0B70/0, 0F20/2, 0DCF/0, 0D8E/1 | 6, 2, 2, 2 |

The larger **chain** group follows the order in [m4_sport.rs](../../src-tauri/crates/ethos-model/tests/m4_sport.rs). Its ten-byte records are 0B50/0, 0F00/0 and /2, and 0DEF/0 and /1. The 0B60/0 record has seven suffix bytes. The other 17 have two each.

Each save used a fresh in-memory FCC WebSimulator. [ETHOS 1.6.8](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/1.6.8) revision a6b30b5e wrote and reopened each file. [ETHOS 26.2.0](https://github.com/FrSkyRC/ETHOS-Feedback-Community/releases/tag/26.2.0) revision 0a6b337c independently reported the keys, delay and following throttle on conversion. Native Lua reported 255 on creation and reopen for 0302 and 0303. Converted JSON omitted the sub-ID in those cases. See the [AW and RS pins](../../fixtures/models/decoder/rf/manifest.json). The X20S FCC WASM SHA-256 hashes were 1c8131ca7561418664dc43c731c0c8cfe7511b9c2fafaaa479d6457f8be6d926 and d8f261eb9e8648b098ef98a3fd8e6fda9ecb19d50c9b33f8ce993dcbc0e5de79 respectively.

1. Start from checklist-throttle-min.bin. For RS and S, set the synthetic seed board word to 1581 or 0581 hex and let that board save its own baseline first.
2. Use Lua model.createSensor with SENSOR_TYPE_SPORT, module 0, band 1 and physical IDs starting at 7 for the three tabulated groups. For chain use consecutive IDs from 1, skipping 3 and 6. Name each sensor `Probe aaaa-s` with four lowercase hex digits and the decimal sub-ID. Keep its physical ID in isolation and in reverse order. Bracket with 0900/0 (physical 3, Bracket ADC) and 6803/1 (physical 6, Bracket Servo). Reverse the complete list for reverse saves.
3. Verify each slot using system.getSource with CATEGORY_TELEMETRY_SENSOR. Zero the final four runtime bytes and recalculate the payload CRC16. Every normalized native resave matched the captured file. The complete tail after the sensor list matched that board's baseline.

## X20 Pro AW 0.1.37 sensor pairs 0DF0/1 and 0E20/1

Three additional saves per pair use the same FCC runtimes and procedure above with physical ID 7. ETHOS 1.6.8 created and reopened `Probe 0df0-1` (application 3568) and `Probe 0e20-1` (application 3616), each with sub-ID 1, module 0 and band 1. Each normalized resave matched its [recorded hash](../../fixtures/models/m4/sport/sha256.json). ETHOS 26.2.0 conversion reported 10000 ms lost-sensor delay and −100 checklist throttle.

Each 35-byte record occupies [355, 390) alone, [389, 424) before Bracket Servo and [399, 434) before Bracket ADC in reverse order. The keys are `00 00 01 00 01 07 f0 0d` and `00 00 01 00 01 07 20 0e` respectively. The two bytes `10 27` after the unset reset source remain opaque. The following telemetry flags begin at byte 390 alone or 468 in both orders. Only board 1381 hex and format 0.1.37 are covered. Fleet search reports the original slot in a complete collection and excludes partial collections from both matches and confirmed absences.

## X20RS 0.1.37 controls for 0E60/0 and F105/0

The same X20RS FCC runtimes and normalization produced four more [synthetic saves](../../fixtures/models/m4/sport/sha256.json). Use physical IDs 7 and 8 respectively, in isolation and between the two brackets above. Reverse the whole list for the second mixed save. ETHOS 1.6.8 reopened each key and reproduced the normalized bytes. ETHOS 26.2.0 reported delays of 10000 and 0 ms respectively and checklist throttle −100.

Each isolated record spans [355, 390). In forward order the two records span [389, 424) and [424, 459). In reverse order F105/0 spans [399, 434) and 0E60/0 spans [434, 469). Each has two opaque bytes after reset. Telemetry flags start at 503 in both mixed orders. These controls establish native support only on X20RS.

## Historical boundaries

The [catalog](../../src-tauri/crates/ethos-model/src/sport_catalog.rs) restricts historical support by board, format and exact pair. For the first three groups, in 53 historical combinations and 16 native-format combinations, a matching-board 26.2.0 upgrade probe on an in-memory copy read the expected application at the same slot and a deliberately changed 7300 ms delay. For chain, 63 further historical combinations and 10 native-format combinations returned distinct slot-specific delays set in memory. These were reader checks. No historical writer or physical radio was involved.

- For 0E5F/0 on X20S 0.1.19 and 0.1.22 and X20RS 0.1.22 and 0.1.23, the delay comes first. Setting the next two little-endian words to 1234 and 123 returned those exact ratio and offset values. The total is still ten bytes. For 0E5F/1 the suffix is only two bytes.
- On X20RS 0.1.23 and 0.1.34, 0B70/0 included a four-byte offset of 10000 followed by zero delay in the checked records. Separate offset and delay changes to 1234 and 7300 confirmed their positions.
- In three X20S 0.1.19 inputs the new records exposed an older 0100/0 altitude layout. Changing its two-byte delay to 7300 and the first letter of the immediately following F101/0 name to Q returned both changes in slots 12 and 13. That board and format use the shorter altitude suffix already measured for 0.1.22 and 0.1.23.
- X20RS 0.1.23 also placed the delay first for 0B50/0, 0B60/0, 0DEF/0 and /1, and 0F00/0 and /2. The ten-byte records returned the separately varied ratio and offset. The seven-byte 0B60/0 boundary was checked by independently varying the delay and the first character of the next sensor while retaining its key.

Historical XACT sub-ID 3 is handled separately. See [the variant probes](variants.md) for the upgrade behavior on X20S 0.1.19 and 0.1.22 and X20RS 0.1.22, 0.1.23 and 0.1.28. The native XACT edit matrix remains unchanged.

### Further historical conversion checks

For the 11 combinations below, ETHOS 26.2.0 read the expected key and slot from an in-memory copy. In separate copies, changing the delay to 7300 ms left the following sensor intact, and changing the first letter of the next name at the predicted boundary left the original sensor intact. Both checks passed on 26 of 27 payloads.

The remaining X20RS 0.1.23 input containing 0D90/0 failed to reach preflight in 26.2.0, with or without the Multi module registry. ETHOS 1.6.8 on X20RS converted it to 0.1.37. Compared with the converted control, the two probes changed only the two delay bytes and the single following name byte respectively, excluding CRC and runtime. These checks establish record boundaries for inspection. Historical native behavior remains unverified.

| Application / sub-ID | X20RS formats | X20S formats | Suffix bytes |
| --- | --- | --- | --- |
| 0F20/0 | 0.1.23, 0.1.28 | 0.1.34 | 10 |
| 0D90/0 | 0.1.23, 0.1.34 | — | 2 |
| 0E6C/0 | 0.1.33 | — | 2 |
| 0600/0 | 0.1.34 | — | 2 |
| 0E60/0 | 0.1.28, 0.1.33 | 0.1.33 | 2 |
| F105/0 | — | 0.0.51 | 2 |

For 0F20/0, X20RS 0.1.23 returned the changed delay at suffix offset 0 and a changed offset value when altering bytes 8–9. X20RS 0.1.28 and X20S 0.1.34 returned a changed ratio at offset 0 and the changed delay at offset 8. The decoder retains all ten bytes unchanged.

All 11 historical 0F20/0 inputs continued with 0F20/1 and then 0F20/2. A second ETHOS 26.2.0 conversion check confirmed all 22 boundaries on X20RS 0.1.23 (two inputs), X20RS 0.1.28 (eight) and X20S 0.1.34 (one). The ten-byte /1 suffix placed the delay at the same offset as /0 on each profile. The two-byte /2 suffix always placed it at offset 0. Each 7300 ms mutation changed only the target delay. Separate copies verified the next sensor name after every /1 and seven /2 records. For the four terminal /2 records, flipping the competition flag at the predicted end left all sensors unchanged. Both suffixes remain opaque.

The [XACT correction](variants.md#historical-xact-alignment) exposed another 0D90/0 on X20RS 0.1.33. It preceded 0D90/1 and a calculated sensor. Changing the two-byte delay after each reset source to 7300 ms changed only that sensor in ETHOS 26.2.0. Independently changing the first byte of each following name confirmed both boundaries. The additional 0D90/0 case applies only to that board and format.
