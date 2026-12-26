//! Before display snapshots, only accepted flight identities and measurements
//! survived a restart. Book numbers, gaps and decision counts need reconciliation.
use super::*;
use crate::flight_logs::{history::Measurements, trends::Flight};
use crate::telemetry::time::parse_timestamp;

pub(super) fn restore(
    db: &Connection,
    scope: &str,
    library: &str,
    stored: &Stored,
) -> rusqlite::Result<Option<Fleet>> {
    if stored.seen.is_empty() {
        return Ok(None);
    }
    // Multiple active copies of a recording share a single measurement row.
    let mut query = db.prepare(
        "SELECT aircraft, digest, intervals FROM trend_measurements
         WHERE scope=?1 AND version=?2 AND typeof(intervals)='blob'
           AND digest IN (SELECT digest FROM trend_files WHERE library=?3)",
    )?;
    let mut rows = query.query(params![scope, feed::MEASUREMENT_VERSION, library])?;
    let mut flights = BTreeMap::new();
    let mut aircraft = BTreeSet::new();
    let mut remaining = stored.seen.clone();
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        let digest: String = row.get(1)?;
        let bytes: Vec<u8> = row.get(2)?;
        let Ok(items) = serde_json::from_slice::<Measurements>(&bytes) else {
            continue;
        };
        for (candidate, interval) in items {
            let id = feed::flight_id(&candidate, &digest);
            if remaining.get(&id) != Some(&name) {
                continue;
            }
            if candidate.aircraft != name
                || interval.timing.start_timestamp.as_ref() != Some(&candidate.start)
                || interval.timing.end_timestamp.as_ref() != Some(&candidate.end)
            {
                return Ok(None);
            }
            let Some(start) = parse_timestamp(&candidate.start).and_then(|time| time.utc_nanos())
            else {
                return Ok(None);
            };
            remaining.remove(&id);
            aircraft.insert(name.clone());
            let flight = Flight {
                id,
                aircraft: candidate.aircraft,
                display_start: candidate.display_start,
                duration: candidate.duration,
                digest: digest.clone(),
                start_source_row: candidate.start_source_row,
                end_source_row: candidate.end_source_row,
                excluded_rows: interval.excluded_rows,
                interval: Some(interval),
                ..Flight::default()
            };
            if flights.insert((name.clone(), start), flight).is_some() {
                return Ok(None);
            }
        }
    }
    // A partial replay could produce a different alert or reference.
    Ok(remaining.is_empty().then(|| Fleet {
        aircraft: aircraft.into_iter().collect(),
        flights: flights.into_values().collect(),
        ..Fleet::default()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::flight_detection::MetricPolicy;
    use crate::flight_logs::history::{measure, tests::synthetic};

    fn fixture() -> (Connection, Stored) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE trend_files(library, relative, digest);
             CREATE TABLE trend_measurements(scope, aircraft, digest, version, policy, intervals);
             INSERT INTO trend_files VALUES ('lib','one','b'), ('lib','copy','b'),
                  ('lib','two','a'), ('lib','rejected','c'), ('other','two','a');",
        )
        .unwrap();
        let mut stored = Stored::default();
        for (digest, day) in [("a", "02"), ("b", "01"), ("c", "03")] {
            let text = synthetic().replace("2026-08-01", &format!("2026-08-{day}"));
            let items = measure(
                Path::new("legacy.csv"),
                "Falcon",
                &MetricPolicy::default(),
                text.as_bytes(),
                digest,
            )
            .unwrap();
            if digest != "c" {
                stored
                    .seen
                    .insert(feed::flight_id(&items[0].0, digest), "Falcon".into());
            }
            db.execute(
                "INSERT INTO trend_measurements VALUES ('scope','Falcon',?1,?2,'{}',?3)",
                params![
                    digest,
                    feed::MEASUREMENT_VERSION,
                    serde_json::to_vec(&items).unwrap()
                ],
            )
            .unwrap();
        }
        (db, stored)
    }

    #[test]
    fn restores_only_accepted_intervals_in_order_without_book_numbers() {
        let (db, stored) = fixture();
        let fleet = restore(&db, "scope", "lib", &stored).unwrap().unwrap();
        assert_eq!(fleet.aircraft, ["Falcon"]);
        assert_eq!(fleet.flights.len(), 2);
        assert_eq!(fleet.flights[0].digest, "b");
        assert_eq!(fleet.flights[1].digest, "a");
        assert!(fleet
            .flights
            .iter()
            .all(|f| f.number.is_none() && f.interval.is_some()));
    }

    #[test]
    fn rejects_other_scopes_incomplete_membership_and_corrupt_measurements() {
        let (db, stored) = fixture();
        assert!(restore(&db, "other", "lib", &stored).unwrap().is_none());
        assert!(restore(&db, "scope", "other", &stored).unwrap().is_none());
        db.execute(
            "UPDATE trend_measurements SET intervals=x'ff' WHERE digest='b'",
            [],
        )
        .unwrap();
        assert!(restore(&db, "scope", "lib", &stored).unwrap().is_none());
    }
}
