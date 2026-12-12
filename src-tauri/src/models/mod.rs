//! In-memory ETHOS documents. Model operations never replace either recording slot.
pub mod discovery;
pub mod sensors;

use ethos_model::{compare, open_zip_model, zip_model_members, Difference, GraphFormat, Model};
use serde::{Deserialize, Serialize};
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
        let meta = self.path.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.len() > 16 * 1024 * 1024 {
            return Err("Choose a model file up to 16 MiB.".into());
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

    // Only publish a fully decoded selection. A failed read or stale dialog must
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
            editable: !read_only && source.member.is_none() && current.supports_edits(),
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
    differences: Vec<ChangeRow>,
    defects: Vec<Finding>,
    unused: Vec<String>,
    graph: serde_json::Value,
    sensors: Vec<sensors::SensorRow>,
    staged: Vec<Difference>,
    duplicate_warnings: Vec<String>,
}

impl Workspace {
    fn snapshot(&self) -> Snapshot {
        let current = &self.current;
        let mut warnings = current.warnings().to_vec();
        let mut differences = Vec::new();
        if let Some((_, backup)) = &self.earlier {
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
        let settings = current
            .fields()
            .into_iter()
            .map(|field| {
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
                    access,
                    offset: field.range.start,
                    length: field.range.len(),
                }
            })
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
            graph: serde_json::from_slice(&graph).expect("decoder emits JSON"),
            sensors: sensors::rows(current),
            staged: compare(&self.original, current),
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
    let field = model.field(&path).ok_or("Unknown model field.")?;
    Ok(model.raw(field.range.clone()).unwrap_or_default().to_vec())
}

#[tauri::command]
pub(crate) async fn models_graph(
    path: PathBuf,
    target: Option<String>,
    revision: u64,
    state: State<'_, Arc<ModelSession>>,
) -> Result<(), String> {
    let session = state.inner().clone();
    background(move || {
        if path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().contains(':'))
        {
            return Err("Choose a new .json or .txt file.".into());
        }
        let format = match path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "json" => GraphFormat::Json,
            "txt" => GraphFormat::Text,
            _ => return Err("Choose a new .json or .txt file.".into()),
        };
        let slot = session.get(revision)?;
        slot.as_ref()
            .unwrap()
            .current
            .dependencies()
            .save_graph(&path, target.as_deref(), format)
            .map_err(|e| e.to_string())
    })
    .await
}

#[cfg(test)]
mod tests;
