//! Passive snapshot. Only derived summaries are cached. Membership, decisions
//! and Markdown matches are resolved afresh, without opening a Review.
mod cache;
mod parallel;
mod predicates;
mod selection;
mod stamp;

// Bump when the detector, row alignment, or telemetry validation changes.
pub(super) const MEASUREMENT_VERSION: i64 = 2;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::OpenOptions;
use std::io;
use std::path::Path;

use caseless::default_case_fold_str as fold;
use rusqlite::Connection;

use super::model::{key, PendingFlight, Settings, SourceConflict, Summary};
use super::{measure, FileUpdate, Fleet, Flight};
use crate::flight_detection::{infer_aircraft, sha256, Candidate};
use crate::flight_logs::{fingerprint, sources, stored_decisions, Decision};
use crate::library::state;
use crate::logbook;
use crate::site_data::{path_key, root_key};
use crate::telemetry::{time::parse_timestamp, RecordingInterval};

#[cfg(test)]
mod tests;

type Key = (String, String);
type Measurement = (Candidate, RecordingInterval, Summary);
type Measurements = Vec<Measurement>;

pub(super) use predicates::{needs_remeasurement, remeasure};
pub(super) use selection::{project, resolve_sources};

#[derive(Default)]
struct Slot {
    numbers: Vec<u64>,
    archived: bool,
    seen: BTreeSet<String>,
    pending: bool,
    rejected: bool,
    accepted: Vec<(Flight, usize)>,
}

#[derive(Default)]
struct Aircraft {
    slots: BTreeMap<Key, Slot>,
}

// The detector decision ID includes logbook column preferences. Use
// only physical interval identity within this library/output scope.
pub(super) fn flight_id(candidate: &Candidate, digest: &str) -> String {
    sha256(
        &serde_json::to_vec(&(
            fold(&candidate.aircraft),
            digest,
            &candidate.start,
            &candidate.end,
            candidate.start_source_row,
            candidate.end_source_row,
        ))
        .expect("primitive identity fields"),
    )
}

impl Aircraft {
    fn book(&mut self, document: logbook::Document) -> Result<(), String> {
        let column = |name: &str| {
            document
                .headers
                .iter()
                .position(|header| header == name)
                .ok_or_else(|| format!("Missing logbook column {name}"))
        };
        let number = column("Flight number")?;
        let start = column("Date/time")?;
        let duration = column("Flight duration")?;
        for row in document.rows {
            let key = (row[start].clone(), row[duration].clone());
            self.slots.entry(key).or_default().numbers.push(
                row[number]
                    .parse::<u64>()
                    .map_err(|error| error.to_string())?,
            );
        }
        Ok(())
    }

    fn observe(
        &mut self,
        fleet: &mut Fleet,
        digest: &str,
        (candidate, interval, summary): Measurement,
        source_name: &str,
        decision: Option<Decision>,
    ) {
        let key = (candidate.display_start.clone(), candidate.duration.clone());
        let slot = self.slots.entry(key).or_default();
        let id = flight_id(&candidate, digest);
        if !slot.seen.insert(id.clone()) {
            fleet.duplicates += 1;
            return;
        }
        let manual = matches!(decision, Some(Decision::Accept | Decision::Reject));
        fleet.manual += usize::from(manual);
        match decision.unwrap_or(if candidate.confidence == "confirmed" {
            Decision::Accept
        } else {
            Decision::Pending
        }) {
            Decision::Reject => {
                slot.rejected = true;
                return;
            }
            Decision::Pending => {
                slot.pending = true;
                fleet.pending += 1;
                fleet.pending_flights.push(PendingFlight {
                    aircraft: candidate.aircraft,
                    candidate_id: candidate.id,
                    display_start: candidate.display_start,
                    duration: candidate.duration,
                    path: source_name.into(),
                });
                return;
            }
            Decision::Accept => {}
        }
        let flight = Flight {
            id,
            aircraft: candidate.aircraft,
            display_start: candidate.display_start,
            duration: candidate.duration,
            digest: digest.to_owned(),
            start_source_row: candidate.start_source_row,
            end_source_row: candidate.end_source_row,
            excluded_rows: interval.excluded_rows,
            manual,
            interval: Some(interval),
            summary,
            path: candidate.path,
            source_name: source_name.into(),
            ..Flight::default()
        };
        slot.accepted.push((flight, fleet.updates.len()));
    }

    fn finish(self, name: &str, fleet: &mut Fleet) {
        let first = fleet.flights.len();
        // A conflicting source can have the same start but a different end.
        let mut starts = BTreeMap::<_, usize>::new();
        let mut options = BTreeMap::<_, BTreeSet<_>>::new();
        for ((start, _), slot) in &self.slots {
            if slot.pending || !slot.accepted.is_empty() || !slot.numbers.is_empty() {
                *starts.entry(start.clone()).or_default() += 1;
            }
            if !slot.archived {
                options
                    .entry(start.clone())
                    .or_default()
                    .extend(slot.accepted.iter().map(|(f, _)| f.id.clone()));
            }
        }
        // A choice is valid only for this exact set of accepted intervals.
        // Adding a third recording requires another comparison. Copies and
        // logbook renumbering do not change the identity.
        let mut conflicts = BTreeMap::new();
        for (start, ids) in options {
            if ids.len() > 1 {
                conflicts.insert(
                    start.clone(),
                    SourceConflict {
                        id: key(("sources", fold(name), &start, ids)),
                        aircraft: name.to_owned(),
                        display_start: start,
                        reason: "Multiple accepted recordings start at the same time".into(),
                        ..Default::default()
                    },
                );
            }
        }
        for ((start, duration), mut slot) in self.slots {
            let mut conflict_id = None;
            let reason = if slot.archived && !slot.numbers.is_empty() {
                "Archived flight"
            } else if let Some(conflict) = conflicts
                .get_mut(&start)
                .filter(|_| !slot.accepted.is_empty())
            {
                conflict_id = Some(conflict.id.clone());
                for (mut flight, file) in slot.accepted.drain(..) {
                    if slot.numbers.len() == 1 {
                        flight.number = slot.numbers.first().copied();
                    }
                    flight.conflict = conflict_id.clone();
                    fleet.updates[file].error = Some(conflict.reason.clone());
                    conflict.options.push(flight);
                }
                "Conflicting flight sources"
            } else if slot.numbers.len() > 1
                || slot.accepted.len() + usize::from(slot.pending) > 1
                || starts.get(&start).is_some_and(|count| *count > 1)
            {
                fleet.errors.push(format!(
                    "{name} · {start} · {duration} — Conflicting flight sources or logbook rows"
                ));
                "Conflicting flight sources or logbook rows"
            } else if let Some((mut flight, file)) = slot.accepted.pop() {
                flight.number = slot.numbers.first().copied();
                if !flight.manual {
                    fleet.updates[file].automatic += 1;
                }
                fleet.flights.push(flight);
                continue;
            } else if slot.pending {
                "Awaiting a decision"
            } else if slot.rejected {
                "Rejected in Flight Logs"
            } else {
                "No accepted active source"
            };
            for (_, file) in slot.accepted {
                fleet.updates[file].error = Some(reason.into());
            }
            for (index, number) in slot.numbers.into_iter().enumerate() {
                let key = serde_json::to_vec(&(fold(name), &start, &duration, index))
                    .expect("primitive gap key");
                let gap = Flight {
                    id: format!("gap-{}", sha256(&key)),
                    aircraft: name.to_owned(),
                    display_start: start.clone(),
                    duration: duration.clone(),
                    number: Some(number),
                    reason: Some(reason.into()),
                    conflict: conflict_id.clone(),
                    ..Flight::default()
                };
                fleet.flights.push(gap);
            }
        }
        fleet.conflicts.extend(conflicts.into_values());
        sort_flights(&mut fleet.flights[first..]);
    }
}

fn sort_flights(flights: &mut [Flight]) {
    flights.sort_by_cached_key(|flight| {
        let stamp = flight
            .interval
            .as_ref()
            .and_then(|interval| interval.timing.start_timestamp.as_deref())
            .unwrap_or(&flight.display_start);
        (
            flight.aircraft.clone(),
            parse_timestamp(stamp).and_then(|time| time.utc_nanos()),
        )
    });
}

fn open_recording(path: &Path) -> io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};
        options.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
    }
    options.open(path)
}

pub(super) fn can_read(path: &Path) -> bool {
    // Opening can succeed while a byte range is still locked.
    open_recording(path)
        .and_then(|mut file| io::copy(&mut file, &mut io::sink()))
        .is_ok()
}

#[cfg(test)]
thread_local! {
    static READS: std::cell::RefCell<Vec<std::path::PathBuf>> = const { std::cell::RefCell::new(Vec::new()) };
}

fn signature(path: &Path) -> io::Result<Option<String>> {
    stamp::signature(&open_recording(path)?)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scan {
    Incremental,
    Activity,
    Full,
}

impl Scan {
    fn reusable_stamp(self, entry: &cache::Entry) -> Option<&str> {
        // A native notification without a size/mtime change can be an
        // in-place edit. Recheck uncertain identities on such drives.
        match (self, entry.stamp.as_deref()) {
            (Self::Full, _) => None,
            (Self::Activity, Some(s)) if s.starts_with("weak:") => None,
            (_, stamp) => stamp,
        }
    }
}

#[cfg(test)]
pub(super) fn with_workers<T>(n: usize, f: impl FnOnce() -> T) -> T {
    parallel::with_workers(n, f)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn collect(
    root: &Path,
    output: &Path,
    database: &Path,
    db: &mut Connection,
    scope: &str,
    settings: &Settings,
    scan: Scan,
    check: impl Fn() -> Result<(), String>,
    progress: impl Fn(usize, usize),
) -> Result<Fleet, logbook::ReadError> {
    check()?;
    cache::prepare(db)?;
    let library = root_key(root);
    let previous = cache::inventory(db, &library).map_err(|error| error.to_string())?;
    let mut current = cache::Files::new();
    let mut verified = BTreeMap::<String, Option<String>>::new();
    let (policy, archived) = {
        let _lease = state::lock_library(database)?;
        (
            state::archive_policy_for_db(root, db)?,
            state::archived_sources(root, db)?,
        )
    };
    let mut protected = BTreeMap::<String, Vec<Key>>::new();
    for source in archived {
        let name = fold(&infer_aircraft(&source.original, root));
        for flight in source.flights.into_iter().flatten() {
            protected
                .entry(name.clone())
                .or_default()
                .push((flight.display_start, flight.duration));
        }
    }
    let logs = logbook::list_detailed(output)?;
    let mut groups = sources(root, &logs, &policy, || check().map_err(io::Error::other))?;
    let mut fleet = Fleet {
        files: groups.values().map(Vec::len).sum(),
        ..Fleet::default()
    };
    let mut books = BTreeMap::new();
    for log in logs {
        books.insert(log.aircraft.clone(), log.path);
        groups.entry(log.aircraft).or_default();
    }
    let decisions = stored_decisions(db, output).map_err(|error| error.to_string())?;
    let settings_path = output.join(".flight-log-settings.json");
    let settings_fingerprint = || {
        fingerprint(&settings_path).map_err(|error| logbook::ReadError::file(&settings_path, error))
    };
    let settings_digest = settings_fingerprint()?;
    let verify = |connection: &Connection| {
        check()?;
        if state::archive_policy_for_db(root, connection)? != policy {
            return Err("Archive membership changed during analysis. Refresh Trends.".into());
        }
        Ok::<_, String>(())
    };
    let pool = parallel::Pool::new(fleet.files)?;
    let lease = || {
        check()?;
        let lease = state::lock_library(database)?;
        verify(db)?;
        Ok(lease)
    };
    let mut completed = 0;
    let mut book_digests = Vec::new();
    progress(0, fleet.files);
    for (name, mut paths) in groups {
        check()?;
        fleet.aircraft.push(name.clone());
        let mut aircraft = Aircraft::default();
        let mut readable = true;
        if let Some(path) = books.get(&name) {
            let target = logbook::LogInfo {
                aircraft: name.clone(),
                path: path.clone(),
            };
            match logbook::read_listed(target).and_then(|book| {
                book_digests.push((book.path.clone(), book.digest.clone()));
                aircraft.book(book).map_err(Into::into)
            }) {
                Ok(()) => {}
                Err(blocked @ logbook::ReadError::Blocked { .. }) => return Err(blocked),
                Err(logbook::ReadError::Other { message }) => {
                    readable = false;
                    fleet.incomplete.insert(name.clone());
                    fleet.errors.push(format!("{name}: {message}"));
                }
            }
        }
        for key in protected.remove(&fold(&name)).into_iter().flatten() {
            if let Some(slot) = aircraft.slots.get_mut(&key) {
                slot.archived = true;
            }
        }
        let book_settings = logbook::load_settings_detailed(output, &name)?;
        if book_settings.digest != settings_digest {
            return Err("Flight-log settings changed during analysis. Refresh Trends.".into());
        }
        let analysis = cache::Analysis {
            db,
            scope,
            aircraft: &name,
            policy: &book_settings.policy,
            policy_json: serde_json::to_string(&book_settings.policy)
                .map_err(|error| error.to_string())?,
            settings,
        };
        // Give existing sources priority when a new copy sorts ahead of them.
        paths.sort_by_cached_key(|path| {
            !previous.contains_key(&path_key(path.strip_prefix(root).unwrap_or(path)))
        });
        for batch in paths.chunks(pool.width()) {
            check()?;
            let keys = batch
                .iter()
                .map(|path| {
                    path.strip_prefix(root)
                        .map(path_key)
                        .map_err(|e| e.to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
            let saved = keys.iter().map(|key| previous.get(key)).collect::<Vec<_>>();
            let results = pool.resolve(batch, &saved, scan, &analysis, &lease, &check)?;
            for ((path, key), resolved) in batch.iter().zip(keys).zip(results) {
                check()?;
                let relative = path.strip_prefix(root).map_err(|error| error.to_string())?;
                let old = previous.get(&key);
                fleet.read_count += usize::from(resolved.read);
                let mut entry = cache::Entry {
                    stamp: resolved.stamp,
                    ..Default::default()
                };
                let result = resolved.result;
                let retryable = result.is_err();
                if retryable {
                    fleet.incomplete.insert(name.clone());
                }
                let mut update = FileUpdate {
                    path: relative.to_string_lossy().into_owned(),
                    aircraft: name.clone(),
                    retryable,
                    ..FileUpdate::default()
                };
                match result.and_then(|summary| {
                    entry.digest = summary.digest;
                    fleet.analyzed += usize::from(!summary.reused && summary.flights.is_ok());
                    summary.flights
                }) {
                    Ok(flights) => {
                        let (manual, duplicates, pending) =
                            (fleet.manual, fleet.duplicates, fleet.pending);
                        for (mut candidate, interval, summary) in flights {
                            let decision = decisions.get(&candidate.id).copied();
                            candidate.path = path.clone();
                            aircraft.observe(
                                &mut fleet,
                                &entry.digest,
                                (candidate, interval, summary),
                                &update.path,
                                decision,
                            );
                        }
                        update.manual = fleet.manual - manual;
                        update.duplicates = fleet.duplicates - duplicates;
                        update.pending = fleet.pending - pending;
                    }
                    Err(error) => {
                        fleet
                            .errors
                            .push(format!("{}: {error}", relative.display()));
                        update.error = Some(error);
                    }
                };
                if retryable {
                    // Preserve any prior cache entry while a recording is temporarily
                    // unreadable; fleet.incomplete still protects scoring and replay.
                    verified.insert(key.clone(), None);
                    if let Some(old) = old {
                        current.insert(key, old.clone());
                    }
                } else {
                    update.changed = old.is_none_or(|old| old.digest != entry.digest);
                    verified.insert(key.clone(), entry.stamp.clone());
                    current.insert(key, entry);
                }
                fleet.updates.push(update);
                completed += 1;
                progress(completed, fleet.files);
            }
        }
        if readable {
            aircraft.finish(&name, &mut fleet);
        }
    }
    // A replacement, deletion or import during a long scan invalidates the
    // snapshot. Check actual file identities again without reading contents.
    let active =
        crate::library::active_recording_paths(root, &policy, || check().map_err(io::Error::other))
            .map_err(|error| error.to_string())?;
    let stale = "Recordings changed during analysis. Refresh Trends.";
    if active.len() != fleet.files {
        return Err(stale.into());
    }
    for batch in active.chunks(pool.width()) {
        check()?;
        let valid = pool.map(batch.iter().collect(), |path| {
            let Ok(relative) = path.strip_prefix(root) else {
                return false;
            };
            verified
                .get(&path_key(relative))
                .is_some_and(|stamp| stamp.is_none() || &signature(path).ok().flatten() == stamp)
        });
        if valid.contains(&false) {
            return Err(stale.into());
        }
    }
    fleet.library_changed = previous.keys().any(|path| !current.contains_key(path))
        || fleet.updates.iter().any(|update| update.changed);
    fleet.updates.retain(|update| {
        update.changed || update.pending != 0 || update.manual != 0 || update.error.is_some()
    });
    for (path, digest) in book_digests {
        check()?;
        if fingerprint(&path).map_err(|error| logbook::ReadError::file(&path, error))?
            != Some(digest)
        {
            return Err("A logbook changed during analysis. Refresh Trends.".into());
        }
    }
    if logbook::list_detailed(output)?
        .into_iter()
        .map(|log| (log.aircraft, log.path))
        .collect::<BTreeMap<_, _>>()
        != books
    {
        return Err("The list of logbooks changed during analysis. Refresh Trends.".into());
    }
    let _lease = state::lock_library(database)?;
    verify(db)?;
    if stored_decisions(db, output).map_err(|error| error.to_string())? != decisions
        || settings_fingerprint()? != settings_digest
    {
        return Err("Flight-log decisions or settings changed. Refresh Trends.".into());
    }
    cache::publish(db, &library, scope, &previous, &current).map_err(|error| error.to_string())?;
    Ok(fleet)
}
