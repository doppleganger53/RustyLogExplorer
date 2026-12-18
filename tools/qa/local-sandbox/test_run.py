"""Offline checks. No desktop, Sandbox, downloads, or real package needed."""
import hashlib
import io
import json
from pathlib import Path
from subprocess import CalledProcessError
import tempfile
import unittest
from unittest.mock import patch
import uuid
import xml.etree.ElementTree as ET
from zipfile import ZipFile

import run


PNG = b"\x89PNG\r\n\x1a\nIEND\xaeB\x60\x82"


class SandboxTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        # Windows runners can supply TEMP via an 8.3 alias. Match the launcher's resolved path.
        self.home = Path(temp.name).resolve()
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
            config = ET.fromstring(run.configuration(folder, manifest))
            self.assertEqual(config.findtext("Networking"), "Disable")
            self.assertEqual(config.findtext("ClipboardRedirection"), "Disable")
            self.assertEqual([(Path(f.findtext("HostFolder")), f.findtext("ReadOnly"))
                              for f in config.findall("MappedFolders/MappedFolder")],
                             [(folder / "input", "true"), (folder / "evidence", "false")])
            command = config.findtext("LogonCommand/Command")
            self.assertIn("-RunId " + manifest["id"], command)
            self.assertIn("-PayloadSha256 " + manifest["payload"], command)
            self.assertNotIn("-TrustedBuildSha256", command)
            self.assertNotIn("trustedBuildSha256", manifest)
            with ZipFile(folder / "input/payload.zip") as archive:
                self.assertEqual(archive.read("app/" + run.APP), self.app.read_bytes())
                self.assertEqual(hashlib.sha256(archive.read("node.exe")).hexdigest(),
                                 run.TOOLS["node.exe"][1])
                self.assertEqual("python.zip" in archive.namelist(), suite == "library")
                for path in [run.SHARED[0]] + (["tools/qa/library/check.mjs"] if suite == "library" else []):
                    source = archive.read(path).decode()
                    self.assertIn(manifest["id"], source)
                    self.assertIn("WDAGUtilityAccount", source)
                    self.assertNotIn("GITHUB_ACTIONS", source)
                    self.assertIn(run.HOSTED, (run.ROOT / path).read_text(encoding="utf-8"))
        with self.assertRaisesRegex(ValueError, "guard changed"):
            run.guest_module("upstream change", "fake")

    def test_models_stages_matching_nsis_notices_and_only_synthetic_inputs(self):
        resources = {"NOTICE.md": run.ROOT / "NOTICE.md", "LICENSE": run.ROOT / "LICENSE"}
        resources.update((f"licenses/{path.name}", path) for path in (run.ROOT / "licenses").glob("*.txt"))
        for name, source in resources.items():
            target = self.app.parent / name
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(source.read_bytes().replace(b"\r\n", b"\n"))
        folder, manifest = run.prepare(self.home, self.app, "models")
        self.assertEqual(manifest["expectedModelCopySha256"],
                         run.digest(run.ROOT / "fixtures/models/throttle-before.bin"))
        self.assertEqual(set(manifest["resources"]), set(resources))
        with ZipFile(folder / "input/payload.zip") as archive:
            self.assertEqual(set(archive.namelist()),
                             {"app/" + run.APP, "node.exe", "python.zip", *run.SHARED, *run.MODELS,
                              *resources, *("app/" + name for name in resources)})
            self.assertEqual(archive.read("app/LICENSE"), archive.read("LICENSE"))
            for trim in ("X20S-1.6.3-reversed.bin", "X20RS-1.6.3-paired-reversed.bin"):
                self.assertEqual(hashlib.sha256(archive.read("fixtures/models/m4/trims/" + trim)).hexdigest(),
                                 run.MODEL_TRACE_HASHES[trim])
            source = archive.read("tools/qa/models/check.mjs").decode()
            self.assertIn(manifest["id"], source)
            self.assertNotIn(run.HOSTED, source)
        (self.app.parent / "LICENSE").write_bytes(b"wrong license")
        with self.assertRaisesRegex(ValueError, "differs from this checkout"):
            run.prepare(self.home, self.app, "models")
        (self.app.parent / "LICENSE").unlink()
        with self.assertRaisesRegex(ValueError, "Missing packaged resource"):
            run.prepare(self.home, self.app, "models")

    def test_trusted_opt_in_requires_full_digest_and_binds_independent_arguments(self):
        sha = run.digest(self.app)
        for invalid in ("", sha[:63], "z" * 64, sha + "\n"):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "64 hexadecimal"):
                run.prepare(self.home, self.app, "smoke", invalid)
        with self.assertRaisesRegex(ValueError, "does not match"):
            run.prepare(self.home, self.app, "smoke", "0" * 64)
        self.assertFalse((self.home / "runs").exists())
        folder, manifest = run.prepare(self.home, self.app, "smoke", sha.upper())
        self.assertEqual(manifest["trustedBuildSha256"], sha)
        with patch.object(run.socket, "gethostname", return_value="SandboxHost"):
            command = ET.fromstring(run.configuration(folder, manifest, sha)).findtext("LogonCommand/Command")
        self.assertIn(f"-RunId {manifest['id']} -PayloadSha256 {manifest['payload']}", command)
        self.assertIn(f"-TrustedBuildSha256 {sha} -HostComputer SandboxHost", command)

    @patch.object(run, "sandbox_cli")
    def test_setup_rejects_trusted_mode_and_models_needs_explicit_exe(self, cli):
        for args in (["setup", "--trusted-build-sha256", run.digest(self.app)], ["models"]):
            with patch("sys.argv", ["run.py", *args]), self.assertRaises(SystemExit):
                run.main()
        cli.assert_not_called()

    def test_trusted_launch_rejects_missing_opt_in_and_staging_changes(self):
        sha = run.digest(self.app)
        folder, manifest = run.prepare(self.home, self.app, "smoke", sha)
        path = folder / "input/run.json"
        payload = folder / "input/payload.zip"
        with patch("subprocess.run") as command:
            with self.assertRaisesRegex(ValueError, "authorization differs"):
                run.launch("wsb", folder, manifest, 1)
            path.write_text(json.dumps(manifest | {"id": str(uuid.uuid4())}))
            with self.assertRaisesRegex(ValueError, "manifest changed"):
                run.launch("wsb", folder, manifest, 1, sha)
            path.write_text(json.dumps(manifest))
            with ZipFile(payload, "w") as archive:
                archive.writestr("app/" + run.APP, b"different executable")
            with self.assertRaisesRegex(ValueError, "payload changed"):
                run.launch("wsb", folder, manifest, 1, sha)
            manifest["payload"] = run.digest(payload)
            path.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, "staged executable does not match"):
                run.launch("wsb", folder, manifest, 1, sha)
        command.assert_not_called()

    def test_trusted_run_requires_policy_evidence(self):
        sha = run.digest(self.app)
        folder, manifest = run.prepare(self.home, self.app, "smoke", sha)
        out = folder / "evidence"
        result = dict(manifest, status="passed", exitCode=0, payloadSha256=manifest["payload"],
                      guestName="SandboxGuest", inputsReadOnly=True, routes=0, initialPolicy=1,
                      immediatePolicy=0, preLaunchPolicy=0, finalPolicy=0, policyRefreshExitCode=0,
                      policyRefresh={"OperationResult": 0})
        report = dict(revision="local-" + manifest["checkout"], sourceRow=1, preview={"mapDisabled": True})
        (out / "smoke.json").write_text(json.dumps(report))
        for name in ("startup.png", "preview.png", "sample.png"):
            (out / name).write_bytes(PNG)
        with patch.object(run.socket, "gethostname", return_value="SandboxHost"):
            (out / "result.json").write_text(json.dumps(result))
            run.verify(folder, manifest)
            for field, value in (
                ("trustedBuildSha256", None), ("payloadSha256", "changed"), ("guestName", "SandboxHost"),
                ("inputsReadOnly", False), ("routes", 1), ("initialPolicy", 0),
                ("immediatePolicy", 1), ("preLaunchPolicy", 1), ("finalPolicy", 1),
                ("policyRefreshExitCode", 1), ("policyRefresh", {"OperationResult": 1}),
            ):
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, "guest policy evidence"):
                    (out / "result.json").write_text(json.dumps(result | {field: value}))
                    run.verify(folder, manifest)

    def test_default_run_rejects_any_trusted_policy_evidence(self):
        folder, manifest = run.prepare(self.home, self.app, "smoke")
        out = folder / "evidence"
        report = dict(revision="local-" + manifest["checkout"], sourceRow=1, preview={"mapDisabled": True})
        (out / "smoke.json").write_text(json.dumps(report))
        for name in ("startup.png", "preview.png", "sample.png"):
            (out / name).write_bytes(PNG)
        result = dict(manifest, status="passed", exitCode=0, payloadSha256=manifest["payload"])
        (out / "result.json").write_text(json.dumps(result))
        run.verify(folder, manifest)
        for field in ("trustedBuildSha256", "finalPolicy", "guestName"):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "default run"):
                (out / "result.json").write_text(json.dumps(result | {field: None}))
                run.verify(folder, manifest)

    def test_models_rejects_incomplete_or_mismatched_evidence(self):
        out = self.home / "evidence"
        out.mkdir()
        sha = run.digest(self.app)
        notices = {name: sha for name in run.MODEL_NOTICE_CHECKS}
        manifest = dict(id="run", suite="models", checkout="revision", sha256=sha, resources=notices,
                        expectedModelCopySha256=sha)
        result = dict(manifest, status="passed", exitCode=0)
        (out / "result.json").write_text(json.dumps(result))
        inputs = dict.fromkeys(("current", "latest", "zip", "layout", "branches", "broken"), sha)
        fields = [f"Throttle sensor [slot {slot}].application_id" for slot in range(4)]
        comparison = [["Telemetry", field, "6803", "6802", "changed"] for field in fields]
        preview = [[field, "6802", "6803"] for field in fields]
        references = {view: {"connectors": 2, "clipping": [], "controls": []}
                      for view in run.MODEL_DEPENDENCY_VIEWS}
        references["inspected"] = "timers[0].start_condition"
        trace_inputs = dict(trace=sha, stock=sha)
        trace = dict(before=trace_inputs, after=trace_inputs, stockCoverage="5 mix records decoded",
                     stockAvailable="SA", limited="0 of 18 mix records decoded · 1 mix needs review", candidates="12 to verify",
                     limitedDetails="Mix record incomplete. Decoder stopped at mixes[0].actions[1].curve.rates")
        trace.update(additionalInputs=run.MODEL_TRACE_HASHES, additionalAfter=run.MODEL_TRACE_HASHES,
                     readOnly=["X20S.bin", "X20RS.bin", "26.1.2-stock.bin", "X20S-1.6.3-reversed.bin",
                               "X20RS-1.6.3-paired-reversed.bin"],
                     pairedFlaps=dict(nodes=["control:1581:analog:3", "mixes[4]", "trims[3]"],
                                      links=[["mixes[4].key", "value"], ["mixes[4].trim", "modifier"]]),
                     pairedCoverage="5 mix records decoded",
                     reversedTrim=dict(nodes=["mixes[0]", "trims[3]"], links=[["mixes[0].trim", "modifier"]]),
                     reversedAssignment="trims[0]", unread="Condition · Unread")
        trace["feedback"] = dict(links=[[field, "activation"] for field in
                                      ("timers[0].start_condition", "timers[0].reset_condition", "telemetry.sensors[1].reset_source")])
        coverage_inputs = dict.fromkeys(["empty.bin", "unread.bin", "partial.bin", "later-warning.bin",
                                         "telemetry-coverage.zip"], sha)
        coverage = dict(before=coverage_inputs, after=coverage_inputs)
        screenshots = ["model-signal-limited-coverage", "model-signal-stock"]
        mixes = [f"mixes[{i}]" for i in range(18)]
        curve = "mixes[0].actions[1].curve."
        rows = [["channels[0].curve", "CV2"], [curve + "default", "CV1"],
                *[[curve + f"rates[{i}].curve", label] for i, label in enumerate(("SA up", "SA middle", "Unset"))]]
        logic = [["logic_switches[1].values[0]", "value"], ["functions[0].active_condition", "activation"],
                 ["functions[1].active_condition", "activation"]]
        for size, (width, height, scale) in run.MODEL_TRACE_VIEWS.items():
            trace[size] = dict(field="mixes[0].active_condition", returnFocus=True,
                               viewport=dict(innerWidth=width, innerHeight=height, devicePixelRatio=scale + 1e-8),
                               cards=dict(heights=[32], singleLine=True), modeFunctions=[],
                               actionTrace=["functions[0]", "functions[1]"],
                               mixOrder=mixes, dense=dict(nodes=mixes, links=[["channels[0].curve", "modifier"]]),
                               sharedLogic=dict(links=logic),
                               assignments=rows, modeMixes=sorted(mixes[:1] + mixes[2:]),
                               modeAvailable="mixes[1].input", override="Replace",
                               forwardScreenshot=f"model-signal-{size}-forward",
                               reverseScreenshot=f"model-signal-{size}-reverse",
                               returnScreenshot=f"model-signal-{size}-returned")
            screenshots.extend(value for key, value in trace[size].items() if key.endswith("Screenshot"))
            screenshots.extend(f"model-{case}-{size}" for case in ("drive", "curves", "availability", "diagnostics"))
        trace["short"].update(focusedOutput="channels[0]", paired=["channels[0]", "control:1381:analog:3"],
                              overviewZoom="125%", restoredZoom="125%",
                              restoredSelection=dict(filter="mixes[1].", field="mixes[1].name"))
        for size, source in (("short", "loose"), ("wide", "zip")):
            coverage[source] = {}
            for case in ("empty", "unread", "partial", "later-warning"):
                stem = f"model-coverage-{case}-{size}"
                coverage[source][case] = dict(screenshot=stem, sensors=case, health=case,
                                              editTools=source == "loose" and case in ("empty", "later-warning"))
                screenshots.append(stem)
            coverage[source]["partial"]["healthScreenshot"] = f"model-coverage-health-{size}"
            screenshots.append(f"model-coverage-health-{size}")
        report = dict(revision="local-revision", executable=sha, webviewExceptions=[], before=inputs, after=inputs,
                      signalTrace=trace, coverage=coverage, staged="4 staged",
                      comparison=comparison, preview=preview, notices=notices, refusal="already exists",
                      saved="Saved and verified", export=sha, references=references,
                      inspected="telemetry.sensors[1].name", pinned="23:59:59 · 0 s elapsed",
                      next="00:00:00.500 · 1.5 s elapsed")
        for name in ("model-differences", "model-preview", *screenshots, *(
            f"model-dependencies-{view}" for view in run.MODEL_DEPENDENCY_VIEWS
        )):
            (out / (name + ".png")).write_bytes(PNG)
        (out / "models.json").write_text(json.dumps(report))
        run.verify(self.home, manifest)
        for name in screenshots:
            image = out / (name + ".png")
            with self.subTest(name=name), self.assertRaises(FileNotFoundError):
                image.unlink()
                run.verify(self.home, manifest)
            image.write_bytes(PNG[:-1])
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Incomplete screenshot"):
                run.verify(self.home, manifest)
            image.write_bytes(PNG)
        cases = [
            ({"signalTrace": trace | {"stockCoverage": "5 mix records decoded · Some mix links unavailable"}},
             "stock mix"),
            ({"signalTrace": trace | {"candidates": None}}, "limited signal"),
            ({"signalTrace": trace | {"limitedDetails": ""}}, "limited signal"),
            ({"signalTrace": trace | {"short": trace["short"] | {"cards": dict(heights=[54], singleLine=False)}}},
             "compact diagram"),
            ({"signalTrace": trace | {"wide": trace["wide"] | {"modeFunctions": ["functions[1]"]}}},
             "special function"),
            ({"signalTrace": trace | {"720p": trace["720p"] | {"actionTrace": []}}}, "special function"),
            ({"signalTrace": None}, "signalTrace input hashes"),
            ({"signalTrace": trace | {"additionalAfter": {}}}, "whole-model fixture hashes"),
            ({"signalTrace": trace | {"additionalInputs": run.MODEL_TRACE_HASHES | {"drive.bin": sha}}},
             "whole-model fixture hashes"),
            ({"signalTrace": trace | {"readOnly": []}}, "read-only"),
            ({"signalTrace": trace | {"reversedTrim": None}}, "reversed trim"),
            ({"signalTrace": trace | {"reversedAssignment": "trims[3]"}}, "reversed trim"),
            ({"signalTrace": trace | {"pairedFlaps": None}}, "paired flaps"),
            ({"signalTrace": trace | {"pairedCoverage": "5 mix records decoded · 1 mix needs review"}}, "paired flaps"),
            ({"signalTrace": trace | {"feedback": None}}, "feedback cycle"),
            ({"signalTrace": trace | {"short": trace["short"] | {"sharedLogic": {}}}}, "whole-model evidence"),
            ({"signalTrace": trace | {"wide": trace["wide"] | {"modeMixes": mixes}}}, "whole-model evidence"),
            ({"staged": None}, "staged model"),
            ({"signalTrace": trace | {"short": trace["short"] | {"paired": []}}}, "navigation evidence"),
            ({"signalTrace": trace | {"4k-150": trace["4k-150"] | {"viewport": trace["wide"]["viewport"]}}},
             "measured viewport"),
            ({"signalTrace": trace | {"720p": trace["720p"] | {"assignments": rows[:-1]}}}, "whole-model evidence"),
            ({"signalTrace": trace | {"wide": {}}}, "signal trace at wide"),
            ({"signalTrace": trace | {"after": {}}}, "signalTrace input hashes"),
            ({"coverage": {}}, "coverage input hashes"),
            ({"coverage": coverage | {"after": {}}}, "coverage input hashes"),
            ({"coverage": coverage | {"zip": {}}}, "coverage evidence for zip"),
            ({"after": inputs | {"current": "changed"}}, "input hashes"),
            ({"before": None}, "input hashes"),
            ({"export": "wrong"}, "copy hash"),
            ({"notices": {}}, "notices"),
            ({"comparison": [None] * 4}, "comparison"),
            ({"preview": [None] * 4}, "preview"),
            ({"references": None}, "reference navigation"),
            ({"references": references | {"branches": None}}, "reference evidence at branches"),
            ({"inspected": None}, "reference navigation"),
            ({"pinned": None}, "pinned telemetry"),
            ({"next": "00:00:00.000"}, "next telemetry"),
        ]
        for invalid_hash in (None, "wrong", "z" * 64):
            malformed = inputs | {"zip": invalid_hash}
            cases.append(({"before": malformed, "after": malformed}, "input hashes"))
        for changes, message in cases:
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, message):
                (out / "models.json").write_text(json.dumps(report | changes))
                run.verify(self.home, manifest)

    def test_library_requires_no_webview_exceptions_at_start_and_restart(self):
        out = self.home / "evidence"
        out.mkdir()
        sha = run.digest(self.app)
        manifest = dict(id="run", suite="library", checkout="revision", sha256=sha)
        (out / "result.json").write_text(json.dumps(dict(manifest, status="passed", exitCode=0)))
        (out / "library-flight-preview.png").write_bytes(PNG)
        report = dict(revision="local-revision", installerExecutableSha256=sha,
                      checks={"preview": {"persisted": ["log"]}, "archiveRestart": {"checked": True}},
                      webviewExceptions=[], restart={"webviewExceptions": []})
        (out / "library.json").write_text(json.dumps(report))
        run.verify(self.home, manifest)
        for changes in (
            {"webviewExceptions": ["initial exception"]}, {"webviewExceptions": None},
            {"restart": {"webviewExceptions": ["restart exception"]}}, {"restart": {}},
        ):
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "Library, restart or WebView"):
                (out / "library.json").write_text(json.dumps(report | changes))
                run.verify(self.home, manifest)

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

    @patch("subprocess.CREATE_NO_WINDOW", 0x08000000, create=True)
    @patch("subprocess.Popen")
    @patch("subprocess.run")
    def test_session_ownership(self, command, popen):
        popen.return_value.poll.return_value = None
        ours = dict(id=str(uuid.uuid4()), payload="0" * 64)
        with self.assertRaises(TimeoutError):
            run.launch("wsb", self.home, ours, 0)
        self.assertEqual(popen.call_args.kwargs["creationflags"], 0x08000000)
        self.assertEqual(command.call_args.args[0], ["wsb", "stop", "--id", ours["id"]])
        command.reset_mock()
        command.side_effect = CalledProcessError(1, "wsb")
        with self.assertRaises(CalledProcessError):
            run.launch("wsb", self.home, dict(id=str(uuid.uuid4()), payload="0" * 64), 1)
        command.assert_called_once()


if __name__ == "__main__":
    unittest.main()
