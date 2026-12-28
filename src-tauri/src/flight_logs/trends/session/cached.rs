//! Last published inbox, for display only. A cached result never becomes
//! the editable session or the source for a Flight Logs save.
use super::*;
use rusqlite::OpenFlags;

// Bump when the serialized display or scoring semantics change.
const DISPLAY_VERSION: i64 = 1;

pub(super) fn scope(root: &Path, output: &Path) -> String {
    serde_json::to_string(&(root_key(root), root_key(output))).expect("string scope keys")
}

pub(super) fn publish(
    db: &mut Connection,
    scope: &str,
    version: i64,
    changed: Option<&Stored>,
    snapshot: &Snapshot,
) -> Result<i64, String> {
    publish_checked(db, scope, version, changed, snapshot, || Ok(()))
}

pub(super) fn publish_checked(
    db: &mut Connection,
    scope: &str,
    version: i64,
    changed: Option<&Stored>,
    snapshot: &Snapshot,
    check: impl FnOnce() -> Result<(), String>,
) -> Result<i64, String> {
    // Snapshot serialization intentionally omits the parsed intervals.
    let bytes = serde_json::to_vec(snapshot).map_err(|e| e.to_string())?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS trend_snapshots (
            scope TEXT PRIMARY KEY, display_version INTEGER NOT NULL,
            measurement_version INTEGER NOT NULL, preference_revision INTEGER NOT NULL,
            contents BLOB NOT NULL
        );",
    )
    .map_err(|e| e.to_string())?;
    let revision = match changed {
        Some(data) => save(&tx, scope, version, data)?,
        None => version,
    };
    // A second process may have committed a rule change during the scan.
    let written = tx
        .execute(
            "INSERT OR REPLACE INTO trend_snapshots
         SELECT scope, ?2, ?3, revision, ?4 FROM trend_preferences
         WHERE scope=?1 AND revision=?5 AND schema_version=?6",
            params![
                scope,
                DISPLAY_VERSION,
                feed::MEASUREMENT_VERSION,
                bytes,
                revision,
                VERSION
            ],
        )
        .map_err(|e| e.to_string())?;
    if written != 1 {
        return Err(STALE.into());
    }
    // Serialization and SQLite lock acquisition can outlive a cancelled request.
    check()?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(revision)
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
    let scope = scope(root, output);
    let has_snapshots: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='trend_snapshots')",
        [], |row| row.get(0),
    ).map_err(|e| e.to_string())?;
    if has_snapshots {
        let row = db
            .query_row(
                "SELECT s.contents, s.display_version=?2 AND s.measurement_version=?3
                AND s.preference_revision=p.revision AND p.schema_version=?4
             FROM trend_snapshots s LEFT JOIN trend_preferences p USING(scope) WHERE s.scope=?1",
                params![scope, DISPLAY_VERSION, feed::MEASUREMENT_VERSION, VERSION],
                |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Option<bool>>(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((bytes, valid)) = row {
            if valid != Some(true) {
                return Ok(None);
            }
            let Ok(mut result) = serde_json::from_slice::<Snapshot>(&bytes) else {
                return Ok(None);
            };
            if scope != self::scope(&result.root, &result.output)
                || validate(&result.rules).is_err()
            {
                return Ok(None);
            }
            result.root = root.to_owned();
            result.output = output.to_owned();
            result.revision = 0;
            return Ok(Some(result));
        }
    }

    // Upgrading a previously scanned library: use the accepted identities and
    // summaries already in SQLite while collecting the first reliable stamps.
    let (mut stored, _) = read_stored(&db, &scope)?;
    let Some(fleet) =
        legacy::restore(&db, &scope, &root_key(root), &stored).map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let series = score::evaluate(&fleet, &mut stored.preferences);
    Ok(Some(Snapshot {
        root: root.to_owned(),
        output: output.to_owned(),
        revision: 0,
        fleet: Arc::new(fleet),
        series,
        rules: stored.preferences.rules,
        factory: Rules::default(),
        omitted: stored.preferences.omitted,
        checked_at: 0,
        added: vec![],
        changes: vec![],
    }))
}
