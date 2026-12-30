//! The Library stores file inventory separately from its disposable analysis.
//! Archive membership and all decisions still live in the original state tables.
use caseless::default_case_fold_str as fold;
use rayon::prelude::*;
use std::collections::VecDeque;
use std::path::Component;

use super::*;
use crate::library::analysis::{InspectedRecording, RecordingSummary};
use crate::library::inventory;
use crate::recording_batch::{MAX_BYTES, MAX_FILES};
use crate::telemetry::read_recording_bytes;

// Bump when parsing, flight detection or summary semantics change.
const VERSION: i64 = 1;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ArchivePolicy {
    models: BTreeMap<String, String>,
    archived: BTreeSet<String>,
    active: BTreeSet<String>,
    active_directories: BTreeSet<String>,
}

impl ArchivePolicy {
    pub(super) fn model_name(&self, model: String) -> String {
        self.models.get(&fold(&model)).cloned().unwrap_or(model)
    }

    pub(crate) fn archived_model(&self, model: &str) -> bool {
        self.models.contains_key(&fold(model))
    }

    pub(crate) fn explicitly_active(&self, relative: &Path) -> bool {
        self.active.contains(&path_key(relative))
    }

    pub(crate) fn skip_directory(&self, relative: &Path) -> bool {
        relative
            .iter()
            .next()
            .and_then(|part| part.to_str())
            .is_some_and(|model| {
                self.archived_model(model) && !self.active_directories.contains(&path_key(relative))
            })
    }

    pub(crate) fn archived(&self, root: &Path, path: &Path) -> bool {
        let Ok(relative) = path.strip_prefix(root) else {
            return false;
        };
        let key = path_key(relative);
        self.archived.contains(&key)
            || (!self.active.contains(&key) && self.archived_model(&model_from_path(path, root)))
    }
}

fn has_table(db: &Connection, table: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get(0),
    )
    .map_err(database_error)
}

pub(crate) fn archive_policy(root: &Path, database: &Path) -> Result<ArchivePolicy, String> {
    if !database.try_exists().map_err(|error| error.to_string())? {
        return Ok(ArchivePolicy::default());
    }
    let db = Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(database_error)?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(database_error)?;
    archive_policy_for_db(root, &db)
}

pub(crate) fn archive_policy_for_db(root: &Path, db: &Connection) -> Result<ArchivePolicy, String> {
    let mut policy = ArchivePolicy::default();
    if !has_table(db, "library_aircraft")? {
        return Ok(policy);
    }
    let scope = root_key(root);
    policy.models = archived_models(db, &scope).map_err(database_error)?;
    let mut records = db.prepare("SELECT relative, membership FROM library_recordings WHERE library=?1 AND membership != 0")
        .map_err(database_error)?;
    let mut rows = records.query([&scope]).map_err(database_error)?;
    while let Some(row) = rows.next().map_err(database_error)? {
        let path: String = row.get(0).map_err(database_error)?;
        match row.get::<_, i64>(1).map_err(database_error)? {
            Preferences::ARCHIVED => {
                policy.archived.insert(path);
            }
            Preferences::ACTIVE => {
                policy
                    .active_directories
                    .extend(Path::new(&path).ancestors().skip(1).map(path_key));
                policy.active.insert(path);
            }
            _ => {}
        }
    }
    Ok(policy)
}

pub(super) fn archived_models(
    db: &Connection,
    scope: &str,
) -> rusqlite::Result<BTreeMap<String, String>> {
    let mut query =
        db.prepare("SELECT model FROM library_aircraft WHERE library=?1 AND archived=1")?;
    let models = query.query_map([scope], |row| {
        let model: String = row.get(0)?;
        Ok((fold(&model), model))
    })?;
    models.collect()
}

struct Entry {
    original: PathBuf,
    model: String,
    size: i64,
    modified_ns: Option<i64>,
    version: i64,
    summary: Option<String>,
}

impl Entry {
    fn matches(&self, file: &LibraryFile) -> bool {
        self.version == VERSION
            && self.size == file.size_bytes as i64
            && self.modified_ns.is_some()
            && self.modified_ns == file.modified_ns
    }
}

fn valid_relative(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
}

fn decode(text: Option<&str>, path: &Path) -> Option<RecordingSummary> {
    let mut summary: RecordingSummary = serde_json::from_str(text?).ok()?;
    summary.path = path.to_owned();
    Some(summary)
}

pub(super) struct Catalog {
    entries: BTreeMap<String, Entry>,
}

impl Catalog {
    pub(super) fn load(store: &Store) -> Result<Self, String> {
        Self::read(&store.db, &store.scope)
    }

    fn read(db: &Connection, scope: &str) -> Result<Self, String> {
        let mut query = db
            .prepare(
                "SELECT relative,original_path,model,size,modified_ns,version,summary
             FROM library_catalog WHERE library=?1",
            )
            .map_err(database_error)?;
        let entries = query
            .query_map([scope], |row| {
                Ok((
                    row.get(0)?,
                    Entry {
                        original: PathBuf::from(row.get::<_, String>(1)?),
                        model: row.get(2)?,
                        size: row.get(3)?,
                        modified_ns: row.get(4)?,
                        version: row.get(5)?,
                        summary: row.get(6)?,
                    },
                ))
            })
            .map_err(database_error)?
            .collect::<rusqlite::Result<_>>()
            .map_err(database_error)?;
        Ok(Self { entries })
    }

    pub(super) fn inventory(
        &self,
        root: &Path,
        policy: &ArchivePolicy,
    ) -> Result<BTreeMap<String, LibraryGroup>, String> {
        // A pre-catalog archive has membership but no list of its children. Let
        // that first inventory discover names only. From then on use the snapshot.
        let known: BTreeSet<_> = self
            .entries
            .values()
            .map(|entry| fold(&entry.model))
            .collect();
        let scanned = inventory(
            root,
            || Ok(()),
            |path, directory| {
                let relative = path.strip_prefix(root).unwrap();
                if directory {
                    let model = relative
                        .iter()
                        .next()
                        .and_then(|p| p.to_str())
                        .unwrap_or_default();
                    return !known.contains(&fold(model)) || !policy.skip_directory(relative);
                }
                if !policy.archived(root, path) {
                    return true;
                }
                let model = model_from_path(path, root);
                !(self.entries.contains_key(&path_key(relative))
                    || policy.archived_model(&model) && known.contains(&fold(&model)))
            },
        )
        .map_err(|error| format!("Could not read the library folder: {error}"))?;
        // Use the saved spelling for archived aircraft even if a folder or
        // loose filename was recased in Windows since the previous scan.
        let mut groups = BTreeMap::new();
        for group in scanned {
            let model = policy.model_name(group.model);
            let target = groups
                .entry(model.clone())
                .or_insert_with(|| LibraryGroup::new(model));
            for file in group.files {
                target.add(file);
            }
        }
        for model in policy.models.values() {
            groups
                .entry(model.clone())
                .or_insert_with(|| LibraryGroup::new(model.clone()));
        }
        for (key, entry) in &self.entries {
            // Physical moves are handled separately by the recovery journal.
            if !valid_relative(&entry.original) || *key != path_key(&entry.original) {
                continue;
            }
            let path = root.join(&entry.original);
            if !policy.archived(root, &path) {
                continue;
            }
            let model = policy.model_name(entry.model.clone());
            groups
                .entry(model.clone())
                .or_insert_with(|| LibraryGroup::new(model))
                .add(LibraryFile {
                    path: path.to_string_lossy().into_owned(),
                    name: path.file_name().unwrap().to_string_lossy().into_owned(),
                    modified_ms: entry.modified_ns.map(|n| n as f64 / 1_000_000.0),
                    modified_ns: entry.modified_ns,
                    size_bytes: entry.size as u64,
                    metadata: None,
                    original_relative_path: entry.original.clone(),
                    archived: true,
                    individually_archived: false,
                    moved: false,
                    classification_override: None,
                });
        }
        Ok(groups)
    }

    pub(super) fn reconcile(
        mut self,
        root: &Path,
        store: &Store,
        groups: &mut BTreeMap<String, LibraryGroup>,
    ) -> Result<(), String> {
        let tx = store.db.unchecked_transaction().map_err(database_error)?;
        {
            let mut upsert = tx.prepare(
                "INSERT INTO library_catalog(library,relative,original_path,model,size,modified_ns,version,summary)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,NULL)
                 ON CONFLICT(library,relative) DO UPDATE SET original_path=excluded.original_path,model=excluded.model,
                 size=excluded.size,modified_ns=excluded.modified_ns,version=excluded.version,summary=NULL"
            ).map_err(database_error)?;
            for group in groups.values_mut() {
                for file in &mut group.files {
                    let path = Path::new(&file.path);
                    let relative = path_key(path.strip_prefix(root).unwrap());
                    if let Some(entry) = self.entries.remove(&relative) {
                        if file.archived || entry.matches(file) {
                            file.metadata = decode(entry.summary.as_deref(), path);
                            continue;
                        }
                    }
                    upsert
                        .execute(params![
                            store.scope,
                            relative,
                            file.original_relative_path.to_string_lossy(),
                            group.model,
                            file.size_bytes as i64,
                            file.modified_ns,
                            VERSION
                        ])
                        .map_err(database_error)?;
                }
            }
        }
        for key in self.entries.keys() {
            tx.execute(
                "DELETE FROM library_catalog WHERE library=?1 AND relative=?2",
                params![store.scope, key],
            )
            .map_err(database_error)?;
        }
        tx.commit().map_err(database_error)
    }
}

pub(crate) struct ArchivedSource {
    pub(crate) original: PathBuf,
    pub(crate) path: PathBuf,
    pub(crate) flights: Option<Vec<flight_detection::Candidate>>,
}

/// Flight Logs links and rebuild protection can use exact cached boundaries
/// without indexing or opening every historical recording.
pub(crate) fn archived_sources(
    root: &Path,
    db: &Connection,
) -> Result<Vec<ArchivedSource>, String> {
    let policy = archive_policy_for_db(root, db)?;
    if !has_table(db, "library_aircraft")? {
        return Ok(Vec::new());
    }
    let scope = root_key(root);
    let mut files: BTreeMap<String, PathBuf> = policy
        .archived
        .iter()
        .map(|key| (key.clone(), PathBuf::from(key)))
        .collect();
    let mut moves = db.prepare(
        "SELECT original_path FROM library_moves WHERE library=?1 AND phase IN ('moved','move_conflict','restore_conflict')"
    ).map_err(database_error)?;
    for row in moves
        .query_map([&scope], |row| row.get::<_, String>(0))
        .map_err(database_error)?
    {
        let original = PathBuf::from(row.map_err(database_error)?);
        files.insert(path_key(&archived_path(&original)), original);
    }
    let entries = if has_table(db, "library_catalog")? {
        Catalog::read(db, &scope)?.entries
    } else {
        BTreeMap::new()
    };
    for (key, entry) in &entries {
        if *key == path_key(&entry.original)
            && valid_relative(&entry.original)
            && policy.archived(root, &root.join(&entry.original))
        {
            files.insert(key.clone(), entry.original.clone());
        }
    }
    Ok(files
        .into_iter()
        .filter_map(|(key, relative)| {
            if !valid_relative(&relative) {
                return None;
            }
            let original = root.join(&relative);
            let path = if key == path_key(&relative) {
                original.clone()
            } else {
                root.join(archived_path(&relative))
            };
            let aircraft = flight_detection::infer_aircraft(&original, root);
            let flights = entries
                .get(&key)
                .filter(|entry| entry.version == VERSION)
                .and_then(|entry| decode(entry.summary.as_deref(), &path))
                .and_then(|summary| summary.source_flights(&path, &aircraft));
            Some(ArchivedSource {
                original,
                path,
                flights,
            })
        })
        .collect())
}

/// Check just the requested source. For archived recordings the caller must
/// have already matched the historical flight against the frozen catalog.
pub(crate) fn cached_flights(
    root: &Path,
    db: &Connection,
    path: &Path,
    aircraft: &str,
) -> Result<Option<Vec<flight_detection::Candidate>>, String> {
    let Ok(relative) = path.strip_prefix(root) else {
        return Ok(None);
    };
    if !valid_relative(relative) || !has_table(db, "library_catalog")? {
        return Ok(None);
    }
    let Ok(metadata) = fs::metadata(path) else {
        return Ok(None);
    };
    let text: Option<String> = db
        .prepare_cached(
            "SELECT summary FROM library_catalog WHERE library=?1 AND relative=?2 AND
            version=?3 AND size=?4 AND modified_ns=?5 AND summary IS NOT NULL",
        )
        .map_err(database_error)?
        .query_row(
            params![
                root_key(root),
                path_key(relative),
                VERSION,
                metadata.len() as i64,
                modified_ns(&metadata)
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    Ok(decode(text.as_deref(), path).and_then(|summary| summary.source_flights(path, aircraft)))
}

fn connect(database: &Path) -> Result<Connection, String> {
    let db = Connection::open(database).map_err(database_error)?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(database_error)?;
    Ok(db)
}

fn unchanged(path: &Path, before: &fs::Metadata) -> bool {
    let Some(stamp) = modified_ns(before) else {
        return false;
    };
    fs::metadata(path)
        .is_ok_and(|current| current.len() == before.len() && modified_ns(&current) == Some(stamp))
}

struct PendingSummary {
    index: usize,
    path: PathBuf,
    bytes: Vec<u8>,
    before: fs::Metadata,
    key: String,
    size: i64,
    stamp: Option<i64>,
}

pub(in crate::library) fn recording_summaries(
    root: &Path,
    database: &Path,
    paths: Vec<PathBuf>,
) -> Result<Vec<RecordingSummary>, String> {
    let mut db = connect(database)?;
    let scope = root_key(root);
    let mut results = Vec::new();
    let mut updates = Vec::new();
    {
        let mut policy = ArchivePolicy::default();
        let mut last_version = None;
        let mut lookup = db
            .prepare(
                "SELECT size, modified_ns, version, summary FROM library_catalog
             WHERE library=?1 AND relative=?2",
            )
            .map_err(database_error)?;
        let mut paths = VecDeque::from(paths);
        while !paths.is_empty() {
            let mut batch = Vec::with_capacity(MAX_FILES);
            let mut remaining = MAX_BYTES;
            while let Some(path) = paths.pop_front() {
                let Ok(relative) = path.strip_prefix(root) else {
                    continue;
                };
                if !valid_relative(relative) || relative.iter().any(crate::library::is_archive_name)
                {
                    continue;
                }
                let key = path_key(relative);
                // A queued request may predate an archive action. Read membership
                // again before opening each file. Release this lease between files.
                let _lease = lock_library(database)?;
                let generation = db
                    .pragma_query_value(None, "data_version", |r| r.get::<_, i64>(0))
                    .map_err(database_error)?;
                if last_version != Some(generation) {
                    policy = archive_policy_for_db(root, &db)?;
                    last_version = Some(generation);
                }
                if policy.archived(root, &path) {
                    continue;
                }
                let row = lookup
                    .query_row(params![scope, key], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, Option<i64>>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, Option<String>>(3)?,
                        ))
                    })
                    .optional()
                    .map_err(database_error)?;
                let Some((size, stamp, version, cached)) = row else {
                    continue;
                };
                let before = match fs::metadata(&path) {
                    Ok(before) => before,
                    Err(error) => {
                        results.push(Some(RecordingSummary::unreadable(path, error.to_string())));
                        continue;
                    }
                };
                if version == VERSION
                    && stamp.is_some()
                    && size == before.len() as i64
                    && stamp == modified_ns(&before)
                {
                    if let Some(summary) = decode(cached.as_deref(), &path) {
                        results.push(Some(summary));
                        continue;
                    }
                }
                // Retry under a fresh lease when this file needs the next batch.
                if !batch.is_empty() && before.len() > remaining {
                    paths.push_front(path);
                    break;
                }
                let bytes = match read_recording_bytes(&path) {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        // Retry transient file access failures on the next refresh.
                        results.push(Some(RecordingSummary::unreadable(path, error)));
                        continue;
                    }
                };
                // A writer can grow a file between metadata and the read.
                if !batch.is_empty() && bytes.len() as u64 > remaining {
                    paths.push_front(path);
                    break;
                }
                remaining = remaining.saturating_sub(bytes.len() as u64);
                batch.push(PendingSummary {
                    index: results.len(),
                    path,
                    bytes,
                    before,
                    key,
                    size,
                    stamp,
                });
                results.push(None);
                if batch.len() == MAX_FILES || remaining == 0 {
                    break;
                }
            }
            // The lease ends with each read. Workers only parse owned bytes.
            let parsed = batch
                .into_par_iter()
                .map(|job| {
                    let summary = match InspectedRecording::from_bytes(root, &job.path, &job.bytes)
                    {
                        Ok(inspected) => inspected.summary(job.path),
                        Err(error) => RecordingSummary::unreadable(job.path, error),
                    };
                    (job.index, summary, job.before, job.key, job.size, job.stamp)
                })
                .collect::<Vec<_>>();
            for (index, summary, before, key, size, stamp) in parsed {
                if size == before.len() as i64 && stamp == modified_ns(&before) {
                    updates.push((
                        index,
                        before,
                        key,
                        serde_json::to_string(&summary).map_err(|e| e.to_string())?,
                    ));
                }
                results[index] = Some(summary);
            }
        }
    }
    let results: Vec<_> = results
        .into_iter()
        .map(|s| s.expect("every batch completed"))
        .collect();
    if !updates.is_empty() {
        let _lease = lock_library(database)?;
        // A recording may have been archived or replaced while workers parsed it.
        let policy = archive_policy_for_db(root, &db)?;
        let tx = db.transaction().map_err(database_error)?;
        {
            let mut update = tx
                .prepare(
                    "UPDATE library_catalog SET version=?5,summary=?6
                 WHERE library=?1 AND relative=?2 AND size=?3 AND modified_ns=?4",
                )
                .map_err(database_error)?;
            for (index, before, key, encoded) in updates {
                let path = &results[index].path;
                if policy.archived(root, path) || !unchanged(path, &before) {
                    continue;
                }
                update
                    .execute(params![
                        scope,
                        key,
                        before.len() as i64,
                        modified_ns(&before),
                        VERSION,
                        encoded
                    ])
                    .map_err(database_error)?;
            }
        }
        tx.commit().map_err(database_error)?;
    }
    Ok(results)
}

// A deliberate preview can fill in a pre-catalog archive. Do not replace a
// known archived fingerprint or its historical flight keys with changed data.
pub(in crate::library) fn cache_preview(
    root: &Path,
    database: &Path,
    summary: &RecordingSummary,
    before: &fs::Metadata,
) -> Result<(), String> {
    let Ok(relative) = summary.path.strip_prefix(root) else {
        return Ok(());
    };
    if !valid_relative(relative) {
        return Ok(());
    }
    let _lease = lock_library(database)?;
    if !unchanged(&summary.path, before) {
        return Ok(());
    }
    let db = connect(database)?;
    let archived = relative.iter().any(crate::library::is_archive_name)
        || archive_policy_for_db(root, &db)?.archived(root, &summary.path);
    let encoded = serde_json::to_string(summary).map_err(|e| e.to_string())?;
    db.execute(
        "UPDATE library_catalog SET version=?3,summary=?4,size=?5,modified_ns=?6
         WHERE library=?1 AND relative=?2 AND (NOT ?7 OR summary IS NULL)",
        params![
            root_key(root),
            path_key(relative),
            VERSION,
            encoded,
            before.len() as i64,
            modified_ns(before),
            archived
        ],
    )
    .map_err(database_error)?;
    Ok(())
}
