"""Inventory the installed Rusty files and unpacked Sloppy portable release files."""

import hashlib
import json
from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile


def describe(path):
    with path.open("rb") as stream:
        return {"bytes": path.stat().st_size, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}


def inventory(entries):
    files = {name: path.stat().st_size for name, path in entries}
    return {"files": files, "totalBytes": sum(files.values())}


def main(installer, rusty, sloppy, evidence):
    rusty_exe = rusty / "rusty-log-explorer.exe"
    sloppy_exe = sloppy / "dist/SloppyLogExplorer.exe"
    manifest = evidence / "package-provenance.json"
    package = json.loads(manifest.read_text(encoding="utf-8"))
    rusty_build = describe(rusty_exe)
    installer_build = describe(installer)
    if installer_build["sha256"] != package["installer"]["sha256"]:
        raise ValueError("Installed from a different NSIS installer than the verified artifact")
    if rusty_build["sha256"] != package["extractedExecutable"]["sha256"]:
        raise ValueError("Installed Rusty executable differs from the verified NSIS payload")
    package["installedExecutable"] = {"name": rusty_exe.name, **rusty_build}
    manifest.write_text(json.dumps(package, indent=2) + "\n", encoding="utf-8")
    portable = [(sloppy_exe.name, sloppy_exe)] + [
        (name, sloppy / name) for name in ["README.md", "NOTICE.md", "LICENSE", "CHANGELOG.md"]
    ]
    with ZipFile(sloppy / "portable.zip", "w", compression=ZIP_DEFLATED) as archive:
        for name, path in portable:
            archive.write(path, name)
    installed = [(path.relative_to(rusty).as_posix(), path) for path in sorted(rusty.rglob("*")) if path.is_file()]
    assert any(name.lower() == "uninstall.exe" for name, _ in installed), "Expected a real NSIS installation"
    size = {
        "scope": "Logical bytes of persistent app files. Excludes shared WebView2, per-user data and temporary PyInstaller unpacking.",
        "rusty": {"revision": package["buildSha"], "run": package["runId"],
                  "executable": rusty_build, "installer": installer_build, "installation": inventory(installed)},
        "sloppy": {"revision": "ba1659f4bf4568e3ec1cee118451005618ed55dc",
                   "executable": describe(sloppy_exe), "archive": describe(sloppy / "portable.zip"),
                   "installation": inventory(portable)},
    }
    formatted = json.dumps(size, indent=2)
    (evidence / "installed-size.json").write_text(formatted + "\n", encoding="utf-8")
    print(formatted)


if __name__ == "__main__":
    main(*(Path(argument).resolve() for argument in sys.argv[1:]))
