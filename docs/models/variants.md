# Saved telemetry variants 5, 6 and 7

The reader supports specific eight-byte keys for inspection. After the discriminator it preserves seven opaque key bytes, reads the shared name, display fields, limits and reset source, then preserves the entire measured suffix. The key table in [variants.rs](../../src-tauri/crates/ethos-model/src/legacy/variants.rs) matches the board, format, discriminator, second byte, ID, index and all four reserved bytes. A different key stops the collection. A short field fails decoding. None of these variants contributes a physical S.Port identity or enables sensor editing.

## Historical FrSky D boundary for #127

The ETHOS 26.2.0 upgrade reader identified keys `05 01 ID 00 00 00 00 00` as FrSky D, module 1, for the hexadecimal IDs and profiles below. All 16 measured combinations have a ten-byte suffix after the reset source. The application preserves all ten bytes as opaque data. Offsets below are relative to the start of that suffix.

| Board | Saved format | ID | Delay offset | Independent check immediately after the suffix |
| --- | --- | --- | ---: | --- |
| X20S | 0.1.11, 0.1.15, 0.1.16, 0.1.19 | F1, F2 | 0 | Following sensor name |
| X20S | 0.1.11, 0.1.15, 0.1.16, 0.1.19 | F0 | 0 | Competition flag |
| X20RS | 0.1.33 | F1, F2 | 8 | Following sensor name |
| X20RS | 0.1.33 | F0 | 0 | Competition flag |
| X20S | 0.1.34 | F1 | 8 | Competition flag |

For each input, setting the little-endian delay to 7,300 ms and refreshing the CRC changed only that sensor's delay in the returned sensor list. On X20RS 0.1.33 a separate F0 probe at offset 8 changed a threshold instead. On the five profiles containing F1, F2 and F0 in sequence, changing the first name byte after the following eight-byte key and length isolated the next sensor after F1 and F2. Toggling the byte after the final sensor changed competition with the list unchanged. On X20S 0.1.34 removing F1 from the converted save reduced its length by three more bytes than the original record occupied. The flag probe establishes the original boundary independently of converted size.

The [synthetic parser tests](../../src-tauri/crates/ethos-model/tests/m4_variants.rs) exercise each isolated key and both orders with an S.Port sentry. Historical native firmware read-back remains unverified. These observations establish no other FrSky D key or board and format pairing.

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

### X20S and X20RS 0.1.33

For application IDs 6800 through 680F, sub-ID 2 has a two-byte suffix on both boards. The decoder retains it as opaque data. Reading six bytes would consume the start of the next sensor or the following settings. Sub-ID 3 remains unverified on these profiles and stops the collection.

Same-board upgrade probes used an empty control, 680A/2 alone, all 16 IDs before an 0110/0 sentry, the reverse order, and paired sub-IDs 2 and 4 before the sentry. ETHOS 26.2.0 (0a6b337c) retained the expected identities, names and warning delays in order. ETHOS 1.6.8 (a6b30b5e) inserted four zero bytes before each sub-ID 2 delay on conversion to 0.1.37. The settings after each collection matched the empty control up to runtime. These checks establish upgrade behavior only. The regression tests use synthetic streams and check the original byte ranges before conversion.
