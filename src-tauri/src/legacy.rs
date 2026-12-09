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
    let tx = target.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS flying_sites (
            library_root TEXT NOT NULL, legacy_id INTEGER NOT NULL,
            name TEXT NOT NULL, notes TEXT NOT NULL, active INTEGER NOT NULL,
            center_latitude REAL NOT NULL, center_longitude REAL NOT NULL,
            PRIMARY KEY (library_root, legacy_id)
        );
        CREATE TABLE IF NOT EXISTS review_decisions (
            output_dir TEXT NOT NULL, candidate_id TEXT NOT NULL, decision TEXT NOT NULL,
            PRIMARY KEY (output_dir, candidate_id)
        );",
    )?;
    let mut imported = Imported::default();
    if sites_table {
        let mut query = snapshot.prepare(
            "SELECT library_root, id, name, notes, active, center_latitude, center_longitude
             FROM flying_sites WHERE name <> '' OR notes <> ''",
        )?;
        let mut rows = query.query([])?;
        let mut insert = tx.prepare(
            "INSERT INTO flying_sites VALUES (?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT (library_root, legacy_id) DO NOTHING",
        )?;
        while let Some(row) = rows.next()? {
            let added = insert.execute(params![
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, f64>(5)?,
                row.get::<_, f64>(6)?
            ])?;
            imported.sites += added;
            imported.existing += 1 - added;
        }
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
