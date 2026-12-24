use std::collections::BTreeMap;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

use crate::flight_detection::{sha256, MetricPolicy};
use crate::flight_logs::history::{measure, Measurements};

// Bump when the detector, row alignment, or telemetry validation changes.
const VERSION: i64 = 1;

pub(super) fn prepare(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS trend_files (
            library TEXT NOT NULL, relative TEXT NOT NULL, digest TEXT NOT NULL,
            PRIMARY KEY(library, relative)
        );
        CREATE TABLE IF NOT EXISTS trend_measurements (
            scope TEXT NOT NULL, aircraft TEXT NOT NULL, digest TEXT NOT NULL,
            version INTEGER NOT NULL, policy TEXT NOT NULL, intervals BLOB NOT NULL,
            PRIMARY KEY(scope, aircraft, digest)
        );",
    )
    .map_err(|error| error.to_string())
}

pub(super) type Files = BTreeMap<String, String>;

pub(super) fn inventory(db: &Connection, library: &str) -> rusqlite::Result<Files> {
    let mut query = db.prepare("SELECT relative,digest FROM trend_files WHERE library=?1")?;
    let rows = query.query_map([library], |row| Ok((row.get(0)?, row.get(1)?)))?;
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
    for (path, digest) in current {
        if previous.get(path) == Some(digest) {
            continue;
        }
        if catalog && previous.contains_key(path) {
            tx.execute(
                "UPDATE library_catalog SET summary=NULL WHERE library=?1 AND relative=?2",
                params![library, path],
            )?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO trend_files(library,relative,digest) VALUES(?1,?2,?3)",
            params![library, path, digest],
        )?;
    }
    for path in previous.keys().filter(|path| !current.contains_key(*path)) {
        tx.execute(
            "DELETE FROM trend_files WHERE library=?1 AND relative=?2",
            params![library, path],
        )?;
    }
    tx.execute(
        "DELETE FROM trend_measurements WHERE scope=?1
         AND digest NOT IN (SELECT digest FROM trend_files WHERE library=?2)",
        params![scope, library],
    )?;
    tx.commit()
}

pub(super) struct Summary {
    pub digest: String,
    pub flights: Measurements,
    pub reused: bool,
}

pub(super) fn load(
    db: &Connection,
    scope: &str,
    aircraft: &str,
    policy: &MetricPolicy,
    path: &Path,
    bytes: &[u8],
) -> Result<Summary, String> {
    // Rehash even if the file size and modification timestamp were preserved.
    // A copy in another directory can share the same interval summaries.
    let digest = sha256(bytes);
    let settings = serde_json::to_string(policy).map_err(|error| error.to_string())?;
    let cached: Option<Vec<u8>> = db
        .query_row(
            "SELECT intervals FROM trend_measurements WHERE scope=?1 AND aircraft=?2
             AND digest=?3 AND version=?4 AND policy=?5",
            params![scope, aircraft, digest, VERSION, settings],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if let Some(mut flights) =
        cached.and_then(|data| serde_json::from_slice::<Measurements>(&data).ok())
    {
        for (candidate, _) in &mut flights {
            candidate.path = path.to_owned();
        }
        return Ok(Summary {
            digest,
            flights,
            reused: true,
        });
    }
    let mut flights = measure(path, aircraft, policy, bytes, &digest)?;
    // Candidate metrics are formatted for logbook columns. The interval has
    // all validated sensor extrema and their actual sample rows.
    for (candidate, _) in &mut flights {
        candidate.metrics.clear();
        candidate.path.clear();
    }
    let data = serde_json::to_vec(&flights).map_err(|error| error.to_string())?;
    db.execute(
        "INSERT OR REPLACE INTO trend_measurements(scope, aircraft, digest, version, policy, intervals)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![scope, aircraft, digest, VERSION, settings, data],
    )
    .map_err(|error| error.to_string())?;
    for (candidate, _) in &mut flights {
        candidate.path = path.to_owned();
    }
    Ok(Summary {
        digest,
        flights,
        reused: false,
    })
}
