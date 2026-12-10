use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::voice_pack::VoiceItem;

#[cfg(windows)]
mod sapi;

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceGeneration {
    pub(crate) files: Vec<PathBuf>,
    pub(crate) voice_token: String,
    pub(crate) rate: i32,
    pub(crate) volume: i32,
}

#[derive(Debug)]
struct Job<'a> {
    text: &'a str,
    filename: String,
}

pub(crate) fn generate(items: &[VoiceItem], output_dir: &Path) -> Result<VoiceGeneration, String> {
    let jobs = plan_jobs(items)?;
    if jobs.is_empty() {
        return Ok(VoiceGeneration::default());
    }
    render_pack(&jobs, output_dir)
}

fn plan_jobs(items: &[VoiceItem]) -> Result<Vec<Job<'_>>, String> {
    let mut names = HashSet::new();
    let mut jobs = Vec::new();
    for item in items {
        let name = item.filename.trim();
        if name.is_empty() {
            continue;
        }
        if name.contains(['/', '\\']) {
            return Err(format!(
                "Voice-pack filenames must be simple file names without paths: {name}"
            ));
        }
        let stem = name.split('.').next().unwrap_or_default().trim_end();
        if name.ends_with('.')
            || name
                .chars()
                .any(|c| c <= '\u{1f}' || "<>:\"|?*".contains(c))
            || is_device_name(stem)
        {
            return Err(format!("Invalid Windows voice-pack filename: {name}"));
        }
        let filename = if name.to_ascii_lowercase().ends_with(".wav") {
            name.to_owned()
        } else {
            format!("{name}.wav")
        };
        if filename.encode_utf16().count() > 255 {
            return Err(format!("Voice-pack filename is too long: {filename}"));
        }
        if item.text.trim().is_empty() {
            return Err(format!("Enter text to speak for {filename}."));
        }
        if item.text.contains('\0') {
            return Err(format!(
                "The text for {filename} contains a null character."
            ));
        }
        if !names.insert(caseless::default_case_fold_str(&filename)) {
            return Err(format!("Duplicate voice-pack filename: {filename}"));
        }
        jobs.push(Job {
            text: &item.text,
            filename,
        });
    }
    Ok(jobs)
}

fn is_device_name(stem: &str) -> bool {
    let stem = stem.to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

#[cfg(windows)]
fn render_pack(jobs: &[Job<'_>], output_dir: &Path) -> Result<VoiceGeneration, String> {
    use std::fs;
    use std::sync::Mutex;

    // Two commands must not interleave updates to the same pack.
    static GENERATION: Mutex<()> = Mutex::new(());
    let _generation = GENERATION
        .lock()
        .map_err(|_| "The voice pack writer stopped unexpectedly.")?;
    let destination = fs::create_dir_all(output_dir)
        .and_then(|()| output_dir.canonicalize())
        .map_err(|error| format!("Cannot prepare the voice output folder: {error}"))?;
    check_targets(jobs, &destination)?;

    // A staging folder on the same filesystem allows each final replacement to be a rename.
    let stage = tempfile::Builder::new()
        .prefix(".rusty-voice-")
        .tempdir_in(&destination)
        .map_err(|error| format!("Cannot stage voice files in the output folder: {error}"))?;

    for job in jobs {
        // CREATE_NEW catches additional aliases on the output filesystem.
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(stage.path().join(&job.filename))
            .map_err(|error| format!("Cannot stage {}: {error}", job.filename))?;
    }

    let engine = sapi::SpeechEngine::new().map_err(|error| {
        format!(
            "The Windows speech engine could not start. Enable a local Windows voice and try again. {error}"
        )
    })?;
    for job in jobs {
        let path = stage.path().join(&job.filename);
        engine
            .render(job.text, &path)
            .map_err(|error| error.to_string())
            .and_then(|()| validate_wav(&path))
            .map_err(|error| {
                format!(
                    "The speech engine could not create {}. Existing voice files were preserved. {error}",
                    job.filename
                )
            })?;
    }
    check_targets(jobs, &destination)?;

    let mut files = Vec::with_capacity(jobs.len());
    for job in jobs {
        fs::rename(
            stage.path().join(&job.filename),
            destination.join(&job.filename),
        )
        .map_err(|error| {
            format!(
                "Cannot install {} after installing {} voice files: {error}",
                job.filename,
                files.len()
            )
        })?;
        files.push(output_dir.join(&job.filename));
    }
    Ok(VoiceGeneration {
        files,
        voice_token: engine.voice_token,
        rate: engine.rate,
        volume: engine.volume,
    })
}

#[cfg(not(windows))]
fn render_pack(jobs: &[Job<'_>], _output_dir: &Path) -> Result<VoiceGeneration, String> {
    Err(format!(
        "Windows speech synthesis is unavailable. Could not generate {}.",
        jobs[0].filename
    ))
}

#[cfg(windows)]
fn check_targets(jobs: &[Job<'_>], destination: &Path) -> Result<(), String> {
    use std::io;

    for job in jobs {
        let target = destination.join(&job.filename);
        match target.symlink_metadata() {
            Ok(metadata) if metadata.is_file() => {
                if metadata.permissions().readonly() {
                    return Err(format!("Voice output is read-only: {}", job.filename));
                }
                let resolved = target.canonicalize().map_err(|error| {
                    format!("Cannot check voice output {}: {error}", job.filename)
                })?;
                let expected_name = caseless::default_case_fold_str(&job.filename);
                let resolved_name = resolved.file_name().and_then(|name| name.to_str());
                if resolved.parent() != Some(destination)
                    || resolved_name.map(caseless::default_case_fold_str).as_ref()
                        != Some(&expected_name)
                {
                    return Err(format!(
                        "Voice output points to another file: {}",
                        job.filename
                    ));
                }
            }
            Ok(_) => {
                return Err(format!(
                    "Voice output is not a regular file: {}",
                    job.filename
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "Cannot check voice output {}: {error}",
                    job.filename
                ))
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn validate_wav(path: &Path) -> Result<(), String> {
    let read_error = |error: hound::Error| format!("Cannot read generated WAV: {error}");
    let mut wav = hound::WavReader::open(path).map_err(read_error)?;
    let spec = wav.spec();
    if spec.sample_format != hound::SampleFormat::Int
        || spec.bits_per_sample != 16
        || spec.sample_rate != 22_050
        || spec.channels != 1
    {
        return Err("The speech engine produced an unexpected WAV format.".into());
    }
    if wav.duration() == 0 {
        return Err("The speech engine produced an empty WAV.".into());
    }
    for sample in wav.samples::<i16>() {
        sample.map_err(read_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(text: &str, filename: &str) -> VoiceItem {
        VoiceItem {
            text: text.into(),
            filename: filename.into(),
        }
    }

    #[test]
    fn plans_output_names_and_skips_rows_without_filenames() {
        let items = [
            row("Original text ", "  ALPHA.WAV  "),
            row("No output", " "),
            row("Zulu", "zulu"),
        ];
        let jobs = plan_jobs(&items).unwrap();
        assert_eq!(jobs[0].filename, "ALPHA.WAV");
        assert_eq!(jobs[0].text, "Original text ");
        assert_eq!(jobs[1].filename, "zulu.wav");
        assert_eq!(jobs.len(), 2);
    }

    #[test]
    fn rejects_unsafe_or_duplicate_output_filenames_before_rendering() {
        for name in [
            r"..\outside",
            "dir/outside",
            "C:outside",
            "bad|name",
            "bad\u{1f}name",
            "trailing.",
            "Lpt².test",
            "con .wav",
            "aux",
            "conout$",
        ] {
            assert!(plan_jobs(&[row("One", name)]).is_err(), "Accepted {name:?}");
        }
        assert!(plan_jobs(&[row("One", "a"), row("Two", "A.WAV")]).is_err());
        assert!(plan_jobs(&[row("One", "Straße"), row("Two", "STRASSE.WAV")]).is_err());
        assert!(plan_jobs(&[row(" ", "filename")]).is_err());
        assert!(plan_jobs(&[row("text\0continues", "filename")]).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn validates_samples_and_preserves_intentional_silence() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sample.wav");
        let mut wav = hound::WavWriter::create(
            &path,
            hound::WavSpec {
                channels: 1,
                sample_rate: 22_050,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        wav.write_sample(0i16).unwrap();
        wav.finalize().unwrap();
        assert!(validate_wav(&path).is_ok());
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(file.metadata().unwrap().len() - 1).unwrap();
        drop(file);
        assert!(validate_wav(&path).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_an_existing_output_directory_before_synthesis() {
        let output = tempfile::tempdir().unwrap();
        let sentinel = output.path().join("keep.wav");
        std::fs::write(&sentinel, b"existing").unwrap();
        std::fs::create_dir(output.path().join("blocked.wav")).unwrap();
        let error = generate(
            &[
                row("First item", "keep.wav"),
                row("Blocked item", "blocked.wav"),
            ],
            output.path(),
        )
        .unwrap_err();
        assert!(error.contains("blocked.wav"), "{error}");
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"existing");
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 2);
    }
}
