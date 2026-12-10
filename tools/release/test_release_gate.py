import contextlib
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from release_gate import check_bump, check_release, latest_stable, material_paths, parse_version, shipped_path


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

    def test_material_changes_require_minor_or_major(self):
        for version in ["0.1.9", "0.2.9", "0.3.4"]:
            with self.subTest(version=version), self.assertRaises(ValueError):
                check_bump("0.3.4", version, [])
        check_bump("0.3.4", "0.3.5", [])
        with self.assertRaisesRegex(ValueError, "minor bump"):
            check_bump("0.3.4", "0.3.5", ["src/main.ts"])
        check_bump("0.3.4", "0.4.0", ["src/main.ts"])
        check_bump("0.3.4", "1.0.0", ["src/main.ts"])

    def test_current_shipped_inputs_and_test_paths(self):
        for path in [
            "src/main.ts", "src/map-check/imagery.jpg", "src-tauri/src/main.rs", "vite.config.ts",
            "src-tauri/icons/icon.ico", "src-tauri/capabilities/default.json", "src-tauri/tauri.windows.conf.json",
            "public/cursor.webp", "package-lock.json", ".cargo/config.toml", "src-tauri/build.rs",
            "licenses/hound.txt", "NOTICE.md", "src-tauri/windows/installer.nsi",
        ]:
            with self.subTest(path=path):
                self.assertTrue(shipped_path(path))
        for path in [
            "README.md", "tools/qa/README.md", "fixtures/midnight.csv", ".github/workflows/windows.yml",
            "tsconfig.test.json", "tests/flight-map-track.test.mjs", "src-tauri/src/site_index/tests.rs",
            "src-tauri/tests/fixtures/opentx-synthetic.log", "src/utils.test.ts", "src/__tests__/map.ts",
        ]:
            with self.subTest(path=path):
                self.assertFalse(shipped_path(path))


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
        self.write("src/app.ts", "initial")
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

    def test_docs_test_paths_and_version_only_allow_patch(self):
        self.version("0.1.1")
        self.write("README.md", "new docs")
        self.write("src-tauri/src/module/tests.rs", "new test")
        candidate = self.commit()
        self.assertEqual(material_paths(self.previous, candidate), [])
        self.assertEqual(self.gate(candidate, "v0.1.1")["materialPaths"], [])

    def test_package_dependencies_and_renamed_shipped_files_are_material(self):
        self.version("0.1.1")
        with Path("src-tauri/Cargo.toml").open("a", encoding="utf-8") as file:
            file.write('[dependencies]\naudit = "2.0"\n')
        self.git("mv", "src/app.ts", "example.ts")
        candidate = self.commit()
        paths = ["src-tauri/Cargo.toml", "src/app.ts"]
        self.assertEqual(material_paths(self.previous, candidate), paths)
        with self.assertRaisesRegex(ValueError, "minor bump"):
            self.gate(candidate, "v0.1.1")
        self.version("0.2.0")
        Path("src-tauri/Cargo.toml").write_text(
            '[package]\nname = "rusty-log-explorer"\nversion = "0.2.0"\n[dependencies]\naudit = "2.0"\n',
            encoding="utf-8",
        )
        newer = self.commit()
        self.assertEqual(self.gate(newer, "v0.2.0")["materialPaths"], paths)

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
