use std::fs;

use super::*;
use crate::flight_detection::{analyze_bytes, MetricPolicy};
use crate::flight_logs::{decision_db, history::tests::synthetic, remember};

fn scan(root: &Path) -> Fleet {
    let database = root.join("state.sqlite3");
    collect(
        root,
        &root.join("books"),
        &database,
        &mut decision_db(&database).unwrap(),
        "scope",
        || Ok(()),
        |_, _| {},
    )
    .unwrap()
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
    assert!(held.updates.iter().any(|file| file.retryable));
    assert!(!can_read(&path));
    drop(writer);
    assert!(can_read(&path));
    let ready = scan(root);
    assert_eq!(ready.flights.len(), 1);
    assert!(ready.updates.iter().all(|file| !file.retryable));
}
