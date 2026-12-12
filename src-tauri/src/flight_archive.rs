use std::collections::BTreeSet;
use std::fs::{self, File, FileTimes, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use chrono::NaiveDateTime;
use serde::Serialize;

use crate::flight_logs::fingerprint;

pub(crate) const ARCHIVE_DIRECTORY: &str = "non-flight telemetry";

pub(crate) fn lock_moves() -> Result<MutexGuard<'static, ()>, String> {
    static MOVES: Mutex<()> = Mutex::new(());
    MOVES
        .lock()
        .map_err(|_| "Cannot access archive operations".to_owned())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveItem {
    path: PathBuf,
    relative_path: PathBuf,
    #[serde(skip)]
    source_digest: String,
    #[serde(skip)]
    logbook_path: PathBuf,
    #[serde(skip)]
    logbook_digest: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveExclusion {
    relative_path: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveMove {
    source: PathBuf,
    destination: PathBuf,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveResult {
    moved: Vec<ArchiveMove>,
    errors: Vec<String>,
}

pub(crate) fn assess(
    root: &Path,
    path: &Path,
    source_digest: &str,
    interval: (NaiveDateTime, NaiveDateTime),
    logbook_path: &Path,
    logbook_digest: Option<&str>,
    maintained: &[(NaiveDateTime, NaiveDateTime)],
) -> Result<Option<ArchiveItem>, ArchiveExclusion> {
    let Ok(relative) = source_relative(root, path) else {
        return Ok(None);
    };
    let (first, last) = interval;
    if first > last
        || maintained
            .iter()
            .any(|&(start, end)| first <= end && last >= start)
    {
        return Ok(None);
    }
    if verify_digest(
        logbook_path,
        logbook_digest,
        "Maintained logbook changed since review",
    )
    .is_err()
    {
        return Ok(None);
    }
    if verify_digest(path, Some(source_digest), "Recording changed since review").is_err() {
        if path
            .ancestors()
            .any(|entry| fs::symlink_metadata(entry).is_ok_and(|metadata| metadata.is_symlink()))
            && fingerprint(path).is_ok_and(|digest| digest.as_deref() == Some(source_digest))
        {
            return Err(ArchiveExclusion {
                relative_path: relative.to_owned(),
            });
        }
        return Ok(None);
    }
    Ok(Some(ArchiveItem {
        path: path.to_owned(),
        relative_path: relative.to_owned(),
        source_digest: source_digest.to_owned(),
        logbook_path: logbook_path.to_owned(),
        logbook_digest: logbook_digest.map(str::to_owned),
    }))
}

#[cfg(test)]
fn apply(
    root: &Path,
    items: &[ArchiveItem],
    selection: &[PathBuf],
) -> Result<ArchiveResult, String> {
    let operations = lock_moves()?;
    apply_locked(&operations, root, items, selection)
}

pub(crate) fn apply_locked(
    _operations: &MutexGuard<'_, ()>,
    root: &Path,
    items: &[ArchiveItem],
    selection: &[PathBuf],
) -> Result<ArchiveResult, String> {
    let mut seen = BTreeSet::new();
    let selected = selection
        .iter()
        .filter(|path| seen.insert(path.as_path()))
        .map(|path| {
            items.iter().find(|item| item.path == *path).ok_or_else(|| {
                format!(
                    "The selection contains a recording outside this review: {}",
                    path.display()
                )
            })
        })
        .collect::<Result<Vec<_>, _>>()?;

    let mut result = ArchiveResult::default();
    for item in selected {
        match archive_one(root, item) {
            Ok(destination) => result.moved.push(ArchiveMove {
                source: item.path.clone(),
                destination,
            }),
            Err(error) => result
                .errors
                .push(format!("{}: {error}", item.relative_path.display())),
        }
    }
    Ok(result)
}

fn archive_one(root: &Path, item: &ArchiveItem) -> Result<PathBuf, String> {
    let relative = source_relative(root, &item.path)?;
    if relative != item.relative_path {
        return Err("The selected library changed since review".into());
    }
    let archived = Path::new(ARCHIVE_DIRECTORY).join(relative);
    move_verified(
        root,
        relative,
        &archived,
        &item.source_digest,
        || verify_logbook(item),
        || Ok(()),
    )?;
    Ok(root.join(archived))
}

pub(crate) fn check_destination(path: &Path) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing destination directory")?;
    match plain_directories(parent, false) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    match fs::symlink_metadata(path) {
        Ok(_) => Err(format!("Destination already exists at {}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn move_verified(
    root: &Path,
    from: &Path,
    to: &Path,
    expected: &str,
    check: impl Fn() -> Result<(), String>,
    record_publication: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if [from, to].iter().any(|path| {
        path.as_os_str().is_empty()
            || !path
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
    }) {
        return Err("Archive path is outside the selected library".into());
    }
    check()?;
    verify_digest(
        &root.join(from),
        Some(expected),
        "Recording changed since review",
    )?;

    // A canonical root keeps Windows long-path support when publishing through Win32.
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    let source = root.join(from);
    let destination = root.join(to);
    let parent = destination
        .parent()
        .ok_or("Missing destination directory")?;
    plain_directories(parent, true).map_err(|error| error.to_string())?;
    check_destination(&destination)?;

    publish_copy(&source, &destination, expected)?;
    record_publication()
        .and_then(|()| retire_source(&source, &destination, expected, &check))
        .map_err(|error| {
            format!(
                "{error}. A copy was published at {} before the move stopped",
                destination.display()
            )
        })
}

fn publish_copy(source: &Path, destination: &Path, expected: &str) -> Result<(), String> {
    let parent = destination.parent().ok_or("Missing archive directory")?;
    let (staged, mut output) =
        private_file(parent, "", ".part").map_err(|error| error.to_string())?;
    let staged = StagedCopy(staged);

    let mut input = File::open(source).map_err(|error| error.to_string())?;
    let metadata = input.metadata().map_err(|error| error.to_string())?;
    io::copy(&mut input, &mut output).map_err(|error| error.to_string())?;
    let times =
        FileTimes::new().set_modified(metadata.modified().map_err(|error| error.to_string())?);
    output.set_times(times).map_err(|error| error.to_string())?;
    output.sync_all().map_err(|error| error.to_string())?;
    drop(output);

    verify_digest(
        &staged.0,
        Some(expected),
        "Recording changed or archive verification failed",
    )?;
    move_without_overwrite(&staged.0, destination)
        .map_err(|error| format!("Could not publish archive entry: {error}"))?;
    Ok(())
}

fn retire_source(
    source: &Path,
    destination: &Path,
    expected: &str,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check()?;
    require_file(source).map_err(|error| error.to_string())?;
    let parent = source.parent().ok_or("Missing recording directory")?;
    let label: String = source
        .file_name()
        .ok_or("Missing recording name")?
        .to_string_lossy()
        .chars()
        .take(65)
        .collect();
    let (held, reservation) =
        private_file(parent, &label, ".archive-recovery").map_err(|error| error.to_string())?;
    drop(reservation);
    // Claim the public name first so a sync can recreate it without losing either recording.
    if let Err(error) = fs::rename(source, &held) {
        let _ = fs::remove_file(&held);
        return Err(format!("Could not claim the recording: {error}"));
    }
    let retire = || {
        verify_digest(&held, Some(expected), "Recording changed during archiving")?;
        check()?;
        verify_digest(
            destination,
            Some(expected),
            "Archive copy changed before retiring the recording",
        )?;
        fs::remove_file(&held).map_err(|error| error.to_string())
    };
    if let Err(error) = retire() {
        restore_source(&held, source).map_err(|restore| {
            format!(
                "{error}. Recover the recording from {} ({restore})",
                held.display()
            )
        })?;
        return Err(error);
    }
    Ok(())
}

fn restore_source(held: &Path, source: &Path) -> io::Result<()> {
    let parent = source.parent().ok_or(io::ErrorKind::InvalidInput)?;
    plain_directories(parent, false)?;
    move_without_overwrite(held, source)
}

struct StagedCopy(PathBuf);

impl Drop for StagedCopy {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn private_file(directory: &Path, label: &str, suffix: &str) -> io::Result<(PathBuf, File)> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    plain_directories(directory, false)?;
    loop {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = directory.join(format!(
            ".archive-{}-{id}-{label}{suffix}",
            std::process::id()
        ));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
}

#[cfg(windows)]
fn move_without_overwrite(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let from: Vec<u16> = from.as_os_str().encode_wide().chain([0]).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain([0]).collect();
    // Both null-terminated paths live across the call. Zero flags require a vacant
    // destination on the same volume, so publishing and restoring cannot clobber it.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_without_overwrite(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)?;
    fs::remove_file(from)
}

fn verify_logbook(item: &ArchiveItem) -> Result<(), String> {
    verify_digest(
        &item.logbook_path,
        item.logbook_digest.as_deref(),
        "Maintained logbook changed since review",
    )
}

pub(crate) fn verify_digest(
    path: &Path,
    expected: Option<&str>,
    changed: &str,
) -> Result<(), String> {
    let actual = match require_file(path) {
        Ok(()) => fingerprint(path).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    if actual.as_deref() != expected {
        return Err(changed.into());
    }
    Ok(())
}

pub(crate) fn require_file(path: &Path) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    plain_directories(parent, false)?;
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::other(format!(
            "Expected an unlinked file at {}",
            path.display()
        )));
    }
    Ok(())
}

pub(crate) fn source_relative<'a>(root: &Path, source: &'a Path) -> Result<&'a Path, String> {
    let relative = source
        .strip_prefix(root)
        .map_err(|_| "Recording is outside the selected library")?;
    if !source.is_absolute()
        || relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err("Recording is outside the selected library".into());
    }
    if source
        .iter()
        .any(|part| part.eq_ignore_ascii_case(ARCHIVE_DIRECTORY))
    {
        return Err("Recording is already inside a non-flight archive".into());
    }
    Ok(relative)
}

fn plain_directories(path: &Path, create: bool) -> io::Result<()> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected an absolute directory path",
        ));
    }
    let directories = path.ancestors().collect::<Vec<_>>();
    for directory in directories.into_iter().rev() {
        let metadata = match fs::symlink_metadata(directory) {
            Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
                match fs::create_dir(directory) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
                fs::symlink_metadata(directory)?
            }
            result => result?,
        };
        if !metadata.is_dir() {
            return Err(io::Error::other(format!(
                "Expected an unlinked directory at {}",
                directory.display()
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
