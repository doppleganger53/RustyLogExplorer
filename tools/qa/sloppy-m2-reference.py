"""Measure the milestone 2 reference with disposable state and a pinned source archive."""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch
from zipfile import ZipFile


PIN = "ba1659f4bf4568e3ec1cee118451005618ed55dc"


def fixture_builder():
    spec = importlib.util.spec_from_file_location("fixtures_m2", Path(__file__).with_name("make-m2-fixtures.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_js(page, source):
    from PyQt6.QtCore import QEventLoop, QTimer

    loop = QEventLoop()
    value = []
    page.runJavaScript(source, lambda result: (value.append(result), loop.quit()))
    QTimer.singleShot(1500, loop.quit)
    loop.exec()
    return value[0] if value else None


def read_map(page):
    return run_js(page, "window.sloppyGpsMap?.getState()")


def wait_for(app, probe, description, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        app.processEvents()
        if value := probe():
            return value
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {description}")


def measure_map(app, window):
    def ready():
        state = read_map(page)
        return state if state and state["ready"] and state["cursor"]["values"] == 3 else None

    window.tabs.setCurrentWidget(window.gps_tab)
    window.gps_color_combo.setCurrentText("RSSI(dB)")
    for combo, channel in zip(window.gps_marker_value_combos, ["Voltage(V)", "RSSI(dB)", "GPS Alt(m)"]):
        combo.setCurrentText(channel)
    page = window.gps_view._page
    try:
        initial = wait_for(app, ready, "Flight Map and three marker values")
    except AssertionError as error:
        raise AssertionError(f"{error}. Final map state: {read_map(page)}") from error

    def click(selector):
        return run_js(page, f"document.querySelector({json.dumps(selector)}).click(); true")

    def camera(mode):
        # The offscreen surface can throttle animation callbacks. Invoke the
        # button's camera operation with animation disabled to measure its target.
        state = run_js(page, f"window.sloppyGpsMap.setCameraMode({json.dumps(mode)}, {{animate:false,fit:true}});"
                            "window.sloppyGpsMap.getState()")
        assert state["cameraMode"] == mode
        return {"pitch": state["camera"]["pitch"], "bearing": state["camera"]["bearing"]}

    cameras = {mode: camera(mode) for mode in ("top", "ground", "orbit")}
    camera_before, toggled = run_js(page, """(() => {
        const before = window.sloppyGpsMap.getState().camera;
        document.querySelector('#exaggerateAltitude').click();
        return [before, window.sloppyGpsMap.getState()];
    })()""")
    assert toggled["altitude"]["scale"] == 1
    for component in ("pitch", "bearing"):
        assert math.isclose(toggled["camera"][component], camera_before[component], abs_tol=0.01)
    click("#exaggerateAltitude")

    def set_control(selector, value, event):
        run_js(page, f"{{const control = document.querySelector({json.dumps(selector)});"
                     f"control.value = {json.dumps(value)}; control.dispatchEvent(new Event({json.dumps(event)}, {{bubbles:true}}));}}")

    set_control("#playbackSlider", "333", "input")
    def third_row():
        state = read_map(page)
        return state if state and state["cursor"]["row"] == 3 else None

    cursor = wait_for(app, third_row, "map scrub selecting source row 3")["cursor"]
    assert "Cursor row 3" in window.info_panel.toPlainText()
    def third_readout():
        text = run_js(page, "window.__sloppyDebugMap.triggerRepaint(); document.querySelector('#currentPointReadout').innerText")
        return text if text and "Row 3" in text else None

    readout = wait_for(app, third_readout, "Flight Map marker readout for source row 3")
    set_control("#playbackSpeed", "10", "change")
    wait_for(app, lambda: read_map(page)["playback"]["speed"] == 10, "10x playback speed")
    click("#playPauseButton")
    wait_for(app, lambda: not window.gps_playback_playing and window.selected_index == 5, "playback stopping at the final sample")
    final_row = window.selected_index + 1

    camera("top")
    click('[data-measure="toggle"]')
    ground_points = [[-140.25, 0.125], [-140.2496, 0.1254], [-140.2492, 0.1256]]
    run_js(page, f"{json.dumps(ground_points)}.forEach(point => window.__sloppyDebugMap.fire('click',"
                 "{lngLat:new maplibregl.LngLat(...point),originalEvent:{detail:1}}))")
    measurement = read_map(page)["measurement"]
    assert len(measurement["points"]) == 3
    display = run_js(page, "document.querySelector('#measurementControls output').textContent")
    click('[data-measure="undo"]')
    assert len(read_map(page)["measurement"]["points"]) == 2
    click('[data-measure="clear"]')
    assert not read_map(page)["measurement"]["points"]

    before = read_map(page)
    window.gps_basemap_combo.setCurrentIndex(1)
    window.gps_imagery_opacity_slider.setValue(45)
    after = wait_for(app, lambda: (state if (state := read_map(page))["basemap"] != before["basemap"] else None), "new basemap")
    assert before["camera"] == after["camera"] and before["cursor"] == after["cursor"]

    window.tabs.setCurrentWidget(window.telemetry_tab)
    window.set_telemetry_visible_x_range(1.5, 4.5)
    window.tabs.setCurrentWidget(window.gps_tab)

    def scoped():
        state = read_map(page)
        if state and state["ready"]:
            payload = state["playback"]
            if payload["scopeStartSeconds"] == 1.5 and payload["scopeEndSeconds"] == 4.5:
                return payload
        return None

    scope = wait_for(app, scoped, "Flight Map adopting the chart's 1.5–4.5 s range")
    return {
        "points": initial["points"], "segments": initial["segments"], "webgl_path_ready": initial["webglPathReady"],
        "initial_camera": initial["cameraMode"], "initial_playback_speed": initial["playback"]["speed"],
        "cameras": cameras, "exaggerated_altitude": initial["altitude"], "true_altitude": toggled["altitude"],
        "cursor": cursor, "readout": readout, "final_row": final_row,
        "measurement": {"input": ground_points, "meters": measurement["meters"], "display": display},
        "basemap_switch": {"before": before["basemap"]["provider"], "after": after["basemap"]["provider"]},
        "chart_scope": [scope["scopeStartSeconds"], scope["scopeEndSeconds"]],
    }


def check(scratch, fixtures, with_map):
    from PyQt6.QtCore import QCoreApplication, QEvent, Qt
    from PyQt6.QtWidgets import QApplication, QFileDialog
    from sloppy_log_explorer import qt_plot
    from sloppy_log_explorer.analysis import cursor_values
    from sloppy_log_explorer.main_window import MainWindow
    from sloppy_log_explorer.models import GpsGradientOptions
    from sloppy_log_explorer.parser import load_log
    from sloppy_log_explorer.plotting import build_gps_map_payload, build_telemetry_figure

    app = QApplication(["sloppy-m2-reference"])
    # Offscreen Qt avoids a local visible window. The reference deliberately
    # chooses a text fallback there, so opt into the actual WebEngine map here.
    if with_map:
        from PyQt6.QtWebEngineCore import QWebEngineProfile, QWebEngineUrlRequestInterceptor

        class BlockExternalTiles(QWebEngineUrlRequestInterceptor):
            def interceptRequest(self, info):
                if info.requestUrl().scheme() in {"http", "https"}:
                    info.block(True)

        interceptor = BlockExternalTiles()
        profile = QWebEngineProfile(app)
        profile.setUrlRequestInterceptor(interceptor)
        qt_plot._persistent_web_profile = lambda: profile
        qt_plot._use_web_engine = lambda: True
    library, _ = fixtures.build(scratch / "inputs")
    window = MainWindow()
    window.show()
    window.start_reception_scan = lambda *_: None  # Site indexing belongs to milestone 3.
    try:
        return check_window(window, app, fixtures, library, with_map, QFileDialog, Qt, cursor_values,
                            build_telemetry_figure, build_gps_map_payload, load_log, GpsGradientOptions)
    finally:
        window.close()
        window.deleteLater()
        QCoreApplication.sendPostedEvents(None, QEvent.Type.DeferredDelete)
        app.processEvents()


def check_window(window, app, fixtures, library, with_map, QFileDialog, Qt, cursor_values,
                 build_telemetry_figure, build_gps_map_payload, load_log, GpsGradientOptions):
    def inventory():
        tree = window.library_tree
        groups = [tree.topLevelItem(index) for index in range(tree.topLevelItemCount())]
        return [{"aircraft": group.text(0), "count": int(group.text(1)), "expanded": group.isExpanded(),
                 "first_files": [group.child(index).text(0) for index in range(min(group.childCount(), 4))]}
                for group in groups]

    with patch.object(QFileDialog, "getExistingDirectory", return_value=str(library)):
        start = time.perf_counter()
        window.open_library_dialog()
        elapsed = (time.perf_counter() - start) * 1000
    initial_sort = [window.library_tree.headerItem().text(window.library_sort_column), window.library_sort_order.name]
    initial_inventory = inventory()
    window.library_tree.header().sectionClicked.emit(0)
    model_inventory = inventory()
    primary_group = window.library_tree.topLevelItem(0)
    primary_group.setExpanded(True)
    primary_item = next(primary_group.child(index) for index in range(primary_group.childCount())
                        if primary_group.child(index).text(0) == fixtures.PRIMARY.name)
    window.library_tree.itemActivated.emit(primary_item, 0)
    assert window.current_log.info.path.name == fixtures.PRIMARY.name

    compare_default = {"enabled": window.compare_toggle.isChecked(), "alignment": window.telemetry_time_combo.currentText()}
    with patch.object(QFileDialog, "getOpenFileName", return_value=(str(library / fixtures.COMPARISON), "")):
        window.open_compare_dialog()
    assert window.compare_toggle.isChecked()
    columns = ["Voltage(V)", "Current(A)", "RSSI(dB)", "Primary Only"]
    for index in range(window.column_table.rowCount()):
        item = window.column_table.item(index, 0)
        checked = item.data(Qt.ItemDataRole.UserRole) in columns
        item.setCheckState(Qt.CheckState.Checked if checked else Qt.CheckState.Unchecked)

    def clean(value):
        return float(value) if value is not None and math.isfinite(value) else None

    comparisons = {}
    for mode in ("Absolute", "Relative"):
        window.telemetry_time_combo.setCurrentText(mode)
        readings = {}
        for row in (1, 3, 4, 5, 6):
            window.set_selected_index(row - 1)
            values = cursor_values(window.current_log, window.selected_index, columns, window.compare_log,
                                   time_mode=window.telemetry_time_mode)
            assert f"Cursor row {row}" in window.info_panel.toPlainText()
            readings[str(row)] = {value.column: [clean(value.value), clean(value.compare_value), clean(value.delta)]
                                  for value in values}
        figure = build_telemetry_figure(window.current_log, columns, window.compare_log, selected_index=2,
                                        time_mode=window.telemetry_time_mode)
        comparisons[mode] = {"readings": readings, "trace_names": [trace.name for trace in figure.data]}
    window.compare_toggle.setChecked(False)

    defaults = {
        "color": window.gps_color_combo.currentText(), "auto_range": window.gps_auto_range_check.isChecked(),
        "reverse": window.gps_reverse_check.isChecked(), "midpoint": window.gps_midpoint_check.isChecked(),
        "marker_values": [combo.currentText() for combo in window.gps_marker_value_combos],
        "basemap": window.gps_basemap_combo.currentText(), "opacity": window.gps_imagery_opacity_slider.value(),
    }
    payload = build_gps_map_payload(window.current_log, GpsGradientOptions(color_column="RSSI(dB)"))
    feet_payload = build_gps_map_payload(load_log(fixtures.FIXTURES / "feet-altitude.csv"))
    no_gps = build_gps_map_payload(load_log(library / fixtures.NO_GPS))
    window.set_selected_index(0)
    return {
        "library": {"initial_sort": initial_sort, "initial": initial_inventory, "model_sort": model_inventory,
                    "total": len(window.library_logs), "open_to_list_ms_single_run": round(elapsed, 2)},
        "compare": {"default": compare_default, **comparisons},
        "map": {"default": defaults, "points": payload["points"], "timeline": payload["timeline"],
                "legend": payload["legend"], "altitude": payload["altitudeStats"],
                "altitude_scale": payload["altitudeScale"], "altitude_floor": payload["altitudeFloorMeters"],
                "feet": {"label": feet_payload["altitudeLabel"], "points": [point["alt"] for point in feet_payload["points"]],
                         "base_meters": feet_payload["altitudeStats"]["baseMeters"],
                         "exaggerated10ft_rise_render_meters": 10 * feet_payload["altitudeScale"]},
                "no_gps": no_gps["message"], "runtime": measure_map(app, window) if with_map else None},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="A SloppyLogExplorer checkout containing the pinned revision")
    parser.add_argument("--skip-webengine", action="store_true", help="Capture only Qt controls and map inputs")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    reference = args.reference.resolve()
    tree = subprocess.check_output(["git", "-C", str(reference), "rev-parse", f"{PIN}^{{tree}}"], text=True).strip()
    with tempfile.TemporaryDirectory(prefix="sloppy-m2-", ignore_cleanup_errors=True) as folder:
        scratch = Path(folder)
        archive = scratch / "reference.zip"
        subprocess.run(["git", "-C", str(reference), "archive", "--format=zip", f"--output={archive}", PIN,
                        "sloppy_log_explorer"], check=True)
        with ZipFile(archive) as source:
            source.extractall(scratch / "source")
        sys.path.insert(0, str(scratch / "source"))
        sys.dont_write_bytecode = True
        os.environ["APPDATA"] = str(scratch / "state")
        os.environ["LOCALAPPDATA"] = str(scratch / "state")
        os.environ["QT_QPA_PLATFORM"] = "offscreen"
        os.environ["QTWEBENGINE_CHROMIUM_FLAGS"] = (
            "--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --disable-gpu-compositing"
        )
        results = check(scratch, fixture_builder(), not args.skip_webengine)
    args.output.write_text(json.dumps({"revision": PIN, "tree": tree, **results}, indent=2, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
