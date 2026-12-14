# Saved telemetry variants 6 and 7

The reader supports specific eight-byte keys for inspection. After the discriminator it preserves seven opaque key bytes, reads the shared name, display fields, limits and reset source, then preserves the entire measured suffix. The key table in [variants.rs](../../src-tauri/crates/ethos-model/src/legacy/variants.rs) matches the board, format, discriminator, second byte, ID, index and all four reserved bytes. A different key stops the collection. A short field fails decoding. Neither variant contributes a physical S.Port identity or enables sensor editing.

## Controlled evidence for #120 and #124

Each trial used a fresh ETHOS 1.6.8 WebSimulator instance (a6b30b5e) for the saved board. The harness replaced the in-memory empty sensor list with counted synthetic records, refreshed length and CRC, checked startup and model write acknowledgments and compared the saved bytes with an independent control. Runtime and checksum changes are expected. The synthetic S.Port sentry uses application 0110, physical ID 01 and sub-ID 0.

On X20RS and X20 Pro AW format 0.1.37, five keys were each saved alone and on both sides of the sentry. All 30 reads preserved the collection and following settings through the byte before runtime. The table uses hexadecimal key bytes and decimal lengths after the reset source.

| Tag | ID | Index | Suffix bytes |
| --- | --- | --- | --- |
| 07 | 60 | 00 | 10 |
| 07 | 20 | 00 | 7 |
| 07 | 73 | 00 | 2 |
| 06 | A0 | 00 | 2 |
| 06 | FC | 00 | 10 |

Grouped trials covered additional keys and X20S. The [synthetic replay tests](../../src-tauri/crates/ethos-model/tests/m4_variants.rs) build the isolated and both-order cases from the matrix saves. They check following records, byte-identical application round trips, truncation, partial results, search, copy and delete restrictions.

## Historical layouts

Older formats were exercised by controlled insertions in private in-memory copies with empty telemetry. Each pair used the same board and source model with and without the insertion. The 1.6.8 upgrade reader supplied evidence for input boundaries by preserving unique names, the known following sensor and subsequent settings. These trials do not establish native operation of earlier firmware.

| Board | Tested 0.1.x versions |
| --- | --- |
| X20S | 11, 15, 16, 17, 19, 22, 23, 28, 31, 33, 34, 35, 37 |
| X20RS | 22, 23, 28, 33, 34, 35, 37 |
| X20 Pro AW | 37 |

For the tested versions through 23, variant 7 uses a two-byte suffix. Version 28 adds eight bytes to ID 60 and five to IDs 20 and 7E at index zero. Later versions split several indexed keys into separate IDs. For example, the upgrade changes 7E at indices 0, 1 and 2 into IDs 70, 71 and 72. The app retains the original saved values. Unknown payload semantics remain opaque.

## Historical XACT alignment

On X20S versions 19 and 22 and X20RS versions 22, 23 and 28, the six-byte modern S.Port sub-ID 2 suffix consumed the first four bytes of a following record. That exposed its sub-ID 3 as an apparent variant. No variant 3 decoder is needed.

Paired trials on each profile used application IDs 6800 through 680F in sequence, with sub-IDs 2 and 4 in the control and 2, 3 and 4 in the second list, followed by the same sentry. All three input sub-IDs had two-byte suffixes. ETHOS added four bytes to each sub-ID 2 and discarded each sub-ID 3. Both lists produced identical saved sensor bytes, including the sentry, on all five profiles. Settings following each list matched the empty control through the byte before runtime. The original sub-ID 3 slots remain visible for inspection. Conversion can change slot numbering.
