"""Create the shared benchmark library and time pinned Sloppy through its Qt controls."""

from __future__ import annotations

from contextlib import closing
from ctypes import Structure, WinDLL, WinError, byref, get_last_error, sizeof, wintypes
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
from time import perf_counter, time_ns
from unittest.mock import patch


ADDED = "Aether Glider/flight-2026-11-05.csv"


def build(destination, extras):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "site-maps"))
    import fixtures as fixture

    library, _ = fixture.build(destination, extras)
    # Keep a true cache-only refresh. Both controls reattempt unreadable inputs.
    (library / "Backups/Broken.zip").unlink()
    fixture.record(destination, "added.csv", fixture.telemetry("2026-11-05", [fixture.sample(73, east=2)] * 2),
                   fixture.BASE_TIME + 3600)


def rust_index(database, library):
    """Read the committed snapshot for this root without invoking another scan."""
    root = os.path.normcase(str(library.resolve()))
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        rows = list(db.execute("SELECT source_key, summary, site_id FROM site_sources WHERE library_root = ?", (root,)))
        sites = list(db.execute("SELECT id, center_latitude, center_longitude FROM flying_sites "
                                "WHERE library_root = ? AND active = 1", (root,)))
    return {
        "sources": {key.casefold(): json.loads(summary)["status"] for key, summary, _ in rows},
        "sites": [{"id": site, "center": [latitude, longitude],
                   "records": sorted(key.casefold() for key, _, assigned in rows if assigned == site)}
                  for site, latitude, longitude in sites],
    }


def native_geometry(hwnd, requested=None):
    """Measure a native client in physical pixels and optionally size it to the monitor work area."""
    class MonitorInfo(Structure):
        _fields_ = [("size", wintypes.DWORD), ("monitor", wintypes.RECT), ("work", wintypes.RECT),
                    ("flags", wintypes.DWORD)]

    user = WinDLL("user32", use_last_error=True)
    user.SetThreadDpiAwarenessContext.argtypes = [wintypes.HANDLE]
    user.SetThreadDpiAwarenessContext.restype = wintypes.HANDLE
    # Read native coordinates without desktop DPI virtualization.
    if not user.SetThreadDpiAwarenessContext(-4):
        raise WinError(get_last_error())
    user.GetClientRect.argtypes = [wintypes.HWND, wintypes.LPRECT]
    user.GetWindowRect.argtypes = [wintypes.HWND, wintypes.LPRECT]
    user.ClientToScreen.argtypes = [wintypes.HWND, wintypes.LPPOINT]
    for method in (user.GetDpiForWindow, user.IsWindowVisible, user.IsIconic):
        method.argtypes = [wintypes.HWND]
    user.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
    user.MonitorFromWindow.restype = wintypes.HMONITOR
    user.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, wintypes.LPVOID]
    user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, *([wintypes.INT] * 4), wintypes.UINT]

    def run(method, *args):
        if not (value := method(*args)):
            raise WinError(get_last_error())
        return value

    def bounds(rect):
        return [rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top]

    info = MonitorInfo(size=sizeof(MonitorInfo))
    run(user.GetMonitorInfoW, run(user.MonitorFromWindow, hwnd, 2), byref(info))
    frame, client = wintypes.RECT(), wintypes.RECT()
    run(user.GetWindowRect, hwnd, byref(frame))
    run(user.GetClientRect, hwnd, byref(client))
    before = {"frame": bounds(frame), "client": bounds(client)[2:]}
    if requested is not None:
        width, height = requested
        width += before["frame"][2] - before["client"][0]
        height += before["frame"][3] - before["client"][1]
        preserve_order = 0x0004 | 0x0010 | 0x0200  # SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        run(user.SetWindowPos, hwnd, None, info.work.left, info.work.top, width, height, preserve_order)
        run(user.GetWindowRect, hwnd, byref(frame))
        run(user.GetClientRect, hwnd, byref(client))
    origin = wintypes.POINT()
    run(user.ClientToScreen, hwnd, byref(origin))
    return {"before": before, "frame": bounds(frame), "client": bounds(client)[2:],
            "clientOrigin": [origin.x, origin.y],
            "screen": bounds(info.monitor), "workArea": bounds(info.work),
            "dpi": run(user.GetDpiForWindow, hwnd), "visible": bool(user.IsWindowVisible(hwnd)),
            "minimized": bool(user.IsIconic(hwnd))}


def sloppy_leg(source, library, addition, output, width, height):
    # Set app storage before constructing the Qt profile or MainWindow.
    os.environ.update(APPDATA=str(output.parent / "roaming"), LOCALAPPDATA=str(output.parent / "local"))
    sys.path.insert(0, str(source))
    from PyQt6.QtCore import PYQT_VERSION_STR, QEventLoop, QPoint, QTimer, Qt, qVersion
    from PyQt6.QtWebEngineCore import QWebEngineProfile, QWebEngineUrlRequestInterceptor
    from PyQt6.QtWidgets import QApplication, QPushButton
    from sloppy_log_explorer.main_window import MainWindow
    from sloppy_log_explorer.qt_plot import _persistent_web_profile

    class BlockUpstream(QWebEngineUrlRequestInterceptor):
        def interceptRequest(self, info):
            if info.requestUrl().scheme() in {"http", "https"}:
                info.block(True)

    app = QApplication(["sloppy-library-benchmark"])
    app.setApplicationName("Sloppy Log Explorer")
    app.setOrganizationName("SloppyLogExplorer")
    assert app.platformName() == "windows", app.platformName()
    profile = _persistent_web_profile()
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.NoCache)
    interceptor = BlockUpstream(profile)
    profile.setUrlRequestInterceptor(interceptor)
    window = MainWindow()
    window.resize(width, height)
    window.tabs.setCurrentWidget(window.reception_tab)
    window.show()
    window.raise_()
    window.activateWindow()
    app.processEvents()

    def qt_geometry():
        frame = window.frameGeometry()
        screen = window.screen()
        actual = screen.geometry()
        work = screen.availableGeometry()
        origin = window.mapToGlobal(QPoint())
        return {"viewport": [window.width(), window.height(), window.devicePixelRatioF()],
                "client": [window.width(), window.height()],
                "clientOrigin": [origin.x(), origin.y()],
                "frame": [frame.x(), frame.y(), frame.width(), frame.height()],
                "screen": [actual.x(), actual.y(), actual.width(), actual.height()],
                "workArea": [work.x(), work.y(), work.width(), work.height()],
                "minimumSize": [window.minimumWidth(), window.minimumHeight()],
                "minimumSizeHint": [window.minimumSizeHint().width(), window.minimumSizeHint().height()]}

    window.move(window.screen().availableGeometry().topLeft())
    window.resize(width, height)
    app.processEvents()
    geometry = qt_geometry()
    result = {"viewport": geometry["viewport"], "geometry": geometry}
    output.write_text(json.dumps(result), encoding="utf-8")
    tree = window.library_tree
    refresh = window.reception_scan_refresh_button
    open_button, = (button for button in window.findChildren(QPushButton) if button.text() == "Open Library")
    assert tree.isVisible() and refresh.isVisible() and open_button.isVisible()
    assert not tree.topLevelItemCount() and window.library_root is None, "Expected fresh app storage"
    assert geometry["viewport"] == [width, height, 1], result

    def above_taskbar(widget, rect):
        available = window.screen().availableGeometry()
        return (available.contains(widget.mapToGlobal(rect.topLeft()))
                and available.contains(widget.mapToGlobal(rect.bottomRight())))

    assert all(above_taskbar(button, button.rect()) for button in (open_button, refresh)), geometry

    timings = {}
    finish_task = window._reception_task_finished

    def epoch_ms():
        return time_ns() / 1_000_000

    def monotonic_ms():
        return perf_counter() * 1000

    clock_ms = epoch_ms

    def finish_index(kind, task, generation):
        finish_task(kind, task, generation)
        if kind == "scan" and window._reception_scan_task is None and refresh.isEnabled():
            timings["site"] = clock_ms()

    def wait_for_index():
        deadline = perf_counter() + 90
        while "site" not in timings and perf_counter() < deadline:
            loop = QEventLoop()
            QTimer.singleShot(20, loop.quit)
            loop.exec()
        assert "site" in timings, window.reception_scan_status.text()

    def observe(browse_ready):
        assert qt_geometry()["viewport"] == result["viewport"], qt_geometry()
        status = window.reception_scan_status.text()
        match = re.fullmatch(r"Indexed (\d+) entries across (\d+) flying sites\. \d+ with GPS\. "
                             r"(\d+) read, (\d+) cached\..*", status)
        assert match, status
        indexed, site_count, scanned, cached = map(int, match.groups())
        assert window.reception_site_combo.count() == site_count
        assert refresh.isEnabled() and tree.isEnabled()
        groups = {}
        for ordinal in range(tree.topLevelItemCount()):
            item = tree.topLevelItem(ordinal)
            assert not item.isExpanded() and int(item.text(1)) == item.childCount()
            row = tree.visualItemRect(item)
            assert row.isValid() and above_taskbar(tree.viewport(), row), item.text(0)
            groups[item.text(0)] = item.childCount()

        def key(record):
            return Path(record["file_path"]).relative_to(library).as_posix().casefold()

        sources = {key(row): row["status"] for row in window.store.list_reception_records(library)}
        assert len(sources) == indexed
        sites = [{"id": site["id"], "center": [site["center_latitude"], site["center_longitude"]],
                  "records": sorted(key(row) for row in site["records"])} for site in window.reception_sites]
        return {
            "browseMs": browse_ready - timings["started"],
            "siteIndexMs": timings["site"] - timings["started"],
            "groups": groups, "indexed": indexed, "siteCount": site_count, "scanned": scanned, "cached": cached,
            "index": {"sources": sources, "sites": sites}, "siteStatus": status,
        }

    picker = Path(__file__).resolve().parents[1] / "shared" / "native-picker.ps1"
    phases = {}
    try:
        with patch.object(window, "_reception_task_finished", side_effect=finish_index):
            with subprocess.Popen(["powershell.exe", "-NoProfile", "-Sta", "-File", str(picker),
                                   "-ProcessId", str(os.getpid()), "-Selection", str(library), "-MeasureConfirmation"],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as helper:
                open_button.click()
                browse_ready = clock_ms()
                assert window.library_root == library, window.library_root
                wait_for_index()
                native_stdout, native_stderr = helper.communicate(timeout=15)
                assert helper.returncode == 0, (native_stdout, native_stderr)
                marker = re.search(r"^ConfirmMs: (\d+)\s*$", native_stdout, re.MULTILINE)
                assert marker, (native_stdout, native_stderr)
                timings["started"] = int(marker[1])
                phases["initial"] = observe(browse_ready)
            clock_ms = monotonic_ms
            for phase in ("unchanged", "added"):
                if phase == "added":
                    shutil.copy2(addition, library / ADDED)
                timings.clear()
                timings["started"] = clock_ms()
                refresh.click()
                browse_ready = clock_ms()
                wait_for_index()
                phases[phase] = observe(browse_ready)

            group = next(tree.topLevelItem(i) for i in range(tree.topLevelItemCount())
                         if tree.topLevelItem(i).text(0) == "Aether Glider")
            group.setExpanded(True)
            key = Path(group.child(0).data(0, Qt.ItemDataRole.UserRole)).relative_to(library).as_posix()
            assert key == ADDED, key
            return {**result, "controls": [open_button.text(), window.tabs.tabText(window.tabs.currentIndex()), refresh.text()],
                    "engine": {"qt": qVersion(), "pyqt": PYQT_VERSION_STR}, "phases": phases, "addedBrowsePath": key}
    finally:
        window.close()
        app.processEvents()


def main(args):
    mode = args[0]
    if mode == "fixture":
        build(Path(args[1]), int(args[2]))
    elif mode == "rust-index":
        print(json.dumps(rust_index(Path(args[1]), Path(args[2]))))
    elif mode == "rust-window":
        print(json.dumps(native_geometry(int(args[1]), [int(value) for value in args[2:]] or None)))
    elif mode == "sloppy":
        source, library, addition, output = (Path(path).resolve() for path in args[1:5])
        result = sloppy_leg(source, library, addition, output, int(args[5]), int(args[6]))
        output.write_text(json.dumps(result), encoding="utf-8")
    else:
        raise ValueError(f"Unknown library comparison mode: {mode}")


if __name__ == "__main__":
    main(sys.argv[1:])
