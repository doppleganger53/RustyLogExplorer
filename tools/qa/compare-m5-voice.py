#!/usr/bin/env python3
"""Compare the same-runner Sloppy and Rusty voice-pack workflow artifacts."""

import argparse
from importlib import import_module
import json
from pathlib import Path


fixture = import_module("make-m5-fixtures")
PINNED_REFERENCE = import_module("sloppy-m5-reference").REFERENCE
PCM_FORMAT = {"channels": 1, "sampleWidthBytes": 2, "sampleRateHz": 22050, "compression": "NONE"}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def usable_wav(info):
    return all(info.get(key) == value for key, value in PCM_FORMAT.items()) and (
        info.get("complete") and info.get("nonSilent") and info.get("frames", 0) > 0
    )


def audio_pair(prompt, reference, packaged):
    if ref_valid := bool(usable_wav(reference)):
        pcm_match = reference.get("pcmSha256") == packaged.get("pcmSha256")
        file_match = reference.get("sha256") == packaged.get("sha256")
    else:
        pcm_match = file_match = None
    return {
        "text": prompt, "sloppy": reference, "rusty": packaged,
        "sloppyUsable": ref_valid, "rustyUsable": bool(usable_wav(packaged)),
        "identicalPcm": pcm_match, "identicalWavBytes": file_match,
    }


def known_empty_first_wav(sloppy, reference, expected_rows, first_wav):
    workflow = sloppy["workflow"]
    first_error = f"The speech engine could not create {first_wav}. Existing voice files were preserved."
    return (
        sloppy["referenceRevision"] == PINNED_REFERENCE
        and sloppy.get("mode") == "offscreen"
        and sloppy.get("dependencies", {}).get("pyttsx3") == "2.99"
        and sloppy["outcome"] == "synthesis-error"
        and workflow.get("process", {}).get("exitCode") == 0
        and workflow.get("generation", {}).get("state") == "returned"
        and workflow.get("renderCall", {}).get("items") == expected_rows
        and workflow.get("renderError") == [
            {"type": "RuntimeError", "message": first_error},
            {"type": "ValueError", "message": "The speech engine produced an empty WAV."},
        ]
        and not any(sloppy["wavs"].values())
        and not any(fixture.audit_wavs(reference / "wavs").values())
    )


def compare_control(directory, sloppy, expected_inputs, expected_rows, expected_settings, prompts, rusty_wavs):
    try:
        evidence = read_json(directory / "sapi-control.json")
        measured = fixture.audit_wavs(directory / "wavs")
    except (OSError, ValueError) as error:
        return {"problems": [f"The direct SAPI control evidence could not be read: {error}"]}

    problems = []
    if evidence.get("mode") != "synchronous-sapi-file":
        problems.append("The control did not record synchronous SAPI file output.")
    if evidence.get("inputSha256") != expected_inputs or evidence.get("savedRows") != expected_rows:
        problems.append("The control inputs or saved row sequence differ from the shared fixture.")
    token = expected_settings["voiceToken"]
    rate = 3 if token and token.casefold().endswith("\\mssam") else 2
    engine = sloppy["engine"]
    if (not token or engine.get("systemDefault", {}).get("token") != token
            or expected_settings["rate"] != rate or expected_settings["volume"] != 100
            or evidence.get("settings") != expected_settings):
        problems.append("The control voice, rate or volume differs from the measured Sloppy defaults.")
    engine_settings = engine.get("sloppyEngine", {})
    expected_environment = {
        "sapiFileVersion": engine.get("sapiFileVersion"), "windowsBuild": sloppy.get("windowsBuild"),
        "architecture": sloppy.get("architecture"), "pywin32Version": sloppy.get("dependencies", {}).get("pywin32"),
    }
    if engine_settings.get("driver") != "sapi5" or any(
        not value or evidence.get(key) != value for key, value in expected_environment.items()
    ):
        problems.append("The control Windows, SAPI or pywin32 environment differs from Sloppy.")
    control_wavs = measured["final"]
    if evidence.get("wavs") != measured or set(control_wavs) != set(prompts) or measured["stagedOrUnexpectedNested"]:
        problems.append("The audited control WAVs differ from the recorded outputs or expected filenames.")
    pairs = {}
    for name in prompts:
        control = control_wavs.get(name, {})
        packaged = rusty_wavs.get(name, {})
        usable = bool(usable_wav(control) and usable_wav(packaged))
        pairs[name] = {
            "identicalPcm": usable and control["pcmSha256"] == packaged["pcmSha256"],
            "identicalWavBytes": usable and control["sha256"] == packaged["sha256"],
        }
        if not all(pairs[name].values()):
            problems.append(f"{name} does not have valid PCM and identical WAV bytes in Rusty and the direct control.")
    return {"evidence": evidence, "audioByFilename": pairs, "problems": problems}


def compare(inputs, reference, packaged, direct_sapi=None):
    manifest = read_json(inputs / "manifest.json")
    sloppy = read_json(reference / "sloppy-m5.json")
    rusty = read_json(packaged / "rusty-m5.json")
    expected_inputs = fixture.input_hashes(inputs)
    expected_csv = fixture.read_csv(inputs / "expected.csv")
    try:
        rusty_csv = fixture.read_csv(packaged / "saved.csv")
    except (OSError, ValueError) as error:
        rusty_csv = {"error": str(error)}
    rusty_wavs = fixture.audit_wavs(packaged / "wavs")
    prompts = manifest["expectedWavPrompts"]
    reference_wavs = sloppy["wavs"]
    sloppy_workflow = sloppy["workflow"]
    sloppy_settings = sloppy["engine"].get("sloppyEngine", {})
    rusty_settings = rusty.get("settings", {})

    staged = {}
    for relative, info in reference_wavs["stagedOrUnexpectedNested"].items():
        name = Path(relative).name
        if name in staged:
            raise ValueError(f"More than one staged reference file for {name}")
        staged[name] = info
    sloppy_published = reference_wavs["final"]
    reference_audio = {**staged, **sloppy_published}
    rusty_published = rusty_wavs["final"]
    audio = {
        name: {
            "referenceFileLocation": "published" if name in sloppy_published else "staged" if name in staged else "missing",
            **audio_pair(prompt, reference_audio.get(name, {}), rusty_published.get(name, {})),
        }
        for name, prompt in prompts.items()
    }

    failed = []
    review = []

    if not (sloppy.get("inputSha256") == rusty.get("inputSha256") == expected_inputs):
        failed.append("The apps did not record the same frozen input hashes.")
    if sloppy["referenceRevision"] != PINNED_REFERENCE:
        failed.append("The Sloppy revision differs from the pinned reference.")
    if sloppy.get("mode") != "offscreen" or sloppy["outcome"] == "probe-failed":
        failed.append("The Sloppy offscreen workflow did not complete its pre-synthesis checks.")
    for key in ("error", "cleanupError"):
        if rusty.get(key):
            failed.append(f"The Rusty packaged workflow reported an error: {rusty[key]}")

    sloppy_csv = sloppy_workflow.get("csv", {}).get("saved")
    if rusty_csv != expected_csv or sloppy_csv != expected_csv:
        failed.append("Saved CSV differs from the trimmed complete rows in the fixture.")

    sloppy_sort = sloppy_workflow.get("sorting", {})
    rusty_sort = rusty.get("sorting", {})
    sort_keys = ("loaded", "textAscending", "filenameDescending", "filenameAscending")
    if any(sloppy_sort.get(key) is None or sloppy_sort.get(key) != rusty_sort.get(key) for key in sort_keys):
        failed.append("The initial, text or filename sort differs between apps.")
    if sorted(rusty_sort.get("loaded", [])) != sorted(manifest["initialRows"]):
        failed.append("Rusty did not display all the expected loaded rows.")

    sloppy_picker = sloppy_workflow.get("pickers", {})
    rusty_picker = rusty.get("cancellation", {})
    for name in ("canceledOpenPreservedRows", "canceledSaveAndGenerateCreatedNoFiles"):
        if not (sloppy_picker.get(name) and rusty_picker.get(name)):
            failed.append(f"The matched cancellation evidence is missing for {name}.")
    sloppy_missing = sloppy_workflow.get("missingHeader", {})
    rusty_missing = rusty.get("missingHeader", {})
    if sloppy_missing.get("rows") != [["", "draft.wav"]] or rusty_missing.get("rows") != sloppy_missing["rows"]:
        failed.append("The missing prompt header did not leave the matched draft row.")
    if "Add at least one" not in rusty_missing.get("generateMessage", ""):
        failed.append("Rusty did not explain why the draft could not be generated.")
    rusty_encoding = rusty.get("invalidUtf8", {})
    if not sloppy_workflow.get("invalidUtf8") or not rusty_encoding.get("message") or not rusty_encoding.get("preserved"):
        failed.append("The matched invalid UTF-8 rejection or preservation evidence is missing.")

    sloppy_errors = sloppy_workflow.get("invalidTargets", {})
    rusty_errors = rusty.get("invalidTargets", {})
    for name, case in manifest["invalidTargets"].items():
        sloppy_error, rusty_error = sloppy_errors.get(name, {}), rusty_errors.get(name, {})
        if case["referenceMessage"] not in sloppy_error.get("message", "") or not sloppy_error.get("preserved"):
            failed.append(f"Sloppy {name} validation evidence is missing.")
        if not rusty_error.get("message") or not rusty_error.get("preserved"):
            failed.append(f"Rusty {name} validation did not report an error and preserve the output copy.")

    expected_settings = {
        "voiceToken": sloppy_settings.get("token"), "rate": sloppy_settings.get("sapiRate"),
        "volume": sloppy_settings.get("sapiVolume"),
    }
    if not expected_settings["voiceToken"] or any(rusty_settings.get(key) != value for key, value in expected_settings.items()):
        failed.append("The measured Sloppy voice token, SAPI rate or volume differs from Rusty.")

    if set(rusty_published) != set(prompts) or rusty_wavs["stagedOrUnexpectedNested"]:
        failed.append("Rusty WAV filenames, count or staging cleanup differ from the fixture.")
    if not all(pair["rustyUsable"] for pair in audio.values()):
        failed.append("At least one Rusty WAV lacks complete non-silent mono 22,050 Hz PCM16 audio.")
    elif len({info["pcmSha256"] for info in rusty_published.values()}) != len(prompts):
        failed.append("Rusty WAVs contain duplicate PCM for different prompts.")

    expected_rows = expected_csv["rows"]
    direct = None
    if direct_sapi is not None:
        direct = compare_control(direct_sapi, sloppy, expected_inputs, expected_rows, expected_settings, prompts, rusty_published)
    accepted_direct = False
    first_wav = next(iter(prompts), None)
    if direct is not None and first_wav and known_empty_first_wav(sloppy, reference, expected_rows, first_wav):
        generation = rusty.get("generation", {})
        rendered = generation.get("state") == "success" and set(generation.get("outputFiles", [])) == set(prompts)
        if not rendered:
            direct["problems"].append("The packaged app did not report successful generation of the matched files.")
        accepted_direct = not (failed or direct["problems"])
        review.extend(direct["problems"])

    pinned_published = sloppy["outcome"] == "published" and set(sloppy_published) == set(prompts) and not staged
    publication_pending = not pinned_published and not accepted_direct
    if publication_pending:
        review.append("The pinned Sloppy synthesis did not publish a complete pack. Review publication parity using the hosted evidence.")
    if not any(pair["sloppyUsable"] for pair in audio.values()):
        if not accepted_direct:
            review.append("No reference PCM was available on this runner. Spoken-prompt parity is pending.")
    else:
        for name, pair in audio.items():
            if not pair["sloppyUsable"] or not pair["identicalPcm"]:
                review.append(f"Review the spoken prompt for {name}. The paired PCM could not establish equality.")

    return {
        "result": "failed" if failed else "review-required" if review else "accepted-direct-sapi" if accepted_direct else "matched",
        "failures": failed, "reviewRequired": review,
        "referenceRevision": sloppy["referenceRevision"], "rustyRevision": rusty["revision"],
        "rustyExecutableSha256": rusty.get("executableSha256"), "inputSha256": expected_inputs,
        "sloppyOutcome": sloppy["outcome"], "sloppyEngine": sloppy["engine"], "rustySynthesisSettings": rusty_settings,
        "sortedTables": {"sloppy": sloppy_sort, "rusty": rusty_sort},
        "savedCsv": {"sloppy": sloppy_csv, "rusty": rusty_csv},
        "cancellation": {"sloppy": sloppy_picker, "rusty": rusty_picker},
        "missingHeader": {"sloppy": sloppy_missing, "rusty": rusty_missing},
        "invalidUtf8": {"sloppy": sloppy_workflow.get("invalidUtf8"), "rusty": rusty_encoding},
        "invalidTargets": {"sloppy": sloppy_errors, "rusty": rusty_errors},
        "generation": {"sloppy": sloppy_workflow.get("generation"), "sloppyErrorChain": sloppy_workflow.get("renderError"),
                       "rusty": rusty.get("generation"), "pinnedPublicationMatched": pinned_published,
                       "publicationParityPending": publication_pending, "acceptedDirectSapi": accepted_direct},
        "publishedFiles": {"sloppy": list(sloppy_published), "rusty": list(rusty_published)},
        "audioByFilename": audio, "directSapi": direct,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("reference", type=Path, help="Sloppy evidence directory")
    parser.add_argument("packaged", type=Path, help="Rusty evidence directory")
    parser.add_argument("output", type=Path, help="paired JSON result path")
    parser.add_argument("--direct-sapi", type=Path, help="same-runner evidence from sapi-m5-control.py")
    args = parser.parse_args()
    evidence = compare(args.inputs, args.reference, args.packaged, args.direct_sapi)
    fixture.write_json(args.output, evidence)
    print(f"Voice-pack comparison: {evidence['result']}. Evidence: {args.output}")
    return int(evidence["result"] == "failed")


if __name__ == "__main__":
    raise SystemExit(main())
