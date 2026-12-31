use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::{epoch_ms, model_from_path, modified_ns, LibraryFile, LibraryGroup};
use crate::flight_archive::{self, ARCHIVE_DIRECTORY};
use crate::flight_detection;
use crate::logbook;
use crate::site_data::{path_key, root_key};

mod catalog;
pub(crate) use catalog::{
    archive_policy, archive_policy_for_db, archived_sources, cached_flights, ArchivePolicy,
};
pub(super) use catalog::{cache_preview, recording_summaries};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ClassificationOverride {
    Flight,
    NonFlight,
}

impl ClassificationOverride {
    fn from_db(value: Option<&str>) -> Option<Self> {
        match value {
            Some("flight") => Some(Self::Flight),
            Some("nonFlight") => Some(Self::NonFlight),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Preferences {
    membership: i64,
    classification: Option<ClassificationOverride>,
}

impl Preferences {
    const ARCHIVED: i64 = 1;
    const ACTIVE: i64 = -1;
    const INHERIT: i64 = 0;

    fn archived(self, aircraft_archived: bool) -> bool {
        match self.membership {
            Self::ARCHIVED => true,
            Self::ACTIVE => false,
            _ => aircraft_archived,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LibraryAction {
    ArchiveAircraft,
    RestoreAircraft,
    Archive,
    Restore,
    MarkFlight,
    MarkNonFlight,
    UseAutomatic,
    PlanMove,
    Move,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryMove {
    source: PathBuf,
    destination: PathBuf,
    digest: String,
}

#[derive(Default, Serialize)]
pub(crate) struct LibraryActionReport {
    results: Vec<FileResult>,
    moves: Vec<LibraryMove>,
}

#[derive(Serialize)]
struct FileResult {
    path: PathBuf,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    destination: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

struct Store {
    db: Connection,
    scope: String,
    _lock: File,
}

struct Movement {
    relative: PathBuf,
    phase: String,
    digest: String,
    classification: Option<String>,
}

fn archived_path(relative: &Path) -> PathBuf {
    Path::new(ARCHIVE_DIRECTORY).join(relative)
}

fn database_error(error: rusqlite::Error) -> String {
    format!("Could not update Library state: {error}")
}

fn library_lock_path(database: &Path) -> PathBuf {
    database.with_extension("library.lock")
}

fn library_lock_file(database: &Path) -> Result<File, String> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(library_lock_path(database))
        .map_err(|error| format!("Could not open the Library state lock: {error}"))
}

// Independent readers may overlap. Archive, restore and publication still
// take the exclusive lock, including when another app instance is reading.
pub(crate) fn read_library(database: &Path) -> Result<File, String> {
    let lock = library_lock_file(database)?;
    lock.lock_shared()
        .map_err(|error| format!("Could not lock Library state: {error}"))?;
    Ok(lock)
}

pub(crate) fn lock_library(database: &Path) -> Result<File, String> {
    let lock = library_lock_file(database)?;
    lock.lock()
        .map_err(|error| format!("Could not lock Library state: {error}"))?;
    Ok(lock)
}

impl Store {
    fn open(root: &Path, database: &Path) -> Result<Self, String> {
        let lock = lock_library(database)?;
        let db = Connection::open(database).map_err(database_error)?;
        db.busy_timeout(Duration::from_secs(5))
            .map_err(database_error)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS library_aircraft (
                library TEXT NOT NULL, model TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
                metrics TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (library, model)
            );
            CREATE TABLE IF NOT EXISTS library_recordings (
                library TEXT NOT NULL, relative TEXT NOT NULL, model TEXT NOT NULL,
                membership INTEGER NOT NULL DEFAULT 0, classification TEXT,
                PRIMARY KEY (library, relative)
            );
            CREATE TABLE IF NOT EXISTS library_moves (
                library TEXT NOT NULL, relative TEXT NOT NULL, original_path TEXT NOT NULL,
                phase TEXT NOT NULL, digest TEXT NOT NULL, classification TEXT,
                PRIMARY KEY (library, relative)
            );
            CREATE TABLE IF NOT EXISTS library_catalog (
                library TEXT NOT NULL, relative TEXT NOT NULL, original_path TEXT NOT NULL,
                model TEXT NOT NULL, size INTEGER NOT NULL, modified_ns INTEGER,
                version INTEGER NOT NULL, summary TEXT,
                PRIMARY KEY (library, relative)
            );",
        )
        .map_err(database_error)?;
        Ok(Self {
            db,
            scope: root_key(root),
            _lock: lock,
        })
    }

    fn aircraft(&self, model: &str) -> rusqlite::Result<(bool, String)> {
        Ok(self
            .db
            .query_row(
                "SELECT archived, metrics FROM library_aircraft WHERE library=?1 AND model=?2",
                params![self.scope, model],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .unwrap_or_else(|| (false, "[]".into())))
    }

    fn set_aircraft(&mut self, model: &str, archive: bool) -> rusqlite::Result<()> {
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO library_aircraft(library,model,archived) VALUES (?1,?2,?3)
             ON CONFLICT(library,model) DO UPDATE SET archived=excluded.archived",
            params![self.scope, model, archive],
        )?;
        tx.execute(
            "UPDATE library_recordings SET membership=0 WHERE library=?1 AND model=?2 AND membership=-1",
            params![self.scope, model],
        )?;
        tx.commit()
    }

    fn set_metrics(&self, model: &str, encoded: &str) -> rusqlite::Result<()> {
        self.db.execute(
            "INSERT INTO library_aircraft(library,model,metrics) VALUES (?1,?2,?3)
             ON CONFLICT(library,model) DO UPDATE SET metrics=excluded.metrics",
            params![self.scope, model, encoded],
        )?;
        Ok(())
    }

    fn recordings(&self) -> rusqlite::Result<BTreeMap<String, Preferences>> {
        let mut query = self.db.prepare(
            "SELECT relative, membership, classification FROM library_recordings WHERE library=?1",
        )?;
        let entries = query.query_map([&self.scope], |row| {
            let value: Option<String> = row.get(2)?;
            Ok((
                row.get(0)?,
                Preferences {
                    membership: row.get(1)?,
                    classification: ClassificationOverride::from_db(value.as_deref()),
                },
            ))
        })?;
        entries.collect()
    }

    fn movements(&self, completed: bool) -> rusqlite::Result<Vec<Movement>> {
        let mut query = self.db.prepare(
            "SELECT original_path, phase, digest, classification FROM library_moves
             WHERE library=?1 AND (phase IN ('moved', 'move_conflict', 'restore_conflict'))=?2",
        )?;
        let entries = query.query_map(params![self.scope, completed], |row| {
            Ok(Movement {
                relative: PathBuf::from(row.get::<_, String>(0)?),
                phase: row.get(1)?,
                digest: row.get(2)?,
                classification: row.get(3)?,
            })
        })?;
        entries.collect()
    }

    fn forget_move(&self, relative: &Path) -> rusqlite::Result<()> {
        self.db.execute(
            "DELETE FROM library_moves WHERE library=?1 AND relative=?2",
            params![self.scope, path_key(relative)],
        )?;
        Ok(())
    }

    fn archived_files(&self, root: &Path) -> Result<Vec<(Movement, PathBuf)>, String> {
        let mut files = Vec::new();
        for movement in self.movements(true).map_err(database_error)? {
            let path = root.join(archived_path(&movement.relative));
            match flight_archive::require_file(&path) {
                Ok(()) => files.push((movement, path)),
                // Don't forget moves when a drive is offline or a path is inaccessible.
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound && fs::read_dir(root).is_ok() =>
                {
                    self.forget_move(&movement.relative)
                        .map_err(database_error)?;
                }
                Err(_) => {}
            }
        }
        Ok(files)
    }

    fn update_recording(
        &self,
        relative: &Path,
        model: &str,
        action: &LibraryAction,
        moved: bool,
    ) -> rusqlite::Result<()> {
        let relative = path_key(relative);
        let classification = match action {
            LibraryAction::MarkFlight => Some("flight"),
            LibraryAction::MarkNonFlight => Some("nonFlight"),
            _ => None,
        };
        if moved {
            self.db.execute(
                "UPDATE library_moves SET classification=?3 WHERE library=?1 AND relative=?2",
                params![self.scope, relative, classification],
            )?;
        } else if matches!(action, LibraryAction::Archive | LibraryAction::Restore) {
            let membership = if matches!(action, LibraryAction::Archive) {
                Preferences::ARCHIVED
            } else if self.aircraft(model)?.0 {
                Preferences::ACTIVE
            } else {
                Preferences::INHERIT
            };
            self.db.execute(
                "INSERT INTO library_recordings(library,relative,model,membership) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(library,relative) DO UPDATE SET model=excluded.model,membership=excluded.membership",
                params![self.scope, relative, model, membership],
            )?;
        } else {
            self.db.execute(
                "INSERT INTO library_recordings(library,relative,model,classification) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(library,relative) DO UPDATE SET model=excluded.model,classification=excluded.classification",
                params![self.scope, relative, model, classification],
            )?;
        }
        Ok(())
    }

    fn begin_move(&self, relative: &Path, digest: &str) -> rusqlite::Result<()> {
        self.db.execute(
            "INSERT INTO library_moves(library,relative,original_path,phase,digest,classification)
             VALUES (?1,?2,?3,'moving',?4,
                (SELECT classification FROM library_recordings WHERE library=?1 AND relative=?2))",
            params![
                self.scope,
                path_key(relative),
                relative.to_string_lossy(),
                digest
            ],
        )?;
        Ok(())
    }

    fn phase(&self, relative: &Path, phase: &str) -> rusqlite::Result<()> {
        self.db.execute(
            "UPDATE library_moves SET phase=?3 WHERE library=?1 AND relative=?2",
            params![self.scope, path_key(relative), phase],
        )?;
        Ok(())
    }

    fn complete_move(&mut self, relative: &Path) -> rusqlite::Result<()> {
        let key = path_key(relative);
        let tx = self.db.transaction()?;
        tx.execute(
            "DELETE FROM library_recordings WHERE library=?1 AND relative=?2",
            params![self.scope, key],
        )?;
        tx.execute(
            "UPDATE library_moves SET phase='moved' WHERE library=?1 AND relative=?2",
            params![self.scope, key],
        )?;
        tx.execute(
            "UPDATE OR REPLACE library_catalog SET relative=?3 WHERE library=?1 AND relative=?2",
            params![self.scope, key, path_key(&archived_path(relative))],
        )?;
        tx.commit()
    }

    fn complete_restore(&mut self, root: &Path, relative: &Path) -> rusqlite::Result<()> {
        let model = model_from_path(&root.join(relative), root);
        let key = path_key(relative);
        let archived = catalog::archived_models(&self.db, &self.scope)?
            .remove(&caseless::default_case_fold_str(&model));
        let membership = if archived.is_some() {
            Preferences::ACTIVE
        } else {
            Preferences::INHERIT
        };
        let model = archived.unwrap_or(model);
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO library_recordings
                SELECT library, relative, ?3, ?4, classification FROM library_moves
                WHERE library=?1 AND relative=?2
             ON CONFLICT(library,relative) DO UPDATE SET model=excluded.model,
                membership=excluded.membership, classification=excluded.classification",
            params![self.scope, key, model, membership],
        )?;
        tx.execute(
            "DELETE FROM library_moves WHERE library=?1 AND relative=?2",
            params![self.scope, key],
        )?;
        tx.execute(
            "UPDATE OR REPLACE library_catalog SET relative=?3 WHERE library=?1 AND relative=?2",
            params![self.scope, path_key(&archived_path(relative)), key],
        )?;
        tx.commit()
    }

    fn recover(&mut self, root: &Path) -> Result<(), String> {
        for movement in self.movements(false).map_err(database_error)? {
            let (relative, digest) = (&movement.relative, &movement.digest);
            let original = root.join(relative);
            let archived = root.join(archived_path(relative));
            match movement.phase.as_str() {
                "move_published" if verified(&archived, digest) => {
                    if missing(&original) {
                        self.complete_move(relative).map_err(database_error)?;
                    } else {
                        // Keep the original and the verified archive copy independently visible.
                        self.phase(relative, "move_conflict")
                            .map_err(database_error)?;
                    }
                }
                "moving" if fs::symlink_metadata(&original).is_ok() => {
                    self.forget_move(relative).map_err(database_error)?;
                }
                "restore_published" if missing(&archived) && verified(&original, digest) => self
                    .complete_restore(root, relative)
                    .map_err(database_error)?,
                "restore_published" if !missing(&archived) && !missing(&original) => self
                    .phase(relative, "restore_conflict")
                    .map_err(database_error)?,
                "restore_published" | "restoring" if !missing(&archived) => {
                    self.phase(relative, "moved").map_err(database_error)?
                }
                _ => {}
            }
        }
        Ok(())
    }
}

fn missing(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
}

fn verified(path: &Path, digest: &str) -> bool {
    flight_archive::verify_digest(path, Some(digest), "Recording changed").is_ok()
}

pub(super) fn scan(root: &Path, database: &Path) -> Result<Vec<LibraryGroup>, String> {
    let _operations = flight_archive::lock_moves()?;
    let mut store = Store::open(root, database)?;
    store.recover(root)?;
    scan_managed(root, &store)
}

// A background refresh must leave the move journal to explicit operations.
pub(super) fn passive_scan(root: &Path, database: &Path) -> Result<Vec<LibraryGroup>, String> {
    let _operations = flight_archive::lock_moves()?;
    scan_managed(root, &Store::open(root, database)?)
}

fn scan_managed(root: &Path, store: &Store) -> Result<Vec<LibraryGroup>, String> {
    let preferences = store.recordings().map_err(database_error)?;
    let catalog = catalog::Catalog::load(store)?;
    let policy = archive_policy_for_db(root, &store.db)?;
    let mut groups = catalog.inventory(root, &policy)?;
    for (movement, path) in store.archived_files(root)? {
        let Some(path_text) = path.to_str() else {
            continue;
        };
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        let model = policy.model_name(model_from_path(&root.join(&movement.relative), root));
        groups
            .entry(model.clone())
            .or_insert_with(|| LibraryGroup::new(model))
            .add(LibraryFile {
                path: path_text.into(),
                name: path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                modified_ms: metadata.modified().ok().map(epoch_ms),
                modified_ns: modified_ns(&metadata),
                size_bytes: metadata.len(),
                metadata: None,
                original_relative_path: movement.relative,
                archived: true,
                individually_archived: true,
                moved: true,
                classification_override: ClassificationOverride::from_db(
                    movement.classification.as_deref(),
                ),
            });
    }
    for group in groups.values_mut() {
        let (archived, metrics) = store.aircraft(&group.model).map_err(database_error)?;
        group.aircraft_archived = archived;
        let keys: Vec<String> =
            serde_json::from_str(&metrics).map_err(|error| error.to_string())?;
        group.preview_metrics = match keys.as_slice() {
            [] => None,
            [key] if key == NO_METRICS => Some(Vec::new()),
            _ => Some(keys),
        };
        for file in group.files.iter_mut().filter(|file| !file.moved) {
            let preference = preferences
                .get(&path_key(&file.original_relative_path))
                .copied()
                .unwrap_or_default();
            file.archived = preference.archived(archived);
            file.individually_archived = preference.membership == Preferences::ARCHIVED;
            file.classification_override = preference.classification;
        }
    }
    catalog.reconcile(root, store, &mut groups)?;
    Ok(groups.into_values().collect())
}

pub(crate) fn moved_sources(
    root: &Path,
    database: &Path,
) -> Result<Vec<(PathBuf, PathBuf)>, String> {
    let _operations = flight_archive::lock_moves()?;
    let mut store = Store::open(root, database)?;
    store.recover(root)?;
    Ok(store
        .archived_files(root)?
        .into_iter()
        .map(|(movement, path)| (root.join(movement.relative), path))
        .collect())
}

pub(crate) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

type BookSnapshot = (PathBuf, Option<String>);

fn prepare_move(
    root: &Path,
    file: &LibraryFile,
    outputs: &[PathBuf],
) -> Result<(LibraryMove, Vec<BookSnapshot>), String> {
    if !file.archived
        || file.moved
        || file.classification_override == Some(ClassificationOverride::Flight)
    {
        return Err("Only archived non-flight recordings can be moved".into());
    }
    let source = PathBuf::from(&file.path);
    let relative = flight_archive::source_relative(root, &source)?;
    let destination = root.join(archived_path(relative));
    flight_archive::check_destination(&destination)?;
    flight_archive::require_file(&source).map_err(|error| error.to_string())?;

    let aircraft = flight_detection::infer_aircraft(&source, root);
    let analysis = flight_detection::analyze(&source, &aircraft, &Default::default())?;
    let (first, last) = analysis
        .archive_interval
        .ok_or("The detector did not find sufficient ground evidence to move this recording")?;
    let mut snapshots = Vec::new();
    for output in outputs {
        let (path, digest) = logbook::snapshot(output, &aircraft)?;
        if let Some(expected) = &digest {
            let book = logbook::read(output, &aircraft)?;
            if &book.digest != expected {
                return Err("Maintained Flight Log changed during review".into());
            }
            if book
                .intervals()
                .iter()
                .any(|&(start, end)| first <= end && last >= start)
            {
                return Err("Recording overlaps a maintained Flight Log interval".into());
            }
        }
        snapshots.push((path, digest));
    }
    Ok((
        LibraryMove {
            source,
            destination,
            digest: analysis.sha256,
        },
        snapshots,
    ))
}

fn move_file(
    root: &Path,
    store: &mut Store,
    relative: &Path,
    plan: &LibraryMove,
    check: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    store
        .begin_move(relative, &plan.digest)
        .map_err(database_error)?;
    let result = flight_archive::move_verified(
        root,
        relative,
        &archived_path(relative),
        &plan.digest,
        check,
        || {
            store
                .phase(relative, "move_published")
                .map_err(database_error)
        },
    );
    if result.is_ok() {
        store.complete_move(relative).map_err(database_error)?;
    } else {
        store.recover(root)?;
    }
    result
}

fn restore_file(
    root: &Path,
    store: &mut Store,
    relative: &Path,
    digest: &str,
) -> Result<(), String> {
    flight_archive::check_destination(&root.join(relative))?;
    store.phase(relative, "restoring").map_err(database_error)?;
    let result = flight_archive::move_verified(
        root,
        &archived_path(relative),
        relative,
        digest,
        || Ok(()),
        || {
            store
                .phase(relative, "restore_published")
                .map_err(database_error)
        },
    );
    if result.is_ok() {
        store
            .complete_restore(root, relative)
            .map_err(database_error)?;
    } else {
        store.recover(root)?;
    }
    result
}

// Archived rows can outlive an offline, removed or replaced source. Check
// availability on explicit restore only, before dropping its history protection.
fn check_restore_source(file: &LibraryFile) -> Result<(), String> {
    let unavailable = || {
        format!("Cannot restore {}. The source is unavailable. Reconnect or recover the file and try again.", file.name)
    };
    let handle = File::open(&file.path).map_err(|_| unavailable())?;
    if !handle.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return Err(unavailable());
    }
    Ok(())
}

fn report(
    root: &Path,
    database: &Path,
    action: LibraryAction,
    files: Vec<PathBuf>,
    model: Option<String>,
    moves: Vec<LibraryMove>,
    outputs: &[PathBuf],
) -> Result<LibraryActionReport, String> {
    let _operations = flight_archive::lock_moves()?;
    let mut store = Store::open(root, database)?;
    store.recover(root)?;
    let groups = scan_managed(root, &store)?;
    let mut report = LibraryActionReport::default();
    if matches!(
        action,
        LibraryAction::ArchiveAircraft | LibraryAction::RestoreAircraft
    ) {
        let group = groups
            .iter()
            .find(|group| model.as_ref() == Some(&group.model))
            .ok_or("Choose an aircraft in this Library")?;
        if matches!(action, LibraryAction::RestoreAircraft) {
            if group.files.is_empty() {
                return Err("No known recordings are available for this aircraft. Reconnect the source and refresh the Library.".into());
            }
            for file in group
                .files
                .iter()
                .filter(|file| file.archived && !file.individually_archived)
            {
                check_restore_source(file)?;
            }
        }
        store
            .set_aircraft(
                &group.model,
                matches!(action, LibraryAction::ArchiveAircraft),
            )
            .map_err(database_error)?;
        return Ok(report);
    }

    let prepared: BTreeMap<_, _> = moves
        .iter()
        .map(|plan| (plan.source.clone(), plan))
        .collect();
    let selected = if matches!(action, LibraryAction::Move) && files.is_empty() {
        prepared.keys().cloned().collect()
    } else {
        files
    };
    let movement_digests: BTreeMap<_, _> = store
        .movements(true)
        .map_err(database_error)?
        .into_iter()
        .map(|movement| (path_key(&movement.relative), movement.digest))
        .collect();
    let current: BTreeMap<_, _> = groups
        .iter()
        .flat_map(|group| {
            group
                .files
                .iter()
                .map(|file| (Path::new(&file.path), (group.model.as_str(), file)))
        })
        .collect();
    let mut seen = BTreeSet::new();
    for path in selected
        .into_iter()
        .filter(|path| seen.insert(path.clone()))
    {
        let mut result = FileResult {
            path: path.clone(),
            status: "updated",
            destination: None,
            message: None,
        };
        let outcome = (|| {
            let Some(&(model, file)) = current.get(path.as_path()) else {
                result.status = "skipped";
                return Err("Recording is no longer in the selected Library".into());
            };
            let relative = &file.original_relative_path;
            match action {
                LibraryAction::PlanMove => {
                    result.status = "skipped";
                    let (plan, _) = prepare_move(root, file, outputs)?;
                    result.status = "ready";
                    result.destination = Some(plan.destination.clone());
                    report.moves.push(plan);
                }
                LibraryAction::Move => {
                    let confirmed = prepared
                        .get(&path)
                        .ok_or("The recording was not in the confirmed move plan")?;
                    let (plan, snapshots) = prepare_move(root, file, outputs)?;
                    if plan.digest != confirmed.digest || plan.destination != confirmed.destination
                    {
                        return Err("Recording or destination changed since review".into());
                    }
                    move_file(root, &mut store, relative, &plan, || {
                        for (path, digest) in &snapshots {
                            flight_archive::verify_digest(
                                path,
                                digest.as_deref(),
                                "Maintained Flight Log changed since review",
                            )?;
                        }
                        Ok(())
                    })?;
                    result.status = "moved";
                    result.destination = Some(plan.destination);
                }
                LibraryAction::Restore if file.moved => {
                    let digest = movement_digests
                        .get(&path_key(relative))
                        .ok_or("The archive entry changed")?;
                    restore_file(root, &mut store, relative, digest)?;
                    result.status = "restored";
                    result.destination = Some(root.join(relative));
                }
                LibraryAction::Archive if file.archived => {
                    result.status = "skipped";
                    return Err("Recording is already archived".into());
                }
                LibraryAction::Restore if !file.archived => {
                    result.status = "skipped";
                    return Err("Recording is already active".into());
                }
                _ => {
                    if matches!(action, LibraryAction::Restore) {
                        check_restore_source(file)?;
                    }
                    store
                        .update_recording(relative, model, &action, file.moved)
                        .map_err(database_error)?
                }
            }
            Ok(())
        })();
        if let Err(message) = outcome {
            if result.status != "skipped" {
                result.status = "failed";
            }
            result.message = Some(message);
        }
        report.results.push(result);
    }
    Ok(report)
}

#[tauri::command]
pub(crate) async fn library_action(
    path: PathBuf,
    action: LibraryAction,
    files: Option<Vec<PathBuf>>,
    model: Option<String>,
    moves: Option<Vec<LibraryMove>>,
    flight_log_output: Option<PathBuf>,
    app: AppHandle,
    sites: tauri::State<'_, Arc<crate::sites::SiteSession>>,
    reviews: tauri::State<'_, Arc<crate::flight_logs::FlightLogSession>>,
) -> Result<LibraryActionReport, String> {
    let data = data_dir(&app)?;
    let sites = Arc::clone(&sites);
    let reviews = Arc::clone(&reviews);
    tauri::async_runtime::spawn_blocking(move || {
        let mut seen = BTreeSet::new();
        let outputs: Vec<_> = [
            flight_log_output,
            Some(data.join("flight-logs")),
            Some(path.join("flight-logs")),
        ]
        .into_iter()
        .flatten()
        .filter(|path| seen.insert(root_key(path)))
        .collect();
        // Cancel scans before taking the move or SQLite locks. Hold the site
        // gate so a new scan cannot start with a half-updated membership.
        let _site_gate = if matches!(
            action,
            LibraryAction::Archive
                | LibraryAction::ArchiveAircraft
                | LibraryAction::Restore
                | LibraryAction::RestoreAircraft
                | LibraryAction::Move
        ) {
            let gate = sites.invalidate_library()?;
            reviews.invalidate_library()?;
            Some(gate)
        } else {
            None
        };
        report(
            &path,
            &data.join("rusty-state.sqlite3"),
            action,
            files.unwrap_or_default(),
            model,
            moves.unwrap_or_default(),
            &outputs,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

// Keep the existing JSON array format. [] already means "use defaults" in
// saved libraries. A reserved non-channel key distinguishes hiding all cards
// without breaking readers that deserialize the column as Vec<String>.
const NO_METRICS: &str = "none";

fn encode_metrics(metrics: Option<&[String]>) -> Result<String, String> {
    let Some(keys) = metrics else {
        return Ok("[]".into());
    };
    if keys.is_empty() {
        return serde_json::to_string(&[NO_METRICS]).map_err(|error| error.to_string());
    }
    if keys.len() > 4
        || keys.iter().any(|key| !matches!(key.split_once(':'), Some(("min" | "max", label)) if !label.trim().is_empty()))
        || keys.iter().collect::<BTreeSet<_>>().len() != keys.len()
    {
        return Err("Choose up to four distinct readings".into());
    }
    serde_json::to_string(keys).map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn save_library_metrics(
    path: PathBuf,
    model: String,
    metrics: Option<Vec<String>>,
    app: AppHandle,
) -> Result<(), String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    tauri::async_runtime::spawn_blocking(move || {
        if !path.is_dir() || model.trim().is_empty() {
            return Err("Choose a Library and aircraft".into());
        }
        let encoded = encode_metrics(metrics.as_deref())?;
        Store::open(&path, &database)?
            .set_metrics(&model, &encoded)
            .map_err(database_error)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(all(test, windows))]
mod tests;
