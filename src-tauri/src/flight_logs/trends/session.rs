//! One published snapshot per window. Only native accepted intervals are editable.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, State};

use super::{feed, health, model::*, signals, Fleet, Flight, Metric, Preferences, Rules};
use crate::flight_logs::{blocking, data_dir, decision_db};
use crate::logbook::{self, ReadError};
use crate::site_data::root_key;

#[cfg(test)]
mod benchmark;
mod cached;
mod edits;
mod legacy;
mod preview;
pub(crate) mod trace;

#[cfg(test)]
mod tests;

const STALE: &str = "Flight history changed. Reopen Trends and try again.";
const VERSION: i32 = 2;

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
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
struct Stored {
    settings: Settings,
    undo: Option<Change>,
    notices: Vec<String>,
    seen: BTreeMap<String, String>,
    transitions: BTreeSet<Event>,
    legacy_revision: i64,
}

// The previous undo pointer survives refreshes and restarts. A reversal adds
// a row and moves the pointer back. Neither action modifies the original row.
#[derive(Serialize, Deserialize)]
struct Audit {
    change: Change,
    // Undo restores the snapshots. Historical actions may have been retired.
    edit: serde_json::Value,
    affected: BTreeSet<String>,
    before: Settings,
    after: Settings,
    previous: Option<Change>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    aircraft: String,
    series_id: String,
    flight_id: String,
    recovered: bool,
}

impl Stored {
    fn reconcile(&mut self, fleet: &Fleet, health: &Health) -> (Vec<String>, Vec<Event>) {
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
        self.seen = seen;
        // Keep an append-only record so an interval disappearing and returning
        // cannot generate duplicate notifications.
        let mut changes = Vec::new();
        for finding in &health.findings {
            for (flight, recovered) in std::iter::once((&finding.opened, false))
                .chain(finding.recovered.as_ref().map(|id| (id, true)))
            {
                let event = Event {
                    aircraft: finding.aircraft.clone(),
                    series_id: finding.id.clone(),
                    flight_id: flight.clone(),
                    recovered,
                };
                if self.transitions.insert(event.clone()) {
                    changes.push(event);
                }
            }
        }
        (added, changes)
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    root: PathBuf,
    output: PathBuf,
    revision: u64,
    fleet: Arc<Fleet>,
    defaults: BTreeMap<Role, RuleSpec>,
    health: Health,
    settings: Settings,
    undo: Option<Change>,
    notices: Vec<String>,
    checked_at: i64,
    added: Vec<String>,
    changes: Vec<Event>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum EditResult {
    Preview(Preview),
    Applied(Arc<Snapshot>),
}

fn defaults(health: &Health) -> BTreeMap<Role, RuleSpec> {
    health
        .sensors
        .iter()
        .map(|s| (s.role, signals::defaults(s.role)))
        .collect()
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
        let (mut data, version, migration) = cached::load(&db, &scope)?;
        let before = data.clone();
        let fleet = feed::collect(
            &root,
            &output,
            database,
            &mut db,
            &scope,
            &data.settings,
            scan,
            check,
            progress,
        );
        check()?;
        if let Err(ReadError::Blocked { path, .. }) = &fleet {
            *self.blocked_book.lock().map_err(|e| e.to_string())? =
                Some((generation, path.clone()));
        }
        let fleet = Arc::new(feed::project(fleet?, &data.settings));
        let deferred = migration.is_some() && !fleet.incomplete.is_empty();
        if let Some(old) = &migration {
            old.translate(&fleet, &mut data);
            if deferred {
                data.notices = vec!["Settings upgrade pending. Refresh when all aircraft are readable. Your previous settings are unchanged.".into()];
            }
        }
        let health = health::evaluate(&fleet, &data.settings, &scope);
        let (added, changes) = if deferred {
            // Announce additions and transitions once, on activation.
            (Vec::new(), Vec::new())
        } else {
            let (added, mut changes) = data.reconcile(&fleet, &health);
            if let Some(old) = &migration {
                old.suppress_duplicates(&health, &mut changes);
            }
            (added, changes)
        };
        check()?;
        let mut current = self.current.lock().map_err(|e| e.to_string())?;
        let unchanged = version != 0 && data == before;
        let same = current.as_ref().filter(|live| {
            unchanged
                && data == live.data
                && live.scope == scope
                && live.version == version
                && !fleet.library_changed
                && live.snapshot.fleet.pending_flights == fleet.pending_flights
                && live.snapshot.fleet.manual == fleet.manual
                && live.snapshot.fleet.errors == fleet.errors
                && live.snapshot.fleet.incomplete == fleet.incomplete
                && live
                    .snapshot
                    .fleet
                    .flights
                    .iter()
                    .map(|f| (&f.id, f.number))
                    .eq(fleet.flights.iter().map(|f| (&f.id, f.number)))
                && live.snapshot.health == health
        });
        let revision = if deferred {
            0
        } else {
            same.map_or_else(
                || self.revision.fetch_add(1, Ordering::Relaxed) + 1,
                |live| live.snapshot.revision,
            )
        };
        let snapshot = Arc::new(Snapshot {
            root,
            output,
            fleet,
            defaults: defaults(&health),
            health,
            revision,
            settings: data.settings.clone(),
            undo: data.undo.clone(),
            notices: data.notices.clone(),
            checked_at: if deferred {
                0
            } else {
                chrono::Utc::now().timestamp_millis()
            },
            added,
            changes,
        });
        check()?;
        // Keep the read-only scan in memory so locked recordings can be
        // probed. A retry reloads the original settings until activation.
        let version = if deferred || (same.is_some() && scan == feed::Scan::Activity) {
            cached::check_version(&db, &scope, version, data.legacy_revision)?;
            check()?;
            version
        } else {
            cached::publish(&mut db, &scope, version, &data, &snapshot, None, check)?
        };
        // Once SQLite commits, advance the live revision even if cancellation races it.
        *current = Some(Live {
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
    ) -> Result<EditResult, String> {
        let generation = self.generation.load(Ordering::Acquire);
        let check = || {
            if self.generation.load(Ordering::Acquire) == generation {
                Ok(())
            } else {
                Err(STALE.to_owned())
            }
        };
        let _worker = self.worker.lock().map_err(|e| e.to_string())?;
        let mut current = self.current.lock().map_err(|e| e.to_string())?;
        let live = current
            .as_mut()
            .filter(|l| revision != 0 && l.snapshot.revision == revision)
            .ok_or(STALE)?;
        check()?;
        let mut db = Connection::open_with_flags(
            database,
            if preview {
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            } else {
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            },
        )
        .map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| e.to_string())?;
        let previous = &live.snapshot;
        let (audit, undo, mut warnings) = edits::prepare(&db, live, edit, preview)?;
        let settings = &audit.after;
        let fleet = if feed::needs_remeasurement(&previous.fleet, &previous.settings, settings) {
            Arc::new(feed::remeasure(
                &previous.fleet,
                &previous.root,
                &previous.output,
                database,
                &previous.settings,
                settings,
            )?)
        } else if settings.sources != previous.settings.sources
            || settings.aliases != previous.settings.aliases
        {
            Arc::new(feed::resolve_sources(&previous.fleet, settings))
        } else {
            Arc::clone(&previous.fleet)
        };
        let mut health = health::evaluate_filtered(&fleet, settings, &live.scope, &audit.affected);
        check()?;
        if preview {
            if settings.aliases != previous.settings.aliases {
                for conflict in &fleet.conflicts {
                    if audit.affected.contains(
                        settings
                            .aliases
                            .get(&conflict.aircraft)
                            .unwrap_or(&conflict.aircraft),
                    ) && conflict.selected.is_none()
                    {
                        warnings.push(format!(
                            "{} · {} · {}. Withheld until you choose a source.",
                            conflict.aircraft, conflict.display_start, conflict.reason
                        ));
                    }
                }
                let duplicates = previous
                    .fleet
                    .flights
                    .len()
                    .saturating_sub(fleet.flights.len());
                if duplicates > 0 {
                    warnings.push(format!("{duplicates} duplicate or overlapping intervals will be withheld from the combined history."));
                }
            }
            let diff = preview::diff(&previous.health, &health, &audit.affected, warnings);
            cached::check_version(&db, &live.scope, live.version, live.data.legacy_revision)?;
            return Ok(EditResult::Preview(diff));
        }
        health.sensors.extend(
            previous
                .health
                .sensors
                .iter()
                .filter(|s| !audit.affected.contains(&s.aircraft))
                .cloned(),
        );
        health.findings.extend(
            previous
                .health
                .findings
                .iter()
                .filter(|f| !audit.affected.contains(&f.aircraft))
                .cloned(),
        );
        health::sort(&mut health);
        let mut data = live.data.clone();
        data.settings = settings.clone();
        data.undo = undo;
        data.reconcile(&fleet, &health);
        let snapshot = Arc::new(Snapshot {
            root: previous.root.clone(),
            output: previous.output.clone(),
            revision: self.revision.fetch_add(1, Ordering::Relaxed) + 1,
            fleet,
            defaults: defaults(&health),
            health,
            settings: settings.clone(),
            undo: data.undo.clone(),
            notices: data.notices.clone(),
            checked_at: previous.checked_at,
            added: previous.added.clone(),
            changes: previous.changes.clone(),
        });
        live.version = cached::publish(
            &mut db,
            &live.scope,
            live.version,
            &data,
            &snapshot,
            Some(&audit),
            check,
        )?;
        live.data = data;
        live.snapshot = Arc::clone(&snapshot);
        Ok(EditResult::Applied(snapshot))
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
) -> Result<EditResult, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let session = Arc::clone(&session);
    blocking(move || session.edit(&database, revision, edit, preview)).await
}
