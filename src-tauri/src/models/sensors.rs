use super::{background, ModelSession, Snapshot, Workspace};
use ethos_model::{fleet, Edit, Model, SensorDraft};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SensorRow {
    slot: usize,
    name: String,
    physical: String,
    application: String,
    application_range: Option<String>,
    route: String,
}

pub(super) fn rows(model: &Model) -> Vec<SensorRow> {
    // The S.Port list excludes calculated and DIY records. Keep radio slot numbers.
    let sport: BTreeMap<_, _> = model.sensors().iter().map(|s| (s.slot, s)).collect();
    model
        .telemetry_paths()
        .iter()
        .enumerate()
        .map(|(slot, path)| {
            if let Some(sensor) = sport.get(&slot) {
                SensorRow {
                    slot,
                    name: sensor.name.clone(),
                    physical: format!("{:02X}", sensor.physical_id),
                    application: format!("{:04X}", sensor.application_id),
                    application_range: sensor
                        .application_id_range()
                        .map(|r| format!("{:04X}–{:04X}", r.start(), r.end())),
                    route: format!(
                        "Module {} / band {} / route {:02X} / sub {}",
                        sensor.module, sensor.band, sensor.routing, sensor.sub_id
                    ),
                }
            } else {
                let field = |name| {
                    model
                        .field(&format!("{path}.{name}"))
                        .map(|f| f.value.clone())
                        .unwrap_or_default()
                };
                SensorRow {
                    slot,
                    name: field("name"),
                    route: field("variant"),
                    physical: String::new(),
                    application: String::new(),
                    application_range: None,
                }
            }
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Action {
    Ids {
        slots: Vec<usize>,
        physical: String,
        application: String,
    },
    Copy {
        slots: Vec<usize>,
    },
    Add {
        values: [String; 7],
    },
    Delete {
        slots: Vec<usize>,
        cascade: bool,
        #[serde(rename = "allowWarnings")]
        allow_warnings: bool,
    },
    Discard,
}

#[derive(Serialize)]
pub(crate) struct Impact {
    removed: Vec<String>,
    blockers: Vec<String>,
}

async fn with_editor<T: Send + 'static>(
    state: State<'_, Arc<ModelSession>>,
    revision: u64,
    task: impl FnOnce(&mut Workspace) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let session = Arc::clone(state.inner());
    background(move || edit_at(&session, revision, task)).await
}

fn edit_at<T>(
    session: &ModelSession,
    revision: u64,
    task: impl FnOnce(&mut Workspace) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = session.get(revision)?;
    let workspace = guard.as_mut().ok_or("Open a model first.")?;
    if !workspace.editable || !workspace.current.supports_sensor_edits() {
        return Err("This model is read-only.".into());
    }
    task(workspace)
}

#[tauri::command]
pub(crate) async fn models_delete_preview(
    state: State<'_, Arc<ModelSession>>,
    revision: u64,
    slots: Vec<usize>,
    cascade: bool,
) -> Result<Impact, String> {
    with_editor(state, revision, move |workspace| {
        let plan = workspace
            .current
            .preview_sensor_delete(&slots, cascade)
            .map_err(|e| e.to_string())?;
        Ok(Impact {
            removed: plan.removed,
            blockers: plan.blockers,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn models_stage(
    state: State<'_, Arc<ModelSession>>,
    revision: u64,
    action: Action,
) -> Result<Snapshot, String> {
    with_editor(state, revision, move |workspace| {
        let staged = stage_model(&workspace.original, &workspace.current, action)
            .map_err(|e| e.to_string())?;
        if staged.to_bytes() == workspace.current.to_bytes() {
            return Err("No change. Enter a new ID or select a sensor to edit.".into());
        }
        workspace.current = staged;
        workspace.revision += 1;
        Ok(workspace.snapshot())
    })
    .await
}

// Build a replacement before touching session state, including for multi-slot actions.
fn stage_model(original: &Model, current: &Model, action: Action) -> ethos_model::Result<Model> {
    match action {
        Action::Discard => Ok(original.clone()),
        Action::Add { values } => current.append_sensor(&SensorDraft { values }),
        Action::Copy { slots } => {
            let mut staged = current.clone();
            for slot in slots {
                staged = staged.paste_sensor(&current.copy_sensor(slot)?)?;
            }
            Ok(staged)
        }
        Action::Delete {
            slots,
            cascade,
            allow_warnings,
        } => current.delete_sensors_with_override(&slots, cascade, allow_warnings),
        Action::Ids {
            slots,
            physical,
            application,
        } => {
            let physical_id = (!physical.trim().is_empty())
                .then(|| fleet::parse_physical_id(&physical))
                .transpose()?;
            let application_id = (!application.trim().is_empty())
                .then(|| fleet::parse_application_id(&application))
                .transpose()?;
            let edits: Vec<_> = slots
                .into_iter()
                .map(|slot| Edit {
                    slot,
                    physical_id,
                    application_id,
                })
                .collect();
            current
                .prepare_for_review(&edits)
                .map(|(staged, _, _)| staged)
        }
    }
}

#[tauri::command]
pub(crate) async fn models_save_copy(
    state: State<'_, Arc<ModelSession>>,
    revision: u64,
    path: PathBuf,
    allow_duplicates: bool,
) -> Result<(), String> {
    with_editor(state, revision, move |workspace| {
        save(
            &workspace.original,
            &workspace.current,
            &path,
            allow_duplicates,
        )
    })
    .await
}

fn save(
    original: &Model,
    current: &Model,
    path: &Path,
    allow_duplicates: bool,
) -> Result<(), String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("bin"))
        || path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().contains(':'))
    {
        return Err("Choose a new .bin file.".into());
    }
    if path.exists() {
        return Err("Choose a new filename. This file already exists.".into());
    }
    if current.to_bytes() == original.to_bytes() {
        return Err("Stage edits before saving a copy.".into());
    }
    if !allow_duplicates {
        current
            .verify_sensor_keys(original)
            .map_err(|e| e.to_string())?;
    }
    // The library verifies bytes and reparses a temporary file before publishing
    // with persist_noclobber, including if a destination appears during save.
    current.save_decoded_copy(path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(name: &str) -> super::super::ModelSource {
        super::super::ModelSource {
            path: Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../fixtures/models")
                .join(name),
            member: None,
        }
    }

    fn fixture(name: &str) -> Model {
        source(name).load().unwrap()
    }

    #[test]
    fn stale_commands_and_read_only_backups_never_reach_the_editor() {
        let session = ModelSession::default();
        let loose = session
            .open(source("throttle-after.bin"), None, false, 0)
            .unwrap();
        edit_at(&session, loose.revision, |_| Ok(())).unwrap();
        let history = session
            .open(source("throttle-after.bin"), None, true, loose.revision)
            .unwrap();
        for revision in [loose.revision, history.revision] {
            assert!(edit_at(&session, revision, |_| -> Result<(), String> {
                panic!("unexpected edit")
            })
            .is_err());
        }
    }

    #[test]
    fn group_edit_round_trips_and_rejects_invalid_input() {
        let original = fixture("throttle-after.bin");
        let edit = |physical: &str, application: &str| Action::Ids {
            slots: vec![0, 1, 2, 3],
            physical: physical.into(),
            application: application.into(),
        };
        let next = stage_model(&original, &original, edit("", "6803")).unwrap();
        assert_eq!(next.to_bytes(), fixture("throttle-before.bin").to_bytes());
        for bad in [
            edit("100", ""),
            edit("1C", ""),
            edit("", "680G"),
            edit("", "1234"),
            edit("", ""),
        ] {
            assert!(stage_model(&original, &next, bad).is_err());
        }
        assert_eq!(
            stage_model(&original, &next, Action::Discard)
                .unwrap()
                .to_bytes(),
            original.to_bytes()
        );
        assert!(rows(&fixture("sensor-variants.bin"))
            .iter()
            .any(|s| !s.physical.is_empty() && s.application_range.is_none()));
    }

    #[test]
    fn add_copy_and_cascade_use_verified_records() {
        let original = fixture("layout-references.bin");
        let added = stage_model(
            &original,
            &original,
            Action::Add {
                values: ["Bench", "0", "1", "0", "0", "05", "6803"].map(String::from),
            },
        )
        .unwrap();
        assert_eq!(rows(&added)[2].name, "Bench");
        assert!(stage_model(&original, &added, Action::Copy { slots: vec![2, 90] }).is_err());
        let delete = |cascade| Action::Delete {
            slots: vec![1],
            cascade,
            allow_warnings: false,
        };
        assert!(stage_model(&original, &added, delete(false)).is_err());
        let deleted = stage_model(&original, &added, delete(true)).unwrap();
        assert_eq!(rows(&deleted)[1].name, "Bench");
        assert_eq!(deleted.field("timers.count").unwrap().value, "2");
    }

    #[cfg(windows)]
    #[test]
    fn duplicate_override_and_create_only_export() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("review.bin");
        let original = fixture("layout-references.bin");
        let duplicate = stage_model(&original, &original, Action::Copy { slots: vec![0] }).unwrap();
        assert!(save(&original, &original, &path, true).is_err());
        assert!(save(&original, &duplicate, &path.with_extension("txt"), true).is_err());
        assert!(save(&original, &duplicate, &path, false)
            .unwrap_err()
            .contains("duplicate"));
        assert!(!path.exists());
        save(&original, &duplicate, &path, true).unwrap();
        assert_eq!(Model::open(&path).unwrap().to_bytes(), duplicate.to_bytes());
        std::fs::write(&path, b"untouched").unwrap();
        assert!(save(&original, &duplicate, &path, true).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"untouched");
    }
}
