use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

const ARCHIVE_DIRECTORY: &str = "non-flight telemetry";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryGroup {
    model: String,
    files: Vec<LibraryFile>,
    latest_ms: Option<f64>,
    total_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryFile {
    path: String,
    name: String,
    modified_ms: Option<f64>,
    size_bytes: u64,
}

#[tauri::command]
pub(crate) async fn scan_library(path: PathBuf) -> Result<Vec<LibraryGroup>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&path))
        .await
        .map_err(|error| format!("Library scan stopped: {error}"))?
        .map_err(|error| format!("Could not read the library folder: {error}"))
}

fn scan(root: &Path) -> io::Result<Vec<LibraryGroup>> {
    let mut pending = vec![fs::read_dir(root)?];
    let mut groups = BTreeMap::<String, LibraryGroup>::new();
    while let Some(entries) = pending.pop() {
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            // Directory links and junctions can leave the library or cycle back
            // into it. A link explicitly chosen as the root is browsable.
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if !entry.file_name().eq_ignore_ascii_case(ARCHIVE_DIRECTORY) {
                    pending.extend(fs::read_dir(entry.path()));
                }
                continue;
            }
            let path = entry.path();
            if !kind.is_file() || !supported_extension(&path) {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let Some(file_path) = path.to_str() else {
                continue;
            };
            let model = model_from_path(&path, root);
            let group = groups.entry(model.clone()).or_insert_with(|| LibraryGroup {
                model,
                files: Vec::new(),
                latest_ms: None,
                total_bytes: 0,
            });
            let modified_ms = metadata.modified().ok().map(epoch_ms);
            if modified_ms > group.latest_ms {
                group.latest_ms = modified_ms;
            }
            group.total_bytes = group.total_bytes.saturating_add(metadata.len());
            group.files.push(LibraryFile {
                path: file_path.to_owned(),
                name: entry.file_name().to_string_lossy().into_owned(),
                modified_ms,
                size_bytes: metadata.len(),
            });
        }
    }
    Ok(groups.into_values().collect())
}

fn supported_extension(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        extension.eq_ignore_ascii_case("csv") || extension.eq_ignore_ascii_case("log")
    })
}

fn model_from_path(path: &Path, root: &Path) -> String {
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

#[cfg(test)]
mod tests {
    use std::time::{Duration, SystemTime};

    use super::*;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path =
                std::env::temp_dir().join(format!("rusty-library-{}-{nonce}", std::process::id()));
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
        assert_eq!(aether.total_bytes, 24);
        assert_eq!(aether.latest_ms, Some(2000.0));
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
}
