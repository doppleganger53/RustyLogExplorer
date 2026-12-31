use std::fs;

use super::super::model::{Patch, Role};
use super::*;
use crate::flight_detection::{analyze_bytes, MetricPolicy};
use crate::flight_logs::{decision_db, history::tests::synthetic, remember};

fn scan(root: &Path) -> Fleet {
    scan_mode(root, Scan::Incremental)
}

fn scan_mode(root: &Path, mode: Scan) -> Fleet {
    scan_with(root, mode, &Settings::default())
}

fn scan_with(root: &Path, mode: Scan, settings: &Settings) -> Fleet {
    READS.with_borrow_mut(Vec::clear);
    let database = root.join("state.sqlite3");
    let fleet = collect(
        root,
        &root.join("books"),
        &database,
        &mut decision_db(&database).unwrap(),
        "scope",
        settings,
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
        "UPDATE trend_measurements_v2 SET intervals=x'00'",
        "UPDATE trend_measurements_v2 SET version=0",
        "UPDATE trend_measurements_v2 SET policy='other'",
        "UPDATE trend_measurements_v2 SET predicates='other'",
        "UPDATE trend_measurements_v2 SET aircraft='other'",
        "UPDATE trend_measurements_v2 SET scope='other' WHERE scope='scope'",
        "DELETE FROM trend_measurements_v2",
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
        &Settings::default(),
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
    let candidates = &conflict.conflicts[0];
    assert_eq!(candidates.options.len(), 2);
    let mut settings = Settings::default();
    settings
        .sources
        .insert(candidates.id.clone(), flight.id.clone());
    let selected = resolve_sources(&conflict, &settings);
    assert_eq!(selected.flights.len(), 1);
    assert_eq!(selected.flights[0].id, flight.id);
    assert_eq!(selected.flights[0].number, Some(8));
    assert_eq!(selected.flights[0].path, original);
    assert_eq!(
        selected.original_flights.as_ref().unwrap()[0].id,
        conflict.flights[0].id
    );
    let restored = resolve_sources(&selected, &Settings::default());
    assert_eq!(restored.flights.len(), 1);
    assert_eq!(restored.flights[0].id, conflict.flights[0].id);
    assert!(restored.conflicts[0].selected.is_none());
    fs::write(
        root.join("Falcon-2026-08-03.csv"),
        synthetic().replace(";123;", ";125;"),
    )
    .unwrap();
    let third = resolve_sources(&scan(root), &settings);
    assert_eq!(third.conflicts[0].options.len(), 3);
    assert!(third.conflicts[0].selected.is_none());
    assert!(third.flights[0].interval.is_none());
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
    aircraft.observe(
        &mut fleet,
        &analysis.sha256,
        (pending, interval, Summary::default()),
        "flight.csv",
        None,
    );
    aircraft.finish("Falcon", &mut fleet);
    assert_eq!(fleet.pending, 1);
    assert_eq!(fleet.pending_flights[0].candidate_id, candidate.id);
    assert_eq!(fleet.pending_flights[0].path, "flight.csv");
    assert!(fleet.flights.is_empty());
}

#[test]
fn v2_cache_uses_channel_predicates_and_keeps_legacy_measurements() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let db = decision_db(&root.join("state.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TABLE trend_measurements (intervals BLOB);
                      INSERT INTO trend_measurements VALUES (x'0123');",
    )
    .unwrap();
    fs::write(root.join("Falcon-2026-08-01.csv"), synthetic()).unwrap();
    fs::write(root.join("Wren-2026-08-01.csv"), synthetic()).unwrap();
    let fleet = scan(root);
    let id = receiver(&fleet.flights[0]).id.clone();
    let mut settings = Settings::default();
    settings.overrides.insert(
        id.clone(),
        Patch {
            absolute: Some(12.),
            ..Default::default()
        },
    );
    assert!(!needs_remeasurement(
        &fleet,
        &Settings::default(),
        &settings
    ));
    assert_eq!(scan_with(root, Scan::Incremental, &settings).read_count, 0);
    let before = settings.clone();
    settings.overrides.get_mut(&id).unwrap().event_threshold = Some(99.);
    assert!(needs_remeasurement(&fleet, &before, &settings));
    let changed = scan_with(root, Scan::Incremental, &settings);
    assert_eq!((changed.read_count, changed.analyzed), (1, 1));
    assert_eq!(receiver(&changed.flights[0]).id, id);
    assert_eq!(scan_with(root, Scan::Incremental, &settings).read_count, 0);
    settings.overrides.get_mut(&id).unwrap().event_seconds = Some(6.);
    assert_eq!(scan_with(root, Scan::Incremental, &settings).read_count, 1);
    let original: Vec<u8> = db
        .query_row("SELECT intervals FROM trend_measurements", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(original, [1, 35]);
}

fn receiver(flight: &Flight) -> &super::super::model::Observation {
    flight
        .summary
        .observations
        .iter()
        .find(|o| o.role == Role::ReceiverVfr)
        .unwrap()
}

#[test]
fn enablement_edits_reuse_raw_runs_but_threshold_edits_remeasure() {
    use super::super::model::{Critical, Direction, Severity};
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("Falcon-2026-08-01.csv"), synthetic()).unwrap();
    let id = receiver(&scan(root).flights[0]).id.clone();
    let mut disabled = Settings::default();
    disabled.overrides.insert(
        id.clone(),
        Patch {
            event_enabled: Some(false),
            event_threshold: Some(99.),
            critical: Some(Critical {
                enabled: false,
                threshold: 95.,
                direction: Direction::Below,
                seconds: 3.,
                unit: "%".into(),
                period: "initial".into(),
                ..Default::default()
            }),
            ..Default::default()
        },
    );
    let fleet = scan_with(root, Scan::Incremental, &disabled);
    let runs = &receiver(&fleet.flights[0]).runs;
    assert!(runs.iter().any(|r| r.severity == Severity::Critical));
    assert!(runs.iter().any(|r| r.severity == Severity::Investigate));
    let mut enabled = disabled.clone();
    let patch = enabled.overrides.get_mut(&id).unwrap();
    patch.event_enabled = Some(true);
    let limit = patch.critical.as_mut().unwrap();
    limit.enabled = true;
    assert!(!needs_remeasurement(&fleet, &disabled, &enabled));
    let warm = scan_with(root, Scan::Incremental, &enabled);
    assert_eq!(warm.read_count, 0);
    assert_eq!(receiver(&warm.flights[0]).runs, *runs);
    let mut stricter = enabled.clone();
    stricter
        .overrides
        .get_mut(&id)
        .unwrap()
        .critical
        .as_mut()
        .unwrap()
        .seconds = 30.;
    assert!(needs_remeasurement(&fleet, &enabled, &stricter));
    let changed = scan_with(root, Scan::Incremental, &stricter);
    assert_eq!(changed.read_count, 1);
    assert!(!receiver(&changed.flights[0])
        .runs
        .iter()
        .any(|r| r.severity == Severity::Critical));
}

#[test]
fn one_recording_can_have_different_hardware_predicates_across_a_boundary() {
    use super::super::model::{period_key, Boundary, Critical, Direction, Severity};
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let mut text = synthetic();
    let second = text.replace("2026-08-01T09:", "2026-08-01T10:");
    text.push_str(second.split_once('\n').unwrap().1);
    fs::write(root.join("Falcon-2026-08-01.csv"), text).unwrap();
    let initial = scan(root);
    let second = &initial.flights[1];
    let id = &receiver(second).id;
    let mut before = Settings::default();
    before.equipment.push(Boundary {
        scope_id: id.clone(),
        first_flight_id: second.id.clone(),
        start: second.display_start.clone(),
        ..Default::default()
    });
    let critical = |period: &str, threshold| Patch {
        critical: Some(Critical {
            enabled: true,
            threshold,
            direction: Direction::Below,
            seconds: 3.,
            unit: "%".into(),
            period: period.into(),
            hardware: "Test receiver".into(),
            provenance: "pilot".into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    let archived = period_key(id, "initial");
    before
        .archived_limits
        .insert(archived.clone(), critical("initial", 75.));
    let fleet = scan_with(root, Scan::Incremental, &before);
    let mut after = before.clone();
    after
        .overrides
        .insert(id.clone(), critical(&second.id, 95.));
    assert!(needs_remeasurement(&fleet, &before, &after));
    let preview = remeasure(
        &fleet,
        root,
        &root.join("books"),
        &root.join("state.sqlite3"),
        &before,
        &after,
    )
    .unwrap();
    let hit = |f: &Flight| {
        receiver(f)
            .runs
            .iter()
            .any(|r| r.severity == Severity::Critical)
    };
    assert!(!hit(&preview.flights[0]));
    assert!(hit(&preview.flights[1]));
    let refreshed = scan_with(root, Scan::Incremental, &after);
    assert_eq!(refreshed.read_count, 1);
    for (a, b) in refreshed.flights.iter().zip(&preview.flights) {
        assert_eq!(a.summary, b.summary);
    }
    assert_eq!(scan_with(root, Scan::Incremental, &after).read_count, 0);
    let mut old_limit = after.clone();
    old_limit
        .archived_limits
        .insert(archived, critical("initial", 90.));
    assert!(needs_remeasurement(&refreshed, &after, &old_limit));
    let updated = scan_with(root, Scan::Incremental, &old_limit);
    assert_eq!(updated.read_count, 1);
    assert!(hit(&updated.flights[0]));
    assert_eq!(updated.flights[1].summary, refreshed.flights[1].summary);
}

#[test]
fn exposure_preview_verifies_only_affected_recordings_and_never_replaces_cached_summaries() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let falcon = root.join("Falcon-2026-08-01.csv");
    let wren = root.join("Wren-2026-08-01.csv");
    fs::write(&falcon, synthetic()).unwrap();
    fs::write(&wren, synthetic()).unwrap();
    let fleet = scan(root);
    let before = Settings::default();
    let mut after = before.clone();
    after.overrides.insert(
        receiver(&fleet.flights[0]).id.clone(),
        Patch {
            event_threshold: Some(99.),
            ..Default::default()
        },
    );
    let preview = || {
        remeasure(
            &fleet,
            root,
            &root.join("books"),
            &root.join("state.sqlite3"),
            &before,
            &after,
        )
    };
    fs::remove_file(&wren).unwrap();
    let result = preview().unwrap();
    assert!(receiver(&fleet.flights[0]).runs.is_empty());
    assert!(!receiver(&result.flights[0]).runs.is_empty());
    assert_eq!(result.flights[1].summary, fleet.flights[1].summary);
    assert_eq!(scan(root).read_count, 0);
    fs::write(&falcon, synthetic().replace(";123;", ";125;")).unwrap();
    assert!(preview().unwrap_err().contains("changed"));
}

#[test]
fn linked_aircraft_dedupe_copies_and_withhold_later_overlaps_until_resolved() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let alias = root.join("Swift-2026-08-01.csv");
    fs::write(root.join("Falcon-2026-08-01.csv"), synthetic()).unwrap();
    fs::write(&alias, synthetic()).unwrap();
    let mut settings = Settings::default();
    settings.aliases.insert("Swift".into(), "Falcon".into());
    let linked = resolve_sources(&scan(root), &settings);
    assert_eq!(linked.original_flights.as_ref().unwrap().len(), 2);
    assert_eq!(linked.flights.len(), 1);
    assert_eq!(linked.flights[0].aircraft, "Falcon");
    assert!(linked.conflicts.is_empty());
    fs::write(&alias, synthetic().replace(";123;", ";125;")).unwrap();
    let conflict = resolve_sources(&scan(root), &settings);
    assert!(conflict.flights.is_empty());
    assert_eq!(conflict.conflicts.len(), 1);
    let choice = &conflict.conflicts[0];
    settings
        .sources
        .insert(choice.id.clone(), choice.options[1].id.clone());
    let selected = resolve_sources(&conflict, &settings);
    assert_eq!(selected.flights.len(), 1);
    assert_eq!(selected.flights[0].aircraft, "Swift");
    assert_eq!(selected.conflicts.len(), 1);
    let unlinked = resolve_sources(&selected, &Settings::default());
    assert_eq!(unlinked.flights.len(), 2);
    assert!(unlinked.conflicts.is_empty());
}

#[test]
fn partial_overlap_in_distinct_recordings_requires_a_choice_and_keeps_originals() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("Falcon-2026-08-01.csv"), synthetic()).unwrap();
    let offset = synthetic()
        .replace("T09:03:", "T09:04:")
        .replace("T09:02:", "T09:03:")
        .replace("T09:01:", "T09:02:")
        .replace("T09:00:", "T09:01:");
    fs::write(root.join("Falcon-2026-08-02.csv"), offset).unwrap();
    let mut settings = Settings::default();
    let unresolved = project(scan(root), &settings);
    assert_eq!(unresolved.original_flights.as_ref().unwrap().len(), 2);
    assert!(unresolved.flights.is_empty());
    let conflict = &unresolved.conflicts[0];
    let id = &conflict.options[0].id;
    settings.sources.insert(conflict.id.clone(), id.clone());
    let resolved = resolve_sources(&unresolved, &settings);
    assert_eq!(resolved.flights.len(), 1);
    assert_eq!(&resolved.flights[0].id, id);
    assert_eq!(resolved.original_flights.as_ref().unwrap().len(), 2);
    let undo = resolve_sources(&resolved, &Settings::default());
    assert!(undo.flights.is_empty());
    assert_eq!(undo.conflicts.len(), 1);
}

#[test]
fn linked_calculations_keep_source_assignments_across_edits_and_cache_reuse() {
    use super::super::model::{sensor_id, Assignment, Group};
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(
        root.join("Swift-2026-08-01.csv"),
        synthetic().replace("Load(A)", "Calc(A)"),
    )
    .unwrap();
    let mut settings = Settings::default();
    settings.aliases.insert("Swift".into(), "Falcon".into());
    let fleet = scan_with(root, Scan::Incremental, &settings);
    let f = &fleet.flights[0];
    let o = f
        .summary
        .observations
        .iter()
        .find(|o| o.role == Role::Calculated)
        .unwrap();
    let target = sensor_id("Falcon", &o.label, &o.original_unit, Role::Calculated);
    let mut target_only = settings.clone();
    target_only.assignments.insert(
        target.clone(),
        Assignment {
            role: Role::ReceiverCurrent,
            group: Group::Receiver,
            confirmed_meaning: "Receiver load".into(),
            ..Default::default()
        },
    );
    assert!(!needs_remeasurement(&fleet, &settings, &target_only));
    assert_eq!(
        scan_with(root, Scan::Incremental, &target_only).read_count,
        0
    );
    let mut assigned = target_only.clone();
    assigned.assignments.insert(
        o.id.clone(),
        Assignment {
            role: Role::ServoCurrent,
            group: Group::Servos,
            confirmed_meaning: "Recorded servo current".into(),
            ..Default::default()
        },
    );
    assert!(needs_remeasurement(&fleet, &target_only, &assigned));
    let changed = scan_with(root, Scan::Incremental, &assigned);
    assert_eq!(changed.read_count, 1);
    assert_eq!(changed.flights[0].id, f.id);
    assert!(changed.flights[0]
        .summary
        .observations
        .iter()
        .any(|a| a.id == o.id && a.role == Role::ServoCurrent));
    let mut other_sensor = assigned.clone();
    other_sensor.overrides.insert(
        target,
        Patch {
            confirmed: Some(true),
            ..Default::default()
        },
    );
    assert!(!needs_remeasurement(&changed, &assigned, &other_sensor));
    let warm = scan_with(root, Scan::Incremental, &other_sensor);
    assert_eq!(warm.read_count, 0);
    assert_eq!(warm.flights[0].summary, changed.flights[0].summary);
    let mut local_sensor = assigned.clone();
    local_sensor.overrides.insert(
        o.id.clone(),
        Patch {
            confirmed: Some(true),
            ..Default::default()
        },
    );
    assert!(needs_remeasurement(&changed, &assigned, &local_sensor));
    assert!(needs_remeasurement(&changed, &assigned, &target_only));
    let undo = remeasure(
        &changed,
        root,
        &root.join("books"),
        &root.join("state.sqlite3"),
        &assigned,
        &target_only,
    )
    .unwrap();
    assert_eq!(undo.flights[0].summary, f.summary);
    let refreshed = scan_with(root, Scan::Incremental, &target_only);
    assert_eq!(refreshed.read_count, 1);
    assert_eq!(refreshed.flights[0].summary, undo.flights[0].summary);
}

#[test]
fn alias_edits_remeasure_both_selected_and_alternate_recordings() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("Swift-2026-08-01.csv"), synthetic()).unwrap();
    fs::write(
        root.join("Swift-2026-08-02.csv"),
        synthetic().replace(";123;", ";125;"),
    )
    .unwrap();
    fs::write(
        root.join("Falcon-2026-08-03.csv"),
        synthetic().replace("2026-08-01", "2026-08-03"),
    )
    .unwrap();
    let original = scan(root);
    let conflict = &original.conflicts[0];
    let mut before = Settings::default();
    before
        .sources
        .insert(conflict.id.clone(), conflict.options[0].id.clone());
    before.overrides.insert(
        receiver(&original.flights[0]).id.clone(),
        Patch {
            event_threshold: Some(99.),
            ..Default::default()
        },
    );
    let selected = project(scan_with(root, Scan::Incremental, &before), &before);
    assert!(receiver(&selected.flights[1]).runs.is_empty());
    let mut linked = before.clone();
    linked.aliases.insert("Swift".into(), "Falcon".into());
    let preview = remeasure(
        &selected,
        root,
        &root.join("books"),
        &root.join("state.sqlite3"),
        &before,
        &linked,
    )
    .unwrap();
    assert_eq!(preview.flights[1].id, conflict.options[0].id);
    assert!(!receiver(&preview.flights[1]).runs.is_empty());
    assert!(preview.conflicts[0]
        .options
        .iter()
        .all(|f| !receiver(f).runs.is_empty()));
    linked
        .sources
        .insert(conflict.id.clone(), conflict.options[1].id.clone());
    let switched = resolve_sources(&preview, &linked);
    let refreshed = project(scan_with(root, Scan::Incremental, &linked), &linked);
    assert_eq!(switched.flights[1].id, conflict.options[1].id);
    assert_eq!(switched.flights[1].summary, refreshed.flights[1].summary);
    assert!(!receiver(&switched.flights[1]).runs.is_empty());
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
fn cancellation_before_batch_commit_rolls_back_measurements() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let path = root.join("Falcon-2026-08-01.csv");
    fs::write(&path, synthetic()).unwrap();
    let database = root.join("state.sqlite3");
    let db = decision_db(&database).unwrap();
    cache::prepare(&db).unwrap();
    let analysis = cache::Analysis {
        db: &db,
        scope: "scope",
        aircraft: "Falcon",
        policy: &MetricPolicy::default(),
        policy_json: "{}".into(),
        settings: &Settings::default(),
    };
    let count = || {
        db.query_row("SELECT COUNT(*) FROM trend_measurements_v2", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    let result = parallel::Pool::new().resolve(
        &[path],
        &[None],
        Scan::Incremental,
        &analysis,
        &|| state::read_library(&database),
        &|| {
            if count() > 0 {
                Err("cancelled".into())
            } else {
                Ok(())
            }
        },
    );
    assert_eq!(result.err().as_deref(), Some("cancelled"));
    assert!(db.is_autocommit());
    assert_eq!(count(), 0);
}

#[test]
fn superseded_scan_does_not_publish_the_inventory() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let database = root.join("state.sqlite3");
    recordings(root, 17);
    let superseded = std::cell::Cell::new(false);
    let result = with_workers(8, || {
        collect(
            root,
            &root.join("books"),
            &database,
            &mut decision_db(&database).unwrap(),
            "scope",
            &Settings::default(),
            Scan::Incremental,
            || {
                if superseded.get() {
                    Err("cancelled".into())
                } else {
                    Ok(())
                }
            },
            |count, total| {
                assert_eq!(total, 17);
                assert!(!superseded.get(), "progress after cancellation");
                superseded.set(count > 0);
            },
        )
    });
    assert!(matches!(result, Err(logbook::ReadError::Other { message }) if message == "cancelled"));
    let db = decision_db(&database).unwrap();
    assert!(cache::inventory(&db, &root_key(root)).unwrap().is_empty());
    let cached: i64 = db
        .query_row("SELECT COUNT(*) FROM trend_measurements_v2", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(cached <= 8, "processed another batch after cancellation");
    let retry = scan(root);
    assert_eq!(retry.flights.len(), 17);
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
                "SELECT COUNT(*) FROM trend_measurements_v2 WHERE digest=?1",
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
            "SELECT COUNT(*) FROM trend_measurements_v2 WHERE digest=?1",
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
            "SELECT COUNT(*) FROM trend_measurements_v2 WHERE digest=?1",
            [&old_digest],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old_measurements, 0);
}

fn recordings(root: &Path, count: usize) {
    for day in 1..=count {
        let date = format!("2026-08-{day:02}");
        let mut text = synthetic().replace("2026-08-01", &date);
        if day > 5 {
            // Keep normal variation but put the full airborne interval below
            // the absolute threshold. A single bad sample cannot open an event.
            for vfr in 80..100 {
                text = text.replace(&format!(";{vfr};35;"), &format!(";{};35;", vfr - 20));
            }
        }
        fs::write(root.join(format!("Falcon-{date}.csv")), text).unwrap();
    }
}

fn archive(root: &Path, db: &Connection, filename: &str) {
    db.execute(
        "INSERT INTO library_recordings(library,relative,model,membership) VALUES(?1,?2,'Falcon',1)",
        [root_key(root), path_key(Path::new(filename))],
    )
    .unwrap();
}

#[test]
fn serial_and_parallel_scans_agree_on_flights_alerts_and_persisted_cache() {
    use super::super::{
        health,
        model::{Kind, Severity},
    };
    use std::cell::Cell;

    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    recordings(root, 9);
    fs::write(root.join("Wren-2026-08-01.csv"), "invalid").unwrap();
    let databases = [root.join("serial.sqlite3"), root.join("parallel.sqlite3")];
    let archived = "Falcon-2026-08-09.csv";
    for database in &databases {
        state::moved_sources(root, database).unwrap();
        archive(root, &decision_db(database).unwrap(), archived);
    }

    // Same physical files (including stamps), independent SQLite histories.
    let compare = |mode| {
        let run = |workers, database: &Path| {
            READS.with_borrow_mut(Vec::clear);
            let next = Cell::new(0);
            let fleet = with_workers(workers, || {
                collect(
                    root,
                    &root.join("books"),
                    database,
                    &mut decision_db(database).unwrap(),
                    "scope",
                    &Settings::default(),
                    mode,
                    || Ok(()),
                    |done, total| {
                        assert_eq!(done, next.get());
                        assert!(done <= total);
                        next.set(done + 1);
                    },
                )
                .unwrap()
            });
            assert_eq!(next.get(), fleet.files + 1);
            READS.with_borrow(|reads| {
                assert!(!reads.contains(&root.join(archived)));
                assert_eq!(reads.len(), fleet.read_count);
            });
            let settings = Settings::default();
            let fleet = project(fleet, &settings);
            let health = health::evaluate(&fleet, &settings, "scope");
            // The wire format omits native summaries and extrema.
            let intervals: Vec<_> = fleet
                .flights
                .iter()
                .map(|f| (&f.interval, &f.summary))
                .collect();
            let snapshot = serde_json::to_value((&fleet, intervals, &health)).unwrap();
            (fleet, health, snapshot)
        };
        let (parallel, health, actual) = run(8, &databases[1]);
        let (_, _, expected) = run(1, &databases[0]);
        assert_eq!(actual, expected);
        let db = decision_db(&databases[0]).unwrap();
        db.execute(
            "ATTACH DATABASE ?1 AS parallel",
            [databases[1].to_str().unwrap()],
        )
        .unwrap();
        for table in ["trend_files", "trend_file_stamps", "trend_measurements_v2"] {
            let sql = format!(
                "SELECT EXISTS(SELECT * FROM main.{table} EXCEPT SELECT * FROM parallel.{table})
                 OR EXISTS(SELECT * FROM parallel.{table} EXCEPT SELECT * FROM main.{table})"
            );
            let different: bool = db.query_row(&sql, [], |row| row.get(0)).unwrap();
            assert!(!different, "{table} differs");
        }
        (parallel, health)
    };

    let (cold, health) = compare(Scan::Full);
    assert_eq!((cold.files, cold.analyzed, cold.errors.len()), (9, 8, 1));
    assert!(health
        .findings
        .iter()
        .any(|f| f.kind == Kind::Event && f.severity == Severity::Investigate));
    assert_eq!(compare(Scan::Incremental).0.read_count, 0);
    let (warm, _) = compare(Scan::Full);
    assert_eq!((warm.read_count, warm.analyzed), (9, 0));

    let original = root.join("Falcon-2026-08-01.csv");
    let copy = "Falcon-2026-07-31.csv";
    fs::copy(&original, root.join(copy)).unwrap();
    fs::copy(&original, root.join("Swift-2026-08-01.csv")).unwrap();
    let (added, _) = compare(Scan::Incremental);
    assert_eq!(
        (added.read_count, added.analyzed, added.duplicates),
        (2, 1, 1)
    );
    assert!(added
        .updates
        .iter()
        .any(|f| f.path == copy && f.duplicates == 1));
    for database in &databases {
        decision_db(database)
            .unwrap()
            .execute("DELETE FROM trend_measurements_v2", [])
            .unwrap();
    }
    let (rebuilt, _) = compare(Scan::Full);
    assert_eq!((rebuilt.analyzed, rebuilt.duplicates), (9, 1));

    let changed = root.join("Falcon-2026-08-04.csv");
    let modified = changed.metadata().unwrap().modified().unwrap();
    let text = fs::read_to_string(&changed).unwrap();
    fs::write(&changed, text.replace(";123;", ";124;")).unwrap();
    OpenOptions::new()
        .write(true)
        .open(&changed)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let (updated, _) = compare(Scan::Full);
    assert_eq!(updated.analyzed, 1);
    assert_ne!(updated.flights[3].id, cold.flights[3].id);
    assert_eq!(compare(Scan::Incremental).0.read_count, 0);

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let writer = OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(changed)
            .unwrap();
        let (held, _) = compare(Scan::Full);
        assert!(held.incomplete.contains("Falcon"));
        assert!(held.updates.iter().any(|f| f.retryable));
        drop(writer);
        assert_eq!(compare(Scan::Incremental).0.read_count, 0);
    }
}

#[test]
fn parallel_scan_revalidates_inputs_before_publishing_inventory() {
    for mutation in ["archive", "logbook", "settings", "replacement", "addition"] {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        recordings(root, 9);
        let database = root.join("state.sqlite3");
        state::moved_sources(root, &database).unwrap();
        let db = decision_db(&database).unwrap();
        let output = root.join("books");
        fs::create_dir(&output).unwrap();
        let book = output.join("Falcon-flight-log.md");
        let heading = "# Falcon Flight Log\n| Flight number | Date/time | Flight duration | Notes |\n|---|---|---|---|\n";
        fs::write(&book, heading).unwrap();
        let result = with_workers(8, || {
            collect(
                root,
                &output,
                &database,
                &mut decision_db(&database).unwrap(),
                "scope",
                &Settings::default(),
                Scan::Full,
                || Ok(()),
                |done, total| {
                    // Archive a file in the next batch. Change other inputs after the last read.
                    let when = if mutation == "archive" { 1 } else { total };
                    if done == when {
                        match mutation {
                            "archive" => archive(root, &db, "Falcon-2026-08-09.csv"),
                            "logbook" => fs::write(&book, format!("{heading}\n")).unwrap(),
                            "settings" => {
                                fs::write(output.join(".flight-log-settings.json"), "{}").unwrap()
                            }
                            "replacement" => {
                                fs::write(root.join("Falcon-2026-08-01.csv"), "different").unwrap()
                            }
                            "addition" => {
                                fs::write(root.join("Swift-2026-08-01.csv"), synthetic()).unwrap()
                            }
                            _ => unreachable!(),
                        }
                    }
                },
            )
        });
        assert!(
            matches!(&result, Err(logbook::ReadError::Other { message }) if message.contains("changed")),
            "{mutation}: {result:?}"
        );
        assert!(cache::inventory(&db, &root_key(root)).unwrap().is_empty());
        if mutation == "archive" {
            let count: i64 = db
                .query_row("SELECT COUNT(*) FROM trend_measurements_v2", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert!(count <= 8, "analyzed the newly archived recording");
        }
    }
}
