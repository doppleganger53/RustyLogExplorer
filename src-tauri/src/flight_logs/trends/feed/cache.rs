use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};

use super::{predicates, Measurements, Settings, MEASUREMENT_VERSION};
use crate::flight_detection::MetricPolicy;

pub(super) fn prepare(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS trend_files (
            library TEXT NOT NULL, relative TEXT NOT NULL, digest TEXT NOT NULL,
            PRIMARY KEY(library, relative)
        );
        CREATE TABLE IF NOT EXISTS trend_file_stamps (
            library TEXT NOT NULL, relative TEXT NOT NULL, digest TEXT NOT NULL, stamp TEXT NOT NULL,
            PRIMARY KEY(library, relative)
        );
        CREATE TABLE IF NOT EXISTS trend_measurements_v2 (
            scope TEXT NOT NULL, aircraft TEXT NOT NULL, digest TEXT NOT NULL,
            version INTEGER NOT NULL, policy TEXT NOT NULL, predicates TEXT NOT NULL,
            intervals BLOB NOT NULL,
            PRIMARY KEY(scope, aircraft, digest)
        );",
    )
    .map_err(|error| error.to_string())
}

#[derive(Clone, Default, PartialEq)]
pub(super) struct Entry {
    pub digest: String,
    pub stamp: Option<String>,
}

pub(super) type Files = BTreeMap<String, Entry>;

pub(super) fn inventory(db: &Connection, library: &str) -> rusqlite::Result<Files> {
    // Older builds can still write trend_files. Never pair their new digest
    // with a stamp obtained from a different recording.
    let mut query = db.prepare(
        "SELECT relative,digest,CASE WHEN typeof(stamp)='text' THEN stamp END FROM trend_files
         LEFT JOIN trend_file_stamps USING(library,relative,digest) WHERE library=?1",
    )?;
    let rows = query.query_map([library], |row| {
        Ok((
            row.get(0)?,
            Entry {
                digest: row.get(1)?,
                stamp: row.get(2)?,
            },
        ))
    })?;
    rows.collect()
}

// Called under the Library lease after verifying archive membership. Library
// normally checks size and mtime, which a replacement can preserve.
pub(super) fn publish(
    db: &mut Connection,
    library: &str,
    scope: &str,
    previous: &Files,
    current: &Files,
) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let catalog: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_catalog')",
        [],
        |row| row.get(0),
    )?;
    for (path, entry) in current {
        if previous.get(path) == Some(entry) {
            continue;
        }
        if catalog
            && previous
                .get(path)
                .is_some_and(|old| old.digest != entry.digest)
        {
            tx.execute(
                "UPDATE library_catalog SET summary=NULL WHERE library=?1 AND relative=?2",
                params![library, path],
            )?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO trend_files(library,relative,digest) VALUES(?1,?2,?3)",
            params![library, path, entry.digest],
        )?;
        if let Some(stamp) = &entry.stamp {
            tx.execute(
                "INSERT OR REPLACE INTO trend_file_stamps(library,relative,digest,stamp) VALUES(?1,?2,?3,?4)",
                params![library, path, entry.digest, stamp],
            )?;
        } else {
            tx.execute(
                "DELETE FROM trend_file_stamps WHERE library=?1 AND relative=?2",
                params![library, path],
            )?;
        }
    }
    for path in previous.keys().filter(|path| !current.contains_key(*path)) {
        tx.execute(
            "DELETE FROM trend_files WHERE library=?1 AND relative=?2",
            params![library, path],
        )?;
        tx.execute(
            "DELETE FROM trend_file_stamps WHERE library=?1 AND relative=?2",
            params![library, path],
        )?;
    }
    tx.execute(
        "DELETE FROM trend_measurements_v2 WHERE scope=?1
         AND digest NOT IN (SELECT digest FROM trend_files WHERE library=?2)",
        params![scope, library],
    )?;
    tx.commit()
}

#[derive(serde::Serialize, serde::Deserialize)]
struct InvalidRecording {
    error: String,
}

pub(super) struct Summary {
    pub digest: String,
    pub flights: Result<Measurements, String>,
    pub reused: bool,
}

pub(super) struct Analysis<'a> {
    pub db: &'a Connection,
    pub scope: &'a str,
    pub aircraft: &'a str,
    pub policy: &'a MetricPolicy,
    pub policy_json: String,
    pub settings: &'a Settings,
}

impl Analysis<'_> {
    pub fn cached(&self, digest: &str) -> Result<Option<Summary>, String> {
        let data: Option<(Vec<u8>, String)> = self
            .db
            .prepare_cached(
                "SELECT intervals,predicates FROM trend_measurements_v2 WHERE scope=?1 AND aircraft=?2
             AND digest=?3 AND version=?4 AND policy=?5 AND typeof(intervals)='blob'
             AND typeof(predicates)='text'",
            )
            .and_then(|mut query| {
                query
                    .query_row(
                        params![
                            self.scope,
                            self.aircraft,
                            digest,
                            MEASUREMENT_VERSION,
                            self.policy_json
                        ],
                        |row| Ok((row.get(0)?,row.get(1)?)),
                    )
                    .optional()
            })
            .map_err(|error| error.to_string())?;
        let Some((data, fingerprint)) = data else {
            return Ok(None);
        };
        let flights = if let Ok(flights) = serde_json::from_slice::<Measurements>(&data) {
            if flights.iter().any(|(candidate, interval, _)| {
                candidate.aircraft != self.aircraft
                    || interval.timing.start_timestamp.as_ref() != Some(&candidate.start)
                    || interval.timing.end_timestamp.as_ref() != Some(&candidate.end)
            }) || fingerprint != predicates::fingerprint(self.aircraft, &flights, self.settings)
            {
                return Ok(None);
            }
            Ok(flights)
        } else if let Ok(invalid) = serde_json::from_slice::<InvalidRecording>(&data) {
            Err(invalid.error)
        } else {
            return Ok(None);
        };
        Ok(Some(Summary {
            digest: digest.to_owned(),
            flights,
            reused: true,
        }))
    }

    pub fn save(
        &self,
        digest: String,
        mut flights: Result<Measurements, String>,
    ) -> Result<Summary, String> {
        // Only errors from analysis of stable bytes are cacheable, never
        // file access or database failures.
        let mut fingerprint = String::new();
        let data = match &mut flights {
            Ok(items) => {
                fingerprint = predicates::fingerprint(self.aircraft, items, self.settings);
                for (candidate, _, _) in items.iter_mut() {
                    candidate.metrics.clear();
                    candidate.path.clear();
                }
                serde_json::to_vec(items)
            }
            Err(error) => serde_json::to_vec(&InvalidRecording {
                error: error.clone(),
            }),
        }
        .map_err(|error| error.to_string())?;
        self.db.execute(
            "INSERT OR REPLACE INTO trend_measurements_v2(scope, aircraft, digest, version, policy, predicates, intervals)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![self.scope, self.aircraft, digest, MEASUREMENT_VERSION, self.policy_json, fingerprint, data],
        )
        .map_err(|error| error.to_string())?;
        Ok(Summary {
            digest,
            flights,
            reused: false,
        })
    }
}
