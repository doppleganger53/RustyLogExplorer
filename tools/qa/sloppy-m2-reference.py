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
MAP_VIEWPORT = (1028, 445)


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


def capture_map_projection(app, page, view, points, bearing, screenshot):
    # The pinned renderer queues viewport refreshes up to 1000 ms after map
    # initialization. Let those finish before observing the explicit 3D fit.
    deadline = time.monotonic() + 1.1
    while time.monotonic() < deadline:
        app.processEvents()
        time.sleep(0.03)

    run_js(page, """(() => {
        const map = window.__sloppyDebugMap;
        const context = document.querySelector('#flightCanvas').getContext('2d');
        const originalArc = context.arc;
        const originalClear = context.clearRect;
        context.clearRect = function (...args) {
            window.qaAccentVertices = [];
            return originalClear.call(this, ...args);
        };
        for (const method of ['moveTo', 'lineTo']) {
            const original = context[method];
            context[method] = function (x, y) {
                if (this.lineWidth === 4) window.qaAccentVertices?.push([x, y]);
                return original.call(this, x, y);
            };
        }
        context.arc = function (x, y, radius, ...rest) {
            if (radius === 9) window.qaMarkerCenter = [x, y];
            return originalArc.call(this, x, y, radius, ...rest);
        };
        map.addLayer({
            id: 'qa-projection-observer', type: 'custom', renderingMode: '3d',
            render(_gl, args) {
                window.qaProjectionMatrices = {
                    reference: Array.from(args.modelViewProjectionMatrix),
                    physical: Array.from(args.defaultProjectionData.mainMatrix),
                };
            },
        });
        window.sloppyGpsMap.setCameraMode('orbit', {animate:false,fit:true});
        window.sloppyGpsMap.refresh({fit:false});
    })()""")

    state_script = """((points, bearing) => {
        const map = window.__sloppyDebugMap, state = window.sloppyGpsMap.getState();
        const matrices = window.qaProjectionMatrices, marker = window.qaMarkerCenter, accent = window.qaAccentVertices;
        const readout = document.querySelector('#currentPointReadout');
        if (!matrices || !marker || !accent?.length || map.isMoving() || Math.abs(map.getBearing() - bearing) > 0.01 ||
            readout.hidden || !readout.innerText.includes('Row 3')) return null;
        const viewport = [map.getCanvas().clientWidth, map.getCanvas().clientHeight];
        const zoom = map.getZoom(), pitch = map.getPitch(), pixelsPerMeter =
            Math.max(0.12, Math.min(2, 2 ** (zoom - 17) * 0.55)) * Math.max(0.25, Math.sin(pitch * Math.PI / 180));
        function project(matrix, coordinate, altitude) {
            const {x, y, z} = maplibregl.MercatorCoordinate.fromLngLat(coordinate, altitude);
            const w = matrix[3]*x + matrix[7]*y + matrix[11]*z + matrix[15];
            return [viewport[0]*(1+(matrix[0]*x+matrix[4]*y+matrix[8]*z+matrix[12])/w)/2,
                viewport[1]*(1-(matrix[1]*x+matrix[5]*y+matrix[9]*z+matrix[13])/w)/2];
        }
        const positions = points.map(point => {
            const coordinate = [point.lon, point.lat], {x, y} = map.project(coordinate);
            const altitude = (point.alt - state.altitude.baseMeters) * state.altitude.scale + state.altitude.floorMeters;
            return {row:point.row, ground:[x,y], visiblePath:[x,y-altitude*pixelsPerMeter],
                referenceMatrix:project(matrices.reference,coordinate,altitude),
                physicalMatrix:project(matrices.physical,coordinate,altitude)};
        });
        const box = readout.getBoundingClientRect();
        const bounds = (vertices) => {
            const xs = vertices.map(([x]) => x), ys = vertices.map(([,y]) => y);
            return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        };
        return {viewport, center:map.getCenter().toArray(), zoom, pitch, bearing:map.getBearing(),
            scale:state.altitude.scale, marker, row3:positions.find(point => point.row === 3), accentVertices:accent.length,
            bounds:{visiblePath:bounds(accent), referenceMatrix:bounds(positions.map(point => point.referenceMatrix)),
                physicalMatrix:bounds(positions.map(point => point.physicalMatrix))},
            readout:{text:readout.innerText, box:[box.x,box.y,box.width,box.height]}};
    })"""
    result = wait_for(app, lambda: run_js(page, f"{state_script}({json.dumps(points)},{bearing})"),
                      "settled 3D camera, recorded cursor and projection")
    assert result["viewport"] == list(MAP_VIEWPORT)
    assert result["accentVertices"] == 2 * (len(points) - 1)
    assert math.dist(result["marker"], result["row3"]["visiblePath"]) < 0.5
    if screenshot:
        assert view.grab().save(str(screenshot)), "Could not write the reference viewport screenshot"
    return result


def measure_map(app, window, points, screenshot):
    def ready():
        state = read_map(page)
        return state if state and state["ready"] and state["cursor"]["values"] == 3 else None

    window.gps_view._view.setFixedSize(*MAP_VIEWPORT)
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
    presentation = capture_map_projection(app, page, window.gps_view._view, points, cameras["orbit"]["bearing"], screenshot)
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
        "settled_presentation": presentation,
    }


def check(scratch, fixtures, with_map, screenshot):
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
        return check_window(window, app, fixtures, library, with_map, screenshot, QFileDialog, Qt, cursor_values,
                            build_telemetry_figure, build_gps_map_payload, load_log, GpsGradientOptions)
    finally:
        window.close()
        window.deleteLater()
        QCoreApplication.sendPostedEvents(None, QEvent.Type.DeferredDelete)
        app.processEvents()


def check_window(window, app, fixtures, library, with_map, screenshot, QFileDialog, Qt, cursor_values,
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
                "no_gps": no_gps["message"], "runtime": measure_map(app, window, payload["points"], screenshot) if with_map else None},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="A SloppyLogExplorer checkout containing the pinned revision")
    parser.add_argument("--skip-webengine", action="store_true", help="Capture only Qt controls and map inputs")
    parser.add_argument("--screenshot", type=Path, help="Optional settled reference Flight Map screenshot")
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
        results = check(scratch, fixture_builder(), not args.skip_webengine, args.screenshot)
    args.output.write_text(json.dumps({"revision": PIN, "tree": tree, **results}, indent=2, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
