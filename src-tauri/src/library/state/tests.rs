use std::fmt::Write;

use chrono::{Duration, NaiveDate};

use super::*;

struct Fixture {
    _folder: tempfile::TempDir,
    root: PathBuf,
    database: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap().join("library");
        fs::create_dir(&root).unwrap();
        let database = folder.path().join("state.sqlite3");
        Self {
            _folder: folder,
            root,
            database,
        }
    }

    fn write(&self, relative: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let path = self.root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        path
    }

    fn action(
        &self,
        action: LibraryAction,
        files: &[PathBuf],
        model: Option<&str>,
        moves: Vec<LibraryMove>,
    ) -> LibraryActionReport {
        report(
            &self.root,
            &self.database,
            action,
            files.to_vec(),
            model.map(str::to_owned),
            moves,
            &[self.root.join("flight-logs")],
        )
        .unwrap()
    }

    fn files(&self) -> BTreeMap<String, LibraryFile> {
        scan(&self.root, &self.database)
            .unwrap()
            .into_iter()
            .flat_map(|group| group.files)
            .map(|file| (file.name.clone(), file))
            .collect()
    }
}

fn recordings(flight: bool) -> String {
    let date = NaiveDate::from_ymd_opt(2026, 8, 1)
        .unwrap()
        .and_hms_opt(13, 0, 0)
        .unwrap();
    let mut contents =
        "Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);GPS speed(mph);GPS alt(m)\n"
            .to_owned();
    for second in 0..240 {
        let active = flight && (30..=170).contains(&second);
        let axis = if active { (second % 20) * 50 - 500 } else { 0 };
        let throttle = if active { 200 } else { -1024 };
        let speed = if active { 30 } else { 0 };
        let altitude = if active { 10 + (second % 20) * 2 } else { 0 };
        let vfr = if active { 80 + second % 20 } else { 98 };
        let time = date + Duration::seconds(second);
        writeln!(
            contents,
            "{};{axis};{axis};{axis};{throttle};{vfr};{speed};{altitude}",
            time.format("%Y-%m-%dT%H:%M:%S")
        )
        .unwrap();
    }
    contents
}

#[test]
fn active_catalog_persists_boundaries_and_rejects_stale_or_corrupt_rows() {
    let f = Fixture::new();
    let source = f.write("Trainer/one.csv", recordings(true));
    let other = f.write("Trainer/two.csv", recordings(false));
    let paths = vec![source.clone(), other.clone()];
    assert!(f.files().values().all(|file| file.metadata.is_none()));
    let parsed = recording_summaries(&f.root, &f.database, paths.clone()).unwrap();
    let flight = serde_json::to_value(&parsed[0]).unwrap();
    assert_eq!(flight["flights"][0]["startSourceRow"], 30);
    assert_eq!(flight["flights"][0]["endSourceRow"], 170);
    assert_eq!(flight["flights"][0]["durationSeconds"], 140.0);
    assert!(flight["flights"][0].get("metrics").is_none());
    let warm = f.files();
    assert_eq!(
        serde_json::to_value(&warm["one.csv"].metadata).unwrap(),
        flight
    );
    assert!(warm["two.csv"].metadata.is_some());
    let db = Connection::open(&f.database).unwrap();
    let source_rows = cached_flights(&f.root, &db, &source, "Trainer")
        .unwrap()
        .unwrap();
    assert_eq!(source_rows[0].start_source_row, 30);
    assert_eq!(source_rows[0].end_source_row, 170);

    // Same size, different timestamp. No unrelated entry should be evicted.
    let time = fs::metadata(&source).unwrap().modified().unwrap();
    OpenOptions::new()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(time + std::time::Duration::from_secs(3))
        .unwrap();
    assert!(cached_flights(&f.root, &db, &source, "Trainer")
        .unwrap()
        .is_none());
    let changed = f.files();
    assert!(changed["one.csv"].metadata.is_none());
    assert!(changed["two.csv"].metadata.is_some());
    recording_summaries(&f.root, &f.database, paths.clone()).unwrap();
    db.execute("UPDATE library_catalog SET summary='invalid'", [])
        .unwrap();
    assert!(f.files().values().all(|file| file.metadata.is_none()));
    recording_summaries(&f.root, &f.database, paths).unwrap();
    assert!(f.files().values().all(|file| file.metadata.is_some()));
    db.execute("UPDATE library_catalog SET version=-1", [])
        .unwrap();
    assert!(f.files().values().all(|file| file.metadata.is_none()));
    fs::remove_file(other).unwrap();
    assert_eq!(f.files().len(), 1);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM library_catalog", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn summary_read_rejects_growth_and_truncation_before_parsing() {
    let fixture = Fixture::new();
    let path = fixture.write("Trainer/log.csv", b"abc");
    assert_eq!(
        crate::telemetry::read_recording_snapshot(&path, 3).unwrap(),
        b"abc"
    );
    for size in [0, 2, 4, u64::MAX] {
        assert!(crate::telemetry::read_recording_snapshot(&path, size).is_err());
    }
}

#[test]
fn summary_batches_keep_request_order_and_retry_missing_files() {
    let f = Fixture::new();
    let cold: Vec<_> = (0..6)
        .map(|i| f.write(&format!("Trainer/{i}.csv"), recordings(i % 2 == 0)))
        .collect();
    let cached = f.write("Trainer/cached.csv", recordings(false));
    let missing = f.write("Trainer/missing.csv", recordings(true));
    let archived = f.write("Trainer/archived.csv", recordings(true));
    f.files();
    recording_summaries(&f.root, &f.database, vec![cached.clone()]).unwrap();
    f.action(
        LibraryAction::Archive,
        std::slice::from_ref(&archived),
        None,
        vec![],
    );
    fs::remove_file(&missing).unwrap();

    let mut paths = cold;
    paths.reverse();
    paths.insert(1, cached);
    paths.insert(3, missing.clone());
    let mut request = paths.clone();
    request.insert(2, archived);
    let summaries = recording_summaries(&f.root, &f.database, request).unwrap();
    assert!(summaries.iter().map(|s| &s.path).eq(&paths));
    assert_eq!(
        serde_json::to_value(&summaries[3]).unwrap()["classification"],
        "unreadable"
    );
    let db = Connection::open(&f.database).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM library_catalog WHERE summary IS NOT NULL",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        7
    );

    f.write("Trainer/missing.csv", recordings(true));
    let retried = recording_summaries(&f.root, &f.database, vec![missing]).unwrap();
    assert_eq!(serde_json::to_value(&retried[0]).unwrap()["flightCount"], 1);
}

#[test]
fn unavailable_archive_sources_prevent_individual_and_partial_aircraft_restore() {
    let f = Fixture::new();
    let individual = f.write("Sky/individual.csv", recordings(true));
    let missing = f.write("Sky/missing.csv", recordings(true));
    let present = f.write("Sky/present.csv", recordings(false));
    let checked = std::slice::from_ref(&individual);
    f.files();
    recording_summaries(
        &f.root,
        &f.database,
        vec![individual.clone(), missing.clone(), present.clone()],
    )
    .unwrap();
    f.action(LibraryAction::Archive, checked, None, vec![]);
    f.action(LibraryAction::ArchiveAircraft, &[], Some("Sky"), vec![]);
    fs::remove_file(&individual).unwrap();
    fs::remove_file(&missing).unwrap();
    let failed = f.action(LibraryAction::Restore, checked, None, vec![]);
    assert_eq!(failed.results[0].status, "failed");
    assert!(failed.results[0]
        .message
        .as_ref()
        .unwrap()
        .contains("unavailable"));
    let error = report(
        &f.root,
        &f.database,
        LibraryAction::RestoreAircraft,
        vec![],
        Some("Sky".into()),
        vec![],
        &[],
    )
    .err()
    .unwrap();
    assert!(error.contains("missing.csv"));
    let frozen = f.files();
    assert_eq!(frozen.len(), 3);
    assert!(frozen
        .values()
        .all(|file| file.archived && file.metadata.is_some()));
    f.write("Sky/missing.csv", recordings(true));
    f.action(LibraryAction::RestoreAircraft, &[], Some("Sky"), vec![]);
    let restored = f.files();
    assert!(!restored["present.csv"].archived);
    assert!(!restored["missing.csv"].archived);
    assert!(restored["individual.csv"].individually_archived);
    f.write("Sky/individual.csv", recordings(true));
    f.action(LibraryAction::Restore, checked, None, vec![]);
    assert!(!f.files()["individual.csv"].archived);
}

#[test]
fn recasing_an_archived_model_does_not_reactivate_its_recordings() {
    let f = Fixture::new();
    let path = f.write("TRAINER/parked.csv", recordings(true));
    let mut store = Store::open(&f.root, &f.database).unwrap();
    store.set_aircraft("Trainer", true).unwrap();
    drop(store);
    let groups = scan(&f.root, &f.database).unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].model, "Trainer");
    assert!(groups[0].aircraft_archived && groups[0].files[0].archived);
    assert!(recording_summaries(&f.root, &f.database, vec![path])
        .unwrap()
        .is_empty());
    assert!(f.files()["parked.csv"].archived);
}

#[test]
fn archived_inventory_is_frozen_until_restore_and_never_queued_for_automatic_reads() {
    let f = Fixture::new();
    let first = f.write("Trainer/old.csv", recordings(true));
    let second = f.write("Trainer/Nested/second.csv", recordings(false));
    let loose = f.write("Swift-2026-08-01.csv", recordings(false));
    let paths = vec![first.clone(), second.clone(), loose.clone()];
    f.files();
    recording_summaries(&f.root, &f.database, paths.clone()).unwrap();
    f.action(LibraryAction::ArchiveAircraft, &[], Some("Trainer"), vec![]);
    f.action(
        LibraryAction::Archive,
        std::slice::from_ref(&loose),
        None,
        vec![],
    );

    fs::write(&first, "changed during archive").unwrap();
    fs::write(&loose, "changed during archive").unwrap();
    f.write("Trainer/new.csv", recordings(true));
    let files = f.files();
    assert_eq!(files.len(), 3);
    assert!(files
        .values()
        .all(|file| file.archived && file.metadata.is_some()));
    assert!(recording_summaries(&f.root, &f.database, paths)
        .unwrap()
        .is_empty());
    let policy = archive_policy(&f.root, &f.database).unwrap();
    assert!(policy.skip_directory(Path::new("Trainer")));
    assert!(policy.archived_model("trainer"));
    let db = Connection::open(&f.database).unwrap();
    let sources = archived_sources(&f.root, &db).unwrap();
    let archived = sources.iter().find(|s| s.original == first).unwrap();
    let interval = &archived.flights.as_ref().unwrap()[0];
    assert_eq!(interval.path, first);
    assert_eq!(interval.display_start, "2026-08-01 13:00:30");
    assert_eq!(interval.duration, "00:02:20");
    assert_eq!(
        (interval.start_source_row, interval.end_source_row),
        (30, 170)
    );

    f.action(
        LibraryAction::Restore,
        std::slice::from_ref(&second),
        None,
        vec![],
    );
    let policy = archive_policy_for_db(&f.root, &db).unwrap();
    let active = crate::library::active_recording_paths(&f.root, &policy, || Ok(())).unwrap();
    assert_eq!(active, [second]);
    let files = f.files();
    assert!(!files["second.csv"].archived && files["second.csv"].metadata.is_some());
    assert!(!files.contains_key("new.csv"));
    f.action(LibraryAction::RestoreAircraft, &[], Some("Trainer"), vec![]);
    f.action(LibraryAction::Restore, &[loose], None, vec![]);
    let files = f.files();
    assert_eq!(files.len(), 4);
    assert!(files["old.csv"].metadata.is_none());
    assert!(files["new.csv"].metadata.is_none());
    assert!(files["Swift-2026-08-01.csv"].metadata.is_none());
    assert!(files["second.csv"].metadata.is_some());
}

#[test]
fn pre_catalog_archives_discover_names_only_and_accept_explicit_preview() {
    let f = Fixture::new();
    let path = f.write("Falcon/old.csv", recordings(true));
    let mut store = Store::open(&f.root, &f.database).unwrap();
    store.set_aircraft("Falcon", true).unwrap();
    store.db.execute("DROP TABLE library_catalog", []).unwrap();
    drop(store);
    let files = f.files();
    assert!(files["old.csv"].archived && files["old.csv"].metadata.is_none());
    assert!(
        recording_summaries(&f.root, &f.database, vec![path.clone()])
            .unwrap()
            .is_empty()
    );
    let db = Connection::open(&f.database).unwrap();
    assert!(archived_sources(&f.root, &db).unwrap()[0].flights.is_none());
    let before = fs::metadata(&path).unwrap();
    let summary = crate::library::analysis::InspectedRecording::from_bytes(
        &f.root,
        &path,
        &fs::read(&path).unwrap(),
    )
    .unwrap()
    .summary(path.clone());
    cache_preview(&f.root, &f.database, &summary, &before).unwrap();
    assert!(f.files()["old.csv"].metadata.is_some());
    let archived = cached_flights(&f.root, &db, &path, "Falcon")
        .unwrap()
        .unwrap();
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].display_start, "2026-08-01 13:00:30");
    let modified = recordings(false);
    fs::write(&path, &modified).unwrap();
    let current = crate::library::analysis::InspectedRecording::from_bytes(
        &f.root,
        &path,
        modified.as_bytes(),
    )
    .unwrap()
    .summary(path.clone());
    cache_preview(
        &f.root,
        &f.database,
        &current,
        &fs::metadata(&path).unwrap(),
    )
    .unwrap();
    let history = archived_sources(&f.root, &db).unwrap();
    assert_eq!(history[0].flights.as_ref().unwrap().len(), 1);
    assert!(cached_flights(&f.root, &db, &path, "Falcon")
        .unwrap()
        .is_none());
    f.action(LibraryAction::RestoreAircraft, &[], Some("Falcon"), vec![]);
    assert!(f.files()["old.csv"].metadata.is_none());
}

#[test]
fn moved_catalog_retains_metadata_and_restore_rechecks_the_source() {
    let f = Fixture::new();
    let original = f.write("Falcon/ground.csv", recordings(false));
    f.files();
    recording_summaries(&f.root, &f.database, vec![original.clone()]).unwrap();
    let paths = std::slice::from_ref(&original);
    f.action(LibraryAction::Archive, paths, None, vec![]);
    let plan = f.action(LibraryAction::PlanMove, paths, None, vec![]);
    let moved = f.action(LibraryAction::Move, paths, None, plan.moves);
    let archive = moved.results[0].destination.clone().unwrap();
    let files = f.files();
    let file = &files["ground.csv"];
    assert!(file.moved && file.archived);
    assert_eq!(file.metadata.as_ref().unwrap().path, archive);
    let db = Connection::open(&f.database).unwrap();
    let sources = archived_sources(&f.root, &db).unwrap();
    assert_eq!(sources[0].original, original);
    assert_eq!(sources[0].path, archive);
    assert!(sources[0].flights.as_ref().unwrap().is_empty());
    fs::write(&archive, b"wrong content").unwrap();
    let restored = f.action(LibraryAction::Restore, &[archive], None, vec![]);
    assert_eq!(restored.results[0].status, "failed");
    assert!(!original.exists());
}

#[test]
fn aircraft_metric_choices_distinguish_zero_from_legacy_defaults_across_reopen() {
    let fixture = Fixture::new();
    fixture.write("Falcon/log.csv", b"log");
    fixture.write("Eagle/log.csv", b"log");
    let store = || Store::open(&fixture.root, &fixture.database).unwrap();
    let keys: Vec<String> = ["min:A", "max:B", "min:C", "max:D", "min:E"]
        .into_iter()
        .map(String::from)
        .collect();
    for count in 0..=4 {
        let saved = &keys[..count];
        let encoded = encode_metrics(Some(saved)).unwrap();
        store().set_metrics("Falcon", &encoded).unwrap();
        let groups = scan(&fixture.root, &fixture.database).unwrap();
        let read = |model| {
            groups
                .iter()
                .find(|g| g.model == model)
                .unwrap()
                .preview_metrics
                .as_deref()
        };
        assert_eq!(read("Falcon"), Some(saved));
        assert_eq!(read("Eagle"), None);
    }
    assert!(encode_metrics(Some(&keys)).is_err());
    assert!(encode_metrics(Some(&["min:A".into(), "min:A".into()])).is_err());
    assert!(encode_metrics(Some(&["none".into()])).is_err());
    assert_eq!(encode_metrics(None).unwrap(), "[]");
    store().set_metrics("Falcon", "[]").unwrap();
    assert!(scan(&fixture.root, &fixture.database)
        .unwrap()
        .iter()
        .all(|group| group.preview_metrics.is_none()));
}

#[test]
fn aircraft_archive_preserves_individual_membership_and_metrics_across_reopen() {
    let fixture = Fixture::new();
    let first = fixture.write("Falcon/first.csv", b"first");
    let second = fixture.write("Falcon/second.csv", b"second");
    fixture.write("Eagle/unrelated.csv", b"different plane");
    fixture.action(
        LibraryAction::Archive,
        std::slice::from_ref(&first),
        None,
        vec![],
    );
    fixture.action(
        LibraryAction::MarkFlight,
        &[first.clone(), second.clone()],
        None,
        vec![],
    );
    fixture.action(LibraryAction::ArchiveAircraft, &[], Some("Falcon"), vec![]);
    let metrics = r#"["min:RxBat(V)","min:Rx VFR(%)","min:TxBat(V)"]"#;
    Store::open(&fixture.root, &fixture.database)
        .unwrap()
        .set_metrics("Falcon", metrics)
        .unwrap();
    let groups = scan(&fixture.root, &fixture.database).unwrap();
    let falcon = groups.iter().find(|group| group.model == "Falcon").unwrap();
    assert_eq!(
        serde_json::to_string(&falcon.preview_metrics).unwrap(),
        metrics
    );
    assert!(falcon.aircraft_archived && falcon.files.iter().all(|file| file.archived));
    assert_eq!(
        falcon
            .files
            .iter()
            .filter(|file| file.individually_archived)
            .count(),
        1
    );
    assert!(!fixture.files()["unrelated.csv"].archived);

    fixture.action(
        LibraryAction::Restore,
        std::slice::from_ref(&second),
        None,
        vec![],
    );
    assert!(!fixture.files()["second.csv"].archived);
    fixture.action(LibraryAction::ArchiveAircraft, &[], Some("Falcon"), vec![]);
    assert!(fixture.files()["second.csv"].archived);
    assert!(fixture.files()["first.csv"].individually_archived);
    fixture.action(LibraryAction::RestoreAircraft, &[], Some("Falcon"), vec![]);
    assert!(fixture.files()["first.csv"].archived);
    assert_eq!(
        fixture.files()["first.csv"].classification_override,
        Some(ClassificationOverride::Flight)
    );
    fixture.action(
        LibraryAction::UseAutomatic,
        std::slice::from_ref(&first),
        None,
        vec![],
    );
    fixture.action(
        LibraryAction::Restore,
        std::slice::from_ref(&first),
        None,
        vec![],
    );
    assert_eq!(fixture.files()["first.csv"].classification_override, None);
    assert!(!fixture.files()["first.csv"].archived);
    assert_eq!(fs::read(first).unwrap(), b"first");
    assert_eq!(fs::read(second).unwrap(), b"second");

    let other = fixture.root.parent().unwrap().join("other-library");
    fs::create_dir(&other).unwrap();
    assert_eq!(
        Store::open(&other, &fixture.database)
            .unwrap()
            .aircraft("Falcon")
            .unwrap(),
        (false, "[]".into())
    );
}

#[test]
fn batch_move_excludes_active_flights_stale_sources_and_occupied_destinations() {
    let fixture = Fixture::new();
    let ground = recordings(false);
    let good = fixture.write("Falcon/test/good.csv", &ground);
    let good_two = fixture.write("Falcon/good-two.csv", &ground);
    let stale = fixture.write("Falcon/stale.csv", &ground);
    let collision = fixture.write("Falcon/collision.csv", &ground);
    let active = fixture.write("Falcon/active.csv", &ground);
    let flight = fixture.write("Falcon/flight.csv", recordings(true));
    assert!(
        !flight_detection::analyze(&flight, "Falcon", &Default::default())
            .unwrap()
            .candidates
            .is_empty()
    );
    let action = |action, files: &[PathBuf], moves| fixture.action(action, files, None, moves);
    let files = [
        good.clone(),
        good_two.clone(),
        stale.clone(),
        collision.clone(),
        flight.clone(),
        active.clone(),
    ];
    action(LibraryAction::Archive, &files[..5], vec![]);
    action(
        LibraryAction::MarkNonFlight,
        &[good.clone(), flight.clone()],
        vec![],
    );
    let plan = action(LibraryAction::PlanMove, &files, vec![]);
    assert_eq!(
        plan.results
            .iter()
            .map(|result| result.status)
            .collect::<Vec<_>>(),
        ["ready", "ready", "ready", "ready", "skipped", "skipped"]
    );
    assert!(!fixture.root.join(ARCHIVE_DIRECTORY).exists());

    let blocked = fixture.write(
        "non-flight telemetry/Falcon/collision.csv",
        b"occupied archive target",
    );
    fs::write(&stale, ground.replace(";98;", ";95;")).unwrap();
    let done = action(LibraryAction::Move, &files[..4], plan.moves);
    assert_eq!(
        done.results
            .iter()
            .map(|result| result.status)
            .collect::<Vec<_>>(),
        ["moved", "moved", "failed", "failed"]
    );
    assert_eq!(fs::read(blocked).unwrap(), b"occupied archive target");
    assert!(stale.exists() && collision.exists() && flight.exists() && active.exists());
    assert!(!good.exists() && !good_two.exists());
    let moved = done.results[0].destination.clone().unwrap();
    assert_eq!(fs::read(&moved).unwrap(), ground.as_bytes());
    let indexed = fixture.files();
    assert_eq!(
        indexed["good.csv"].original_relative_path,
        PathBuf::from("Falcon/test/good.csv")
    );
    assert!(indexed["good.csv"].archived && indexed["good.csv"].moved);
    assert_eq!(
        indexed["good.csv"].classification_override,
        Some(ClassificationOverride::NonFlight)
    );
    assert!(moved_sources(&fixture.root, &fixture.database)
        .unwrap()
        .contains(&(good.clone(), moved.clone())));

    fs::write(&good, b"occupied original path").unwrap();
    let conflict = action(LibraryAction::Restore, std::slice::from_ref(&moved), vec![]);
    assert_eq!(conflict.results[0].status, "failed");
    assert_eq!(fs::read(&good).unwrap(), b"occupied original path");
    assert_eq!(fs::read(&moved).unwrap(), ground.as_bytes());
    fs::remove_file(&good).unwrap();
    let recovered = action(LibraryAction::Restore, std::slice::from_ref(&moved), vec![]);
    assert_eq!(recovered.results[0].status, "restored");
    assert!(!moved.exists());
    assert_eq!(fs::read(&good).unwrap(), ground.as_bytes());
    assert!(!fixture.files()["good.csv"].archived);
    assert_eq!(
        fixture.files()["good.csv"].classification_override,
        Some(ClassificationOverride::NonFlight)
    );
}

#[test]
fn a_deleted_archive_copy_does_not_block_a_new_move_at_the_same_path() {
    let fixture = Fixture::new();
    let file = "Falcon/bench.csv";
    let source = fixture.write(file, recordings(false));
    let files = &[source];
    let archive = || {
        fixture.action(LibraryAction::Archive, files, None, vec![]);
        let plan = fixture.action(LibraryAction::PlanMove, files, None, vec![]);
        assert_eq!(plan.results[0].status, "ready");
        let result = fixture.action(LibraryAction::Move, files, None, plan.moves);
        assert_eq!(
            result.results[0].status, "moved",
            "{:?}",
            result.results[0].message
        );
        result.results[0].destination.clone().unwrap()
    };
    let moved = archive();
    fs::remove_file(&moved).unwrap();
    let replacement = recordings(false).replace(";98;", ";90;");
    fixture.write(file, &replacement);
    assert_eq!(archive(), moved);
    assert_eq!(fs::read_to_string(&moved).unwrap(), replacement);
    let restored = fixture.action(LibraryAction::Restore, &[moved], None, vec![]);
    assert_eq!(restored.results[0].status, "restored");
    assert_eq!(fs::read_to_string(&files[0]).unwrap(), replacement);
}

#[test]
fn missing_archives_are_forgotten_only_for_completed_moves_in_a_readable_library() {
    for phase in ["moved", "move_conflict", "restore_conflict"] {
        let fixture = Fixture::new();
        let relative = Path::new("Falcon/bench.csv");
        let archived = fixture.root.join(archived_path(relative));
        let store = Store::open(&fixture.root, &fixture.database).unwrap();
        store.begin_move(relative, "previous digest").unwrap();
        store.phase(relative, phase).unwrap();
        drop(store);

        // An unavailable root or a non-file at the destination isn't proof of deletion.
        fs::remove_dir(&fixture.root).unwrap();
        assert!(moved_sources(&fixture.root, &fixture.database)
            .unwrap()
            .is_empty());
        fs::create_dir_all(&archived).unwrap();
        assert!(fixture.files().is_empty());
        let store = Store::open(&fixture.root, &fixture.database).unwrap();
        assert_eq!(store.movements(true).unwrap()[0].phase, phase);
        drop(store);

        fs::remove_dir(&archived).unwrap();
        assert!(fixture.files().is_empty());
        fs::write(&archived, b"unrelated recording").unwrap();
        assert!(moved_sources(&fixture.root, &fixture.database)
            .unwrap()
            .is_empty());
        assert!(fixture.files().is_empty());
        assert_eq!(fs::read(archived).unwrap(), b"unrelated recording");
    }
}

#[test]
fn move_checks_maintained_flight_logs_again_after_confirmation() {
    let fixture = Fixture::new();
    let source = fixture.write("Falcon/bench.csv", recordings(false));
    let sources = &[source];
    fixture.action(LibraryAction::Archive, sources, None, vec![]);
    let plan = fixture.action(LibraryAction::PlanMove, sources, None, vec![]);
    assert_eq!(plan.moves.len(), 1);
    fixture.write(
        "flight-logs/falcon-flight-log.md",
        concat!(
            "# Falcon Flight Log\n\n",
            "| Flight number | Date/time | Flight duration | Notes |\n",
            "|---:|---|---:|---|\n",
            "| 1 | 2026-08-01 13:01:00 | 00:02:00 | Pilot entry |\n",
        ),
    );
    let denied = fixture.action(LibraryAction::Move, sources, None, plan.moves);
    assert_eq!(denied.results[0].status, "failed");
    assert!(denied.results[0]
        .message
        .as_deref()
        .unwrap()
        .contains("overlaps a maintained Flight Log interval"));
    assert!(sources[0].exists());
    assert!(!fixture.root.join(ARCHIVE_DIRECTORY).exists());
}

#[test]
fn rescan_recovers_database_intent_after_verified_file_effects() {
    let fixture = Fixture::new();
    let source = fixture.write("Falcon/bench.csv", recordings(false));
    let relative = source.strip_prefix(&fixture.root).unwrap();
    let digest = crate::flight_logs::fingerprint(&source).unwrap().unwrap();
    let store = Store::open(&fixture.root, &fixture.database).unwrap();
    store.begin_move(relative, &digest).unwrap();
    flight_archive::move_verified(
        &fixture.root,
        relative,
        &archived_path(relative),
        &digest,
        || Ok(()),
        || {
            store
                .phase(relative, "move_published")
                .map_err(database_error)
        },
    )
    .unwrap();
    drop(store);
    assert!(fixture.files()["bench.csv"].moved);
    let store = Store::open(&fixture.root, &fixture.database).unwrap();
    store.phase(relative, "restoring").unwrap();
    flight_archive::move_verified(
        &fixture.root,
        &archived_path(relative),
        relative,
        &digest,
        || Ok(()),
        || {
            store
                .phase(relative, "restore_published")
                .map_err(database_error)
        },
    )
    .unwrap();
    drop(store);
    assert!(!fixture.files()["bench.csv"].archived);
}

#[test]
fn parallel_readers_exclude_archive_and_publication() {
    let fixture = Fixture::new();
    let first = read_library(&fixture.database).unwrap();
    let second = library_lock_file(&fixture.database).unwrap();
    second.try_lock_shared().unwrap();
    let writer = library_lock_file(&fixture.database).unwrap();
    drop(first);
    assert!(matches!(
        writer.try_lock(),
        Err(std::fs::TryLockError::WouldBlock)
    ));
    drop(second);
    writer.try_lock().unwrap();
    let reader = library_lock_file(&fixture.database).unwrap();
    assert!(matches!(
        reader.try_lock_shared(),
        Err(std::fs::TryLockError::WouldBlock)
    ));
}

#[test]
fn library_intent_is_locked_across_processes() {
    const LOCK_PROBE: &str = "RUSTY_LIBRARY_TEST_LOCK_PATH";
    if let Some(path) = std::env::var_os(LOCK_PROBE) {
        let probe = OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .unwrap();
        assert!(matches!(
            probe.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        return;
    }
    let fixture = Fixture::new();
    let store = Store::open(&fixture.root, &fixture.database).unwrap();
    let child = crate::hidden_test_command(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "library::state::tests::library_intent_is_locked_across_processes",
        ])
        .env(LOCK_PROBE, library_lock_path(&fixture.database))
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stdout)
    );
    assert!(String::from_utf8_lossy(&child.stdout).contains("1 passed"));
    drop(store);

    let unlocked = OpenOptions::new()
        .read(true)
        .write(true)
        .open(library_lock_path(&fixture.database))
        .unwrap();
    assert!(unlocked.try_lock().is_ok());
}

#[test]
fn verified_publication_survives_a_failed_source_retirement() {
    let fixture = Fixture::new();
    let ground = recordings(false);
    let source = fixture.write("Falcon/bench.csv", &ground);
    fixture.action(
        LibraryAction::Archive,
        std::slice::from_ref(&source),
        None,
        vec![],
    );
    let planned = fixture.action(
        LibraryAction::PlanMove,
        std::slice::from_ref(&source),
        None,
        vec![],
    );
    let plan = &planned.moves[0];
    let relative = source.strip_prefix(&fixture.root).unwrap();
    let mut store = Store::open(&fixture.root, &fixture.database).unwrap();
    let checks = std::cell::Cell::new(0);
    let failure = move_file(&fixture.root, &mut store, relative, plan, || {
        checks.set(checks.get() + 1);
        if checks.get() == 2 {
            fs::write(&source, b"sync replacement").unwrap();
        }
        Ok(())
    })
    .unwrap_err();
    assert!(failure.contains("A copy was published"));
    assert_eq!(store.movements(true).unwrap()[0].phase, "move_conflict");
    drop(store);

    let indexed = scan(&fixture.root, &fixture.database).unwrap();
    let files: Vec<_> = indexed.iter().flat_map(|group| &group.files).collect();
    assert_eq!(files.len(), 2);
    assert!(files
        .iter()
        .any(|file| file.moved && Path::new(&file.path) == plan.destination));
    assert_eq!(fs::read(&source).unwrap(), b"sync replacement");
    assert_eq!(fs::read(&plan.destination).unwrap(), ground.as_bytes());
    let retry = fixture.action(
        LibraryAction::Restore,
        std::slice::from_ref(&plan.destination),
        None,
        vec![],
    );
    assert_eq!(retry.results[0].status, "failed");
    assert!(retry.results[0]
        .message
        .as_deref()
        .unwrap()
        .contains("already exists"));
    assert_eq!(fs::read(&source).unwrap(), b"sync replacement");
    assert_eq!(fs::read(&plan.destination).unwrap(), ground.as_bytes());
}

#[test]
fn recovery_does_not_adopt_a_copy_without_recorded_publication() {
    let fixture = Fixture::new();
    let source = fixture.write("Falcon/bench.csv", b"file bytes");
    let relative = source.strip_prefix(&fixture.root).unwrap();
    let digest = crate::flight_logs::fingerprint(&source).unwrap().unwrap();
    let store = Store::open(&fixture.root, &fixture.database).unwrap();
    store.begin_move(relative, &digest).unwrap();
    let occupied = fixture.write("non-flight telemetry/Falcon/bench.csv", b"file bytes");
    drop(store);
    let files = fixture.files();
    assert_eq!(files.len(), 1);
    assert!(!files["bench.csv"].moved);
    assert_eq!(fs::read(occupied).unwrap(), b"file bytes");
    assert_eq!(fs::read(source).unwrap(), b"file bytes");
}

#[test]
fn site_index_hides_archives_and_preserves_the_site_for_individual_restore() {
    let fixture = Fixture::new();
    let log = |vfr| {
        format!(
        "Date,Time,GPS Lat,GPS Lon,VFR(%)\n2026-04-01,12:00:01,39,-75,{vfr}\n2026-04-01,12:00:02,39,-75,80\n"
    )
    };
    let first = fixture.write("Falcon/Nested/one.csv", log(90));
    let second = fixture.write("Falcon/two.csv", log(91));
    let third = fixture.write("Swift-2026-04-01.csv", log(92));
    let index =
        || crate::site_index::scan(&fixture.root, &fixture.database, true, &|| false).unwrap();
    let initial = index();
    assert_eq!(initial.scanned, 3);
    let site = &initial.sites[0];
    crate::site_index::save(&fixture.database, &fixture.root, site.id, "Field", "Notes").unwrap();
    fixture.action(LibraryAction::ArchiveAircraft, &[], Some("Falcon"), vec![]);
    fixture.action(
        LibraryAction::Archive,
        std::slice::from_ref(&third),
        None,
        vec![],
    );
    fs::write(&second, log(100)).unwrap();
    fixture.write("Falcon/new.csv", log(93));
    let hidden = index();
    assert_eq!((hidden.scanned, hidden.cached, hidden.removed), (0, 0, 0));
    assert!(hidden.sites.is_empty());
    fixture.action(
        LibraryAction::Restore,
        std::slice::from_ref(&first),
        None,
        vec![],
    );
    let one = index();
    assert_eq!((one.scanned, one.cached), (0, 1));
    assert_eq!(one.sites[0].id, site.id);
    assert_eq!(one.sites[0].name, "Field");
    assert_eq!(one.sites[0].notes, "Notes");
    assert_eq!(one.sites[0].origin, site.origin);
    assert_eq!(one.sites[0].records.len(), 1);
    assert_eq!(one.sites[0].records[0].source_name, "one.csv");
    fs::remove_file(first).unwrap();
    assert_eq!(
        index().removed,
        1,
        "the deleted active exception is no longer cached"
    );
    fixture.action(LibraryAction::RestoreAircraft, &[], Some("Falcon"), vec![]);
    let restored = index();
    assert_eq!(
        restored.scanned, 2,
        "changed and new aircraft logs are checked"
    );
    assert_eq!(restored.sites[0].records.len(), 2);
    assert_eq!(restored.sites[0].name, "Field");
}
