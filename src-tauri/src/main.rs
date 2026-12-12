#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod flight_archive;
mod flight_detection;
mod flight_logs;
mod gps;
mod legacy;
mod library;
mod logbook;
mod models;
mod site_aggregate;
mod site_data;
mod site_index;
mod sites;
mod telemetry;
mod voice_pack;
mod voice_synthesis;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::State;
use telemetry::{LogInfo, PlotData, Recording, SampleData};

#[derive(Default)]
struct Slot {
    generation: u64,
    open: Option<(String, Arc<Recording>)>,
}

#[derive(Default)]
struct Session {
    primary: Mutex<Slot>,
    compare: Mutex<Slot>,
    preview: Mutex<Slot>,
}

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
enum Role {
    #[default]
    Primary,
    Compare,
}

impl Session {
    fn slot(&self, role: Role) -> &Mutex<Slot> {
        match role {
            Role::Primary => &self.primary,
            Role::Compare => &self.compare,
        }
    }

    fn recording(&self, id: &str) -> Result<Arc<Recording>, String> {
        let slot = if id.starts_with("preview-") {
            &self.preview
        } else if id.starts_with("compare-") {
            &self.compare
        } else {
            &self.primary
        };
        slot.lock()
            .map_err(|_| "Cannot access the open recording")?
            .open
            .as_ref()
            .filter(|(current, _)| current == id)
            .map(|(_, recording)| Arc::clone(recording))
            .ok_or_else(|| "This recording is no longer open".into())
    }
}

impl Slot {
    fn begin(slot: &Mutex<Self>) -> Result<u64, String> {
        let mut current = slot
            .lock()
            .map_err(|_| "Cannot access the open recording")?;
        current.generation += 1;
        Ok(current.generation)
    }

    fn store(
        slot: &Mutex<Self>,
        request: u64,
        id: &str,
        recording: Recording,
    ) -> Result<(), String> {
        let mut current = slot
            .lock()
            .map_err(|_| "Cannot replace the open recording")?;
        if request != current.generation {
            return Err("A newer open request replaced this one".into());
        }
        current.open = Some((id.to_owned(), Arc::new(recording)));
        Ok(())
    }
}

#[tauri::command]
async fn open_log(
    path: PathBuf,
    role: Option<Role>,
    state: State<'_, Session>,
) -> Result<LogInfo, String> {
    let role = role.unwrap_or_default();
    let slot = state.slot(role);
    let request = Slot::begin(slot)?;
    let file_name = path
        .file_name()
        .ok_or("Choose a telemetry file")?
        .to_string_lossy()
        .into_owned();
    let id = match role {
        Role::Primary => format!("primary-{request}"),
        Role::Compare => format!("compare-{request}"),
    };
    let (recording, info) = tauri::async_runtime::spawn_blocking(move || {
        let recording = Recording::open(&path)?;
        let info = recording.info(&id, &file_name);
        Ok::<_, String>((recording, info))
    })
    .await
    .map_err(|error| format!("Log reader stopped: {error}"))??;
    Slot::store(slot, request, &info.log_id, recording)?;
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

#[tauri::command]
fn map_diagnostics_enabled() -> bool {
    std::env::args_os().any(|arg| arg == "--map-diagnostics")
}

#[cfg(test)]
#[test]
fn a_late_preview_cannot_replace_the_selected_file_or_the_open_logs() {
    let session = Session::default();
    let log = || Recording::parse("Time,Voltage(V)\n0,5\n1,4").unwrap();
    for (slot, id) in [
        (&session.primary, "primary-1"),
        (&session.compare, "compare-1"),
    ] {
        Slot::store(slot, Slot::begin(slot).unwrap(), id, log()).unwrap();
    }
    let first = Slot::begin(&session.preview).unwrap();
    let second = Slot::begin(&session.preview).unwrap();
    Slot::store(&session.preview, second, "preview-2", log()).unwrap();
    assert!(Slot::store(&session.preview, first, "preview-1", log()).is_err());
    assert!(session.recording("preview-1").is_err());
    for id in ["preview-2", "primary-1", "compare-1"] {
        assert!(session.recording(id).is_ok());
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let window = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .expect("main window configuration");
            let version = &app.package_info().version;
            let user_agent = format!(
                "RustyLogExplorer/{version} (+https://github.com/doppleganger53/RustyLogExplorer)"
            );
            tauri::WebviewWindowBuilder::from_config(app, window)?
                .title(format!("{} v{version}", window.title))
                .user_agent(&user_agent)
                .build()?;
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .manage(Arc::new(models::ModelSession::default()))
        .manage(models::discovery::HistorySession::default())
        .manage(Arc::new(flight_logs::FlightLogSession::default()))
        .manage(Arc::new(sites::SiteSession::default()))
        .manage(Arc::new(voice_pack::VoiceSession::default()))
        .invoke_handler(tauri::generate_handler![
            open_log,
            map_diagnostics_enabled,
            plot_channels,
            inspect_sample,
            models::models_members,
            models::models_resume,
            models::models_open,
            models::models_compare,
            models::models_bytes,
            models::models_graph,
            models::sensors::models_stage,
            models::sensors::models_delete_preview,
            models::sensors::models_save_copy,
            models::discovery::models_find,
            models::discovery::models_history,
            models::discovery::models_trace,
            gps::flight_map_track,
            library::scan_library,
            library::analysis::library_recording_summaries,
            library::analysis::library_recording_preview,
            library::state::library_action,
            library::state::save_library_metrics,
            legacy::import_legacy,
            flight_logs::flight_log_catalog,
            flight_logs::flight_log_review,
            flight_logs::flight_log_cancel_review,
            flight_logs::flight_log_decide,
            flight_logs::flight_log_save,
            flight_logs::flight_log_archive,
            flight_logs::flight_log_read,
            flight_logs::flight_log_notes,
            flight_logs::flight_log_export,
            flight_logs::flight_log_settings,
            flight_logs::flight_log_save_settings,
            flight_logs::flight_log_sources,
            sites::site_index,
            sites::site_cancel_scan,
            sites::site_for_recording,
            sites::site_save,
            sites::site_combined,
            sites::site_history,
            sites::site_volume,
            sites::site_cancel_query,
            voice_pack::load_voice_csv,
            voice_pack::save_voice_csv,
            voice_pack::generate_voice_pack,
            voice_pack::cancel_voice_pack
        ])
        .run(tauri::generate_context!())
        .expect("RustyLogExplorer could not start");
}
