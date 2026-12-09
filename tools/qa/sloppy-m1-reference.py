"""Check the sibling SloppyLogExplorer's M1 chart baseline on shared fixtures."""

import argparse
from contextlib import ExitStack
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="SloppyLogExplorer checkout root")
    parser.add_argument("--dense", type=Path, help="Optional 13,050-row file from tools/make-qa-log.mjs")
    args = parser.parse_args()
    reference = args.reference.resolve()
    fixtures = Path(__file__).resolve().parents[2] / "fixtures"
    revision, tree = subprocess.check_output(
        ["git", "-C", str(reference), "rev-parse", "HEAD", "HEAD^{tree}"], text=True
    ).splitlines()
    subprocess.run(["git", "-C", str(reference), "diff", "--quiet", "HEAD", "--", "sloppy_log_explorer"], check=True)
    sys.path.insert(0, str(reference))
    sys.dont_write_bytecode = True
    os.environ["QT_QPA_PLATFORM"] = "offscreen"
    with tempfile.TemporaryDirectory(prefix="sloppy-m1-reference-") as folder, ExitStack() as cleanup:
        os.environ["APPDATA"] = folder
        os.environ["LOCALAPPDATA"] = folder
        results = check(fixtures, Path(folder), args.dense, cleanup)
    print(json.dumps({"revision": revision, "tree": tree, **results}, indent=2, ensure_ascii=True))


def check(fixtures, scratch, dense, cleanup):
    from PyQt6.QtCore import QItemSelectionModel, Qt
    from PyQt6.QtWidgets import QApplication
    from sloppy_log_explorer.main_window import MainWindow
    from sloppy_log_explorer.parser import load_log
    from sloppy_log_explorer.plotting import build_telemetry_figure

    app = QApplication(["sloppy-m1-reference"])

    def close_window(widget):
        widget.close()
        app.processEvents()

    window = MainWindow()
    cleanup.callback(close_window, window)
    window.resize(1320, 820)
    window.telemetry_time_mode = "relative"
    fixture = fixtures / "grouping.csv"
    window.load_log(fixture)
    initial_channels = window.selected_columns()
    assert initial_channels == window.current_log.parameter_columns[:5]
    window.set_visible_columns_checked(True)
    motor_temp, esc_temp, cell, pack, rx_current, motor_current = window.selected_columns()

    def traces():
        widget = window.graph_view
        figure = build_telemetry_figure(
            window.current_log,
            window.selected_columns(),
            selected_index=window.selected_index,
            time_mode=widget.time_mode,
            manual_axis_groups=widget.manual_axis_groups,
            ungrouped_axis_columns=widget.ungrouped_axis_columns,
        )
        return {trace.name: trace for trace in figure.data}

    def axes():
        return {name: trace.yaxis for name, trace in traces().items()}

    automatic = axes()
    assert automatic[motor_temp] == automatic[esc_temp]
    assert automatic[rx_current] == automatic[motor_current]
    assert automatic[cell] != automatic[pack]
    assert len(set(automatic.values())) == 4
    trace = traces()
    assert trace[motor_temp].x[3] == 1.5 and trace[motor_temp].y[3] == 44.5
    assert math.isnan(trace[esc_temp].y[3]) and not trace[esc_temp].connectgaps
    assert trace[rx_current].y[3] == 14 and trace[motor_current].y[3] == 15.25
    window.set_selected_index(3)
    assert "Cursor row 4" in window.info_panel.toPlainText()
    window.step_selected_index(1)
    sample = window.info_panel.toPlainText()
    assert "Cursor row 5" in sample and "3.98" in sample and "32.5" in sample

    table = window.column_table
    selection = table.selectionModel()
    for row in range(table.rowCount()):
        if table.item(row, 1).data(Qt.ItemDataRole.UserRole) in (pack, motor_current):
            selection.select(
                table.model().index(row, 1),
                QItemSelectionModel.SelectionFlag.Select | QItemSelectionModel.SelectionFlag.Rows,
            )
    window.group_selected_telemetry_axis_columns()
    mixed = axes()
    assert mixed[pack] == mixed[motor_current] != mixed[rx_current]
    assert window.selected_index == 4
    window.ungroup_selected_telemetry_axis_columns()
    separated = axes()
    assert len({separated[pack], separated[motor_current], separated[rx_current]}) == 3
    second = scratch / "grouping-second.csv"
    shutil.copyfile(fixture, second)
    window.load_log(second)
    assert axes() == separated and window.selected_index == 0

    fresh = MainWindow()
    cleanup.callback(close_window, fresh)
    fresh.telemetry_time_mode = "relative"
    fresh.load_log(second)
    assert not fresh.graph_view.manual_axis_groups and not fresh.graph_view.ungrouped_axis_columns
    window.reset_telemetry_axis_grouping()
    assert axes() == automatic
    elapsed = build_telemetry_figure(
        load_log(fixtures / "midnight.csv"),
        ["Voltage(V)", "Voltage(V).1", "Current(A)"],
        selected_index=0,
        time_mode="relative",
    )
    assert [list(trace.x) for trace in elapsed.data] == [[0, 1.5, 2]] * 3
    assert elapsed.data[0].y[1] == 16.7 and elapsed.data[1].y[1] == 11.3
    assert math.isnan(elapsed.data[2].y[1])
    if dense:
        log = load_log(dense.resolve())
        figure = build_telemetry_figure(log, ["Voltage(V)", "Current(A)"], selected_index=0, time_mode="relative")
        voltage, current = [{round(x, 2): y for x, y in zip(t.x, t.y)} for t in figure.data]
        assert log.info.rows == 13050
        assert voltage[600.05] == 4.2 and math.isnan(voltage[600.10]) and current[600.15] == 130

    window.set_visible_columns_checked(False)
    for row in range(window.column_table.rowCount()):
        checkbox = window.column_table.item(row, 0)
        if checkbox.data(Qt.ItemDataRole.UserRole) in (pack, motor_current):
            checkbox.setCheckState(Qt.CheckState.Checked)
    assert window.selected_columns() == [pack, motor_current]
    partial = fixtures / "selection-partial.csv"
    window.load_log(partial)
    assert window.selected_columns() == [pack]
    restored = MainWindow()
    cleanup.callback(close_window, restored)
    restored.load_log(partial)
    assert restored.selected_columns() == [pack]
    # Neither opening a partially matching file nor falling back to suggestions
    # replaces the stored manual selection.
    assert restored.store.get_setting("selected_columns") == [pack, motor_current]
    window.load_log(fixtures / "midnight.csv")
    assert window.selected_columns() == ["Voltage(V)", "Voltage(V).1", "Current(A)"]
    window.load_log(fixture)
    assert window.selected_columns() == [pack, motor_current]
    window.set_visible_columns_checked(False)
    window.load_log(partial)
    preferred_fallback = window.selected_columns()
    assert preferred_fallback == ["Aux 1", "Aux 2", "Aux 3", "VFAS(V)", "Current(A)"]
    return {
        "automatic": automatic,
        "mixed": mixed,
        "force_ungrouped": separated,
        "same_process_reopen": "retained",
        "new_top_level_window": "defaults",
        "midnight": "passed",
        "dense": "passed" if dense else "omitted",
        "initial_channels": initial_channels,
        "partial_and_fresh_window": [pack],
        "disjoint_fallback": ["Voltage(V)", "Voltage(V).1", "Current(A)"],
        "preferred_fallback": preferred_fallback,
    }


if __name__ == "__main__":
    main()
