use std::fs;

use super::*;
use crate::flight_detection::{analyze_bytes, MetricPolicy};
use crate::flight_logs::{decision_db, history::tests::synthetic, remember};

fn scan(root: &Path) -> Fleet {
    scan_mode(root, Scan::Incremental)
}

fn scan_mode(root: &Path, mode: Scan) -> Fleet {
    READS.with_borrow_mut(Vec::clear);
    let database = root.join("state.sqlite3");
    let fleet = collect(
        root,
        &root.join("books"),
        &database,
        &mut decision_db(&database).unwrap(),
        "scope",
        mode,
        || Ok(()),
        |_, _| {},
    )
    .unwrap();
    assert_eq!(fleet.read_count, READS.with_borrow(Vec::len));
    fleet
}

#[test]
fn ambiguous_activity_rechecks_weak_file_identity_but_not_every_routine_open() {
    let mut entry = cache::Entry {
        digest: "previous".into(),
        stamp: Some("weak:unchanged".into()),
    };
    assert_eq!(
        Scan::Incremental.reusable_stamp(&entry),
        Some("weak:unchanged")
    );
    assert_eq!(Scan::Activity.reusable_stamp(&entry), None);
    entry.stamp = Some("strong".into());
    assert_eq!(Scan::Activity.reusable_stamp(&entry), Some("strong"));
    assert_eq!(Scan::Full.reusable_stamp(&entry), None);
}

#[test]
fn reopen_reads_only_changed_or_new_recordings_and_full_reads_everything() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    let copy = root.join("Falcon-2026-08-02.csv");
    fs::write(&path, synthetic()).unwrap();
    fs::write(root.join("Wren-2026-08-01.csv"), "bad input").unwrap();
    let first = scan(root);
    assert_eq!(first.read_count, 2);
    let warm = scan(root);
    assert_eq!(warm.read_count, 0);
    assert_eq!(warm.errors, first.errors);
    fs::copy(&path, &copy).unwrap();
    let copied = scan(root);
    assert_eq!(
        (copied.read_count, copied.analyzed, copied.duplicates),
        (1, 0, 1)
    );
    READS.with_borrow(|reads| assert_eq!(reads.as_slice(), std::slice::from_ref(&copy)));
    fs::remove_file(&copy).unwrap();
    let removed = scan(root);
    assert!(removed.library_changed);
    assert_eq!(removed.read_count, 0);
    let modified = path.metadata().unwrap().modified().unwrap();
    fs::rename(&path, root.join("previous.bak")).unwrap();
    fs::write(&path, synthetic().replace(";123;", ";124;")).unwrap();
    OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let changed = scan(root);
    READS.with_borrow(|reads| assert_eq!(reads.as_slice(), std::slice::from_ref(&path)));
    assert_ne!(changed.flights[0].id, first.flights[0].id);
    assert_eq!(scan(root).read_count, 0);
    let full = scan_mode(root, Scan::Full);
    assert_eq!((full.read_count, full.analyzed), (2, 0));
    assert!(!full.library_changed);
    assert_eq!(full.errors, first.errors);
}

#[test]
fn full_verification_corrects_a_false_metadata_hit_and_invalidates_the_catalog() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    fs::write(&path, synthetic()).unwrap();
    let first = scan(root);
    fs::write(&path, synthetic().replace(";123;", ";124;")).unwrap();
    let db = decision_db(&root.join("state.sqlite3")).unwrap();
    // Simulate a provider returning the same identity and change time for
    // different bytes. Full verification must disregard even a matching stamp.
    db.execute(
        "UPDATE trend_file_stamps SET stamp=?1",
        [signature(&path).unwrap().unwrap()],
    )
    .unwrap();
    db.execute_batch(
        "CREATE TABLE library_catalog AS SELECT library, relative, digest AS summary FROM trend_files;",
    ).unwrap();
    let full = scan_mode(root, Scan::Full);
    assert_eq!(full.read_count, 1);
    assert!(full.library_changed);
    assert_ne!(full.flights[0].id, first.flights[0].id);
    let invalidated: bool = db
        .query_row("SELECT summary IS NULL FROM library_catalog", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(invalidated);
    let warm = scan(root);
    assert_eq!(warm.read_count, 0);
    assert_eq!(warm.flights[0].id, full.flights[0].id);
}

#[test]
fn unstamped_or_invalid_analysis_is_verified_once() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("Falcon-2026-08-01.csv"), synthetic()).unwrap();
    let first = scan(root);
    let db = decision_db(&root.join("state.sqlite3")).unwrap();
    for mutation in [
        "DROP TABLE trend_file_stamps",
        "UPDATE trend_measurements SET intervals=x'00'",
        "UPDATE trend_measurements SET version=0",
        "UPDATE trend_measurements SET policy='other'",
        "UPDATE trend_measurements SET aircraft='other'",
        "UPDATE trend_measurements SET scope='other' WHERE scope='scope'",
        "DELETE FROM trend_measurements",
    ] {
        db.execute(mutation, []).unwrap();
        let repaired = scan(root);
        assert_eq!(repaired.read_count, 1, "{mutation}");
        assert_eq!(repaired.flights[0].id, first.flights[0].id);
        assert!(!repaired.library_changed);
        assert_eq!(scan(root).read_count, 0, "{mutation}");
    }
}

#[test]
fn replacement_during_warm_replay_does_not_publish_stale_analysis() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    fs::write(&path, synthetic()).unwrap();
    let first = scan(root);
    let database = root.join("state.sqlite3");
    let result = collect(
        root,
        &root.join("books"),
        &database,
        &mut decision_db(&database).unwrap(),
        "scope",
        Scan::Incremental,
        || Ok(()),
        |done, _| {
            if done == 1 {
                fs::write(&path, synthetic().replace(";123;", ";1234;")).unwrap();
            }
        },
    );
    assert!(
        matches!(result, Err(logbook::ReadError::Other { message }) if message.contains("Recordings changed"))
    );
    let retry = scan(root);
    assert_eq!(retry.read_count, 1);
    assert_ne!(first.flights[0].id, retry.flights[0].id);
}

#[test]
fn replay_save_and_renumber_keep_exact_in_flight_identity() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let original = root.join("Falcon-2026-08-01.csv");
    let copy = root.join("Falcon-2026-08-02.csv");
    fs::write(&original, synthetic()).unwrap();
    fs::copy(&original, &copy).unwrap();
    let first = scan(root);
    assert!(first.errors.is_empty(), "{:?}", first.errors);
    assert_eq!((first.files, first.analyzed, first.duplicates), (2, 1, 1));
    assert_eq!(first.updates.len(), 2);
    assert_eq!(
        first
            .updates
            .iter()
            .map(|file| file.automatic)
            .sum::<usize>(),
        1
    );
    assert_eq!(
        first
            .updates
            .iter()
            .map(|file| file.duplicates)
            .sum::<usize>(),
        1
    );
    assert_eq!(first.flights.len(), 1);
    let flight = &first.flights[0];
    assert_eq!(flight.number, None);
    assert!(!root.join("books").exists());
    let replay = scan(root);
    assert_eq!(replay.analyzed, 0);
    assert!(replay.updates.is_empty());
    assert!(!replay.library_changed);
    let interval = replay.flights[0].interval.as_ref().unwrap();
    let load = interval.metrics.iter().find(|m| m.channel_id == 7).unwrap();
    assert_eq!((load.max.value, load.max.source_row), (123.0, 65));
    fs::remove_file(&original).unwrap();
    fs::create_dir(root.join("books")).unwrap();
    let book = root.join("books/Falcon-flight-log.md");
    for number in [1, 8] {
        let text = format!(
            "# Falcon Flight Log\n| Flight number | Date/time | Flight duration | Notes |\n|---|---|---|---|\n| {number} | {} | {} | retained |\n",
            flight.display_start, flight.duration
        );
        fs::write(&book, &text).unwrap();
        let saved = scan(root);
        assert!(saved.errors.is_empty(), "{:?}", saved.errors);
        assert_eq!(saved.flights.len(), 1);
        assert_eq!(saved.flights[0].number, Some(number));
        assert_eq!(saved.flights[0].id, flight.id);
        assert_eq!(fs::read_to_string(&book).unwrap(), text);
    }
    fs::write(&copy, synthetic().replace(";123;", ";124;")).unwrap();
    let changed = scan(root);
    assert!(changed.library_changed);
    assert_eq!(changed.analyzed, 1);
    assert_ne!(changed.flights[0].id, flight.id);
    fs::write(&original, synthetic()).unwrap();
    let conflict = scan(root);
    assert!(conflict.updates.iter().any(|file| file.error.is_some()));
    assert!(conflict.updates.iter().all(|file| !file.retryable));
    assert_eq!(conflict.flights.len(), 1);
    assert!(conflict.flights[0].interval.is_none());
    assert!(conflict.flights[0]
        .reason
        .as_ref()
        .unwrap()
        .contains("Conflicting"));
}

#[test]
fn a_revised_decision_applies_to_all_copies_without_reparsing() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    let text = synthetic();
    fs::write(&path, &text).unwrap();
    fs::copy(&path, root.join("Falcon-2026-08-02.csv")).unwrap();
    let analysis =
        analyze_bytes(&path, "Falcon", &MetricPolicy::default(), text.as_bytes()).unwrap();
    let candidate = &analysis.candidates[0];
    assert_eq!(scan(root).flights.len(), 1);
    let mut db = decision_db(&root.join("state.sqlite3")).unwrap();
    for decision in [Decision::Reject, Decision::Accept] {
        remember(&mut db, &root.join("books"), &candidate.id, decision).unwrap();
        let fleet = scan(root);
        assert_eq!(fleet.read_count, 0);
        assert_eq!((fleet.analyzed, fleet.duplicates, fleet.manual), (0, 1, 1));
        assert_eq!(fleet.updates.len(), 1);
        assert!(!fleet.updates[0].changed);
        assert_eq!(
            fleet.flights.len(),
            usize::from(decision == Decision::Accept)
        );
    }
    let mut pending = candidate.clone();
    pending.confidence = "uncertain".into();
    let mut aircraft = Aircraft::default();
    let mut fleet = Fleet::default();
    let interval = scan(root).flights.remove(0).interval.unwrap();
    aircraft.observe(&mut fleet, &analysis.sha256, pending, interval, None);
    aircraft.finish("Falcon", &mut fleet);
    assert_eq!(fleet.pending, 1);
    assert!(fleet.flights.is_empty());
}

#[test]
fn multiple_intervals_are_ordered_and_archived_files_are_not_read() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    let mut text = synthetic();
    let second = text.replace("2026-08-01T09:", "2026-08-01T10:");
    text.push_str(second.split_once('\n').unwrap().1);
    fs::write(&path, text).unwrap();
    fs::write(root.join("Wren-2026-08-01.csv"), "bad input").unwrap();
    let first = scan(root);
    assert_eq!(first.errors.len(), 1);
    assert!(first.updates.iter().all(|file| !file.retryable));
    assert_eq!(first.flights.len(), 2);
    assert_ne!(first.flights[0].id, first.flights[1].id);
    assert!(first.flights[0].end_source_row < first.flights[1].start_source_row);
    let database = root.join("state.sqlite3");
    state::moved_sources(root, &database).unwrap();
    let db = decision_db(&database).unwrap();
    db.execute(
        "INSERT INTO library_recordings(library,relative,model,membership) VALUES(?1,?2,'Falcon',1)",
        [root_key(root), path_key(path.strip_prefix(root).unwrap())],
    )
    .unwrap();
    fs::write(&path, "archived").unwrap();
    let archived = scan(root);
    assert_eq!(archived.read_count, 0);
    assert_eq!(archived.files, 1);
    assert_eq!(archived.errors.len(), 1);
    assert!(archived.flights.is_empty());
    db.execute("DELETE FROM library_recordings", []).unwrap();
    fs::write(&path, synthetic()).unwrap();
    let restored = scan(root);
    assert_eq!(restored.flights.len(), 1);
    assert!(restored.library_changed);
}

#[test]
fn superseded_scan_does_not_publish_the_inventory() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let database = root.join("state.sqlite3");
    fs::write(root.join("Falcon-2026-08-01.csv"), synthetic()).unwrap();
    let superseded = std::cell::Cell::new(false);
    let result = collect(
        root,
        &root.join("books"),
        &database,
        &mut decision_db(&database).unwrap(),
        "scope",
        Scan::Incremental,
        || {
            if superseded.get() {
                Err("cancelled".into())
            } else {
                Ok(())
            }
        },
        |count, _| superseded.set(count > 0),
    );
    assert!(matches!(result, Err(logbook::ReadError::Other { message }) if message == "cancelled"));
    let retry = scan(root);
    assert!(retry.library_changed);
    assert_eq!(retry.updates[0].automatic, 1);
}

#[cfg(windows)]
#[test]
fn exclusive_copy_waits_for_read_access_even_without_a_second_timestamp_change() {
    use std::os::windows::fs::OpenOptionsExt;

    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Swift-2026-08-01.csv");
    fs::write(&path, synthetic()).unwrap();
    let writer = fs::OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    let held = scan(root);
    assert_eq!(held.pending, 0);
    assert!(held.incomplete.contains("Swift"));
    assert!(!held.library_changed);
    assert!(held.updates.iter().any(|file| file.retryable));
    assert!(!can_read(&path));
    let db = decision_db(&root.join("state.sqlite3")).unwrap();
    let cached_files: i64 = db
        .query_row("SELECT COUNT(*) FROM trend_files", [], |row| row.get(0))
        .unwrap();
    assert_eq!(cached_files, 0);
    drop(writer);
    assert!(can_read(&path));
    let ready = scan(root);
    assert_eq!(ready.flights.len(), 1);
    assert!(ready.library_changed);
    assert!(ready.updates.iter().all(|file| !file.retryable));
}

#[cfg(windows)]
#[test]
fn transient_lock_preserves_cached_summary_and_reuses_cache_after_unlock() {
    use std::os::windows::fs::OpenOptionsExt;

    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    fs::write(&path, synthetic()).unwrap();
    let first = scan(root);
    assert_eq!(first.flights.len(), 1);
    assert_eq!(first.read_count, 1);
    assert_eq!(first.analyzed, 1);

    let db = decision_db(&root.join("state.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TABLE library_catalog AS SELECT library, relative, 'cached-summary' AS summary FROM trend_files;",
    )
    .unwrap();
    let saved_digest: String = db
        .query_row("SELECT digest FROM trend_files", [], |row| row.get(0))
        .unwrap();
    let saved_stamp: String = db
        .query_row("SELECT stamp FROM trend_file_stamps", [], |row| row.get(0))
        .unwrap();
    assert!(!saved_digest.is_empty());

    // Exclusively lock the previously cached recording without modifying it.
    let writer = fs::OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    for mode in [Scan::Incremental, Scan::Full] {
        let held = scan_mode(root, mode);
        assert!(held.incomplete.contains("Falcon"));
        assert!(!held.library_changed);
        assert!(held.flights.is_empty());
        assert_eq!(held.errors.len(), 1);
        assert_eq!(held.updates.len(), 1);
        assert!(held.updates[0].retryable);
        assert!(!held.updates[0].changed);
        assert!(held.updates[0].error.is_some());

        let digest: String = db
            .query_row("SELECT digest FROM trend_files", [], |row| row.get(0))
            .unwrap();
        let stamp: String = db
            .query_row("SELECT stamp FROM trend_file_stamps", [], |row| row.get(0))
            .unwrap();
        let measurements: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM trend_measurements WHERE digest=?1",
                [&saved_digest],
                |row| row.get(0),
            )
            .unwrap();
        let summary: Option<String> = db
            .query_row("SELECT summary FROM library_catalog", [], |row| row.get(0))
            .unwrap();
        assert_eq!(digest, saved_digest);
        assert_eq!(stamp, saved_stamp);
        assert_eq!(measurements, 1);
        assert_eq!(summary.as_deref(), Some("cached-summary"));
    }

    drop(writer);

    // Once the lock clears without content changes, the preserved cache is reused cleanly.
    let resumed = scan(root);
    assert_eq!(resumed.read_count, 0);
    assert_eq!(resumed.analyzed, 0);
    assert!(resumed.incomplete.is_empty());
    assert!(resumed.errors.is_empty());
    assert!(!resumed.library_changed);
    assert_eq!(resumed.flights.len(), 1);
    assert_eq!(resumed.flights[0].id, first.flights[0].id);
    let summary: Option<String> = db
        .query_row("SELECT summary FROM library_catalog", [], |row| row.get(0))
        .unwrap();
    assert_eq!(summary.as_deref(), Some("cached-summary"));

    // If a file is modified while locked and then released, the next scan detects
    // the new content, updates the cache, and invalidates the Library summary.
    {
        let mut writer = fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        use std::io::Write;
        writer
            .write_all(synthetic().replace(";123;", ";124;").as_bytes())
            .unwrap();
        writer.flush().unwrap();
        let held = scan(root);
        assert!(held.incomplete.contains("Falcon"));
        assert!(!held.library_changed);
    }
    let updated = scan(root);
    assert_eq!(updated.read_count, 1);
    assert_eq!(updated.analyzed, 1);
    assert!(updated.incomplete.is_empty());
    assert!(updated.library_changed);
    assert_ne!(updated.flights[0].id, first.flights[0].id);
    let summary: Option<String> = db
        .query_row("SELECT summary FROM library_catalog", [], |row| row.get(0))
        .unwrap();
    assert_eq!(summary, None);
    let old_measurements: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM trend_measurements WHERE digest=?1",
            [&saved_digest],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old_measurements, 0);
}

#[cfg(windows)]
#[test]
fn removal_still_reports_library_changed_while_a_new_file_is_locked() {
    use std::os::windows::fs::OpenOptionsExt;

    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let old_path = root.join("Falcon-2026-08-01.csv");
    let new_path = root.join("Swift-2026-08-01.csv");
    fs::write(&old_path, synthetic()).unwrap();
    assert_eq!(scan(root).flights.len(), 1);

    fs::remove_file(&old_path).unwrap();
    fs::write(&new_path, synthetic()).unwrap();
    let writer = fs::OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(&new_path)
        .unwrap();
    let scan_result = scan(root);
    assert!(scan_result.library_changed);
    assert!(scan_result.incomplete.contains("Swift"));
    assert!(scan_result.updates.iter().any(|file| file.retryable));
    drop(writer);
}

#[test]
fn non_retryable_corruption_still_updates_cache_and_invalidates_catalog() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    fs::write(&path, synthetic()).unwrap();
    assert_eq!(scan(root).flights.len(), 1);

    let db = decision_db(&root.join("state.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TABLE library_catalog AS SELECT library, relative, 'cached-summary' AS summary FROM trend_files;",
    )
    .unwrap();
    let old_digest: String = db
        .query_row("SELECT digest FROM trend_files", [], |row| row.get(0))
        .unwrap();

    fs::write(&path, "corrupted input").unwrap();
    let broken = scan(root);
    assert!(broken.library_changed);
    assert!(broken.incomplete.is_empty());
    assert_eq!(broken.errors.len(), 1);
    assert_eq!(broken.updates.len(), 1);
    assert!(!broken.updates[0].retryable);
    assert!(broken.updates[0].changed);

    let new_digest: String = db
        .query_row("SELECT digest FROM trend_files", [], |row| row.get(0))
        .unwrap();
    assert_ne!(new_digest, old_digest);
    let summary: Option<String> = db
        .query_row("SELECT summary FROM library_catalog", [], |row| row.get(0))
        .unwrap();
    assert_eq!(summary, None);
    let old_measurements: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM trend_measurements WHERE digest=?1",
            [&old_digest],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old_measurements, 0);
}
