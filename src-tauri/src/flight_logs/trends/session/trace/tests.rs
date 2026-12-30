use super::*;
use crate::flight_logs::{history::tests::synthetic, trends::feed::Scan};
use std::fs;

#[test]
fn reference_is_sustained_nearest_then_newest_and_in_the_same_period() {
    let sample = |id: &str, value: f64| Assessment {
        flight_id: id.into(),
        qualified: true,
        raw: Some(Window::default()),
        sustained: Some(Window {
            value,
            ..Default::default()
        }),
        ..Assessment::default()
    };
    let mut sensor = Sensor {
        points: vec![
            sample("old", 8.),
            sample("new", 12.),
            sample("selected", 10.),
            sample("other", 10.),
        ],
        ..Sensor::default()
    };
    sensor.points[3].period = "replacement".into();
    let mut point = sensor.points[2].clone();
    point.reference = vec![1, 0, 3, 2];
    assert!(closest(&sensor, &point).is_none());
    point.median = Some(10.);
    assert_eq!(closest(&sensor, &point).unwrap().flight_id, "new");
    sensor.points[1].qualified = false;
    assert_eq!(closest(&sensor, &point).unwrap().flight_id, "old");
    sensor.points[0].raw = None;
    assert!(closest(&sensor, &point).is_none());
}

#[test]
fn independent_intervals_retain_original_rows_gaps_and_verified_cell_sources() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let database = root.join("state.sqlite3");
    let path = root.join("Falcon-2026-08-01.csv");
    let csv = synthetic();
    let mut text = csv.lines().next().unwrap().to_owned() + ";Cell1(V);Cell2(mV)\n";
    for hour in ["09", "10"] {
        for line in csv.lines().skip(1) {
            text.push_str(&line.replace("T09:", &format!("T{hour}:")));
            text.push_str(";4;3800\n");
        }
    }
    fs::write(&path, &text).unwrap();
    let session = TrendSession::default();
    let view = session
        .refresh(
            root.into(),
            root.join("books"),
            &database,
            0,
            Scan::Full,
            |_, _| {},
        )
        .unwrap();
    assert!(snapshot(&session, 0).is_err());
    assert!(snapshot(&session, view.revision + 1).is_err());
    assert_eq!(view.fleet.flights.len(), 2);
    let sensor = |role| view.health.sensors.iter().find(|s| s.role == role).unwrap();
    let trace = |s: &Sensor, i: usize, anchor| {
        read_side(
            &database,
            root,
            &view.fleet.flights[i],
            s,
            &s.points[i],
            anchor,
        )
    };
    let vfr = sensor(Role::ReceiverVfr);
    let first = trace(vfr, 0, Anchor::Raw).unwrap();
    let second = trace(vfr, 1, Anchor::Sustained).unwrap();
    assert_eq!(first.path, second.path);
    assert!(first.end_source_row < second.start_source_row);
    assert_eq!(first.anchor_row, 40);
    assert!(first.window.is_none());
    assert_eq!(
        second.anchor_row,
        vfr.points[1].sustained.as_ref().unwrap().row
    );
    assert!(second.window.is_some());
    assert_eq!(first.series[0].channel_id, 5);
    assert_eq!(first.source_rows.len(), 141);
    assert_eq!(first.x[0], 0.);
    for row in [63, 64] {
        let index = first.source_rows.iter().position(|&r| r == row).unwrap();
        assert!(first.timestamps[index].is_none());
        assert!(first.series[0].values[index].is_none());
    }
    let spread = trace(sensor(Role::CellSpread), 0, Anchor::Raw).unwrap();
    assert_eq!(spread.contributors, [9, 10]);
    assert_eq!(
        trace(sensor(Role::WeakestCell), 0, Anchor::Raw)
            .unwrap()
            .target,
        10
    );
    let mut wrong = vfr.clone();
    wrong.original_unit = "V".into();
    assert!(trace(&wrong, 0, Anchor::Raw).is_err());
    let mut wrong = vfr.clone();
    wrong.points[0].raw.as_mut().unwrap().row += 1;
    assert!(trace(&wrong, 0, Anchor::Raw).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), text);
    fs::write(&path, text.replace(";123;", ";124;")).unwrap();
    assert!(trace(vfr, 1, Anchor::Raw)
        .err()
        .unwrap()
        .contains("Source changed"));
}
