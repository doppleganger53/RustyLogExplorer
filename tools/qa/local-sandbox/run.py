"""Opt-in Windows Sandbox QA. Requires Python 3.11+ on the host."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen
import uuid
import xml.etree.ElementTree as ET
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
APP = "rusty-log-explorer.exe"
# Use the CI majors. These are guest binaries, never executed by the host.
TOOLS = {
    "node.exe": ("https://nodejs.org/dist/v24.24.0/win-x64/node.exe",
                 "48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e"),
    "python.zip": ("https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip",
                   "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"),
}
SHARED = ["tools/qa/shared/packaged-session.mjs", "tools/qa/shared/native-picker.ps1"]
LIBRARY = ["tools/qa/shared/map-pixels.mjs"] + [
    "tools/qa/library/" + name for name in (
        "appearance.mjs", "archive.mjs", "catalog.mjs", "check.mjs", "checked-compare.mjs",
        "display-units.mjs", "expectations.json", "fixtures.py", "preview.mjs")
] + ["fixtures/library/" + name for name in (
    "comparison.log", "feet-altitude.csv", "legacy-schema.sql", "no-gps.csv",
    "packed-gps-altitude.csv", "primary.csv", "replay-gps-gaps.csv")]
MODELS = ["tools/qa/models/signal-trace.mjs", "tools/qa/models/library-fleet.mjs",
          "fixtures/models/category-multi.bin", "fixtures/models/controls/controls-trace.bin"] + [
    "tools/qa/models/" + name for name in ("branches.py", "check.mjs", "dependencies.mjs")
] + [
    "fixtures/midnight.csv", "fixtures/models/layout-references.bin",
    "fixtures/models/throttle-after.bin", "fixtures/models/throttle-before.bin",
    "fixtures/models/throttle-reordered.bin",
]
MODELS += ["tools/qa/models/coverage-fixtures.py", "tools/qa/models/coverage.mjs",
           "fixtures/models/default.bin", "fixtures/models/free-mix.bin"]
MODELS += ["tools/qa/models/drive.py"] + ["fixtures/models/" + name + ".bin" for name in (
    "category-other", "channel", "curve-mix-rate", "logic-and", "sf-play-audio", "flight-mode",
    "m4/matrix/X20S", "m4/later/X20RS", "m4/modern/26.1.2-stock", "m4/modern/26.1.0-16",
    "m4/trims/X20S-1.6.3-reversed", "m4/trims/X20RS-1.6.3-paired-reversed")]
SUITE_FILES = {"smoke": [], "library": LIBRARY, "models": MODELS}
MODEL_NOTICE_CHECKS = ("NOTICE.md", "licenses/zip.txt", "licenses/typed-path.txt")
MODEL_DEPENDENCY_VIEWS = ("720p", "short", "1080p", "4k-150", "branches")
MODEL_TRACE_VIEWS = {"short": (1280, 640, 1), "720p": (1280, 720, 1),
                     "wide": (1920, 1080, 1), "4k-150": (2560, 1440, 1.5)}
# Pinned synthetic drive.py outputs and read-only profiles.
MODEL_TRACE_HASHES = {
    "direct-only.bin": "b8e8628c0e3494ac5dead552fba01646ae229167a31018dc88cd68307376f7fa",
    "rejected.bin": "32cf3b06296623f8ee5392b1de3a05ef98b1324185e27e4ecc426d049c5d3e7c",
    "drive.bin": "bf54ae432d045041dc43482d8cf8505ba8a3df9dc91431aa03a68226322b2a58",
    "incomplete.bin": "9735d55d56c6f24a8dfd7355ea19328a1c7988a745ebd9dc0571955c2d9b5554",
    "X20S.bin": "f3137d649253a37e0b647bdec1585677d4b58f27f76817e5ab368f82d5e4f0e5",
    "X20RS.bin": "3620dc8b95f6f481180f69cb2e85bd7ee55ddbea95368ac3882246308543394b",
    "26.1.2-stock.bin": "6215413a78eb1f1fe10b287e511ef307c2ada03f9803645492970f55de2d3633",
    "X20S-1.6.3-reversed.bin": "d9953b0f4d56a771d61f78cc514c0ae31c92e7f9b17f1ff73add3e2aca05f82a",
    "X20RS-1.6.3-paired-reversed.bin": "a8087f24566feff1f73f10eccbe011d5e2ddda386078cba7652665608524f85c",
}
MODEL_COVERAGE_CASES = ("empty", "unread", "partial", "later-warning")
TRUSTED_RECEIPT_FIELDS = {
    "trustedBuildSha256", "guestName", "routes", "inputsReadOnly", "initialPolicy",
    "immediatePolicy", "policyRefreshExitCode", "policyRefresh", "preLaunchPolicy", "finalPolicy",
}
HOSTED = "process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def is_sha256(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{64}", value) is not None


def trusted_digest(value):
    if not is_sha256(value):
        raise ValueError("--trusted-build-sha256 requires all 64 hexadecimal characters.")
    return value.lower()


def setup(home):
    """Keep versions side by side. An older checkout may still need its cached files."""
    for name, (url, sha) in TOOLS.items():
        path = home / "cache" / sha / name
        if path.is_file() and digest(path) == sha:
            print("Verified cached", name)
            continue
        print("Fetching", url, flush=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=path.parent) as temp:
            download = Path(temp) / name
            with urlopen(url, timeout=90) as response, download.open("xb") as file:
                shutil.copyfileobj(response, file)
            if digest(download) != sha:
                raise ValueError(f"SHA-256 mismatch for {name}. Discarded the download.")
            download.replace(path)
    print("Ready. Guest scripts and fixtures are staged from the current checkout on every run.")


def guest_module(source, identifier):
    # Only change the runner assertion in the staged copy. Fail closed on upstream changes.
    message = "Use an isolated GitHub-hosted Windows runner"
    if source.count(HOSTED) != 1 or source.count(message) != 1:
        raise ValueError("Hosted guard changed. Review the Sandbox adapter.")
    guard = (r"sandboxUser().username === 'WDAGUtilityAccount' && process.cwd() === 'C:\\RleWork' && "
             f"process.env.RLE_SANDBOX_RUN === '{identifier}'")
    body = source.replace(HOSTED, guard).replace(message, "Use the dedicated Windows Sandbox guest")
    return "import { userInfo as sandboxUser } from 'node:os';\n" + body


def configuration(folder, manifest, trusted_sha256=None):
    config = ET.Element("Configuration")
    for name in ("Networking", "ClipboardRedirection", "AudioInput", "VideoInput", "vGPU"):
        ET.SubElement(config, name).text = "Disable"
    ET.SubElement(config, "MemoryInMB").text = "8192"
    mounts = ET.SubElement(config, "MappedFolders")
    for name, guest, readonly in (("input", r"C:\RleInput", "true"), ("evidence", r"C:\RleOutput", "false")):
        mount = ET.SubElement(mounts, "MappedFolder")
        ET.SubElement(mount, "HostFolder").text = str(folder / name)
        ET.SubElement(mount, "SandboxFolder").text = guest
        ET.SubElement(mount, "ReadOnly").text = readonly
    logon = ET.SubElement(config, "LogonCommand")
    identifier = manifest["id"]
    payload = manifest["payload"]
    if str(uuid.UUID(identifier)) != identifier or trusted_digest(payload) != payload:
        raise ValueError("Invalid staged run identity.")
    command = (
        r"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\RleInput\guest.ps1"
        f" -RunId {identifier} -PayloadSha256 {payload}"
    )
    if trusted_sha256 is not None:
        host = socket.gethostname()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,62}", host):
            raise ValueError("Could not establish a safe host computer name.")
        command += f" -TrustedBuildSha256 {trusted_digest(trusted_sha256)} -HostComputer {host}"
    ET.SubElement(logon, "Command").text = command
    return ET.tostring(config, encoding="unicode")


def stage_model_resources(package, app_folder):
    resources = {"NOTICE.md": ROOT / "NOTICE.md", "LICENSE": ROOT / "LICENSE"}
    resources.update(
        (f"licenses/{source.name}", source) for source in sorted((ROOT / "licenses").glob("*.txt"))
    )
    hashes = {}
    for name, source in resources.items():
        bundled = app_folder / name
        if not bundled.is_file():
            raise ValueError(f"Missing packaged resource {name}. Pass --exe from a matching NSIS extraction.")
        if bundled.resolve() != bundled or source.resolve() != source:
            raise ValueError(f"Refusing redirected package or checkout resource: {name}")
        content = bundled.read_bytes()
        expected = source.read_bytes()
        if content != expected:
            expected = expected.replace(b"\r\n", b"\n")
            if b"\r\n" in content:
                expected = expected.replace(b"\n", b"\r\n")
            if content != expected:
                raise ValueError(f"Packaged resource {name} differs from this checkout.")
        hashes[name] = hashlib.sha256(content).hexdigest()
        package.writestr("app/" + name, content)
        package.writestr(name, expected)
    return hashes


def prepare(home, exe, suite, trusted_sha256=None):
    if exe.name != APP or not exe.is_file():
        raise ValueError(f"Expected {APP} at {exe}. Build the app or pass --exe PATH.")
    app_sha256 = digest(exe)
    if trusted_sha256 is not None and trusted_digest(trusted_sha256) != app_sha256:
        raise ValueError("Executable SHA-256 does not match --trusted-build-sha256.")

    def git(*args):
        return subprocess.check_output(["git", "-C", ROOT, *args], text=True).strip()

    revision = git("rev-parse", "HEAD") + ("-dirty" if git("status", "--porcelain") else "")
    identifier = str(uuid.uuid4())
    folder = home / "runs" / (time.strftime("%Y%m%d-%H%M%S") + "-" + suite + "-" + identifier[:8])
    inbox = folder / "input"
    inbox.mkdir(parents=True)
    (folder / "evidence").mkdir()
    print(f"QA checkout {revision}\nApp {exe}\nRun {folder}", flush=True)
    manifest = dict(id=identifier, suite=suite, checkout=revision, sha256=app_sha256)
    if trusted_sha256 is not None:
        manifest["trustedBuildSha256"] = trusted_digest(trusted_sha256)
    print("App SHA-256", manifest["sha256"], flush=True)
    shutil.copyfile(HERE / "guest.ps1", inbox / "guest.ps1")
    payload = inbox / "payload.zip"
    with ZipFile(payload, "x") as package:
        package.write(exe, "app/" + APP)
        for name, (_, sha) in TOOLS.items():
            if suite == "smoke" and name == "python.zip":
                continue
            path = home / "cache" / sha / name
            if not path.is_file() or digest(path) != sha:
                raise ValueError(f"Missing or stale {name}. Run setup.")
            package.write(path, name)
        if suite == "smoke":
            package.write(HERE / "smoke.mjs", "smoke.mjs")
        if suite == "models":
            manifest["resources"] = stage_model_resources(package, exe.parent)
            manifest["expectedModelCopySha256"] = digest(ROOT / "fixtures/models/throttle-before.bin")
        for name in SHARED + SUITE_FILES[suite]:
            file = ROOT / name
            if file.resolve() != file:
                raise ValueError(f"Refusing redirected fixture or script: {name}")
            if name in {SHARED[0], "tools/qa/library/check.mjs", "tools/qa/models/check.mjs"}:
                package.writestr(name, guest_module(file.read_text(encoding="utf-8"), identifier))
            else:
                package.write(file, name)
    manifest["payload"] = digest(payload)
    (inbox / "run.json").write_text(json.dumps(manifest, indent=2), encoding="ascii")
    return folder, manifest


def read_evidence(path):
    try:
        content = json.loads(path.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON evidence in {path.name}: {exc.msg}") from exc
    if not isinstance(content, dict):
        raise ValueError(f"Expected a JSON object in {path.name}.")
    return content


def contains(record, field, text):
    return isinstance(record.get(field), str) and text in record[field]


def evidence_links(record, field):
    graph = record.get(field)
    return graph["links"] if isinstance(graph, dict) and isinstance(graph.get("links"), list) else []


def verify_trace_view(size, view):
    width, height, scale = MODEL_TRACE_VIEWS[size]
    if not isinstance(view, dict) or view.get("field") != "mixes[0].active_condition":
        raise ValueError(f"Invalid signal trace at {size}.")
    actual = view.get("viewport")
    ratio = actual.get("devicePixelRatio") if isinstance(actual, dict) else None
    # Match Math.fround in the guest. WebView2 can report 1.0000000149011612.
    if (type(ratio) not in (float, int) or not 0 < ratio < 3 or struct.pack("f", ratio) != struct.pack("f", scale)
            or actual.get("innerWidth") != width or actual.get("innerHeight") != height):
        raise ValueError(f"Invalid measured viewport at {size}.")
    mixes = [f"mixes[{i}]" for i in range(18)]
    curve = "mixes[0].actions[1].curve."
    paths = ["channels[0].curve", curve + "default", *(curve + f"rates[{i}].curve" for i in range(3))]
    rows = view.get("assignments")
    if (not isinstance(rows, list) or len(rows) != len(paths) or not all(
            isinstance(row, list) and len(row) == 2 and row[0] == path and isinstance(row[1], str)
            and label in row[1] for row, path, label in zip(rows, paths, ("CV2", "CV1", "SA up", "SA middle", "Unset")))):
        raise ValueError(f"Incomplete whole-model evidence for curve assignments at {size}.")
    dense = view.get("dense")
    nodes = dense.get("nodes") if isinstance(dense, dict) else None
    if (view.get("cards") != {"heights": [32], "singleLine": True}
            or not isinstance(nodes, list) or not all(mix in nodes for mix in mixes)
            or any(str(node).startswith("functions[") for node in nodes) or view.get("modeFunctions") != []
            or view.get("actionTrace") != ["functions[0]", "functions[1]"]):
        raise ValueError(f"Invalid compact diagram or special function evidence at {size}.")
    if (view.get("returnFocus") is not True or view.get("mixOrder") != mixes
            or ["channels[0].curve", "modifier"] not in evidence_links(view, "dense")
            or ["logic_switches[1].values[0]", "value"] not in evidence_links(view, "sharedLogic")
            or any([f"functions[{slot}].active_condition", "activation"] not in evidence_links(view, "sharedLogic")
                   for slot in (0, 1))
            or view.get("modeMixes") != sorted(mix for mix in mixes if mix != "mixes[1]")
            or not contains(view, "modeAvailable", "mixes[1].input") or not contains(view, "override", "Replace")):
        raise ValueError(f"Incomplete whole-model evidence at {size}.")
    if size == "short":
        selection = view.get("restoredSelection")
        if (view.get("focusedOutput") != "channels[0]" or view.get("paired") != ["channels[0]", "control:1381:analog:3"]
                or not view.get("overviewZoom") or view.get("overviewZoom") != view.get("restoredZoom")
                or not isinstance(selection, dict) or selection.get("filter") != "mixes[1]."
                or not str(selection.get("field")).startswith("mixes[1].")):
            raise ValueError("Missing keyboard, pair or navigation evidence.")


def verify_model_views(report):
    trace = report.get("signalTrace")
    coverage = report.get("coverage")
    coverage_inputs = {name + ".bin" for name in MODEL_COVERAGE_CASES} | {"telemetry-coverage.zip"}
    for name, section, inputs in (("signalTrace", trace, {"trace", "stock"}),
                                  ("coverage", coverage, coverage_inputs)):
        before = section.get("before") if isinstance(section, dict) else None
        if (not isinstance(before, dict) or set(before) != inputs or before != section.get("after")
                or not all(is_sha256(value) for value in before.values())):
            raise ValueError(f"Missing or changed Models {name} input hashes.")

    if trace.get("stockCoverage") != "5 mix records decoded" or trace.get("stockAvailable") != "SA":
        raise ValueError("Missing stock mix or availability evidence.")
    if (not contains(trace, "limited", "0 of 18 mix records decoded")
            or not contains(trace, "limited", "1 mix needs review")
            or not contains(trace, "limitedDetails", "Mix record incomplete")
            or not contains(trace, "limitedDetails", "mixes[0].actions[1].curve.rates")
            or not contains(trace, "candidates", "to verify")):
        raise ValueError("Missing limited signal trace evidence.")
    if trace.get("additionalInputs") != MODEL_TRACE_HASHES or trace.get("additionalAfter") != MODEL_TRACE_HASHES:
        raise ValueError("Missing or changed whole-model fixture hashes.")
    if (trace.get("readOnly") != ["X20S.bin", "X20RS.bin", "26.1.2-stock.bin", "X20S-1.6.3-reversed.bin",
                                  "X20RS-1.6.3-paired-reversed.bin"]
            or not contains(trace, "unread", "Condition · Unread") or not contains(report, "staged", "4 staged")):
        raise ValueError("Missing read-only, incomplete or staged model evidence.")
    if (trace.get("reversedTrim") != {"nodes": ["mixes[0]", "trims[3]"], "links": [["mixes[0].trim", "modifier"]]}
            or trace.get("reversedAssignment") != "trims[0]"):
        raise ValueError("Invalid reversed trim evidence.")
    if (trace.get("pairedFlaps") != {
            "nodes": ["control:1581:analog:3", "mixes[4]", "trims[3]"],
            "links": [["mixes[4].key", "value"], ["mixes[4].trim", "modifier"]]}
            or trace.get("pairedCoverage") != "5 mix records decoded"):
        raise ValueError("Invalid paired flaps evidence.")
    feedback = evidence_links(trace, "feedback")
    for field in ("timers[0].start_condition", "timers[0].reset_condition", "telemetry.sensors[1].reset_source"):
        if feedback.count([field, "activation"]) != 1:
            raise ValueError("Invalid feedback cycle evidence.")
    screenshots = ["model-signal-limited-coverage.png", "model-signal-stock.png"]
    for size in MODEL_TRACE_VIEWS:
        view = trace.get(size)
        verify_trace_view(size, view)
        screenshots.extend(f"model-{case}-{size}.png" for case in ("drive", "curves", "availability", "diagnostics"))
        for field, suffix in (("forward", "forward"), ("reverse", "reverse"), ("return", "returned")):
            stem = f"model-signal-{size}-{suffix}"
            if view.get(field + "Screenshot") != stem:
                raise ValueError(f"Missing signal trace evidence for {stem}.")
            screenshots.append(stem + ".png")

    for size, source in (("short", "loose"), ("wide", "zip")):
        entries = coverage.get(source)
        for case in MODEL_COVERAGE_CASES:
            entry = entries.get(case) if isinstance(entries, dict) else None
            stem = f"model-coverage-{case}-{size}"
            editable = source == "loose" and case in ("empty", "later-warning")
            if (not isinstance(entry, dict) or entry.get("screenshot") != stem
                    or not entry.get("sensors") or entry.get("health") != entry["sensors"]
                    or entry.get("editTools") is not editable):
                raise ValueError(f"Invalid coverage evidence for {source} {case}.")
            screenshots.append(stem + ".png")
        health = f"model-coverage-health-{size}"
        if entries["partial"].get("healthScreenshot") != health:
            raise ValueError(f"Missing coverage health evidence for {source}.")
        screenshots.append(health + ".png")
    return screenshots


def verify_models(report, manifest):
    expected_notices = {name: manifest["resources"][name] for name in MODEL_NOTICE_CHECKS}
    if (report.get("failure") or report.get("webviewExceptions") != []
            or report.get("executable") != manifest["sha256"] or report.get("notices") != expected_notices):
        raise ValueError("Incomplete Models executable, notices or WebView evidence.")

    before = report.get("before")
    if (not isinstance(before, dict) or set(before) != {"current", "latest", "zip", "layout", "branches", "broken"}
            or not all(is_sha256(value) for value in before.values()) or before != report.get("after")):
        raise ValueError("Invalid or changed Models input hashes.")

    comparison = report.get("comparison")
    if not isinstance(comparison, list) or len(comparison) != 4 or not all(
        isinstance(row, list) and len(row) == 5 and isinstance(row[1], str)
        and row[1].endswith(".application_id") and row[2:4] == ["6803", "6802"]
        for row in comparison
    ):
        raise ValueError("Invalid Models comparison evidence.")
    if report.get("preview") != [[row[1], "6802", "6803"] for row in comparison]:
        raise ValueError("Invalid Models preview evidence.")

    references = report.get("references")
    if (not isinstance(references, dict) or references.get("inspected") != "timers[0].start_condition"
            or report.get("inspected") != "telemetry.sensors[1].name"):
        raise ValueError("Missing Models reference navigation evidence.")
    for view in MODEL_DEPENDENCY_VIEWS:
        metrics = references.get(view)
        if (not isinstance(metrics, dict) or type(metrics.get("connectors")) is not int
                or metrics["connectors"] < 1 or metrics.get("clipping") != [] or metrics.get("controls") != []):
            raise ValueError(f"Invalid Models reference evidence at {view}.")
    for field, timestamp in (("pinned", "23:59:59"), ("next", "00:00:00.500")):
        value = report.get(field)
        if not isinstance(value, str) or not value.startswith(timestamp):
            raise ValueError(f"Missing Models {field} telemetry evidence.")
    for field, message in (("refusal", "already exists"), ("saved", "Saved and verified")):
        value = report.get(field)
        if not isinstance(value, str) or message not in value:
            raise ValueError(f"Missing Models {field} copy evidence.")
    if report.get("export") != manifest["expectedModelCopySha256"]:
        raise ValueError("Models copy hash did not match the fixture.")
    return verify_model_views(report)


def verify(folder, manifest):
    out = folder / "evidence"
    suite = manifest["suite"]
    result = read_evidence(out / "result.json")
    if result.get("id") != manifest["id"] or result.get("suite") != suite:
        raise ValueError("Mismatched run receipt.")
    if result.get("status") != "passed" or result.get("exitCode") != 0:
        raise RuntimeError(f"Guest failed at {result.get('step', 'unknown')}: {result.get('error', 'no error recorded')}")
    app_sha256 = result.get("sha256")
    if not is_sha256(app_sha256) or app_sha256.lower() != manifest["sha256"]:
        raise ValueError("Guest tested a different executable.")
    trusted_sha256 = manifest.get("trustedBuildSha256")
    if trusted_sha256 is None and not TRUSTED_RECEIPT_FIELDS.isdisjoint(result):
        raise ValueError("Unexpected trusted-build policy evidence on a default run.")
    guest_name = result.get("guestName")
    if trusted_sha256 is not None and (
        result.get("trustedBuildSha256") != trusted_sha256
        or result.get("payloadSha256") != manifest["payload"]
        or not isinstance(guest_name, str) or not guest_name or guest_name.lower() == socket.gethostname().lower()
        or result.get("inputsReadOnly") is not True or result.get("routes") != 0
        or result.get("initialPolicy") != 1 or result.get("immediatePolicy") != 0
        or result.get("preLaunchPolicy") != 0
        or result.get("policyRefreshExitCode") != 0
        or result.get("policyRefresh") != {"OperationResult": 0}
        or result.get("finalPolicy") != 0
    ):
        raise ValueError("Incomplete trusted-build guest policy evidence.")
    report = read_evidence(out / (suite + ".json"))
    if report.get("revision") != "local-" + manifest["checkout"] or report.get("error") or report.get("errors"):
        raise ValueError("Invalid report or failing checks.")
    if suite == "library":
        checks = report.get("checks")
        restart = report.get("restart")
        preview = checks.get("preview") if isinstance(checks, dict) else None
        if (report.get("installerExecutableSha256") != manifest["sha256"]
                or not isinstance(preview, dict) or not preview.get("persisted") or not checks.get("archiveRestart")
                or report.get("webviewExceptions") != []
                or not isinstance(restart, dict) or restart.get("webviewExceptions") != []):
            raise ValueError("Incomplete Library, restart or WebView evidence.")
        screenshots = ["library-flight-preview.png"]
    elif suite == "models":
        screenshots = verify_models(report, manifest)
        screenshots += ["model-differences.png", "model-preview.png"] + [
            f"model-dependencies-{name}.png" for name in MODEL_DEPENDENCY_VIEWS
        ]
    else:
        if report["sourceRow"] != 1 or report["preview"]["mapDisabled"] is not True:
            raise ValueError("Missing smoke evidence.")
        screenshots = ["startup.png", "preview.png", "sample.png"]
    for name in screenshots:
        data = (out / name).read_bytes()
        if not data.startswith(b"\x89PNG\r\n\x1a\n") or not data.endswith(b"IEND\xaeB\x60\x82"):
            raise ValueError(f"Incomplete screenshot {name}")


def sandbox_cli():
    if sys.platform != "win32":
        raise RuntimeError("Local Sandbox runs require Windows 11.")
    cli = Path(os.environ["LOCALAPPDATA"]) / "Microsoft/WindowsApps/wsb.exe"
    if not cli.is_file():
        raise RuntimeError("wsb.exe unavailable. Enable Windows Sandbox and open its client once. See the local QA guide.")
    return cli


def launch(cli, folder, manifest, timeout, trusted_sha256=None):
    identifier = manifest["id"]
    if trusted_sha256 is not None:
        trusted_sha256 = trusted_digest(trusted_sha256)
    if manifest.get("trustedBuildSha256") != trusted_sha256:
        raise ValueError("Staged authorization differs from the requested trusted-build digest.")
    if trusted_sha256 is not None:
        inbox = folder / "input"
        if json.loads((inbox / "run.json").read_text(encoding="ascii")) != manifest:
            raise ValueError("The staged run manifest changed.")
        payload = inbox / "payload.zip"
        if digest(payload) != manifest["payload"]:
            raise ValueError("The staged payload changed.")
        with ZipFile(payload) as package, package.open("app/" + APP) as app:
            if hashlib.file_digest(app, "sha256").hexdigest() != trusted_sha256:
                raise ValueError("The staged executable does not match the requested SHA-256.")
        if any((folder / "evidence").iterdir()):
            raise ValueError("Expected an empty evidence folder for the trusted-build run.")
        print("WARNING: Smart App Control will be turned off in this disposable, offline Windows Sandbox.",
              file=sys.stderr, flush=True)
    subprocess.run([cli, "start", "--id", identifier, "--config", configuration(folder, manifest, trusted_sha256)],
                   check=True, timeout=120)
    try:
        client = subprocess.Popen([cli, "connect", "--id", identifier], creationflags=subprocess.CREATE_NO_WINDOW)
        print("Leave the Sandbox client connected and unminimized.", flush=True)
        deadline = time.monotonic() + timeout
        while not (folder / "evidence/result.json").is_file():
            if client.poll() not in (None, 0):
                raise RuntimeError("Sandbox connection failed.")
            if time.monotonic() >= deadline:
                raise TimeoutError("No guest receipt. Check evidence/guest.log and the Sandbox client.")
            time.sleep(1)
    finally:
        subprocess.run([cli, "stop", "--id", identifier], timeout=60, check=True)
    verify(folder, manifest)
    print("PASS - local Windows Sandbox only. Evidence:", folder / "evidence")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("action", choices=["setup", *SUITE_FILES])
    parser.add_argument("--exe", type=Path, help="Executable to test (required for Models)")
    parser.add_argument("--timeout", type=int, default=600, help="Guest wait in seconds")
    parser.add_argument("--trusted-build-sha256", metavar="HEX",
                        help="Explicitly allow this exact app in a disposable guest with Smart App Control off")
    if sys.version_info < (3, 11):
        parser.error("Python 3.11+ is required.")
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if args.trusted_build_sha256 is not None:
        if args.action == "setup":
            parser.error("--trusted-build-sha256 is only available for smoke, library and models")
        try:
            args.trusted_build_sha256 = trusted_digest(args.trusted_build_sha256)
        except ValueError as exc:
            parser.error(str(exc))
    if args.action == "models" and args.exe is None:
        parser.error("models requires --exe from a matching NSIS extraction")
    cli = sandbox_cli()
    home = Path(os.environ["LOCALAPPDATA"]) / "RustyLogExplorer-QA" / "sandbox"
    if home.resolve() != home or home.is_relative_to(ROOT) or ROOT.is_relative_to(home):
        raise ValueError("Keep the Sandbox working directory outside the checkout without redirection.")
    if args.action == "setup":
        setup(home)
        return
    exe = args.exe or ROOT / "src-tauri/target/release" / APP
    folder, manifest = prepare(home, exe.resolve(), args.action, args.trusted_build_sha256)
    launch(cli, folder, manifest, args.timeout, args.trusted_build_sha256)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit("Local QA: " + str(exc))
