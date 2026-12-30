use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

use serde_json::Value;
use tauri::{Manager, State};

use crate::site_aggregate::{self, CombinedQuery};
use crate::site_index::{self, IndexSnapshot, Site};

struct OpenIndex {
    revision: String,
    root: PathBuf,
    data: Arc<IndexSnapshot>,
}

#[derive(Default)]
struct QuerySlot {
    generation: AtomicU64,
    last: Mutex<Option<(String, Value)>>,
}

#[derive(Default)]
pub(crate) struct SiteSession {
    generation: AtomicU64,
    scan_gate: Mutex<()>,
    query_gate: RwLock<()>,
    current: Mutex<Option<OpenIndex>>,
    combined: QuerySlot,
    history: QuerySlot,
    volume: QuerySlot,
}

fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>, String> {
    mutex
        .lock()
        .map_err(|_| "Cannot access the site index.".into())
}

fn database(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("rusty-state.sqlite3"))
}

#[tauri::command]
pub(crate) async fn site_index(
    path: PathBuf,
    retry_errors: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, Arc<SiteSession>>,
) -> Result<Value, String> {
    let session = Arc::clone(&state);
    let request = session.generation.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let _gate = lock(&session.scan_gate)?;
        let cancelled = || session.generation.load(Ordering::SeqCst) != request;
        if cancelled() {
            return Err("Site scan was cancelled.".into());
        }
        let snapshot = site_index::scan(
            &path,
            &database(&app)?,
            retry_errors.unwrap_or(false),
            &cancelled,
        )?;
        let revision = request.to_string();
        let mut payload = serde_json::to_value(&snapshot).map_err(|e| e.to_string())?;
        payload["revision"] = Value::String(revision.clone());
        let mut current = lock(&session.current)?;
        if cancelled() {
            return Err("Site scan was cancelled.".into());
        }
        *current = Some(OpenIndex {
            revision,
            root: path,
            data: Arc::new(snapshot),
        });
        for slot in [&session.combined, &session.history, &session.volume] {
            *lock(&slot.last)? = None;
        }
        Ok(payload)
    })
    .await
    .map_err(|e| format!("Site scan stopped: {e}"))?
}

#[tauri::command]
pub(crate) fn site_cancel_scan(state: State<'_, Arc<SiteSession>>) {
    state.generation.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub(crate) async fn site_for_recording(
    revision: String,
    path: PathBuf,
    state: State<'_, Arc<SiteSession>>,
) -> Result<Option<i64>, String> {
    let (root, data) = {
        let current = lock(&state.current)?;
        let Some(index) = current.as_ref().filter(|index| index.revision == revision) else {
            return Ok(None);
        };
        (index.root.clone(), Arc::clone(&index.data))
    };
    tauri::async_runtime::spawn_blocking(move || site_index::recording_site(&data, &root, &path))
        .await
        .map_err(|error| format!("Could not locate the recording's site: {error}"))
}

#[tauri::command]
pub(crate) async fn site_save(
    revision: String,
    site_id: i64,
    name: String,
    notes: String,
    app: tauri::AppHandle,
    state: State<'_, Arc<SiteSession>>,
) -> Result<(), String> {
    let session = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let _gate = lock(&session.scan_gate)?;
        let mut current = lock(&session.current)?;
        let current = current
            .as_mut()
            .filter(|c| c.revision == revision)
            .ok_or("The site index changed. Select the site again.")?;
        let index = current
            .data
            .sites
            .iter()
            .position(|s| s.id == site_id)
            .ok_or("Unknown site")?;
        let name = name.trim().to_owned();
        let notes = notes.trim().to_owned();
        site_index::save(&database(&app)?, &current.root, site_id, &name, &notes)?;
        let site = &mut Arc::make_mut(&mut current.data).sites[index];
        site.name = name;
        site.notes = notes;
        Ok(())
    })
    .await
    .map_err(|e| format!("Site update stopped: {e}"))?
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum QueryKind {
    Combined,
    History,
    Volume,
}

impl SiteSession {
    // A membership change must retire outstanding work before it can make
    // files inactive. Hold the scan gate until the new membership commits.
    pub(crate) fn invalidate_library(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let gate = lock(&self.scan_gate)?;
        *lock(&self.current)? = None;
        for slot in [&self.combined, &self.history, &self.volume] {
            slot.generation.fetch_add(1, Ordering::SeqCst);
        }
        // Drain any query already reading a record from the old snapshot.
        let _drained = self
            .query_gate
            .write()
            .map_err(|_| "Cannot retire site queries.")?;
        for slot in [&self.combined, &self.history, &self.volume] {
            *lock(&slot.last)? = None;
        }
        Ok(gate)
    }

    fn slot(&self, kind: QueryKind) -> &QuerySlot {
        match kind {
            QueryKind::Combined => &self.combined,
            QueryKind::History => &self.history,
            QueryKind::Volume => &self.volume,
        }
    }
}

#[tauri::command]
pub(crate) fn site_cancel_query(kind: QueryKind, state: State<'_, Arc<SiteSession>>) {
    state.slot(kind).generation.fetch_add(1, Ordering::SeqCst);
}

async fn run_query(
    session: Arc<SiteSession>,
    revision: String,
    site_id: i64,
    kind: QueryKind,
    parameters: Value,
    make: impl FnOnce(&Site, &(dyn Fn() -> bool + Sync)) -> Result<Value, String> + Send + 'static,
) -> Result<Value, String> {
    let index_epoch = session.generation.load(Ordering::SeqCst);
    let ticket = session.slot(kind).generation.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let _reading = session
            .query_gate
            .read()
            .map_err(|_| "Cannot access site records.")?;
        let snapshot = {
            let current = lock(&session.current)?;
            let current = current
                .as_ref()
                .filter(|c| c.revision == revision)
                .ok_or("The site index changed. Select the site again.")?;
            Arc::clone(&current.data)
        };
        snapshot.check_membership()?;
        let site = snapshot
            .sites
            .iter()
            .find(|s| s.id == site_id)
            .ok_or("Unknown site")?;
        let slot = session.slot(kind);
        let cancelled = || {
            session.generation.load(Ordering::SeqCst) != index_epoch
                || slot.generation.load(Ordering::SeqCst) != ticket
        };
        if cancelled() {
            return Err("Site query was cancelled.".into());
        }
        let key = serde_json::json!([revision, site_id, parameters]).to_string();
        if let Some((stored, data)) = lock(&slot.last)?.as_ref() {
            if stored == &key {
                let mut payload = data.clone();
                payload["cacheHit"] = Value::Bool(true);
                return Ok(payload);
            }
        }
        let mut payload = make(site, &cancelled)?;
        snapshot.check_membership()?;
        let mut cache = lock(&slot.last)?;
        if cancelled() {
            return Err("Site query was cancelled.".into());
        }
        payload["cacheHit"] = Value::Bool(false);
        *cache = Some((key, payload.clone()));
        Ok(payload)
    })
    .await
    .map_err(|e| format!("Site query stopped: {e}"))?
}

#[tauri::command]
pub(crate) async fn site_combined(
    revision: String,
    site_id: i64,
    query: CombinedQuery,
    state: State<'_, Arc<SiteSession>>,
) -> Result<Value, String> {
    let params = serde_json::to_value(&query).map_err(|e| e.to_string())?;
    run_query(
        Arc::clone(&state),
        revision,
        site_id,
        QueryKind::Combined,
        params,
        move |site, cancelled| site_aggregate::combined(site, &query, cancelled),
    )
    .await
}

#[tauri::command]
pub(crate) async fn site_history(
    revision: String,
    site_id: i64,
    state: State<'_, Arc<SiteSession>>,
) -> Result<Value, String> {
    run_query(
        Arc::clone(&state),
        revision,
        site_id,
        QueryKind::History,
        Value::Null,
        |site, cancelled| site_aggregate::history(site, cancelled),
    )
    .await
}

#[tauri::command]
pub(crate) async fn site_volume(
    revision: String,
    site_id: i64,
    ids: Vec<usize>,
    channel: String,
    edge: u32,
    height_source: String,
    state: State<'_, Arc<SiteSession>>,
) -> Result<Value, String> {
    let params = serde_json::json!([ids, channel, edge, height_source]);
    run_query(
        Arc::clone(&state),
        revision,
        site_id,
        QueryKind::Volume,
        params,
        move |site, cancelled| {
            site_aggregate::volume(site, &ids, &channel, edge, &height_source, cancelled)
        },
    )
    .await
}

#[cfg(test)]
#[test]
fn another_process_archiving_a_log_retires_cached_and_uncached_site_queries() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().join("library");
    let db = folder.path().join("state.sqlite3");
    for (model, latitude) in [("One", 39), ("Two", 41)] {
        let dir = root.join(model);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("same.csv"), format!(
            "Date,Time,GPS Lat,GPS Lon,VFR(%)\n2026-04-01,12:00:01,{latitude},-75,90\n2026-04-01,12:00:02,{latitude},-75,80\n"
        )).unwrap();
    }
    let data = Arc::new(site_index::scan(&root, &db, false, &|| false).unwrap());
    let path = root.join("One/same.csv");
    let site_id = site_index::recording_site(&data, &root, &path).unwrap();
    let session = Arc::new(SiteSession::default());
    *session.current.lock().unwrap() = Some(OpenIndex {
        revision: "1".into(),
        root: root.clone(),
        data: data.clone(),
    });
    let query = |parameter, must_skip: bool| {
        tauri::async_runtime::block_on(run_query(
            session.clone(),
            "1".into(),
            site_id,
            QueryKind::History,
            parameter,
            move |_, _| {
                assert!(
                    !must_skip,
                    "stale queries must fail before reading any recording"
                );
                Ok(serde_json::json!({}))
            },
        ))
    };
    assert!(query(Value::Null, false).is_ok());
    let other = rusqlite::Connection::open(&db).unwrap();
    other
        .execute_batch(
            "CREATE TABLE library_aircraft(library TEXT,model TEXT,archived INTEGER);
         CREATE TABLE library_recordings(library TEXT,relative TEXT,membership INTEGER);",
        )
        .unwrap();
    other
        .execute(
            "INSERT INTO library_recordings VALUES (?1,?2,1)",
            rusqlite::params![
                crate::site_data::root_key(&root),
                crate::site_data::path_key(std::path::Path::new("One/same.csv"))
            ],
        )
        .unwrap();
    for key in [Value::Null, Value::Bool(true)] {
        let error = query(key, true).unwrap_err();
        assert!(error.contains("archive membership changed"), "{error}");
    }
    assert_eq!(site_index::recording_site(&data, &root, &path), None);
    let fresh = site_index::scan(&root, &db, false, &|| false).unwrap();
    assert_eq!(site_index::recording_site(&fresh, &root, &path), None);
    assert!(site_index::recording_site(&fresh, &root, &root.join("Two/same.csv")).is_some());
}
