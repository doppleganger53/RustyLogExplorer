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
use crate::logbook::{self, Document, LogInfo, Overrides, Plan, Settings, Summary};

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
}

#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub(crate) enum ReviewProgress {
    Scanning,
    Analyzing {
        completed: usize,
        total: usize,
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
    status: String,
    detail: String,
    rejected_segments: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewCandidate {
    #[serde(flatten)]
    candidate: Candidate,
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveReport {
    changed: Vec<String>,
    errors: Vec<String>,
}

type Sources = BTreeMap<String, Vec<PathBuf>>;
type Snapshot = (PathBuf, Option<String>);

struct Review {
    root: PathBuf,
    output: PathBuf,
    rebuild: bool,
    settings: Option<String>,
    snapshots: BTreeMap<String, Result<Snapshot, String>>,
    scanned: BTreeMap<PathBuf, Result<Analysis, String>>,
    read_fingerprints: BTreeMap<PathBuf, Option<String>>,
    source_errors: BTreeSet<String>,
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

fn same_content(path: &Path, expected: Option<&str>) -> bool {
    matches!(fingerprint(path), Ok(actual) if actual.as_deref() == expected)
}

fn sources(
    root: &Path,
    logs: &[LogInfo],
    check: impl Fn() -> io::Result<()>,
) -> Result<Sources, String> {
    let mut groups = Sources::new();
    let mut names = logs
        .iter()
        .map(|log| (default_case_fold_str(&log.aircraft), log.aircraft.clone()))
        .collect::<BTreeMap<_, _>>();
    for path in crate::library::recording_paths(root, &check).map_err(|error| error.to_string())? {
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
    let tx = db.transaction()?;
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
    if decision != Decision::Pending {
        let value = if decision == Decision::Accept {
            "accept"
        } else {
            "reject"
        };
        tx.execute(
            "INSERT INTO review_decisions VALUES (?1,?2,?3)",
            params![scope, id, value],
        )?;
    }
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
        let groups = sources(&root, &logbook::list(&output)?, || job.check())?;
        check()?;
        let decisions = stored_decisions(db, &output).map_err(|error| error.to_string())?;
        let settings = fingerprint(&output.join(".flight-log-settings.json"))
            .map_err(|error| error.to_string())?;
        let mut review = Self {
            root,
            output,
            rebuild,
            settings,
            snapshots: BTreeMap::new(),
            scanned: BTreeMap::new(),
            read_fingerprints: BTreeMap::new(),
            source_errors: BTreeSet::new(),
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
            for path in paths {
                if completed == 0 || last_update.elapsed() >= Duration::from_millis(100) {
                    report(ReviewProgress::Analyzing {
                        completed,
                        total,
                        path: path.clone(),
                    });
                    last_update = Instant::now();
                }
                let analysis =
                    flight_detection::analyze_with_check(path, &name, &settings.policy, &check);
                check()?;
                let source_digest = match &analysis {
                    Ok(value) => Some(value.sha256.clone()),
                    Err(_) => {
                        review.source_errors.insert(name.clone());
                        fingerprint(path).ok().flatten()
                    }
                };
                review.read_fingerprints.insert(path.clone(), source_digest);
                review.scanned.insert(path.clone(), analysis);
                completed += 1;
            }
        }
        report(ReviewProgress::Preparing);
        review.replan(&check)?;
        review.prepare_archive(&check)?;
        check()?;
        Ok(review)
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
            if self.rebuild && self.source_errors.contains(name) {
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
            match logbook::plan(&self.output, name, &accepted, self.rebuild) {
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

    fn prepare_archive(&mut self, check: impl Fn() -> Result<(), String>) -> Result<(), String> {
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

    fn view(&self, revision: u64) -> ReviewView {
        ReviewView {
            revision,
            rebuild: self.rebuild,
            candidates: self
                .candidates()
                .map(|candidate| ReviewCandidate {
                    candidate: candidate.clone(),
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
        }
    }

    fn save(&self, approve_rebuild: bool) -> Result<SaveReport, String> {
        if !self.can_save() {
            return Err("Resolve pending or blocked flights before saving.".into());
        }
        if self.rebuild != approve_rebuild {
            return Err("A rebuild must be separately reviewed and approved.".into());
        }
        if !same_content(
            &self.output.join(".flight-log-settings.json"),
            self.settings.as_deref(),
        ) {
            return Err("Telemetry settings changed. Review flights again.".into());
        }
        for (path, digest) in &self.read_fingerprints {
            // Unreadable inputs are already reported and excluded from append.
            if digest.is_some() && !same_content(path, digest.as_deref()) {
                return Err(format!(
                    "Recording changed since review. {}",
                    path.display()
                ));
            }
        }
        for (path, digest) in self
            .snapshots
            .values()
            .filter_map(|entry| entry.as_ref().ok())
        {
            if !same_content(path, digest.as_deref()) {
                return Err(format!("Logbook changed since review. {}", path.display()));
            }
        }
        let mut report = SaveReport {
            changed: Vec::new(),
            errors: self.blockers.clone(),
        };
        for plan in &self.plans {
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

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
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
    let output_dir = match output {
        Some(output) => output,
        None => data_dir(&app)?.join("flight-logs"),
    };
    blocking(move || {
        let logs = logbook::list(&output_dir)?;
        let aircraft = root
            .as_deref()
            .map(|path| sources(path, &logs, || Ok(())))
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
) -> Result<SaveReport, String> {
    let session = Arc::clone(&session);
    blocking(move || {
        let mut current = session.review.lock().map_err(|error| error.to_string())?;
        let report = active(&mut current, revision)?.save(approve_rebuild)?;
        *current = (revision + 1, None);
        Ok(report)
    })
    .await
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
        let result = flight_archive::apply(&review.root, &review.archive, &selection)?;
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
) -> Result<Vec<Candidate>, String> {
    blocking(move || {
        let groups = sources(&root, &[], || Ok(()))?;
        let key = default_case_fold_str(&aircraft);
        let mut matches = Vec::new();
        for path in groups
            .iter()
            .find(|(name, _)| default_case_fold_str(name) == key)
            .into_iter()
            .flat_map(|(_, paths)| paths)
        {
            if let Ok(analysis) = flight_detection::analyze(path, &aircraft, &Default::default()) {
                matches.extend(analysis.candidates.into_iter().filter(|candidate| {
                    candidate.display_start == start && candidate.duration == duration
                }));
            }
        }
        Ok(matches)
    })
    .await
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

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
