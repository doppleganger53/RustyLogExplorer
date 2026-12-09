#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod telemetry;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::State;
use telemetry::{LogInfo, PlotData, Recording, SampleData};

#[derive(Default)]
struct Session {
    sequence: AtomicU64,
    open: Mutex<Option<(String, Arc<Recording>)>>,
}

impl Session {
    fn recording(&self, id: &str) -> Result<Arc<Recording>, String> {
        self.open
            .lock()
            .map_err(|_| "Cannot access the open recording")?
            .as_ref()
            .filter(|(current, _)| current == id)
            .map(|(_, recording)| Arc::clone(recording))
            .ok_or_else(|| "This recording is no longer open".into())
    }
}

#[tauri::command]
async fn open_log(path: PathBuf, state: State<'_, Session>) -> Result<LogInfo, String> {
    let request = state.sequence.fetch_add(1, Ordering::Relaxed) + 1;
    let file_name = path
        .file_name()
        .ok_or("Choose a telemetry file")?
        .to_string_lossy()
        .into_owned();
    let recording = tauri::async_runtime::spawn_blocking(move || Recording::open(&path))
        .await
        .map_err(|error| format!("Log reader stopped: {error}"))??;
    let id = request.to_string();
    let info = recording.info(&id, &file_name);
    let mut current = state
        .open
        .lock()
        .map_err(|_| "Cannot replace the open recording")?;
    if request != state.sequence.load(Ordering::Relaxed) {
        return Err("A newer open request replaced this one".into());
    }
    *current = Some((id, Arc::new(recording)));
    Ok(info)
}

#[tauri::command]
async fn plot_channels(
    log_id: String,
    channel_ids: Vec<usize>,
    state: State<'_, Session>,
) -> Result<PlotData, String> {
    let recording = state.recording(&log_id)?;
    tauri::async_runtime::spawn_blocking(move || recording.plot(&channel_ids))
        .await
        .map_err(|error| format!("Plot preparation stopped: {error}"))?
}

#[tauri::command]
fn inspect_sample(
    log_id: String,
    source_row: usize,
    channel_ids: Vec<usize>,
    state: State<'_, Session>,
) -> Result<SampleData, String> {
    state.recording(&log_id)?.sample(source_row, &channel_ids)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .invoke_handler(tauri::generate_handler![
            open_log,
            plot_channels,
            inspect_sample
        ])
        .run(tauri::generate_context!())
        .expect("RustyLogExplorer could not start");
}
