"""Capture pinned SloppyLogExplorer results on the same generated library used by Rusty."""

from __future__ import annotations

import argparse
from collections import Counter
from datetime import date
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import perf_counter
from unittest.mock import patch
from zipfile import ZipFile


PIN = "ba1659f4bf4568e3ec1cee118451005618ed55dc"
VIEWPORT = (1100, 700)
RUNS = 3


def load_helper(name):
    path = Path(__file__).with_name(f"{name}.py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def milliseconds(start):
    return round((perf_counter() - start) * 1000, 3)


def source_identity(record, library):
    return Path(record.file_path).relative_to(library).as_posix().casefold()



def library_fingerprints(library):
    return {path.relative_to(library): sha256(path.read_bytes()).digest()
            for path in library.rglob("*") if path.is_file()}


def scan(store, library):
    from sloppy_log_explorer.library import scan_library
    from sloppy_log_explorer.reception import refresh_reception_index

    started = perf_counter()
    logs = scan_library(library)
    list_ms = milliseconds(started)
    cached = store.list_reception_records(library)
    result = refresh_reception_index(logs, cached, library)
    store.upsert_reception_records(library, result.records)
    removed = store.remove_missing_reception_records(library, (row.file_path for row in result.records))
    store.apply_reception_clusters(library, result.clusters)
    site_index_ms = milliseconds(started)
    sites = []
    for site in store.list_flying_sites(library):
        sites.append({
            "id": site["id"],
            "name": site["name"],
            "notes": site["notes"],
            "center": [site["center_latitude"], site["center_longitude"]],
            "origin": [site["grid_latitude"], site["grid_longitude"]],
            "recordings": [Path(row["file_path"]).relative_to(library).as_posix()
                           for row in store.list_flying_site_records(site["id"])],
        })
    relevant = {
        source_identity(record, library): {
            "date": record.flight_date.isoformat(), "inferred": record.date_inferred, "status": record.status,
        }
        for record in result.records if "batch/" not in source_identity(record, library)
    }
    return {"libraryMs": list_ms, "siteIndexMs": site_index_ms, "libraryCount": len(logs),
            "scanned": result.scanned_count, "cached": result.cached_count, "removed": removed,
            "errors": result.error_count, "statuses": dict(Counter(row.status for row in result.records)),
            "sources": relevant, "sites": sites}


def main_site(scan_result, fixture):
    return min(scan_result["sites"], key=lambda s: abs(s["center"][0] - fixture.ORIGIN[0]))


def summarize_ground(data, origin):
    from sloppy_log_explorer.reception import reception_cell_key

    return {
        "cells": [
            [*reception_cell_key(cell["latitude"], cell["longitude"], origin, data["cell_size_m"]),
             cell["value"], cell["sample_count"], cell["flight_count"]]
            for cell in data["cells"]
        ],
        "labels": {key: data[key] for key in ("telemetry_column", "telemetry_unit")},
        "counts": {key: data[key] for key in (
            "logs_considered", "logs_used", "missing_channel_count", "missing_reference_count",
            "invalid_reference_sample_count", "clamped_reference_sample_count",
        )},
    }


def observe_data(store, library, site, fixture):
    from sloppy_log_explorer.history_sources import build_history_cubes, build_site_history
    from sloppy_log_explorer.reception import build_reception_heatmap

    records = store.list_flying_site_records(site["id"])
    center, origin = tuple(site["center"]), tuple(site["origin"])
    same_day = [row for row in records if row["flight_date"] == date(2026, 1, 1).isoformat()]
    altitude = [row for row in records if row["flight_date"] in {"2026-02-01", "2026-02-02"}]
    normalization = {"reference_column": fixture.REFERENCE}
    cases = {
        "weighted5": (same_day, 5, {}),
        "weighted2": (same_day, 2, {}),
        "altitude5": (altitude, 5, {}),
        "altitude2": (altitude, 2, {}),
        "ratio5": (same_day, 5, {**normalization, "normalization_mode": "ratio"}),
        "ratioClamped5": (same_day, 5, {**normalization, "normalization_mode": "ratio", "reference_range": (25, 40)}),
        "difference5": (same_day, 5, {**normalization, "normalization_mode": "difference"}),
        "power5": (same_day, 5, {**normalization, "normalization_mode": "db_power"}),
        "recordedFeet2": (same_day, 2, {"telemetry": "GPS alt(ft)"}),
    }
    combined = {}
    for name, (rows, grid, kwargs) in cases.items():
        telemetry = kwargs.pop("telemetry", fixture.CHANNEL)
        ground = build_reception_heatmap(rows, telemetry, center, grid, **kwargs)
        result = {"ground": summarize_ground(ground, center)}
        for height_source in ("gps", "altitude"):
            volume = build_reception_heatmap(rows, telemetry, center, grid, height_source=height_source, **kwargs)
            result[height_source] = {key: volume[key] for key in ("cubes", "origin", "coverage")}
        combined[name] = result
    # Return the live calls for timed trials before the result is replaced by a refresh.
    def generate(mode, case=None):
        selected, edge, _ = cases[case] if case else (records, 5, {})
        return build_reception_heatmap(selected, fixture.CHANNEL, center, edge, height_source=mode)

    def snapshot():
        return build_site_history(records, center, grid_origin=origin)

    history = snapshot()
    history["center"] = list(origin)
    history["basemap"] = "offline"
    ids = [row["id"] for row in history["logs"]]
    cubes = {
        f"{size}-{source}": build_history_cubes(records, center, ids, fixture.CHANNEL, size, source, grid_origin=origin)
        for size in (2, 5) for source in ("gps", "altitude")
    }
    return combined, history, cubes, generate


def local_tiles(url, imagery_url):
    from sloppy_log_explorer.map_basemaps import build_basemap_config

    def config(payload=None):
        basemap = build_basemap_config(payload)
        for name, source in basemap["sources"].items():
            source["tiles"] = [url if name == "osm-raster-source" else imagery_url]
        return basemap
    return config


def observe_browser(root, history, volumes, generate, fixture, screenshots):
    from PyQt6.QtCore import QEventLoop, QObject, QPoint, Qt, QTimer, QUrl, QT_VERSION_STR, pyqtSlot
    from PyQt6.QtWebChannel import QWebChannel
    from PyQt6.QtTest import QTest
    from PyQt6.QtGui import QColor, QImage
    from PyQt6.QtWidgets import QApplication
    from PyQt6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile, QWebEngineSettings, QWebEngineUrlRequestInterceptor
    from PyQt6.QtWebEngineWidgets import QWebEngineView
    from sloppy_log_explorer.reception_history_renderer import build_reception_history_html
    from sloppy_log_explorer.reception_map_renderer import build_reception_map_html

    started = perf_counter()
    app = QApplication(["sloppy-m3-reference"])
    profile = QWebEngineProfile(app)
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.NoCache)
    view = QWebEngineView()
    view.resize(*VIEWPORT)
    page = QWebEnginePage(profile, view)
    page.settings().setAttribute(QWebEngineSettings.WebAttribute.LocalContentCanAccessFileUrls, True)
    page.settings().setAttribute(QWebEngineSettings.WebAttribute.LocalContentCanAccessRemoteUrls, True)
    view.setPage(page)
    probe = load_helper("sloppy-m2-reference")

    class BlockExternalTiles(QWebEngineUrlRequestInterceptor):
        def interceptRequest(self, info):
            if info.requestUrl().scheme() in {"http", "https"} and info.requestUrl().host() != "127.0.0.1":
                info.block(True)

    requests, failures = [], []

    class HistoryBridge(QObject):
        @pyqtSlot(int, str)
        def requestVolume(self, generation, request):
            requests.append((generation, json.loads(request)))

        @pyqtSlot(int, str)
        def volumeFailed(self, generation, message):
            failures.append({"generation": generation, "message": message})

    bridge = HistoryBridge(page)
    channel = QWebChannel(page)
    channel.registerObject("receptionBridge", bridge)
    page.setWebChannel(channel)
    interceptor = BlockExternalTiles(profile)
    profile.setUrlRequestInterceptor(interceptor)
    view.show()
    startup_ms = milliseconds(started)
    tile = QImage(256, 256, QImage.Format.Format_RGB32)
    tile.fill(QColor("#4a4d50"))
    tile_path = root / "test-tile.png"
    assert tile.save(str(tile_path))
    imagery_requests = []
    imagery_available = True
    tile_bytes = tile_path.read_bytes()

    class SyntheticTile(BaseHTTPRequestHandler):
        def do_GET(self):
            imagery_requests.append(self.path)
            self.send_response(200 if imagery_available else 503)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Type", "image/png")
            self.send_header("Cache-Control", "public, max-age=3600")
            self.send_header("Access-Control-Expose-Headers", "Date, Age")
            self.end_headers()
            if imagery_available:
                self.wfile.write(tile_bytes)

        def log_message(self, *_):
            pass

    def exercise(port):
        nonlocal imagery_available
        imagery_url = f"http://127.0.0.1:{port}/imagery/{{z}}/{{x}}/{{y}}.png"
        config = local_tiles(tile_path.as_uri(), imagery_url)
        combined_module = "sloppy_log_explorer.reception_map_renderer.build_basemap_config"
        history_module = "sloppy_log_explorer.reception_history_renderer.build_basemap_config"

        def js(script):
            return probe.run_js(page, script)

        def wait(script, description):
            return probe.wait_for(app, lambda: js(script), description)

        def screenshot(name):
            if screenshots is None:
                return
            loop = QEventLoop()
            QTimer.singleShot(200, loop.quit)
            loop.exec()
            app.processEvents()
            assert view.grab().save(str(screenshots / f"sloppy-{name}.png")), f"Could not write {name}"

        def open_document(name, html):
            path = root / name
            path.write_text(html, encoding="utf-8")
            view.setUrl(QUrl.fromLocalFile(str(path)))
            return wait(f"location.href === {json.dumps(path.as_uri())} && "
                        "window.sloppyReceptionMap?.getState().ready && window.sloppyReceptionMap.getState()",
                        f"{name} ready")

        generation = {"2d": [], "3d": []}
        browser = {"qt": QT_VERSION_STR, "platform": app.platformName(), "startupMs": startup_ms, "viewport": VIEWPORT}
        ground = volume = None
        with patch(combined_module, side_effect=config):
            for trial in range(RUNS):
                start = perf_counter()
                ground = generate(None)
                query_ms = milliseconds(start)
                open_document(f"combined-{trial}.html", build_reception_map_html(ground))
                generation["2d"].append({"queryMs": query_ms, "readyMs": milliseconds(start),
                                         "occupied": len(ground["cells"])})
                start = perf_counter()
                volume = generate("gps")
                query_ms = milliseconds(start)
                wait(f"window.sloppyReceptionMap.setVolumeData({json.dumps(volume)})", "Combined volume stage")
                wait("window.sloppyReceptionMap.getState().volume?.ready", "Combined volume ready")
                generation["3d"].append({"queryMs": query_ms, "readyMs": milliseconds(start),
                                         "occupied": len(volume["cubes"]), "cachedVolume": False})
            js("window.sloppyReceptionMap.setDisplayMode('2d')")
            wait("window.sloppyReceptionMap.getState().displayMode === '2d'", "Combined ground restored")
            repeat_started = perf_counter()
            browser["combinedRestored2d"] = js("window.sloppyReceptionMap.getState()")
            browser["volumeResendAccepted"] = js("window.sloppyReceptionMap.setVolumeData(" + json.dumps(volume) + ")")
            repaint = "window.__sloppyReceptionDebugMap.triggerRepaint(); window.sloppyReceptionMap.getState().volume?.ready"
            try:
                probe.wait_for(app, lambda: js(repaint), "Combined volume restored", seconds=4)
                generation["reused3dReadyMs"] = milliseconds(repeat_started)
            except AssertionError:
                generation["reused3dReadyMs"] = None
            browser["volumeRepeat"] = js("window.sloppyReceptionMap.getState()")
        with patch(combined_module, side_effect=config):
            weighted = generate(None, "weighted5")
            browser["combinedWeighted"] = open_document("combined-weighted.html", build_reception_map_html(weighted))
            screenshot("combined-2d")
            if screenshots is not None:
                irregular = generate(None, "altitude2")
                open_document("combined-irregular.html", build_reception_map_html(irregular))
                irregular_volume = generate("gps", "altitude2")
                assert js(f"window.sloppyReceptionMap.setVolumeData({json.dumps(irregular_volume)})")
                js("window.__sloppyReceptionDebugMap.jumpTo({zoom:16})")
                wait("window.sloppyReceptionMap.getState().volume?.ready", "Matched Combined altitude screenshot")
                # Project the center of the same 32–34 m band the package checks.
                cube = next(cube for cube in irregular_volume["cubes"] if cube[2] == 16)
                js(f"""(() => {{
                    const map = window.__sloppyReceptionDebugMap;
                    const layer = map.getLayer('reception-cubes').implementation;
                    const m = layer.matrix, [x, y, z] = {json.dumps(cube)};
                    const local = [2 * x, -2 * y, 2 * (z + .5), 1];
                    const dot = row => local.reduce((sum, component, col) => sum + component * m[col*4+row], 0);
                    const point = {{x: layer.axes.clientWidth * (1 + dot(0)/dot(3)) / 2,
                                    y: layer.axes.clientHeight * (1 - dot(1)/dot(3)) / 2}};
                    map.fire('mousemove', {{point}});
                }})()""")
                screenshot("combined-3d-true-scale")
        with patch(history_module, side_effect=config):
            html = build_reception_history_html(history).replace(
                "<head>", "<head><script>window.sloppyReceptionRenderGeneration = 77;</script>", 1,
            )
            browser["historyDefaults"] = open_document("history.html", html)
        browser["historyControls"] = js("""Object.fromEntries(
            ['grid', 'granularity', 'half-life', 'aircraft', 'link', 'channel'].map(id => [
                id, {value: $(id).value, options: [...$(id).options].map(({value, text}) => [value, text])},
            ]))""")
        # Drive the pinned HTML's controls. Record raw JS model cells alongside the visible state.
        js("$('aircraft').value='Aether Glider'; $('aircraft').onchange()")
        js(f"$('channel').value={json.dumps(fixture.CHANNEL)}; $('channel').onchange()")
        js("$('scrub').value=50; $('scrub').dispatchEvent(new Event('input'))")
        browser["blend"] = js("({position, label: $('frame-label').textContent})")
        js("$('date').value='2026-01-31'; $('date').onchange()")
        point = js("""(() => {
            const rect = mapCanvas.getBoundingClientRect();
            return [rect.left + rect.width / 2 - centerX * scale,
                    rect.top + rect.height / 2 + centerY * scale];
        })()""")
        QTest.mouseClick(view.focusProxy(), Qt.MouseButton.LeftButton, pos=QPoint(*(round(value) for value in point)))
        browser["pin"] = wait("getState().pin", "a ground cell pinned from the canvas")
        browser["pinTrend"] = js("({title: $('trend-title').textContent, points: series.map(s => s.points)})")
        js("$('history').click(); $('half-life').value='30'; $('half-life').onchange()")
        browser["historyCarry"] = js("""(() => {
            const index = prepared.periods.indexOf('2026-01-31');
            const revisit = prepared.frameAt(index).get('0,0');
            const later = prepared.frameAt(prepared.periods.indexOf('2026-09-01')).get('0,0');
            return {revisit, later, position, pin: getState().pin};
        })()""")
        screenshot("history-pinned-january")
        if screenshots is not None:
            js("$('date').value='2026-09-01'; $('date').onchange()")
            screenshot("history-pinned-september")
            js("$('date').value='2026-01-31'; $('date').onchange()")
        browser["volumeCarry"] = js(
            f"(() => {{const cube = model.prepareVolume(selection, prepared, {json.dumps(volumes['5-gps']['logs'])});"
            "return {revisit: cube.frameAt(prepared.periods.indexOf('2026-01-31')).get('0,0,6'),"
            "later: cube.frameAt(prepared.periods.indexOf('2026-09-01')).get('0,0,6')};})()"
        )
        js("$('granularity').value='month'; $('granularity').onchange()")
        browser["monthly"] = js("({periods: prepared.periods, chartPeriods: prepared.chartPeriods, pin: getState().pin})")
        js("$('granularity').value='day'; $('granularity').onchange(); $('history').click()")
        js("$('date').value='2026-10-01'; $('date').onchange()")
        # Supply volume from the reference's real worker output. The packaged app check
        # separately verifies asynchronous request/response behavior.
        browser["emptyHeightPeriod"] = js(
            f"prepared.volume = model.prepareVolume(selection, prepared, {json.dumps(volumes['5-gps']['logs'])});"
            "({count: prepared.volume.frameAt(Math.round(position)).size,"
            "coverage: prepared.volume.coverageAt(Math.round(position)), label: $('frame-label').textContent})"
        )
        js("$('date').value='2026-01-31'; $('date').onchange()")
        browser["history2dBeforeVolume"] = js("getState()")
        browser["historyFit"] = js("""(() => {
            const bounds = mapCanvas.getBoundingClientRect();
            return {
                width: mapCanvas.clientWidth, height: mapCanvas.clientHeight,
                fit: siteViewport(),
                originPixel: [bounds.width / 2 - centerX * scale, bounds.height / 2 + centerY * scale],
            };
        })()""")
        assert js("sloppyReceptionMap.setDisplayMode('3d','gps')")
        render_generation, request = probe.wait_for(app, lambda: requests and requests[-1], "History volume request")
        assert render_generation == 77
        available = volumes[f"{request['cellSize']}-{request['source']}"]["logs"]
        matching = [record for record in available if record["id"] in request["ids"]]
        response = {"requestId": request["requestId"], "source": request["source"], "logs": matching}
        assert js(f"sloppyReceptionMap.setVolumeData({json.dumps(response)})")
        browser["historyVolume"] = wait("(() => {const s = getState(); return s.volume?.ready && s})()",
                                        "History volume ready")
        assert not failures
        screenshot("history-volume")
        browser["historyVolumeRequest"] = request
        browser["offlineSources"] = js("Object.keys(window.__sloppyReceptionDebugMap.getStyle().sources)")
        before_camera = browser["historyVolume"]["volume"]["camera"]
        js("window.__sloppyReceptionDebugMap.jumpTo({pitch:95,bearing:38})")
        browser["historyVolumeRotated"] = js("getState().volume.camera")
        js("sloppyReceptionMap.setBasemap('imagery'); sloppyReceptionMap.setImageryOpacity(.41)")
        browser["imageryOpacity"] = wait(
            "(() => {const map = window.__sloppyReceptionDebugMap;"
            "const id = 'nasa-gibs-raster-base';"
            "return map?.getLayer(id) && map.getPaintProperty(id,'raster-opacity');})()",
            "History imagery opacity",
        )
        js("window.__m3Stats = null; window.__sloppyImageryLoader.stats().then(stats => window.__m3Stats = stats)")
        def cache_stats():
            js("window.__sloppyImageryLoader.stats().then(stats => window.__m3Stats = stats)")
            stats = js("window.__m3Stats")
            return stats if stats and stats["entryCount"] else None

        wait("window.__sloppyReceptionDebugMap?.areTilesLoaded()", "online imagery loads settle")
        try:
            cached = probe.wait_for(app, cache_stats, "synthetic imagery written to IndexedDB", seconds=6)
        except AssertionError as error:
            raise AssertionError((str(error), imagery_requests, js("window.__m3Stats"))) from error
        online_requests = len(imagery_requests)
        assert online_requests >= cached["entryCount"]
        js("sloppyReceptionMap.setBasemap('offline')")
        wait("(() => {const map = window.__sloppyReceptionDebugMap;"
             "return map?.isStyleLoaded() && Object.keys(map.getStyle().sources).length === 0;})()", "offline grid")
        imagery_available = False
        js("sloppyReceptionMap.setBasemap('imagery')")
        loaded = wait("""(() => {
            const map = window.__sloppyReceptionDebugMap;
            const cache = map?.style?.tileManagers?.['nasa-gibs-raster-source'] ??
                          map?.style?.sourceCaches?.['nasa-gibs-raster-source'];
            return cache?.getRenderableIds?.().length;
        })()""", "cached imagery drawn with the provider unavailable")
        assert loaded
        assert len(imagery_requests) == online_requests
        browser["imageryCache"] = {"cachedEntries": cached["entryCount"], "onlineRequests": online_requests,
                                   "offlineRequests": len(imagery_requests) - online_requests}
        js("sloppyReceptionMap.setBasemap('offline')")
        browser["historyOfflineAgain"] = wait("(() => {const s = getState(); return s.volume?.ready && s})()",
                                               "History offline volume after imagery")
        assert browser["historyOfflineAgain"]["volume"]["camera"] != before_camera
        js("$('date').value='2026-10-01'; $('date').onchange()")
        browser["historyVolumeNoHeight"] = js("({state: getState(), message: $('map-message').textContent})")
        assert js("sloppyReceptionMap.setDisplayMode('2d')")
        browser["historyRoundTrip"] = js("getState()")
        js("$('date').value='2026-01-01'; $('date').onchange(); $('play').click()")

        def playback_state(minimum, mode):
            script = ("(() => {const s = getState(); "
                      f"return s.playing && s.position >= {minimum} && s.displayMode === '{mode}' && s;}})()")
            return wait(script, f"History playback advances in {mode}")

        advancing = playback_state(0.2, "2d")
        assert js("sloppyReceptionMap.setDisplayMode('3d','gps')")
        during_volume = playback_state(advancing["position"] + 0.1, "3d")
        assert js("sloppyReceptionMap.setDisplayMode('2d')")
        after_volume = playback_state(during_volume["position"] + 0.1, "2d")
        js("$('play').click()")
        assert not js("getState().playing")
        browser["historyPlayback"] = {"before": advancing["position"], "in3d": during_volume["position"],
                                      "backIn2d": after_volume["position"], "paused": js("getState().position")}
        view.close()
        return generation, browser

    with ThreadingHTTPServer(("127.0.0.1", 0), SyntheticTile) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            return exercise(server.server_port)
        finally:
            server.shutdown()
            worker.join()


def validate_invariants(initial, warm, changed, combined, history, fixture):
    assert len(initial["sites"]) == len(changed["sites"]) == 2
    assert initial["errors"] == 1 and initial["cached"] == 0
    assert warm["scanned"] == 0 and warm["cached"] == initial["scanned"]
    assert changed["removed"] == 1
    def source(ordinal):
        return f"{fixture.ARCHIVE}/member-{ordinal}.log".casefold()
    assert initial["sources"][source(1)]["status"] == "duplicate"
    assert changed["sources"][source(1)]["status"] == "ok"
    assert initial["sources"][source(2)]["date"] == "2026-01-01"
    assert initial["sources"][source(3)]["date"] == "2026-01-12"
    assert changed["sources"][source(3)]["date"] == "2026-01-15"
    saved = main_site(changed, fixture)
    assert saved["id"] == main_site(initial, fixture)["id"]
    assert saved["origin"] == list(fixture.ORIGIN) and saved["name"] == fixture.UPDATED_NAME
    assert saved["notes"] == fixture.UPDATED_NOTES
    assert saved["center"] != main_site(initial, fixture)["center"]
    assert combined["weighted5"]["gps"]["cubes"][0][3:] == [60, 101, 2]
    assert combined["weighted5"]["ground"]["cells"][0][2:] == [55, 102, 2]
    assert {row["dateSource"] for row in history["logs"]} >= {"filename", "mtime", "recorded"}


def run(root, extras, with_browser, screenshots):
    from sloppy_log_explorer.storage import AppStore

    fixture = load_helper("make-m3-fixtures")
    trials = []
    for number in range(RUNS):
        destination = root / f"trial-{number}"
        library, legacy = fixture.build(destination, extras)
        store_path = destination / "sloppy.sqlite3"
        shutil.copyfile(legacy, store_path)
        store = AppStore(store_path)
        try:
            original = library_fingerprints(library)
            initial = scan(store, library)
            warm = scan(store, library)
            site = main_site(initial, fixture)
            assert site["name"] == fixture.SITE_NAME and site["notes"] == fixture.SITE_NOTES
            if number == 0:
                combined, history, volumes, generate = observe_data(store, library, site, fixture)
                if with_browser:
                    generation, browser = observe_browser(destination, history, volumes, generate, fixture, screenshots)
                else:
                    generation, browser = None, None
            assert library_fingerprints(library) == original
            store.update_flying_site(site["id"], fixture.UPDATED_NAME, fixture.UPDATED_NOTES)
            fixture.change(destination)
            changed_files = library_fingerprints(library)
            changed = scan(store, library)
            assert library_fingerprints(library) == changed_files
            validate_invariants(initial, warm, changed, combined, history, fixture)
            trials.append({"initial": initial, "unchanged": warm, "changed": changed})
        finally:
            store.close()
    return {
        "settings": {"extraNoGps": extras, "freshAppStatePerTrial": True, "osCacheFlushed": False,
                     "sourceFileState": "content hashed before initial and changed scans",
                     "tileMode": "local raster, external requests blocked", "referenceMode": "pinned Python source"},
        "host": {"platform": platform.platform(), "processor": platform.processor(), "python": platform.python_version()},
        "scans": trials, "combined": combined, "history": history, "historyVolumes": volumes,
        "generation": generation, "browser": browser,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="Checkout containing the pinned SloppyLogExplorer revision")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--extras", type=int, default=120)
    parser.add_argument("--skip-browser", action="store_true", help="Collect source/aggregation results only")
    parser.add_argument("--screenshots", type=Path, help="Write selected reference map images into this directory")
    args = parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
    tree = subprocess.check_output(["git", "-C", str(args.reference), "rev-parse", PIN + "^{tree}"], text=True).strip()
    with TemporaryDirectory(prefix="sloppy-m3-", ignore_cleanup_errors=True) as folder:
        # Hosted Windows can provide TEMP through an 8.3 user-directory alias.
        root = Path(folder).resolve()
        source_zip = root / "source.zip"
        subprocess.run(["git", "-C", str(args.reference), "archive", "--format=zip", f"--output={source_zip}", PIN,
                        "sloppy_log_explorer"], check=True)
        with ZipFile(source_zip) as source:
            source.extractall(root / "source")
        sys.path.insert(0, str(root / "source"))
        sys.dont_write_bytecode = True
        os.environ.update(APPDATA=str(root / "state"), LOCALAPPDATA=str(root / "state"), QT_QPA_PLATFORM="offscreen")
        os.environ.setdefault("QTWEBENGINE_CHROMIUM_FLAGS",
                              "--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --disable-gpu-compositing")
        result = run(root, args.extras, not args.skip_browser, args.screenshots)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"revision": PIN, "tree": tree, **result}, indent=2, allow_nan=False) + "\n",
                           encoding="utf-8")
