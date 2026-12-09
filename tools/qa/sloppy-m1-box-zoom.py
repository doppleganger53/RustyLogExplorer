"""Measure box drags in the pinned Sloppy Plotly renderer in offscreen Qt WebEngine."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from time import monotonic


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="SloppyLogExplorer checkout root")
    args = parser.parse_args()
    reference = args.reference.resolve()
    revision, tree = subprocess.check_output(
        ["git", "-C", str(reference), "rev-parse", "HEAD", "HEAD^{tree}"], text=True
    ).splitlines()
    subprocess.run(["git", "-C", str(reference), "diff", "--quiet", "HEAD", "--", "sloppy_log_explorer"], check=True)
    fixture = Path(__file__).resolve().parents[2] / "fixtures" / "grouping.csv"
    sys.path.insert(0, str(reference))
    sys.dont_write_bytecode = True
    os.environ["QT_QPA_PLATFORM"] = "offscreen"
    if sys.platform == "win32":
        os.environ.setdefault(
            "QTWEBENGINE_CHROMIUM_FLAGS",
            "--use-gl=angle --use-angle=d3d11-warp --ignore-gpu-blocklist --disable-gpu-compositing",
        )
    with tempfile.TemporaryDirectory(prefix="sloppy-box-zoom-") as folder:
        os.environ["APPDATA"] = folder
        os.environ["LOCALAPPDATA"] = folder
        results = measure(fixture, Path(folder))
    print(json.dumps({"revision": revision, "tree": tree, **results}, indent=2))


def measure(fixture, scratch):
    from PyQt6 import sip
    from PyQt6.QtCore import QEventLoop, QTimer, QUrl, qVersion
    from PyQt6.QtWebChannel import QWebChannel
    from PyQt6.QtWebEngineCore import QWebEngineProfile, QWebEnginePage, QWebEngineSettings
    from PyQt6.QtWebEngineWidgets import QWebEngineView
    from PyQt6.QtWidgets import QApplication
    from sloppy_log_explorer.parser import load_log
    from sloppy_log_explorer.plotting import build_telemetry_figure, figure_html
    from sloppy_log_explorer.qt_plot import _PlotBridge
    from plotly import __version__ as plotly_version

    log = load_log(fixture)
    figure = build_telemetry_figure(log, log.parameter_columns, time_mode="relative", interaction_mode="zoom")
    html = scratch / "telemetry.html"
    html.write_text(figure_html(figure, bridge=True), encoding="utf-8")

    app = QApplication(["sloppy-box-zoom"])
    view = QWebEngineView()
    view.resize(1024, 700)
    profile = QWebEngineProfile(app)
    page = QWebEnginePage(profile, view)
    page.settings().setAttribute(QWebEngineSettings.WebAttribute.LocalContentCanAccessFileUrls, True)
    view.setPage(page)
    channel = QWebChannel(page)
    bridge = _PlotBridge()
    channel.registerObject("plotBridge", bridge)
    page.setWebChannel(channel)

    def run_js(source):
        loop = QEventLoop()
        result = []

        def done(value):
            result.append(value)
            loop.quit()

        page.runJavaScript(source, done)
        timer = QTimer()
        timer.setSingleShot(True)
        timer.timeout.connect(loop.quit)
        timer.start(1500)
        loop.exec()
        if not result:
            raise RuntimeError(f"Timed out reading Qt WebEngine: {source[:100]}")
        return result[0]

    def wait_for(probe, message):
        deadline = monotonic() + 10
        while monotonic() < deadline:
            result = probe()
            if result:
                return result
            loop = QEventLoop()
            QTimer.singleShot(40, loop.quit)
            loop.exec()
        raise AssertionError(message)

    def axes():
        return run_js(r"""(() => {
            const layout = document.querySelector('.plotly-graph-div')?._fullLayout;
            if (!layout?.xaxis?.range) return null;
            return Object.fromEntries(Object.keys(layout).filter(key => /^[xy]axis\d*$/.test(key))
                .map(key => [key, layout[key].range]));
        })()""")

    def titles():
        return run_js(r"""(() => {
            const layout = document.querySelector('.plotly-graph-div')._fullLayout;
            return Object.fromEntries(Object.keys(layout).filter(key => /^[xy]axis\d*$/.test(key))
                .map(key => [key, layout[key].title.text]));
        })()""")

    def plot_bounds():
        return run_js("""(() => {
            const area = document.querySelector('.nsewdrag')?.getBoundingClientRect();
            return area && [area.left, area.top, area.width, area.height];
        })()""")

    def reset():
        assert run_js("""(() => {
            const button = document.querySelector('[data-attr="zoom"][data-val="reset"]');
            if (!button) return false;
            button.click();
            return true;
        })()"""), "Reset axes control missing"
        wait_for(lambda: axes() == before, "Plotly Reset axes did not restore original ranges")

    def mouse(event, x, y, buttons):
        run_js(f"""(() => {{
            const target = document.elementFromPoint({x}, {y});
            if (!target) throw new Error('Pointer has no chart target');
            target.dispatchEvent(new MouseEvent('{event}', {{
                bubbles: true, cancelable: true, view: window, button: 0,
                buttons: {buttons}, clientX: {x}, clientY: {y}
            }}));
        }})()""")

    def drag(start, end, extra_pixels, prior):
        left, top, width, height = plot_bounds()
        x0, y0 = round(left + width * start[0]), round(top + height * start[1])
        x1 = round(left + width * end[0] + extra_pixels[0])
        y1 = round(top + height * end[1] + extra_pixels[1])
        mouse("mousedown", x0, y0, 1)
        for step in range(1, 9):
            mouse("mousemove", round(x0 + (x1 - x0) * step / 8), round(y0 + (y1 - y0) * step / 8), 1)
        mouse("mouseup", x1, y1, 0)
        return wait_for(lambda: (changed if (changed := axes()) != prior else None), "Box drag did not change any axes")

    try:
        view.show()
        view.setUrl(QUrl.fromLocalFile(str(html)))
        before = wait_for(axes, "Plotly axes were not ready")
        assert len(before) == 5, before
        axis_titles = titles()
        _, _, width, height = plot_bounds()
        actions = [
            ("shallow", [0.17, 0.25], [0.83, 0.25], [0, 15]),
            ("tall", [0.17, 0.25], [0.83, 0.75], [0, 0]),
            ("shallow-after-tall", [0.17, 0.25], [0.83, 0.25], [0, 15]),
            ("reverse", [0.83, 0.75], [0.17, 0.25], [0, 0]),
            ("vertical", [0.5, 0.25], [0.5, 0.75], [2, 0]),
        ]
        ranges = {}
        for name, start, end, extra_pixels in actions:
            if name != "shallow-after-tall":
                reset()
            prior = axes()
            after = drag(start, end, extra_pixels, prior)
            normalized = {
                axis: [round((edge - low) / (high - low), 6) for edge in after[axis]]
                for axis, (low, high) in prior.items()
            }
            for axis, limits in normalized.items():
                if (axis == "xaxis" and name == "vertical") or (
                    axis != "xaxis" and name.startswith("shallow")
                ):
                    assert after[axis] == prior[axis], (name, axis, before, after)
                else:
                    assert 0 < limits[0] < limits[1] < 1, (name, axis, before, after)
            ranges[name] = {
                "start": start,
                "end": end,
                "end_offset_px": extra_pixels,
                "normalized": normalized,
            }
        reset()
        return {
            "qt": qVersion(), "plotly": plotly_version, "plot_pixels": [width, height],
            "axis_titles": axis_titles, "full_ranges": before, "ranges": ranges,
        }
    finally:
        sip.delete(view)
        sip.delete(profile)


if __name__ == "__main__":
    main()
