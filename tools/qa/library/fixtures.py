"""Create a disposable recording library and legacy database from synthetic inputs."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sqlite3


FIXTURES = Path(__file__).resolve().parents[3] / "fixtures" / "library"
PRIMARY = Path("Aether Glider/primary.csv")
COMPARISON = Path("Aether Glider/Nested/comparison.log")
NO_GPS = Path("Beacon Trainer/no-gps.csv")
ROWS = 600


def build(destination: Path) -> tuple[Path, Path]:
    """Use fixed, distinct timestamps so newest-first sorting is repeatable."""
    destination.mkdir(parents=True, exist_ok=False)
    library = destination / "Synthetic Library"

    def recording(relative: str | Path, fixture: str, age: int) -> None:
        path = library / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((FIXTURES / fixture).read_bytes())
        timestamp = 1_769_251_200 - age * 60
        os.utime(path, (timestamp, timestamp))

    recording(PRIMARY, "primary.csv", 0)
    recording(COMPARISON, "comparison.log", 1)
    recording(NO_GPS, "no-gps.csv", -1)
    recording("Scout-2026-01-12.CSV", "no-gps.csv", 3)
    recording("Aether Glider/Nested/no-gps.csv", "no-gps.csv", 4)
    recording("Aether Glider/readme.txt", "no-gps.csv", 5)
    recording("non-flight telemetry/Archived.csv", "no-gps.csv", 6)
    recording("Beacon Trainer/non-flight telemetry/Nested/Hidden.csv", "no-gps.csv", 7)
    for index in range(ROWS):
        recording(f"Beacon Trainer/Batch/flight-{index:04d}.csv", "no-gps.csv", index + 8)

    legacy = destination / "legacy.sqlite3"
    with sqlite3.connect(legacy) as connection:
        connection.executescript((FIXTURES / "legacy-schema.sql").read_text(encoding="utf-8"))
        connection.executemany(
            "insert into flying_sites (library_root, name, notes, active, center_latitude, center_longitude) "
            "values (?, ?, ?, ?, ?, ?)",
            [
                (str(library), "Synthetic Practice Field", "Ask before setting up flags.\nSynthetic note.", 1, 0.125, -140.25),
                (str(library), "Retired Field", "Retained site note.", 0, 0.25, -140.5),
            ],
        )
        connection.executemany("insert into settings (key, value) values (?, ?)", [
            ("flight_logs.candidate_decisions", json.dumps({
                str(destination / "Example logbooks"): {"accept-id": "accept", "reject-id": "reject"},
            })),
            ("library_root", json.dumps("unrelated setting")),
        ])
    return library, legacy


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="A new directory for generated inputs")
    args = parser.parse_args()
    build(args.destination.resolve())
