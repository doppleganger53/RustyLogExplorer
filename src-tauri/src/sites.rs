use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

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
    make: impl FnOnce(&Site, &dyn Fn() -> bool) -> Result<Value, String> + Send + 'static,
) -> Result<Value, String> {
    let index_epoch = session.generation.load(Ordering::SeqCst);
    let ticket = session.slot(kind).generation.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = {
            let current = lock(&session.current)?;
            let current = current
                .as_ref()
                .filter(|c| c.revision == revision)
                .ok_or("The site index changed. Select the site again.")?;
            Arc::clone(&current.data)
        };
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
        site_aggregate::history,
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
