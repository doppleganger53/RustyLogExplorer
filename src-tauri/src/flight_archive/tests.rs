use super::*;

struct Fixtures(PathBuf);

impl Fixtures {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "rusty-archive-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn write(&self, path: &str, bytes: &[u8]) -> PathBuf {
        let path = self.0.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        path
    }

    fn candidate(&self, path: &Path, book: &Path) -> Option<ArchiveItem> {
        assess(
            &self.0,
            path,
            &fingerprint(path).unwrap().unwrap(),
            (time(5), time(10)),
            book,
            fingerprint(book).unwrap().as_deref(),
            &[],
        )
        .ok()
        .flatten()
    }
}

impl Drop for Fixtures {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn time(minute: u32) -> NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(2026, 8, 1)
        .unwrap()
        .and_hms_opt(10, minute, 0)
        .unwrap()
}

#[test]
fn archives_only_selected_ground_bytes_and_rejects_unreviewed_requests() {
    let files = Fixtures::new();
    let book = files.write("flight-logs/Falcon.md", b"pilot notes");
    let selected = files.write(
        "Falcon/staging/selected.csv",
        b"Date,Time,Volts\r\n2026-08-01,03:00:00,10\r\n",
    );
    let unchecked = files.write("Falcon/unchecked.csv", b"leave me");
    let unknown = files.write("Falcon/other.csv", b"never reviewed");
    let items = [
        files.candidate(&selected, &book).unwrap(),
        files.candidate(&unchecked, &book).unwrap(),
    ];
    let archive = files.0.join(ARCHIVE_DIRECTORY);
    let expected = fs::read(&selected).unwrap();
    let modified = fs::metadata(&selected).unwrap().modified().unwrap();

    let cancelled = apply(&files.0, &items, &[]).unwrap();
    assert!(cancelled.moved.is_empty() && cancelled.errors.is_empty());
    assert!(apply(&files.0, &items, &[selected.clone(), unknown]).is_err());
    assert!(!archive.exists());
    let result = apply(&files.0, &items, &[selected.clone(), selected.clone()]).unwrap();
    let destination = archive.join("Falcon/staging/selected.csv");
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    assert_eq!(result.moved.len(), 1);
    assert_eq!(result.moved[0].source, selected);
    assert_eq!(result.moved[0].destination, destination);
    assert_eq!(fs::read(&destination).unwrap(), expected);
    assert_eq!(
        fs::metadata(&destination).unwrap().modified().unwrap(),
        modified
    );
    assert!(!selected.exists());
    assert_eq!(fs::read(unchecked).unwrap(), b"leave me");
    assert_eq!(fs::read(book).unwrap(), b"pilot notes");
}

#[test]
fn leaves_stale_sources_and_collisions_untouched_while_moving_an_independent_recording() {
    let files = Fixtures::new();
    let book = files.write("flight-logs/Falcon.md", b"book");
    let colliding = files.write("Falcon/colliding.csv", b"still here");
    let changed = files.write("Falcon/changed.csv", b"reviewed");
    let good = files.write("Falcon/good.csv", b"ground");
    let selected = [colliding.clone(), changed.clone(), good.clone()];
    let items = selected
        .each_ref()
        .map(|path| files.candidate(path, &book).unwrap());
    let collision = files.write(
        "non-flight telemetry/Falcon/colliding.csv",
        b"keep destination",
    );
    fs::write(&changed, b"new recording").unwrap();

    let result = apply(&files.0, &items, &selected).unwrap();
    assert_eq!(result.moved.len(), 1);
    assert_eq!(result.errors.len(), 2);
    assert!(result.errors[0].contains("already exists"));
    assert!(result.errors[1].contains("Recording changed"));
    assert_eq!(fs::read(collision).unwrap(), b"keep destination");
    assert_eq!(fs::read(colliding).unwrap(), b"still here");
    assert_eq!(fs::read(changed).unwrap(), b"new recording");
    assert!(!good.exists());
    assert_eq!(fs::read(&result.moved[0].destination).unwrap(), b"ground");
}

#[test]
fn protects_overlapping_and_archived_recordings_and_a_created_logbook() {
    let files = Fixtures::new();
    let absent = files.0.join("flight-logs/Falcon.md");
    let source = files.write("Falcon/close.csv", b"ground");
    let old = files.write(
        "flight-logs/Non-flight telemetry/Falcon/old.csv",
        b"archived",
    );
    let digest = fingerprint(&source).unwrap().unwrap();
    let outside = Fixtures::new();
    let outside_source = outside.write("outside.csv", b"ground");
    assert!(!absent.exists());
    assert!(files.candidate(&old, &absent).is_none());
    assert!(files.candidate(&outside_source, &absent).is_none());
    assert!(assess(
        &files.0,
        &source,
        &digest,
        (time(5), time(10)),
        &absent,
        None,
        &[(time(10), time(12))],
    )
    .ok()
    .flatten()
    .is_none());
    let item = files.candidate(&source, &absent).unwrap();
    files.write("flight-logs/Falcon.md", b"new logbook");
    let result = apply(&files.0, &[item], std::slice::from_ref(&source)).unwrap();
    assert!(result.moved.is_empty() && result.errors[0].contains("Maintained logbook changed"));
    assert_eq!(fs::read(source).unwrap(), b"ground");
    assert!(!files.0.join(ARCHIVE_DIRECTORY).exists());
}

#[test]
fn retains_the_verified_archive_and_restores_a_sync_replacement() {
    let files = Fixtures::new();
    let book = files.write("flight-logs/Falcon.md", b"book");
    let source = files.write("Falcon/bench.csv", b"reviewed");
    let item = files.candidate(&source, &book).unwrap();
    let destination = files.write("non-flight telemetry/Falcon/bench.csv", b"reviewed");
    fs::write(&source, b"sync replacement").unwrap();

    let error = retire_source(&source, &destination, &item.source_digest, &|| {
        verify_logbook(&item)
    })
    .unwrap_err();
    assert!(error.contains("Recording changed"));
    assert_eq!(fs::read(&source).unwrap(), b"sync replacement");
    assert_eq!(fs::read(destination).unwrap(), b"reviewed");
    assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn keeps_recovery_bytes_when_the_original_name_is_occupied() {
    let files = Fixtures::new();
    let held = files.write("Falcon/bench.archive-recovery", b"saved during archive");
    let source = files.write("Falcon/bench.csv", b"new sync file");

    assert!(restore_source(&held, &source).is_err());
    assert_eq!(fs::read(&held).unwrap(), b"saved during archive");
    assert_eq!(fs::read(&source).unwrap(), b"new sync file");
}

#[test]
fn a_failed_copy_leaves_the_source_and_can_retry() {
    let files = Fixtures::new();
    let book = files.write("flight-logs/Falcon.md", b"book");
    let source = files.write("Falcon/bench.csv", b"reviewed");
    let item = files.candidate(&source, &book).unwrap();
    let dest = files.0.join(ARCHIVE_DIRECTORY).join("Falcon/bench.csv");
    fs::create_dir_all(dest.parent().unwrap()).unwrap();
    fs::write(&source, b"changed during copy").unwrap();

    assert!(publish_copy(&source, &dest, &item.source_digest).is_err());
    assert_eq!(fs::read(&source).unwrap(), b"changed during copy");
    assert_eq!(fs::read_dir(dest.parent().unwrap()).unwrap().count(), 0);
    fs::write(&source, b"reviewed").unwrap();
    let result = apply(&files.0, &[item], std::slice::from_ref(&source)).unwrap();
    assert_eq!(result.moved.len(), 1);
    assert_eq!(fs::read(dest).unwrap(), b"reviewed");
    assert!(!source.exists());
}

#[cfg(any(windows, unix))]
#[test]
fn rejects_a_linked_source_directory_and_a_link_added_at_the_archive_destination() {
    let files = Fixtures::new();
    let outside = Fixtures::new();
    let book = files.write("flight-logs/Falcon.md", b"book");
    let source = files.write("Falcon/bench.csv", b"ground");
    let outside_source = outside.write("bench.csv", b"outside");
    let alias = files.0.join("Alias");
    link_directory(&outside.0, &alias);
    let linked_source = alias.join("bench.csv");
    let excluded = assess(
        &files.0,
        &linked_source,
        &fingerprint(&outside_source).unwrap().unwrap(),
        (time(5), time(10)),
        &book,
        fingerprint(&book).unwrap().as_deref(),
        &[],
    );
    assert!(
        matches!(excluded, Err(reason) if reason.relative_path == Path::new("Alias").join("bench.csv"))
    );
    assert!(apply(&files.0, &[], &[linked_source]).is_err());
    let item = files.candidate(&source, &book).unwrap();
    let archive = files.0.join(ARCHIVE_DIRECTORY);
    link_directory(&outside.0, &archive);

    let result = apply(&files.0, &[item], std::slice::from_ref(&source)).unwrap();
    assert!(result.moved.is_empty() && result.errors[0].contains("unlinked directory"));
    assert_eq!(fs::read(outside_source).unwrap(), b"outside");
    assert_eq!(fs::read_dir(&outside.0).unwrap().count(), 1);
    assert_eq!(fs::read(source).unwrap(), b"ground");
}

#[cfg(any(windows, unix))]
#[test]
fn rejects_a_source_directory_replaced_by_a_link_after_review() {
    let files = Fixtures::new();
    let outside = Fixtures::new();
    let book = files.write("flight-logs/Falcon.md", b"book");
    let source = files.write("Falcon/bench.csv", b"ground");
    let outside_source = outside.write("bench.csv", b"ground");
    let item = files.candidate(&source, &book).unwrap();
    let folder = source.parent().unwrap();
    let renamed = files.0.join("Original");
    fs::rename(folder, &renamed).unwrap();
    link_directory(&outside.0, folder);

    let result = apply(&files.0, &[item], std::slice::from_ref(&source)).unwrap();
    assert!(result.moved.is_empty() && result.errors[0].contains("unlinked directory"));
    assert!(!files.0.join(ARCHIVE_DIRECTORY).exists());
    assert_eq!(fs::read(renamed.join("bench.csv")).unwrap(), b"ground");
    assert_eq!(fs::read(outside_source).unwrap(), b"ground");
    assert_eq!(fs::read_dir(&outside.0).unwrap().count(), 1);
}

#[cfg(unix)]
fn link_directory(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(windows)]
fn link_directory(target: &Path, link: &Path) {
    let target = target.to_str().unwrap().trim_start_matches(r"\\?\");
    let link = link.to_str().unwrap().trim_start_matches(r"\\?\");
    let result = crate::hidden_test_command("cmd.exe")
        .args(["/D", "/C", "mklink", "/J", link, target])
        .output()
        .unwrap();
    assert!(result.status.success(), "{result:?}");
}
