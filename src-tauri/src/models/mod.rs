//! In-memory ETHOS documents. Model operations never replace either recording slot.
pub mod diagnostics;
pub mod discovery;
pub mod library;
pub mod sensors;
pub mod standards;

use ethos_model::{
    compare, open_zip_model, zip_model_members, Difference, GraphFormat, Model, PhysicalControl,
    PhysicalSource, SignalGraph,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::State;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct ModelSource {
    pub path: PathBuf,
    pub member: Option<String>,
}

impl ModelSource {
    fn load(&self) -> Result<Model, String> {
        if let Some(member) = &self.member {
            return open_zip_model(&self.path, member).map_err(|e| e.to_string());
        }
        Model::open(&self.path).map_err(|e| e.to_string())
    }
}

#[derive(Default)]
pub(crate) struct ModelSession(Mutex<Option<Workspace>>);

struct Workspace {
    source: ModelSource,
    original: Model,
    current: Model,
    earlier: Option<(ModelSource, Model)>,
    editable: bool,
    revision: u64,
}

impl ModelSession {
    fn lock(&self) -> Result<MutexGuard<'_, Option<Workspace>>, String> {
        self.0.lock().map_err(|_| "Cannot access the model.".into())
    }

    fn get(&self, revision: u64) -> Result<MutexGuard<'_, Option<Workspace>>, String> {
        let slot = self.lock()?;
        if slot.as_ref().map(|doc| doc.revision) != Some(revision) {
            return Err("The model changed. Check the current selection and try again.".into());
        }
        Ok(slot)
    }

    // Publish after a supported read. A failed read or stale dialog must
    // leave the previous model, comparison and staged changes together.
    fn open(
        &self,
        source: ModelSource,
        earlier: Option<ModelSource>,
        read_only: bool,
        revision: u64,
    ) -> Result<Snapshot, String> {
        let current = source.load()?;
        let earlier = earlier
            .map(|s| s.load().map(|model| (s, model)))
            .transpose()?;
        let mut slot = self.lock()?;
        if slot.as_ref().map_or(0, |doc| doc.revision) != revision {
            return Err("The model changed while opening this selection.".into());
        }
        let doc = Workspace {
            editable: !read_only && source.member.is_none() && current.supports_sensor_edits(),
            source,
            original: current.clone(),
            current,
            earlier,
            revision: revision + 1,
        };
        let snapshot = doc.snapshot();
        *slot = Some(doc);
        Ok(snapshot)
    }

    fn compare_with(
        &self,
        earlier: Option<ModelSource>,
        revision: u64,
    ) -> Result<Snapshot, String> {
        let earlier = earlier
            .map(|s| s.load().map(|model| (s, model)))
            .transpose()?;
        let mut slot = self.get(revision)?;
        let doc = slot.as_mut().unwrap();
        doc.earlier = earlier;
        doc.revision += 1;
        Ok(doc.snapshot())
    }
}

#[derive(Serialize)]
struct Setting {
    section: String,
    path: String,
    value: String,
    typed: ethos_model::Value,
    access: &'static str,
    offset: usize,
    length: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangeRow {
    #[serde(flatten)]
    change: Difference,
    // The label in a difference can refer to a *backup* slot. Navigate only
    // via the decoder's unique match in the current model.
    current_field: Option<String>,
}

#[derive(Serialize)]
struct Finding {
    description: String,
    fields: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    revision: u64,
    source: ModelSource,
    earlier: Option<ModelSource>,
    editable: bool,
    warnings: Vec<String>,
    settings: Vec<Setting>,
    signal_sensor_fields: Vec<Setting>,
    differences: Vec<ChangeRow>,
    defects: Vec<Finding>,
    unused: Vec<String>,
    coverage_notes: Vec<String>,
    graph: serde_json::Value,
    control_inventory: Vec<PhysicalControl>,
    physical_sources: BTreeMap<String, PhysicalSource>,
    signal_graph: SignalGraph,
    sensors: Vec<sensors::SensorRow>,
    telemetry_coverage: ethos_model::TelemetryCoverage,
    earlier_telemetry_coverage: Option<ethos_model::TelemetryCoverage>,
    decode_stop: Option<ethos_model::DecodeStop>,
    comparison_limited: bool,
    staged: Vec<Difference>,
    duplicate_warnings: Vec<String>,
}

impl Workspace {
    fn snapshot(&self) -> Snapshot {
        let current = &self.current;
        let mut warnings = current.warnings().to_vec();
        let mut differences = Vec::new();
        let mut comparison_limited = false;
        if let Some((_, backup)) = &self.earlier {
            comparison_limited = current.decode_stop().is_some() || backup.decode_stop().is_some();
            warnings.extend(
                backup
                    .warnings()
                    .iter()
                    .map(|w| format!("Earlier backup — {w}")),
            );
            differences = compare(backup, current)
                .into_iter()
                .map(|change| ChangeRow {
                    current_field: change.current_field.clone(),
                    change,
                })
                .collect();
        }
        let setting = |field: ethos_model::Field| {
            let access = if field.is_opaque() {
                "Opaque"
            } else if field.is_unresolved_enum() {
                "Unresolved enum"
            } else if field.editable && self.editable {
                "Edit in Sensors"
            } else if field.defaulted {
                "Default"
            } else {
                "Read only"
            };
            Setting {
                section: field.section,
                path: field.path,
                value: field.value,
                typed: field.typed,
                access,
                offset: field.range.start,
                length: field.range.len(),
            }
        };
        let settings = current.fields().into_iter().map(setting).collect();
        let signal_sensor_fields = current
            .signal_sensor_fields()
            .iter()
            .cloned()
            .map(setting)
            .collect();
        let health = current.health();
        let mut graph = Vec::new();
        current
            .dependencies()
            .write_graph(None, GraphFormat::Json, &mut graph)
            .expect("an unfiltered graph can be written to memory");
        Snapshot {
            revision: self.revision,
            source: self.source.clone(),
            earlier: self.earlier.as_ref().map(|(source, _)| source.clone()),
            editable: self.editable,
            warnings,
            settings,
            signal_sensor_fields,
            differences,
            defects: health
                .defects
                .iter()
                .map(|d| Finding {
                    description: d.description(),
                    fields: d.fields(),
                })
                .collect(),
            unused: health.unused,
            coverage_notes: health.coverage,
            graph: serde_json::from_slice(&graph).expect("decoder emits JSON"),
            control_inventory: current.control_inventory(),
            physical_sources: current.physical_sources(),
            signal_graph: current.signal_graph(),
            sensors: sensors::rows(current),
            telemetry_coverage: health.telemetry_coverage,
            earlier_telemetry_coverage: self
                .earlier
                .as_ref()
                .map(|(_, model)| model.telemetry_coverage()),
            decode_stop: health.decode_stop,
            comparison_limited,
            staged: self.original.staged_differences(current),
            duplicate_warnings: current.sensor_key_warnings(&self.original),
        }
    }
}

async fn background<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("Model reader stopped: {e}"))?
}

#[tauri::command]
pub(crate) async fn models_members(path: PathBuf) -> Result<Vec<String>, String> {
    background(move || zip_model_members(&path).map_err(|e| e.to_string())).await
}

#[tauri::command]
pub(crate) async fn models_resume(
    state: State<'_, Arc<ModelSession>>,
) -> Result<Option<Snapshot>, String> {
    let session = state.inner().clone();
    background(move || Ok(session.lock()?.as_ref().map(Workspace::snapshot))).await
}

#[tauri::command]
pub(crate) async fn models_open(
    source: ModelSource,
    earlier: Option<ModelSource>,
    read_only: bool,
    revision: u64,
    state: State<'_, Arc<ModelSession>>,
) -> Result<Snapshot, String> {
    let session = state.inner().clone();
    background(move || session.open(source, earlier, read_only, revision)).await
}

#[tauri::command]
pub(crate) async fn models_compare(
    earlier: Option<ModelSource>,
    revision: u64,
    state: State<'_, Arc<ModelSession>>,
) -> Result<Snapshot, String> {
    let session = state.inner().clone();
    background(move || session.compare_with(earlier, revision)).await
}

#[tauri::command]
pub(crate) fn models_bytes(
    path: String,
    revision: u64,
    state: State<'_, Arc<ModelSession>>,
) -> Result<Vec<u8>, String> {
    let slot = state.get(revision)?;
    let model = &slot.as_ref().unwrap().current;
    let field = model
        .field(&path)
        .or_else(|| model.signal_sensor_fields().iter().find(|f| f.path == path))
        .ok_or("Unknown model field.")?;
    Ok(model.raw(field.range.clone()).unwrap_or_default().to_vec())
}

#[cfg(test)]
mod tests;
