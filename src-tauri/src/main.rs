#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod display_units;
mod flight_archive;
mod flight_detection;
mod flight_logs;
mod gps;
#[cfg(windows)]
mod instance;
mod legacy;
mod library;
mod logbook;
mod models;
mod recording_batch;
mod recording_load;
mod site_aggregate;
mod site_data;
mod site_index;
mod sites;
mod telemetry;
mod voice_pack;
mod voice_synthesis;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::State;
use telemetry::{LogInfo, PlotData, Recording, SampleData};

#[derive(Default)]
struct Slot {
    generation: u64,
    open: HashMap<String, Arc<Recording>>,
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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceCheck {
    root: PathBuf,
    aircraft: String,
    digest: String,
    previous_log_id: Option<String>,
}

impl Session {
    fn release_primary(&self, id: &str) -> Result<(), String> {
        self.primary
            .lock()
            .map_err(|_| "Cannot access the open recording")?
            .open
            .remove(id);
        Ok(())
    }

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
            .get(id)
            .cloned()
            .ok_or_else(|| "This recording is no longer open".into())
    }

    // Reserve and publish a Library comparison with both locks in the same order.
    // Parsing runs without either lock, so the current chart stays usable on failure.
    fn chart_slots(&self) -> Result<(MutexGuard<'_, Slot>, MutexGuard<'_, Slot>), String> {
        let primary = self
            .primary
            .lock()
            .map_err(|_| "Cannot access the open recording")?;
        let compare = self
            .compare
            .lock()
            .map_err(|_| "Cannot access the comparison")?;
        Ok((primary, compare))
    }

    fn begin_comparison(&self) -> Result<(u64, u64), String> {
        let (mut primary, mut compare) = self.chart_slots()?;
        Ok((primary.reserve(), compare.reserve()))
    }

    fn publish_comparison(
        &self,
        request: (u64, u64),
        logs: Vec<(Recording, LogInfo)>,
    ) -> Result<Vec<LogInfo>, String> {
        let (mut primary, mut compare) = self.chart_slots()?;
        if request != (primary.generation, compare.generation) {
            return Err("A newer open request replaced this comparison".into());
        }
        primary.open.clear();
        compare.open.clear();
        let mut result = Vec::with_capacity(logs.len());
        for (index, (recording, info)) in logs.into_iter().enumerate() {
            let slot = if index == 0 {
                &mut primary
            } else {
                &mut compare
            };
            slot.open.insert(info.log_id.clone(), Arc::new(recording));
            result.push(info);
        }
        Ok(result)
    }
}

impl Slot {
    fn reserve(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    fn begin(slot: &Mutex<Self>) -> Result<u64, String> {
        let mut current = slot
            .lock()
            .map_err(|_| "Cannot access the open recording")?;
        Ok(current.reserve())
    }

    fn store(
        slot: &Mutex<Self>,
        request: u64,
        id: &str,
        recording: Recording,
    ) -> Result<(), String> {
        Self::store_retaining(slot, request, id, recording, None)
    }

    fn store_retaining(
        slot: &Mutex<Self>,
        request: u64,
        id: &str,
        recording: Recording,
        previous: Option<&str>,
    ) -> Result<(), String> {
        let mut current = slot
            .lock()
            .map_err(|_| "Cannot replace the open recording")?;
        if request != current.generation {
            return Err("A newer open request replaced this one".into());
        }
        // Trends validates the exact selection in the UI before releasing one of the two.
        current.open.retain(|key, _| Some(key.as_str()) == previous);
        current.open.insert(id.to_owned(), Arc::new(recording));
        Ok(())
    }
}

fn read_log(
    path: &Path,
    id: &str,
    check: Option<(&SourceCheck, &Path)>,
) -> Result<(Recording, LogInfo), String> {
    let name = path
        .file_name()
        .ok_or("Choose a telemetry file")?
        .to_string_lossy();
    let recording = if let Some((source, database)) = check {
        let bytes = flight_logs::history::checked_recording_bytes(
            database,
            &source.root,
            &source.aircraft,
            path,
            &source.digest,
        )?;
        Recording::parse(&telemetry::decode_text(&bytes))?
    } else {
        Recording::open(path)?
    };
    let info = recording.info(id, &name);
    Ok((recording, info))
}

#[tauri::command]
async fn open_log(
    path: PathBuf,
    role: Option<Role>,
    source_check: Option<SourceCheck>,
    app: tauri::AppHandle,
    state: State<'_, Session>,
) -> Result<LogInfo, String> {
    let role = role.unwrap_or_default();
    if source_check.is_some() && !matches!(role, Role::Primary) {
        return Err("A Trends source can only open as the primary recording.".into());
    }
    let slot = state.slot(role);
    let request = Slot::begin(slot)?;
    let id = match role {
        Role::Primary => format!("primary-{request}"),
        Role::Compare => format!("compare-{request}"),
    };
    let previous = source_check
        .as_ref()
        .and_then(|source| source.previous_log_id.clone());
    let (recording, info) = tauri::async_runtime::spawn_blocking(move || {
        if let Some(source) = source_check {
            let database = library::state::data_dir(&app)?.join("rusty-state.sqlite3");
            read_log(&path, &id, Some((&source, &database)))
        } else {
            read_log(&path, &id, None)
        }
    })
    .await
    .map_err(|error| format!("Log reader stopped: {error}"))??;
    Slot::store_retaining(slot, request, &info.log_id, recording, previous.as_deref())?;
    Ok(info)
}

#[tauri::command]
fn release_log(log_id: String, state: State<'_, Session>) -> Result<(), String> {
    state.release_primary(&log_id)
}

fn read_comparison(
    paths: &[PathBuf],
    (primary, compare): (u64, u64),
) -> Result<Vec<(Recording, LogInfo)>, String> {
    if paths.is_empty() || paths.iter().collect::<HashSet<_>>().len() != paths.len() {
        return Err("Choose one or more distinct recordings.".into());
    }
    // Parse sequentially to limit transient memory while opening many recordings.
    paths
        .iter()
        .enumerate()
        .map(|(index, path)| {
            let id = if index == 0 {
                format!("primary-{primary}")
            } else {
                format!("compare-{compare}-{index}")
            };
            read_log(path, &id, None)
                .map_err(|err| format!("Could not open {}. {err}", path.display()))
        })
        .collect()
}

#[tauri::command]
async fn open_log_set(
    paths: Vec<PathBuf>,
    state: State<'_, Session>,
) -> Result<Vec<LogInfo>, String> {
    let request = state.begin_comparison()?;
    let logs = tauri::async_runtime::spawn_blocking(move || read_comparison(&paths, request))
        .await
        .map_err(|error| format!("Comparison reader stopped: {error}"))??;
    state.publish_comparison(request, logs)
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

// The release test harness runs without a console. Capturing output alone
// can still open a terminal window for each Windows console child.
#[cfg(all(test, windows))]
fn hidden_test_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = std::process::Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(test)]
#[test]
fn trends_open_keeps_only_the_prior_primary_until_the_ui_commits_or_rolls_back() {
    let session = Session::default();
    let slot = &session.primary;
    let publish = |id: &str, previous: Option<&str>| {
        let log = Recording::parse("Time,Voltage(V)\n0,5\n1,4").unwrap();
        Slot::store_retaining(slot, Slot::begin(slot).unwrap(), id, log, previous).unwrap();
    };
    publish("primary-1", None);
    publish("primary-2", Some("primary-1"));
    publish("primary-3", Some("primary-1"));
    assert!(session.recording("primary-2").is_err());
    assert!(session.recording("primary-3").is_ok());
    session.release_primary("primary-3").unwrap();
    assert!(session.recording("primary-3").is_err());
    assert!(session.recording("primary-1").is_ok());
    publish("primary-4", Some("primary-1"));
    session.release_primary("primary-1").unwrap();
    session.release_primary("primary-2").unwrap();
    assert!(session.recording("primary-1").is_err());
    assert!(session.recording("primary-4").is_ok());
    publish("primary-5", None);
    assert!(session.recording("primary-4").is_err());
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

#[cfg(all(test, windows))]
#[test]
fn comparison_sets_publish_together_and_keep_independent_sources() {
    let directory = tempfile::tempdir().unwrap();
    let paths: Vec<_> = (0..5)
        .map(|index| {
            let folder = directory.path().join(index.to_string());
            std::fs::create_dir(&folder).unwrap();
            let path = folder.join("flight.csv");
            std::fs::write(&path, format!("Time,Voltage(V)\n0,{index}\n")).unwrap();
            path
        })
        .collect();
    let session = Session::default();
    let request = session.begin_comparison().unwrap();
    assert!(read_comparison(&[], request).is_err());
    assert!(read_comparison(&[paths[0].clone(), paths[0].clone()], request).is_err());
    let logs = read_comparison(&paths, request).unwrap();
    let infos = session.publish_comparison(request, logs).unwrap();
    assert_eq!(infos.len(), paths.len());
    for (index, info) in infos.iter().enumerate() {
        let recording = session.recording(&info.log_id).unwrap();
        assert_eq!(
            recording.sample(0, &[1]).unwrap().values,
            [Some(index as f64)]
        );
    }

    let bad = directory.path().join("broken.csv");
    std::fs::write(&bad, "Time,Value\n0,unknown\n").unwrap();
    let mut broken = paths.clone();
    broken.push(bad);
    let request = session.begin_comparison().unwrap();
    assert!(read_comparison(&broken, request)
        .err()
        .unwrap()
        .contains("broken.csv"));
    for info in &infos {
        assert!(session.recording(&info.log_id).is_ok());
    }

    let stale = read_comparison(&paths, request).unwrap();
    let replacement = Slot::begin(&session.compare).unwrap();
    let (log, _) = read_log(&paths[1], "compare-new", None).unwrap();
    Slot::store(&session.compare, replacement, "compare-new", log).unwrap();
    assert!(session.publish_comparison(request, stale).is_err());
    assert!(session.recording(&infos[0].log_id).is_ok());
    assert!(session.recording("compare-new").is_ok());
    for info in &infos[1..] {
        assert!(session.recording(&info.log_id).is_err());
    }
    // A solo Library open should clear comparisons only after the file loaded.
    let request = session.begin_comparison().unwrap();
    assert!(read_comparison(&broken[paths.len()..], request).is_err());
    assert!(session.recording("compare-new").is_ok());
    assert!(session.recording(&infos[0].log_id).is_ok());
    let request = session.begin_comparison().unwrap();
    let solo = read_comparison(&paths[1..2], request).unwrap();
    let next = session.publish_comparison(request, solo).unwrap();
    assert_eq!(next.len(), 1);
    assert!(session.recording("compare-new").is_err());
    assert!(session.recording(&next[0].log_id).is_ok());
}

fn main() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let (context, instance_label) = instance::configure(context);

    tauri::Builder::default()
        .setup(move |app| {
            #[cfg(windows)]
            instance::check_profile(app);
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
            let title = format!("{} v{version}", window.title);
            #[cfg(windows)]
            let title = title + &instance_label;
            let builder = tauri::WebviewWindowBuilder::from_config(app, window)?
                .title(title)
                .user_agent(&user_agent);

            // Also type-check this hook in Windows tests. Normal launches install no listener.
            #[cfg(any(target_os = "macos", test))]
            let builder = if std::env::args_os().any(|arg| arg == "--release-smoke") {
                use std::io::Write;
                use tauri::{webview::PageLoadEvent, Listener};

                let handle = app.handle().clone();
                app.once("release-smoke", move |event| {
                    println!("RLE_SMOKE={}", event.payload());
                    std::io::stdout().flush().expect("flush smoke receipt");
                    handle.exit(0);
                });
                builder.on_page_load(|window, page| {
                    let url = page.url();
                    if matches!(page.event(), PageLoadEvent::Finished)
                        && url.scheme() == "tauri"
                        && url.host_str() == Some("localhost")
                    {
                        window
                            .eval(include_str!("../../tools/release/mac-probe.js"))
                            .expect("start packaged smoke test");
                    }
                })
            } else {
                builder
            };
            builder.build()?;
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .manage(Arc::new(models::ModelSession::default()))
        .manage(models::discovery::HistorySession::default())
        .manage(Arc::new(flight_logs::FlightLogSession::default()))
        .manage(Arc::new(flight_logs::trends::TrendSession::default()))
        .manage(library::watch::LibraryWatch::default())
        .manage(Arc::new(sites::SiteSession::default()))
        .manage(Arc::new(voice_pack::VoiceSession::default()))
        .invoke_handler(tauri::generate_handler![
            open_log,
            release_log,
            open_log_set,
            map_diagnostics_enabled,
            plot_channels,
            inspect_sample,
            display_units::load_display_units,
            display_units::save_display_units,
            models::models_members,
            models::models_resume,
            models::models_open,
            models::models_compare,
            models::models_bytes,
            models::sensors::models_stage,
            models::sensors::models_delete_preview,
            models::sensors::models_save_copy,
            models::discovery::models_find,
            models::discovery::models_history,
            models::discovery::models_trace,
            models::library::models_library_load,
            models::library::models_library_scan,
            models::library::models_library_add_root,
            models::library::models_library_remove_root,
            models::library::models_library_set_pin,
            models::library::models_library_mark_opened,
            models::library::models_library_set_aircraft_link,
            models::library::models_fleet_diagnostics,
            models::library::models_standards_list,
            models::library::models_standards_save,
            models::library::models_standards_delete,
            models::library::models_standards_compare,
            models::library::models_export_text,
            gps::flight_map_track,
            library::scan_library,
            library::watch::poll_library_changes,
            library::analysis::library_recording_summaries,
            library::analysis::library_recording_preview,
            library::state::library_action,
            library::state::save_library_metrics,
            legacy::import_legacy,
            flight_logs::flight_log_catalog,
            flight_logs::history::flight_log_history,
            flight_logs::trends::session::trend_cached,
            flight_logs::trends::session::trend_refresh,
            flight_logs::trends::session::trend_edit,
            flight_logs::trends::session::trace::trend_trace,
            flight_logs::trends::session::trend_cancel,
            flight_logs::trends::session::trend_retry_ready,
            flight_logs::history::flight_log_trace,
            logbook::flight_history_export,
            flight_logs::flight_log_review,
            flight_logs::flight_log_cancel_review,
            flight_logs::flight_log_decide,
            flight_logs::flight_log_save,
            flight_logs::flight_log_save_selected,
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
        .run(context)
        .expect("RustyLogExplorer could not start");
}
