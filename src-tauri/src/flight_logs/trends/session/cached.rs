//! The preference, display and audit tables belong to v2. The previous
//! executable can still read and update its own tables after rollback.
use super::*;
use rusqlite::OpenFlags;

// Rebuild findings from cached measurements with the new queue and read fields.
const DISPLAY_VERSION: i64 = 4;

pub(super) fn scope(root: &Path, output: &Path) -> String {
    serde_json::to_string(&(root_key(root), root_key(output))).expect("string scope keys")
}

fn legacy_revision(db: &Connection, scope: &str) -> Result<i64, String> {
    let present: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='trend_preferences')",
        [], |row| row.get(0),
    ).map_err(|e| e.to_string())?;
    if !present {
        return Ok(0);
    }
    db.query_row(
        "SELECT revision FROM trend_preferences WHERE scope=?1",
        [scope],
        |r| r.get(0),
    )
    .optional()
    .map(|v| v.unwrap_or(0))
    .map_err(|e| e.to_string())
}

pub(super) fn load(
    db: &Connection,
    scope: &str,
) -> Result<(Stored, i64, Option<legacy::Original>), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS trend_preferences_v2 (
            scope TEXT PRIMARY KEY, schema_version INTEGER NOT NULL,
            revision INTEGER NOT NULL, contents BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS trend_snapshots_v2 (
            scope TEXT PRIMARY KEY, display_version INTEGER NOT NULL,
            measurement_version INTEGER NOT NULL, preference_revision INTEGER NOT NULL,
            contents BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS trend_audit_v2 (
            scope TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
            created INTEGER NOT NULL, contents BLOB NOT NULL, PRIMARY KEY(scope,id)
        );
        CREATE TABLE IF NOT EXISTS trend_imports_v2 (
            scope TEXT PRIMARY KEY, legacy_revision INTEGER NOT NULL, contents BLOB NOT NULL
        );",
    )
    .map_err(|e| e.to_string())?;
    let old = legacy_revision(db, scope)?;
    let saved: Option<(i32, i64, Vec<u8>)> = db
        .query_row(
            "SELECT schema_version,revision,contents FROM trend_preferences_v2 WHERE scope=?1",
            [scope],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((schema, version, bytes)) = saved {
        if schema != VERSION {
            return Err(
                "Trends settings use a different version. Update the app to continue.".into(),
            );
        }
        let mut data: Stored = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Could not read Trends settings: {e}"))?;
        if data.legacy_revision != old {
            let notice = "An older app changed its Trends history. Both versions are saved separately. Review your current settings before making changes.";
            if !data.notices.iter().any(|n| n == notice) {
                data.notices.push(notice.to_owned());
            }
            data.legacy_revision = old;
        }
        return Ok((data, version, None));
    }
    let mut data = Stored {
        legacy_revision: old,
        ..Default::default()
    };
    let migration = if old != 0 {
        let original = legacy::read(db, scope, old)?;
        data.seen = original.seen.clone();
        Some(original)
    } else {
        None
    };
    Ok((data, 0, migration))
}

pub(super) fn check_version(
    db: &Connection,
    scope: &str,
    version: i64,
    legacy: i64,
) -> Result<(), String> {
    let saved: Option<(i32, i64)> = db
        .query_row(
            "SELECT schema_version,revision FROM trend_preferences_v2 WHERE scope=?1",
            [scope],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if saved != (version != 0).then_some((VERSION, version))
        || legacy_revision(db, scope)? != legacy
    {
        return Err(STALE.into());
    }
    Ok(())
}

pub(super) fn inverse(db: &Connection, scope: &str, id: &str) -> Result<Audit, String> {
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT contents FROM trend_audit_v2 WHERE scope=?1 AND id=?2",
            params![scope, id],
            |row| row.get(0),
        )
        .map_err(|_| STALE.to_owned())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

pub(super) fn publish(
    db: &mut Connection,
    scope: &str,
    version: i64,
    data: &Stored,
    snapshot: &Snapshot,
    audit: Option<&Audit>,
    check: impl FnOnce() -> Result<(), String>,
) -> Result<i64, String> {
    let bytes = serde_json::to_vec(snapshot).map_err(|e| e.to_string())?;
    let prefs = serde_json::to_vec(data).map_err(|e| e.to_string())?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    // Guard both writers inside the same transaction as activation.
    check_version(&tx, scope, version, data.legacy_revision)?;
    if version == 0 && data.legacy_revision != 0 {
        tx.execute(
            "INSERT INTO trend_imports_v2
            SELECT scope,revision,contents FROM trend_preferences WHERE scope=?1",
            [scope],
        )
        .map_err(|e| e.to_string())?;
    }
    let next = version + 1;
    tx.execute(
        "INSERT OR REPLACE INTO trend_preferences_v2 VALUES (?1,?2,?3,?4)",
        params![scope, VERSION, next, prefs],
    )
    .map_err(|e| e.to_string())?;
    if let Some(row) = audit {
        tx.execute(
            "INSERT INTO trend_audit_v2 VALUES (?1,?2,?3,?4,?5)",
            params![
                scope,
                row.change.id,
                next,
                chrono::Utc::now().timestamp_millis(),
                serde_json::to_vec(row).map_err(|e| e.to_string())?
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "INSERT INTO trend_snapshots_v2 VALUES (?1,?2,?3,?4,?5)
         ON CONFLICT(scope) DO UPDATE SET
            display_version=excluded.display_version,
            measurement_version=excluded.measurement_version,
            preference_revision=excluded.preference_revision,
            contents=excluded.contents",
        params![
            scope,
            DISPLAY_VERSION,
            feed::MEASUREMENT_VERSION,
            next,
            bytes
        ],
    )
    .map_err(|e| e.to_string())?;
    check()?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(next)
}

pub(super) fn read(
    database: &Path,
    root: &Path,
    output: &Path,
) -> Result<Option<Snapshot>, String> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_millis(150))
        .map_err(|e| e.to_string())?;
    let key = scope(root, output);
    let row: Option<Vec<u8>> = db
        .query_row(
            "SELECT s.contents FROM trend_snapshots_v2 s JOIN trend_preferences_v2 p USING(scope)
         WHERE s.scope=?1 AND s.display_version=?2 AND s.measurement_version=?3
            AND s.preference_revision=p.revision AND p.schema_version=?4",
            params![key, DISPLAY_VERSION, feed::MEASUREMENT_VERSION, VERSION],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut result) = row.and_then(|bytes| serde_json::from_slice::<Snapshot>(&bytes).ok())
    else {
        return Ok(None);
    };
    if key != scope(&result.root, &result.output) {
        return Ok(None);
    }
    result.root = root.to_owned();
    result.output = output.to_owned();
    result.revision = 0;
    Ok(Some(result))
}
