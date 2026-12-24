use std::collections::BTreeMap;
use std::error::Error;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use tauri::Manager;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Imported {
    sites: usize,
    decisions: usize,
    existing: usize,
}

fn has_table(source: &Connection, table: &str) -> rusqlite::Result<bool> {
    source.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get(0),
    )
}

fn site_columns(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut stmt = db.prepare("PRAGMA table_info(flying_sites)")?;
    let columns = stmt.query_map([], |row| row.get(1))?.collect();
    columns
}

// Call inside the caller's write transaction so old metadata and its replacement
// are committed together. The M2 schema used the Sloppy id as part of its primary key.
pub(crate) fn ensure_flying_sites(db: &Connection) -> rusqlite::Result<()> {
    let columns = site_columns(db)?;
    let old = !columns.is_empty() && !columns.iter().any(|c| c == "id");
    if old {
        db.execute_batch("ALTER TABLE flying_sites RENAME TO m2_flying_sites")?;
    }
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS flying_sites (
        id INTEGER PRIMARY KEY, library_root TEXT NOT NULL, legacy_id INTEGER,
        name TEXT NOT NULL, notes TEXT NOT NULL, active INTEGER NOT NULL,
        center_latitude REAL NOT NULL, center_longitude REAL NOT NULL,
        grid_latitude REAL, grid_longitude REAL, UNIQUE (library_root, legacy_id)
    )",
    )?;
    if old {
        let mut query = db.prepare("SELECT DISTINCT library_root FROM m2_flying_sites")?;
        for original in query.query_map([], |r| r.get::<_, String>(0))? {
            let original = original?;
            db.execute(
                "INSERT INTO flying_sites
                (library_root,legacy_id,name,notes,active,center_latitude,center_longitude)
                SELECT ?1,legacy_id,name,notes,active,center_latitude,center_longitude
                FROM m2_flying_sites WHERE library_root=?2",
                params![crate::site_data::root_key(Path::new(&original)), original],
            )?;
        }
        drop(query);
        db.execute_batch("DROP TABLE m2_flying_sites")?;
    }
    Ok(())
}

fn import_sites(
    source: &Connection,
    target: &Connection,
    counts: &mut Imported,
) -> rusqlite::Result<()> {
    let columns = site_columns(source)?;
    let origins = if ["grid_latitude", "grid_longitude"]
        .iter()
        .all(|col| columns.iter().any(|c| c == col))
    {
        "grid_latitude, grid_longitude"
    } else {
        "NULL, NULL"
    };
    let mut query = source.prepare(&format!("SELECT library_root,id,name,notes,active,
        center_latitude,center_longitude,{origins} FROM flying_sites WHERE name<>'' OR notes<>'' ORDER BY id"))?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let root = crate::site_data::root_key(Path::new(&row.get::<_, String>(0)?));
        let legacy_id: i64 = row.get(1)?;
        let (name, notes, active): (String, String, i64) = (row.get(2)?, row.get(3)?, row.get(4)?);
        let center = [row.get::<_, f64>(5)?, row.get(6)?];
        let grid_lat: Option<f64> = row.get(7)?;
        let grid_lon: Option<f64> = row.get(8)?;
        if target.execute(
            "UPDATE flying_sites SET grid_latitude=coalesce(grid_latitude,?3),
                grid_longitude=coalesce(grid_longitude,?4) WHERE library_root=?1 AND legacy_id=?2",
            params![root, legacy_id, grid_lat, grid_lon],
        )? > 0
        {
            counts.existing += 1;
            continue;
        }
        // A library may already have been scanned before the pilot chooses to import.
        let mut nearest = None;
        if active != 0 {
            let mut candidates = target.prepare(
                "SELECT id,center_latitude,center_longitude FROM flying_sites
                WHERE library_root=?1 AND active=1 AND legacy_id IS NULL ORDER BY id",
            )?;
            let mut candidates = candidates.query([&root])?;
            let mut limit = 2000.0;
            while let Some(candidate) = candidates.next()? {
                let distance =
                    crate::site_data::distance_m(center, [candidate.get(1)?, candidate.get(2)?]);
                if distance < limit {
                    limit = distance;
                    nearest = Some(candidate.get::<_, i64>(0)?);
                }
            }
        }
        if let Some(id) = nearest {
            target.execute("UPDATE flying_sites SET legacy_id=?2,
                name=CASE WHEN name='' THEN ?3 ELSE name END, notes=CASE WHEN notes='' THEN ?4 ELSE notes END,
                grid_latitude=coalesce(?5,grid_latitude), grid_longitude=coalesce(?6,grid_longitude)
                WHERE id=?1", params![id,legacy_id,name,notes,grid_lat,grid_lon])?;
        } else {
            target.execute("INSERT INTO flying_sites (library_root,legacy_id,name,notes,active,center_latitude,
                center_longitude,grid_latitude,grid_longitude) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![root,legacy_id,name,notes,active,center[0],center[1],grid_lat,grid_lon])?;
        }
        counts.sites += 1;
    }
    Ok(())
}

fn import(source_path: &Path, destination: &Path) -> Result<Imported, Box<dyn Error>> {
    if destination.exists() && source_path.canonicalize()? == destination.canonicalize()? {
        return Err("Choose the SloppyLogExplorer database as the source.".into());
    }
    let mut source = Connection::open_with_flags(source_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let snapshot = source.transaction()?;
    let sites_table = has_table(&snapshot, "flying_sites")?;
    let settings_table = has_table(&snapshot, "settings")?;
    if !sites_table && !(settings_table && has_table(&snapshot, "flights")?) {
        return Err("This file has no recognized SloppyLogExplorer tables.".into());
    }

    let mut target = Connection::open(destination)?;
    // Reserve the writer before schema inspection. A deferred read-to-write
    // upgrade can fail immediately while automatic library indexing is active.
    target.busy_timeout(std::time::Duration::from_secs(5))?;
    let tx = target.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    ensure_flying_sites(&tx)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS review_decisions (
            output_dir TEXT NOT NULL, candidate_id TEXT NOT NULL, decision TEXT NOT NULL,
            PRIMARY KEY (output_dir, candidate_id)
        );",
    )?;
    let mut imported = Imported::default();
    if sites_table {
        import_sites(&snapshot, &tx, &mut imported)?;
    }
    if settings_table {
        let text: Option<String> = snapshot
            .query_row(
                "SELECT value FROM settings WHERE key='flight_logs.candidate_decisions'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(text) = text {
            let decisions: BTreeMap<String, BTreeMap<String, String>> =
                serde_json::from_str(&text)?;
            let mut insert = tx.prepare(
                "INSERT INTO review_decisions VALUES (?1,?2,?3)
                 ON CONFLICT (output_dir, candidate_id) DO NOTHING",
            )?;
            for (dir, candidates) in decisions {
                for (id, decision) in candidates {
                    if !matches!(decision.as_str(), "accept" | "reject") {
                        return Err(
                            format!("Unrecognized saved review decision '{decision}'.").into()
                        );
                    }
                    let added = insert.execute(params![dir, id, decision])?;
                    imported.decisions += added;
                    imported.existing += 1 - added;
                }
            }
        }
    }
    tx.commit()?;
    Ok(imported)
}

#[tauri::command]
pub(crate) async fn import_legacy(
    path: PathBuf,
    app: tauri::AppHandle,
) -> Result<Imported, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        import(&path, &dir.join("rusty-state.sqlite3")).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Database import stopped: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrades_m2_site_records_and_matches_import_to_an_existing_native_site() {
        let mut target = Connection::open_in_memory().unwrap();
        let tx = target.transaction().unwrap();
        tx.execute_batch("CREATE TABLE flying_sites(library_root TEXT,legacy_id INTEGER,name TEXT,notes TEXT,
            active INTEGER,center_latitude REAL,center_longitude REAL,PRIMARY KEY(library_root,legacy_id));
            INSERT INTO flying_sites VALUES ('SyntheticRoot',9,'Old field','Saved in M2',0,0.3,3.1);").unwrap();
        ensure_flying_sites(&tx).unwrap();
        let root = crate::site_data::root_key(Path::new("SyntheticRoot"));
        tx.execute("INSERT INTO flying_sites(library_root,name,notes,active,center_latitude,center_longitude)
            VALUES (?1,'Pilot edit','',1,4,5)", [&root]).unwrap();
        let native_id = tx.last_insert_rowid();
        let source = Connection::open_in_memory().unwrap();
        source.execute_batch("CREATE TABLE flying_sites(library_root,id,name,notes,active,
            center_latitude,center_longitude,grid_latitude,grid_longitude);
            INSERT INTO flying_sites VALUES ('SyntheticRoot',10,'Imported field','Legacy note',1,4,5,4.0001,5.0001);
            INSERT INTO flying_sites VALUES ('SyntheticRoot',9,'Old field','Saved in M2',0,0.3,3.1,0.29,3.09);").unwrap();
        let mut counts = Imported::default();
        import_sites(&source, &tx, &mut counts).unwrap();
        assert_eq!((counts.sites, counts.existing), (1, 1));
        let row: (i64, String, String, f64) = tx
            .query_row(
                "SELECT id,name,notes,grid_latitude FROM flying_sites
            WHERE library_root=?1 AND legacy_id=10",
                [&root],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (native_id, "Pilot edit".into(), "Legacy note".into(), 4.0001)
        );
        let old_anchor: f64 = tx
            .query_row(
                "SELECT grid_latitude FROM flying_sites WHERE legacy_id=9",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old_anchor, 0.29);
        tx.commit().unwrap();
    }

    #[test]
    fn imports_only_selected_data_atomically_and_preserves_existing_decisions() {
        let dir = std::env::temp_dir().join(format!("rusty-import-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("source.sqlite3");
        let dest = dir.join("rusty.sqlite3");
        let db = Connection::open(&source).unwrap();
        db.execute_batch(
            "CREATE TABLE flying_sites(library_root,id,name,notes,active,center_latitude,center_longitude);
             INSERT INTO flying_sites VALUES ('Library',1,'Field','Line one',0,1.25,2.5),
                                            ('Library',2,'','',1,1.1,2.2);
             CREATE TABLE settings(key,value);
             INSERT INTO settings VALUES ('flight_logs.candidate_decisions','broken json');
             CREATE TABLE batteries(id);"
        ).unwrap();
        assert!(import(&source, &dest).is_err());
        assert!(!has_table(&Connection::open(&dest).unwrap(), "flying_sites").unwrap());
        db.execute(
            "UPDATE settings SET value=?1",
            [r#"{"Review":{"id-one":"accept","id-two":"reject"}}"#],
        )
        .unwrap();
        drop(db);
        let before = std::fs::read(&source).unwrap();
        let counts = import(&source, &dest).unwrap();
        assert_eq!((counts.sites, counts.decisions, counts.existing), (1, 2, 0));
        let db = Connection::open(&dest).unwrap();
        assert!(!has_table(&db, "batteries").unwrap());
        let site: (String, String, i64, f64) = db
            .query_row(
                "SELECT name,notes,active,center_latitude FROM flying_sites",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(site, ("Field".into(), "Line one".into(), 0, 1.25));
        db.execute(
            "UPDATE review_decisions SET decision='reject' WHERE candidate_id='id-one'",
            [],
        )
        .unwrap();
        let counts = import(&source, &dest).unwrap();
        assert_eq!((counts.sites, counts.decisions, counts.existing), (0, 0, 3));
        let kept: String = db.query_row("SELECT decision FROM review_decisions WHERE output_dir='Review' AND candidate_id='id-one'", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, "reject");
        assert_eq!(std::fs::read(&source).unwrap(), before);
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
