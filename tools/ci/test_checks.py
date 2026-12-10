import json
import unittest
from unittest.mock import patch

from checks import CONTROL_JOBS, POLICY, choose_checks, merge_diff, verify


class RoutingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.policy = json.loads(POLICY.read_text(encoding="utf-8"))
        cls.full = {"desktop", *cls.policy["packaged"]}

    def route(self, *paths):
        jobs, _ = choose_checks(self.policy, "pull_request", paths)
        return set(jobs)

    def test_docs_only(self):
        self.assertEqual(self.route("README.md", "docs/future-runbook.md"), {"documentation"})

    def test_ignore_only_runs_no_optional_jobs(self):
        self.assertEqual(self.route(".gitignore", "src-tauri/.gitignore"), set())
        self.assertEqual(self.route(".gitignore", "README.md"), {"documentation"})
        self.assertEqual(self.route(".gitignore", "src/voice-pack.ts"),
                         {"desktop", "packaged-milestone-5"})

    def test_new_file_in_owned_directory(self):
        self.assertEqual(self.route("src-tauri/src/voice_synthesis/new_engine.rs"),
                         {"desktop", "packaged-milestone-5"})

    def test_union_of_independent_and_shared_routes(self):
        self.assertEqual(self.route("AGENTS.md", "src-tauri/src/voice_pack.rs",
                                    "src-tauri/src/flight_archive/new_writer.rs"),
                         {"documentation", "desktop", "packaged-milestone-4", "packaged-milestone-5"})
        self.assertEqual(self.route("src/flight-map-basemaps.ts"),
                         {"desktop", "packaged-milestone-2", "packaged-milestone-3", "packaged-openstreetmap"})

    def test_chart_zoom_also_changes_the_replay_scope(self):
        self.assertEqual(self.route("src/box-zoom.ts"),
                         {"desktop", "packaged-acceptance", "packaged-milestone-2"})

    def test_site_basemap_controls_and_offline_grid_are_shared(self):
        for path in ("src/sites-view.ts", "src/sites/controls.ts", "src/sites/reception-cubes.ts"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path),
                                 {"desktop", "packaged-milestone-3", "packaged-openstreetmap"})

    def test_unknown_shared_and_empty_use_full_windows(self):
        for path in (".gitattributes", "src/new_feature.ts", "src/main.ts",
                     "docs/generator.py", "src/map-check/imagery-cache.ts"):
            with self.subTest(path=path):
                self.assertEqual(self.route("src/voice-pack.ts", path), self.full)
        self.assertEqual(self.route(), self.full)

    def test_packaging_and_policy_route_to_release_preview(self):
        for path in ("NOTICE.md", "tools/ci/policy.json", ".github/workflows/windows.yml", "package-lock.json"):
            with self.subTest(path=path):
                self.assertEqual(self.route(path), self.full | {"release-preview"})
        self.assertEqual(self.route("tools/release/release_gate.py"), {"desktop", "release-preview"})

    def test_main_push_keeps_full_windows_suite(self):
        jobs, _ = choose_checks(self.policy, "push", [])
        self.assertEqual(set(jobs), self.full)

    @patch("checks.git")
    def test_merge_diff_covers_old_and_new_path(self, git):
        git.side_effect = [
            b"merge base head\n",
            b"src/voice-pack.ts\0src-tauri/src/flight_archive/new_writer.rs\0",
        ]
        self.assertEqual(self.route(*merge_diff("merge")),
                         {"desktop", "packaged-milestone-4", "packaged-milestone-5"})
        git.assert_called_with("diff", "--name-only", "--no-renames", "-z", "base", "merge", "--")

    @patch("checks.git", return_value=b"head base\n")
    def test_selector_rejects_non_merge_checkout(self, _git):
        with self.assertRaisesRegex(ValueError, "two-parent"):
            merge_diff("head")


class VerificationTests(unittest.TestCase):
    def setUp(self):
        self.policy = json.loads(POLICY.read_text(encoding="utf-8"))
        self.results = {job: {"result": "skipped"} for job in CONTROL_JOBS | set(self.policy["packaged"])}
        self.results["plan"] = {"result": "success", "outputs": {"selected": '["documentation"]'}}
        self.results["documentation"]["result"] = "success"

    def test_selected_success_and_intentionally_skipped_jobs_pass(self):
        verify(self.policy, self.results)

    def test_selected_failure_cancellation_or_skip_fails(self):
        for result in ("failure", "cancelled", "skipped"):
            with self.subTest(result=result), self.assertRaisesRegex(ValueError, f"got {result}"):
                self.results["documentation"]["result"] = result
                verify(self.policy, self.results)

    def test_missing_result_or_failed_selector_fails(self):
        without_documentation = dict(self.results)
        del without_documentation["documentation"]
        with self.assertRaisesRegex(ValueError, "job roster"):
            verify(self.policy, without_documentation)
        self.results["plan"]["result"] = "failure"
        with self.assertRaisesRegex(ValueError, "selection did not pass"):
            verify(self.policy, self.results)

    def test_empty_selection_requires_every_optional_job_to_be_skipped(self):
        self.results["plan"]["outputs"]["selected"] = "[]"
        with self.assertRaisesRegex(ValueError, "documentation: expected skipped"):
            verify(self.policy, self.results)
        self.results["documentation"]["result"] = "skipped"
        verify(self.policy, self.results)

    def test_invalid_selection_cannot_pass(self):
        self.results["plan"]["outputs"]["selected"] = "null"
        with self.assertRaisesRegex(ValueError, "selection is invalid"):
            verify(self.policy, self.results)


if __name__ == "__main__":
    unittest.main()
