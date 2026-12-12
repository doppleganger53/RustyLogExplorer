use super::background;
use ethos_model::fleet::{self, FleetIndex, FleetSearchReport, SportFilter};
use ethos_model::timeline::{BackupHistory, BackupModel, Timeline, TimelineSnapshot};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::State;

#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct Search {
    physical_id: String,
    application_id: String,
    module: String,
    band: String,
    routing: String,
    sub_id: String,
}

impl Search {
    fn filter(&self) -> ethos_model::Result<SportFilter> {
        fn optional<T>(
            text: &str,
            parse: impl FnOnce(&str) -> ethos_model::Result<T>,
        ) -> ethos_model::Result<Option<T>> {
            (!text.trim().is_empty()).then(|| parse(text)).transpose()
        }

        let filter = SportFilter {
            physical_id: optional(&self.physical_id, fleet::parse_physical_id)?,
            application_id: optional(&self.application_id, fleet::parse_application_id)?,
            module: optional(&self.module, |s| fleet::parse_decimal_u8(s, "Module"))?,
            band: optional(&self.band, |s| fleet::parse_decimal_u8(s, "Band"))?,
            routing: optional(&self.routing, fleet::parse_routing)?,
            sub_id: optional(&self.sub_id, |s| fleet::parse_decimal_u8(s, "Sub-ID"))?,
        };
        filter.validate()?;
        Ok(filter)
    }
}

#[tauri::command]
pub(crate) async fn models_find(path: PathBuf, query: Search) -> Result<FleetSearchReport, String> {
    let filter = query.filter().map_err(|e| e.to_string())?;
    background(move || {
        FleetIndex::scan(&path)
            .and_then(|index| index.find(&filter))
            .map_err(|e| e.to_string())
    })
    .await
}

// Keep the same index while the user confirms ambiguous matches. A new scan
// may change the meaning of both snapshot and model indices.
#[derive(Default)]
pub(crate) struct HistorySession(Mutex<(u64, Option<Arc<BackupHistory>>)>);

#[derive(Serialize)]
pub(crate) struct BackupIndex {
    revision: u64,
    backups: Vec<Backup>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
struct Backup {
    label: String,
    models: Vec<String>,
}

impl HistorySession {
    fn set(&self, history: BackupHistory) -> Result<u64, String> {
        let mut current = self.0.lock().map_err(|_| "Cannot update backup history.")?;
        current.0 += 1;
        current.1 = Some(Arc::new(history));
        Ok(current.0)
    }

    fn get(&self, revision: u64) -> Result<Arc<BackupHistory>, String> {
        let current = self.0.lock().map_err(|_| "Cannot read backup history.")?;
        current
            .1
            .as_ref()
            .filter(|_| current.0 == revision)
            .cloned()
            .ok_or_else(|| "Backup history changed. Choose the backups folder again.".into())
    }
}

fn scan_history(path: &Path) -> Result<(BackupHistory, Vec<Backup>), String> {
    let history = BackupHistory::scan(path).map_err(|e| e.to_string())?;
    let backups = history
        .snapshots
        .iter()
        .map(|snapshot| {
            let directory = snapshot
                .directory
                .strip_prefix(path)
                .unwrap_or(&snapshot.directory);
            Backup {
                label: if directory.as_os_str().is_empty() {
                    snapshot.date.clone()
                } else {
                    format!("{} · {}", snapshot.date, directory.display())
                },
                models: snapshot
                    .models
                    .iter()
                    .map(|model| {
                        let file = model
                            .archive_member
                            .clone()
                            .unwrap_or_else(|| model.label_under(&snapshot.directory));
                        format!("{} · {file}", model.name)
                    })
                    .collect(),
            }
        })
        .collect();
    Ok((history, backups))
}

#[tauri::command]
pub(crate) async fn models_history(
    path: PathBuf,
    state: State<'_, HistorySession>,
) -> Result<BackupIndex, String> {
    let (history, backups) = background(move || scan_history(&path)).await?;
    Ok(BackupIndex {
        backups,
        warnings: history.warnings.clone(),
        revision: state.set(history)?,
    })
}

// Do not send every field of every diff to the webview. Opening a pair
// uses the same read-only comparison as two individually selected files.
#[derive(Serialize)]
pub(crate) struct Trace {
    snapshots: Vec<TimelineSnapshot>,
    changes: Vec<Pair>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
struct Pair {
    earlier: BackupModel,
    later: BackupModel,
    earlier_date: String,
    later_date: String,
    count: usize,
    hidden_runtime: usize,
}

impl From<Timeline> for Trace {
    fn from(timeline: Timeline) -> Self {
        Self {
            snapshots: timeline.snapshots,
            changes: timeline
                .changes
                .into_iter()
                .map(|change| Pair {
                    earlier: change.earlier,
                    later: change.later,
                    earlier_date: change.earlier_date,
                    later_date: change.later_date,
                    count: change.differences.len(),
                    hidden_runtime: change.hidden_runtime,
                })
                .collect(),
            warnings: timeline.warnings,
        }
    }
}

#[tauri::command]
pub(crate) async fn models_trace(
    revision: u64,
    snapshot: usize,
    model: usize,
    selections: Vec<(usize, usize)>,
    include_runtime: bool,
    state: State<'_, HistorySession>,
) -> Result<Trace, String> {
    let history = state.get(revision)?;
    background(move || {
        history
            .trace_from(
                snapshot,
                model,
                &selections.into_iter().collect(),
                include_runtime,
            )
            .map(Trace::from)
            .map_err(|e| e.to_string())
    })
    .await
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs;

    const BEFORE: &[u8] = include_bytes!("../../../fixtures/models/throttle-before.bin");
    const AFTER: &[u8] = include_bytes!("../../../fixtures/models/throttle-after.bin");

    #[test]
    fn validates_fleet_filters_and_separates_unreadable_members() {
        for invalid in [
            r#"{}"#,
            r#"{"physical_id":"1C"}"#,
            r#"{"application_id":"6803","module":"256"}"#,
        ] {
            assert!(serde_json::from_str::<Search>(invalid)
                .unwrap()
                .filter()
                .is_err());
        }
        let search: Search =
            serde_json::from_str(r#"{"physical_id":"03","application_id":"6803","sub_id":"2"}"#)
                .unwrap();
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::create_dir_all(root.join("radio/models")).unwrap();
        fs::write(root.join("radio/models/previous.bin"), BEFORE).unwrap();
        fs::write(root.join("current.bin"), AFTER).unwrap();
        fs::write(root.join("bad.bin"), b"invalid model").unwrap();
        let report = FleetIndex::scan(root)
            .unwrap()
            .find(&search.filter().unwrap())
            .unwrap();
        assert_eq!(report.matched_slot_count(), 1);
        assert_eq!(report.unaffected.len(), 1);
        assert_eq!(report.unreadable.len(), 1);
        // The UI uses flattened model metadata and numeric (not hex text) IDs.
        let payload = serde_json::to_value(report).unwrap();
        let entry = &payload["matched"][0];
        assert_eq!(entry["name"], "Bench");
        assert_eq!(entry["editable"], true);
        assert_eq!(entry["matches"][0]["slot"], 2);
        assert_eq!(entry["matches"][0]["application_id"], 0x6803);
        assert_eq!(entry["matches"][0]["sub_id"], 2);
        assert_eq!(payload["unreadable"][0]["kind"], "unreadable");
    }

    #[test]
    fn trace_requires_confirmation_and_rejects_stale_selections() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let first = root.join("2026-01-01/radio/models");
        let last = root.join("2026-01-02/radio/models");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&last).unwrap();
        fs::write(first.join("plane.bin"), BEFORE).unwrap();
        fs::write(last.join("one.bin"), AFTER).unwrap();
        fs::write(last.join("two.bin"), AFTER).unwrap();
        let state = HistorySession::default();
        let (scan, backups) = scan_history(root).unwrap();
        assert_eq!(backups.len(), 2);
        assert!(backups[0].models[0].ends_with("plane.bin"));
        assert!(backups[1].models[1].ends_with("two.bin"));
        let revision = state.set(scan).unwrap();
        let history = state.get(revision).unwrap();
        let trace = Trace::from(
            history
                .trace_from(0, 0, &Default::default(), false)
                .unwrap(),
        );
        assert!(trace.changes.is_empty());
        let payload = serde_json::to_value(trace).unwrap();
        let ambiguous = &payload["snapshots"][1];
        assert_eq!(ambiguous["status"], "ambiguous");
        assert_eq!(ambiguous["snapshot_index"], 1);
        assert_eq!(ambiguous["candidates"][1]["model_index"], 1);
        let trace = Trace::from(history.trace_from(0, 0, &[(1, 1)].into(), false).unwrap());
        assert_eq!(trace.changes.len(), 1);
        assert_eq!(trace.changes[0].later.path, last.join("two.bin"));
        let payload = serde_json::to_value(trace).unwrap();
        let pair = &payload["changes"][0];
        assert_eq!(pair["count"], 4);
        assert_eq!(pair["earlier_date"], "2026-01-01");
        assert_eq!(pair["later_date"], "2026-01-02");
        assert_eq!(pair["later"]["name"], "Bench");
        state.set(BackupHistory::scan(root).unwrap()).unwrap();
        assert!(state.get(revision).is_err());
        assert_eq!(fs::read(last.join("two.bin")).unwrap(), AFTER);
    }
}
