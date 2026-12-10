"""Check the Windows release version against the last published stable release."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import subprocess
import tomllib


NUMBER = r"(?:0|[1-9][0-9]*)"
STABLE = re.compile(rf"{NUMBER}\.{NUMBER}\.{NUMBER}", re.ASCII)
SHA = re.compile(r"[0-9a-f]{40}", re.ASCII)


def run(*args):
    return subprocess.check_output(args)


def parse_version(value):
    if not isinstance(value, str) or STABLE.fullmatch(value) is None:
        raise ValueError(f"Expected a stable X.Y.Z version, got {value!r}.")
    return tuple(map(int, value.split(".")))


def cargo_version(commit):
    manifest = run("git", "show", f"{commit}:src-tauri/Cargo.toml").decode("utf-8")
    version = tomllib.loads(manifest)["package"]["version"]
    parse_version(version)
    return version


def latest_stable(releases):
    stable = (
        release for release in releases
        if not release["draft"] and not release["prerelease"] and release["published_at"]
    )
    return max(stable, key=lambda release: (datetime.fromisoformat(release["published_at"]), release["id"]), default=None)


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
    if parse_version(version) <= parse_version(baseline_version):
        raise ValueError(f"Version {version} must be newer than the last published version {baseline_version}.")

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

    return {
        "tag": baseline_tag, "sha": previous, "releaseId": release["id"],
        "publishedAt": release["published_at"],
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
