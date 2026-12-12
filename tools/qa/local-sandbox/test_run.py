"""Offline checks. No desktop, Sandbox, downloads, or real package needed."""
import io
import json
from pathlib import Path
from subprocess import CalledProcessError
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
from zipfile import ZipFile

import run


class SandboxTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.app = self.home / run.APP
        self.app.write_bytes(b"mock application")
        sha = run.digest(self.app)
        tools = {name: ("example", sha) for name in run.TOOLS}
        self.enterContext(patch.object(run, "TOOLS", tools))
        self.download = self.enterContext(patch.object(run, "urlopen", side_effect=lambda *a, **k: io.BytesIO(self.app.read_bytes())))
        run.setup(self.home)

    def test_setup_reuses_repairs_and_rejects_bad_downloads(self):
        other = self.home / "cache" / "unrelated"
        other.write_bytes(b"keep")
        run.setup(self.home)
        self.assertEqual(self.download.call_count, 2)
        cached = next(self.home.glob("cache/*/node.exe"))
        cached.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "stale"):
            run.prepare(self.home, self.app, "smoke")
        run.setup(self.home)
        self.assertEqual(run.digest(cached), run.digest(self.app))
        self.download.side_effect = lambda *a, **k: io.BytesIO(b"wrong bytes")
        cached.unlink()
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            run.setup(self.home)
        self.assertFalse(cached.exists())
        self.assertEqual(other.read_bytes(), b"keep")

    def test_isolation_and_staging(self):
        for suite in ("library", "smoke"):
            folder, manifest = run.prepare(self.home, self.app, suite)
            config = ET.fromstring(run.configuration(folder))
            self.assertEqual(config.findtext("Networking"), "Disable")
            self.assertEqual(config.findtext("ClipboardRedirection"), "Disable")
            self.assertEqual([(Path(f.findtext("HostFolder")), f.findtext("ReadOnly"))
                              for f in config.findall("MappedFolders/MappedFolder")],
                             [(folder / "input", "true"), (folder / "evidence", "false")])
            with ZipFile(folder / "input/payload.zip") as archive:
                self.assertEqual(archive.read("app/" + run.APP), self.app.read_bytes())
                self.assertEqual("python.zip" in archive.namelist(), suite == "library")
                for path in [run.SHARED[0]] + (["tools/qa/library/check.mjs"] if suite == "library" else []):
                    source = archive.read(path).decode()
                    self.assertIn(manifest["id"], source)
                    self.assertIn("WDAGUtilityAccount", source)
                    self.assertNotIn("GITHUB_ACTIONS", source)
                    self.assertIn(run.HOSTED, (run.ROOT / path).read_text(encoding="utf-8"))
        with self.assertRaisesRegex(ValueError, "guard changed"):
            run.guest_module("upstream change", "fake")

    def test_reject_incomplete_stale_and_failed_results(self):
        folder, manifest = run.prepare(self.home, self.app, "smoke")
        out = folder / "evidence"
        result = dict(manifest, status="passed", exitCode=0, step="smoke", error=None)
        for changes in ({"id": "old"}, {"sha256": "incorrect"}, {"status": "failed"}, {"exitCode": 1}):
            (out / "result.json").write_text(json.dumps(result | changes))
            with self.assertRaises((ValueError, RuntimeError)):
                run.verify(folder, manifest)
        (out / "result.json").write_text(json.dumps(result))
        with self.assertRaises(FileNotFoundError):
            run.verify(folder, manifest)
        report = dict(revision="local-" + manifest["checkout"], sourceRow=1, preview={"mapDisabled": True})
        (out / "smoke.json").write_text(json.dumps(report))
        (out / "startup.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        with self.assertRaisesRegex(ValueError, "screenshot"):
            run.verify(folder, manifest)

    @patch("subprocess.Popen")
    @patch("subprocess.run")
    def test_session_ownership(self, command, popen):
        popen.return_value.poll.return_value = None
        with self.assertRaises(TimeoutError):
            run.launch("wsb", self.home, {"id": "ours"}, 0)
        self.assertEqual(command.call_args.args[0], ["wsb", "stop", "--id", "ours"])
        command.reset_mock()
        command.side_effect = CalledProcessError(1, "wsb")
        with self.assertRaises(CalledProcessError):
            run.launch("wsb", self.home, {"id": "unowned"}, 1)
        command.assert_called_once()


if __name__ == "__main__":
    unittest.main()
