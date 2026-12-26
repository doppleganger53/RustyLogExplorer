pub(crate) mod analysis;
pub(crate) mod state;
pub(crate) mod watch;

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::AppHandle;

use crate::flight_archive::ARCHIVE_DIRECTORY;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryGroup {
    model: String,
    files: Vec<LibraryFile>,
    aircraft_archived: bool,
    preview_metrics: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryFile {
    path: String,
    name: String,
    modified_ms: Option<f64>,
    #[serde(skip)]
    modified_ns: Option<i64>,
    size_bytes: u64,
    metadata: Option<analysis::RecordingSummary>,
    original_relative_path: PathBuf,
    archived: bool,
    individually_archived: bool,
    moved: bool,
    classification_override: Option<state::ClassificationOverride>,
}

#[tauri::command]
pub(crate) async fn scan_library(
    path: PathBuf,
    passive: Option<bool>,
    app: AppHandle,
) -> Result<Vec<LibraryGroup>, String> {
    let database = state::data_dir(&app)?.join("rusty-state.sqlite3");
    tauri::async_runtime::spawn_blocking(move || {
        if passive == Some(true) {
            return state::passive_scan(&path, &database);
        }
        watch::scan_and_watch(&app, path, &database)
    })
    .await
    .map_err(|error| format!("Library scan stopped: {error}"))?
}

pub(crate) fn active_recording_paths(
    root: &Path,
    policy: &state::ArchivePolicy,
    check: impl Fn() -> io::Result<()>,
) -> io::Result<Vec<PathBuf>> {
    let mut paths: Vec<_> = active_inventory(root, policy, check)?
        .into_iter()
        .flat_map(|group| group.files.into_iter().map(|file| PathBuf::from(file.path)))
        .collect();
    paths.sort();
    Ok(paths)
}

fn active_inventory(
    root: &Path,
    policy: &state::ArchivePolicy,
    check: impl Fn() -> io::Result<()>,
) -> io::Result<Vec<LibraryGroup>> {
    inventory(root, check, |path, directory| {
        if directory {
            !policy.skip_directory(path.strip_prefix(root).unwrap())
        } else {
            !policy.archived(root, path)
        }
    })
}

#[cfg(test)]
fn scan(root: &Path) -> io::Result<Vec<LibraryGroup>> {
    inventory(root, || Ok(()), |_, _| true)
}

fn inventory(
    root: &Path,
    check: impl Fn() -> io::Result<()>,
    include: impl Fn(&Path, bool) -> bool,
) -> io::Result<Vec<LibraryGroup>> {
    let mut pending = vec![root.to_owned()];
    let mut groups = BTreeMap::<String, LibraryGroup>::new();
    while let Some(directory) = pending.pop() {
        check()?;
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if directory == root => return Err(error),
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            check()?;
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() || follow_junction(&path, root, kind) {
                if !is_archive_name(&entry.file_name()) && include(&path, true) {
                    pending.push(path);
                }
                continue;
            }
            if !supported_extension(&path) || !include(&path, false) {
                continue;
            }
            let metadata = if kind.is_symlink() {
                fs::metadata(&path)
            } else {
                entry.metadata()
            };
            let Ok(metadata) = metadata else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let Some(file_path) = path.to_str() else {
                continue;
            };
            let model = model_from_path(&path, root);
            let group = groups
                .entry(model.clone())
                .or_insert_with(|| LibraryGroup::new(model));
            group.add(LibraryFile {
                path: file_path.to_owned(),
                name: entry.file_name().to_string_lossy().into_owned(),
                modified_ms: metadata.modified().ok().map(epoch_ms),
                modified_ns: modified_ns(&metadata),
                size_bytes: metadata.len(),
                metadata: None,
                original_relative_path: path
                    .strip_prefix(root)
                    .expect("scanned path is within its root")
                    .to_owned(),
                archived: false,
                individually_archived: false,
                moved: false,
                classification_override: None,
            });
        }
    }
    Ok(groups.into_values().collect())
}

impl LibraryGroup {
    fn new(model: String) -> Self {
        Self {
            model,
            files: Vec::new(),
            aircraft_archived: false,
            preview_metrics: None,
        }
    }

    fn add(&mut self, file: LibraryFile) {
        self.files.push(file);
    }
}

fn is_archive_name(name: &OsStr) -> bool {
    name.eq_ignore_ascii_case(ARCHIVE_DIRECTORY)
}

#[cfg(windows)]
pub(crate) fn follow_junction(path: &Path, root: &Path, kind: fs::FileType) -> bool {
    use std::os::windows::fs::FileTypeExt;

    // Only resolve actual junctions. Ordinary folders and cloud placeholders
    // are scanned with directory enumeration and file metadata.
    if !kind.is_symlink_dir() || !is_junction(path) || path.file_name().is_some_and(is_archive_name)
    {
        return false;
    }
    let Ok(target) = path.canonicalize() else {
        return false;
    };
    if target.iter().any(is_archive_name) {
        return false;
    }

    // Compare just this lineage so two sibling mounts of the same recordings
    // remain independently browsable.
    for parent in path.ancestors().skip(1) {
        let Ok(resolved) = parent.canonicalize() else {
            return false;
        };
        if resolved.starts_with(&target) {
            return false;
        }
        if parent == root {
            break;
        }
    }
    true
}

#[cfg(windows)]
fn is_junction(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_TAG_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    use windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_MOUNT_POINT;

    let Ok(handle) = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    else {
        return false;
    };
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // The handle remains valid and the output buffer matches FileAttributeTagInfo.
    let success = unsafe {
        GetFileInformationByHandleEx(
            handle.as_raw_handle(),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    success != 0 && info.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT
}

#[cfg(not(windows))]
pub(crate) fn follow_junction(_: &Path, _: &Path, _: fs::FileType) -> bool {
    false
}

fn supported_extension(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        extension.eq_ignore_ascii_case("csv") || extension.eq_ignore_ascii_case("log")
    })
}

pub(crate) fn model_from_path(path: &Path, root: &Path) -> String {
    let relative = path
        .strip_prefix(root)
        .expect("scanned path is within its root");
    if let Some(directory) = relative.parent().and_then(|parent| parent.iter().next()) {
        return directory.to_string_lossy().into_owned();
    }

    let stem = path.file_stem().and_then(OsStr::to_str).unwrap_or_default();
    let year = stem.as_bytes().windows(5).position(|slice| {
        matches!(slice[0], b'-' | b'_' | b' ') && slice[1..].iter().all(u8::is_ascii_digit)
    });
    let prefix = stem[..year.unwrap_or(stem.len())].trim();
    if !prefix.is_empty() {
        return prefix.to_owned();
    }

    path.ancestors()
        .skip(1)
        .filter_map(Path::file_name)
        .find(|part| {
            !["logs", "log", "telemetry", "csv", "sd", "models"]
                .iter()
                .any(|generic| part.eq_ignore_ascii_case(generic))
        })
        .map_or_else(
            || "Unsorted".to_owned(),
            |part| part.to_string_lossy().into_owned(),
        )
}

fn epoch_ms(time: SystemTime) -> f64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs_f64() * 1000.0,
        Err(error) => -error.duration().as_secs_f64() * 1000.0,
    }
}

fn modified_ns(metadata: &fs::Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH);
    let ns = modified.map_or_else(
        |before| -(before.duration().as_nanos() as i128),
        |after| after.as_nanos() as i128,
    );
    i64::try_from(ns).ok()
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime};

    use super::*;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "rusty-library-{}-{nonce}-{sequence}",
                std::process::id()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn write(&self, relative: &str, data: &[u8], modified_ms: u64) {
            let path = self.0.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut file = fs::File::create(path).unwrap();
            io::Write::write_all(&mut file, data).unwrap();
            file.set_modified(UNIX_EPOCH + Duration::from_millis(modified_ms))
                .unwrap();
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn groups_loose_recording_metadata_and_skips_nested_archives() {
        let folder = TestDirectory::new();
        folder.write("Aether/first/no-gps.csv", b"x", 1000);
        folder.write("Aether/second/no-gps.csv", b"invalid telemetry bytes", 2000);
        folder.write("Beacon/part.LOG", b"not parsed", 3000);
        folder.write("Beacon/ignore.tlm", b"", 4000);
        folder.write(" Scout -2026-01-12.CSV", b"", 5000);
        folder.write(
            "Aether/Non-flight telemetry/Archived/excluded.csv",
            b"",
            6000,
        );

        let groups = scan(&folder.0).unwrap();
        assert_eq!(
            groups
                .iter()
                .map(|group| group.model.as_str())
                .collect::<Vec<_>>(),
            ["Aether", "Beacon", "Scout"],
        );
        let aether = &groups[0];
        assert_eq!(aether.files.len(), 2);
        assert_eq!(
            aether.files.iter().map(|file| file.size_bytes).sum::<u64>(),
            24
        );
        assert!(aether
            .files
            .iter()
            .any(|file| file.modified_ms == Some(2000.0)));
        assert!(aether.files.iter().all(|file| file.name == "no-gps.csv"));
        assert_ne!(aether.files[0].path, aether.files[1].path);

        let archive = scan(&folder.0.join("Aether").join("Non-flight telemetry")).unwrap();
        assert_eq!(archive[0].model, "Archived");
        assert_eq!(archive[0].files[0].name, "excluded.csv");
    }

    #[test]
    fn rejects_a_root_that_is_not_a_directory() {
        let folder = TestDirectory::new();
        folder.write("log.csv", b"", 1000);
        assert!(scan(&folder.0.join("log.csv")).is_err());
        assert!(scan(&folder.0.join("missing")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn traverses_windows_junction_aliases_without_revisiting_ancestors_or_archives() {
        fn junction(path: &Path, target: &Path) {
            let output = crate::hidden_test_command("cmd.exe")
                .args(["/d", "/c", "mklink", "/j"])
                .arg(path)
                .arg(target)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "Could not create test junction: {}",
                String::from_utf8_lossy(&output.stderr),
            );
        }

        let folder = TestDirectory::new();
        let root = folder.0.join("Library");
        let archive = folder.0.join(ARCHIVE_DIRECTORY);
        let recordings = folder.0.join("Recordings");
        fs::create_dir(&root).unwrap();
        folder.write("Recordings/flight.csv", b"x", 1000);
        folder.write("non-flight telemetry/model/idle.csv", b"x", 2000);
        junction(&root.join("Model 2"), &recordings);
        junction(&root.join("Model 10"), &recordings);
        junction(&recordings.join("Loop"), &recordings);
        junction(&root.join("Parent loop"), &folder.0);
        junction(&root.join("Archived logs"), &archive);

        let groups = scan(&root).unwrap();
        assert_eq!(groups.len(), 2);
        for group in groups {
            assert_eq!(group.files.len(), 1);
            assert_eq!(
                Path::new(&group.files[0].path),
                root.join(group.model).join("flight.csv"),
            );
        }
        let archived = scan(&root.join("Archived logs")).unwrap();
        assert_eq!(archived[0].files[0].name, "idle.csv");
    }

    #[cfg(unix)]
    #[test]
    fn scans_loose_file_links_but_skips_directory_symlinks() {
        let folder = TestDirectory::new();
        folder.write("Model/flight.csv", b"flight", 1000);
        std::os::unix::fs::symlink("Model/flight.csv", folder.0.join("Copy.CSV")).unwrap();
        std::os::unix::fs::symlink("Model", folder.0.join("Duplicate model")).unwrap();
        std::os::unix::fs::symlink("..", folder.0.join("Model/Loop")).unwrap();

        let groups = scan(&folder.0).unwrap();
        assert_eq!(groups.len(), 2);
        let copy = &groups[0];
        assert_eq!(copy.model, "Copy");
        assert_eq!(copy.files[0].name, "Copy.CSV");
        assert_eq!(copy.files[0].size_bytes, 6);
        assert_eq!(copy.files[0].modified_ms, Some(1000.0));
    }
}
