//! One published snapshot per window. Edits replay its measured intervals,
//! never a flight list submitted by the frontend.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, State};

use super::{feed, score, Fleet, Period, Preferences, Rules, Series};
use crate::flight_logs::{blocking, data_dir, decision_db};
use crate::logbook::{self, ReadError};
use crate::site_data::root_key;

#[cfg(test)]
mod benchmark;
mod cached;
mod legacy;

#[cfg(test)]
mod tests;

const STALE: &str = "Flight history changed. Reopen Trends and try again.";
const VERSION: i32 = 1;

#[derive(Default)]
pub(crate) struct TrendSession {
    generation: AtomicU64,
    worker: Mutex<()>,
    blocked_book: Mutex<Option<(u64, PathBuf)>>,
    current: Mutex<Option<Live>>,
    revision: AtomicU64,
}

struct Live {
    scope: String,
    data: Stored,
    version: i64,
    snapshot: Arc<Snapshot>,
    quality_undo: Option<QualityUndo>,
}

#[derive(Clone)]
struct QualityUndo {
    id: String,
    omitted: BTreeSet<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    preferences: Preferences,
    seen: BTreeMap<String, String>,
    transitions: BTreeSet<Event>,
}

// Keep the flight that crossed the rule, even when replay was triggered by
// an older import. Previously observed events are not new on the next scan.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    aircraft: String,
    series_id: String,
    flight_id: String,
    recovered: bool,
}

impl Stored {
    fn reconcile(&mut self, fleet: &Fleet, series: &[Series]) -> (Vec<String>, Vec<Event>) {
        let mut seen: BTreeMap<_, _> = self
            .seen
            .iter()
            .filter(|(_, aircraft)| fleet.incomplete.contains(*aircraft))
            .map(|(id, aircraft)| (id.clone(), aircraft.clone()))
            .collect();
        seen.extend(
            fleet
                .flights
                .iter()
                .filter(|f| f.reason.is_none())
                .map(|f| (f.id.clone(), f.aircraft.clone())),
        );
        let added = seen
            .keys()
            .filter(|id| !self.seen.contains_key(*id))
            .cloned()
            .collect();
        let mut transitions: BTreeSet<_> = self
            .transitions
            .iter()
            .filter(|e| fleet.incomplete.contains(&e.aircraft))
            .cloned()
            .collect();
        let mut changes = Vec::new();
        for row in series {
            for step in &row.transitions {
                let event = Event {
                    aircraft: row.aircraft.clone(),
                    series_id: row.id.clone(),
                    flight_id: step.flight_id.clone(),
                    recovered: step.status == super::Status::Recovered,
                };
                if !self.transitions.contains(&event) {
                    changes.push(event.clone());
                }
                transitions.insert(event);
            }
        }
        self.seen = seen;
        self.transitions = transitions;
        (added, changes)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    root: PathBuf,
    output: PathBuf,
    revision: u64,
    fleet: Arc<Fleet>,
    series: Vec<Series>,
    rules: Rules,
    factory: Rules,
    omitted: std::collections::BTreeMap<String, BTreeSet<String>>,
    checked_at: i64,
    added: Vec<String>,
    changes: Vec<Event>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Edit {
    Rules {
        rules: Rules,
    },
    Review {
        id: String,
        reviewed: bool,
    },
    Equipment {
        id: String,
        flight_id: String,
    },
    UndoEquipment {
        id: String,
    },
    Quality {
        id: String,
        omitted: BTreeSet<String>,
    },
    UndoQuality {
        id: String,
    },
    ResetReference {
        id: String,
    },
}

fn validate(rules: &Rules) -> Result<(), String> {
    if !(3..=5).contains(&rules.repeat)
        || !rules.defaults.keys().eq(Rules::default().defaults.keys())
        || rules
            .defaults
            .values()
            .chain(rules.overrides.values())
            .any(|r| !r.limit.is_finite() || r.limit <= 0.0)
    {
        return Err("Choose positive limits and a repeat count between 3 and 5.".into());
    }
    Ok(())
}

fn load(db: &Connection, scope: &str) -> Result<(Stored, i64), String> {
    // This table has its own schema version. Other features share the database.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS trend_preferences (
           scope TEXT PRIMARY KEY, schema_version INTEGER NOT NULL,
           revision INTEGER NOT NULL, contents BLOB NOT NULL
         );",
    )
    .map_err(|e| e.to_string())?;
    read_stored(db, scope)
}

fn read_stored(db: &Connection, scope: &str) -> Result<(Stored, i64), String> {
    let saved: Option<(i32, i64, Vec<u8>)> = db
        .query_row(
            "SELECT schema_version,revision,contents FROM trend_preferences WHERE scope=?1",
            [scope],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match saved {
        None => Ok((Stored::default(), 0)),
        Some((VERSION, version, bytes)) => {
            let stored: Stored = serde_json::from_slice(&bytes)
                .map_err(|e| format!("Could not read Trends settings: {e}"))?;
            validate(&stored.preferences.rules)?;
            Ok((stored, version))
        }
        Some(_) => {
            Err("Trends settings use a different version. Update the app to continue.".into())
        }
    }
}

fn save(db: &Connection, scope: &str, version: i64, data: &Stored) -> Result<i64, String> {
    let bytes = serde_json::to_vec(data).map_err(|e| e.to_string())?;
    let changed = if version == 0 {
        db.execute(
            "INSERT OR IGNORE INTO trend_preferences VALUES(?1,?2,1,?3)",
            params![scope, VERSION, bytes],
        )
    } else {
        db.execute(
            "UPDATE trend_preferences SET contents=?1, revision=revision+1
          WHERE scope=?2 AND schema_version=?3 AND revision=?4",
            params![bytes, scope, VERSION, version],
        )
    }
    .map_err(|e| e.to_string())?;
    if changed != 1 {
        return Err(STALE.into());
    }
    Ok(version + 1)
}

fn apply(
    prefs: &mut Preferences,
    previous: &Snapshot,
    quality_undo: &mut Option<QualityUndo>,
    edit: Edit,
) -> Result<(), String> {
    let id = match &edit {
        Edit::Rules { rules } => {
            validate(rules)?;
            for key in rules.overrides.keys() {
                if !prefs.rules.overrides.contains_key(key)
                    && !previous.series.iter().any(|s| &s.id == key)
                {
                    return Err(STALE.into());
                }
            }
            prefs.rules = rules.clone();
            *quality_undo = None;
            return Ok(());
        }
        Edit::Review { id, .. }
        | Edit::Equipment { id, .. }
        | Edit::Quality { id, .. }
        | Edit::UndoQuality { id }
        | Edit::ResetReference { id }
        | Edit::UndoEquipment { id } => id.clone(),
    };
    let series = previous.series.iter().find(|s| s.id == id).ok_or(STALE)?;
    let periods = prefs.periods.get_mut(&id).ok_or(STALE)?;
    let period = periods.last_mut().ok_or(STALE)?;
    let period_start = || match &period.start {
        None => Ok(0),
        Some(old) => series
            .points
            .iter()
            .position(|p| &p.flight_id == old)
            .ok_or("Equipment change flight unavailable. Restore it or undo the change first."),
    };
    match edit {
        Edit::Review { reviewed, .. } => {
            period.reviewed = if reviewed {
                Some(series.episode.clone().ok_or(STALE)?)
            } else {
                None
            };
        }
        Edit::Equipment { flight_id, .. } => {
            let start = series
                .points
                .iter()
                .position(|p| p.flight_id == flight_id)
                .ok_or(STALE)?;
            if period.start.is_some() && start <= period_start()? {
                return Err("Choose a flight after the last equipment change.".into());
            }
            let flight = previous
                .fleet
                .flights
                .iter()
                .find(|f| f.id == flight_id && f.aircraft == series.aircraft)
                .ok_or(STALE)?;
            periods.push(Period {
                start: Some(flight_id),
                start_date: Some(flight.display_start.clone()),
                ..Default::default()
            });
            *quality_undo = None;
        }
        Edit::UndoEquipment { .. } => {
            if periods.len() < 2 {
                return Err("No equipment change to undo.".into());
            }
            periods.pop();
        }
        Edit::Quality { .. } | Edit::UndoQuality { .. } => {
            let before = prefs.omitted.get(&id).cloned().unwrap_or_default();
            let omitted = if let Edit::Quality { omitted, .. } = edit {
                for added in omitted.difference(&before) {
                    if !series
                        .points
                        .iter()
                        .any(|p| p.flight_id == *added && p.suspect.is_some())
                    {
                        return Err("Only listed suspect flights can be omitted.".into());
                    }
                }
                *quality_undo = Some(QualityUndo {
                    id: id.clone(),
                    omitted: before.clone(),
                });
                omitted
            } else {
                quality_undo
                    .take()
                    .filter(|undo| undo.id == id)
                    .ok_or("No matching exclusions to undo.")?
                    .omitted
            };
            // A user-requested preview can replace affected inputs. Ordinary
            // refresh (including older imports) must never shift a locked set.
            let first_in_period = period_start().ok();
            let last_member = series
                .points
                .iter()
                .rposition(|p| period.reference.contains(&p.flight_id));
            let reference_span = first_in_period
                .zip(last_member)
                .and_then(|(first, last)| series.points.get(first..=last));
            if before.symmetric_difference(&omitted).any(|f| {
                period.reference.contains(f)
                    || before.contains(f)
                        && reference_span.is_some_and(|span| span.iter().any(|p| &p.flight_id == f))
            }) {
                period.reference.clear();
                period.fixed = None;
            }
            prefs.omitted.insert(id, omitted);
        }
        Edit::ResetReference { .. } => {
            period_start()?;
            if previous.fleet.incomplete.contains(&series.aircraft) {
                return Err("Wait for all recordings to be readable before rebuilding.".into());
            }
            period.fixed = None;
            period.reference.clear();
            period.reviewed = None;
            *quality_undo = None;
        }
        Edit::Rules { .. } => unreachable!(),
    }
    Ok(())
}

impl TrendSession {
    fn retry_ready(&self, revision: Option<u64>) -> Result<bool, String> {
        // A blocked book can prevent the very first snapshot. Only probe
        // a path discovered by the current scan, never a frontend path.
        let Some(revision) = revision else {
            let blocked = self.blocked_book.lock().map_err(|e| e.to_string())?.clone();
            return Ok(blocked.is_some_and(|(generation, path)| {
                generation == self.generation.load(Ordering::Acquire) && logbook::read_ready(&path)
            }));
        };
        let snapshot = self
            .current
            .lock()
            .map_err(|e| e.to_string())?
            .as_ref()
            .filter(|live| live.snapshot.revision == revision)
            .map(|live| Arc::clone(&live.snapshot));
        Ok(snapshot.is_some_and(|data| {
            data.fleet
                .updates
                .iter()
                .any(|file| file.retryable && feed::can_read(&data.root.join(&file.path)))
        }))
    }

    fn refresh(
        &self,
        root: PathBuf,
        output: PathBuf,
        database: &Path,
        generation: u64,
        scan: feed::Scan,
        progress: impl Fn(usize, usize),
    ) -> Result<Arc<Snapshot>, ReadError> {
        let check = || {
            if generation == self.generation.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err(STALE.to_owned())
            }
        };
        let _worker = self.worker.lock().map_err(|e| e.to_string())?;
        check()?;
        *self.blocked_book.lock().map_err(|e| e.to_string())? = None;
        let scope = cached::scope(&root, &output);
        let mut db = decision_db(database)?;
        let fleet = feed::collect(
            &root, &output, database, &mut db, &scope, scan, check, progress,
        );
        check()?;
        if let Err(ReadError::Blocked { path, .. }) = &fleet {
            *self.blocked_book.lock().map_err(|e| e.to_string())? =
                Some((generation, path.clone()));
        }
        // Do not publish partial membership or change a locked reference
        // while a logbook is unavailable.
        let fleet = Arc::new(fleet?);
        let mut current = self.current.lock().map_err(|e| e.to_string())?;
        let (mut data, version) = load(&db, &scope)?;
        let before = serde_json::to_vec(&data).map_err(|e| e.to_string())?;
        let series = score::evaluate(&fleet, &mut data.preferences);
        let (added, changes) = data.reconcile(&fleet, &series);
        check()?;
        let unchanged =
            version != 0 && serde_json::to_vec(&data).map_err(|e| e.to_string())? == before;
        let same = current.as_ref().filter(|live| {
            unchanged
                && live.scope == scope
                && live.version == version
                && !fleet.library_changed
                && live.snapshot.fleet.pending == fleet.pending
                && live.snapshot.fleet.manual == fleet.manual
                && live.snapshot.fleet.errors == fleet.errors
                && live
                    .snapshot
                    .fleet
                    .flights
                    .iter()
                    .map(|f| (&f.id, f.number))
                    .eq(fleet.flights.iter().map(|f| (&f.id, f.number)))
        });
        let revision = same.map_or_else(
            || self.revision.fetch_add(1, Ordering::Relaxed) + 1,
            |live| live.snapshot.revision,
        );
        let snapshot = Arc::new(Snapshot {
            root,
            output,
            fleet,
            series,
            revision,
            rules: data.preferences.rules.clone(),
            factory: Rules::default(),
            omitted: data.preferences.omitted.clone(),
            checked_at: chrono::Utc::now().timestamp_millis(),
            added,
            changes,
        });
        check()?;
        let version = if same.is_some() && scan == feed::Scan::Activity {
            version
        } else {
            cached::publish_checked(
                &mut db,
                &scope,
                version,
                (!unchanged).then_some(&data),
                &snapshot,
                check,
            )?
        };
        // The final generation check is the publication boundary. Once SQLite
        // commits, advance the live revision too, even if cancellation races it.
        let quality_undo = current
            .take()
            .filter(|live| live.scope == scope)
            .and_then(|live| {
                live.quality_undo.filter(|undo| {
                    live.snapshot.omitted.get(&undo.id) == snapshot.omitted.get(&undo.id)
                })
            });
        *current = Some(Live {
            quality_undo,
            scope,
            data,
            version,
            snapshot: Arc::clone(&snapshot),
        });
        Ok(snapshot)
    }

    fn edit(
        &self,
        database: &Path,
        revision: u64,
        edit: Edit,
        preview: bool,
    ) -> Result<Arc<Snapshot>, String> {
        let mut current = self.current.lock().map_err(|e| e.to_string())?;
        let live = current
            .as_mut()
            .filter(|l| l.snapshot.revision == revision)
            .ok_or(STALE)?;
        let previous = &live.snapshot;
        let mut prefs = live.data.preferences.clone();
        let mut quality_undo = live.quality_undo.clone();
        apply(&mut prefs, previous, &mut quality_undo, edit)?;
        let series = score::evaluate(&previous.fleet, &mut prefs);
        let result = Arc::new(Snapshot {
            root: previous.root.clone(),
            output: previous.output.clone(),
            fleet: Arc::clone(&previous.fleet),
            series,
            revision: if preview {
                revision
            } else {
                self.revision.fetch_add(1, Ordering::Relaxed) + 1
            },
            rules: prefs.rules.clone(),
            factory: Rules::default(),
            omitted: prefs.omitted.clone(),
            checked_at: previous.checked_at,
            added: previous.added.clone(),
            changes: previous.changes.clone(),
        });
        if !preview {
            let mut db = decision_db(database)?;
            let mut data = Stored {
                preferences: prefs,
                seen: live.data.seen.clone(),
                transitions: live.data.transitions.clone(),
            };
            data.reconcile(&result.fleet, &result.series);
            live.version =
                cached::publish(&mut db, &live.scope, live.version, Some(&data), &result)?;
            live.data = data;
            live.quality_undo = quality_undo;
            live.snapshot = Arc::clone(&result);
        }
        Ok(result)
    }
}

#[tauri::command]
pub(crate) async fn trend_cached(
    root: PathBuf,
    output: Option<PathBuf>,
    app: AppHandle,
) -> Result<Option<Snapshot>, String> {
    let dir = data_dir(&app)?;
    let database = dir.join("rusty-state.sqlite3");
    blocking(move || {
        let output = output.unwrap_or_else(|| dir.join("flight-logs"));
        // A cold, busy, corrupt or incompatible display cache must never
        // prevent the ordinary reconciliation from starting.
        Ok(cached::read(&database, &root, &output).ok().flatten())
    })
    .await
}

#[tauri::command]
pub(crate) async fn trend_refresh(
    root: PathBuf,
    output: Option<PathBuf>,
    full: bool,
    activity: bool,
    progress: Channel<(usize, usize)>,
    app: AppHandle,
    session: State<'_, Arc<TrendSession>>,
) -> Result<Arc<Snapshot>, ReadError> {
    let dir = data_dir(&app)?;
    let database = dir.join("rusty-state.sqlite3");
    let session = Arc::clone(&session);
    let generation = session.generation.fetch_add(1, Ordering::AcqRel) + 1;
    blocking(move || {
        session.refresh(
            root,
            output.unwrap_or_else(|| dir.join("flight-logs")),
            &database,
            generation,
            if full {
                feed::Scan::Full
            } else if activity {
                feed::Scan::Activity
            } else {
                feed::Scan::Incremental
            },
            |done, total| {
                if generation == session.generation.load(Ordering::Acquire)
                    && (done == 0 || done == total || done % 10 == 0)
                {
                    let _ = progress.send((done, total));
                }
            },
        )
    })
    .await
}

#[tauri::command]
pub(crate) fn trend_cancel(session: State<'_, Arc<TrendSession>>) {
    session.generation.fetch_add(1, Ordering::AcqRel);
}

// A writer can release a file lock without changing the directory metadata.
// Probe only failed reads, using paths from the native scan.
#[tauri::command]
pub(crate) async fn trend_retry_ready(
    revision: Option<u64>,
    session: State<'_, Arc<TrendSession>>,
) -> Result<bool, String> {
    let session = Arc::clone(&session);
    blocking(move || session.retry_ready(revision)).await
}

#[tauri::command]
pub(crate) async fn trend_edit(
    revision: u64,
    edit: Edit,
    preview: bool,
    app: AppHandle,
    session: State<'_, Arc<TrendSession>>,
) -> Result<Arc<Snapshot>, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let session = Arc::clone(&session);
    blocking(move || session.edit(&database, revision, edit, preview)).await
}
