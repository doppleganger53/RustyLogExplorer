//! Persistent incremental Model Library, backup timelines, fleet diagnostics, and standards (#170, #173, #174).
use super::background;
use super::diagnostics::{self, ModelDiagnosticsReport};
use super::standards::{
    self, ModelForStandards, ModelStandardsProfile, StandardDefinition, StandardsComparisonReport,
};
use crate::library::state::data_dir;
use crate::site_data::{path_key, root_key};
use ethos_model::timeline::BackupHistory;
use ethos_model::{open_zip_model, zip_model_members, Model, TelemetryCoverage};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;

const INDEX_VERSION: i64 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RootKind {
    Models,
    Backups,
}

impl RootKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Models => "models",
            Self::Backups => "backups",
        }
    }

    fn from_str(s: &str) -> Self {
        if s == "backups" {
            Self::Backups
        } else {
            Self::Models
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelRootEntry {
    pub root_key: String,
    pub path: String,
    pub kind: RootKind,
    pub model_count: usize,
    pub backup_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelBackupSnapshot {
    pub date: String,
    pub path: String,
    pub member: Option<String>,
    pub label: String,
    pub ambiguous: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexedModelSummary {
    pub name: String,
    pub board: String,
    pub ethos_version: String,
    pub format: String,
    pub coverage_percent: u8,
    pub coverage_label: String,
    pub editable: bool,
    pub broken_count: usize,
    pub unused_count: usize,
    pub unverified_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexedModelEntry {
    pub source_key: String,
    pub model_key: String,
    pub root_key: String,
    pub root_path: String,
    pub path: String,
    pub archive_member: Option<String>,
    pub modified_ms: Option<f64>,
    pub name: String,
    pub board: String,
    pub ethos_version: String,
    pub format: String,
    pub coverage_percent: u8,
    pub coverage_label: String,
    pub editable: bool,
    pub duplicate_name: bool,
    pub pinned: bool,
    pub last_opened_ms: Option<i64>,
    pub linked_aircraft: Option<String>,
    pub suggested_aircraft: Option<String>,
    pub backup_count: usize,
    pub backups: Vec<ModelBackupSnapshot>,
    pub broken_count: usize,
    pub unused_count: usize,
    pub unverified_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnreadableModelEntry {
    pub source_key: String,
    pub root_path: String,
    pub path: String,
    pub archive_member: Option<String>,
    pub kind: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexStats {
    pub total_models: usize,
    pub cached_count: usize,
    pub redecoded_count: usize,
    pub removed_count: usize,
    pub unreadable_count: usize,
    pub backup_snapshot_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelLibrarySnapshot {
    pub roots: Vec<ModelRootEntry>,
    pub models: Vec<IndexedModelEntry>,
    pub unreadable: Vec<UnreadableModelEntry>,
    pub stats: IndexStats,
    pub telemetry_aircraft: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FleetModelDiagnosticsEntry {
    pub source_key: String,
    pub path: String,
    pub archive_member: Option<String>,
    pub name: String,
    pub board: String,
    pub format: String,
    pub coverage_percent: u8,
    pub coverage_label: String,
    pub report: ModelDiagnosticsReport,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FleetDiagnosticsSnapshot {
    pub models: Vec<FleetModelDiagnosticsEntry>,
    pub total_models: usize,
    pub broken_count: usize,
    pub unused_count: usize,
    pub unverified_count: usize,
    pub clean_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedRow {
    source_key: String,
    root_key: String,
    path: String,
    archive_member: Option<String>,
    file_size: i64,
    modified_ns: Option<i64>,
    status: String,
    summary_json: String,
    diagnostics_json: Option<String>,
    standards_json: Option<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn modified_ns_and_ms(meta: &fs::Metadata) -> (Option<i64>, Option<f64>) {
    let Ok(time) = meta.modified() else {
        return (None, None);
    };
    let Ok(dur) = time.duration_since(UNIX_EPOCH) else {
        return (None, None);
    };
    let ns = dur.as_nanos().min(i64::MAX as u128) as i64;
    let ms = dur.as_secs_f64() * 1000.0;
    (Some(ns), Some(ms))
}

fn source_key(path: &Path, member: Option<&str>) -> String {
    match member {
        Some(m) => format!("{}::{}", path_key(path), m),
        None => path_key(path),
    }
}

fn model_identity_key(name: &str, board: &str, fallback_key: &str) -> String {
    let norm = name.trim().to_lowercase();
    if norm.is_empty() {
        format!("path:{fallback_key}")
    } else {
        format!("{}::{}", norm, board.trim().to_lowercase())
    }
}

fn normalize_aircraft_name(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .replace(['_', '-'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn lock_models(database: &Path) -> Result<File, String> {
    if let Some(parent) = database.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Could not create data directory: {e}"))?;
    }
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(database.with_extension("models.lock"))
        .map_err(|e| format!("Could not open Model Library lock: {e}"))?;
    lock.lock()
        .map_err(|e| format!("Could not lock Model Library state: {e}"))?;
    Ok(lock)
}

pub(crate) struct ModelStore {
    db: Connection,
    _lock: File,
}

impl ModelStore {
    pub(crate) fn open(database: &Path) -> Result<Self, String> {
        let lock = lock_models(database)?;
        let db = Connection::open(database).map_err(|e| format!("Could not open DB: {e}"))?;
        db.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("Could not configure DB timeout: {e}"))?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS model_roots (
                root_key TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                kind TEXT NOT NULL,
                added_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS model_index_cache (
                source_key TEXT PRIMARY KEY,
                root_key TEXT NOT NULL,
                path TEXT NOT NULL,
                archive_member TEXT,
                file_size INTEGER NOT NULL,
                modified_ns INTEGER,
                index_version INTEGER NOT NULL,
                status TEXT NOT NULL,
                summary_json TEXT NOT NULL,
                diagnostics_json TEXT,
                standards_json TEXT
            );
            CREATE TABLE IF NOT EXISTS model_preferences (
                model_key TEXT PRIMARY KEY,
                pinned INTEGER NOT NULL DEFAULT 0,
                last_opened_ms INTEGER
            );
            CREATE TABLE IF NOT EXISTS model_aircraft_links (
                model_key TEXT PRIMARY KEY,
                aircraft TEXT NOT NULL DEFAULT '',
                dismissed_suggestion TEXT
            );
            CREATE TABLE IF NOT EXISTS model_standards (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL,
                roles_json TEXT NOT NULL,
                updated_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS model_backup_cache (
                backup_key TEXT PRIMARY KEY,
                root_key TEXT NOT NULL,
                norm_name TEXT NOT NULL,
                snapshot_json TEXT NOT NULL
            );",
        )
        .map_err(|e| format!("Could not initialize Model Library schema: {e}"))?;
        Ok(Self { db, _lock: lock })
    }

    pub(crate) fn add_root(&self, path: &Path, kind: RootKind) -> Result<(), String> {
        let rk = root_key(path);
        let display = path.to_string_lossy().into_owned();
        self.db
            .execute(
                "INSERT INTO model_roots(root_key, path, kind, added_ms) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(root_key) DO UPDATE SET path=excluded.path, kind=excluded.kind",
                params![rk, display, kind.as_str(), now_ms()],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn remove_root(&self, rk: &str) -> Result<(), String> {
        self.db
            .execute("DELETE FROM model_roots WHERE root_key=?1", params![rk])
            .map_err(|e| e.to_string())?;
        self.db
            .execute(
                "DELETE FROM model_index_cache WHERE root_key=?1",
                params![rk],
            )
            .map_err(|e| e.to_string())?;
        self.db
            .execute(
                "DELETE FROM model_backup_cache WHERE root_key=?1",
                params![rk],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn list_roots(&self) -> Result<Vec<(String, String, RootKind)>, String> {
        let mut stmt = self
            .db
            .prepare("SELECT root_key, path, kind FROM model_roots ORDER BY added_ms ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    RootKind::from_str(&row.get::<_, String>(2)?),
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub(crate) fn set_pin(&self, model_key: &str, pinned: bool) -> Result<(), String> {
        self.db
            .execute(
                "INSERT INTO model_preferences(model_key, pinned) VALUES (?1, ?2)
                 ON CONFLICT(model_key) DO UPDATE SET pinned=excluded.pinned",
                params![model_key, if pinned { 1 } else { 0 }],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn mark_opened(&self, model_key: &str) -> Result<(), String> {
        self.db
            .execute(
                "INSERT INTO model_preferences(model_key, pinned, last_opened_ms) VALUES (?1, 0, ?2)
                 ON CONFLICT(model_key) DO UPDATE SET last_opened_ms=excluded.last_opened_ms",
                params![model_key, now_ms()],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn set_aircraft_link(
        &self,
        model_key: &str,
        aircraft: Option<&str>,
        dismissed_suggestion: Option<&str>,
    ) -> Result<(), String> {
        if let Some(dismissed) = dismissed_suggestion {
            self.db
                .execute(
                    "INSERT INTO model_aircraft_links(model_key, aircraft, dismissed_suggestion) VALUES (?1, '', ?2)
                     ON CONFLICT(model_key) DO UPDATE SET dismissed_suggestion=excluded.dismissed_suggestion",
                    params![model_key, dismissed],
                )
                .map_err(|e| e.to_string())?;
        } else {
            let name = aircraft.unwrap_or("").trim();
            self.db
                .execute(
                    "INSERT INTO model_aircraft_links(model_key, aircraft, dismissed_suggestion) VALUES (?1, ?2, NULL)
                     ON CONFLICT(model_key) DO UPDATE SET aircraft=excluded.aircraft, dismissed_suggestion=NULL",
                    params![model_key, name],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn preferences_map(&self) -> Result<BTreeMap<String, (bool, Option<i64>)>, String> {
        let mut stmt = self
            .db
            .prepare("SELECT model_key, pinned, last_opened_ms FROM model_preferences")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((r.get(0)?, (r.get::<_, i64>(1)? != 0, r.get(2)?)))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<BTreeMap<_, _>, _>>()
            .map_err(|e| e.to_string())
    }

    fn links_map(&self) -> Result<BTreeMap<String, (Option<String>, Option<String>)>, String> {
        let mut stmt = self
            .db
            .prepare("SELECT model_key, aircraft, dismissed_suggestion FROM model_aircraft_links")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let aircraft: String = r.get(1)?;
                let linked = (!aircraft.trim().is_empty()).then_some(aircraft);
                Ok((r.get(0)?, (linked, r.get(2)?)))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<BTreeMap<_, _>, _>>()
            .map_err(|e| e.to_string())
    }

    fn known_telemetry_aircraft(&self, extra: &[String]) -> Vec<String> {
        let mut set: BTreeSet<String> = extra
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
        for table in ["library_aircraft", "library_catalog"] {
            let exists: bool = self
                .db
                .query_row(
                    "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type='table' AND name=?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap_or(false);
            if !exists {
                continue;
            }
            if let Ok(mut stmt) = self.db.prepare(&format!(
                "SELECT DISTINCT model FROM {table} WHERE model <> ''"
            )) {
                if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                    for name in rows.flatten() {
                        let trimmed = name.trim();
                        if !trimmed.is_empty() {
                            set.insert(trimmed.to_owned());
                        }
                    }
                }
            }
        }
        set.into_iter().collect()
    }

    fn cached_rows(&self) -> Result<Vec<CachedRow>, String> {
        let mut stmt = self
            .db
            .prepare(
                "SELECT source_key, root_key, path, archive_member, file_size, modified_ns,
                        status, summary_json, diagnostics_json, standards_json
                 FROM model_index_cache WHERE index_version=?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![INDEX_VERSION], |r| {
                Ok(CachedRow {
                    source_key: r.get(0)?,
                    root_key: r.get(1)?,
                    path: r.get(2)?,
                    archive_member: r.get(3)?,
                    file_size: r.get(4)?,
                    modified_ns: r.get(5)?,
                    status: r.get(6)?,
                    summary_json: r.get(7)?,
                    diagnostics_json: r.get(8)?,
                    standards_json: r.get(9)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    fn upsert_cache_row(&self, row: &CachedRow) -> Result<(), String> {
        self.db
            .execute(
                "INSERT INTO model_index_cache(
                    source_key, root_key, path, archive_member, file_size, modified_ns,
                    index_version, status, summary_json, diagnostics_json, standards_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(source_key) DO UPDATE SET
                    root_key=excluded.root_key, path=excluded.path, archive_member=excluded.archive_member,
                    file_size=excluded.file_size, modified_ns=excluded.modified_ns,
                    index_version=excluded.index_version, status=excluded.status,
                    summary_json=excluded.summary_json, diagnostics_json=excluded.diagnostics_json,
                    standards_json=excluded.standards_json",
                params![
                    row.source_key,
                    row.root_key,
                    row.path,
                    row.archive_member,
                    row.file_size,
                    row.modified_ns,
                    INDEX_VERSION,
                    row.status,
                    row.summary_json,
                    row.diagnostics_json,
                    row.standards_json,
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn list_standards(&self) -> Result<Vec<StandardDefinition>, String> {
        let mut all = standards::builtin_standards();
        let mut stmt = self
            .db
            .prepare("SELECT id, name, description, roles_json FROM model_standards ORDER BY updated_ms DESC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let roles_json: String = r.get(3)?;
                let roles = serde_json::from_str(&roles_json).unwrap_or_default();
                Ok(StandardDefinition {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    builtin: false,
                    roles,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            all.push(row.map_err(|e| e.to_string())?);
        }
        Ok(all)
    }

    pub(crate) fn save_standard(
        &self,
        def: &StandardDefinition,
    ) -> Result<StandardDefinition, String> {
        if def.name.trim().is_empty() || def.roles.is_empty() {
            return Err("Standard name and at least one function are required.".into());
        }
        let id = if def.id.trim().is_empty() || def.builtin {
            format!("custom-{}", now_ms())
        } else {
            def.id.trim().to_owned()
        };
        let roles_json = serde_json::to_string(&def.roles).map_err(|e| e.to_string())?;
        self.db
            .execute(
                "INSERT INTO model_standards(id, name, description, roles_json, updated_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET
                    name=excluded.name, description=excluded.description,
                    roles_json=excluded.roles_json, updated_ms=excluded.updated_ms",
                params![
                    id,
                    def.name.trim(),
                    def.description.trim(),
                    roles_json,
                    now_ms()
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(StandardDefinition {
            id,
            name: def.name.trim().to_owned(),
            description: def.description.trim().to_owned(),
            builtin: false,
            roles: def.roles.clone(),
        })
    }

    pub(crate) fn delete_standard(&self, id: &str) -> Result<(), String> {
        self.db
            .execute("DELETE FROM model_standards WHERE id=?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn save_backups(
        &self,
        entries: &[(String, String, ModelBackupSnapshot)],
    ) -> Result<(), String> {
        self.db
            .execute("DELETE FROM model_backup_cache", [])
            .map_err(|e| e.to_string())?;
        for (rk, norm_name, snap) in entries {
            let key = format!(
                "{rk}::{norm_name}::{}::{}::{}",
                snap.date,
                snap.path,
                snap.member.as_deref().unwrap_or("")
            );
            let json = serde_json::to_string(snap).map_err(|e| e.to_string())?;
            self.db
                .execute(
                    "INSERT INTO model_backup_cache(backup_key, root_key, norm_name, snapshot_json)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(backup_key) DO UPDATE SET
                        root_key=excluded.root_key, norm_name=excluded.norm_name,
                        snapshot_json=excluded.snapshot_json",
                    params![key, rk, norm_name, json],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn cached_backups(&self) -> Result<BTreeMap<String, Vec<ModelBackupSnapshot>>, String> {
        let mut stmt = self
            .db
            .prepare("SELECT norm_name, snapshot_json FROM model_backup_cache")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map: BTreeMap<String, Vec<ModelBackupSnapshot>> = BTreeMap::new();
        for row in rows {
            let (norm_name, json) = row.map_err(|e| e.to_string())?;
            if let Ok(snap) = serde_json::from_str::<ModelBackupSnapshot>(&json) {
                map.entry(norm_name).or_default().push(snap);
            }
        }
        for list in map.values_mut() {
            list.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| a.path.cmp(&b.path)));
        }
        Ok(map)
    }

    pub(crate) fn load_cached(
        &self,
        extra_aircraft: &[String],
    ) -> Result<ModelLibrarySnapshot, String> {
        let roots = self.list_roots()?;
        let cached = self.cached_rows()?;
        let backups = self.cached_backups()?;
        self.build_snapshot(&roots, &cached, 0, 0, 0, &backups, extra_aircraft)
    }

    pub(crate) fn scan_and_sync(
        &self,
        extra_aircraft: &[String],
    ) -> Result<ModelLibrarySnapshot, String> {
        let roots = self.list_roots()?;
        let existing = self.cached_rows()?;
        let mut by_file: BTreeMap<(String, String), Vec<CachedRow>> = BTreeMap::new();
        for row in existing {
            by_file
                .entry((row.root_key.clone(), path_key(Path::new(&row.path))))
                .or_default()
                .push(row);
        }

        let mut next_rows: Vec<CachedRow> = Vec::new();
        let mut seen_keys: BTreeSet<String> = BTreeSet::new();
        let mut cached_count = 0usize;
        let mut redecoded_count = 0usize;
        let mut backup_histories: Vec<(String, BackupHistory)> = Vec::new();

        for (rk, root_path_str, kind) in &roots {
            let root_path = PathBuf::from(root_path_str);
            if !root_path.exists() {
                continue;
            }
            if *kind == RootKind::Backups {
                if let Ok(hist) = BackupHistory::scan_for_health(&root_path) {
                    backup_histories.push((rk.clone(), hist));
                }
                continue;
            }
            let files = collect_model_files(&root_path);
            for file_path in files {
                let Ok(meta) = fs::metadata(&file_path) else {
                    continue;
                };
                let size = meta.len() as i64;
                let (mod_ns, _) = modified_ns_and_ms(&meta);
                let file_k = (rk.clone(), path_key(&file_path));
                if let Some(prev_rows) = by_file.get(&file_k) {
                    if !prev_rows.is_empty()
                        && prev_rows
                            .iter()
                            .all(|r| r.file_size == size && r.modified_ns == mod_ns)
                    {
                        for r in prev_rows {
                            seen_keys.insert(r.source_key.clone());
                            next_rows.push(r.clone());
                        }
                        cached_count += prev_rows.len();
                        continue;
                    }
                }
                let decoded = decode_file_entries(rk, &file_path, size, mod_ns);
                redecoded_count += decoded.len();
                for r in decoded {
                    seen_keys.insert(r.source_key.clone());
                    self.upsert_cache_row(&r)?;
                    next_rows.push(r);
                }
            }
        }

        // Prune removed files from cache.
        let mut removed_count = 0usize;
        for row in self.cached_rows()? {
            if !seen_keys.contains(&row.source_key) {
                self.db
                    .execute(
                        "DELETE FROM model_index_cache WHERE source_key=?1",
                        params![row.source_key],
                    )
                    .map_err(|e| e.to_string())?;
                removed_count += 1;
            }
        }

        let (backups_by_model, backup_rows) = match_backups(&backup_histories);
        self.save_backups(&backup_rows)?;
        self.build_snapshot(
            &roots,
            &next_rows,
            cached_count,
            redecoded_count,
            removed_count,
            &backups_by_model,
            extra_aircraft,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build_snapshot(
        &self,
        roots: &[(String, String, RootKind)],
        rows: &[CachedRow],
        cached_count: usize,
        redecoded_count: usize,
        removed_count: usize,
        backups_by_model: &BTreeMap<String, Vec<ModelBackupSnapshot>>,
        extra_aircraft: &[String],
    ) -> Result<ModelLibrarySnapshot, String> {
        let root_paths: BTreeMap<&str, &str> = roots
            .iter()
            .map(|(rk, p, _)| (rk.as_str(), p.as_str()))
            .collect();
        let prefs = self.preferences_map()?;
        let links = self.links_map()?;
        let telemetry_aircraft = self.known_telemetry_aircraft(extra_aircraft);
        let norm_aircraft: BTreeMap<String, String> = telemetry_aircraft
            .iter()
            .map(|a| (normalize_aircraft_name(a), a.clone()))
            .collect();

        let mut models = Vec::new();
        let mut unreadable = Vec::new();
        let mut root_model_counts: BTreeMap<String, usize> = BTreeMap::new();

        for row in rows {
            let root_path = root_paths
                .get(row.root_key.as_str())
                .copied()
                .unwrap_or("")
                .to_owned();
            if row.status != "ok" {
                let reason = serde_json::from_str::<String>(&row.summary_json)
                    .unwrap_or_else(|_| row.summary_json.clone());
                unreadable.push(UnreadableModelEntry {
                    source_key: row.source_key.clone(),
                    root_path,
                    path: row.path.clone(),
                    archive_member: row.archive_member.clone(),
                    kind: row.status.clone(),
                    reason,
                });
                continue;
            }
            let Ok(summary) = serde_json::from_str::<IndexedModelSummary>(&row.summary_json) else {
                continue;
            };
            *root_model_counts.entry(row.root_key.clone()).or_default() += 1;
            let mkey = model_identity_key(&summary.name, &summary.board, &row.source_key);
            let (pinned, last_opened_ms) = prefs.get(&mkey).copied().unwrap_or((false, None));
            let (linked_aircraft, dismissed) = links.get(&mkey).cloned().unwrap_or((None, None));
            let suggested_aircraft = if linked_aircraft.is_none() {
                let norm = normalize_aircraft_name(&summary.name);
                norm_aircraft
                    .get(&norm)
                    .filter(|cand| dismissed.as_deref() != Some(cand.as_str()))
                    .cloned()
            } else {
                None
            };
            let mod_ms = row.modified_ns.map(|ns| (ns as f64) / 1_000_000.0);
            let norm_name = summary.name.trim().to_lowercase();
            let backups = backups_by_model
                .get(&mkey)
                .or_else(|| backups_by_model.get(&norm_name))
                .cloned()
                .unwrap_or_default();

            models.push(IndexedModelEntry {
                source_key: row.source_key.clone(),
                model_key: mkey,
                root_key: row.root_key.clone(),
                root_path,
                path: row.path.clone(),
                archive_member: row.archive_member.clone(),
                modified_ms: mod_ms,
                name: summary.name,
                board: summary.board,
                ethos_version: summary.ethos_version,
                format: summary.format,
                coverage_percent: summary.coverage_percent,
                coverage_label: summary.coverage_label,
                editable: summary.editable,
                duplicate_name: false,
                pinned,
                last_opened_ms,
                linked_aircraft,
                suggested_aircraft,
                backup_count: backups.len(),
                backups,
                broken_count: summary.broken_count,
                unused_count: summary.unused_count,
                unverified_count: summary.unverified_count,
            });
        }

        // Flag duplicate model names across radios or folders.
        let mut name_counts: BTreeMap<String, usize> = BTreeMap::new();
        for m in &models {
            let norm = m.name.trim().to_lowercase();
            if !norm.is_empty() {
                *name_counts.entry(norm).or_default() += 1;
            }
        }
        for m in &mut models {
            let norm = m.name.trim().to_lowercase();
            if name_counts.get(&norm).copied().unwrap_or(0) > 1 {
                m.duplicate_name = true;
            }
        }

        let backup_snapshot_count: usize = backups_by_model
            .values()
            .flat_map(|v| v.iter().map(|s| format!("{}|{}", s.date, s.path)))
            .collect::<BTreeSet<_>>()
            .len();

        let root_entries = roots
            .iter()
            .map(|(rk, path, kind)| ModelRootEntry {
                root_key: rk.clone(),
                path: path.clone(),
                kind: *kind,
                model_count: root_model_counts.get(rk).copied().unwrap_or(0),
                backup_count: if *kind == RootKind::Backups {
                    backup_snapshot_count
                } else {
                    0
                },
            })
            .collect();

        Ok(ModelLibrarySnapshot {
            roots: root_entries,
            stats: IndexStats {
                total_models: models.len(),
                cached_count,
                redecoded_count,
                removed_count,
                unreadable_count: unreadable.len(),
                backup_snapshot_count,
            },
            models,
            unreadable,
            telemetry_aircraft,
        })
    }

    pub(crate) fn fleet_diagnostics(&self) -> Result<FleetDiagnosticsSnapshot, String> {
        let rows = self.cached_rows()?;
        let mut models = Vec::new();
        let mut broken_count = 0usize;
        let mut unused_count = 0usize;
        let mut unverified_count = 0usize;
        let mut clean_count = 0usize;

        for row in rows {
            if row.status != "ok" {
                continue;
            }
            let Ok(summary) = serde_json::from_str::<IndexedModelSummary>(&row.summary_json) else {
                continue;
            };
            let report = row
                .diagnostics_json
                .as_deref()
                .and_then(|j| serde_json::from_str::<ModelDiagnosticsReport>(j).ok())
                .unwrap_or_default();
            broken_count += report.broken_count;
            unused_count += report.unused_count;
            unverified_count += report.unverified_count;
            if report.findings.is_empty() {
                clean_count += 1;
            }
            models.push(FleetModelDiagnosticsEntry {
                source_key: row.source_key,
                path: row.path,
                archive_member: row.archive_member,
                name: summary.name,
                board: summary.board,
                format: summary.format,
                coverage_percent: summary.coverage_percent,
                coverage_label: summary.coverage_label,
                report,
            });
        }
        models.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        let total_models = models.len();
        Ok(FleetDiagnosticsSnapshot {
            models,
            total_models,
            broken_count,
            unused_count,
            unverified_count,
            clean_count,
        })
    }

    pub(crate) fn compare_standards(
        &self,
        reference_key: &str,
        target_keys: &[String],
        standard_id: &str,
    ) -> Result<StandardsComparisonReport, String> {
        let standards = self.list_standards()?;
        let standard = standards
            .into_iter()
            .find(|s| s.id == standard_id)
            .ok_or_else(|| format!("Standard '{standard_id}' was not found."))?;
        let rows = self.cached_rows()?;
        let mut by_key: BTreeMap<String, ModelForStandards> = BTreeMap::new();
        for row in rows {
            if row.status != "ok" {
                continue;
            }
            let Ok(summary) = serde_json::from_str::<IndexedModelSummary>(&row.summary_json) else {
                continue;
            };
            let profile = row
                .standards_json
                .as_deref()
                .and_then(|j| serde_json::from_str::<ModelStandardsProfile>(j).ok())
                .unwrap_or_default();
            by_key.insert(
                row.source_key.clone(),
                ModelForStandards {
                    source_key: row.source_key,
                    name: summary.name,
                    board: summary.board,
                    profile,
                },
            );
        }
        let reference = by_key
            .get(reference_key)
            .ok_or_else(|| "Select a valid reference model.".to_owned())?;
        let targets: Vec<ModelForStandards> = target_keys
            .iter()
            .filter_map(|k| {
                if k == reference_key {
                    return None;
                }
                by_key.get(k).map(|m| ModelForStandards {
                    source_key: m.source_key.clone(),
                    name: m.name.clone(),
                    board: m.board.clone(),
                    profile: m.profile.clone(),
                })
            })
            .collect();
        Ok(standards::compare_standards(reference, &targets, &standard))
    }
}

fn collect_model_files(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut stack = vec![root.to_owned()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file() {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(str::to_ascii_lowercase);
                if matches!(ext.as_deref(), Some("bin" | "zip")) {
                    files.push(path);
                }
            }
        }
    }
    files.sort();
    files
}

fn summarize_decoded(
    model: &Model,
    editable: bool,
) -> (
    IndexedModelSummary,
    ModelDiagnosticsReport,
    ModelStandardsProfile,
) {
    let name = model
        .field("model.name")
        .map(|f| f.value.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unnamed model".into());
    let board = model
        .field("header.board")
        .map(|f| f.value.clone())
        .unwrap_or_else(|| "Unknown".into());
    let format = model
        .field("header.format")
        .map(|f| f.value.clone())
        .unwrap_or_else(|| "Unknown".into());
    let ethos_version = model
        .field("header.version")
        .map(|f| f.value.clone())
        .unwrap_or_else(|| format.clone());

    let sg = model.signal_graph();
    let stop = model.decode_stop().is_some();
    let tel_complete = matches!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { .. }
    );
    let mixes_complete = sg.coverage.declared_mixes == Some(sg.coverage.decoded_mixes)
        && sg.coverage.partial_mixes.is_empty();

    let (coverage_percent, coverage_label) = if !stop && tel_complete && mixes_complete {
        (100, "Full".into())
    } else if !stop && (tel_complete || mixes_complete) {
        (85, "Partial".into())
    } else if let Some(declared) = sg.coverage.declared_mixes.filter(|&d| d > 0) {
        let pct = ((sg.coverage.decoded_mixes * 70) / declared).clamp(25, 80) as u8;
        (pct, "Partial".into())
    } else {
        (50, "Partial".into())
    };

    let diag = diagnostics::analyze_model(model);
    let profile = standards::extract_profile(model);

    let summary = IndexedModelSummary {
        name,
        board,
        ethos_version,
        format,
        coverage_percent,
        coverage_label,
        editable,
        broken_count: diag.broken_count,
        unused_count: diag.unused_count,
        unverified_count: diag.unverified_count,
    };
    (summary, diag, profile)
}

fn decode_file_entries(rk: &str, path: &Path, size: i64, mod_ns: Option<i64>) -> Vec<CachedRow> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if ext.as_deref() == Some("zip") {
        let members = match zip_model_members(path) {
            Ok(m) => m,
            Err(err) => {
                return vec![CachedRow {
                    source_key: source_key(path, None),
                    root_key: rk.to_owned(),
                    path: path.to_string_lossy().into_owned(),
                    archive_member: None,
                    file_size: size,
                    modified_ns: mod_ns,
                    status: "unreadable".into(),
                    summary_json: serde_json::to_string(&err.to_string()).unwrap_or_default(),
                    diagnostics_json: None,
                    standards_json: None,
                }];
            }
        };
        if members.is_empty() {
            return Vec::new();
        }
        return members
            .into_iter()
            .map(|member| match open_zip_model(path, &member) {
                Ok(model) => ok_cache_row(rk, path, Some(member), size, mod_ns, &model, false),
                Err(err) => error_cache_row(rk, path, Some(member), size, mod_ns, &err),
            })
            .collect();
    }

    match Model::open(path) {
        Ok(model) => {
            let editable = model.supports_sensor_edits();
            vec![ok_cache_row(rk, path, None, size, mod_ns, &model, editable)]
        }
        Err(err) => vec![error_cache_row(rk, path, None, size, mod_ns, &err)],
    }
}

fn ok_cache_row(
    rk: &str,
    path: &Path,
    member: Option<String>,
    size: i64,
    mod_ns: Option<i64>,
    model: &Model,
    editable: bool,
) -> CachedRow {
    let (summary, diag, profile) = summarize_decoded(model, editable);
    CachedRow {
        source_key: source_key(path, member.as_deref()),
        root_key: rk.to_owned(),
        path: path.to_string_lossy().into_owned(),
        archive_member: member,
        file_size: size,
        modified_ns: mod_ns,
        status: "ok".into(),
        summary_json: serde_json::to_string(&summary).unwrap_or_default(),
        diagnostics_json: Some(serde_json::to_string(&diag).unwrap_or_default()),
        standards_json: Some(serde_json::to_string(&profile).unwrap_or_default()),
    }
}

fn error_cache_row(
    rk: &str,
    path: &Path,
    member: Option<String>,
    size: i64,
    mod_ns: Option<i64>,
    err: &ethos_model::Error,
) -> CachedRow {
    let status = match err {
        ethos_model::Error::Unsupported { .. } => "unsupported",
        _ => "unreadable",
    };
    CachedRow {
        source_key: source_key(path, member.as_deref()),
        root_key: rk.to_owned(),
        path: path.to_string_lossy().into_owned(),
        archive_member: member,
        file_size: size,
        modified_ns: mod_ns,
        status: status.into(),
        summary_json: serde_json::to_string(&err.to_string()).unwrap_or_default(),
        diagnostics_json: None,
        standards_json: None,
    }
}

fn match_backups(
    histories: &[(String, BackupHistory)],
) -> (
    BTreeMap<String, Vec<ModelBackupSnapshot>>,
    Vec<(String, String, ModelBackupSnapshot)>,
) {
    let mut map: BTreeMap<String, Vec<ModelBackupSnapshot>> = BTreeMap::new();
    let mut rows: Vec<(String, String, ModelBackupSnapshot)> = Vec::new();
    for (rk, hist) in histories {
        for snap in &hist.snapshots {
            let mut by_name: BTreeMap<String, Vec<&ethos_model::timeline::BackupModel>> =
                BTreeMap::new();
            for m in &snap.models {
                by_name
                    .entry(m.name.trim().to_lowercase())
                    .or_default()
                    .push(m);
            }
            for (norm_name, candidates) in by_name {
                let ambiguous = candidates.len() > 1;
                for m in candidates {
                    let file_label = m.archive_member.clone().unwrap_or_else(|| {
                        m.path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("model.bin")
                            .to_owned()
                    });
                    let entry = ModelBackupSnapshot {
                        date: snap.date.clone(),
                        path: m.path.to_string_lossy().into_owned(),
                        member: m.archive_member.clone(),
                        label: file_label,
                        ambiguous,
                    };
                    rows.push((rk.clone(), norm_name.clone(), entry.clone()));
                    map.entry(norm_name.clone()).or_default().push(entry);
                }
            }
        }
    }
    for list in map.values_mut() {
        list.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| a.path.cmp(&b.path)));
    }
    (map, rows)
}

#[tauri::command]
pub(crate) async fn models_library_load(
    telemetry_aircraft: Option<Vec<String>>,
    app: AppHandle,
) -> Result<ModelLibrarySnapshot, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let aircraft = telemetry_aircraft.unwrap_or_default();
    background(move || ModelStore::open(&database)?.load_cached(&aircraft)).await
}

#[tauri::command]
pub(crate) async fn models_library_scan(
    telemetry_aircraft: Option<Vec<String>>,
    app: AppHandle,
) -> Result<ModelLibrarySnapshot, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let aircraft = telemetry_aircraft.unwrap_or_default();
    background(move || ModelStore::open(&database)?.scan_and_sync(&aircraft)).await
}

#[tauri::command]
pub(crate) async fn models_library_add_root(
    path: PathBuf,
    kind: RootKind,
    telemetry_aircraft: Option<Vec<String>>,
    app: AppHandle,
) -> Result<ModelLibrarySnapshot, String> {
    if !path.is_dir() {
        return Err("Choose an existing folder.".into());
    }
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let aircraft = telemetry_aircraft.unwrap_or_default();
    background(move || {
        let store = ModelStore::open(&database)?;
        store.add_root(&path, kind)?;
        store.scan_and_sync(&aircraft)
    })
    .await
}

#[tauri::command]
pub(crate) async fn models_library_remove_root(
    root_key: String,
    telemetry_aircraft: Option<Vec<String>>,
    app: AppHandle,
) -> Result<ModelLibrarySnapshot, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let aircraft = telemetry_aircraft.unwrap_or_default();
    background(move || {
        let store = ModelStore::open(&database)?;
        store.remove_root(&root_key)?;
        store.load_cached(&aircraft)
    })
    .await
}

#[tauri::command]
pub(crate) async fn models_library_set_pin(
    model_key: String,
    pinned: bool,
    app: AppHandle,
) -> Result<(), String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || ModelStore::open(&database)?.set_pin(&model_key, pinned)).await
}

#[tauri::command]
pub(crate) async fn models_library_mark_opened(
    model_key: String,
    app: AppHandle,
) -> Result<(), String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || ModelStore::open(&database)?.mark_opened(&model_key)).await
}

#[tauri::command]
pub(crate) async fn models_library_set_aircraft_link(
    model_key: String,
    aircraft: Option<String>,
    dismissed_suggestion: Option<String>,
    app: AppHandle,
) -> Result<(), String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || {
        ModelStore::open(&database)?.set_aircraft_link(
            &model_key,
            aircraft.as_deref(),
            dismissed_suggestion.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn models_fleet_diagnostics(
    rescan: Option<bool>,
    app: AppHandle,
) -> Result<FleetDiagnosticsSnapshot, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || {
        let store = ModelStore::open(&database)?;
        if rescan == Some(true) {
            store.scan_and_sync(&[])?;
        }
        store.fleet_diagnostics()
    })
    .await
}

#[tauri::command]
pub(crate) async fn models_standards_list(
    app: AppHandle,
) -> Result<Vec<StandardDefinition>, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || ModelStore::open(&database)?.list_standards()).await
}

#[tauri::command]
pub(crate) async fn models_standards_save(
    standard: StandardDefinition,
    app: AppHandle,
) -> Result<StandardDefinition, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || ModelStore::open(&database)?.save_standard(&standard)).await
}

#[tauri::command]
pub(crate) async fn models_standards_delete(id: String, app: AppHandle) -> Result<(), String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || ModelStore::open(&database)?.delete_standard(&id)).await
}

#[tauri::command]
pub(crate) async fn models_standards_compare(
    reference_key: String,
    target_keys: Vec<String>,
    standard_id: String,
    app: AppHandle,
) -> Result<StandardsComparisonReport, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    background(move || {
        ModelStore::open(&database)?.compare_standards(&reference_key, &target_keys, &standard_id)
    })
    .await
}

#[tauri::command]
pub(crate) async fn models_export_text(path: PathBuf, content: String) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if matches!(ext.as_deref(), Some("bin" | "zip")) {
        return Err("Export reports to a .csv or .md file, never over model files.".into());
    }
    background(move || {
        fs::write(&path, content).map_err(|e| format!("Could not write export: {e}"))
    })
    .await
}
