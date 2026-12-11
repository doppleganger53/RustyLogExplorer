"""Exercise the pinned Sloppy MainWindow on its regular visible Windows Qt path."""

from __future__ import annotations

from ctypes import byref, c_uint64, windll
from datetime import date
import json
import os
from pathlib import Path
import shutil
import sys
from time import perf_counter, perf_counter_ns
from unittest.mock import patch

from PyQt6.QtCore import PYQT_VERSION_STR, QDate, QEventLoop, QTimer, qVersion
from PyQt6.QtWebEngineCore import QWebEngineProfile, QWebEngineScript, QWebEngineUrlRequestInterceptor
from PyQt6.QtWidgets import QApplication


VIEWPORT = (1100, 700)


def run_js(page, source):
    loop = QEventLoop()
    value = []
    page.runJavaScript(source, lambda result: (value.append(result), loop.quit()))
    QTimer.singleShot(1500, loop.quit)
    loop.exec()
    return value[0] if value else None


def epoch_ms():
    # Python 3.12's Windows wall clock can advance in system timer increments.
    timestamp = c_uint64()
    windll.kernel32.GetSystemTimePreciseAsFileTime(byref(timestamp))
    return (timestamp.value - 116_444_736_000_000_000) / 10_000


def exercise(source, fixture, trial, output, tile_port, screenshots):
    sys.path.insert(0, str(source))
    from sloppy_log_explorer import reception
    from sloppy_log_explorer.map_basemaps import build_basemap_config
    from sloppy_log_explorer.main_window import MainWindow
    from sloppy_log_explorer.qt_plot import _persistent_web_profile

    manifest = json.loads((fixture / 'manifest.json').read_text(encoding='utf-8'))
    library = fixture / manifest['library']
    state = trial / 'roaming'
    database = state / 'SloppyLogExplorer' / 'state.sqlite3'
    database.parent.mkdir(parents=True)
    shutil.copyfile(fixture / manifest['legacy'], database)
    os.environ.update(APPDATA=str(state), LOCALAPPDATA=str(trial / 'local'))

    tile_requests = []

    class BlockExternalTiles(QWebEngineUrlRequestInterceptor):
        def interceptRequest(self, info):
            url = info.requestUrl()
            if url.scheme() not in {'http', 'https'}:
                return
            if (url.host(), url.port()) == ('127.0.0.1', tile_port):
                tile_requests.append(url.path())
            else:
                info.block(True)

    app = QApplication(['sloppy-heatmap-benchmark'])
    app.setApplicationName('Sloppy Log Explorer')
    app.setOrganizationName('SloppyLogExplorer')
    assert app.platformName() == 'windows', app.platformName()
    profile = _persistent_web_profile()
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.NoCache)
    intercept = BlockExternalTiles(profile)
    profile.setUrlRequestInterceptor(intercept)
    window = MainWindow()
    window.tabs.setCurrentWidget(window.reception_tab)
    window.reception_view._view.setFixedSize(*VIEWPORT)
    window.show()
    window.raise_()
    window.activateWindow()
    page = window.reception_view._page
    paint_script = Path(__file__).with_name('heatmap-paint.js').read_text(encoding='utf-8')

    def js(expression):
        return run_js(page, expression)

    def wait(predicate, name):
        deadline = perf_counter() + 20
        while perf_counter() < deadline:
            if value := predicate():
                return value
            # Keep the Qt GUI thread processing worker signals and WebEngine messages between probes.
            loop = QEventLoop()
            QTimer.singleShot(20, loop.quit)
            loop.exec()
        raise AssertionError(f'Timed out waiting for {name}')

    def select(control, value):
        index = control.findData(value)
        assert index >= 0, (control.currentText(), value)
        control.setCurrentIndex(index)
        assert control.currentData() == value

    def settle_renderer(ms):
        assert js(f"(window.benchmarkGroundSettled = false, setTimeout(() => {{"
                  f"requestAnimationFrame(() => requestAnimationFrame(() => window.benchmarkGroundSettled = true));"
                  f"}}, {ms}), true)")
        wait(lambda: js('window.benchmarkGroundSettled'), 'settled ground renderer')

    def clock_offset():
        samples = []
        for _ in range(7):
            before = epoch_ms()
            browser = js('performance.timeOrigin + performance.now()')
            after = epoch_ms()
            assert browser is not None and after >= before
            samples.append((after - before, browser - (before + after) / 2))
        round_trip, offset = min(samples)
        assert round_trip < 20, f'Qt/browser clock calibration round trip: {round_trip:.3f} ms'
        return offset, round_trip / 2

    def paint_result():
        status = js('window.heatmapBenchmark?.status()') or {}
        assert not status.get('error'), status
        return status.get('result')

    query_runs = []
    original_build = reception.build_reception_heatmap

    def observe_query(*args, **kwargs):
        if kwargs.get('height_source') != 'gps':
            return original_build(*args, **kwargs)
        started = perf_counter_ns()
        result = original_build(*args, **kwargs)
        query_runs.append((perf_counter_ns() - started) / 1_000_000)
        return result

    deliveries = []
    original_delivery = window.reception_view.set_volume_data

    def observe_delivery(payload):
        deliveries.append(epoch_ms())
        return original_delivery(payload)

    def generate_ground(site):
        assert window.reception_generate_button.isVisible() and window.reception_generate_button.isEnabled()
        assert not (window._reception_map_payload or {}).get('cells'), 'Expected no previous ground result'
        center = (site['center_latitude'], site['center_longitude'])
        script = QWebEngineScript()
        script.setName('First Combined ground draw')
        script.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentCreation)
        script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
        script.setSourceCode(paint_script + '\nwindow.heatmapBenchmark.armGround(' + json.dumps(center[::-1]) + ');')
        page.scripts().insert(script)
        prior_tiles = len(tile_requests)
        try:
            start = epoch_ms()
            window.reception_generate_button.click()
            result = wait(paint_result, 'painted and pickable Qt Combined ground heatmap')
        finally:
            page.scripts().remove(script)
        raster_requests = len(tile_requests) - prior_tiles
        offset, uncertainty = clock_offset()
        payload = window._reception_map_payload
        cells = [
            [*reception.reception_cell_key(cell['latitude'], cell['longitude'], center, payload['cell_size_m']),
             cell['value'], cell['sample_count'], cell['flight_count']]
            for cell in payload['cells']
        ]
        return {
            'drawMs': result['drawEpoch'] - offset - start,
            'paintAndPickMs': result['epoch'] - offset - start,
            'clockUncertaintyMs': uncertainty, 'pick': result['pick'], 'camera': result['camera'],
            'cells': cells, 'recordings': [payload['logs_used'], payload['logs_considered']],
            'renderSettings': result['renderSettings'], 'rasterRequests': raster_requests,
            'rasterRequestsBeforeGenerate': prior_tiles,
        }

    def transition(phase, fresh):
        offset, uncertainty = clock_offset()
        assert js('window.heatmapBenchmark.arm(8)')
        prior_queries = len(query_runs)
        assert window.reception_display_combo.isEnabled()
        assert window.reception_display_combo.currentData() == '2d'
        assert (('combined', 'gps') in window._reception_volume_cache) is (not fresh)
        index = window.reception_display_combo.findData('3d')
        prior_tiles = len(tile_requests)
        start = epoch_ms()
        window.reception_display_combo.setCurrentIndex(index)
        result = wait(paint_result, f'{phase} painted and pickable Qt 3D overlay')
        raster_requests = len(tile_requests) - prior_tiles
        assert len(query_runs) - prior_queries == int(fresh), 'Qt 3D cache behavior'
        if screenshots:
            # The widget pixmap can still show the prior compositor frame when the browser reports a hit.
            settle_renderer(250)
            assert window.reception_view._view.grab().save(str(output / f'sloppy-{phase}.png'))
        picks = js('window.heatmapBenchmark.visiblePicks()')
        return {
            'drawMs': result['drawEpoch'] - offset - start,
            'paintAndPickMs': result['epoch'] - offset - start,
            'resultDeliveredMs': deliveries[-1] - start if fresh else None,
            'workerQueryMs': query_runs[-1] if fresh else None,
            'clockUncertaintyMs': uncertainty,
            'queryCount': len(query_runs), 'reused': not fresh,
            'cubes': result['cubes'], 'camera': result['camera'], 'pick': result['picked'], 'visiblePicks': picks,
            'rasterRequests': raster_requests,
            'renderSettings': js('window.heatmapBenchmark.settings()'),
        }

    tile_url = 'http://127.0.0.1:' + str(tile_port) + '/sloppy/{z}/{x}/{y}.png'
    def config(payload=None):
        basemap = build_basemap_config(payload)
        for source in basemap['sources'].values():
            source['tiles'] = [tile_url]
        return basemap

    try:
        with patch('sloppy_log_explorer.reception_map_renderer.build_basemap_config', side_effect=config), \
             patch.object(reception, 'build_reception_heatmap', side_effect=observe_query), \
             patch.object(window.reception_view, 'set_volume_data', side_effect=observe_delivery):
            window.load_library(library)
            wait(lambda: window._reception_scan_task is None and len(window.reception_sites) == 2, 'Qt site index')
            window.start_reception_scan()
            wait(lambda: window._reception_scan_task is None, 'warm Qt site index')
            scan = window.reception_scan_status.text()
            assert '0 read, 135 cached' in scan, scan
            site = next(site for site in window.reception_sites if site['name'] == manifest['site']['name'])
            select(window.reception_site_combo, site['id'])
            select(window.reception_mode_combo, 'combined')
            select(window.reception_basemap_combo, 'osm')
            select(window.reception_grid_combo, 5)
            from_date, to_date = date(2025, 5, 12), date(2026, 10, 1)
            window.reception_date_from.setDate(QDate(from_date.year, from_date.month, from_date.day))
            window.reception_date_to.setDate(QDate(to_date.year, to_date.month, to_date.day))
            select(window.reception_channel_combo, manifest['channel'])
            select(window.reception_height_combo, 'gps')
            assert window._reception_date_bounds() == (from_date, to_date)
            assert not window.reception_normalize_check.isChecked()
            ground_timing = generate_ground(site)
            ground = wait(lambda: window.reception_view.ready and js(
                'window.sloppyReceptionMap.getState().ready && window.sloppyReceptionMap.getState()'
            ), 'painted Qt Combined ground heatmap')
            assert ground['displayMode'] == '2d' and ground['renderedCellCount'] > 0
            # The pinned renderer has deferred viewport refreshes at 250 and 900 ms.
            settle_renderer(1100)
            fresh = transition('fresh', True)
            select(window.reception_display_combo, '2d')
            wait(lambda: js("window.sloppyReceptionMap.getState().displayMode === '2d' && "
                            "window.sloppyReceptionMap.getState().ready"), 'painted Qt return to ground')
            settle_renderer(250)
            reused = transition('reused', False)
            outer = window.frameGeometry()
            return {'python': sys.version, 'qt': qVersion(), 'pyQt': PYQT_VERSION_STR,
                    'platform': app.platformName(), 'warmIndex': scan, 'groundCount': ground['cellCount'],
                    'outerWindow': {'width': outer.width(), 'height': outer.height(), 'source': 'Qt frame geometry'},
                    'ground': ground_timing, 'fresh': fresh, 'reused': reused}
    finally:
        window.close()
        app.processEvents()


if __name__ == '__main__':
    assert sys.platform == 'win32' and os.environ.get('GITHUB_ACTIONS') == 'true' \
        and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
    source, fixture, trial, output, port, screenshots = sys.argv[1:]
    evidence = exercise(Path(source), Path(fixture), Path(trial), Path(output), int(port), screenshots == 'true')
    (Path(output) / (Path(trial).name + '-sloppy.json')).write_text(
        json.dumps(evidence, indent=2, allow_nan=False) + '\n', encoding='utf-8',
    )
