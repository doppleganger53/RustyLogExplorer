#!/usr/bin/env python3
"""Write disposable voice-pack inputs and expectations shared by both apps."""

import argparse
import csv
import hashlib
import json
from pathlib import Path
import wave


HEADERS = ("Text to be Spoken", "Target WAV Filename")
ORIGINAL = (
    ('  Crosswind steady, runway "two seven".  ', "zulu  "),
    ("Battery reserve is five minutes.", "ALPHA.WAV"),
    ("Café draft, filename pending", ""),
    ("", "missing-text.wav"),
)
EDITED_PROMPT = "  Battery reserve is six minutes.  "
NEW_DRAFT = "Draft inserted in the editor"
SAVED = [(EDITED_PROMPT.strip(), "ALPHA.WAV"), (ORIGINAL[0][0].strip(), "zulu")]
WAV_PROMPTS = {"ALPHA.WAV": SAVED[0][0], "zulu.wav": SAVED[1][0]}
INVALID = {
    "parent-path": (["../outside"], "simple file names"),
    "subdirectory": ([r"nested\outside"], "simple file names"),
    "duplicate": (["Call", "cALL.WAV"], "Duplicate voice-pack filename"),
    "device-name": (["CON.wav"], "valid Windows file names"),
    "forbidden-character": (["bad?.wav"], "valid Windows file names"),
    "trailing-dot": (["ready."], "valid Windows file names"),
}


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def input_hashes(directory):
    return {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(directory.iterdir()) if path.is_file()
    }


def write_csv(path, rows, *, bom=False, headers=HEADERS):
    with path.open("w", newline="", encoding="utf-8-sig" if bom else "utf-8") as stream:
        writer = csv.writer(stream)
        writer.writerow(headers)
        writer.writerows(rows)


def read_csv(path):
    with path.open(newline="", encoding="utf-8-sig") as stream:
        headers, *rows = list(csv.reader(stream))
    return {"headers": headers, "rows": rows, "utf8Bom": path.read_bytes().startswith(b"\xef\xbb\xbf")}


def seed_existing_wav(directory):
    directory.mkdir(parents=True)
    with wave.open(str(directory / "keep.wav"), "wb") as stream:
        stream.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        stream.writeframes(b"\x00\x00\x02\x00" * 400)


def wav_info(path):
    data = path.read_bytes()
    evidence = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    try:
        with wave.open(str(path), "rb") as stream:
            pcm = stream.readframes(stream.getnframes())
            complete = len(pcm) == stream.getnframes() * stream.getnchannels() * stream.getsampwidth()
            idle = 0x80 if stream.getsampwidth() == 1 else 0
            evidence.update({
                "pcmSha256": hashlib.sha256(pcm).hexdigest(),
                "channels": stream.getnchannels(),
                "sampleWidthBytes": stream.getsampwidth(),
                "sampleRateHz": stream.getframerate(),
                "frames": stream.getnframes(),
                "compression": stream.getcomptype(),
                "durationSeconds": stream.getnframes() / stream.getframerate(),
                "complete": complete,
                "nonSilent": any(sample != idle for sample in pcm),
            })
    except (EOFError, OSError, wave.Error) as error:
        evidence["wavError"] = str(error)
    return evidence


def audit_wavs(directory):
    final, staged = {}, {}
    for path in sorted(directory.rglob("*")):
        if path.is_file() and path.suffix.lower() == ".wav":
            relative = path.relative_to(directory)
            if len(relative.parts) == 1:
                final[path.name] = wav_info(path)
            else:
                staged[relative.as_posix()] = wav_info(path)
    return {"final": final, "stagedOrUnexpectedNested": staged}


def usable_wav(info):
    return (
        info.get("channels") == 1 and info.get("sampleWidthBytes") == 2
        and info.get("sampleRateHz") == 22050 and info.get("compression") == "NONE"
        and info.get("complete") and info.get("nonSilent") and info.get("frames", 0) > 0
    )


def verify_packaged(inputs, output):
    manifest = json.loads((inputs / "manifest.json").read_text(encoding="utf-8"))
    exported_csv = read_csv(output / "saved.csv")
    wavs = audit_wavs(output / "wavs")
    write_json(output / "rusty-m5-content.json", {"savedCsv": exported_csv, "wavs": wavs})
    if exported_csv != read_csv(inputs / manifest["expectedCsv"]):
        raise ValueError("Saved CSV differs from the complete rows in the fixture.")
    audio = wavs["final"]
    if set(audio) != set(manifest["expectedWavPrompts"]) or wavs["stagedOrUnexpectedNested"]:
        raise ValueError("The published WAV names or staging cleanup differs from the fixture.")
    if not all(map(usable_wav, audio.values())):
        raise ValueError("Expected complete non-silent mono 22,050 Hz PCM16 WAV files.")
    if len({info["pcmSha256"] for info in audio.values()}) != len(audio):
        raise ValueError("Different prompts produced the same PCM.")


def make(directory):
    directory.mkdir(parents=True, exist_ok=False)
    write_csv(directory / "input.csv", ORIGINAL, bom=True)
    write_csv(directory / "expected.csv", SAVED)
    write_csv(directory / "missing-header.csv", [("Ignored text", "draft.wav")],
              headers=("text to be spoken", HEADERS[1]))
    (directory / "invalid-utf8.csv").write_bytes(
        (",".join(HEADERS) + "\r\n").encode("ascii") + b"\xff,invalid.wav\r\n",
    )
    invalid_paths = {}
    for name, (targets, message) in INVALID.items():
        path = directory / f"{name}.csv"
        rows = [("Keep the previous WAV.", "keep")]
        rows.extend((f"Invalid prompt {index + 1}.", target) for index, target in enumerate(targets))
        write_csv(path, rows)
        invalid_paths[name] = {"input": path.name, "referenceMessage": message}
    write_json(directory / "manifest.json", {
        "headers": HEADERS,
        "input": "input.csv",
        "initialRows": ORIGINAL,
        "edit": {"filename": "ALPHA.WAV", "text": EDITED_PROMPT},
        "draftText": NEW_DRAFT,
        "expectedCsv": "expected.csv",
        "expectedSavedRows": SAVED,
        "expectedWavPrompts": WAV_PROMPTS,
        "missingHeader": "missing-header.csv",
        "invalidUtf8": "invalid-utf8.csv",
        "invalidTargets": invalid_paths,
    })


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="disposable input directory")
    parser.add_argument("--verify-packaged", type=Path, metavar="OUTPUT",
                        help="check saved CSV and WAV files from the packaged app")
    args = parser.parse_args()
    if args.verify_packaged:
        verify_packaged(args.directory, args.verify_packaged)
    else:
        make(args.directory)
