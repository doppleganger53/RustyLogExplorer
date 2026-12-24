use super::*;
use crate::flight_logs::trends::{Flight, Metric, Status};
use crate::telemetry::Recording;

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
