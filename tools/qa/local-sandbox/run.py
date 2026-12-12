"""Opt-in Windows Sandbox QA. Requires Python 3.11+ on the host."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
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
    "node.exe": ("https://nodejs.org/dist/v22.24.0/win-x64/node.exe",
                 "f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825"),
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
HOSTED = "process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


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


def configuration(folder):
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
    ET.SubElement(logon, "Command").text = (
        r"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\RleInput\guest.ps1")
    return ET.tostring(config, encoding="unicode")


def prepare(home, exe, suite):
    if exe.name != APP or not exe.is_file():
        raise ValueError(f"Expected {APP} at {exe}. Build the app or pass --exe PATH.")

    def git(*args):
        return subprocess.check_output(["git", "-C", ROOT, *args], text=True).strip()

    revision = git("rev-parse", "HEAD") + ("-dirty" if git("status", "--porcelain") else "")
    identifier = str(uuid.uuid4())
    folder = home / "runs" / (time.strftime("%Y%m%d-%H%M%S") + "-" + suite + "-" + identifier[:8])
    inbox = folder / "input"
    inbox.mkdir(parents=True)
    (folder / "evidence").mkdir()
    print(f"QA checkout {revision}\nApp {exe}\nRun {folder}", flush=True)
    manifest = dict(id=identifier, suite=suite, checkout=revision, sha256=digest(exe))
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
        for name in SHARED + (LIBRARY if suite == "library" else []):
            file = ROOT / name
            if file.resolve() != file:
                raise ValueError(f"Refusing redirected fixture or script: {name}")
            if name in {SHARED[0], "tools/qa/library/check.mjs"}:
                package.writestr(name, guest_module(file.read_text(encoding="utf-8"), identifier))
            else:
                package.write(file, name)
    manifest["payload"] = digest(payload)
    (inbox / "run.json").write_text(json.dumps(manifest, indent=2), encoding="ascii")
    return folder, manifest


def verify(folder, manifest):
    out = folder / "evidence"
    suite = manifest["suite"]
    result = json.loads((out / "result.json").read_text(encoding="utf-8-sig"))
    if result["id"] != manifest["id"] or result["suite"] != suite:
        raise ValueError("Mismatched run receipt.")
    if result["status"] != "passed" or result["exitCode"] != 0:
        raise RuntimeError(f"Guest failed at {result['step']}: {result['error']}")
    if result["sha256"].lower() != manifest["sha256"]:
        raise ValueError("Guest tested a different executable.")
    report = json.loads((out / (suite + ".json")).read_text(encoding="utf-8-sig"))
    if report["revision"] != "local-" + manifest["checkout"] or report.get("error") or report.get("errors"):
        raise ValueError("Invalid report or failing checks.")
    if suite == "library":
        if (report["installerExecutableSha256"] != manifest["sha256"] or not report["checks"]["preview"]["persisted"]
                or not report["checks"]["archiveRestart"] or report["restart"]["webviewExceptions"]):
            raise ValueError("Incomplete Library or restart evidence.")
        screenshots = ["library-flight-preview.png"]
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


def launch(cli, folder, manifest, timeout):
    identifier = manifest["id"]
    subprocess.run([cli, "start", "--id", identifier, "--config", configuration(folder)],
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
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["setup", "smoke", "library"])
    parser.add_argument("--exe", type=Path, default=ROOT / "src-tauri/target/release" / APP)
    parser.add_argument("--timeout", type=int, default=600, help="Guest wait in seconds")
    if sys.version_info < (3, 11):
        parser.error("Python 3.11+ is required.")
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    cli = sandbox_cli()
    home = Path(os.environ["LOCALAPPDATA"]) / "RustyLogExplorer-QA" / "sandbox"
    if home.resolve() != home or home.is_relative_to(ROOT) or ROOT.is_relative_to(home):
        raise ValueError("Keep the Sandbox working directory outside the checkout without redirection.")
    if args.action == "setup":
        setup(home)
        return
    folder, manifest = prepare(home, args.exe.resolve(), args.action)
    launch(cli, folder, manifest, args.timeout)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit("Local QA: " + str(exc))
