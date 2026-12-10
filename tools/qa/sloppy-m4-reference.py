#!/usr/bin/env python3
"""Run the pinned Sloppy Flight Logs workflow offscreen against a disposable fixture copy."""

import argparse
import csv
from importlib import import_module
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import traceback
from unittest.mock import patch
from zipfile import ZipFile

fixture = import_module("make-m4-fixtures")


def settle(app, widget):
    deadline = time.monotonic() + 20
    while widget._busy or widget._tasks:
        app.processEvents()
        if time.monotonic() >= deadline:
            raise AssertionError(f"Sloppy Flight Logs worker timed out: {widget.status_label.text()}")
        time.sleep(0.005)
    app.processEvents()


def normalized_candidates(preview, library):
    return sorted(
        ({
            "path": Path(row["source"]).relative_to(library).as_posix(),
            "start": row["start"],
            "duration": row["duration"],
            "confidence": row["confidence"],
            "decision": row["decision"],
            "metrics": row["metrics"],
        } for row in preview.candidates),
        key=lambda row: (row["path"], row["start"]),
    )


def select_aircraft(widget, names):
    from PyQt6.QtCore import Qt

    for index in range(widget.aircraft_list.count()):
        item = widget.aircraft_list.item(index)
        state = item.data(Qt.ItemDataRole.UserRole) in names
        item.setCheckState(Qt.CheckState.Checked if state else Qt.CheckState.Unchecked)
    assert set(widget.selected_aircraft()) == set(names), widget.selected_aircraft()


def choose_decision(widget, name, value):
    for position in range(widget.candidate_table.rowCount()):
        source = widget.candidate_table.item(position, 1).text()
        if source == name:
            widget.candidate_table.cellWidget(position, 5).setCurrentText(value)
            return
    raise AssertionError(f"Could not review {name}")


def confirm_dialog(app, trigger, title, interact):
    """Drive an actual Qt modal; keep errors out of the nested Qt event loop."""
    from PyQt6.QtCore import QTimer
    from PyQt6.QtWidgets import QDialog

    outcome = {}

    def process():
        dialog = app.activeModalWidget()
        if not isinstance(dialog, QDialog):
            return
        timer.stop()
        try:
            assert dialog.windowTitle() == title, dialog.windowTitle()
            outcome["result"] = interact(dialog)
        except BaseException as error:
            outcome["error"] = error
            dialog.reject()

    timer = QTimer()
    timer.timeout.connect(process)
    timer.start(25)
    try:
        trigger.click()
    finally:
        timer.stop()
    if "error" in outcome:
        raise outcome["error"]
    assert "result" in outcome, f"Missing dialog: {title}"
    return outcome["result"]


def run(folder, output, evidence):
    from PyQt6.QtCore import Qt
    from PyQt6.QtWidgets import QApplication, QFileDialog, QListWidget, QMenu, QMessageBox, QPushButton, QTextEdit
    from sloppy_log_explorer.library import scan_library
    from sloppy_log_explorer.main_window import MainWindow
    from sloppy_log_explorer.storage import AppStore

    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    library = folder / manifest["library"]
    logbooks = library / manifest["logbooks"]
    falcon = library / manifest["falconBook"]
    quill = library / manifest["quillBook"]
    paths = manifest["paths"]
    original = falcon.read_bytes()
    library_start = fixture.tree_hashes(library)
    with sqlite3.connect(folder / manifest["legacy"]) as db:
        raw_decisions = db.execute("SELECT value FROM settings WHERE key = ?",
                                   ("flight_logs.candidate_decisions",)).fetchone()[0]
    # Sloppy stores decisions by output directory. Rebind that known source
    # directory to the identical offscreen writer copy.
    state = AppStore()
    try:
        state.set_setting("flight_logs.output_dir", str(logbooks))
        state.set_setting("flight_logs.candidate_decisions", {
            str(logbooks): json.loads(raw_decisions)[manifest["legacyScope"]],
        })
    finally:
        state.close()

    app = QApplication([])
    warnings = []
    app.setQuitOnLastWindowClosed(False)

    def warn(_parent, title, message, *_):
        warnings.append(f"{title}: {message}")
        return QMessageBox.StandardButton.Ok

    def click_named(dialog, label):
        matches = [button for button in dialog.findChildren(QPushButton) if button.text() == label]
        assert len(matches) == 1, label
        matches[0].click()

    def open_window():
        window = MainWindow()
        window.resize(1400, 850)
        window.show()
        widget = window.flight_logs_tab
        window.tabs.setCurrentWidget(widget)
        app.processEvents()
        settle(app, widget)
        return window, widget

    with patch.object(QMessageBox, "warning", warn), patch.object(QMessageBox, "information", warn):
        window, widget = open_window()
        try:
            with patch.object(QFileDialog, "getExistingDirectory", return_value=str(library)):
                widget.open_library_button.click()
            settle(app, widget)
            defaults = widget.settings.get("defaults", {})
            evidence["controls"] = {
                "defaultAircraft": widget.selected_aircraft(),
                "detectorControls": [widget.preview_button.text(), widget.generate_button.text(),
                                     widget.pending_only_check.text(), widget.accept_selected_button.text(),
                                     widget.reject_selected_button.text(), widget.next_pending_button.text()],
                "maintenanceControls": [widget.save_notes_button.text(), widget.save_columns_button.text(),
                                        widget.export_button.text(), widget.rebuild_button.text(),
                                        widget.archive_button.text()],
                "metricDefaults": {
                    "autoVfr": widget.auto_vfr_check.isChecked(),
                    "autoTemperatures": widget.auto_temperature_check.isChecked(),
                    "autoServoCurrents": widget.auto_servo_current_check.isChecked(),
                    "maxSensors": defaults.get("max_sensors", []),
                    "exclusions": defaults.get("exclude_sensors", []),
                },
            }
            assert set(widget.selected_aircraft()) == {"Falcon", "Quill", "Skylark", "Trainer"}
            select_aircraft(widget, ["Falcon", "Quill"])
            widget.preview_button.click()
            settle(app, widget)
            preview = widget._preview
            evidence["initialReview"] = normalized_candidates(preview, library)
            by_path = {row["path"]: row for row in evidence["initialReview"]}
            assert set(by_path) == {paths[role] for role in
                                    ("late", "existing", "append", "remembered", "rememberedReject", "accept", "reject")}
            assert by_path[paths["remembered"]]["decision"] == "accept", by_path[paths["remembered"]]
            assert by_path[paths["rememberedReject"]]["decision"] == "reject", by_path[paths["rememberedReject"]]
            assert by_path[paths["accept"]]["decision"] == by_path[paths["reject"]]["decision"] == "pending"
            assert preview.report["candidates_pending"] == 2
            assert widget.pending_only_check.isChecked() and not widget.generate_button.isEnabled()
            assert falcon.read_bytes() == original and not quill.exists()
            assert fixture.tree_hashes(library) == library_start
            window.grab().save(str(output / "sloppy-m4-review.png"))

            choose_decision(widget, Path(paths["accept"]).name, "Accept")
            settle(app, widget)
            assert not widget.generate_button.isEnabled() and len(widget._preview.pending_candidates) == 1
            choose_decision(widget, Path(paths["reject"]).name, "Reject")
            settle(app, widget)
            preview = widget._preview
            evidence["reviewed"] = normalized_candidates(preview, library)
            evidence["appendPlan"] = {key: preview.report[key]
                                      for key in ("rows_added", "duplicates", "late_conflicts")}
            assert evidence["appendPlan"] == {"rows_added": 3, "duplicates": 1, "late_conflicts": 1}
            assert widget.generate_button.isEnabled() and falcon.read_bytes() == original
            widget.generate_button.click()
            settle(app, widget)

            added = falcon.read_bytes()
            added_row = next(line for line in added.splitlines(keepends=True)
                             if b"| 8 | 2026-07-04" in line)
            assert added.replace(added_row, b"", 1) == original
            falcon_document = widget.service.read_log("Falcon")
            quill_document = widget.service.read_log("Quill")
            evidence["append"] = {
                "falcon": [falcon_document.headers, *falcon_document.rows],
                "quill": [quill_document.headers, *quill_document.rows],
                "preservedExistingBytes": True,
            }
            assert [row[1] for row in falcon_document.rows] == ["2026-07-03 09:01:00", "2026-07-04 09:01:00"]
            assert [row[1] for row in quill_document.rows] == ["2026-07-05 09:00:30", "2026-07-06 09:00:30"]
            assert len(added_row) > len(b"| 8 | 2026-07-04")

            widget.log_aircraft_combo.setCurrentText("Falcon")
            settle(app, widget)
            widget.log_table.selectRow(0)
            widget.notes_edit.setPlainText(manifest["pilotNote"])
            widget.save_notes_button.click()
            settle(app, widget)
            edited = falcon.read_bytes()
            before_line = next(line for line in added.splitlines(keepends=True) if b"| 7 |" in line)
            after_line = next(line for line in edited.splitlines(keepends=True) if b"| 7 |" in line)
            assert edited.replace(after_line, before_line, 1) == added
            assert widget.service.read_log("Falcon").rows[0][-1] == manifest["pilotNote"]
            assert "Original pilot note" not in after_line.decode("utf-8")

            csv_path = output / "sloppy-m4-export.csv"
            with patch.object(QFileDialog, "getSaveFileName", return_value=(str(csv_path), "CSV files (*.csv)")):
                widget.export_button.click()
            settle(app, widget)
            with csv_path.open(encoding="utf-8-sig", newline="") as handle:
                evidence["csv"] = list(csv.reader(handle))
            note_document = widget.service.read_log("Falcon")
            assert evidence["csv"] == [note_document.headers, *note_document.rows]

            requested = []
            widget.telemetry_requested.connect(lambda path, start, end: requested.append(
                [Path(path).relative_to(library).as_posix(), start, end]))
            position = widget.log_table.visualRect(widget.log_table.model().index(1, 0)).center()
            with patch.object(QMenu, "exec", lambda menu, *_: menu.actions()[0]):
                widget.log_table.customContextMenuRequested.emit(position)
            settle(app, widget)
            assert window.tabs.currentWidget() is window.telemetry_tab
            assert requested == [[paths["append"], "2026-07-04 09:01:00", "2026-07-04 09:03:00"]], requested
            assert window.telemetry_visible_elapsed_range == (60, 180)
            evidence["reopen"] = {"source": requested[0], "elapsedSeconds": window.telemetry_visible_elapsed_range}
            assert falcon.read_bytes() == edited
            assert window.close()
            window, widget = open_window()
            assert set(widget.selected_aircraft()) == {"Falcon", "Quill"}
            widget.preview_button.click()
            settle(app, widget)
            evidence["restartReview"] = normalized_candidates(widget._preview, library)
            assert evidence["restartReview"] == evidence["reviewed"]

            select_aircraft(widget, ["Falcon"])
            shutil.copy2(folder / manifest["staged"], library / paths["newMetric"])
            with patch.object(QFileDialog, "getExistingDirectory", return_value=str(library)):
                widget.open_library_button.click()
            settle(app, widget)
            widget.preview_button.click()
            settle(app, widget)
            problems = [item["error"] for item in widget._preview.report["errors"]]
            evidence["schemaGate"] = problems
            assert not widget.generate_button.isEnabled() and falcon.read_bytes() == edited
            assert any("New metric columns require a reviewed rebuild" in error for error in problems)

            widget.rebuild_button.click()
            settle(app, widget)
            assert widget._preview.rebuild and falcon.read_bytes() == edited
            evidence["proposedSchema"] = widget._preview.updates[0]["schema_changes"]

            def rebuild_dialog(dialog, approval):
                text = dialog.findChild(QTextEdit).toPlainText()
                assert "Maximum ELE L curr(A)" in text, text
                click_named(dialog, approval)
                return text

            confirm_dialog(app, widget.generate_button, "Review flight-log rebuild",
                           lambda dialog: rebuild_dialog(dialog, "Cancel"))
            settle(app, widget)
            assert falcon.read_bytes() == edited
            confirm_dialog(app, widget.generate_button, "Review flight-log rebuild",
                           lambda dialog: rebuild_dialog(dialog, "Approve and rebuild"))
            settle(app, widget)
            rebuilt = widget.service.read_log("Falcon")
            evidence["rebuild"] = [rebuilt.headers, *rebuilt.rows]
            assert manifest["maintainedProse"] in rebuilt.path.read_text(encoding="utf-8")
            assert [row[0] for row in rebuilt.rows] == ["1", "2", "3", "4"]
            assert rebuilt.rows[1][rebuilt.headers.index("Notes")] == manifest["pilotNote"]
            assert rebuilt.rows[-1][rebuilt.headers.index("Maximum ELE L curr(A)")] == "1.9"
            assert "Maximum Spare curr(A)" not in rebuilt.headers

            widget.tabs.setCurrentIndex(0)
            widget.preview_button.click()
            settle(app, widget)
            eligible = sorted(path.relative_to(library).as_posix()
                              for path in widget._preview.archivable_sources(library))
            assert eligible == sorted(paths[key] for key in ("archive", "unchecked", "collision", "changed")), eligible

            def archive_dialog(dialog, approve):
                listing = dialog.findChild(QListWidget)
                items = {listing.item(index).text().replace("\\", "/"): listing.item(index)
                         for index in range(listing.count())}
                assert sorted(items) == eligible
                checked = sorted(path for path, item in items.items()
                                 if item.checkState() == Qt.CheckState.Checked)
                for path, item in items.items():
                    item.setCheckState(Qt.CheckState.Checked if path == paths["archive"] else Qt.CheckState.Unchecked)
                click_named(dialog, "Archive checked logs" if approve else "Cancel")
                return checked

            archive_input = fixture.tree_hashes(library)
            check_defaults = confirm_dialog(app, widget.archive_button, "Review non-flight archive",
                                            lambda dialog: archive_dialog(dialog, False))
            settle(app, widget)
            assert fixture.tree_hashes(library) == archive_input
            confirm_dialog(app, widget.archive_button, "Review non-flight archive",
                           lambda dialog: archive_dialog(dialog, True))
            settle(app, widget)
            archive_output = fixture.tree_hashes(library)
            moved = manifest["archiveFolder"] + "/" + paths["archive"]
            assert archive_output.pop(moved) == archive_input.pop(paths["archive"])
            assert archive_output == archive_input
            assert paths["archive"] not in {log.path.relative_to(library).as_posix() for log in scan_library(library)}
            assert moved in {log.path.relative_to(library).as_posix()
                             for log in scan_library(library / manifest["archiveFolder"])}
            evidence["archive"] = {"eligible": eligible, "checkedByDefault": check_defaults, "moved": moved,
                                   "retainedAndUnmodified": sorted(archive_output)}
            assert check_defaults == eligible
            assert not warnings, warnings
        finally:
            assert window.close()
            app.processEvents()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="Read-only repository containing the pinned revision")
    parser.add_argument("frozen", type=Path, help="The generated, frozen milestone 4 inputs")
    parser.add_argument("output", type=Path, help="Directory for comparison evidence")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    evidence = {"revision": fixture.REFERENCE, "referenceMode": "Pinned Python source, offscreen Qt window"}
    try:
        with TemporaryDirectory(prefix="sloppy-m4-", ignore_cleanup_errors=True) as temporary:
            root = Path(temporary).resolve()
            source = root / "source.zip"
            subtree = root / "source"
            subprocess.run(["git", "-C", str(args.reference.resolve()), "archive", "--format=zip",
                            f"--output={source}", fixture.REFERENCE, "sloppy_log_explorer"], check=True)
            with ZipFile(source) as archive:
                archive.extractall(subtree)
            sys.path.insert(0, str(subtree))
            sys.dont_write_bytecode = True
            os.environ.update(APPDATA=str(root / "state"), LOCALAPPDATA=str(root / "state"),
                              QT_QPA_PLATFORM="offscreen")
            os.environ.setdefault("QTWEBENGINE_CHROMIUM_FLAGS",
                                  "--use-gl=angle --use-angle=swiftshader --disable-gpu-compositing")
            writer = root / "fixture"
            fixture.copy_frozen(args.frozen.resolve(), writer)
            evidence["fixtureManifestSha256"] = fixture.digest(writer / "manifest.json")
            run(writer, output, evidence)
    except Exception:
        evidence["error"] = traceback.format_exc()
        raise
    finally:
        (output / "sloppy-m4.json").write_text(json.dumps(evidence, indent=2, ensure_ascii=False) + "\n",
                                               encoding="utf-8")


if __name__ == "__main__":
    main()
