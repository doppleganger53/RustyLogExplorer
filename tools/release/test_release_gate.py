import contextlib
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from release_gate import check_release, latest_stable, parse_version


def release(number, tag, date, *, draft=False, prerelease=False):
    return {"id": number, "tag_name": tag, "published_at": date, "draft": draft, "prerelease": prerelease}


class PolicyTests(unittest.TestCase):
    def test_stable_versions(self):
        self.assertEqual(parse_version("1.10.42"), (1, 10, 42))
        for invalid in ["v0.1.0", "0.1", "0.01.0", "0.1.0-rc.1", "0.1.0+build", "0.1.0\n"]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_version(invalid)

    def test_latest_stable_is_ordered_by_publication(self):
        previous = release(3, "v4.0.0", "2026-10-07T09:00:00Z")
        selected = release(1, "v4.1.0", "2026-10-08T09:00:00Z")
        draft = release(4, "v5.0.0", None, draft=True)
        prerelease = release(5, "v6.0.0", "2026-10-09T09:00:00Z", prerelease=True)
        self.assertIs(latest_stable([prerelease, previous, selected, draft]), selected)
        self.assertIsNone(latest_stable([draft, prerelease]))


class ReleaseHistoryTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(TemporaryDirectory())
        self.enterContext(contextlib.chdir(temporary))
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "release-test@example.invalid")
        self.git("config", "user.name", "Release policy test")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "commit.gpgsign", "false")
        self.version("0.1.0")
        self.write("src/app.ts", "export const samplesPerSecond = 10;\n")
        self.previous = self.commit()
        self.published = release(1, "v0.1.0", "2026-10-07T09:00:00Z")

    @staticmethod
    def git(*args):
        return subprocess.check_output(["git", *args]).decode().strip()

    @staticmethod
    def write(path, contents):
        file = Path(path)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(contents, encoding="utf-8", newline="\n")

    def version(self, version):
        self.write("src-tauri/Cargo.toml", f'[package]\nname = "rusty-log-explorer"\nversion = "{version}"\n')
        self.write("src-tauri/Cargo.lock", f'[[package]]\nname = "rusty-log-explorer"\nversion = "{version}"\n')

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "Change")
        return self.git("rev-parse", "HEAD")

    def gate(self, candidate, tag, *, main=None, previous=None, releases=None, existing=None):
        all_releases = [self.published] if releases is None else releases
        remote = {"refs/heads/main": main or candidate, "refs/tags/v0.1.0^{}": previous or self.previous}
        if existing:
            remote[f"refs/tags/{existing}"] = candidate

        def command(*args):
            if args[0] == "gh":
                self.assertIn("--paginate", args)
                return json.dumps([[release] for release in all_releases]).encode()
            return subprocess.check_output(args)

        with patch("release_gate.run", side_effect=command), patch("release_gate.remote_refs", return_value=remote):
            return check_release(candidate, tag, "example/rusty")

    def test_shipped_source_change_allows_patch_minor_or_major(self):
        self.write("src/app.ts", "export const samplesPerSecond = 20;\n")
        for version in ["0.1.1", "0.2.0", "1.0.0"]:
            with self.subTest(version=version):
                self.version(version)
                candidate = self.commit()
                self.assertEqual(self.gate(candidate, f"v{version}")["sha"], self.previous)

    def test_equal_and_older_versions_are_rejected(self):
        self.write("src/app.ts", "export const samplesPerSecond = 20;\n")
        for version in ["0.1.0", "0.0.9"]:
            with self.subTest(version=version):
                self.version(version)
                candidate = self.commit()
                with self.assertRaisesRegex(ValueError, "must be newer than the last published version"):
                    self.gate(candidate, f"v{version}")

    def test_release_history_and_tag_validation(self):
        self.version("0.2.0")
        candidate = self.commit()
        tags = [
            release(6, "v0.1.99", "2026-10-09T09:00:00Z", prerelease=True),
            self.published,
            release(9, "v0.3.0", None, draft=True),
        ]
        self.git("tag", "v99.0.0")
        self.assertEqual(self.gate(candidate, "v0.2.0", releases=tags)["sha"], self.previous)
        with self.assertRaisesRegex(ValueError, "No published stable release"):
            self.gate(candidate, "v0.2.0", releases=[tags[0], tags[2]])
        with self.assertRaisesRegex(ValueError, re.escape("match Cargo.toml as v0.2.0")):
            self.gate(candidate, "v0.2.1")
        with self.assertRaisesRegex(ValueError, "already used"):
            self.gate(candidate, "v0.2.0", existing="v0.2.0")
        with self.assertRaisesRegex(ValueError, "already used"):
            self.gate(candidate, "v0.2.0", releases=[*tags, release(10, "v0.2.0", None, draft=True)])

    def test_candidate_and_baseline_lineage(self):
        self.version("0.2.0")
        candidate = self.commit()
        self.git("switch", "--detach", self.previous)
        self.write("README.md", "divergent")
        unrelated = self.commit()
        with self.assertRaisesRegex(ValueError, "outside origin/main"):
            self.gate(candidate, "v0.2.0", main=unrelated)
        with self.assertRaisesRegex(ValueError, "outside the candidate's history"):
            self.gate(candidate, "v0.2.0", previous=unrelated)


if __name__ == "__main__":
    unittest.main()
