"""Extend the synthetic layout fixture with graph edge cases in disposable QA only."""
import binascii
import hashlib
from pathlib import Path
import sys

source, destination = map(Path, sys.argv[1:])
data = bytearray(source.read_bytes())
if hashlib.sha256(data).hexdigest() != "8315add22ef33c3649c5035c323b252a86b47c0beacf76492ac4d9966ae59696":
    raise ValueError("Recheck the field offsets against layout-references.bin")

# Source category, options, little-endian slot. Three widgets, two timers
# and two sensor resets now use timer 0. The last reset forms a cycle.
timer = bytes([21, 0, 0, 0])
data[425:433] = b"Pack  Rx"  # Sensor 1 has two spaces in its saved name.
data[514:518] = timer
data[501:505] = timer
for start in (444, 409, 374, 355):
    data[start:start + 1] = timer
data[354:355] = bytes([22, 0, 44, 0])  # Timer 1 starts on a confirmed missing sensor.
data[340:341] = bytes([29, 0, 3, 0])  # Timer 0 counts on an unresolved Lua source.
data[336:337] = data[332:336]  # Start and reset both refer to the same sensor.
name = b"WideMotorWindow"
data[311:321] = bytes([len(name)]) + name
data[8:12] = (len(data) - 16).to_bytes(4, "little")
data[14:16] = binascii.crc_hqx(data[16:], 0).to_bytes(2, "little")

with destination.open("xb") as stream:
    stream.write(data)
