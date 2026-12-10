"""Check the Windows release version against the last published stable release."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import subprocess
import tomllib


MANIFEST = "src-tauri/Cargo.toml"
LOCKFILE = "src-tauri/Cargo.lock"
NUMBER = r"(?:0|[1-9][0-9]*)"
STABLE = re.compile(rf"{NUMBER}\.{NUMBER}\.{NUMBER}", re.ASCII)
SHA = re.compile(r"[0-9a-f]{40}", re.ASCII)
BUILD_FILES = {
    ".gitattributes", ".npmrc", "index.html", "LICENSE", "NOTICE.md",
    "package.json", "package-lock.json", "rust-toolchain", "rust-toolchain.toml",
}
BUILD_PREFIXES = (".cargo/", "licenses/", "public/", "src/")
CONFIG_PREFIXES = ("tauri.", "Tauri.", "tsconfig", "vite.config", "postcss.config")


def run(*args):
    return subprocess.check_output(args)


def parse_version(value):
    if not isinstance(value, str) or STABLE.fullmatch(value) is None:
        raise ValueError(f"Expected a stable X.Y.Z version, got {value!r}.")
    return tuple(map(int, value.split(".")))


def read_toml(commit, path):
    return tomllib.loads(run("git", "show", f"{commit}:{path}").decode("utf-8"))


def cargo_version(commit):
    version = read_toml(commit, MANIFEST)["package"]["version"]
    parse_version(version)
    return version


def latest_stable(releases):
    stable = (
        release for release in releases
        if not release["draft"] and not release["prerelease"] and release["published_at"]
    )
    return max(stable, key=lambda release: (datetime.fromisoformat(release["published_at"]), release["id"]), default=None)


def shipped_path(path):
    parts = path.split("/")
    filename = parts[-1]
    if "tests" in parts or "__tests__" in parts or filename == "tests.rs":
        return False
    if re.search(r"\.(test|spec)\.[cm]?[jt]sx?$", filename):
        return False
    if path in BUILD_FILES or path.startswith(BUILD_PREFIXES):
        return True
    if "/" not in path and path.startswith(CONFIG_PREFIXES):
        return path != "tsconfig.test.json"
    return path.startswith("src-tauri/") and not filename.endswith(".md")


def remove_cargo_version(data, path):
    if path == MANIFEST:
        data["package"].pop("version", None)
    else:
        for package in data["package"]:
            if package["name"] == "rusty-log-explorer" and "source" not in package:
                package.pop("version", None)
    return data


def material_paths(previous, candidate):
    # A rename out of a shipped directory still removes a shipped input.
    paths = run("git", "diff", "--name-only", "--no-renames", "-z", previous, candidate, "--")
    material = []
    for path in paths.decode("utf-8").rstrip("\0").split("\0"):
        if not shipped_path(path):
            continue
        if path in (MANIFEST, LOCKFILE):
            try:
                before = remove_cargo_version(read_toml(previous, path), path)
                after = remove_cargo_version(read_toml(candidate, path), path)
            except subprocess.CalledProcessError:
                pass  # An added or removed build input is material.
            else:
                if before == after:
                    continue
        material.append(path)
    return material


def check_bump(previous, candidate, material):
    old_version, new_version = parse_version(previous), parse_version(candidate)
    if new_version <= old_version:
        raise ValueError(f"Version {candidate} must be newer than the last published version {previous}.")
    if material and new_version[:2] <= old_version[:2]:
        raise ValueError(f"Changes to shipped inputs require at least a minor bump from {previous}: "
                         + ", ".join(material))


def require_ancestor(ancestor, descendant, message):
    result = subprocess.run(["git", "merge-base", "--is-ancestor", ancestor, descendant], check=False)
    if result.returncode == 1:
        raise ValueError(message)
    result.check_returncode()


def remote_refs(*refs):
    output = run("git", "ls-remote", "origin", *refs).decode("utf-8")
    return dict(line.split("\t")[::-1] for line in output.splitlines())


def check_release(candidate, tag, repository):
    version = cargo_version(candidate)
    if tag != f"v{version}":
        raise ValueError(f"Requested tag {tag!r} must match Cargo.toml as v{version}.")

    # A GitHub Release is separate from its Git tag. Use the publication date
    # across all pages, since the API's /latest endpoint can select by creation.
    pages = json.loads(run("gh", "api", "--paginate", "--slurp",
                           f"repos/{repository}/releases?per_page=100"))
    releases = [release for page in pages for release in page]
    release = latest_stable(releases)
    if release is None:
        raise ValueError("No published stable release. Use the preserved v0.1.0 installer for "
                         "the first release before generating a release candidate.")
    baseline_tag = release["tag_name"]
    if not baseline_tag.startswith("v"):
        raise ValueError(f"Published stable baseline needs a vX.Y.Z tag, got {baseline_tag!r}.")
    baseline_version = baseline_tag[1:]
    parse_version(baseline_version)

    previous_ref = "refs/tags/" + baseline_tag
    candidate_ref = "refs/tags/" + tag
    main_ref = "refs/heads/main"
    refs = remote_refs(main_ref, previous_ref, previous_ref + "^{}", candidate_ref)
    if candidate_ref in refs or any(entry["tag_name"] == tag for entry in releases):
        raise ValueError(f"Tag {tag} is already used.")
    main = refs.get(main_ref)
    previous = refs.get(previous_ref + "^{}", refs.get(previous_ref))
    if main is None or previous is None:
        raise ValueError("Remote main or the published baseline tag is missing.")
    require_ancestor(candidate, main, f"{candidate} is outside origin/main.")
    require_ancestor(previous, candidate, f"{baseline_tag} is outside the candidate's history.")
    if cargo_version(previous) != baseline_version:
        raise ValueError(f"Published baseline {baseline_tag} disagrees with its Cargo.toml.")

    material = material_paths(previous, candidate)
    check_bump(baseline_version, version, material)
    return {
        "tag": baseline_tag, "sha": previous, "releaseId": release["id"],
        "publishedAt": release["published_at"], "materialPaths": material,
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--commit", required=True)
    cli.add_argument("--tag")
    cli.add_argument("--repository")
    cli.add_argument("--plan", required=True, type=Path)
    cli.add_argument("--recheck", action="store_true")
    args = cli.parse_args()
    if SHA.fullmatch(args.commit) is None:
        cli.error("--commit must be a full 40-character lowercase commit SHA")
    if bool(args.tag) != bool(args.repository) or (args.recheck and not args.tag):
        cli.error("provide both --repository and --tag for a release or recheck")
    try:
        candidate = args.commit
        tree = run("git", "rev-parse", candidate + "^{tree}").decode().strip()
        version = cargo_version(candidate)
        baseline = check_release(candidate, args.tag, args.repository) if args.tag else None
        plan = {"commit": candidate, "tree": tree, "version": version, "tag": args.tag, "baseline": baseline}
        if args.recheck:
            if json.loads(args.plan.read_text(encoding="utf-8")) != plan:
                raise ValueError("The release baseline changed while the candidate was being built. Run again.")
        else:
            args.plan.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    except (ValueError, KeyError, subprocess.CalledProcessError) as error:
        cli.exit(1, f"Release gate failed: {error}\n")


if __name__ == "__main__":
    main()
