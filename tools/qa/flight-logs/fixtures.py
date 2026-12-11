#!/usr/bin/env python3
"""Create a frozen synthetic flight-log library or copy it to a new writer directory."""

import argparse
import csv
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3


REFERENCE = "ba1659f4bf4568e3ec1cee118451005618ed55dc"
ARCHIVE = "non-flight telemetry"
PATHS = {
    "late": "Falcon/Log flights/Falcon-2026-07-01.csv",
    "existing": "Falcon/Log flights/Falcon-2026-07-03.csv",
    "append": "Falcon/Log flights/Falcon-2026-07-04.log",
    "remembered": "Quill/Quill-2026-07-05.csv",
    "rememberedReject": "Quill/Quill-2026-07-08.csv",
    "accept": "Quill/Quill-2026-07-06.csv",
    "reject": "Quill/Quill-2026-07-07.csv",
    "overlap": "Falcon/Bench/Falcon-2026-07-03-bench.csv",
    "archive": "Falcon/Bench/Falcon-2026-07-10-bench.csv",
    "unchecked": "Falcon/Bench/Falcon-2026-07-11-bench.csv",
    "collision": "Falcon/Bench/Falcon-2026-07-12-bench.csv",
    "changed": "Falcon/Bench/Falcon-2026-07-13-bench.csv",
    "shortAirborne": "Falcon/Falcon-2026-07-14-short.csv",
    "incomplete": "Falcon/Bench/Falcon-2026-07-15-incomplete.csv",
    "unscopedGround": "Skylark/Skylark-2026-07-16.csv",
    "unselected": "Trainer/Trainer-2026-07-17.csv",
    "newMetric": "Falcon/Log flights/Falcon-2026-07-18.csv",
}
NOTE = 'Pilot checked "roll", trim | smooth landing'
HEADERS = [
    "Flight number", "Date/time", "Flight duration", "Minimum Rx VFR",
    "Minimum 2.4GHz VFR", "Maximum Temp2(°C)", "Notes",
]
KEEP_PROSE = "## Pilot notes outside the table\n\nCheck the left wheel before the next flight."
COLLISION_BYTES = b"Existing verified archive recording, do not overwrite.\n"


def telemetry(path, day, mode, *, extra=False):
    """Generate distinct flight, uncertain, stationary, and short-airborne recordings."""
    headers = [
        "Date", "Time", "Rx VFR(%)", "VFR 2.4G(%)", "Rudder", "Elevator",
        "Throttle", "Aileron", "Current(A)", "Temp2(°C)",
    ]
    if mode != "uncertain":
        headers += ["GPS speed(mph)", "GPS alt(m)"]
    if extra:
        headers += ["ELE L curr(A)", "ELE L temp(°F)", "Spare curr(A)"]
    begin, end = (30, 270) if mode == "uncertain" else (60, 180)
    start = datetime(2026, 7, day, 9)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle, delimiter=";" if path.suffix == ".log" else ",")
        writer.writerow(headers)
        for second in range(end + 80):
            stamp = start + timedelta(seconds=second)
            date_time = [stamp.strftime("%Y-%m-%d"), stamp.strftime("%H:%M:%S")]
            if mode == "incomplete" and second >= 15:
                writer.writerow(date_time + [""] * (len(headers) - 2))
                continue
            active = begin <= second <= end and mode != "short"
            phase = second % 20
            primary_link = 80 + second % 21
            secondary_link = 70 + second % 31
            if mode == "uncertain":
                progress = (second - begin) / (end - begin)
                primary_link = 100 - 70 * min(progress, 1 - progress)
                secondary_link = primary_link - 10
            values = [
                primary_link if active else 98 if mode == "short" else 0,
                secondary_link if active else 0,
                -500 + phase * 50 if active else 0,
                400 - phase * 45 if active else 0,
                200 if active else -1024,
                -450 + phase * 48 if active else 0,
                10 + phase if active else 1000,
                40 + phase if active else 500,
            ]
            if mode != "uncertain":
                if mode == "short":
                    values += [35 if 30 <= second <= 50 else 0, 50 if second >= 10 else 0]
                elif mode == "flight":
                    values += [35 if active else 0, 50 + phase * 2 if active else 0]
                else:
                    values += [0, 50 + phase * 0.05 if active else 0]
            if extra:
                values += [phase / 10 if active else 1000, 112 + phase if active else 500, 18]
            writer.writerow(date_time + values)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tree_hashes(root):
    return {path.relative_to(root).as_posix(): digest(path)
            for path in sorted(root.rglob("*")) if path.is_file()}


def remembered_id(path, day):
    # Legacy IDs encode the pinned detector settings and effective metric policy.
    identity = [
        digest(path), "quill", f"2026-07-{day:02}T09:00:30", f"2026-07-{day:02}T09:04:30",
        {"bucket_seconds": 1, "rolling_seconds": 12, "merge_gap_seconds": 45, "min_flight_seconds": 60},
        {"max_sensors": [], "exclude_sensors": [], "auto_vfr": True, "auto_temperatures": True},
    ]
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def create(root):
    root.mkdir(parents=True)
    library = root / "Synthetic Library"
    logbooks = library / "flight-logs"
    logbooks.mkdir(parents=True)
    for role, day, mode in [
        ("late", 1, "flight"), ("existing", 3, "flight"), ("append", 4, "flight"),
        ("remembered", 5, "uncertain"), ("accept", 6, "uncertain"), ("reject", 7, "uncertain"),
        ("rememberedReject", 8, "uncertain"),
        ("overlap", 3, "ground"), ("archive", 10, "ground"), ("unchecked", 11, "ground"),
        ("collision", 12, "ground"), ("changed", 13, "ground"), ("shortAirborne", 14, "short"),
        ("incomplete", 15, "incomplete"), ("unscopedGround", 16, "ground"), ("unselected", 17, "flight"),
    ]:
        telemetry(library / PATHS[role], day, mode)

    # Keep the extra in-flight metric outside the scan until after the append.
    staged = root / "staged" / Path(PATHS["newMetric"]).name
    telemetry(staged, 18, "flight", extra=True)
    book = logbooks / "falcon-flight-log.md"
    book.write_bytes((
        "# Falcon Flight Log\n\n"
        "Pilot-maintained introduction.\n\n"
        "| " + " | ".join(HEADERS) + " |\n"
        "|---:|---|---:|---:|---:|---:|---|\n"
        "| 7 | 2026-07-03 09:01:00 | 00:02:00 | 80 | 70 | 59 | Original pilot note \\| keep |\n"
        "\n" + KEEP_PROSE + "\n"
    ).replace("\n", "\r\n").encode("utf-8"))
    collision = library / ARCHIVE / PATHS["collision"]
    collision.parent.mkdir(parents=True)
    collision.write_bytes(COLLISION_BYTES)

    legacy = root / "legacy.sqlite3"
    decisions = {remembered_id(library / PATHS["remembered"], 5): "accept",
                 remembered_id(library / PATHS["rememberedReject"], 8): "reject"}
    legacy_scope = "C:\\Synthetic\\Original flight-logs"
    with sqlite3.connect(legacy) as db:
        db.execute("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        db.execute("CREATE TABLE flights (file_path TEXT PRIMARY KEY, model TEXT, notes TEXT)")
        db.execute("INSERT INTO settings VALUES (?, ?)",
                   ("flight_logs.candidate_decisions", json.dumps({legacy_scope: decisions})))

    manifest = {
        "referenceRevision": REFERENCE,
        "library": library.name,
        "logbooks": logbooks.relative_to(library).as_posix(),
        "falconBook": book.relative_to(library).as_posix(),
        "quillBook": (logbooks.relative_to(library) / "Quill-flight-log.md").as_posix(),
        "legacy": legacy.name,
        "legacyScope": legacy_scope,
        "rememberedDecisions": decisions,
        "archiveFolder": ARCHIVE,
        "paths": PATHS,
        "staged": staged.relative_to(root).as_posix(),
        "pilotNote": NOTE,
        "maintainedProse": KEEP_PROSE,
        "headers": HEADERS,
        "sha256": tree_hashes(root),
    }
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def copy_frozen(source, destination):
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    files = tree_hashes(source)
    files.pop("manifest.json")
    if files != manifest["sha256"]:
        raise ValueError("The frozen input library changed")
    if destination.is_relative_to(source):
        raise ValueError("A writer's copy must be outside the frozen input library")
    shutil.copytree(source, destination)


def bind_legacy_scope(writer):
    manifest = json.loads((writer / "manifest.json").read_text(encoding="utf-8"))
    output = writer / manifest["library"] / manifest["logbooks"]
    with sqlite3.connect(writer / manifest["legacy"]) as db:
        db.execute("UPDATE settings SET value = ? WHERE key = ?",
                   (json.dumps({str(output): manifest["rememberedDecisions"]}),
                    "flight_logs.candidate_decisions"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="A new directory for the generated files or writer copy")
    parser.add_argument("--copy-from", type=Path, help="Frozen fixture directory to copy")
    parser.add_argument("--bind-legacy-scope", action="store_true",
                        help="Rebind the imported decisions to a writer copy's relocated output directory")
    args = parser.parse_args()
    if args.bind_legacy_scope and args.copy_from is None:
        parser.error("--bind-legacy-scope requires --copy-from")
    if args.copy_from is None:
        create(args.destination.resolve())
    else:
        writer = args.destination.resolve()
        copy_frozen(args.copy_from.resolve(), writer)
        if args.bind_legacy_scope:
            bind_legacy_scope(writer)
