use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};

use crate::voice_pack::VoiceItem;

#[cfg(windows)]
use std::{fs, io};

#[cfg(windows)]
mod sapi;

#[cfg(windows)]
const OUTPUT_LOCK_NAME: &str = ".rusty-voice.lock";

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceGeneration {
    pub(crate) files: Vec<PathBuf>,
    pub(crate) voice_token: String,
    pub(crate) rate: i32,
    pub(crate) volume: i32,
}

// Whichever transition wins decides whether the staged files can be published.
#[repr(u8)]
enum VoicePhase {
    Staging = 0,
    Cancelled,
    #[cfg(windows)]
    Publishing,
}

#[derive(Default)]
pub(crate) struct VoiceControl(AtomicU8);

impl VoiceControl {
    pub(crate) fn cancel(&self) -> bool {
        self.transition_from_staging(VoicePhase::Cancelled)
    }

    #[cfg(windows)]
    fn cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed) == VoicePhase::Cancelled as u8
    }

    fn transition_from_staging(&self, phase: VoicePhase) -> bool {
        self.0
            .compare_exchange(
                VoicePhase::Staging as u8,
                phase as u8,
                Ordering::Relaxed,
                Ordering::Relaxed,
            )
            .is_ok()
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceRenderProgress {
    completed: usize,
    total: usize,
    publishing: bool,
}

#[derive(Debug)]
struct Job<'a> {
    text: &'a str,
    filename: String,
}

pub(crate) fn generate(
    items: &[VoiceItem],
    output_dir: &Path,
    control: &VoiceControl,
    progress: impl FnMut(VoiceRenderProgress),
) -> Result<Option<VoiceGeneration>, String> {
    let jobs = plan_jobs(items)?;
    if jobs.is_empty() {
        return Ok(Some(VoiceGeneration::default()));
    }
    render_pack(&jobs, output_dir, control, progress)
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
fn render_pack(
    jobs: &[Job<'_>],
    output_dir: &Path,
    control: &VoiceControl,
    progress: impl FnMut(VoiceRenderProgress),
) -> Result<Option<VoiceGeneration>, String> {
    let engine = stage_and_publish(
        jobs,
        output_dir,
        control,
        progress,
        || {
            sapi::SpeechEngine::new().map_err(|error| {
                format!(
                    "The Windows speech engine could not start. Enable a local Windows voice and try again. {error}"
                )
            })
        },
        |engine, text, path| engine.render(text, path).map_err(|error| error.to_string()),
    )?;
    Ok(engine.map(|engine| VoiceGeneration {
        files: jobs
            .iter()
            .map(|job| output_dir.join(&job.filename))
            .collect(),
        voice_token: engine.voice_token,
        rate: engine.rate,
        volume: engine.volume,
    }))
}

#[cfg(windows)]
fn stage_and_publish<T>(
    jobs: &[Job<'_>],
    output_dir: &Path,
    control: &VoiceControl,
    mut progress: impl FnMut(VoiceRenderProgress),
    start: impl FnOnce() -> Result<T, String>,
    mut render: impl FnMut(&T, &str, &Path) -> Result<(), String>,
) -> Result<Option<T>, String> {
    let total = jobs.len();
    let mut report = |completed, publishing| {
        progress(VoiceRenderProgress {
            completed,
            total,
            publishing,
        })
    };
    report(0, false);
    if control.cancelled() {
        return Ok(None);
    }
    let destination = fs::create_dir_all(output_dir)
        .and_then(|()| output_dir.canonicalize())
        .map_err(|error| format!("Cannot prepare the voice output folder: {error}"))?;
    let _output_lock = lock_output(&destination)?;
    check_targets(jobs, &destination)?;

    // A staging folder on the same filesystem allows each final replacement to be a rename.
    let stage = tempfile::Builder::new()
        .prefix(".rusty-voice-")
        .tempdir_in(&destination)
        .map_err(|error| format!("Cannot stage voice files in the output folder: {error}"))?;

    for job in jobs {
        if control.cancelled() {
            return Ok(None);
        }
        // CREATE_NEW catches additional aliases on the output filesystem.
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(stage.path().join(&job.filename))
            .map_err(|error| format!("Cannot stage {}: {error}", job.filename))?;
    }

    if control.cancelled() {
        return Ok(None);
    }
    let engine = start()?;
    for (index, job) in jobs.iter().enumerate() {
        if control.cancelled() {
            return Ok(None);
        }
        let path = stage.path().join(&job.filename);
        let rendered = render(&engine, job.text, &path).and_then(|()| validate_wav(&path));
        if control.cancelled() {
            return Ok(None);
        }
        rendered.map_err(|error| {
            format!(
                "The speech engine could not create {}. Existing voice files were preserved. {error}",
                job.filename
            )
        })?;
        report(index + 1, false);
    }

    // Once publication starts, finish the install or its full rollback.
    if !control.transition_from_staging(VoicePhase::Publishing) {
        return Ok(None);
    }
    report(total, true);
    publish_pack(jobs, stage.path(), &destination)?;
    Ok(Some(engine))
}

#[cfg(not(windows))]
fn render_pack(
    jobs: &[Job<'_>],
    _output_dir: &Path,
    _control: &VoiceControl,
    _progress: impl FnMut(VoiceRenderProgress),
) -> Result<Option<VoiceGeneration>, String> {
    Err(format!(
        "Windows speech synthesis is unavailable. Could not generate {}.",
        jobs[0].filename
    ))
}

#[cfg(windows)]
fn lock_output(destination: &Path) -> Result<fs::File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;

    let path = destination.join(OUTPUT_LOCK_NAME);
    // A newly created, unshared handle excludes other writers across processes.
    // Windows releases it and removes the file when the handle closes.
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(&path)
        .map_err(|error| {
            format!(
                "Cannot acquire the voice output lock {}: {error}",
                path.display()
            )
        })
}

#[cfg(windows)]
fn publish_pack(jobs: &[Job<'_>], stage: &Path, destination: &Path) -> Result<(), String> {
    let originals = check_targets(jobs, destination)?;
    let backups = tempfile::Builder::new()
        .prefix(".rusty-voice-backup-")
        .tempdir_in(destination)
        .map_err(|error| format!("Cannot prepare voice file backups: {error}"))?;
    let mut saved = Vec::with_capacity(originals.len());
    let mut installed = Vec::with_capacity(jobs.len());

    let result = (|| {
        // Move every original aside first. A later target can deny rename
        // on Windows even when its metadata and canonical path are readable.
        for original in originals {
            let name = original
                .file_name()
                .expect("validated voice output filename");
            let backup = backups.path().join(name);
            move_without_overwrite(&original, &backup)
                .map_err(|error| format!("Cannot back up {}: {error}", name.to_string_lossy()))?;
            saved.push((original, backup));
        }
        for job in jobs {
            let target = destination.join(&job.filename);
            move_without_overwrite(&stage.join(&job.filename), &target)
                .map_err(|error| format!("Cannot install {}: {error}", job.filename))?;
            installed.push(target);
        }
        Ok(())
    })();

    match result {
        Ok(()) => remove_backup_folder(backups)
            .map_err(|error| format!("The voice files were installed. {error}")),
        Err(error) => Err(rollback_publication(error, backups, &saved, &installed)),
    }
}

#[cfg(windows)]
fn rollback_publication(
    failure: String,
    backups: tempfile::TempDir,
    saved: &[(PathBuf, PathBuf)],
    installed: &[PathBuf],
) -> String {
    let mut failures = Vec::new();
    for path in installed.iter().rev() {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => failures.push(format!("Cannot remove {}: {error}.", path.display())),
        }
    }
    for (original, backup) in saved.iter().rev() {
        if let Err(error) = move_without_overwrite(backup, original) {
            failures.push(format!("Cannot restore {}: {error}.", original.display()));
        }
    }

    if failures.is_empty() {
        let mut message = format!("{failure}. Existing voice files were preserved.");
        if let Err(error) = remove_backup_folder(backups) {
            message.push(' ');
            message.push_str(&error);
        }
        return message;
    }
    let recovery = backups.keep();
    format!(
        "{failure}. Voice pack rollback failed. {} Recovery folder: {}",
        failures.join(" "),
        recovery.display()
    )
}

#[cfg(windows)]
fn remove_backup_folder(backups: tempfile::TempDir) -> Result<(), String> {
    let path = backups.path().to_path_buf();
    backups.close().map_err(|error| {
        format!(
            "Cannot remove the backup folder {}: {error}",
            path.display()
        )
    })
}

#[cfg(windows)]
fn move_without_overwrite(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let from: Vec<u16> = from.as_os_str().encode_wide().chain([0]).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain([0]).collect();
    // Both null-terminated paths live across the call. Zero flags require a
    // vacant destination so publishing and restoring cannot overwrite it.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn check_targets(jobs: &[Job<'_>], destination: &Path) -> Result<Vec<PathBuf>, String> {
    let mut originals = Vec::new();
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
                originals.push(resolved);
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
    Ok(originals)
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
    fn write_sample(path: &Path, sample: i16) -> Result<(), hound::Error> {
        let mut wav = hound::WavWriter::create(
            path,
            hound::WavSpec {
                channels: 1,
                sample_rate: 22_050,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        wav.write_sample(sample)?;
        wav.finalize()
    }

    #[cfg(windows)]
    #[test]
    fn validates_samples_and_preserves_intentional_silence() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sample.wav");
        write_sample(&path, 0).unwrap();
        assert!(validate_wav(&path).is_ok());
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(file.metadata().unwrap().len() - 1).unwrap();
        drop(file);
        assert!(validate_wav(&path).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn cancellation_at_the_publication_boundary_discards_staging_and_allows_retry() {
        let output = tempfile::tempdir().unwrap();
        let original = output.path().join("keep.wav");
        let added = output.path().join("added.wav");
        write_sample(&original, 3).unwrap();
        let original_bytes = fs::read(&original).unwrap();
        let items = [row("One", "keep.wav"), row("Two", "added.wav")];
        let jobs = plan_jobs(&items).unwrap();
        let render =
            |_: &(), _: &str, path: &Path| write_sample(path, 7).map_err(|error| error.to_string());
        let cancelled = VoiceControl::default();
        let mut counts = Vec::new();
        let outcome = stage_and_publish(
            &jobs,
            output.path(),
            &cancelled,
            |progress| {
                assert!(!progress.publishing);
                counts.push(progress.completed);
                if progress.completed == progress.total {
                    assert!(cancelled.cancel());
                }
            },
            || Ok(()),
            render,
        )
        .unwrap();
        assert_eq!(counts, [0, 1, 2]);
        assert!(outcome.is_none());
        assert_eq!(fs::read(&original).unwrap(), original_bytes);
        assert!(!added.exists());
        assert_eq!(fs::read_dir(output.path()).unwrap().count(), 1);

        let retry = VoiceControl::default();
        let mut reached_publication = false;
        let outcome = stage_and_publish(
            &jobs,
            output.path(),
            &retry,
            |progress| {
                if progress.publishing {
                    reached_publication = true;
                    assert!(!retry.cancel());
                }
            },
            || Ok(()),
            render,
        )
        .unwrap();
        assert!(reached_publication && outcome.is_some());
        assert_ne!(fs::read(&original).unwrap(), original_bytes);
        assert!(validate_wav(&original).is_ok());
        assert!(validate_wav(&added).is_ok());
        assert_eq!(fs::read_dir(output.path()).unwrap().count(), 2);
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
            &VoiceControl::default(),
            |_| {},
        )
        .unwrap_err();
        assert!(error.contains("blocked.wav"), "{error}");
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"existing");
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn excludes_competing_writers_until_the_output_lock_closes() {
        let output = tempfile::tempdir().unwrap();
        let other_output = tempfile::tempdir().unwrap();
        let destination = output.path().canonicalize().unwrap();
        let lock = lock_output(&destination).unwrap();
        let other_lock = lock_output(&other_output.path().canonicalize().unwrap()).unwrap();

        let error = generate(
            &[row("Competing writer", "added.wav")],
            &output.path().join("."),
            &VoiceControl::default(),
            |_| {},
        )
        .unwrap_err();
        assert!(
            error.contains("Cannot acquire the voice output lock"),
            "{error}"
        );
        assert!(!destination.join("added.wav").exists());
        drop(lock);

        let retry = lock_output(&destination).unwrap();
        drop(retry);
        drop(other_lock);
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);
        assert_eq!(fs::read_dir(other_output.path()).unwrap().count(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn preserves_an_existing_file_at_the_output_lock_name() {
        let output = tempfile::tempdir().unwrap();
        let destination = output.path().canonicalize().unwrap();
        let existing = destination.join(OUTPUT_LOCK_NAME);
        fs::write(&existing, b"existing file").unwrap();
        assert!(lock_output(&destination).is_err());
        assert_eq!(fs::read(&existing).unwrap(), b"existing file");
    }

    #[cfg(windows)]
    #[test]
    fn preserves_the_pack_when_a_later_target_denies_rename() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let output = tempfile::tempdir().unwrap();
        let destination = output.path().canonicalize().unwrap();
        let stage = tempfile::tempdir_in(&destination).unwrap();
        let items = [
            row("Existing", "keep.wav"),
            row("New", "added.wav"),
            row("Locked", "blocked.wav"),
        ];
        let jobs = plan_jobs(&items).unwrap();
        let kept = destination.join("Keep.WAV");
        let blocked = destination.join("blocked.wav");
        fs::write(&kept, b"old keep").unwrap();
        fs::write(&blocked, b"old blocked").unwrap();
        for job in &jobs {
            fs::write(stage.path().join(&job.filename), job.text.as_bytes()).unwrap();
        }

        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&blocked)
            .unwrap();
        assert_eq!(check_targets(&jobs, &destination).unwrap().len(), 2);
        let error = publish_pack(&jobs, stage.path(), &destination).unwrap_err();
        assert!(error.contains("Cannot back up blocked.wav"), "{error}");
        assert!(
            error.contains("Existing voice files were preserved"),
            "{error}"
        );
        assert_eq!(fs::read(&kept).unwrap(), b"old keep");
        assert_eq!(fs::read(&blocked).unwrap(), b"old blocked");
        assert!(!destination.join("added.wav").exists());
        let names: Vec<_> = fs::read_dir(&destination)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert!(names.iter().any(|name| name == "Keep.WAV"));
        assert_eq!(names.len(), 3);

        drop(lock);
        publish_pack(&jobs, stage.path(), &destination).unwrap();
        for job in &jobs {
            assert_eq!(
                fs::read(destination.join(&job.filename)).unwrap(),
                job.text.as_bytes()
            );
        }
        stage.close().unwrap();
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 3);
    }

    #[cfg(windows)]
    #[test]
    fn rolls_back_installed_and_new_files_when_a_later_install_fails() {
        let output = tempfile::tempdir().unwrap();
        let destination = output.path().canonicalize().unwrap();
        let stage = tempfile::tempdir_in(&destination).unwrap();
        let items = [
            row("Existing", "keep.wav"),
            row("New", "added.wav"),
            row("Missing staged file", "last.wav"),
        ];
        let jobs = plan_jobs(&items).unwrap();
        let kept = destination.join("keep.wav");
        let last = destination.join("last.wav");
        fs::write(&kept, b"old keep").unwrap();
        fs::write(&last, b"old last").unwrap();
        fs::write(stage.path().join("keep.wav"), b"new keep").unwrap();
        fs::write(stage.path().join("added.wav"), b"new addition").unwrap();

        let error = publish_pack(&jobs, stage.path(), &destination).unwrap_err();
        assert!(error.contains("Cannot install last.wav"), "{error}");
        assert!(
            error.contains("Existing voice files were preserved"),
            "{error}"
        );
        assert_eq!(fs::read(&kept).unwrap(), b"old keep");
        assert_eq!(fs::read(&last).unwrap(), b"old last");
        assert!(!destination.join("added.wav").exists());
        stage.close().unwrap();
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn retains_unrestored_originals_when_rollback_is_blocked() {
        let output = tempfile::tempdir().unwrap();
        let destination = output.path().canonicalize().unwrap();
        let backups = tempfile::tempdir_in(&destination).unwrap();
        let recovery = backups.path().to_path_buf();
        let clear = destination.join("restorable.wav");
        let blocked = destination.join("occupied.wav");
        let clear_backup = recovery.join("restorable.wav");
        let blocked_backup = recovery.join("occupied.wav");
        fs::write(&clear_backup, b"old restorable").unwrap();
        fs::write(&blocked_backup, b"old occupied").unwrap();
        fs::write(&blocked, b"another writer's file").unwrap();

        let error = rollback_publication(
            "Cannot install last.wav".into(),
            backups,
            &[
                (clear.clone(), clear_backup),
                (blocked.clone(), blocked_backup.clone()),
            ],
            &[],
        );
        assert!(error.contains("Cannot install last.wav"), "{error}");
        assert!(error.contains("Voice pack rollback failed"), "{error}");
        assert!(error.contains(&recovery.display().to_string()), "{error}");
        assert_eq!(fs::read(&clear).unwrap(), b"old restorable");
        assert_eq!(fs::read(&blocked).unwrap(), b"another writer's file");
        assert_eq!(fs::read(&blocked_backup).unwrap(), b"old occupied");
        assert_eq!(fs::read_dir(&recovery).unwrap().count(), 1);
    }
}
