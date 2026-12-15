"""Build synthetic M4 walkthroughs from pinned ETHOS 0.1.37 records in disposable storage."""
from binascii import crc_hqx
from hashlib import sha256
from pathlib import Path
import sys

source, destination = map(Path, sys.argv[1:])


def fixture(name, digest):
    data = (source / (name + ".bin")).read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError("Recheck record boundaries for " + name)
    return data


def save(name, data):
    data = bytearray(data)
    data[8:12] = (len(data) - 16).to_bytes(4, "little")
    data[14:16] = crc_hqx(data[16:], 0).to_bytes(2, "little")
    with (destination / (name + ".bin")).open("xb") as stream:
        stream.write(data)


base = fixture("category-other", "20d98f76fcc7741dc130eec8910a249f86f4fb764215f8358ed2e7fdb1e5d0fd")
channel = fixture("channel", "7ab47f486abab4bea342b9daa6a623d3ae2d1c29222505a868dc6ac240a52324")
rate = fixture("curve-mix-rate", "0129187a4a262aa1cad5a08c32425a167302ac913c59a8672a845cd166008c7e")
logic = fixture("logic-and", "eadd0ec23f371425b950ea02dc01be235ad8e08c9e6782c5c798aaf16493e1c8")
audio = fixture("sf-play-audio", "006a519da0285d081ac89fe6817f626bfaa7ba36d701dbcf160ae1f01cb0e13e")
modes = fixture("flight-mode", "b598788e34142b686368cc35269076d475ffa6ccb73dd95b8124d7863cf0be46")


def source_ref(category, member):
    return bytes([category, 0, member, 0])


def mix(i):
    # 3 ordered operations for CH1, then 15 independent destinations.
    # One input is exclusive to FM0. All other mixes apply in both modes.
    mask = bytes.fromhex("fd ff ff ff") if i == 1 else rate[298:302]
    operation = i if i < 3 else 0
    name = f"Drive {i+1:02}".encode()
    start = (rate[284:289] + bytes([len(name)]) + name + mask + rate[302:307]
             + bytes([max(1, i - 1)]) + source_ref(8, 2 if i == 1 else 3) + bytes([operation, 0]))
    if i:
        return start + bytes([1, 0]) + rate[313:322]
    # CV1 default, then CV1 under two distinct switch positions and an unset condition.
    return (start + rate[311:328] + bytes([3, 0, 2]) + source_ref(10, 0)
            + bytes([2]) + source_ref(10, 1) + bytes([2, 0]))


# Replace CH1 with a custom output using CV2. Keep CV1 exclusive to mixes.
output = channel[102:117] + bytes([3]) + channel[118:121] + b"\x05Drive"
prefix = base[:96] + output + base[97:269] + modes[274:288] + bytes([18, 0])
curves = bytes([2, 0]) + rate[337:370] + rate[337:338] + b"\x06Direct" + rate[350:370]
# AND(SA up, SB up) feeds AND(L1, SC up), shared by two Play audio actions.
chain = (bytes([2, 0]) + logic[288:317] + logic[288:300]
         + source_ref(13, 0) + source_ref(10, 6) + logic[308:317])
action = audio[292:294] + bytes([1]) + source_ref(13, 1) + audio[299:311]
tail = chain + base[283:285] + bytes([2, 0]) + action * 2 + base[287:]
save("drive", prefix + b"".join(map(mix, range(18))) + curves + tail)
# An unknown source tag at the last condition stops decoding instead of reporting Unset.
save("incomplete", prefix + mix(0)[:-1] + bytes([255]) + curves + tail)

# Keep the direct CH1 curve and two flight modes, without any mix writes.
save("direct-only", prefix[:-2] + bytes(2) + curves + tail)

# Match the carried-over X20RS case in m4_destinations.rs. Expand only the
# final mix of the pinned 16-destination sample, including its third flags byte.
rejected = bytearray(fixture("m4/modern/26.1.0-16", "1df02e2b7b490a3f4d1e14ab09f6ab85445bc36949d974ec4b92edac340d24f9"))
rejected[953] = 24
rejected.insert(977, 0x81)
rejected[970:970] = bytes(range(17, 25))
save("rejected", rejected)
