"""Generate the telemetry coverage inputs from synthetic simulator fixtures."""

from binascii import crc_hqx
from hashlib import sha256
from pathlib import Path
import sys
from zipfile import ZipFile, ZipInfo

source, destination = map(Path, sys.argv[1:])


def load(name, digest):
    data = (source / name).read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"Recheck the coverage fixture and field offsets against {name}")
    return data


def mutate(data, offset, replacement):
    updated = bytearray(data)
    updated[offset:offset + len(replacement)] = replacement
    updated[14:16] = crc_hqx(updated[16:], 0).to_bytes(2, "little")
    return updated


empty = load("default.bin", "3a7b0f8eb2aa150a1989743e73d5ee237f1c0abca3f867f853b7904dc0ef9e9b")
mix = load("free-mix.bin", "da8c252e15abf04d09efd11515aa25677408e384c3b7c7dc8bdcdceadf76f839")
throttle = load("throttle-before.bin", "566ff2b7cfc0face36a8bd0216e76d297c7355b2b16be7a416b7a914339824d2")
cases = {
    "empty.bin": empty,
    "unread.bin": mutate(mix, 284, (254).to_bytes(4, "little")),  # mixes[0].key
    "partial.bin": mutate(throttle, 402, (0xFEEE).to_bytes(2, "little")),  # telemetry.sensors[1].application_id
    "later-warning.bin": mutate(throttle, 541, bytes([254])),  # screens[0].widgets[1].key
}

with ZipFile(destination / "telemetry-coverage.zip", "x") as archive:
    for name, data in cases.items():
        with (destination / name).open("xb") as stream:
            stream.write(data)
        archive.writestr(ZipInfo(f"radio/models/{name}"), data)
