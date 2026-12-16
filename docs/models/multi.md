# Fixed Multi and Heli inputs

The [synthetic saves](../../fixtures/models/m4/multi) use ETHOS 1.6.8 FCC
WebSimulator revision `a6b30b5e`, format 0.1.37. X20S (0581), X20RS (1581)
and X20 Pro AW (1381) each ran their own default Multi and Heli wizards.
Every reopen used a fresh in-memory radio with a matching board and revision.

For each save, set simulator analog positions 0–3 to 12, 25, 37, 50, then
in a separate run to −37, 25, −20, 14. Read the category, member and value
via Lua `system.getSource` for categories 8 and 16. Category 8 members 0–3
returned 123, 379, 256, 512 and then −379, −205, 256, 143. Each board gave
these same results, with channel numbers below using one-based indexing.

| Multi key | Heli key | Analog member | Output | First | Second |
| --- | --- | --- | --- | --- | --- |
| 12 | 8 | 3 | CH1 | 512 | 143 |
| 13 | 9 | 1 | CH2 | 379 | −205 |
| 14 | 10 | 0 | CH4 | 123 | −379 |

For a separate comparison, keep the first stimulus, set trim defaults 0–3
to 20, 40, 0, 80 and repair the CRC. With the three trim bytes at zero,
CH1, CH2 and CH4 read 592, 419 and 143 respectively on both models.
Change one trim byte at a time to 1 and reopen. Multi keys 12, 13 and 14
each removed only the corresponding increment (80, 40 or 20). Heli key
10 removed 20. The `-flag1` files are firmware resaves with all three
bytes at 1 and the same nonzero trim defaults. The controlled resaves
retained the input payload apart from runtime, without conversion.

Heli keys 8 and 9 retained the trim contribution with either byte value.
Keep these bytes raw. This test does not establish swash mixing, historical
firmware behavior or a universal meaning for these bytes. Replacing the
Airplane key 4 with key 17 or adding a separate key 17 after key 4 produced
zero on the observed coupling output.

## X20S 1.6.3 cross-trim check

The [reversed synthetic inputs](../../fixtures/models/m4/trims) combine
the native X20S 0.1.34 empty model with the matching X20S wizard airframe
options and mixes above. Keep the trim bytes at 0. Compare zero defaults
with identity assignments against defaults 20, 40, 60, 80 (Rudder,
Elevator, Throttle, Aileron) with assignments 0, 1, 2, 3 and 3, 2, 1, 0.
Repair length and CRC before loading. All six native resaves matched the
input except for CRC and runtime.

Both models gave these readings in native ETHOS 1.6.3. Outputs are
CH1, CH2, CH4 in that order.

| Category 8 members 0–3 | Zero defaults | Identity and reversed |
| --- | --- | --- |
| 0, 0, 0, 0 | 0, 0, 0 | 80, 40, 20 |
| 123, 379, 256, 512 | 512, 379, 123 | 592, 419, 143 |
| −379, −205, 256, −512 | −512, −205, −379 | −432, −165, −359 |

This establishes the functional trim modifiers for Helicopter Flybarless
(swash type 0) keys 8–10 and Multirotor keys 12–14 only on this board
and format with raw trim 0. Dependencies retain the saved assignments.

## Aileron to flaps

In the X20 Pro AW 1.6.8 simulator, start from the synthetic
`category-glider-flaps` fixture. Append a copy of the Ailerons record as
key 17, with CH11 and CH12 as destinations. Increment the mix count and
repair length and CRC. Reverse the first four cross-trim rows, set trim
defaults to 20, 40, 60, 80 and use the first analog stimulus above.
The Always on coupling gave +592 and −592. Switching its trim off gave
+512 and −512. With the activation selector unset both outputs were zero.
The corresponding menu shows Aileron as the source even when inactive.
On AW 0.1.37 require a complete stock Flaps record.

The [X20RS 1.6.3 Plane control](../../fixtures/models/m4/trims/X20RS-1.6.3-paired-reversed.bin)
uses format 0.1.34. Byte 4 (zero-based) of the nine airframe option bytes
is 2. A complete Flaps record precedes key 17 and both write CH6 then
CH7. Keep the key 4 weight at 50%, use the same trim defaults as above
and drive Aileron to 0, 512, −512. CH1 reads 80, 336, −176.

| Key 17 | CH6 at the three positions | CH7 |
| --- | --- | --- |
| 39%, Trim On | 80, 280, −120 | −80, −280, 120 |
| 39%, Trim Off | 0, 200, −200 | 0, −200, 200 |
| 100%, Trim On | 80, 592, −432 | −80, −592, 432 |
| 100%, Trim Off | 0, 512, −512 | 0, −512, 512 |
| 100%, activation unset | 0, 0, 0 | 0, 0, 0 |

Trim On gave identical results with identity and reversed assignments.
The measured input is Aileron with its own trim when enabled. Changing
airframe option byte 4 to 0 produced no key 17 output in the same control.
Limit this trace to the tested configuration with the earlier Flaps record
and matching ordered destinations, full mode mask, Always on or unset
activation, tested weights, absent default curve, zero differential and no rates.
