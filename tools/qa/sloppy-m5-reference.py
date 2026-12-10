#!/usr/bin/env python3
"""Capture the pinned Sloppy voice-pack workflow offscreen on a Windows runner."""

import argparse
from importlib import import_module, metadata
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from unittest.mock import patch
from zipfile import ZipFile


fixture = import_module("make-m5-fixtures")
REFERENCE = "ba1659f4bf4568e3ec1cee118451005618ed55dc"


class Journal:
    """Keep finished observations available if the speech call blocks."""

    def __init__(self, path):
        self.path = path
        self.data = {}

    def record(self, key, value):
        self.data[key] = value
        temporary = self.path.with_suffix(".tmp")
        fixture.write_json(temporary, self.data)
        temporary.replace(self.path)


def engine_settings(journal):
    from comtypes.client import CreateObject
    import pyttsx3
    import win32api

    native = CreateObject("SAPI.SpVoice", dynamic=True)
    tokens = native.GetVoices()
    installed = []
    for index in range(tokens.Count):
        token = tokens.Item(index)
        installed.append({"token": token.Id, "name": token.GetDescription()})
    journal.record("systemDefault", {
        "token": native.Voice.Id, "name": native.Voice.GetDescription(),
        "rate": native.Rate, "volume": native.Volume,
    })
    journal.record("installedVoices", installed)
    sapi_path = Path(os.environ["SystemRoot"]) / "System32/Speech/Common/sapi.dll"
    version_info = win32api.GetFileVersionInfo(str(sapi_path), "\\")
    high, low = version_info["FileVersionMS"], version_info["FileVersionLS"]
    journal.record("sapiFileVersion", ".".join(map(str, (high >> 16, high & 65535, low >> 16, low & 65535))))
    engine = pyttsx3.init()
    voice = engine.proxy._driver._tts
    journal.record("sloppyEngine", {
        "driver": engine.driver_name,
        "token": engine.getProperty("voice"),
        "name": voice.Voice.GetDescription(),
        "wordsPerMinute": engine.getProperty("rate"),
        "sapiRate": voice.Rate,
        "sapiVolume": voice.Volume,
    })
    engine.stop()


def table_rows(table):
    return [tuple(table.item(row, column).text() for column in range(2)) for row in range(table.rowCount())]


def edit_at(app, table, index, column, value):
    from PyQt6.QtCore import Qt
    from PyQt6.QtTest import QTest
    from PyQt6.QtWidgets import QLineEdit

    item = table.item(index, column)
    table.setCurrentItem(item)
    table.editItem(item)
    app.processEvents()
    editor = table.findChild(QLineEdit)
    assert editor is not None, "Voice table did not open a cell editor"
    editor.setText(value)
    QTest.keyClick(editor, Qt.Key.Key_Return)
    app.processEvents()
    assert item.text() == value, "Voice table did not commit the edit"


def sort_on(app, table, column, order):
    from PyQt6.QtCore import QPoint, Qt
    from PyQt6.QtTest import QTest

    header = table.horizontalHeader()
    x = header.sectionViewportPosition(column) + header.sectionSize(column) // 2
    position = QPoint(x, header.height() // 2)
    QTest.mouseClick(header.viewport(), Qt.MouseButton.LeftButton, pos=position)
    if header.sortIndicatorOrder() != order:
        QTest.mouseClick(header.viewport(), Qt.MouseButton.LeftButton, pos=position)
    app.processEvents()
    assert (header.sortIndicatorSection(), header.sortIndicatorOrder()) == (column, order)
    return table_rows(table)


def run_offscreen(inputs, output, journal):
    from PyQt6.QtCore import QT_VERSION_STR, Qt
    from PyQt6.QtWidgets import QApplication, QFileDialog, QMessageBox, QPushButton
    from sloppy_log_explorer.main_window import MainWindow

    app = QApplication([])
    window = MainWindow()
    tab_names = [window.tabs.tabText(index) for index in range(window.tabs.count())]
    window.tabs.setCurrentIndex(tab_names.index("Voice Pack"))
    window.resize(1100, 700)
    window.show()
    app.processEvents()
    table = window.voice_table
    header = table.horizontalHeader()
    buttons = {button.text(): button for button in window.tabs.currentWidget().findChildren(QPushButton)}
    journal.record("controls", {
        "qtVersion": QT_VERSION_STR, "tab": "Voice Pack", "buttons": list(buttons),
        "headers": [table.horizontalHeaderItem(column).text() for column in range(2)],
        "sortingEnabled": table.isSortingEnabled(),
        "initialSortSection": header.sortIndicatorSection(),
        "initialSortOrder": header.sortIndicatorOrder().name,
        "deleteControl": any("delete" in text.lower() or "remove" in text.lower() for text in buttons),
    })

    dialogs = []

    def message(kind):
        def capture(_parent, title, text, *_):
            dialogs.append({"kind": kind, "title": title, "message": text})
            return QMessageBox.StandardButton.Ok
        return capture

    def open_csv(path):
        with patch.object(QFileDialog, "getOpenFileName", return_value=(str(path) if path else "", "")) as picker:
            buttons["Open CSV"].click()
        picker.assert_called_once()
        return list(picker.call_args.args[1:])

    def save_csv(path):
        with patch.object(QFileDialog, "getSaveFileName", return_value=(str(path) if path else "", "")) as picker:
            buttons["Save CSV"].click()
        picker.assert_called_once()
        return list(picker.call_args.args[1:])

    def generate(directory, *, expects_picker=True):
        with patch.object(QFileDialog, "getExistingDirectory", return_value=str(directory) if directory else "") as picker:
            buttons["Generate WAV Files"].click()
        if expects_picker:
            picker.assert_called_once()
            return picker.call_args.args[1]
        picker.assert_not_called()
        return None

    with (patch.object(QMessageBox, "warning", side_effect=message("warning")),
          patch.object(QMessageBox, "information", side_effect=message("information"))):
        open_picker = open_csv(inputs / "input.csv")
        loaded = table_rows(table)
        assert sorted(loaded) == sorted(fixture.ORIGINAL), loaded
        text_ascending = sort_on(app, table, 0, Qt.SortOrder.AscendingOrder)
        filename_descending = sort_on(app, table, 1, Qt.SortOrder.DescendingOrder)
        filename_ascending = sort_on(app, table, 1, Qt.SortOrder.AscendingOrder)
        journal.record("sorting", {
            "loaded": loaded, "textAscending": text_ascending,
            "filenameDescending": filename_descending, "filenameAscending": filename_ascending,
        })
        assert text_ascending == sorted(loaded, key=lambda row: row[0]), text_ascending
        assert filename_descending == sorted(loaded, key=lambda row: row[1], reverse=True), filename_descending
        assert filename_ascending == sorted(loaded, key=lambda row: row[1]), filename_ascending

        alpha = next(index for index, row in enumerate(table_rows(table)) if row[1] == "ALPHA.WAV")
        edit_at(app, table, alpha, 0, fixture.EDITED_PROMPT)
        buttons["Add Item"].click()
        blank = table_rows(table).index(("", ""))
        edit_at(app, table, blank, 0, fixture.NEW_DRAFT)
        edited = table_rows(table)
        journal.record("editedTableRows", edited)
        assert len(edited) == len(fixture.ORIGINAL) + 1 and (fixture.NEW_DRAFT, "") in edited, edited
        open_csv(None)
        assert table_rows(table) == edited
        save_csv(None)
        generate_picker = generate(None)
        assert not dialogs and not list(Path.cwd().glob("*.csv")) and not list((output / "wavs").iterdir())
        saved_path = output / "saved.csv"
        save_picker = save_csv(saved_path)
        saved = fixture.read_csv(saved_path)
        assert saved == {"headers": list(fixture.HEADERS), "rows": list(map(list, fixture.SAVED)), "utf8Bom": False}, saved
        journal.record("csv", {"saveStatus": window.status.currentMessage(), "saved": saved})
        journal.record("pickers", {
            "openArguments": open_picker, "saveArguments": save_picker, "generateTitle": generate_picker,
            "canceledOpenPreservedRows": True, "canceledSaveAndGenerateCreatedNoFiles": True,
        })

        open_csv(inputs / "invalid-utf8.csv")
        assert table_rows(table) == edited and dialogs[-1]["title"] == "Voice CSV could not be opened"
        journal.record("invalidUtf8", dialogs[-1])
        open_csv(inputs / "missing-header.csv")
        assert table_rows(table) == [("", "draft.wav")]
        generate(None, expects_picker=False)
        assert dialogs[-1]["kind"] == "information" and "Add at least one" in dialogs[-1]["message"]
        journal.record("missingHeader", {"rows": table_rows(table), "generateMessage": dialogs[-1]})

        errors = {}
        for name, (_, expected_message) in fixture.INVALID.items():
            open_csv(inputs / f"{name}.csv")
            destination = output / "invalid" / name
            fixture.seed_existing_wav(destination)
            before = fixture.audit_wavs(destination)
            num_dialogs = len(dialogs)
            generate(destination)
            after = fixture.audit_wavs(destination)
            assert len(dialogs) == num_dialogs + 1, name
            errors[name] = {**dialogs[-1], "preserved": before == after, "wavs": after}
            journal.record("invalidTargets", errors)
            assert (errors[name]["kind"] == "warning" and expected_message in errors[name]["message"]
                    and errors[name]["preserved"] and not (destination.parent / "outside.wav").exists()), errors[name]

        open_csv(saved_path)
        assert table_rows(table) == fixture.SAVED
        journal.record("generation", {"state": "started", "visibleRows": table_rows(table)})
        num_dialogs = len(dialogs)
        module = sys.modules[type(window).__module__]
        render = module.generate_voice_pack

        def record_render(items, destination):
            journal.record("renderCall", {
                "items": [(item.text, item.filename) for item in items],
                "destination": str(destination),
            })
            try:
                rendered = render(items, destination)
            except BaseException as error:
                journal.record("renderError", exception_chain(error))
                raise
            journal.record("renderResult", [path.name for path in rendered])
            return rendered

        with patch.object(module, "generate_voice_pack", side_effect=record_render):
            generate(output / "wavs")
        journal.record("generation", {
            "state": "returned", "status": window.status.currentMessage(), "dialogs": dialogs[num_dialogs:],
        })
    window.close()


def run_source(inputs, output, journal):
    from sloppy_log_explorer.voice import generate_voice_pack, load_voice_csv

    items = load_voice_csv(inputs / "input.csv")
    loaded = [(item.text, item.filename) for item in items]
    assert loaded == list(fixture.ORIGINAL), loaded
    journal.record("loadedCsvRows", loaded)
    errors = {}
    for name, (_, expected_message) in fixture.INVALID.items():
        invalid = load_voice_csv(inputs / f"{name}.csv")
        destination = output / "invalid" / name
        fixture.seed_existing_wav(destination)
        before = fixture.audit_wavs(destination)
        try:
            generate_voice_pack(invalid, destination)
        except ValueError as error:
            errors[name] = {"message": str(error), "preserved": before == fixture.audit_wavs(destination)}
        else:
            raise AssertionError(f"Expected {name} to be rejected")
        assert expected_message in errors[name]["message"] and errors[name]["preserved"], errors[name]
    journal.record("invalidTargets", errors)
    items = load_voice_csv(inputs / "expected.csv")
    journal.record("generation", {"state": "started", "source": "expected.csv"})
    try:
        created = generate_voice_pack(items, output / "wavs")
    except (OSError, RuntimeError, ValueError) as error:
        journal.record("generation", {"state": "returned", "error": str(error), "causes": exception_chain(error)})
    else:
        journal.record("generation", {"state": "returned", "created": [path.name for path in created]})


def exception_chain(error):
    chain = []
    while error is not None:
        chain.append({"type": type(error).__name__, "message": str(error)})
        error = error.__cause__
    return chain


def child_run(script, source, inputs, output, state, mode, timeout):
    journal_path = output / f"sloppy-m5-{mode}.json"
    environment = {
        **os.environ, "QT_QPA_PLATFORM": "offscreen", "QTWEBENGINE_DISABLE_SANDBOX": "1",
        "QTWEBENGINE_CHROMIUM_FLAGS": "--disable-gpu", "PYTHONDONTWRITEBYTECODE": "1",
        "APPDATA": str(state), "LOCALAPPDATA": str(state),
    }
    command = [sys.executable, str(script), str(source), str(inputs), str(output), "--child", mode]
    start = time.monotonic()
    with (output / f"sloppy-m5-{mode}.log").open("wb") as log:
        try:
            result = subprocess.run(command, cwd=state, env=environment, stdout=log,
                                    stderr=subprocess.STDOUT, timeout=timeout)
            process = {"state": "exited", "exitCode": result.returncode}
        except subprocess.TimeoutExpired:
            process = {"state": "timed-out", "timeoutSeconds": timeout}
    process["elapsedSeconds"] = round(time.monotonic() - start, 2)
    observations = json.loads(journal_path.read_text(encoding="utf-8")) if journal_path.is_file() else {}
    return {"process": process, **observations}


def renderer_outcome(run, wavs):
    generation = run.get("generation", {})
    process = run["process"]
    if process["state"] == "timed-out" and generation.get("state") == "started":
        return "synthesis-timeout"
    if process.get("exitCode") != 0 or generation.get("state") != "returned":
        return "probe-failed"
    final = wavs["final"]
    valid = set(final) == set(fixture.WAV_PROMPTS) and all(
        info.get("complete") and info.get("nonSilent") and info.get("frames", 0) > 0
        for info in final.values()
    )
    if valid and not wavs["stagedOrUnexpectedNested"] and not generation.get("error") and not generation.get("dialogs"):
        if len({info["pcmSha256"] for info in final.values()}) == len(fixture.WAV_PROMPTS):
            return "published"
    return "synthesis-error"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="Sloppy checkout containing the pinned revision")
    parser.add_argument("inputs", type=Path, help="inputs generated by make-m5-fixtures.py")
    parser.add_argument("output", type=Path, help="new disposable evidence directory")
    parser.add_argument("--timeout", type=float, default=40, help="seconds allowed for the reference workflow")
    parser.add_argument("--source-only", action="store_true", help="skip Qt and run the pinned helpers directly")
    parser.add_argument("--child", choices=("engine", "offscreen", "source"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    checkout, inputs, output = (value.resolve() for value in (args.checkout, args.inputs, args.output))
    if args.child:
        sys.path.insert(0, str(checkout))
        journal = Journal(output / f"sloppy-m5-{args.child}.json")
        if args.child == "engine":
            engine_settings(journal)
        elif args.child == "offscreen":
            run_offscreen(inputs, output, journal)
        else:
            run_source(inputs, output, journal)
        return 0

    if sys.platform != "win32":
        parser.error("Windows SAPI is required for this reference workflow")
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if metadata.version("pyttsx3") != "2.99":
        parser.error("Install the reference pyttsx3==2.99 dependency")
    output.mkdir(parents=True, exist_ok=False)
    (output / "wavs").mkdir()
    with TemporaryDirectory(prefix="sloppy-m5-") as temp:
        root = Path(temp)
        archive = root / "reference.zip"
        subprocess.run(["git", "archive", "--format=zip", "-o", str(archive), REFERENCE], cwd=checkout, check=True)
        source = root / "source"
        with ZipFile(archive) as zipped:
            zipped.extractall(source)
        state = root / "appdata"
        state.mkdir()
        script = Path(__file__).resolve()
        engine = child_run(script, source, inputs, output, state, "engine", 20)
        mode = "source" if args.source_only else "offscreen"
        run = child_run(script, source, inputs, output, state, mode, args.timeout)

    wavs = fixture.audit_wavs(output / "wavs")
    outcome = renderer_outcome(run, wavs)
    fixture.write_json(output / "sloppy-m5.json", {
        "referenceRevision": REFERENCE, "mode": mode,
        "windowsBuild": platform.version(), "architecture": platform.machine(),
        "inputSha256": fixture.input_hashes(inputs),
        "dependencies": {name: metadata.version(name) for name in ("pyttsx3", "comtypes", "pywin32")},
        "engine": engine, "workflow": run, "wavPrompts": fixture.WAV_PROMPTS, "wavs": wavs,
        "outcome": outcome,
    })
    shutil.copyfile(inputs / "manifest.json", output / "fixture-manifest.json")
    print(f"Sloppy voice pack: {outcome}. Evidence: {output / 'sloppy-m5.json'}")
    return int(outcome == "probe-failed" or engine["process"].get("exitCode") != 0)


if __name__ == "__main__":
    raise SystemExit(main())
