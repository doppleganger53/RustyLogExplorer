use super::*;
use crate::flight_logs::history::tests::synthetic;
use crate::flight_logs::trends::{Period, Rule};

struct Library {
    _dir: tempfile::TempDir,
    root: PathBuf,
    output: PathBuf,
    db: PathBuf,
}

impl Library {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("library");
        let output = dir.path().join("books");
        let db = dir.path().join("state.sqlite3");
        std::fs::create_dir(&root).unwrap();
        for n in 1..=3 {
            let date = format!("2026-08-{n:02}");
            std::fs::write(
                root.join(format!("Swift-{date}.csv")),
                synthetic().replace("2026-08-01", &date),
            )
            .unwrap();
        }
        Self {
            _dir: dir,
            root,
            output,
            db,
        }
    }

    fn scan(&self, session: &TrendSession) -> Arc<Snapshot> {
        session
            .refresh(
                self.root.clone(),
                self.output.clone(),
                &self.db,
                0,
                feed::Scan::Incremental,
                |_, _| {},
            )
            .unwrap()
    }

    fn cached(&self) -> Option<Snapshot> {
        cached::read(&self.db, &self.root, &self.output).unwrap()
    }

    fn seed_v1(&self, old: &legacy::Original) {
        let db = decision_db(&self.db).unwrap();
        db.execute_batch("CREATE TABLE trend_preferences(scope TEXT PRIMARY KEY,schema_version INTEGER,revision INTEGER,contents BLOB);").unwrap();
        db.execute(
            "INSERT INTO trend_preferences VALUES(?1,1,7,?2)",
            params![
                cached::scope(&self.root, &self.output),
                serde_json::to_vec(old).unwrap()
            ],
        )
        .unwrap();
    }

    fn apply(&self, session: &TrendSession, base: &Snapshot, edit: Edit) -> Arc<Snapshot> {
        let EditResult::Applied(next) = session.edit(&self.db, base.revision, edit, false).unwrap()
        else {
            panic!("expected committed snapshot")
        };
        next
    }
}

fn vfr(snapshot: &Snapshot) -> &Sensor {
    snapshot
        .health
        .sensors
        .iter()
        .find(|s| s.label.contains("VFR"))
        .unwrap()
}

#[test]
fn preview_is_read_only_and_undo_survives_restart_without_replacing_audit() {
    let library = Library::new();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let sensor = vfr(&first);
    let point = &sensor.points[0];
    assert!(point.raw.is_some());
    let edit = Edit::Quality {
        sensor_id: sensor.id.clone(),
        flight_id: point.flight_id.clone(),
        decision: Decision::Exclude,
        reason: "Bench test".into(),
    };
    let db = decision_db(&library.db).unwrap();
    let entries = || {
        db.query_row("SELECT COUNT(*) FROM trend_audit_v2", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    let saved = std::fs::read(&library.db).unwrap();
    let EditResult::Preview(diff) = session
        .edit(&library.db, first.revision, edit.clone(), true)
        .unwrap()
    else {
        panic!("preview returned a snapshot")
    };
    assert!(diff.impacts.iter().all(|i| i.sensor_id == sensor.id));
    assert_eq!(entries(), 0);
    assert_eq!(std::fs::read(&library.db).unwrap(), saved);
    let edited = library.apply(&session, &first, edit.clone());
    assert_eq!(entries(), 1);
    assert_eq!(
        edited.settings.quality[&point.id].decision,
        Decision::Exclude
    );
    assert_eq!(vfr(&edited).points[0].raw, point.raw);
    assert!(session
        .edit(&library.db, first.revision, edit.clone(), false)
        .is_err());
    let display = library.cached().unwrap();
    assert_eq!(display.revision, 0);
    assert_eq!(display.settings, edited.settings);
    assert!(display.fleet.flights[0].interval.is_none());
    assert!(session.edit(&library.db, 0, edit, true).is_err());
    let restarted = TrendSession::default();
    let warm = library.scan(&restarted);
    assert_eq!(warm.fleet.read_count, 0);
    assert_eq!(warm.health, edited.health);
    let undo = Edit::Undo {
        change_id: edited.undo.as_ref().unwrap().id.clone(),
    };
    let restored = library.apply(&restarted, &warm, undo.clone());
    assert_eq!(restored.settings, first.settings);
    assert_eq!(restored.health, first.health);
    assert!(restarted
        .edit(&library.db, restored.revision, undo, false)
        .is_err());
    assert_eq!(entries(), 2);
    assert!(!library.output.exists());
}

#[test]
fn explain_replays_cached_measurements_and_undo_restores_the_drift_fit_after_restart() {
    let library = Library::new();
    for day in 1..=13 {
        let date = format!("2026-08-{day:02}");
        // Retain the original swings as RSSI for automatic flight detection.
        // Each day's VFR window is one point lower, with live variation.
        let csv = synthetic()
            .replace("2026-08-01", &date)
            .replace("Rx VFR(%)", "RSSI(dB)")
            .lines()
            .enumerate()
            .map(|(i, line)| match i {
                0 => format!("{line};Rx VFR(%)"),
                _ => format!("{line};{}", 97 - day + i % 4),
            })
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(library.root.join(format!("Swift-{date}.csv")), csv).unwrap();
    }
    let source = library.root.join("Swift-2026-08-13.csv");
    let original = std::fs::read(&source).unwrap();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let sensor = vfr(&first);
    let point = &sensor.points[12];
    let drift = first
        .health
        .findings
        .iter()
        .find(|f| f.sensor_id == sensor.id && f.kind == Kind::Drift)
        .unwrap();
    assert_eq!(
        drift.drift.as_ref().unwrap().indices,
        (1..13).collect::<Vec<_>>()
    );
    assert!(library.cached().unwrap().health.findings.contains(drift));
    let edit: Edit = serde_json::from_value(serde_json::json!({
        "kind": "quality", "sensorId": sensor.id, "flightId": point.flight_id,
        "decision": "explainable", "reason": "  Range test  "
    }))
    .unwrap();
    let EditResult::Preview(diff) = session
        .edit(&library.db, first.revision, edit.clone(), true)
        .unwrap()
    else {
        panic!("expected preview")
    };
    assert_eq!(diff.impacts.len(), 1);
    assert_eq!(diff.impacts[0].after_qualified, 12);
    assert!(library.cached().unwrap().settings.quality.is_empty());
    let edited = library.apply(&session, &first, edit.clone());
    assert!(Arc::ptr_eq(&edited.fleet, &first.fleet));
    assert!(session
        .edit(&library.db, first.revision, edit, true)
        .is_err());
    let display = library.cached().unwrap();
    assert_eq!(display.settings.quality[&point.id].reason, "Range test");
    let marked = &vfr(&display).points[12];
    assert!(marked.explained && !marked.qualified);
    assert_eq!(marked.id, point.id);
    assert_eq!(marked.raw, point.raw);
    assert_eq!(marked.sustained, point.sustained);
    assert!(display
        .health
        .findings
        .iter()
        .all(|f| f.kind != Kind::Drift));

    let restart = TrendSession::default();
    let warm = library.scan(&restart);
    assert_eq!(warm.fleet.read_count, 0);
    assert_eq!(warm.health, edited.health);
    let restored = library.apply(
        &restart,
        &warm,
        Edit::Undo {
            change_id: warm.undo.as_ref().unwrap().id.clone(),
        },
    );
    assert_eq!(restored.health, first.health);
    assert_eq!(restored.settings, first.settings);
    assert_eq!(std::fs::read(source).unwrap(), original);
    assert!(!library.output.exists());
}

#[test]
fn cache_is_scoped_versioned_and_repaired_only_by_reconciliation() {
    let library = Library::new();
    let session = TrendSession::default();
    let first = library.scan(&session);
    assert_eq!(first.fleet.read_count, 3);
    assert!(cached::read(&library.db, &library.root, &library.root)
        .unwrap()
        .is_none());
    assert!(cached::read(&library.db, &library.output, &library.output)
        .unwrap()
        .is_none());
    let db = decision_db(&library.db).unwrap();
    for mutation in [
        "display_version=3",
        "measurement_version=0",
        "preference_revision=0",
        "contents=x'00'",
    ] {
        db.execute(&format!("UPDATE trend_snapshots_v2 SET {mutation}"), [])
            .unwrap();
        assert!(library.cached().is_none());
        let repaired = library.scan(&session);
        assert_eq!(repaired.revision, first.revision);
        assert!(repaired.added.is_empty() && repaired.changes.is_empty());
        assert_eq!(repaired.fleet.read_count, 0);
        assert!(library.cached().is_some());
    }
}

#[test]
fn upgrades_preferences_but_never_raw_locks_and_keeps_rollback_edits_separate() {
    let library = Library::new();
    let db = decision_db(&library.db).unwrap();
    let seed = Library::new().scan(&TrendSession::default());
    let sensor = vfr(&seed);
    let flight = &sensor.points[0].flight_id;
    let mut old = legacy::Original::default();
    old.seen.insert(flight.clone(), sensor.aircraft.clone());
    old.preferences.rules.overrides.insert(
        sensor.id.clone(),
        Rule {
            enabled: false,
            limit: 12.,
        },
    );
    old.preferences
        .rules
        .defaults
        .get_mut(&Metric::ServoTemperature)
        .unwrap()
        .limit = 18.;
    old.preferences.rules.repeat = 5;
    old.preferences
        .omitted
        .insert(sensor.id.clone(), BTreeSet::from([flight.clone()]));
    old.preferences.periods.insert(
        sensor.id.clone(),
        vec![Period {
            aircraft: sensor.aircraft.clone(),
            label: sensor.label.clone(),
            unit: sensor.original_unit.clone(),
            metric: Some(Metric::Vfr),
            fixed: Some(12345.),
            reference: vec![flight.clone()],
            reviewed: Some("previous episode".into()),
            start: Some(flight.clone()),
            ..Default::default()
        }],
    );
    let bytes = serde_json::to_vec(&old).unwrap();
    library.seed_v1(&old);
    let session = TrendSession::default();
    let imported = library.scan(&session);
    assert!(!imported.added.contains(flight));
    assert_eq!(imported.settings.overrides[&sensor.id].absolute, Some(12.));
    assert_eq!(imported.settings.overrides[&sensor.id].enabled, Some(false));
    assert_eq!(
        imported.settings.overrides[&scope_id(None, Role::ServoTemperature)].absolute,
        Some(10.)
    );
    assert_eq!(
        imported.settings.quality[&sensor.points[0].id].decision,
        Decision::Exclude
    );
    assert!(!vfr(&imported).points[0].explained);
    assert_eq!(vfr(&imported).markers, [flight.clone()]);
    assert!(vfr(&imported).points.iter().all(|p| p.median.is_none()));
    assert!(vfr(&imported).rule.critical.is_none());
    assert_eq!(
        db.query_row("SELECT contents FROM trend_imports_v2", [], |r| r
            .get::<_, Vec<u8>>(0))
            .unwrap(),
        bytes
    );
    let edit = Edit::Configure {
        scope_id: sensor.id.clone(),
        patch: Patch {
            absolute: Some(0.),
            ..Default::default()
        },
    };
    let current = library.apply(&session, &imported, edit.clone());
    db.execute(
        "UPDATE trend_preferences SET revision=8,contents=?1",
        [serde_json::to_vec(&legacy::Original::default()).unwrap()],
    )
    .unwrap();
    for preview in [true, false] {
        assert!(session
            .edit(
                &library.db,
                current.revision,
                Edit::Undo {
                    change_id: current.undo.as_ref().unwrap().id.clone()
                },
                preview
            )
            .is_err());
    }
    let reconciled = library.scan(&session);
    assert_eq!(reconciled.settings, current.settings);
    assert!(reconciled.notices.iter().any(|n| n.contains("older app")));
    assert_eq!(
        db.query_row("SELECT revision FROM trend_preferences", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        8
    );
}

#[test]
fn sparse_resets_inherit_and_equipment_changes_require_later_known_flights() {
    let library = Library::new();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let s = vfr(&first);
    let sensor = |patch| Edit::Configure {
        scope_id: s.id.clone(),
        patch,
    };
    let range = |x| Patch {
        absolute: Some(x),
        ..Default::default()
    };
    let update = Edit::ConfigureMany {
        updates: vec![
            Update {
                scope_id: s.fleet_scope.clone(),
                patch: range(5.),
            },
            Update {
                scope_id: s.aircraft_scope.clone(),
                patch: range(6.),
            },
            Update {
                scope_id: s.id.clone(),
                patch: range(0.),
            },
        ],
    };
    let updated = library.apply(&session, &first, update);
    assert_eq!(vfr(&updated).rule.absolute, 0.);
    let reset = library.apply(
        &session,
        &updated,
        sensor(Patch {
            reset: vec!["absolute".into()],
            ..Default::default()
        }),
    );
    assert_eq!(vfr(&reset).rule.absolute, 6.);
    assert!(!reset.settings.overrides.contains_key(&s.id));
    let mark = |id: &str| Edit::Equipment {
        scope_id: s.group_scope.clone(),
        first_flight_id: id.into(),
        note: "Receiver".into(),
        proposal_id: None,
    };
    let changed = library.apply(&session, &reset, mark(&s.points[1].flight_id));
    assert_eq!(vfr(&changed).markers, [s.points[1].flight_id.clone()]);
    for edit in [
        mark("missing"),
        mark(&s.points[0].flight_id),
        mark(&s.points[1].flight_id),
        sensor(range(-1.)),
    ] {
        assert!(session
            .edit(&library.db, changed.revision, edit, true)
            .is_err());
    }
    let critical = Critical {
        enabled: true,
        threshold: 50.,
        direction: Direction::Below,
        seconds: 1.,
        unit: s.unit.clone(),
        hardware: "Receiver A".into(),
        period: s.points[1].flight_id.clone(),
        provenance: "manufacturer".into(),
        ..Default::default()
    };
    let limit = |c| {
        sensor(Patch {
            critical: Some(c),
            ..Default::default()
        })
    };
    assert!(session
        .edit(&library.db, changed.revision, limit(critical.clone()), true)
        .is_err());
    let documented = Critical {
        note: "Reference page 7".into(),
        ..critical
    };
    assert!(session
        .edit(
            &library.db,
            changed.revision,
            limit(Critical {
                period: "initial".into(),
                ..documented.clone()
            }),
            true
        )
        .is_err());
    let applied = library.apply(&session, &changed, limit(documented.clone()));
    assert_eq!(vfr(&applied).rule.critical, Some(documented.clone()));
    let replaced = library.apply(&session, &applied, mark(&s.points[2].flight_id));
    let replacement = Critical {
        threshold: 95.,
        hardware: "Receiver B".into(),
        period: s.points[2].flight_id.clone(),
        ..documented.clone()
    };
    let updated = library.apply(&session, &replaced, limit(replacement.clone()));
    let limits: Vec<_> = updated
        .fleet
        .flights
        .iter()
        .map(|flight| {
            updated
                .settings
                .effective_at(&s.aircraft, &s.id, s.role, s.group, &flight.display_start)
                .critical
        })
        .collect();
    assert_eq!(limits, [None, Some(documented), Some(replacement)]);
    let restarted = library.scan(&TrendSession::default());
    assert_eq!(restarted.health, updated.health);
}

#[test]
fn last_generation_check_rolls_back_all_writes_and_stale_process_cannot_publish() {
    let library = Library::new();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let mut db = decision_db(&library.db).unwrap();
    let scope = cached::scope(&library.root, &library.output);
    let (data, version, _) = cached::load(&db, &scope).unwrap();
    let edit = Edit::Attention {
        finding_id: vfr(&first).id.clone(),
        action: Action::Mute,
    };
    let (audit, _, _) = edits::prepare(
        &db,
        session.current.lock().unwrap().as_ref().unwrap(),
        edit.clone(),
        false,
    )
    .unwrap();
    let result = cached::publish(
        &mut db,
        &scope,
        version,
        &data,
        &first,
        Some(&audit),
        || Err(STALE.into()),
    );
    assert_eq!(result.unwrap_err(), STALE);
    assert_eq!(cached::load(&db, &scope).unwrap().1, version);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM trend_audit_v2", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    // A concurrent writer should only delay publication. Once it releases
    // its transaction, the second session can safely advance the revision.
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let writer_path = library.db.clone();
    let writer = std::thread::spawn(move || {
        let mut other = decision_db(&writer_path).unwrap();
        let tx = other
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        ready_tx.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(150));
        tx.commit().unwrap();
    });
    ready_rx.recv().unwrap();
    assert_eq!(
        cached::publish(&mut db, &scope, version, &data, &first, None, || Ok(())).unwrap(),
        version + 1
    );
    writer.join().unwrap();
    for preview in [true, false] {
        assert!(session
            .edit(&library.db, first.revision, edit.clone(), preview)
            .is_err());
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
        .health
        .sensors
        .iter()
        .find(|s| s.label.contains("VFR"))
        .unwrap()
        .points;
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
                .health
                .sensors
                .iter()
                .find(|s| s.label.contains("VFR"))
                .unwrap()
                .points,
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

#[test]
fn retired_attention_actions_are_only_accepted_in_audit_history() {
    let library = Library::new();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let sensor = vfr(&first);
    let muted = library.apply(
        &session,
        &first,
        Edit::Attention {
            finding_id: sensor.id.clone(),
            action: Action::Mute,
        },
    );
    let db = decision_db(&library.db).unwrap();
    let scope = cached::scope(&library.root, &library.output);
    let (mut data, version, _) = cached::load(&db, &scope).unwrap();
    let change = Change {
        id: "legacy".into(),
        label: "Attention settings".into(),
    };
    let edit = serde_json::json!({"kind":"attention","findingId":sensor.id,"action":"pause","expiry":null});
    assert!(serde_json::from_value::<Edit>(edit.clone()).is_err());
    let mut after = serde_json::to_value(&data.settings).unwrap();
    after["pauses"] = serde_json::json!([{"sensorId":sensor.id,"start":"2026","end":null}]);
    let audit = serde_json::json!({
        "change":change, "edit":edit, "affected":[sensor.aircraft],
        "before":data.settings, "after":after, "previous":data.undo
    });
    data.undo = Some(change.clone());
    data.settings = serde_json::from_value(after).unwrap();
    db.execute(
        "INSERT INTO trend_audit_v2 VALUES (?1,?2,?3,0,?4)",
        params![
            scope,
            change.id,
            version + 1,
            serde_json::to_vec(&audit).unwrap()
        ],
    )
    .unwrap();
    db.execute(
        "UPDATE trend_preferences_v2 SET revision=?1,contents=?2 WHERE scope=?3",
        params![version + 1, serde_json::to_vec(&data).unwrap(), scope],
    )
    .unwrap();
    let restarted = TrendSession::default();
    let warm = library.scan(&restarted);
    assert_eq!(warm.health, muted.health);
    let restored = library.apply(
        &restarted,
        &warm,
        Edit::Undo {
            change_id: change.id,
        },
    );
    assert_eq!(restored.settings, muted.settings);
    assert_eq!(
        restored.undo.as_ref().unwrap().id,
        muted.undo.as_ref().unwrap().id
    );
    let unmuted = library.apply(
        &restarted,
        &restored,
        Edit::Attention {
            finding_id: sensor.id.clone(),
            action: Action::Unmute,
        },
    );
    assert_eq!(unmuted.settings, first.settings);
}

#[test]
fn native_intents_check_scope_evidence_and_incomplete_aircraft() {
    let library = Library::new();
    let session = TrendSession::default();
    library.scan(&session);
    let mut current = session.current.lock().unwrap();
    let live = current.as_mut().unwrap();
    let db = decision_db(&library.db).unwrap();
    let snap = Arc::get_mut(&mut live.snapshot).unwrap();
    let fleet = Arc::get_mut(&mut snap.fleet).unwrap();
    let first = fleet.flights[0].clone();
    let latest = fleet.flights.last().unwrap().display_start.clone();
    fleet.conflicts.push(SourceConflict {
        id: "source".into(),
        aircraft: first.aircraft.clone(),
        options: vec![first.clone()],
        ..Default::default()
    });
    let sensor = vfr(snap).clone();
    let event = Finding {
        id: "event".into(),
        aircraft: sensor.aircraft.clone(),
        sensor_id: sensor.id.clone(),
        kind: Kind::Event,
        severity: Severity::Investigate,
        evidence: ["run A", "run B"]
            .map(|id| Evidence {
                id: id.into(),
                ..Default::default()
            })
            .to_vec(),
        ..Default::default()
    };
    snap.health.findings.push(event);
    snap.health.sensors.push(Sensor {
        id: "calc".into(),
        aircraft: first.aircraft.clone(),
        role: Role::Calculated,
        calculation: Some("average".into()),
        unit: "V".into(),
        ..Default::default()
    });
    let check = |edit| edits::prepare(&db, live, edit, false).map(|(audit, _, _)| audit.after);
    let attention = |action| Edit::Attention {
        finding_id: "event".into(),
        action,
    };
    let read = check(attention(Action::MarkRead)).unwrap();
    assert_eq!(
        read.attention["event"].read_through,
        Some(Severity::Investigate)
    );
    assert!(read.attention["event"].observed.contains("run B"));
    assert!(read.reviewed.is_empty());
    assert!(check(attention(Action::Mute)).is_err());
    let mute = Edit::Attention {
        finding_id: sensor.id.clone(),
        action: Action::Mute,
    };
    assert!(check(mute).unwrap().attention[&sensor.id].muted);
    let review = |id: &str| Edit::ReviewEvent {
        event_id: "event".into(),
        observed_evidence_ids: vec![id.into()],
    };
    assert!(check(review("invented")).is_err());
    let reviewed = check(review("run A")).unwrap();
    assert_eq!(reviewed.review_batches["run A"], "event");
    assert_eq!(reviewed.reviewed_through["run A"], latest);
    assert!(!reviewed.reviewed_through.contains_key("run B"));
    assert!(!reviewed.reviewed.contains("run B"));
    let mapping = |role| Edit::Assign {
        calculation_ids: vec!["calc".into()],
        group: Group::Pack,
        role,
        confirmed_meaning: "Pilot calculated".into(),
        defaults: None,
    };
    assert!(check(mapping(Role::CellVoltage)).is_err());
    assert!(check(mapping(Role::Calculated))
        .unwrap()
        .assignments
        .contains_key("calc"));
    let source = |id: &str| Edit::ResolveSource {
        conflict_id: "source".into(),
        flight_id: Some(id.into()),
    };
    assert!(check(source("unlisted")).is_err());
    assert_eq!(
        check(source(&first.id)).unwrap().sources["source"],
        first.id
    );
    let qualify = |decision| Edit::Qualify {
        aircraft_id: first.aircraft.clone(),
        flight_id: first.id.clone(),
        decision,
        reason: "Flight test".into(),
    };
    assert!(check(qualify(Decision::Exclude)).is_err());
    assert!(check(qualify(Decision::Explainable)).is_err());
    let quality = |id: &str| {
        serde_json::from_value::<Edit>(serde_json::json!({
            "kind": "quality", "sensorId": sensor.id, "flightId": id, "decision": "explainable"
        }))
        .unwrap()
    };
    assert!(check(quality("not a flight")).is_err());
    assert_eq!(
        check(quality(&sensor.points[0].flight_id)).unwrap().quality[&sensor.points[0].id].reason,
        ""
    );
    assert_eq!(
        check(qualify(Decision::Include)).unwrap().qualified[&first.id].decision,
        Decision::Include
    );
    Arc::get_mut(&mut live.snapshot).unwrap().settings = read;
    let (audit, _, _) = edits::prepare(&db, live, attention(Action::MarkUnread), false).unwrap();
    assert!(!audit.after.attention.contains_key("event"));
    let snap = Arc::get_mut(&mut live.snapshot).unwrap();
    Arc::get_mut(&mut snap.fleet)
        .unwrap()
        .incomplete
        .insert(first.aircraft.clone());
    assert!(edits::prepare(&db, live, review("run A"), false).is_err());
}

#[test]
fn aircraft_links_preview_overlaps_and_undo_restores_original_flights() {
    let library = Library::new();
    // Same interval, distinct bytes and original profile IDs.
    std::fs::write(
        library.root.join("Hawk-2026-08-01.csv"),
        synthetic().replace("Load(A)", "Draw(A)"),
    )
    .unwrap();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let link = Edit::LinkHistory {
        source_ids: vec!["Hawk".into()],
        canonical_id: "Swift".into(),
        resolution: "link".into(),
    };
    let EditResult::Preview(diff) = session
        .edit(&library.db, first.revision, link.clone(), true)
        .unwrap()
    else {
        panic!("preview expected")
    };
    assert!(diff.warnings.iter().any(|w| w.contains("overlapping")));
    let linked = library.apply(&session, &first, link);
    assert_eq!(linked.fleet.flights.len(), 2);
    assert_eq!(linked.fleet.original_flights.as_ref().unwrap().len(), 4);
    let conflict = &linked.fleet.conflicts[0];
    let choose = Edit::ResolveSource {
        conflict_id: conflict.id.clone(),
        flight_id: Some(conflict.options[0].id.clone()),
    };
    let chosen = library.apply(&session, &linked, choose);
    assert_eq!(chosen.fleet.flights.len(), 3);
    let undo = |s: &Snapshot| Edit::Undo {
        change_id: s.undo.as_ref().unwrap().id.clone(),
    };
    let reverted = library.apply(&session, &chosen, undo(&chosen));
    let restored = library.apply(&session, &reverted, undo(&reverted));
    assert_eq!(restored.health, first.health);
    assert_eq!(restored.settings, first.settings);
}

#[test]
fn upgrade_keeps_new_events_unread_even_on_a_known_flight() {
    let seed = Library::new();
    let library = Library::new();
    let mut recording = synthetic();
    for n in 80..90 {
        recording = recording.replace(&format!(";200;{n};35;"), &format!(";200;{};35;", n - 20));
    }
    for fixture in [&library, &seed] {
        std::fs::write(fixture.root.join("Swift-2026-08-01.csv"), &recording).unwrap();
    }
    let first = seed.scan(&TrendSession::default());
    let mut old = legacy::Original::default();
    let sensor = vfr(&first);
    let flight = &sensor.points[0].flight_id;
    old.seen.insert(flight.clone(), sensor.aircraft.clone());
    old.transitions.insert(Event {
        aircraft: sensor.aircraft.clone(),
        series_id: sensor.id.clone(),
        flight_id: flight.clone(),
        recovered: false,
    });
    library.seed_v1(&old);
    let session = TrendSession::default();
    let upgraded = library.scan(&session);
    let event = upgraded
        .health
        .findings
        .iter()
        .find(|f| f.kind == Kind::Event && &f.opened == flight)
        .unwrap();
    assert!(!event.read && upgraded.health.unread > 0);
    assert!(upgraded.settings.attention.is_empty());
    assert!(upgraded.changes.iter().any(|e| e.series_id == event.id));
    assert!(!upgraded.added.contains(flight));
    let next = library.scan(&session);
    assert!(next.changes.is_empty());
    assert_eq!(next.health, upgraded.health);

    // The legacy opening suppresses a matching trend change only.
    let mut replay = Health::default();
    replay.findings.push(Finding {
        id: "trend".into(),
        kind: Kind::Trend,
        sensor_id: sensor.id.clone(),
        aircraft: sensor.aircraft.clone(),
        opened: flight.clone(),
        recovered: Some(sensor.points[1].flight_id.clone()),
        ..Default::default()
    });
    let (_, mut changes) = Stored::default().reconcile(&upgraded.fleet, &replay);
    old.suppress_duplicates(&replay, &mut changes);
    assert_eq!(changes.len(), 1);
    assert!(changes[0].recovered);
}

#[cfg(windows)]
#[test]
fn locked_first_recording_defers_activation_until_the_upgrade_can_be_verified() {
    use std::os::windows::fs::OpenOptionsExt;
    let library = Library::new();
    let first = Library::new().scan(&TrendSession::default());
    let sensor = vfr(&first);
    let flight = &sensor.points[0].flight_id;
    let mut old = legacy::Original::default();
    old.seen.insert(flight.clone(), sensor.aircraft.clone());
    old.preferences
        .omitted
        .insert(sensor.id.clone(), BTreeSet::from([flight.clone()]));
    library.seed_v1(&old);
    let held = std::fs::OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(library.root.join("Swift-2026-08-01.csv"))
        .unwrap();
    let session = TrendSession::default();
    let pending = library.scan(&session);
    assert!(pending.fleet.incomplete.contains(&sensor.aircraft));
    assert_eq!(pending.revision, 0);
    assert!(pending.added.is_empty() && pending.changes.is_empty());
    let edit = Edit::Attention {
        finding_id: sensor.id.clone(),
        action: Action::Mute,
    };
    assert!(session
        .edit(&library.db, pending.revision, edit, false)
        .is_err());
    assert!(!session.retry_ready(Some(pending.revision)).unwrap());
    let db = decision_db(&library.db).unwrap();
    let scope = cached::scope(&library.root, &library.output);
    assert!(cached::load(&db, &scope).unwrap().2.is_some());
    assert!(library.cached().is_none());
    let imports = || {
        db.query_row("SELECT count(*) FROM trend_imports_v2", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert_eq!(imports(), 0);
    drop(held);
    assert!(session.retry_ready(Some(pending.revision)).unwrap());
    let activated = library.scan(&session);
    assert_ne!(activated.revision, 0);
    assert_eq!(imports(), 1);
    assert_eq!(
        activated.settings.quality[&sensor.points[0].id].decision,
        Decision::Exclude
    );
    assert!(!activated.added.contains(flight));
    assert!(cached::load(&db, &scope).unwrap().2.is_none());
    assert_eq!(library.scan(&session).settings, activated.settings);
    assert_eq!(imports(), 1);
}

#[test]
fn linked_calculations_keep_distinct_assignments_and_unlink_after_profiles_disappear() {
    let library = Library::new();
    let recorded = synthetic().replace("Load(A)", "Calculated load(A)");
    let source = library.root.join("Hawk-2026-08-04.csv");
    std::fs::write(&source, recorded.replace("2026-08-01", "2026-08-04")).unwrap();
    std::fs::write(library.root.join("Swift-2026-08-01.csv"), recorded).unwrap();
    let session = TrendSession::default();
    let first = library.scan(&session);
    let calc = |s: &Sensor| s.calculation.is_some() && s.label.contains("Calculated load");
    let id = first
        .health
        .sensors
        .iter()
        .find(|s| s.aircraft == "Hawk" && calc(s))
        .unwrap()
        .id
        .clone();
    let assigned = library.apply(
        &session,
        &first,
        Edit::Assign {
            calculation_ids: vec![id.clone()],
            group: Group::Propulsion,
            role: Role::Calculated,
            confirmed_meaning: "Average controller current".into(),
            defaults: Some(Patch {
                absolute: Some(2.),
                ..Default::default()
            }),
        },
    );
    let link = |target: &str, resolution: &str| Edit::LinkHistory {
        source_ids: vec!["Hawk".into()],
        canonical_id: target.into(),
        resolution: resolution.into(),
    };
    let EditResult::Preview(diff) = session
        .edit(&library.db, assigned.revision, link("Swift", "link"), true)
        .unwrap()
    else {
        panic!("expected preview")
    };
    assert!(diff
        .warnings
        .iter()
        .any(|w| w.contains("separate histories") && w.contains("Calculated load")));
    let linked = library.apply(&session, &assigned, link("Swift", "link"));
    let channels: Vec<_> = linked.health.sensors.iter().filter(|s| calc(s)).collect();
    assert_eq!(channels.len(), 2);
    assert!(channels.iter().all(|s| s.aircraft == "Swift"));
    assert!(channels.iter().any(|s| s.id == id && s.rule.absolute == 2.));
    assert!(channels.iter().any(|s| s.id != id && !s.rule.trend));
    let configured = library.apply(
        &session,
        &linked,
        Edit::Configure {
            scope_id: id.clone(),
            patch: Patch {
                absolute: Some(3.),
                ..Default::default()
            },
        },
    );
    assert_eq!(
        configured
            .health
            .sensors
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .rule
            .absolute,
        3.
    );
    std::fs::remove_file(&source).unwrap();
    let missing = library.scan(&session);
    assert!(!missing.fleet.aircraft.iter().any(|a| a == "Hawk"));
    assert!(session
        .edit(
            &library.db,
            missing.revision,
            link("other", "unlink"),
            false
        )
        .is_err());
    let unlinked = library.apply(&session, &missing, link("Swift", "unlink"));
    assert!(unlinked.settings.aliases.is_empty());
    let restored = library.apply(
        &session,
        &unlinked,
        Edit::Undo {
            change_id: unlinked.undo.as_ref().unwrap().id.clone(),
        },
    );
    assert_eq!(restored.settings.aliases["Hawk"], "Swift");
    for n in 1..=3 {
        std::fs::remove_file(library.root.join(format!("Swift-2026-08-{n:02}.csv"))).unwrap();
    }
    let empty = library.scan(&session);
    assert!(empty.fleet.aircraft.is_empty());
    assert!(library
        .apply(&session, &empty, link("Swift", "unlink"))
        .settings
        .aliases
        .is_empty());
}
