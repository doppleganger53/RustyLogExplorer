"""Select checks and verify the conclusions for the exact tree under test."""

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
from urllib.parse import unquote, urlsplit


POLICY = Path(__file__).with_name("policy.json")
CONTROL_JOBS = {"plan", "desktop", "documentation", "release-preview"}
LINK = re.compile(r"\[[^\]\n]*\]\((?:<([^>\n]+)>|([^)\s]+))\)")
HEADING = re.compile(r"^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$")
FENCE = re.compile(r"^ {0,3}(\x60{3,}|~{3,})")


def matches(path, patterns):
    return any(path.startswith(pattern) if pattern.endswith("/") else path == pattern
               for pattern in patterns)


def documentation(path, policy):
    return path.endswith(".md") and matches(path, policy["docs"])


def choose_checks(policy, event, paths):
    packaged = policy["packaged"]
    if set(packaged) & CONTROL_JOBS:
        raise ValueError("Packaged and control job IDs must be distinct")
    full = {"desktop", *packaged}
    if event not in {"pull_request", "push"}:
        raise ValueError(f"Unsupported CI event: {event}")
    if not paths:
        return sorted(full), {"empty or unavailable diff": sorted(full)}

    selected = set()
    reasons = {}
    for path in sorted(set(paths)):
        if (PurePosixPath(path).name in policy["metadata_only_names"]
                or matches(path, policy["metadata_only"])):
            jobs = set()
            reason = "repository metadata"
        elif documentation(path, policy):
            jobs = {"documentation"}
            reason = "documentation"
        elif matches(path, policy["release_only"]):
            jobs = {"desktop", "release-preview"} if event == "pull_request" else set(full)
            reason = "release tooling"
        else:
            affected = {job for job, patterns in packaged.items() if matches(path, patterns)}
            jobs = {"desktop", *affected} if affected and event == "pull_request" else set(full)
            reason = "known workflow" if affected else "shared or unknown input"
            if not affected and event == "pull_request":
                jobs.add("release-preview")
        selected.update(jobs)
        reasons[path] = {"reason": reason, "jobs": sorted(jobs)}
    return sorted(selected), reasons


def git(*arguments):
    return subprocess.check_output(["git", *arguments])


def changed_paths(event, commit, before):
    if event == "push":
        if git("rev-parse", "HEAD").decode().strip() != commit:
            raise ValueError("Expected the exact push checkout")
        if not re.fullmatch(r"[0-9a-f]{40}", before) or before == "0" * 40:
            return []
        try:
            base = git("rev-parse", "--verify", "--quiet", before + "^{commit}").decode().strip()
        except subprocess.CalledProcessError:
            return []
        return diff_paths(base, commit)
    if event != "pull_request":
        raise ValueError(f"Unsupported CI event: {event}")
    head, *parents = git("rev-list", "--parents", "-n", "1", "HEAD").decode().split()
    if head != commit or len(parents) != 2:
        raise ValueError("Expected the exact two-parent PR merge checkout")
    return diff_paths(parents[0], head)


def diff_paths(base, head):
    # Treat a rename as removal plus addition so both owners are checked.
    data = git("diff", "--name-only", "--no-renames", "-z", base, head, "--")
    return [os.fsdecode(path) for path in data.split(b"\0") if path]


def verify(policy, needs):
    possible = CONTROL_JOBS | set(policy["packaged"])
    if set(needs) != possible:
        raise ValueError("Verification dependencies do not match the policy job roster")
    plan = needs["plan"]
    if plan["result"] != "success":
        raise ValueError(f"Check selection did not pass ({plan['result']})")
    selected = json.loads(plan["outputs"]["selected"])
    if (not isinstance(selected, list) or
            any(not isinstance(job, str) or job not in possible - {"plan"} for job in selected) or
            len(selected) != len(set(selected))):
        raise ValueError("Check selection is invalid")
    errors = []
    for job in sorted(possible - {"plan"}):
        actual = needs[job]["result"]
        expected = "success" if job in selected else "skipped"
        if actual != expected:
            errors.append(f"{job}: expected {expected}, got {actual}")
    if errors:
        raise ValueError("\n".join(errors))


def markdown_lines(path):
    fence = None
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        marker = FENCE.match(line)
        if fence:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence):
                if not line[marker.end():].strip():
                    fence = None
        elif marker:
            fence = marker[1]
        else:
            yield line


def anchors(path):
    seen = set()
    for line in markdown_lines(path):
        heading = HEADING.match(line)
        if heading:
            text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", heading[1]).lower()
            slug = re.sub(r"[^\w -]", "", text).replace(" ", "-")
            anchor = slug
            suffix = 1
            while anchor in seen:
                anchor = f"{slug}-{suffix}"
                suffix += 1
            seen.add(anchor)
    return seen


def check_docs(policy, paths):
    root = Path.cwd()
    errors = []
    for path in paths:
        if not documentation(path, policy):
            continue
        source = root / PurePosixPath(path)
        if not source.is_file():
            continue
        for line in markdown_lines(source):
            for match in LINK.finditer(line):
                link = match[1] or match[2]
                target = urlsplit(link)
                if target.scheme or target.netloc:
                    continue
                destination = unquote(target.path)
                expected = (root / destination.lstrip("/") if destination.startswith("/")
                            else source.parent / destination if destination else source)
                if not expected.exists():
                    errors.append(f"{path}: missing local target {link}")
                elif target.fragment and expected.suffix.lower() == ".md":
                    if unquote(target.fragment) not in anchors(expected):
                        errors.append(f"{path}: missing Markdown anchor {link}")
    if errors:
        raise ValueError("\n".join(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("select", "verify", "docs"))
    args = parser.parse_args()
    try:
        policy = json.loads(POLICY.read_text(encoding="utf-8"))
        if args.operation in {"select", "docs"}:
            event = os.environ["GITHUB_EVENT_NAME"]
            paths = changed_paths(event, os.environ["GITHUB_SHA"], os.environ.get("PUSH_BEFORE", ""))
        if args.operation == "select":
            selected, reasons = choose_checks(policy, event, paths)
            print(json.dumps({"selected": selected, "reasons": reasons}, indent=2))
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                print("selected=" + json.dumps(selected), file=output)
        elif args.operation == "verify":
            verify(policy, json.loads(os.environ["JOB_RESULTS"]))
            print("Every selected check passed.")
        else:
            check_docs(policy, paths)
            print("Local documentation links and Markdown anchors resolve.")
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"CI {args.operation} failed: {error}\n")


if __name__ == "__main__":
    main()
