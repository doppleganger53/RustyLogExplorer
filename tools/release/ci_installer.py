"""Record and verify a Windows CI package for release verification."""

import argparse
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from zipfile import BadZipFile, ZipFile

from release_gate import cargo_version, run


RECEIPT = "ci-provenance.json"
EXECUTABLE = "rusty-log-explorer.exe"
ARTIFACT = re.compile(r"RustyLogExplorer-Windows-x64-ci-[1-9][0-9]*")
DIGEST = re.compile(r"[0-9a-f]{64}")


def installer_path(version):
    return f"bundle/nsis/RustyLogExplorer_{version}_x64-setup.exe"


def sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def record_build(root):
    commit = run("git", "rev-parse", "HEAD").decode().strip()
    if commit != os.environ["GITHUB_SHA"]:
        raise ValueError("The build checkout does not match the workflow commit.")
    tree = run("git", "rev-parse", "HEAD^{tree}").decode().strip()
    version = cargo_version(commit)
    installer = installer_path(version)
    receipt = {
        "commit": commit,
        "tree": tree,
        "version": version,
        "runId": os.environ["GITHUB_RUN_ID"],
        "files": {name: sha256(root / name) for name in (installer, EXECUTABLE)},
    }
    (root / RECEIPT).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(f"Windows CI installer SHA-256: {receipt['files'][installer]}")


def api_pages(endpoint):
    return json.loads(run("gh", "api", "--paginate", "--slurp", endpoint))


def find_main_artifact(repository, commit):
    endpoint = f"repos/{repository}/actions"
    query = f"branch=main&event=push&status=success&head_sha={commit}&per_page=100"
    for page in api_pages(f"{endpoint}/workflows/windows.yml/runs?{query}"):
        for workflow in page["workflow_runs"]:
            if (workflow["head_sha"], workflow["head_branch"], workflow["event"],
                    workflow["status"], workflow["conclusion"]) != (commit, "main", "push", "completed", "success"):
                continue
            run_id = workflow["id"]
            artifacts = [
                artifact for page in api_pages(f"{endpoint}/runs/{run_id}/artifacts?per_page=100")
                for artifact in page["artifacts"]
                if not artifact["expired"] and ARTIFACT.fullmatch(artifact["name"])
            ]
            if artifacts:
                artifact = max(artifacts, key=lambda item: item["id"])
                producer = artifact["workflow_run"]
                digest = artifact["digest"].removeprefix("sha256:")
                if producer["id"] != run_id or producer["head_sha"] != commit or not DIGEST.fullmatch(digest):
                    raise ValueError("The Windows CI artifact metadata disagrees with the selected run.")
                return {"id": artifact["id"], "runId": run_id, "sha256": digest}
    return None


def verify_build(archive, root, plan, run_id, digest):
    if not DIGEST.fullmatch(digest) or sha256(archive) != digest:
        raise ValueError("The Windows CI ZIP SHA-256 differs from the artifact metadata.")
    installer = installer_path(plan["version"])
    expected_files = {installer, EXECUTABLE}
    with ZipFile(archive) as package:
        files = [entry.filename for entry in package.infolist() if not entry.is_dir()]
        if sorted(files) != sorted(expected_files | {RECEIPT}):
            raise ValueError("The Windows CI ZIP does not contain the expected package files.")
        receipt = json.loads(package.read(RECEIPT))
        if (any(receipt[key] != plan[key] for key in ("commit", "tree", "version"))
                or receipt["runId"] != run_id or set(receipt["files"]) != expected_files):
            raise ValueError("The Windows CI package provenance disagrees with the selected source or run.")
        for name in sorted(expected_files):
            destination = root / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            with package.open(name) as reader, destination.open("wb") as writer:
                shutil.copyfileobj(reader, writer)
            if sha256(destination) != receipt["files"][name]:
                raise ValueError(f"The Windows CI package SHA-256 differs for {name}.")
    print(f"Verified Windows CI installer SHA-256: {receipt['files'][installer]}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    record = commands.add_parser("record")
    record.add_argument("root", type=Path)
    find = commands.add_parser("find")
    find.add_argument("repository")
    find.add_argument("commit")
    verify = commands.add_parser("verify")
    verify.add_argument("zip", type=Path)
    verify.add_argument("root", type=Path)
    verify.add_argument("plan", type=Path)
    verify.add_argument("run_id")
    verify.add_argument("digest")
    args = parser.parse_args()
    try:
        if args.command == "record":
            record_build(args.root)
        elif args.command == "find":
            print(json.dumps(find_main_artifact(args.repository, args.commit)))
        else:
            plan = json.loads(args.plan.read_text(encoding="utf-8"))
            verify_build(args.zip, args.root, plan, args.run_id, args.digest)
    except (BadZipFile, KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Windows CI installer check failed: {error}\n")


if __name__ == "__main__":
    main()
