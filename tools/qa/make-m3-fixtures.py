"""Generate disposable telemetry and legacy metadata for the milestone 3 comparison."""

from __future__ import annotations

import argparse
import csv
from datetime import datetime, timezone
from io import StringIO
import json
from math import cos, degrees, radians
import os
from pathlib import Path
import sqlite3
import struct
from warnings import catch_warnings, filterwarnings
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"
ORIGIN = (0.125, -140.25)
REMOTE = (2.125, -140.25)
CHANNEL = "VFR 2.4G(%)"
PEER = "VFR 900M(%)"
REFERENCE = "Tx Power(mW)"
GROUPED_CHANNEL = "Servo Current(A)"
GROUPED_REFERENCE = "Supply Current(A)"
SITE_NAME = "Synthetic Reception Field"
SITE_NOTES = "Use the north setup point.\nSynthetic multiline site note."
UPDATED_NAME = "Synthetic Reception Field West"
UPDATED_NOTES = "Use the west setup point.\nSaved during the milestone 3 verification."
PRIMARY = "Aether Glider/flight-2026-01-01.csv"
ARCHIVE = "Backups/Mixed.zip"
MEMBER_NAME = "Aether Glider/archive-flight.log"
BASE_TIME = 1_767_268_800


def position(east=0, north=0, origin=ORIGIN):
    latitude, longitude = origin
    earth_radius = 6_371_000
    return (latitude + degrees(north / earth_radius),
            longitude + degrees(east / (earth_radius * cos(radians(latitude)))))


def telemetry(day, rows, *, inline=None, origin=ORIGIN, extra_channels=()):
    """Each row is (east, north, main, duplicate, peer, reference1, reference2, gps, barometric)."""
    text = StringIO(newline="")
    writer = csv.writer(text, lineterminator="\n")
    gps_fields = [inline] if inline else ["GPS Lat", "GPS Lon", "GPS alt(ft)"]
    writer.writerow(["Date", "Time", *gps_fields, "Altitude(m)", CHANNEL, CHANNEL, PEER, REFERENCE, REFERENCE,
                     *(name for name, _ in extra_channels)])
    for index, (east, north, main, duplicate, peer, reference1, reference2, gps, barometric) in enumerate(rows):
        lat, lon = position(east, north, origin)
        coordinates = [f"{lat:.8f},{lon:.8f},{gps}"] if inline else [f"{lat:.8f}", f"{lon:.8f}", gps]
        minute, second = divmod(index, 60)
        writer.writerow([day, f"10:{minute:02d}:{second:02d}", *coordinates, barometric,
                         main, duplicate, peer, reference1, reference2, *(value for _, value in extra_channels)])
    return text.getvalue().encode("utf-8")


def sample(main, *, east=0, north=0, gps=100, altitude=10, peer=52, refs=(10, 30), duplicate=None):
    return (east, north, main, main if duplicate is None else duplicate, peer, *refs, gps, altitude)


def primary():
    return telemetry("2026-01-01", [sample(70, duplicate=90)] * 100)


def spektrum(day, signal_percent):
    name = b"Cirrus"
    header = bytearray(32)
    header[0] = 0x12
    header[6:6 + len(name)] = name
    latitude, longitude = position(east=30 + day)
    fix = struct.pack(">BBHiiHBB", 0x26, 0, 1000, round(latitude * 10**7), round(longitude * 10**7), 0, 0, 8)
    signal = bytearray(16)
    signal[0] = 0x7E
    struct.pack_into("bb", signal, 8, -67, signal_percent)
    def qos(count):
        return struct.pack(">BB7H", 0x7F, 0, count, 0xFFFE, 0xFFFF, 0xFFFE, count, count, 500)

    pairs = [(0, fix), (1, signal), (2, qos(3)), (52, qos(5)), (53, qos(0)), (80, signal),
             (81, fix), (82, signal), (83, qos(6)), (85, qos(7))]
    return b"\xff" * 4 + header + b"".join(struct.pack("<I", tick) + payload for tick, payload in pairs)


def record(library, name, data, timestamp=BASE_TIME):
    path = library / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    os.utime(path, (timestamp, timestamp))
    return path


def write_archive(library, *, changed=False):
    path = library / ARCHIVE
    path.parent.mkdir(parents=True, exist_ok=True)
    # Prefix the recordings with an unrelated member so ordinal and filtered index differ.
    members = [
        ("Readme.txt", b"Synthetic library backup."),
        ("Alias/loose-primary.log", primary()),
        (MEMBER_NAME, telemetry("2026-01-01", [
            sample(40, gps=110, altitude=11),
            sample(20, gps=205, altitude=60, refs=(0, 0)),
        ])),
        (MEMBER_NAME, telemetry("2026-01-15" if changed else "2026-01-12",
                                [sample(74 if changed else 64)] * 2, origin=REMOTE)),
        ("Spektrum/Cirrus_20260303.tlm", spektrum(3, 85)),
        ("Undated/field.log", b"Time,GPS Lat,GPS Lon,VFR 900M(%)\n10:00:00,0.125,-140.25,42\n"
                             b"10:00:01,0.125,-140.25,46\n"),
    ]
    with catch_warnings(), ZipFile(path, "w") as archive:
        filterwarnings("ignore", message="Duplicate name:", category=UserWarning)
        for name, payload in members:
            info = ZipInfo(name, (2025, 5, 12, 12, 0, 0))
            if name == "Undated/field.log":
                # Sloppy's fallback uses the central DOS calendar even when
                # the extended timestamp or local header falls on another day.
                utc_mtime = int(datetime(2025, 5, 13, 0, 1, tzinfo=timezone.utc).timestamp())
                info.extra = struct.pack("<HHBI", 0x5455, 5, 1, utc_mtime)
            archive.writestr(info, payload, compress_type=ZIP_DEFLATED)
            if name == "Undated/field.log":
                undated_header = info.header_offset
    with path.open("r+b") as archive:
        archive.seek(undated_header + 12)  # DOS calendar word in the local header
        archive.write(struct.pack("<H", ((2025 - 1980) << 9) | (5 << 5) | 11))
    timestamp = BASE_TIME + (7200 if changed else 0)
    os.utime(path, (timestamp, timestamp))


def build(destination, extras=120):
    destination.mkdir(parents=True, exist_ok=False)
    library = destination / "Synthetic Library"
    record(library, PRIMARY, primary())
    record(library, "Aether Glider/flight-2026-01-31.log",
           telemetry("2026-01-31", [sample(20, gps=100, altitude=10, peer=58)] * 2,
                     extra_channels=[(GROUPED_CHANNEL, 10), (GROUPED_CHANNEL + ".2", 30),
                                     (GROUPED_REFERENCE, 4), (GROUPED_REFERENCE + ".2", 8)]))
    record(library, "Aether Glider/flight-2026-09-01.csv",
           telemetry("2026-09-01", [sample(88, east=7, gps=100, altitude=10, peer=61)] * 2))
    record(library, "Aether Glider/flight-2026-10-01.csv",
           telemetry("2026-10-01", [sample(66, east=13, gps="", altitude="", peer=62)] * 2))
    record(library, "Altitude Case/feet-2026-02-01.csv",
           telemetry("2026-02-01", [
               sample(10, gps="-10 ft", altitude=-3),
               sample(20, gps="0 ft", altitude=0),
               sample(30, gps="100 ft", altitude=4.99),
               sample(40, gps="110 feet", altitude=5),
               sample(50, gps="120", altitude=30),
               sample(60, gps="130 m", altitude=""),
               sample(70, gps="inf", altitude="inf"),
               sample(80, gps="", altitude=None, refs=(None, None)),
               sample("", gps="30 ft", altitude=20, peer="", refs=(None, None)),
           ], inline="GPS"))
    record(library, "Altitude Case/declared-2026-02-02.csv",
           telemetry("2026-02-02", [
               sample(10, east=21, gps="100 ft"),
               sample(20, east=21, gps="110"),
               sample(30, east=21, gps="130 m"),
           ], inline="GPS(ft)", extra_channels=[(GROUPED_CHANNEL + ".12", 80), (GROUPED_REFERENCE + ".7", 10)]))
    record(library, "Opposite Field/flight-2026-04-05.csv",
           telemetry("2026-04-05", [sample(61)] * 2, origin=REMOTE))
    record(library, "Cirrus/Cirrus_20260302.tlm", spektrum(2, 75))
    record(library, "Beacon Trainer/no-gps.csv", b"Date,Time,Voltage(V)\n2026-01-02,10:00:00,12\n")
    record(library, "Beacon Trainer/notes.txt", b"Not telemetry.")
    record(library, "Backups/Broken.zip", b"Invalid ZIP used to test scan diagnostics.")
    write_archive(library)
    for index in range(extras):
        record(library, f"Beacon Trainer/Batch/flight-{index:04d}.csv",
               f"Date,Time,Voltage(V)\n2026-01-02,10:00:00,{12 + index / 1000:.3f}\n".encode("ascii"))

    legacy = destination / "legacy.sqlite3"
    with sqlite3.connect(legacy) as db:
        db.executescript((FIXTURES / "m2" / "legacy-schema.sql").read_text(encoding="utf-8"))
        db.execute(
            "insert into flying_sites (library_root, name, notes, center_latitude, center_longitude, "
            "grid_latitude, grid_longitude) values (?, ?, ?, ?, ?, ?, ?)",
            (os.path.normcase(str(library.resolve())), SITE_NAME, SITE_NOTES, *ORIGIN, *ORIGIN),
        )
    manifest = {
        "site": {"origin": ORIGIN, "name": SITE_NAME, "notes": SITE_NOTES,
                 "updatedName": UPDATED_NAME, "updatedNotes": UPDATED_NOTES},
        "library": library.name, "legacy": legacy.name, "extraNoGps": extras,
        "timestampUtc": datetime.fromtimestamp(BASE_TIME, timezone.utc).isoformat(),
        "channel": CHANNEL, "peer": PEER, "reference": REFERENCE,
        "groupedChannel": GROUPED_CHANNEL, "groupedReference": GROUPED_REFERENCE,
        "archive": {"path": ARCHIVE, "sameName": MEMBER_NAME, "ordinals": [2, 3],
                    "promotedOrdinal": 1, "tlmOrdinal": 4, "undatedOrdinal": 5},
        "splitFeet": {"recorded": [100, 110], "trueMetres": 3.048, "fiveTimesMetres": 15.24},
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return library, legacy


def change(destination):
    library = destination / "Synthetic Library"
    (library / PRIMARY).unlink()
    record(library, "Aether Glider/flight-2026-11-05.log",
           telemetry("2026-11-05", [sample(94, east=42, gps=140, altitude=15)] * 2), BASE_TIME + 3600)
    write_archive(library, changed=True)
    return library


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="A new directory for generated inputs")
    parser.add_argument("--extras", type=int, default=120, help="Additional unique no-GPS recordings")
    parser.add_argument("--change", action="store_true", help="Apply the refresh phase to the generated library")
    args = parser.parse_args()
    if args.change:
        change(args.destination.resolve())
    else:
        build(args.destination.resolve(), args.extras)
