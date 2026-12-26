import json
import subprocess
import unittest
from unittest.mock import patch

from checks import CONTROL_JOBS, POLICY, changed_paths, choose_checks, verify


class RoutingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.policy = json.loads(POLICY.read_text(encoding="utf-8"))
        cls.full = {"desktop", *cls.policy["packaged"]}

    def route(self, *paths):
        jobs, _ = choose_checks(self.policy, "pull_request", paths)
        return set(jobs)

    def test_docs_only(self):
        for path in ("README.md", "docs/future-runbook.md", "fixtures/models/decoder/mix-followup/README.md"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path), set())

    def test_ignore_only_runs_no_optional_jobs(self):
        self.assertEqual(self.route(".gitignore", "src-tauri/.gitignore"), set())
        self.assertEqual(self.route(".gitignore", "README.md"), set())
        self.assertEqual(self.route(".gitignore", "src-tauri/src/voice_synthesis/new_engine.rs"),
                         {"desktop", "packaged-voice-pack"})

    def test_project_metadata_on_pr_and_main(self):
        for event in ("pull_request", "push"):
            with self.subTest(event=event):
                metadata = [".github/ISSUE_TEMPLATE/new.yml", "src-tauri/.gitignore"]
                self.assertEqual(choose_checks(self.policy, event, metadata)[0], [])
                self.assertEqual(choose_checks(self.policy, event, metadata + ["README.md"])[0],
                                 [])

    def test_new_file_in_owned_directory(self):
        self.assertEqual(self.route("src-tauri/src/voice_synthesis/new_engine.rs"),
                         {"desktop", "packaged-voice-pack"})

    def test_flight_history_and_shared_recordings(self):
        for path in ("src/trends/monitor.ts", "src-tauri/src/library/watch.rs"):
            self.assertEqual(self.route(path), {"desktop", "packaged-library", "packaged-flight-logs"})
        for path in ("src/flight-history/workspace.ts", "src-tauri/src/flight_logs/history.rs"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path), {"desktop", "packaged-flight-logs"})
                self.assertEqual(self.route(path, "src-tauri/src/telemetry.rs"),
                                 self.full | {"release-preview"})

    def test_qa_fixtures_and_helpers_select_their_consumers(self):
        self.assertEqual(self.route("tools/qa/chart/check.ps1"), {"desktop", "packaged-chart"})
        self.assertEqual(self.route("tools/qa/library/fixtures.py"),
                         {"desktop", "packaged-library", "packaged-openstreetmap"})
        self.assertEqual(self.route("tools/qa/shared/native-picker.ps1"), self.full | {"release-preview"})
        self.assertEqual(self.route("tools/qa/README.md"), set())

    def test_union_of_independent_and_shared_routes(self):
        self.assertEqual(self.route("AGENTS.md", "src-tauri/src/voice_synthesis/new_engine.rs",
                                    "src-tauri/src/flight_archive/new_writer.rs"),
                         {"desktop", "packaged-flight-logs", "packaged-library",
                          "packaged-voice-pack"})

    def test_model_explorer_selects_its_packaged_check(self):
        for path in (
            "src/models/index.ts",
            "src-tauri/src/models/mod.rs",
            "src-tauri/crates/ethos-model/src/lib.rs",
            "src-tauri/crates/ethos-model/Cargo.toml",
            "src-tauri/crates/ethos-model-validation/src/lib.rs",
            "src-tauri/crates/ethos-model-validation/Cargo.toml",
            "fixtures/models/model.bin",
            "fixtures/models/manifest.json",
            "fixtures/models/simulator/runtime.test.cjs",
            "tools/qa/models/check.mjs",
            "tools/qa/models/coverage-fixtures.py",
        ):
            with self.subTest(path=path):
                self.assertEqual(self.route(path), {"desktop", "packaged-models"})

    def test_model_explorer_combines_with_independent_routes(self):
        self.assertEqual(
            self.route("src-tauri/crates/ethos-model/src/lib.rs",
                       "src-tauri/src/voice_synthesis/new_engine.rs",
                       "docs/models/FORMAT.md"),
            {"desktop", "packaged-models", "packaged-voice-pack"},
        )

    def test_shared_workspace_inputs_and_unknown_crates_use_full_windows(self):
        for path in ("src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
                     "src-tauri/crates/ethos-model-extra/src/lib.rs"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path), self.full | {"release-preview"})
                self.assertEqual(self.route("src-tauri/crates/ethos-model/src/lib.rs", path),
                                 self.full | {"release-preview"})

    def test_site_frontend_directory_includes_replay_and_offline_maps(self):
        for path in ("src/sites/new_layer.ts", "src/sites/reception-cubes.ts"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path),
                                 {"desktop", "packaged-library", "packaged-site-maps",
                                  "packaged-openstreetmap"})

    def test_library_shares_rust_directories_with_flight_logs_and_site_maps(self):
        for directory in ("flight_archive", "flight_detection", "logbook"):
            with self.subTest(directory=directory):
                self.assertEqual(self.route(f"src-tauri/src/{directory}/new_file.rs"),
                                 {"desktop", "packaged-library", "packaged-flight-logs"})
        self.assertEqual(self.route("src-tauri/src/site_index/new_source.rs"),
                         {"desktop", "packaged-library", "packaged-site-maps"})

    def test_unknown_shared_and_empty_use_full_windows(self):
        for path in (".gitattributes", "src/new_feature.ts", "src/main.ts",
                     "docs/generator.py", "src/map-check/imagery-cache.ts"):
            with self.subTest(path=path):
                self.assertEqual(self.route("src-tauri/src/voice_synthesis/new_engine.rs", path),
                                 self.full | {"release-preview"})
        self.assertEqual(self.route(), self.full)

    def test_packaging_and_policy_route_to_release_preview(self):
        for path in ("NOTICE.md", "tools/ci/policy.json", ".github/workflows/windows.yml", "package-lock.json"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path), self.full | {"release-preview"})
        self.assertEqual(self.route("tools/release/release_gate.py"), {"desktop", "release-preview"})

    def test_main_push_keeps_full_windows_suite(self):
        for paths in ([], ["src/sites/new_layer.ts"], ["tools/release/release_gate.py"],
                      ["NOTICE.md"], ["src/new_module.ts"],
                      ["src-tauri/crates/ethos-model-validation/src/lib.rs"],
                      ["fixtures/models/simulator/runtime.test.cjs"]):
            with self.subTest(paths=paths):
                self.assertEqual(set(choose_checks(self.policy, "push", paths)[0]), self.full)
        self.assertEqual(set(choose_checks(self.policy, "push", ["README.md", "src/main.ts"])[0]),
                         self.full)

    @patch("checks.git")
    def test_merge_diff_covers_old_and_new_path(self, git):
        git.side_effect = [
            b"merge base head\n",
            b"src-tauri/src/voice_synthesis/old.rs\0src-tauri/src/flight_archive/new_writer.rs\0",
        ]
        self.assertEqual(self.route(*changed_paths("pull_request", "merge", "")),
                         {"desktop", "packaged-flight-logs", "packaged-library", "packaged-voice-pack"})
        git.assert_called_with("diff", "--name-only", "--no-renames", "-z", "base", "merge", "--")

    @patch("checks.git", return_value=b"head base\n")
    def test_selector_rejects_non_merge_checkout(self, _git):
        with self.assertRaisesRegex(ValueError, "two-parent"):
            changed_paths("pull_request", "head", "")

    @patch("checks.git")
    def test_push_compares_entire_range(self, git):
        before = "1" * 40
        git.side_effect = [b"head\n", before.encode(), b"README.md\0src/sites/new_layer.ts\0"]
        paths = changed_paths("push", "head", before)
        self.assertEqual(set(choose_checks(self.policy, "push", paths)[0]), self.full)
        git.assert_called_with("diff", "--name-only", "--no-renames", "-z", before, "head", "--")

    @patch("checks.git")
    def test_missing_push_base_falls_back_to_full(self, git):
        for before in ("", "0" * 40, "1" * 40):
            with self.subTest(before=before):
                git.side_effect = [b"head\n", subprocess.CalledProcessError(1, "git")]
                paths = changed_paths("push", "head", before)
                self.assertEqual(set(choose_checks(self.policy, "push", paths)[0]), self.full)


class VerificationTests(unittest.TestCase):
    def setUp(self):
        self.policy = json.loads(POLICY.read_text(encoding="utf-8"))
        self.results = {job: {"result": "skipped"} for job in CONTROL_JOBS | set(self.policy["packaged"])}
        self.results["plan"] = {"result": "success", "outputs": {"selected": '["desktop"]'}}
        self.results["desktop"]["result"] = "success"

    def test_selected_success_and_intentionally_skipped_jobs_pass(self):
        verify(self.policy, self.results)

    def test_selected_failure_cancellation_or_skip_fails(self):
        for result in ("failure", "cancelled", "skipped"):
            with self.subTest(result=result), self.assertRaisesRegex(ValueError, f"got {result}"):
                self.results["desktop"]["result"] = result
                verify(self.policy, self.results)

    def test_missing_result_or_failed_selector_fails(self):
        without_desktop = dict(self.results)
        del without_desktop["desktop"]
        with self.assertRaisesRegex(ValueError, "job roster"):
            verify(self.policy, without_desktop)
        self.results["plan"]["result"] = "failure"
        with self.assertRaisesRegex(ValueError, "selection did not pass"):
            verify(self.policy, self.results)

    def test_empty_selection_requires_every_optional_job_to_be_skipped(self):
        self.results["plan"]["outputs"]["selected"] = "[]"
        with self.assertRaisesRegex(ValueError, "desktop: expected skipped"):
            verify(self.policy, self.results)
        self.results["desktop"]["result"] = "skipped"
        verify(self.policy, self.results)

    def test_invalid_selection_cannot_pass(self):
        self.results["plan"]["outputs"]["selected"] = "null"
        with self.assertRaisesRegex(ValueError, "selection is invalid"):
            verify(self.policy, self.results)


if __name__ == "__main__":
    unittest.main()
