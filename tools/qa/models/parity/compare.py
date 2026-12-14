"""Compare the M1 decoder against the tracked standalone source at its pinned revision."""

import argparse
import binascii
import hashlib
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
from itertools import zip_longest
from pathlib import Path


PIN = "8272e8129a6848305845c37584cde3f63ed8ac7e"
ROOT = Path(__file__).resolve().parents[4]
PROBE = Path(__file__).with_name("probe.rs")
REJECTED = {
    "bad-crc.bin": "header.crc",
    "truncated.bin": "header: truncated",
    "unsupported-board.bin": "header.board: unsupported",
    "unsupported-format.bin": "header.format: unsupported",
}


def archive_pin(repo, scratch):
    archive = scratch / "pin.tar"
    subprocess.run(
        ["git", "-C", str(repo), "archive", "--format=tar", "-o", str(archive), PIN, "model-inspector"],
        check=True,
    )
    with tarfile.open(archive) as bundle:
        bundle.extractall(scratch, filter="data")
    return scratch / "model-inspector"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verify_fixtures(pinned, local):
    manifest = json.loads((pinned / "manifest.json").read_text(encoding="utf-8"))
    if json.loads((local / "manifest.json").read_text(encoding="utf-8")) != manifest:
        raise ValueError("The local fixture manifest differs from the pinned manifest")
    entries = manifest["fixtures"]
    names = {entry["file"] for entry in entries}
    if len(names) != len(entries) or len(names) != 221:
        raise ValueError("The pinned manifest must list 221 distinct models")
    for directory in (pinned, local):
        files = {path.name for path in directory.glob("*.bin")}
        if files != names:
            raise ValueError(f"{directory} has a different set of models from the manifest")
        for entry in entries:
            path = directory / entry["file"]
            data = path.read_bytes()
            if len(data) != entry["bytes"] or digest(data) != entry["sha256"]:
                raise ValueError(f"{path} differs from its pinned size or SHA-256")
    return names


def extend_cases(inputs):
    before = (inputs / "throttle-before.bin").read_bytes()
    # The pinned throttle fixture's first sensor begins at offset 360.
    partial = bytearray(before)
    partial[360] = 0xEE
    partial[14:16] = binascii.crc_hqx(partial[16:], 0).to_bytes(2, "little")
    cases = {
        "partial-sensor.bin": partial,
        "read-only-x20rs.bin": before[:12] + bytes.fromhex("8115") + before[14:],
        "unsupported-board.bin": before[:12] + b"\x00\x00" + before[14:],
        "unsupported-format.bin": before[:7] + bytes([35]) + before[8:],
        "bad-crc.bin": before[:14] + bytes([before[14] ^ 1]) + before[15:],
        "truncated.bin": before[:15],
    }
    for name, data in cases.items():
        with (inputs / name).open("xb") as file:
            file.write(data)
    return set(cases)


def stage_local(scratch, fixtures):
    workspace = scratch / "rusty" / "src-tauri"
    # Cargo resolves the same locked workspace without building the app package.
    (workspace / "src").mkdir(parents=True)
    (workspace / "src" / "lib.rs").touch()
    for name in ("Cargo.toml", "Cargo.lock", "build.rs"):
        shutil.copyfile(ROOT / "src-tauri" / name, workspace / name)
    for name in ("ethos-model", "ethos-model-validation"):
        shutil.copytree(ROOT / "src-tauri" / "crates" / name, workspace / "crates" / name)
    dest = workspace.parent / "fixtures" / "models"
    dest.mkdir(parents=True)
    for path in fixtures.glob("*.bin"):
        shutil.copyfile(path, dest / path.name)
    return workspace


def run_probe(workspace, inputs, output):
    example = workspace / "crates" / "ethos-model" / "examples" / PROBE.name
    example.parent.mkdir()
    shutil.copyfile(PROBE, example)
    output.mkdir()
    report = output / "report.jsonl"
    with report.open("wb") as stream:
        subprocess.run(
            ["cargo", "run", "--quiet", "--locked", "--manifest-path", str(workspace / "Cargo.toml"),
             "--target-dir", str(output / "target"), "-p", "ethos-model", "--example", PROBE.stem,
             "--", str(inputs)],
            cwd=output,
            stdout=stream,
            check=True,
        )
    return report


def compare_reports(baseline, candidate, inputs, expected_cases):
    discrepancies = []
    cases = set()
    accepted = warned_models = fields = edges = 0
    with baseline.open(encoding="utf-8") as prior, candidate.open(encoding="utf-8") as after:
        for old, new in zip_longest(prior, after):
            if old is None or new is None:
                raise ValueError("The probes returned different numbers of cases")
            a, b = json.loads(old), json.loads(new)
            name = a["case"]
            if name in cases or name != b["case"]:
                raise ValueError(f"Duplicate or unpaired case: {name} / {b['case']}")
            cases.add(name)
            if a != b:
                changed = sorted(key for key in a.keys() | b.keys() if a.get(key) != b.get(key))
                discrepancies.append(f"{name}: {', '.join(changed)}")
            if name in REJECTED:
                if REJECTED[name] not in a.get("error", ""):
                    raise ValueError(f"{name} did not reach the expected rejection")
            elif name != "verified-copy":
                if "error" in a:
                    raise ValueError(f"{name} did not decode: {a['error']}")
                accepted += 1
                warned_models += bool(a["warnings"])
                fields += len(a["fields"])
                edges += len(a["graph"]["edges"])
    if cases != expected_cases | {"verified-copy"}:
        raise ValueError("The probes did not return all expected cases")
    expected_bytes = (inputs / "throttle-after.bin").read_bytes()
    for report in (baseline, candidate):
        if (report.parent / "verified-copy.bin").read_bytes() != expected_bytes:
            discrepancies.append(f"{report.parent.name} copy differs from the firmware export")
    print(f"Compared {accepted} decoded models, {fields:,} fields, and {edges:,} reference edges. "
          f"Baseline models with warnings: {warned_models}.")
    print(f"Compared {len(REJECTED)} rejected inputs, partial and X20RS edit denials, "
          f"and a {len(expected_bytes)}-byte verified copy with overwrite protection.")
    return discrepancies


def main(repo):
    with tempfile.TemporaryDirectory(prefix="rle-model-parity-") as work:
        scratch = Path(work).resolve()
        pinned = archive_pin(repo, scratch)
        local = ROOT / "fixtures" / "models"
        names = verify_fixtures(pinned / "fixtures", local)
        print(f"Verified both corpora against the pinned manifest ({len(names)} models).", flush=True)
        inputs = scratch / "inputs"
        inputs.mkdir()
        for name in names:
            shutil.copyfile(pinned / "fixtures" / name, inputs / name)
        names |= extend_cases(inputs)
        input_digests = {name: digest((inputs / name).read_bytes()) for name in names}

        baseline = run_probe(pinned, inputs, scratch / "baseline")
        candidate = run_probe(stage_local(scratch, local), inputs, scratch / "candidate")
        discrepancies = compare_reports(baseline, candidate, inputs, names)
        for name, before in input_digests.items():
            if digest((inputs / name).read_bytes()) != before:
                discrepancies.append(f"{name}: matched input bytes changed")
        verify_fixtures(pinned / "fixtures", local)
        inputs_unchanged = {path.name for path in inputs.iterdir()} == names
        if not inputs_unchanged:
            discrepancies.append("Unexpected changes to the matched input directory")
        if discrepancies:
            raise ValueError("\n".join(discrepancies))
        print(f"{len(names)} matched inputs unchanged. Zero discrepancies against {PIN}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sloppy_ethos_repo", type=Path, help="Local Git repository containing the pin")
    args = parser.parse_args()
    try:
        main(args.sloppy_ethos_repo)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
