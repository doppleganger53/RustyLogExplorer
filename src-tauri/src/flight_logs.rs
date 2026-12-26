use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use caseless::default_case_fold_str;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, AppHandle, Manager, State};

use crate::flight_archive::{self, ArchiveExclusion, ArchiveItem, ArchiveResult};
use crate::flight_detection::{self, Analysis, Candidate};
use crate::library::{
    self,
    state::{self, ArchivePolicy},
};
use crate::logbook::{self, Document, LogInfo, Overrides, Plan, Settings, Summary};

pub(crate) mod history;
pub(crate) mod trends;

#[derive(Default)]
pub(crate) struct FlightLogSession {
    review: Mutex<(u64, Option<Review>)>,
    review_job: Mutex<Option<Arc<ReviewJob>>>,
}

const REVIEW_CANCELLED: &str = "Flight review was cancelled.";

struct ReviewJob {
    request: u64,
    cancelled: AtomicBool,
}

impl ReviewJob {
    fn check(&self) -> io::Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, REVIEW_CANCELLED));
        }
        Ok(())
    }
}

impl FlightLogSession {
    pub(crate) fn invalidate_library(&self) -> Result<(), String> {
        let mut review = self.review.lock().map_err(|error| error.to_string())?;
        let mut current = self.review_job.lock().map_err(|error| error.to_string())?;
        if let Some(job) = current.take() {
            job.cancelled.store(true, Ordering::Relaxed);
        }
        *review = (review.0 + 1, None);
        Ok(())
    }

    fn begin_review(&self, request: u64) -> Result<Arc<ReviewJob>, String> {
        let mut current = self.review_job.lock().map_err(|error| error.to_string())?;
        let job = Arc::new(ReviewJob {
            request,
            cancelled: AtomicBool::new(false),
        });
        if let Some(previous) = current.replace(Arc::clone(&job)) {
            previous.cancelled.store(true, Ordering::Relaxed);
        }
        Ok(job)
    }

    fn cancel_review(&self, request: u64) -> Result<bool, String> {
        let mut current = self.review_job.lock().map_err(|error| error.to_string())?;
        let Some(job) = current.as_ref().filter(|job| job.request == request) else {
            return Ok(false);
        };
        job.cancelled.store(true, Ordering::Relaxed);
        *current = None;
        Ok(true)
    }

    fn finish_review(
        &self,
        job: &Arc<ReviewJob>,
        base_revision: u64,
        staged: Result<(Review, ReviewView), String>,
    ) -> Result<Option<ReviewView>, String> {
        let mut review = self.review.lock().map_err(|error| error.to_string())?;
        let mut current = self.review_job.lock().map_err(|error| error.to_string())?;
        if !current
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, job))
        {
            return Ok(None);
        }
        *current = None;
        if review.0 != base_revision {
            return Err("The flight log state changed. Review flights again.".into());
        }
        let (completed, view) = staged?;
        *review = (view.revision, Some(completed));
        Ok(Some(view))
    }

    fn save(&self, revision: u64, approve_rebuild: bool) -> Result<SaveReport, SaveError> {
        self.save_with(revision, |review| review.save(approve_rebuild))
    }

    fn save_with(
        &self,
        revision: u64,
        save: impl FnOnce(&Review) -> Result<SaveReport, SaveError>,
    ) -> Result<SaveReport, SaveError> {
        let mut current = self.review.lock().map_err(|error| error.to_string())?;
        let result = save(active(&mut current, revision)?);
        if matches!(&result, Ok(_) | Err(SaveError::StaleReview { .. })) {
            *current = (revision + 1, None);
        }
        result
    }
}

#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub(crate) enum ReviewProgress {
    Scanning,
    Analyzing {
        completed: usize,
        total: usize,
        aircraft: String,
        path: PathBuf,
    },
    Preparing,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Decision {
    Pending,
    Accept,
    Reject,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Catalog {
    output_dir: PathBuf,
    aircraft: Vec<String>,
    logs: Vec<LogInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceReport {
    path: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    aircraft: Option<String>,
    status: String,
    detail: String,
    rejected_segments: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewCandidate {
    #[serde(flatten)]
    candidate: Candidate,
    relative_path: PathBuf,
    decision: Decision,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReviewView {
    revision: u64,
    rebuild: bool,
    candidates: Vec<ReviewCandidate>,
    sources: Vec<SourceReport>,
    plans: Vec<Summary>,
    blockers: Vec<String>,
    archive: Vec<ArchiveItem>,
    archive_exclusions: Vec<ArchiveExclusion>,
    pending: usize,
    can_save: bool,
    ready_aircraft: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveReport {
    changed: Vec<String>,
    errors: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SaveError {
    StaleReview { message: String },
    Other { message: String },
}

impl From<String> for SaveError {
    fn from(message: String) -> Self {
        Self::Other { message }
    }
}

type Sources = BTreeMap<String, Vec<PathBuf>>;
type Snapshot = (PathBuf, Option<String>);

struct Review {
    root: PathBuf,
    database: PathBuf,
    policy: ArchivePolicy,
    archived: BTreeMap<String, logbook::ArchivedFlights>,
    output: PathBuf,
    rebuild: bool,
    settings: Option<String>,
    snapshots: BTreeMap<String, Result<Snapshot, String>>,
    scanned: BTreeMap<PathBuf, Result<Analysis, String>>,
    // Keep the canonical inventory name even for unreadable or flightless inputs.
    read_fingerprints: BTreeMap<PathBuf, (String, Option<String>)>,
    source_errors: BTreeMap<PathBuf, String>,
    decisions: BTreeMap<String, Decision>,
    plans: Vec<Plan>,
    blockers: Vec<String>,
    archive: Vec<ArchiveItem>,
    archive_exclusions: Vec<ArchiveExclusion>,
}

pub(crate) fn fingerprint(path: &Path) -> io::Result<Option<String>> {
    let mut input = match File::open(path) {
        Ok(input) => input,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(Some(
        digest
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    ))
}

fn verify_review_content(
    path: &Path,
    expected: Option<&str>,
    source: &str,
) -> Result<(), SaveError> {
    let actual = fingerprint(path)
        .map_err(|error| format!("Could not verify {}: {error}", path.display()))?;
    if actual.as_deref() == expected {
        return Ok(());
    }
    Err(SaveError::StaleReview {
        message: format!("{source} changed since review. {}", path.display()),
    })
}

fn sources(
    root: &Path,
    logs: &[LogInfo],
    policy: &ArchivePolicy,
    check: impl Fn() -> io::Result<()>,
) -> Result<Sources, String> {
    let mut groups = Sources::new();
    let mut names = logs
        .iter()
        .map(|log| (default_case_fold_str(&log.aircraft), log.aircraft.clone()))
        .collect::<BTreeMap<_, _>>();
    for path in
        library::active_recording_paths(root, policy, &check).map_err(|error| error.to_string())?
    {
        check().map_err(|error| error.to_string())?;
        let aircraft = flight_detection::infer_aircraft(&path, root);
        let name = names
            .entry(default_case_fold_str(&aircraft))
            .or_insert(aircraft);
        groups.entry(name.clone()).or_default().push(path);
    }
    Ok(groups)
}

fn decision_db(path: &Path) -> Result<Connection, String> {
    let db = Connection::open(path).map_err(|error| error.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS review_decisions (
            output_dir TEXT NOT NULL, candidate_id TEXT NOT NULL, decision TEXT NOT NULL,
            PRIMARY KEY (output_dir, candidate_id)
        );",
    )
    .map_err(|error| error.to_string())?;
    Ok(db)
}

fn stored_decisions(
    db: &Connection,
    output: &Path,
) -> rusqlite::Result<BTreeMap<String, Decision>> {
    let scope = crate::site_data::root_key(output);
    let mut query = db.prepare(
        "SELECT output_dir, candidate_id, decision FROM review_decisions
         ORDER BY output_dir = ?1, output_dir",
    )?;
    let mut rows = query.query([&scope])?;
    let mut decisions = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let original: String = row.get(0)?;
        if original != scope && crate::site_data::root_key(Path::new(&original)) != scope {
            continue;
        }
        let decision = match row.get::<_, String>(2)?.as_str() {
            "accept" => Decision::Accept,
            "reject" => Decision::Reject,
            "pending" => Decision::Pending,
            _ => continue,
        };
        decisions.insert(row.get(1)?, decision);
    }
    Ok(decisions)
}

fn remember(
    db: &mut Connection,
    output: &Path,
    id: &str,
    decision: Decision,
) -> rusqlite::Result<()> {
    let scope = crate::site_data::root_key(output);
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let aliases = {
        let mut query =
            tx.prepare("SELECT output_dir FROM review_decisions WHERE candidate_id=?1")?;
        let aliases = query.query_map([id], |row| row.get::<_, String>(0))?;
        aliases.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for alias in aliases {
        if alias == scope || crate::site_data::root_key(Path::new(&alias)) == scope {
            tx.execute(
                "DELETE FROM review_decisions WHERE output_dir=?1 AND candidate_id=?2",
                params![alias, id],
            )?;
        }
    }
    let value = match decision {
        Decision::Accept => "accept",
        Decision::Reject => "reject",
        Decision::Pending => "pending",
    };
    tx.execute(
        "INSERT INTO review_decisions VALUES (?1,?2,?3)",
        params![scope, id, value],
    )?;
    tx.commit()
}

impl Review {
    fn build(
        root: PathBuf,
        output: PathBuf,
        aircraft: Vec<String>,
        rebuild: bool,
        db: &Connection,
        job: &ReviewJob,
        report: impl Fn(ReviewProgress),
    ) -> Result<Self, String> {
        let check = || job.check().map_err(|error| error.to_string());
        check()?;
        let database = PathBuf::from(db.path().ok_or("Missing Library database path")?);
        let (policy, archived) = {
            let _lease = state::lock_library(&database)?;
            let policy = state::archive_policy_for_db(&root, db)?;
            let mut history = BTreeMap::<_, logbook::ArchivedFlights>::new();
            if rebuild {
                // A previously archived aircraft may have an active exception
                // but no cached children yet. Its history still needs protection.
                for name in &aircraft {
                    if policy.archived_model(name) {
                        history.entry(default_case_fold_str(name)).or_default();
                    }
                }
                for source in state::archived_sources(&root, db)? {
                    check()?;
                    let name = flight_detection::infer_aircraft(&source.original, &root);
                    let keys = history.entry(default_case_fold_str(&name)).or_default();
                    for flight in source.flights.into_iter().flatten() {
                        keys.insert((flight.display_start, flight.duration));
                    }
                }
            }
            (policy, history)
        };
        let groups = sources(&root, &logbook::list(&output)?, &policy, || job.check())?;
        check()?;
        let decisions = stored_decisions(db, &output).map_err(|error| error.to_string())?;
        let settings = fingerprint(&output.join(".flight-log-settings.json"))
            .map_err(|error| error.to_string())?;
        let mut review = Self {
            root,
            database,
            policy,
            archived,
            output,
            rebuild,
            settings,
            snapshots: BTreeMap::new(),
            scanned: BTreeMap::new(),
            read_fingerprints: BTreeMap::new(),
            source_errors: BTreeMap::new(),
            decisions,
            plans: Vec::new(),
            blockers: Vec::new(),
            archive: Vec::new(),
            archive_exclusions: Vec::new(),
        };

        let aircraft: BTreeSet<_> = aircraft.into_iter().collect();
        let total = aircraft
            .iter()
            .filter_map(|name| groups.get(name))
            .map(Vec::len)
            .sum();
        let mut completed = 0;
        let mut last_update = Instant::now();
        for name in aircraft {
            check()?;
            let Some(paths) = groups.get(&name) else {
                continue;
            };
            review
                .snapshots
                .insert(name.clone(), logbook::snapshot(&review.output, &name));
            let settings = logbook::load_settings(&review.output, &name)?;
            if settings.digest != review.settings {
                return Err(
                    "Telemetry settings changed during review. Review flights again.".into(),
                );
            }
            for (index, path) in paths.iter().enumerate() {
                if index == 0 || last_update.elapsed() >= Duration::from_millis(100) {
                    report(ReviewProgress::Analyzing {
                        completed,
                        total,
                        aircraft: name.clone(),
                        path: path.clone(),
                    });
                    last_update = Instant::now();
                }
                // Archive and restore share this per-file lease. A new review
                // must not read a source archived after the inventory pass.
                let _lease = state::lock_library(&review.database)?;
                check()?;
                review.verify_policy(Some(db))?;
                let analysis =
                    flight_detection::analyze_with_check(path, &name, &settings.policy, &check);
                check()?;
                let source_digest = match &analysis {
                    Ok(value) => Some(value.sha256.clone()),
                    Err(_) => {
                        review.source_errors.insert(path.clone(), name.clone());
                        fingerprint(path).ok().flatten()
                    }
                };
                review
                    .read_fingerprints
                    .insert(path.clone(), (name.clone(), source_digest));
                review.scanned.insert(path.clone(), analysis);
                completed += 1;
            }
        }
        report(ReviewProgress::Preparing);
        review.replan(&check)?;
        review.prepare_archive(db, &check)?;
        check()?;
        review.verify_policy(Some(db))?;
        Ok(review)
    }

    fn verify_policy(&self, db: Option<&Connection>) -> Result<(), String> {
        let current = match db {
            Some(db) => state::archive_policy_for_db(&self.root, db)?,
            None => state::archive_policy(&self.root, &self.database)?,
        };
        if self.policy != current {
            return Err("Library archive membership changed. Review flights again.".into());
        }
        Ok(())
    }

    fn candidates(&self) -> impl Iterator<Item = &Candidate> {
        self.scanned
            .values()
            .filter_map(|analysis| analysis.as_ref().ok())
            .flat_map(|analysis| &analysis.candidates)
    }

    fn decision(&self, candidate: &Candidate) -> Decision {
        self.decisions.get(&candidate.id).copied().unwrap_or(
            if candidate.confidence == "confirmed" {
                Decision::Accept
            } else {
                Decision::Pending
            },
        )
    }

    fn replan(&mut self, check: impl Fn() -> Result<(), String>) -> Result<(), String> {
        let mut plans = Vec::new();
        let mut blockers = Vec::new();
        for (name, snapshot) in &self.snapshots {
            check()?;
            let (path, digest) = match snapshot {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    blockers.push(format!("{name}: {error}"));
                    continue;
                }
            };
            if self.rebuild && self.has_source_errors(name) {
                blockers.push(format!(
                    "{name}: Resolve unreadable recordings before rebuilding."
                ));
                continue;
            }
            let accepted = self
                .candidates()
                .filter(|candidate| {
                    candidate.aircraft == *name && self.decision(candidate) == Decision::Accept
                })
                .collect::<Vec<_>>();
            if accepted.is_empty() {
                continue;
            }
            let protected = self.archived.get(&default_case_fold_str(name));
            match logbook::plan_with_history(&self.output, name, &accepted, self.rebuild, protected)
            {
                Ok(plan) if plan.path == *path && plan.digest == *digest => plans.push(plan),
                Ok(_) => blockers.push(format!(
                    "{name}: The logbook changed. Review flights again."
                )),
                Err(error) => blockers.push(format!("{name}: {error}")),
            }
        }
        let mut targets = BTreeSet::new();
        if let Some(plan) = plans
            .iter()
            .find(|plan| !targets.insert(crate::site_data::root_key(&plan.path)))
        {
            blockers.push(format!("Multiple aircraft map to {}.", plan.path.display()));
            plans.clear();
        }
        self.plans = plans;
        self.blockers = blockers;
        Ok(())
    }

    fn prepare_archive(
        &mut self,
        db: &Connection,
        check: impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        for (name, snapshot) in &self.snapshots {
            check()?;
            let Ok((logbook_path, digest)) = snapshot else {
                continue;
            };
            let intervals = if let Some(expected) = digest {
                let Ok(document) = logbook::read(&self.output, name) else {
                    continue;
                };
                if document.digest != *expected {
                    continue;
                }
                document.intervals()
            } else {
                Vec::new()
            };
            for (path, analysis) in &self.scanned {
                check()?;
                let Ok(analysis) = analysis else { continue };
                let Some(interval) = analysis.archive_interval else {
                    continue;
                };
                if default_case_fold_str(&flight_detection::infer_aircraft(path, &self.root))
                    != default_case_fold_str(name)
                {
                    continue;
                }
                let _lease = state::lock_library(&self.database)?;
                check()?;
                self.verify_policy(Some(db))?;
                match flight_archive::assess(
                    &self.root,
                    path,
                    &analysis.sha256,
                    interval,
                    logbook_path,
                    digest.as_deref(),
                    &intervals,
                ) {
                    Ok(Some(item)) => self.archive.push(item),
                    Err(exclusion) => self.archive_exclusions.push(exclusion),
                    Ok(None) => {}
                }
            }
        }
        Ok(())
    }

    fn pending(&self) -> usize {
        self.candidates()
            .filter(|candidate| self.decision(candidate) == Decision::Pending)
            .map(|candidate| &candidate.id)
            .collect::<BTreeSet<_>>()
            .len()
    }

    fn can_save(&self) -> bool {
        self.pending() == 0 && self.plans.iter().any(Plan::has_changes)
    }

    fn has_source_errors(&self, aircraft: &str) -> bool {
        self.source_errors.values().any(|name| name == aircraft)
    }

    // Refresh selects complete append plans. A mixed late/new plan would
    // otherwise silently save only the newer rows for that aircraft.
    fn ready_aircraft(&self) -> BTreeSet<&str> {
        if self.rebuild {
            return BTreeSet::new();
        }
        let mut ready = self
            .plans
            .iter()
            .filter(|plan| {
                plan.has_changes()
                    && plan.summary.late.is_empty()
                    && !self.has_source_errors(&plan.summary.aircraft)
            })
            .map(|plan| plan.summary.aircraft.as_str())
            .collect::<BTreeSet<_>>();
        for candidate in self.candidates() {
            if self.decision(candidate) == Decision::Pending {
                ready.remove(candidate.aircraft.as_str());
            }
        }
        ready
    }

    fn view(&self, revision: u64) -> ReviewView {
        ReviewView {
            revision,
            rebuild: self.rebuild,
            candidates: self
                .candidates()
                .map(|candidate| ReviewCandidate {
                    candidate: candidate.clone(),
                    relative_path: candidate
                        .path
                        .strip_prefix(&self.root)
                        .unwrap_or(&candidate.path)
                        .to_path_buf(),
                    decision: self.decision(candidate),
                })
                .collect(),
            sources: self
                .scanned
                .iter()
                .map(|(path, result)| {
                    let (status, detail, rejected_segments) = match result {
                        Ok(analysis) => (
                            analysis.status.clone(),
                            analysis.detail.clone(),
                            serde_json::to_value(&analysis.rejected_segments).unwrap_or_default(),
                        ),
                        Err(error) => (
                            "error".into(),
                            error.clone(),
                            serde_json::Value::Array(Vec::new()),
                        ),
                    };
                    SourceReport {
                        path: path.clone(),
                        aircraft: self.source_errors.get(path).cloned(),
                        status,
                        detail,
                        rejected_segments,
                    }
                })
                .collect(),
            plans: self.plans.iter().map(|plan| plan.summary.clone()).collect(),
            blockers: self.blockers.clone(),
            archive: self.archive.clone(),
            archive_exclusions: self.archive_exclusions.clone(),
            pending: self.pending(),
            can_save: self.can_save(),
            ready_aircraft: self
                .ready_aircraft()
                .into_iter()
                .map(str::to_owned)
                .collect(),
        }
    }

    fn save(&self, approve_rebuild: bool) -> Result<SaveReport, SaveError> {
        if !self.can_save() {
            return Err(SaveError::Other {
                message: "Resolve pending or blocked flights before saving.".into(),
            });
        }
        if self.rebuild != approve_rebuild {
            return Err(SaveError::Other {
                message: "A rebuild must be separately reviewed and approved.".into(),
            });
        }
        self.apply_plans(None, approve_rebuild)
    }

    fn save_selected(&self, aircraft: &[String]) -> Result<SaveReport, SaveError> {
        let selected = aircraft.iter().map(String::as_str).collect::<BTreeSet<_>>();
        if selected.is_empty()
            || selected.len() != aircraft.len()
            || !selected.is_subset(&self.ready_aircraft())
        {
            return Err(SaveError::Other {
                message: "Select only aircraft ready to append from this review.".into(),
            });
        }
        self.apply_plans(Some(&selected), false)
    }

    fn apply_plans(
        &self,
        selected: Option<&BTreeSet<&str>>,
        approve_rebuild: bool,
    ) -> Result<SaveReport, SaveError> {
        let includes = |name: &str| selected.is_none_or(|names| names.contains(name));
        let _lease = state::lock_library(&self.database)?;
        self.verify_policy(None)
            .map_err(|message| SaveError::StaleReview { message })?;
        verify_review_content(
            &self.output.join(".flight-log-settings.json"),
            self.settings.as_deref(),
            "Telemetry settings",
        )?;
        for (path, (name, digest)) in &self.read_fingerprints {
            if !includes(name) {
                continue;
            }
            // Unreadable inputs are already reported and excluded from append.
            if let Some(expected) = digest {
                verify_review_content(path, Some(expected), "Recording")?;
            }
        }
        for (path, digest) in self
            .snapshots
            .iter()
            .filter(|(name, _)| includes(name))
            .filter_map(|(_, entry)| entry.as_ref().ok())
        {
            verify_review_content(path, digest.as_deref(), "Logbook")?;
        }
        let mut report = SaveReport {
            changed: Vec::new(),
            errors: if selected.is_some() {
                Vec::new()
            } else {
                self.blockers.clone()
            },
        };
        for plan in self
            .plans
            .iter()
            .filter(|plan| includes(&plan.summary.aircraft))
        {
            match logbook::apply(plan, approve_rebuild) {
                Ok(true) => report.changed.push(plan.summary.aircraft.clone()),
                Ok(false) => {}
                Err(error) => report
                    .errors
                    .push(format!("{}: {error}", plan.summary.aircraft)),
            }
        }
        Ok(report)
    }
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

async fn blocking<T: Send + 'static, E: From<String> + Send + 'static>(
    work: impl FnOnce() -> Result<T, E> + Send + 'static,
) -> Result<T, E> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn flight_log_catalog(
    root: Option<PathBuf>,
    output: Option<PathBuf>,
    app: AppHandle,
) -> Result<Catalog, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let output_dir = match output {
        Some(output) => output,
        None => data_dir(&app)?.join("flight-logs"),
    };
    blocking(move || {
        let logs = logbook::list(&output_dir)?;
        let aircraft = root
            .as_deref()
            .map(|path| {
                sources(
                    path,
                    &logs,
                    &state::archive_policy(path, &database)?,
                    || Ok(()),
                )
            })
            .transpose()?
            .unwrap_or_default()
            .into_keys()
            .collect();
        Ok(Catalog {
            output_dir,
            aircraft,
            logs,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn flight_log_review(
    root: PathBuf,
    output: PathBuf,
    aircraft: Vec<String>,
    rebuild: bool,
    request: u64,
    progress: Channel<ReviewProgress>,
    app: AppHandle,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<Option<ReviewView>, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let session = Arc::clone(&session);
    let job = session.begin_review(request)?;
    blocking(move || {
        let base_revision = session.review.lock().map_err(|error| error.to_string())?.0;
        let report = |stage| {
            let _ = progress.send(stage);
        };
        report(ReviewProgress::Scanning);
        let staged = (|| {
            let db = decision_db(&database)?;
            let review = Review::build(root, output, aircraft, rebuild, &db, &job, report)?;
            let view = review.view(base_revision + 1);
            Ok((review, view))
        })();
        session.finish_review(&job, base_revision, staged)
    })
    .await
}

#[tauri::command]
pub(crate) fn flight_log_cancel_review(
    request: u64,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<bool, String> {
    session.cancel_review(request)
}

#[tauri::command]
pub(crate) async fn flight_log_decide(
    revision: u64,
    candidate_id: String,
    decision: Decision,
    app: AppHandle,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<ReviewView, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let session = Arc::clone(&session);
    blocking(move || {
        let mut current = session.review.lock().map_err(|error| error.to_string())?;
        let review = active(&mut current, revision)?;
        if !review
            .candidates()
            .any(|candidate| candidate.id == candidate_id)
        {
            return Err("The candidate no longer belongs to this review.".into());
        }
        remember(
            &mut decision_db(&database)?,
            &review.output,
            &candidate_id,
            decision,
        )
        .map_err(|error| error.to_string())?;
        review.decisions.insert(candidate_id, decision);
        review.replan(|| Ok(()))?;
        let view = review.view(revision + 1);
        current.0 += 1;
        Ok(view)
    })
    .await
}

fn active(current: &mut (u64, Option<Review>), revision: u64) -> Result<&mut Review, String> {
    if current.0 == revision {
        if let Some(review) = &mut current.1 {
            return Ok(review);
        }
    }
    Err("This review has expired. Review the recordings again.".into())
}

#[tauri::command]
pub(crate) async fn flight_log_save(
    revision: u64,
    approve_rebuild: bool,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<SaveReport, SaveError> {
    let session = Arc::clone(&session);
    blocking(move || session.save(revision, approve_rebuild)).await
}

#[tauri::command]
pub(crate) async fn flight_log_save_selected(
    revision: u64,
    aircraft: Vec<String>,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<SaveReport, SaveError> {
    let session = Arc::clone(&session);
    blocking(move || session.save_with(revision, |review| review.save_selected(&aircraft))).await
}

#[tauri::command]
pub(crate) async fn flight_log_archive(
    revision: u64,
    selection: Vec<PathBuf>,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<ArchiveResult, String> {
    let session = Arc::clone(&session);
    blocking(move || {
        let mut current = session.review.lock().map_err(|error| error.to_string())?;
        let review = active(&mut current, revision)?;
        let operations = flight_archive::lock_moves()?;
        let _lease = state::lock_library(&review.database)?;
        review.verify_policy(None)?;
        let result =
            flight_archive::apply_locked(&operations, &review.root, &review.archive, &selection)?;
        *current = (revision + 1, None);
        Ok(result)
    })
    .await
}

#[tauri::command]
pub(crate) async fn flight_log_read(output: PathBuf, aircraft: String) -> Result<Document, String> {
    blocking(move || logbook::read(&output, &aircraft)).await
}

#[tauri::command]
pub(crate) async fn flight_log_notes(
    output: PathBuf,
    aircraft: String,
    row_number: u64,
    notes: String,
    digest: String,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<Document, String> {
    let session = Arc::clone(&session);
    blocking(move || {
        let mut current = session.review.lock().map_err(|error| error.to_string())?;
        let document = logbook::save_notes(&output, &aircraft, row_number, &notes, &digest)?;
        *current = (current.0 + 1, None);
        Ok(document)
    })
    .await
}

#[tauri::command]
pub(crate) async fn flight_log_export(
    output: PathBuf,
    aircraft: String,
    destination: PathBuf,
) -> Result<(), String> {
    blocking(move || logbook::export_csv(&output, &aircraft, &destination)).await
}

#[tauri::command]
pub(crate) async fn flight_log_settings(
    output: PathBuf,
    aircraft: String,
) -> Result<Settings, String> {
    blocking(move || logbook::load_settings(&output, &aircraft)).await
}

#[tauri::command]
pub(crate) async fn flight_log_save_settings(
    output: PathBuf,
    aircraft: String,
    overrides: Overrides,
    digest: Option<String>,
    session: State<'_, Arc<FlightLogSession>>,
) -> Result<Settings, String> {
    let session = Arc::clone(&session);
    blocking(move || {
        let mut current = session.review.lock().map_err(|error| error.to_string())?;
        let settings = logbook::save_settings(&output, &aircraft, &overrides, digest.as_deref())?;
        *current = (current.0 + 1, None);
        Ok(settings)
    })
    .await
}

#[tauri::command]
pub(crate) async fn flight_log_sources(
    root: PathBuf,
    aircraft: String,
    start: String,
    duration: String,
    app: AppHandle,
) -> Result<Vec<Candidate>, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    blocking(move || find_sources(&root, &database, &aircraft, &start, &duration)).await
}

fn find_sources(
    root: &Path,
    database: &Path,
    aircraft: &str,
    start: &str,
    duration: &str,
) -> Result<Vec<Candidate>, String> {
    // Recover interrupted moves and prune only confirmed missing moved paths
    // before looking up historical links. Never re-analyze an entire archive.
    if database.exists() {
        state::moved_sources(root, database)?;
    }
    let db = decision_db(database)?;
    let policy = state::archive_policy_for_db(root, &db)?;
    let key = default_case_fold_str(aircraft);
    let paths = sources(root, &[], &policy, || Ok(()))?
        .into_iter()
        .find_map(|(name, paths)| (default_case_fold_str(&name) == key).then_some(paths))
        .unwrap_or_default();
    let requested =
        |candidate: &Candidate| candidate.display_start == start && candidate.duration == duration;
    let mut matches = Vec::new();
    for path in paths {
        let _lease = state::lock_library(database)?;
        if state::archive_policy_for_db(root, &db)? != policy {
            return Err("Library archive membership changed. Open the source again.".into());
        }
        let flights = match state::cached_flights(root, &db, &path, aircraft)? {
            Some(flights) => flights,
            None => match flight_detection::analyze(&path, aircraft, &Default::default()) {
                Ok(analysis) => analysis.candidates,
                Err(_) => continue,
            },
        };
        matches.extend(flights.into_iter().filter(requested));
    }
    let mut stale = false;
    let mut unknown = false;
    for source in state::archived_sources(root, &db)? {
        if default_case_fold_str(&flight_detection::infer_aircraft(&source.original, root)) != key {
            continue;
        }
        let Some(flights) = source.flights else {
            unknown = true;
            continue;
        };
        if !flights.iter().any(requested) {
            continue;
        }
        if let Some(flights) = state::cached_flights(root, &db, &source.path, aircraft)? {
            matches.extend(flights.into_iter().filter(requested));
        } else {
            stale = true;
        }
    }
    if matches.is_empty() && stale {
        return Err(
            "The archived recording changed or is unavailable. Restore it and refresh the Library before trying again."
                .into(),
        );
    }
    if matches.is_empty() && unknown {
        return Err("No matching source found. Some archived recordings have no saved flight intervals. Preview the relevant log in Archive or restore it to refresh its details.".into());
    }
    Ok(matches)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn synthetic_recording() -> String {
        let mut text =
            "Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);GPS speed(mph)\n".to_string();
        for i in 0..240 {
            let flying = (30..=170).contains(&i);
            let axis = if flying { (i % 20) * 50 - 500 } else { 0 };
            text += &format!(
                "2026-08-01T09:{:02}:{:02};{axis};{axis};{axis};{};{};{}\n",
                i / 60,
                i % 60,
                if flying { 200 } else { -1024 },
                80 + i % 20,
                if flying { 35 } else { 0 }
            );
        }
        text
    }

    #[test]
    fn selected_append_limits_stale_checks_to_the_chosen_aircraft() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path().join("library");
        let output = files.path().join("books");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&output).unwrap();
        let db = decision_db(&files.path().join("state.sqlite3")).unwrap();
        let fleet = ["Falcon".to_string(), "Swift".to_string()];
        let stage = || {
            Review::build(
                root.clone(),
                output.clone(),
                fleet.to_vec(),
                false,
                &db,
                &FlightLogSession::default().begin_review(1).unwrap(),
                |_| {},
            )
            .unwrap()
        };
        let text = synthetic_recording();
        for name in &fleet {
            fs::write(root.join(format!("{name}-2026-08-01.csv")), &text).unwrap();
        }
        assert_eq!(stage().save(false).unwrap().changed, fleet);
        // Both differently cased backups belong to the existing books.
        let extra = text.replace("2026-08-01", "2026-08-02");
        let source = root.join("SWIFT-2026-08-02.csv");
        fs::write(&source, &extra).unwrap();
        fs::write(root.join("falcon-2026-08-02.csv"), extra).unwrap();
        let review = stage();
        assert_eq!(review.view(1).ready_aircraft, fleet);
        let swift = &fleet[1..];
        let book = logbook::snapshot(&output, "Swift").unwrap().0;
        let edited = format!("{}\nExternal edit\n", fs::read_to_string(&book).unwrap());
        fs::write(&book, &edited).unwrap();
        assert!(
            matches!(review.save_selected(swift), Err(SaveError::StaleReview { message }) if message.contains("Logbook"))
        );
        fs::remove_file(&source).unwrap();
        assert!(
            matches!(review.save_selected(swift), Err(SaveError::StaleReview { message }) if message.contains("Recording"))
        );
        assert!(matches!(
            review.save(false),
            Err(SaveError::StaleReview { .. })
        ));
        assert_eq!(
            review.save_selected(&fleet[..1]).unwrap().changed,
            ["Falcon"]
        );
        assert_eq!(logbook::read(&output, "Falcon").unwrap().rows.len(), 2);
        assert_eq!(fs::read_to_string(book).unwrap(), edited);
    }

    #[test]
    fn selected_append_checks_whole_aircraft_before_writing_and_retires_review() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path().join("library");
        let output = files.path().join("books");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&output).unwrap();
        let db = decision_db(&files.path().join("state.sqlite3")).unwrap();
        let session = FlightLogSession::default();
        let text = synthetic_recording();
        let write = |name: &str, day: &str| {
            let date = format!("2026-08-{day}");
            fs::write(
                root.join(format!("{name}-{date}.csv")),
                text.replace("2026-08-01", &date),
            )
            .unwrap();
        };
        let stage = |rebuild| {
            Review::build(
                root.clone(),
                output.clone(),
                vec!["Falcon".into(), "Swift".into(), "Kite".into()],
                rebuild,
                &db,
                &session.begin_review(1).unwrap(),
                |_| {},
            )
            .unwrap()
        };
        write("Kite", "02");
        let kite = ["Kite".to_string()];
        stage(false).save_selected(&kite).unwrap();
        assert!(stage(false).save_selected(&kite).is_err());
        write("Kite", "01");
        write("Kite", "03");
        write("Swift", "01");
        write("Swift", "02");
        write("Falcon", "01");
        let falcon = ["Falcon".to_string()];
        assert!(stage(true).save_selected(&falcon).is_err());
        let mut review = stage(false);
        let swift = review
            .candidates()
            .find(|c| c.aircraft == "Swift")
            .unwrap()
            .id
            .clone();
        review.decisions.insert(swift, Decision::Pending);
        review.replan(|| Ok(())).unwrap();
        assert!(review
            .plans
            .iter()
            .any(|p| p.summary.aircraft == "Swift" && p.has_changes()));
        assert!(review.plans.iter().any(|p| p.summary.aircraft == "Kite"
            && p.has_changes()
            && !p.summary.late.is_empty()));
        assert!(!review.can_save());
        assert_eq!(review.view(1).ready_aircraft, ["Falcon"]);
        *session.review.lock().unwrap() = (1, Some(review));
        let save = |names: &[String]| session.save_with(1, |r| r.save_selected(names));
        assert!(save(&[]).is_err());
        for invalid in ["Falcon", "Swift", "Kite", "Unknown"] {
            assert!(save(&["Falcon".into(), invalid.into()]).is_err());
        }
        assert_eq!(logbook::list(&output).unwrap().len(), 1);
        let report = save(&falcon).unwrap();
        assert_eq!(report.changed, ["Falcon"]);
        assert!(report.errors.is_empty());
        assert!(save(&falcon).is_err());
        assert_eq!(logbook::read(&output, "Kite").unwrap().rows.len(), 1);
        assert_eq!(logbook::read(&output, "Falcon").unwrap().rows.len(), 1);
        assert!(logbook::read(&output, "Swift").is_err());

        let mut review = stage(false);
        let swift = ["Swift".to_string()];
        let unreadable = root.join("Swift-2026-08-03.csv");
        review
            .source_errors
            .insert(unreadable.clone(), "Swift".into());
        review
            .scanned
            .insert(unreadable.clone(), Err("unreadable".into()));
        assert!(review.save_selected(&swift).is_err());
        assert!(review
            .view(3)
            .sources
            .iter()
            .any(|source| source.status == "error" && source.aircraft.as_deref() == Some("Swift")));
        review.source_errors.remove(&unreadable);
        review.scanned.remove(&unreadable);
        assert!(review.ready_aircraft().contains("Swift"));
        *session.review.lock().unwrap() = (3, Some(review));
        fs::write(root.join("Swift-2026-08-01.csv"), "changed").unwrap();
        let retry = || session.save_with(3, |r| r.save_selected(&swift));
        assert!(matches!(retry(), Err(SaveError::StaleReview { .. })));
        assert!(
            matches!(retry(), Err(SaveError::Other { message }) if message.contains("expired"))
        );
        assert!(logbook::read(&output, "Swift").is_err());
    }

    #[test]
    fn archive_policy_excludes_sources_and_retires_stale_saves_before_hashing() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path().join("library");
        let output = files.path().join("books");
        let database = files.path().join("state.sqlite3");
        fs::create_dir_all(root.join("Imported")).unwrap();
        fs::create_dir_all(root.join("Retired")).unwrap();
        fs::create_dir_all(&output).unwrap();
        let active = root.join("Imported/Falcon-2026-08-01.csv");
        let parked = root.join("Imported/Falcon-2026-08-02.csv");
        let text = synthetic_recording();
        fs::write(&active, &text).unwrap();
        fs::write(&parked, text.replace("2026-08-01", "2026-08-02")).unwrap();
        fs::write(root.join("Retired/bad.csv"), "unreadable").unwrap();
        let scope = crate::site_data::root_key(&root);
        let archived_key = crate::site_data::path_key(parked.strip_prefix(&root).unwrap());
        state::moved_sources(&root, &database).unwrap();
        let db = decision_db(&database).unwrap();
        db.execute(
            "INSERT INTO library_aircraft(library,model,archived) VALUES (?1,'Retired',1)",
            [&scope],
        )
        .unwrap();
        db.execute("INSERT INTO library_recordings(library,relative,model,membership) VALUES (?1,?2,'Imported',1)", [&scope, &archived_key]).unwrap();
        let book = output.join("Falcon-flight-log.md");
        let old = concat!(
            "# Falcon Flight Log\n",
            "| Flight number | Date/time | Flight duration | Notes |\n",
            "|---:|---|---:|---|\n",
            "| 1 | 2026-08-02 09:00:30 | 00:02:20 | Retain unknown source |\n"
        );
        fs::write(&book, old).unwrap();
        let stage = |rebuild| {
            Review::build(
                root.clone(),
                output.clone(),
                vec!["Falcon".into(), "Retired".into()],
                rebuild,
                &db,
                &FlightLogSession::default().begin_review(1).unwrap(),
                |_| {},
            )
            .unwrap()
        };
        let append = stage(false);
        assert_eq!(append.scanned.keys().collect::<Vec<_>>(), [&active]);
        let review = stage(true);
        assert_eq!(review.scanned.keys().collect::<Vec<_>>(), [&active]);
        assert_eq!(review.snapshots.len(), 1);
        assert_eq!(review.plans[0].summary.protected_history, 1);
        assert_eq!(review.plans[0].summary.rows.len(), 2);
        assert!(find_sources(
            &root,
            &database,
            "Falcon",
            "2026-08-02 09:00:30",
            "00:02:20"
        )
        .unwrap_err()
        .contains("no saved flight intervals"));
        assert_eq!(
            find_sources(
                &root,
                &database,
                "Falcon",
                "2026-08-01 09:00:30",
                "00:02:20"
            )
            .unwrap()
            .len(),
            1
        );
        db.execute(
            "UPDATE library_recordings SET membership=0 WHERE library=?1",
            [&scope],
        )
        .unwrap();
        fs::remove_file(&active).unwrap();
        assert!(
            matches!(review.save(true), Err(SaveError::StaleReview {message}) if message.contains("archive membership"))
        );
        assert_eq!(fs::read_to_string(&book).unwrap(), old);
    }

    #[test]
    fn archive_invalidation_cancels_pending_and_clears_completed_reviews() {
        let session = FlightLogSession::default();
        let job = session.begin_review(1).unwrap();
        session.invalidate_library().unwrap();
        assert_eq!(job.check().unwrap_err().kind(), io::ErrorKind::Interrupted);
        assert!(session.review_job.lock().unwrap().is_none());
        assert_eq!(session.review.lock().unwrap().0, 1);
    }

    #[test]
    fn stale_append_retires_the_review_and_a_fresh_review_appends_once() {
        let session = FlightLogSession::default();
        let files = tempfile::tempdir().unwrap();
        let output = files.path();
        let book = output.join("falcon-flight-log.md");
        let original = concat!(
            "# Falcon Flight Log\n\n",
            "| Flight number | Date/time | Flight duration | Notes |\n",
            "|---:|---|---:|---|\n",
            "| 1 | 2026-07-03 09:01:00 | 00:02:00 | Original note |\n",
        );
        fs::write(&book, original).unwrap();
        let candidate = Candidate {
            id: "new-flight".into(),
            path: output.join("Falcon-2026-07-04.csv"),
            aircraft: "Falcon".into(),
            start: "2026-07-04T09:01:00".into(),
            end: "2026-07-04T09:03:00".into(),
            start_seconds: 60.0,
            end_seconds: 180.0,
            start_source_row: 60,
            end_source_row: 180,
            display_start: "2026-07-04 09:01:00".into(),
            duration: "00:02:00".into(),
            confidence: "confirmed".into(),
            evidence: "synthetic".into(),
            notes: String::new(),
            metrics: BTreeMap::new(),
            temperature_headers: Vec::new(),
            maximum_headers: Vec::new(),
        };
        let database = decision_db(&output.join("decisions.sqlite3")).unwrap();
        let stage = |request, base_revision| {
            let job = session.begin_review(request).unwrap();
            let mut review = Review::build(
                output.to_owned(),
                output.to_owned(),
                Vec::new(),
                false,
                &database,
                &job,
                |_| {},
            )
            .unwrap();
            review
                .snapshots
                .insert("Falcon".into(), logbook::snapshot(output, "Falcon"));
            review
                .plans
                .push(logbook::plan(output, "Falcon", &[&candidate], false).unwrap());
            let view = review.view(base_revision + 1);
            session
                .finish_review(&job, base_revision, Ok((review, view)))
                .unwrap()
                .unwrap()
        };

        let first = stage(1, 0);
        assert!(first.can_save);
        assert!(matches!(
            session.save(first.revision, true),
            Err(SaveError::Other { .. })
        ));
        let edited = original.replace("Original note", "Edited outside the app");
        fs::write(&book, &edited).unwrap();
        let error = session.save(first.revision, false).unwrap_err();
        assert!(matches!(error, SaveError::StaleReview { .. }));
        assert_eq!(serde_json::to_value(error).unwrap()["kind"], "staleReview");
        assert_eq!(fs::read_to_string(&book).unwrap(), edited);
        assert!(matches!(
            session.save(first.revision, false),
            Err(SaveError::Other { message }) if message.contains("expired")
        ));

        let retry = stage(2, first.revision + 1);
        assert_eq!(retry.plans[0].added, 1);
        assert_eq!(
            session.save(retry.revision, false).unwrap().changed,
            ["Falcon"]
        );
        let document = logbook::read(output, "Falcon").unwrap();
        assert_eq!(document.rows.len(), 2);
        assert_eq!(document.rows[0][3], "Edited outside the app");
        let repeated = stage(3, retry.revision + 1);
        assert_eq!(repeated.plans[0].duplicates, 1);
        assert_eq!(repeated.plans[0].added, 0);
        assert!(!repeated.can_save);
    }

    #[test]
    fn only_the_latest_uncancelled_review_can_replace_the_completed_review() {
        let session = FlightLogSession::default();
        let files = tempfile::tempdir().unwrap();
        let database = decision_db(&files.path().join("decisions.sqlite3")).unwrap();
        let stage = |job: &ReviewJob, rebuild, revision| {
            Review::build(
                files.path().to_owned(),
                files.path().to_owned(),
                Vec::new(),
                rebuild,
                &database,
                job,
                |_| {},
            )
            .map(|review| {
                let view = review.view(revision);
                (review, view)
            })
        };
        let initial = session.begin_review(1).unwrap();
        let first = session
            .finish_review(&initial, 0, stage(&initial, false, 1))
            .unwrap()
            .unwrap();

        let cancelled = session.begin_review(2).unwrap();
        let staged = stage(&cancelled, true, 2);
        assert!(staged.is_ok());
        assert!(session.cancel_review(2).unwrap());
        assert_eq!(
            cancelled.check().unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        assert!(session
            .finish_review(&cancelled, 1, staged)
            .unwrap()
            .is_none());
        assert!(
            !active(&mut session.review.lock().unwrap(), first.revision)
                .unwrap()
                .rebuild
        );

        let superseded = session.begin_review(3).unwrap();
        let staged = stage(&superseded, true, 2);
        let retry = session.begin_review(4).unwrap();
        assert!(superseded.check().is_err());
        assert!(!session.cancel_review(3).unwrap());
        assert!(session
            .finish_review(&superseded, 1, staged)
            .unwrap()
            .is_none());
        let complete = session
            .finish_review(&retry, 1, stage(&retry, true, 2))
            .unwrap()
            .unwrap();
        assert!(complete.rebuild);
        assert!(!session.cancel_review(4).unwrap());
        assert!(active(&mut session.review.lock().unwrap(), first.revision).is_err());
    }
}
