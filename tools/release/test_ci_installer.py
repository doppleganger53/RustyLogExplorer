import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from ci_installer import EXECUTABLE, RECEIPT, find_main_artifact, installer_path, sha256, verify_build


SOURCE = {"commit": "a" * 40, "tree": "b" * 40, "version": "0.1.1"}


class ArtifactLookupTests(unittest.TestCase):
    def setUp(self):
        self.repository = "owner/repo"
        self.workflow = {
            "id": 42, "head_sha": SOURCE["commit"], "head_branch": "main",
            "event": "push", "status": "completed", "conclusion": "success",
        }
        self.artifact = {
            "id": 89, "name": "RustyLogExplorer-Windows-x64-ci-1",
            "expired": False, "digest": "sha256:" + "c" * 64,
            "workflow_run": {"id": 42, "head_sha": SOURCE["commit"]},
        }

    @patch("ci_installer.api_pages")
    def test_only_exact_successful_main_push_supplies_a_retained_artifact(self, api):
        api.side_effect = [
            [{"workflow_runs": [
                dict(self.workflow, head_sha="d" * 40), dict(self.workflow, event="pull_request"),
                dict(self.workflow, conclusion="failure"), self.workflow,
            ]}],
            [{"artifacts": [
                dict(self.artifact, id=90, expired=True),
                dict(self.artifact, id=91, name="RustyLogExplorer-chart-comparison"),
                self.artifact,
            ]}],
        ]
        self.assertEqual(find_main_artifact(self.repository, SOURCE["commit"]),
                         {"id": 89, "runId": 42, "sha256": "c" * 64})
        self.assertIn("/workflows/windows.yml/runs?branch=main&event=push&status=success&head_sha=",
                      api.call_args_list[0].args[0])
        self.assertIn("/runs/42/artifacts?", api.call_args_list[1].args[0])

    @patch("ci_installer.api_pages")
    def test_expired_and_legacy_artifacts_allow_a_fresh_build(self, api):
        api.side_effect = [
            [{"workflow_runs": [self.workflow]}],
            [{"artifacts": [
                dict(self.artifact, expired=True),
                dict(self.artifact, name="RustyLogExplorer-Windows-x64"),
            ]}],
        ]
        self.assertIsNone(find_main_artifact(self.repository, SOURCE["commit"]))

    @patch("ci_installer.api_pages")
    def test_inconsistent_producer_fails_instead_of_rebuilding(self, api):
        api.side_effect = [
            [{"workflow_runs": [self.workflow]}],
            [{"artifacts": [dict(self.artifact, workflow_run={"id": 43, "head_sha": SOURCE["commit"]})]}],
        ]
        with self.assertRaisesRegex(ValueError, "metadata disagrees"):
            find_main_artifact(self.repository, SOURCE["commit"])


class PackageVerificationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.archive = self.root / "build.zip"
        self.installer = installer_path(SOURCE["version"])
        self.package = {self.installer: b"installer test bytes", EXECUTABLE: b"standalone test bytes"}
        self.receipt = {
            **SOURCE, "runId": "42",
            "files": {name: hashlib.sha256(data).hexdigest() for name, data in self.package.items()},
        }

    def archive_package(self):
        with ZipFile(self.archive, "w") as archive:
            archive.writestr(RECEIPT, json.dumps(self.receipt))
            for name, data in self.package.items():
                archive.writestr(name, data)
        return sha256(self.archive)

    def test_verified_artifact_yields_exact_installer_bytes(self):
        output = self.root / "package"
        verify_build(self.archive, output, SOURCE, "42", self.archive_package())
        self.assertEqual((output / self.installer).read_bytes(), self.package[self.installer])

    def test_mismatched_zip_digest_fails(self):
        self.archive_package()
        with self.assertRaisesRegex(ValueError, "ZIP SHA-256"):
            verify_build(self.archive, self.root, SOURCE, "42", "a" * 64)

    def test_wrong_commit_tree_version_or_run_fails(self):
        for key in ("commit", "tree", "version", "runId"):
            with self.subTest(key=key):
                receipt = self.receipt.copy()
                self.receipt[key] = "unexpected"
                with self.assertRaisesRegex(ValueError, "provenance disagrees"):
                    verify_build(self.archive, self.root, SOURCE, "42", self.archive_package())
                self.receipt = receipt

    def test_mismatched_installer_bytes_fail_even_with_valid_zip_digest(self):
        self.package[self.installer] = b"unexpected bytes"
        with self.assertRaisesRegex(ValueError, "package SHA-256 differs"):
            verify_build(self.archive, self.root, SOURCE, "42", self.archive_package())


if __name__ == "__main__":
    unittest.main()
