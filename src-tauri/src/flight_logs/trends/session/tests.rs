use super::*;
use crate::flight_logs::trends::{Flight, Metric, Status};
use crate::telemetry::Recording;

#[test]
fn inbox_restores_before_reconciliation_and_is_never_an_editable_session() {
    use crate::flight_logs::history::tests::synthetic;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("library");
    let books = dir.path().join("books");
    let database = dir.path().join("state.sqlite3");
    std::fs::create_dir(&root).unwrap();
    let path = root.join("Swift-2026-08-01.csv");
    std::fs::write(&path, synthetic()).unwrap();
    let scan = |session: &TrendSession| {
        session
            .refresh(
                root.clone(),
                books.clone(),
                &database,
                0,
                feed::Scan::Incremental,
                |_, _| {},
            )
            .unwrap()
    };
    let first = TrendSession::default();
    let original = scan(&first);
    assert_eq!(original.fleet.read_count, 1);
    let mut rules = original.rules.clone();
    rules.repeat = 4;
    let edit = || Edit::Rules {
        rules: rules.clone(),
    };
    first
        .edit(&database, original.revision, edit(), true)
        .unwrap();
    let read = || cached::read(&database, &root, &books).unwrap().unwrap();
    assert_eq!(read().rules.repeat, 3);
    first
        .edit(&database, original.revision, edit(), false)
        .unwrap();
    assert!(cached::read(&database, &root, &dir.path().join("other"))
        .unwrap()
        .is_none());
    assert!(cached::read(&database, dir.path(), &books)
        .unwrap()
        .is_none());

    let warm = scan(&first);
    assert_eq!(read().fleet.read_count, 0);
    let full = first
        .refresh(
            root.clone(),
            books.clone(),
            &database,
            0,
            feed::Scan::Full,
            |_, _| {},
        )
        .unwrap();
    assert_eq!(full.revision, warm.revision);
    assert_eq!(read().fleet.read_count, 1);
    let restarted = TrendSession::default();
    std::fs::remove_file(path).unwrap();
    let display = read();
    assert_eq!(display.revision, 0);
    assert_eq!(display.checked_at, full.checked_at);
    assert_eq!(display.rules.repeat, 4);
    assert_eq!(display.series[0].id, original.series[0].id);
    assert_eq!(display.fleet.flights[0].id, original.fleet.flights[0].id);
    assert!(display.fleet.flights[0].interval.is_none());
    assert!(restarted
        .edit(&database, display.revision, edit(), false)
        .is_err());
    let reconciled = scan(&restarted);
    assert!(reconciled.fleet.flights.is_empty());
    assert!(read().fleet.flights.is_empty());
    assert_eq!(reconciled.fleet.read_count, 0);
}

#[test]
fn upgrade_displays_prior_measurements_then_verifies_once_and_ignores_stale_previews() {
    use crate::flight_logs::history::tests::synthetic;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let books = root.join("books");
    let database = root.join("state.sqlite3");
    std::fs::write(root.join("Swift-2026-08-01.csv"), synthetic()).unwrap();
    let scan = || {
        TrendSession::default()
            .refresh(
                root.to_owned(),
                books.clone(),
                &database,
                0,
                feed::Scan::Incremental,
                |_, _| {},
            )
            .unwrap()
    };
    let first = scan();
    let db = decision_db(&database).unwrap();
    db.execute_batch("DROP TABLE trend_snapshots; DROP TABLE trend_file_stamps;")
        .unwrap();
    let read = || cached::read(&database, root, &books).unwrap();
    let legacy = read().unwrap();
    assert_eq!((legacy.revision, legacy.checked_at), (0, 0));
    assert_eq!(legacy.fleet.flights[0].id, first.fleet.flights[0].id);
    assert_eq!(
        legacy.series[0].points[0].value,
        first.series[0].points[0].value
    );
    assert_eq!(scan().fleet.read_count, 1);
    assert_eq!(scan().fleet.read_count, 0);
    for mutation in [
        "UPDATE trend_snapshots SET display_version=0",
        "UPDATE trend_snapshots SET measurement_version=0",
        "UPDATE trend_snapshots SET preference_revision=0",
        "UPDATE trend_snapshots SET contents=x'00'",
    ] {
        db.execute(mutation, []).unwrap();
        assert!(read().is_none(), "{mutation}");
        let repaired = scan();
        assert!(repaired.added.is_empty() && repaired.changes.is_empty());
        assert_eq!(repaired.fleet.read_count, 0);
        assert!(read().is_some());
    }
}

#[cfg(windows)]
#[test]
fn external_logbook_unlock_recovers_on_startup_and_mid_scan_without_recording_changes() {
    use crate::flight_logs::history::tests::synthetic;
    use std::{cell::RefCell, fs, os::windows::fs::OpenOptionsExt};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("library");
    let output = dir.path().join("external");
    let db = dir.path().join("state.sqlite3");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&output).unwrap();
    for day in 1..=5 {
        let date = format!("2026-08-{day:02}");
        fs::write(
            root.join(format!("Swift-{date}.csv")),
            synthetic().replace("2026-08-01", &date),
        )
        .unwrap();
    }
    // The heading, not the filename, determines which aircraft owns the book.
    let path = output.join("custom-flight-log.md");
    let text = "# Swift Flight Log\n| Flight number | Date/time | Flight duration | Notes |\n|---|---|---|---|\n";
    fs::write(&path, text).unwrap();
    let lock = || {
        fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&path)
            .unwrap()
    };
    let session = TrendSession::default();
    let scan = |progress: &dyn Fn(usize, usize)| {
        let generation = session.generation.fetch_add(1, Ordering::AcqRel) + 1;
        session.refresh(
            root.clone(),
            output.clone(),
            &db,
            generation,
            feed::Scan::Incremental,
            progress,
        )
    };
    let idle = |_, _| {};
    let held = lock();
    let error = scan(&idle).err().unwrap();
    assert_eq!(serde_json::to_value(error).unwrap()["kind"], "blocked");
    assert!(session.current.lock().unwrap().is_none());
    assert!(!session.retry_ready(None).unwrap());
    drop(held);
    assert!(session.retry_ready(None).unwrap());
    let first = scan(&idle).unwrap();
    assert_eq!(first.added.len(), 5);
    let reference = &first
        .series
        .iter()
        .find(|s| s.metric == Metric::Vfr)
        .unwrap()
        .reference;
    assert_eq!(reference.len(), 5);
    assert!(!session.retry_ready(None).unwrap());

    // Lock after the catalog has read the heading, then again during final
    // digest verification. Neither failure should replace the last good fleet.
    for when in [0, 5] {
        let held = RefCell::new(None);
        let result = scan(&|done, _| {
            if done == when {
                held.replace(Some(lock()));
            }
        });
        assert!(matches!(result, Err(ReadError::Blocked { .. })));
        assert_eq!(
            session
                .current
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .snapshot
                .revision,
            first.revision
        );
        assert!(!session.retry_ready(None).unwrap());
        drop(held);
        assert!(session.retry_ready(None).unwrap());
        let restored = scan(&idle).unwrap();
        assert!(restored.added.is_empty() && restored.changes.is_empty());
        assert!(restored.fleet.errors.is_empty() && !restored.fleet.library_changed);
        assert_eq!(restored.fleet.flights.len(), 5);
        assert_eq!(
            &restored
                .series
                .iter()
                .find(|s| s.metric == Metric::Vfr)
                .unwrap()
                .reference,
            reference
        );
        assert!(!session.retry_ready(None).unwrap());
    }
    assert_eq!(fs::read_to_string(&path).unwrap(), text);
    // The settings file is in the same unwatched directory. Deletion after
    // a lock is released should load defaults instead of polling forever.
    let settings = output.join(".flight-log-settings.json");
    fs::write(&settings, "{}").unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&settings)
        .unwrap();
    assert!(matches!(scan(&idle), Err(ReadError::Blocked { .. })));
    assert!(!session.retry_ready(None).unwrap());
    drop(held);
    fs::remove_file(settings).unwrap();
    assert!(session.retry_ready(None).unwrap());
    assert!(scan(&idle).unwrap().added.is_empty());
    assert!(!session.retry_ready(None).unwrap());
}

#[test]
fn malformed_book_is_reported_without_a_retry_probe() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("library");
    let output = dir.path().join("external");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&output).unwrap();
    std::fs::write(
        output.join("Swift-flight-log.md"),
        "# Swift Flight Log\nBroken table",
    )
    .unwrap();
    let session = TrendSession::default();
    let snapshot = session
        .refresh(
            root,
            output,
            &dir.path().join("state.sqlite3"),
            0,
            feed::Scan::Incremental,
            |_, _| {},
        )
        .unwrap();
    assert_eq!(snapshot.fleet.errors.len(), 1);
    assert!(snapshot.fleet.incomplete.contains("Swift"));
    assert!(!session.retry_ready(None).unwrap());
    assert!(!session.retry_ready(Some(snapshot.revision)).unwrap());
}

#[test]
fn incomplete_reads_do_not_lock_a_partial_reference_or_lose_the_update_history() {
    let mut state = Stored::default();
    let mut fleet = Fleet::default();
    let flight = |n: usize| {
        let value = if n <= 5 { 97 } else { 80 };
        let csv = format!("Time;Rx VFR(%)\n00:00:00;{value}\n00:02:00;{value}\n");
        Flight {
            id: n.to_string(),
            aircraft: "Glider".into(),
            interval: Some(Recording::parse_sensors(&csv).unwrap().whole_interval()),
            ..Default::default()
        }
    };
    fleet.flights = (2..=7).map(flight).collect();
    fleet.incomplete.insert("Glider".into());
    let rows = score::evaluate(&fleet, &mut state.preferences);
    assert_eq!(rows[0].fixed, None);
    assert_eq!(rows[0].status, Status::Unavailable);
    fleet.incomplete.clear();
    fleet.flights = [1, 2, 3, 4, 5, 7, 8].into_iter().map(flight).collect();
    let rows = score::evaluate(&fleet, &mut state.preferences);
    assert_eq!(rows[0].reference, ["1", "2", "3", "4", "5"]);
    assert!(state.reconcile(&fleet, &rows).1.is_empty());

    // A late import can make a different, already recorded flight open the alert.
    fleet.flights.insert(5, flight(6));
    let rows = score::evaluate(&fleet, &mut state.preferences);
    let (added, changes) = state.reconcile(&fleet, &rows);
    assert_eq!(added, ["6"]);
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].flight_id, "8");
    fleet.flights.remove(0);
    fleet.incomplete.insert("Glider".into());
    let missing = score::evaluate(&fleet, &mut state.preferences);
    state.reconcile(&fleet, &missing);
    fleet.flights.insert(0, flight(1));
    fleet.incomplete.clear();
    let restored = score::evaluate(&fleet, &mut state.preferences);
    let (added, changes) = state.reconcile(&fleet, &restored);
    assert!(added.is_empty() && changes.is_empty());
}

#[test]
fn upgrades_existing_state_and_keeps_libraries_and_stale_writers_separate() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE review_decisions (output_dir TEXT, candidate_id TEXT, decision TEXT);
          INSERT INTO review_decisions VALUES ('books','flight','accept')",
    )
    .unwrap();
    let (mut initial, v) = load(&db, "one").unwrap();
    initial.preferences.rules.repeat = 4;
    initial.seen.insert("abc".into(), "Glider".into());
    let v2 = save(&db, "one", v, &initial).unwrap();
    assert_eq!(load(&db, "two").unwrap().0.preferences.rules.repeat, 3);
    assert_eq!(load(&db, "one").unwrap().0.preferences.rules.repeat, 4);
    assert!(save(&db, "one", v, &Stored::default()).is_err());
    save(&db, "one", v2, &initial).unwrap();
    assert!(save(&db, "one", v2, &Stored::default()).is_err());
    assert_eq!(
        db.query_row("SELECT decision FROM review_decisions", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "accept"
    );
}

#[test]
fn preview_is_read_only_and_equipment_undo_recovers_reviewed_episode() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite3");
    let db = decision_db(&path).unwrap();
    let (mut stored, v) = load(&db, "scope").unwrap();
    let mut fleet = Fleet::default();
    for n in 0..8 {
        let value = if n < 5 { "95" } else { "75" };
        let csv = format!("Time;Rx VFR(%)\n00:00:00;{value}\n00:02:00;{value}\n");
        fleet.flights.push(Flight {
            id: n.to_string(),
            aircraft: "Glider".into(),
            interval: Some(Recording::parse_sensors(&csv).unwrap().whole_interval()),
            ..Default::default()
        });
    }
    let series = score::evaluate(&fleet, &mut stored.preferences);
    let id = series[0].id.clone();
    assert_eq!(series[0].metric, Metric::Vfr);
    let version = save(&db, "scope", v, &stored).unwrap();
    let snap = Snapshot {
        root: dir.path().to_owned(),
        output: dir.path().join("books"),
        revision: 1,
        fleet: Arc::new(fleet),
        series,
        rules: Rules::default(),
        factory: Rules::default(),
        omitted: Default::default(),
        checked_at: 0,
        added: vec![],
        changes: vec![],
    };
    let session = TrendSession::default();
    session.revision.store(1, Ordering::Relaxed);
    *session.current.lock().unwrap() = Some(Live {
        quality_undo: None,
        scope: "scope".into(),
        data: stored,
        version,
        snapshot: Arc::new(snap),
    });
    let review = || Edit::Review {
        id: id.clone(),
        reviewed: true,
    };
    let edited = session.edit(&path, 1, review(), false).unwrap();
    assert!(!edited.series[0].unread);
    assert!(session.edit(&path, 1, review(), false).is_err());
    let change = || Edit::Equipment {
        id: id.clone(),
        flight_id: "6".into(),
    };
    let preview = session
        .edit(&path, edited.revision, change(), true)
        .unwrap();
    assert_eq!(preview.series[0].status, Status::Learning);
    assert_eq!(
        load(&db, "scope").unwrap().0.preferences.periods[&id].len(),
        1
    );
    let committed = session
        .edit(&path, edited.revision, change(), false)
        .unwrap();
    assert_eq!(committed.series[0].reference, ["6", "7"]);
    let restored = session
        .edit(
            &path,
            committed.revision,
            Edit::UndoEquipment { id: id.clone() },
            false,
        )
        .unwrap();
    assert_eq!(restored.series[0].status, Status::New);
    assert!(!restored.series[0].unread);
    assert!(!dir.path().join("books").exists());
}

#[test]
fn publish_waits_for_a_concurrent_sqlite_writer_instead_of_failing_on_lock_upgrade() {
    use std::sync::mpsc;
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite3");
    let mut db = decision_db(&path).unwrap();
    let (stored, v) = load(&db, "scope").unwrap();
    let snap = Snapshot {
        root: dir.path().to_owned(),
        output: dir.path().join("books"),
        revision: 1,
        fleet: Arc::new(Fleet::default()),
        series: vec![],
        rules: Rules::default(),
        factory: Rules::default(),
        omitted: Default::default(),
        checked_at: 0,
        added: vec![],
        changes: vec![],
    };
    let version = cached::publish(&mut db, "scope", v, Some(&stored), &snap).unwrap();

    // Supersession at the last possible point rolls back both writes.
    let stale = cached::publish_checked(&mut db, "scope", version, Some(&stored), &snap, || {
        Err(STALE.into())
    });
    assert_eq!(stale.unwrap_err(), STALE);
    assert_eq!(load(&db, "scope").unwrap().1, version);

    let (ready_tx, ready_rx) = mpsc::channel();
    let writer_path = path.clone();
    let writer = std::thread::spawn(move || {
        let mut other = decision_db(&writer_path).unwrap();
        let tx = other
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        ready_tx.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(150));
        tx.commit().unwrap();
    });

    ready_rx.recv().unwrap();
    let next = cached::publish(&mut db, "scope", version, Some(&stored), &snap).unwrap();
    writer.join().unwrap();
    assert_eq!(next, version + 1);
}

fn locked_session() -> (tempfile::TempDir, TrendSession, String) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite3");
    let mut db = decision_db(&path).unwrap();
    let (mut stored, v) = load(&db, "scope").unwrap();
    let make_flight = |id: &str, value: &str, excluded_rows: usize| {
        let csv = format!("Time;Rx VFR(%)\n00:00:00;{value}\n00:02:00;{value}\n");
        Flight {
            id: id.into(),
            aircraft: "Glider".into(),
            excluded_rows,
            interval: Some(Recording::parse_sensors(&csv).unwrap().whole_interval()),
            ..Default::default()
        }
    };
    let mut fleet = Fleet::default();
    for n in 0..6 {
        fleet
            .flights
            .push(make_flight(&n.to_string(), "95", usize::from(n == 1)));
    }
    for n in 6..12 {
        let value = if n == 8 || n == 9 { "81" } else { "80" };
        fleet.flights.push(make_flight(&n.to_string(), value, 0));
    }
    let initial = score::evaluate(&fleet, &mut stored.preferences);
    let id = initial[0].id.clone();
    stored.preferences.omitted.insert(
        id.clone(),
        ["1".to_string(), "7".to_string()].into_iter().collect(),
    );
    stored
        .preferences
        .periods
        .get_mut(&id)
        .unwrap()
        .push(Period {
            start: Some("6".into()),
            ..Period::default()
        });
    let locked = score::evaluate(&fleet, &mut stored.preferences);
    assert_eq!(locked[0].reference, ["6", "8", "9", "10", "11"]);
    assert_eq!(locked[0].fixed, Some(80.0));

    // A late-imported earlier flight inside Period 1 must not shift the locked
    // reference when an omitted flight from Period 0 is restored.
    fleet.flights.insert(7, make_flight("6b", "99", 0));
    let series = score::evaluate(&fleet, &mut stored.preferences);
    assert_eq!(series[0].reference, ["6", "8", "9", "10", "11"]);
    let snap = Snapshot {
        root: dir.path().to_owned(),
        output: dir.path().join("books"),
        revision: 1,
        fleet: Arc::new(fleet),
        series,
        rules: Rules::default(),
        factory: Rules::default(),
        omitted: stored.preferences.omitted.clone(),
        checked_at: 0,
        added: vec![],
        changes: vec![],
    };
    let version = cached::publish(&mut db, "scope", v, Some(&stored), &snap).unwrap();
    let session = TrendSession::default();
    session.revision.store(1, Ordering::Relaxed);
    *session.current.lock().unwrap() = Some(Live {
        quality_undo: None,
        scope: "scope".into(),
        data: stored,
        version,
        snapshot: Arc::new(snap),
    });

    (dir, session, id)
}

#[test]
fn rebuild_replays_only_the_current_period_and_commits_after_preview() {
    let (dir, session, id) = locked_session();
    let path = dir.path().join("state.sqlite3");
    let db = decision_db(&path).unwrap();
    let reset = || Edit::ResetReference { id: id.clone() };
    let preview = session.edit(&path, 1, reset(), true).unwrap();
    let saved = load(&db, "scope").unwrap().0.preferences;
    assert_eq!(saved.periods[&id][1].fixed, Some(80.0));
    assert_eq!(saved.periods[&id][1].reference, ["6", "8", "9", "10", "11"]);
    let committed = session.edit(&path, 1, reset(), false).unwrap();
    for snap in [preview, committed] {
        assert_eq!(snap.series[0].markers, ["6"]);
        assert_eq!(snap.series[0].reference, ["6", "6b", "8", "9", "10"]);
        assert_eq!(snap.series[0].fixed, Some(81.0));
    }
    let updated = load(&db, "scope").unwrap().0.preferences;
    assert_eq!(updated.periods[&id].len(), 2);
    assert_eq!(updated.periods[&id][0].fixed, Some(95.0));
    assert_eq!(updated.periods[&id][1].fixed, Some(81.0));
}

#[test]
fn equipment_requires_a_later_flight_and_rebuild_requires_a_readable_period() {
    let (dir, session, id) = locked_session();
    let path = dir.path().join("state.sqlite3");
    let mark = |flight: &str| Edit::Equipment {
        id: id.clone(),
        flight_id: flight.into(),
    };
    let reset = || Edit::ResetReference { id: id.clone() };
    for flight in ["5", "6"] {
        assert!(session.edit(&path, 1, mark(flight), false).is_err());
    }
    let later = session.edit(&path, 1, mark("9"), true).unwrap();
    assert_eq!(later.series[0].markers, ["6", "9"]);
    assert_eq!(later.series[0].reference, ["9", "10", "11"]);
    {
        let mut current = session.current.lock().unwrap();
        let snap = Arc::get_mut(&mut current.as_mut().unwrap().snapshot).unwrap();
        snap.series[0].points.retain(|p| p.flight_id != "6");
    }
    for edit in [mark("5"), mark("9"), reset()] {
        let error = session.edit(&path, 1, edit, false).err().unwrap();
        assert!(error.contains("Restore it or undo"));
    }
    drop(later);
    {
        let mut current = session.current.lock().unwrap();
        let live = current.as_mut().unwrap();
        let snap = Arc::get_mut(&mut live.snapshot).unwrap();
        let fleet = Arc::get_mut(&mut snap.fleet).unwrap();
        fleet.incomplete.insert("Glider".into());
        snap.series = score::evaluate(fleet, &mut live.data.preferences);
    }
    assert!(session.edit(&path, 1, reset(), false).is_err());
    let saved = load(&decision_db(&path).unwrap(), "scope").unwrap().0;
    assert_eq!(saved.preferences.periods[&id][1].fixed, Some(80.0));
}

#[test]
fn undo_restores_only_the_previous_exclusions_even_if_no_longer_suspect() {
    let (dir, session, id) = locked_session();
    let path = dir.path().join("state.sqlite3");
    let quality = |ids: &[&str]| Edit::Quality {
        id: id.clone(),
        omitted: ids.iter().map(|s| s.to_string()).collect(),
    };
    let undo = || Edit::UndoQuality { id: id.clone() };
    let restored = session.edit(&path, 1, quality(&["1"]), false).unwrap();
    let rev = restored.revision;
    let flight = &restored.series[0].points[8];
    assert_eq!(flight.flight_id, "7");
    assert!(flight.suspect.is_none());
    assert!(session
        .edit(&path, rev, quality(&["1", "7"]), false)
        .is_err());
    assert!(session.edit(&path, 1, undo(), false).is_err());
    let wrong = Edit::UndoQuality { id: "other".into() };
    assert!(session.edit(&path, rev, wrong, false).is_err());
    let preview = session.edit(&path, rev, undo(), true).unwrap();
    let committed = session.edit(&path, rev, undo(), false).unwrap();
    for snap in [&preview, &committed] {
        assert_eq!(snap.omitted[&id], BTreeSet::from(["1".into(), "7".into()]));
        assert_eq!(snap.series[0].reference, ["6", "6b", "8", "9", "10"]);
    }
    assert!(session
        .edit(&path, committed.revision, undo(), false)
        .is_err());
}

#[test]
fn unomitting_an_earlier_equipment_period_flight_preserves_the_current_locked_reference() {
    let (dir, session, id) = locked_session();
    let path = dir.path().join("state.sqlite3");
    // Restore Period 0 flight "1" while keeping Period 1 flight "7" omitted.
    let kept = session
        .edit(
            &path,
            1,
            Edit::Quality {
                id: id.clone(),
                omitted: ["7".to_string()].into_iter().collect(),
            },
            false,
        )
        .unwrap();
    assert_eq!(kept.series[0].reference, ["6", "8", "9", "10", "11"]);
    assert_eq!(kept.series[0].fixed, Some(80.0));
    assert_eq!(kept.series[0].points[1].value, Some(95.0));

    // Restoring Period 1 flight "7" (inside Period 1's reference span) still
    // rebuilds Period 1's reference as expected.
    let rebuilt = session
        .edit(
            &path,
            kept.revision,
            Edit::Quality {
                id,
                omitted: BTreeSet::new(),
            },
            false,
        )
        .unwrap();
    assert_eq!(rebuilt.series[0].reference, ["6", "6b", "7", "8", "9"]);
}

#[test]
fn superseded_and_cancelled_refreshes_keep_the_last_complete_snapshot() {
    use crate::flight_logs::history::tests::synthetic;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("library");
    let books = dir.path().join("books");
    let db = dir.path().join("state.sqlite3");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("Swift-2026-08-01.csv"), synthetic()).unwrap();
    let session = TrendSession::default();
    let scan = |generation, progress: &dyn Fn(usize, usize)| {
        session.refresh(
            root.clone(),
            books.clone(),
            &db,
            generation,
            feed::Scan::Full,
            progress,
        )
    };
    let first = scan(0, &|_, _| {}).unwrap();
    let previous = cached::read(&db, &root, &books).unwrap().unwrap();
    for day in 2..=20 {
        let date = format!("2026-08-{day:02}");
        std::fs::write(
            root.join(format!("Swift-{date}.csv")),
            synthetic().replace("2026-08-01", &date),
        )
        .unwrap();
    }
    let cancelled = scan(0, &|done, _| {
        if done == 1 {
            session.generation.fetch_add(1, Ordering::AcqRel);
        }
    });
    assert!(cancelled.is_err());
    assert!(scan(0, &|_, _| panic!("a superseded scan must not start")).is_err());
    let saved = cached::read(&db, &root, &books).unwrap().unwrap();
    assert_eq!(saved.checked_at, previous.checked_at);
    assert_eq!(saved.fleet.files, 1);
    assert!(Arc::ptr_eq(
        &session.current.lock().unwrap().as_ref().unwrap().snapshot,
        &first
    ));
    let other = dir.path().join("other");
    std::fs::create_dir(&other).unwrap();
    let next = session
        .refresh(
            other.clone(),
            books.clone(),
            &db,
            1,
            feed::Scan::Full,
            |_, _| {},
        )
        .unwrap();
    assert_eq!(next.root, other);
    assert_eq!(next.fleet.files, 0);
    assert_eq!(scan(1, &|_, _| {}).unwrap().fleet.files, 20);
}
