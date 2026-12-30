//! Passive Flight Logs reads. Never replace the active review or a Telemetry slot.
use std::collections::{BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use caseless::default_case_fold_str;
use serde::Serialize;
use tauri::AppHandle;

use super::{blocking, data_dir, decision_db, sources, stored_decisions, Decision};
use crate::flight_detection::{self, Candidate, MetricPolicy, Stamp};
use crate::library::{self, state};
use crate::logbook;
use crate::telemetry::{
    decode_text, read_recording_bytes, time::parse_timestamp, Recording, RecordingInterval,
};

#[derive(Serialize, Default)]
pub(crate) struct HistorySnapshot {
    sources: Vec<HistorySource>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    archived: BTreeSet<ArchivedKey>,
    errors: Vec<String>,
}

#[derive(Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
struct ArchivedKey {
    display_start: String,
    duration: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistorySource {
    candidate: Candidate,
    relative_path: PathBuf,
    digest: String,
    interval: RecordingInterval,
    decision: Decision,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryTrace {
    x: Vec<f64>,
    timestamps: Vec<Option<String>>,
    source_rows: Vec<usize>,
    values: Vec<Option<f64>>,
    recording: RecordingInterval,
}

// Only reusable summaries live here. Always check active membership and hash the
// bytes again, even if a backup retained the original file size and mtime.
pub(super) type Measurements = Vec<(Candidate, RecordingInterval)>;
struct Cached {
    path: PathBuf,
    aircraft: String,
    digest: String,
    policy: MetricPolicy,
    flights: Measurements,
}

static CACHE: Mutex<VecDeque<Cached>> = Mutex::new(VecDeque::new());
const MAX_FILES: usize = 256;

// Detector buckets are chronological but CSV rows need not be. Use the same
// accepted stamps even when Telemetry picked a different clock for plotting.
pub(super) fn flight_times(
    clock: &[Option<Stamp>],
    flight: &Candidate,
) -> Result<Vec<Option<i64>>, String> {
    let invalid = "Cannot align flight timestamps with this recording.";
    let start = parse_timestamp(&flight.start).ok_or(invalid)?;
    let from = start.utc_nanos().ok_or(invalid)?.div_euclid(1000);
    let to = parse_timestamp(&flight.end)
        .and_then(|stamp| stamp.utc_nanos())
        .ok_or(invalid)?
        .div_euclid(1000);
    let times: Vec<_> = clock
        .get(flight.start_source_row..=flight.end_source_row)
        .ok_or(invalid)?
        .iter()
        .map(|&stamp| {
            let time = stamp?.absolute_microseconds();
            (from..=to).contains(&time).then_some(time - from)
        })
        .collect();
    if !times.contains(&Some(0)) || !times.contains(&Some(to - from)) {
        return Err(invalid.into());
    }
    Ok(times)
}

pub(super) fn measure(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
    bytes: &[u8],
    digest: &str,
) -> Result<Measurements, String> {
    if let Some(hit) = CACHE
        .lock()
        .map_err(|error| error.to_string())?
        .iter()
        .find(|entry| {
            entry.path == path
                && entry.aircraft == aircraft
                && entry.policy == *policy
                && entry.digest == digest
        })
    {
        return Ok(hit.flights.clone());
    }
    let (analysis, clock) = flight_detection::analyze_with_clock(path, aircraft, policy, bytes)?;
    if analysis.headers.len() < 2 {
        return Err(analysis.detail);
    }
    let mut flights = Vec::new();
    if !analysis.candidates.is_empty() {
        let recording = Recording::parse_sensors(&decode_text(bytes))?;
        for flight in analysis.candidates {
            let times = flight_times(&clock, &flight)?;
            let start = flight.start_source_row;
            let mut interval = recording
                .interval_where(start, flight.end_source_row, |row| {
                    times[row - start].is_some()
                })
                .ok_or("Detected interval is outside this recording.")?;
            interval.timing.start_timestamp = Some(flight.start.clone());
            interval.timing.end_timestamp = Some(flight.end.clone());
            interval.timing.start_seconds = Some(flight.start_seconds);
            interval.timing.end_seconds = Some(flight.end_seconds);
            interval.timing.duration_seconds = Some(flight.end_seconds - flight.start_seconds);
            flights.push((flight, interval));
        }
    }
    let mut cache = CACHE.lock().map_err(|error| error.to_string())?;
    cache.retain(|entry| entry.path != path);
    if cache.len() >= MAX_FILES {
        cache.pop_front();
    }
    cache.push_back(Cached {
        path: path.to_owned(),
        aircraft: aircraft.to_owned(),
        digest: digest.to_owned(),
        policy: policy.clone(),
        flights: flights.clone(),
    });
    Ok(flights)
}

#[tauri::command]
pub(crate) async fn flight_log_history(
    root: PathBuf,
    output: PathBuf,
    aircraft: String,
    app: AppHandle,
) -> Result<HistorySnapshot, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    blocking(move || history(&root, &output, &aircraft, &database)).await
}

fn history(
    root: &Path,
    output: &Path,
    aircraft: &str,
    database: &Path,
) -> Result<HistorySnapshot, String> {
    let db = decision_db(database)?;
    let mut result = HistorySnapshot::default();
    let policy = {
        let _lease = state::lock_library(database)?;
        let key = default_case_fold_str(aircraft);
        // Frozen keys are sufficient to protect matching Markdown rows.
        // Never open historical files during a passive refresh.
        for source in state::archived_sources(root, &db)? {
            if default_case_fold_str(&flight_detection::infer_aircraft(&source.original, root))
                == key
            {
                for flight in source.flights.into_iter().flatten() {
                    result.archived.insert(ArchivedKey {
                        display_start: flight.display_start,
                        duration: flight.duration,
                    });
                }
            }
        }
        state::archive_policy_for_db(root, &db)?
    };
    let mut groups = sources(root, &logbook::list(output)?, &policy, || Ok(()))?;
    let mut paths = groups.remove(aircraft).unwrap_or_default();
    if paths.len() > MAX_FILES {
        // Read hits before misses. Otherwise an ordered scan just over capacity
        // can evict every cached file immediately before looking it up.
        let cached = CACHE.lock().map_err(|error| error.to_string())?;
        let known: std::collections::HashSet<_> =
            cached.iter().map(|entry| entry.path.as_path()).collect();
        paths.sort_by_key(|path| !known.contains(path.as_path()));
    }
    let settings = logbook::load_settings(output, aircraft)?;
    let decisions = stored_decisions(&db, output).map_err(|error| error.to_string())?;
    let verify_policy = || {
        if state::archive_policy_for_db(root, &db)? != policy {
            return Err("Library archive membership changed. Refresh flight history.".to_string());
        }
        Ok(())
    };
    for path in paths {
        let relative = path.strip_prefix(root).map_err(|error| error.to_string())?;
        let bytes = {
            let _lease = state::lock_library(database)?;
            verify_policy()?;
            read_recording_bytes(&path)
        };
        let measured = bytes.and_then(|bytes| {
            let digest = flight_detection::sha256(&bytes);
            let flights = measure(&path, aircraft, &settings.policy, &bytes, &digest)?;
            Ok((digest, flights))
        });
        match measured {
            Ok((digest, flights)) => {
                for (candidate, interval) in flights {
                    let decision = decisions.get(&candidate.id).copied().unwrap_or(
                        if candidate.confidence == "confirmed" {
                            Decision::Accept
                        } else {
                            Decision::Pending
                        },
                    );
                    result.sources.push(HistorySource {
                        candidate,
                        relative_path: relative.to_owned(),
                        digest: digest.clone(),
                        interval,
                        decision,
                    });
                }
            }
            Err(error) => result
                .errors
                .push(format!("{}: {error}", relative.display())),
        }
    }
    verify_policy()?;
    Ok(result)
}

struct TraceRequest {
    root: PathBuf,
    aircraft: String,
    path: PathBuf,
    digest: String,
    start: usize,
    end: usize,
    channel: usize,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn flight_log_trace(
    root: PathBuf,
    aircraft: String,
    path: PathBuf,
    digest: String,
    start_source_row: usize,
    end_source_row: usize,
    channel_id: usize,
    app: AppHandle,
) -> Result<HistoryTrace, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    blocking(move || {
        TraceRequest {
            root,
            aircraft,
            path,
            digest,
            start: start_source_row,
            end: end_source_row,
            channel: channel_id,
        }
        .read(&database)
    })
    .await
}

pub(crate) fn checked_recording_bytes(
    database: &Path,
    root: &Path,
    aircraft: &str,
    path: &Path,
    digest: &str,
) -> Result<Vec<u8>, String> {
    let bytes = {
        let _lease = state::lock_library(database)?;
        let policy = state::archive_policy(root, database)?;
        if default_case_fold_str(&flight_detection::infer_aircraft(path, root))
            != default_case_fold_str(aircraft)
            || !library::active_recording_paths(root, &policy, || Ok(()))
                .map_err(|error| error.to_string())?
                .iter()
                .any(|entry| entry == path)
        {
            return Err(
                "Source is no longer active in this aircraft's library. Refresh flight history."
                    .into(),
            );
        }
        read_recording_bytes(path)?
    };
    if flight_detection::sha256(&bytes) != digest {
        return Err("Source changed. Refresh flight history before inspecting this flight.".into());
    }
    Ok(bytes)
}

impl TraceRequest {
    fn read(&self, database: &Path) -> Result<HistoryTrace, String> {
        let bytes = checked_recording_bytes(
            database,
            &self.root,
            &self.aircraft,
            &self.path,
            &self.digest,
        )?;
        // Metric settings change Markdown columns and decision IDs, never bounds.
        let (analysis, clock) = flight_detection::analyze_with_clock(
            &self.path,
            &self.aircraft,
            &MetricPolicy::default(),
            &bytes,
        )?;
        let flight = analysis
            .candidates
            .iter()
            .find(|flight| {
                flight.start_source_row == self.start && flight.end_source_row == self.end
            })
            .ok_or("Requested rows do not match a detected flight.")?;
        let recording = Recording::parse_sensors(&decode_text(&bytes))?;
        let channel = recording
            .channels
            .get(self.channel)
            .and_then(Option::as_ref)
            .ok_or("Unknown numeric telemetry channel.")?;
        let times = flight_times(&clock, flight)?;
        // Preserve invalid rows as gaps at the preceding time, like Telemetry.
        let mut last = 0;
        let mut rows: Vec<_> = times
            .iter()
            .enumerate()
            .map(|(index, time)| {
                last = time.unwrap_or(last);
                (last, self.start + index)
            })
            .collect();
        rows.sort_unstable();
        let mut trace = HistoryTrace {
            x: Vec::new(),
            timestamps: Vec::new(),
            source_rows: Vec::new(),
            values: Vec::new(),
            recording: recording.whole_interval(),
        };
        for (micros, row) in rows {
            let valid = times[row - self.start].is_some();
            let value = channel.values[row];
            trace.x.push(micros as f64 / 1_000_000.0);
            trace.source_rows.push(row);
            trace.timestamps.push(if valid {
                clock[row].map(Stamp::isoformat)
            } else {
                None
            });
            trace
                .values
                .push((valid && value.is_finite()).then_some(value));
        }
        Ok(trace)
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::fmt::Write;
    use std::fs;

    pub(in crate::flight_logs) fn synthetic() -> String {
        let mut text = "Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);GPS speed(mph);Load(A);RxBatt(V)\n".to_owned();
        for row in 0..240 {
            let time = match row {
                63 => 4, // Ground sample interleaved with flight rows.
                65 => 66,
                66 => 65,
                _ => row,
            };
            // Throttle and speed must follow the clock, even for reordered rows.
            let flying = (30..=170).contains(&time);
            let axis = if flying { (time % 20) * 50 - 500 } else { 0 };
            let stamp = if row == 64 {
                String::new()
            } else {
                format!("2026-08-01T09:{:02}:{:02}", time / 60, time % 60)
            };
            let load = match row {
                0 => "999",
                63 | 64 => "888",
                65 => "123",
                70 => "",
                _ => "10",
            };
            writeln!(
                text,
                "{stamp};{axis};{axis};{axis};{};{};{};{load};{}",
                if flying { 200 } else { -1024 },
                80 + row % 20,
                if flying { 35 } else { 0 },
                if row == 71 { -1 } else { 5 }
            )
            .unwrap();
        }
        text
    }

    #[test]
    fn checked_telemetry_keeps_radio_channels_and_rejects_a_replaced_source() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path();
        let path = root.join("Falcon-2026-08-01.csv");
        let database = root.join("state.sqlite3");
        fs::write(&path, synthetic()).unwrap();
        let snapshot = history(root, &root.join("books"), "Falcon", &database).unwrap();
        let check = crate::SourceCheck {
            root: root.to_owned(),
            aircraft: "Falcon".into(),
            digest: snapshot.sources[0].digest.clone(),
            previous_log_id: None,
        };
        let open = || crate::read_log(&path, "primary-2", Some((&check, &database)));
        let (recording, _) = open().unwrap();
        assert_eq!(
            recording.sample(65, &[4, 7]).unwrap().values,
            [Some(200.0), Some(123.0)]
        );
        fs::write(&path, synthetic().replace(";123;", ";124;")).unwrap();
        assert!(open().err().unwrap().contains("Source changed"));
    }

    #[test]
    fn trace_and_measurements_share_airborne_samples_and_gaps() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path();
        let path = root.join("Falcon-2026-08-01.csv");
        let database = root.join("state.sqlite3");
        fs::write(&path, synthetic()).unwrap();
        let snapshot = history(root, &root.join("books"), "Falcon", &database).unwrap();
        assert_eq!(snapshot.sources.len(), 1, "{:?}", snapshot.errors);
        let source = &snapshot.sources[0];
        assert_eq!(source.candidate.start_seconds, 30.0);
        assert_eq!(source.candidate.end_seconds, 170.0);
        assert!(source.interval.metrics.iter().all(|m| m.channel_id >= 5));
        let load = source
            .interval
            .metrics
            .iter()
            .find(|metric| metric.channel_id == 7)
            .unwrap();
        assert_eq!(load.unit.as_deref(), Some("A"));
        assert_eq!(load.max.source_row, 65);
        assert_eq!(load.max.value, 123.0);
        assert!(source.interval.excluded_rows >= 3);
        let mut request = TraceRequest {
            root: root.to_owned(),
            path: path.clone(),
            aircraft: "Falcon".into(),
            digest: source.digest.clone(),
            start: source.candidate.start_source_row,
            end: source.candidate.end_source_row,
            channel: 7,
        };
        let trace = request.read(&database).unwrap();
        assert!(trace.recording.metrics.iter().all(|m| m.channel_id >= 5));
        request.channel = 1; // A stale inspector request for Rudder.
        assert!(request.read(&database).is_err());
        assert_eq!(
            trace
                .recording
                .metrics
                .iter()
                .find(|m| m.channel_id == 7)
                .unwrap()
                .max
                .value,
            999.0
        );
        assert_eq!(trace.x[0], 0.0);
        assert!(trace.x.windows(2).all(|pair| pair[0] <= pair[1]));
        assert_eq!(trace.source_rows.len(), request.end - request.start + 1);
        let at = |row| trace.source_rows.iter().position(|&id| id == row).unwrap();
        assert!(at(66) < at(65));
        assert_eq!(trace.values[at(65)], Some(123.0));
        assert_eq!(
            trace.timestamps[at(65)].as_deref(),
            Some("2026-08-01T09:01:06")
        );
        for row in [63, 64, 70] {
            assert_eq!(trace.values[at(row)], None);
        }
        let values: Vec<_> = trace.values.iter().flatten().collect();
        let average = values.iter().copied().sum::<f64>() / values.len() as f64;
        assert!((average - load.average.unwrap()).abs() < 1e-9);
        request.channel = 8;
        assert_eq!(request.read(&database).unwrap().values[at(71)], None);
        request.channel = usize::MAX;
        assert!(request.read(&database).is_err());
        request.channel = 7;
        request.start = 0;
        assert!(request.read(&database).is_err());
        request.start = source.candidate.start_source_row;
        request.aircraft = "Other".into();
        assert!(request.read(&database).is_err());
        request.aircraft = "Falcon".into();
        fs::write(&path, synthetic().replace(";123;", ";124;")).unwrap();
        assert!(request.read(&database).is_err());
        let updated = history(root, &root.join("books"), "Falcon", &database).unwrap();
        assert_ne!(updated.sources[0].digest, source.digest);
        assert_eq!(
            updated.sources[0]
                .interval
                .metrics
                .iter()
                .find(|m| m.channel_id == 7)
                .unwrap()
                .max
                .value,
            124.0
        );
    }

    #[test]
    fn split_detector_clock_wins_over_a_conflicting_elapsed_time_column() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path();
        let path = root.join("Falcon-2026-08-01.csv");
        let database = root.join("state.sqlite3");
        let mut text = String::new();
        for (index, line) in synthetic().lines().enumerate() {
            let (stamp, readings) = line.split_once(';').unwrap();
            if index == 0 {
                writeln!(text, "Date;Elapsed time;Time;{readings}").unwrap();
            } else {
                let (_, clock) = stamp.split_once('T').unwrap_or_default();
                let row = index - 1;
                writeln!(
                    text,
                    "2026-08-01;10:{:02}:{:02};{clock};{readings}",
                    row / 60,
                    row % 60
                )
                .unwrap();
            }
        }
        fs::write(&path, text).unwrap();
        let snapshot = history(root, &root.join("books"), "Falcon", &database).unwrap();
        assert_eq!(snapshot.sources.len(), 1, "{:?}", snapshot.errors);
        let source = &snapshot.sources[0];
        let load = source
            .interval
            .metrics
            .iter()
            .find(|m| m.label == "Load(A)")
            .unwrap();
        assert_eq!(load.max.source_row, 65);
        assert_eq!(load.max.value, 123.0);
        let trace = TraceRequest {
            root: root.to_owned(),
            path,
            aircraft: "Falcon".into(),
            digest: source.digest.clone(),
            start: source.candidate.start_source_row,
            end: source.candidate.end_source_row,
            channel: load.channel_id,
        }
        .read(&database)
        .unwrap();
        let at = |row| trace.source_rows.iter().position(|&id| id == row).unwrap();
        assert_eq!(trace.x[at(65)], 36.0);
        assert_eq!(
            trace.timestamps[at(65)].as_deref(),
            Some("2026-08-01T09:01:06")
        );
        assert_eq!(trace.values[at(65)], Some(123.0));
        assert_eq!(trace.values[at(63)], None);
        assert_eq!(trace.values[at(64)], None);
    }

    #[test]
    fn explicit_maxima_cannot_add_controls_to_cached_flights_or_logbooks() {
        let files = tempfile::tempdir().unwrap();
        let path = files.path().join("Falcon.csv");
        let text = synthetic().replace("Throttle;Rx", "Throttle;Pot1;SA;LS2;Ext99;SA;Rx");
        let mut input = String::new();
        for (index, line) in text.lines().enumerate() {
            let mut fields: Vec<_> = line.split(';').collect();
            if index > 0 {
                fields.splice(5..5, ["500", "1", "0", "42", "37"]);
            }
            writeln!(input, "{}", fields.join(";")).unwrap();
        }
        let policy = MetricPolicy {
            max_sensors: ["Throttle", "Pot1", "SA", "LS2", "Ext99", "Load(A)"]
                .map(str::to_owned)
                .into(),
            ..MetricPolicy::default()
        };
        let bytes = input.as_bytes();
        let digest = flight_detection::sha256(bytes);
        for _ in 0..2 {
            let flights = measure(&path, "Falcon", &policy, bytes, &digest).unwrap();
            assert_eq!(flights.len(), 1);
            assert_eq!(
                flights[0].0.maximum_headers,
                ["Maximum Ext99", "Maximum SA", "Maximum Load(A)"]
            );
            assert_eq!(flights[0].0.metrics["Maximum SA"], Some(37.0));
            assert!(flights[0].1.metrics.iter().all(|m| m.channel_id >= 8));
        }
    }

    #[test]
    fn cached_duplicates_respect_current_decisions_and_active_library() {
        let files = tempfile::tempdir().unwrap();
        let root = files.path().join("library");
        let books = files.path().join("books");
        let database = files.path().join("state.sqlite3");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&books).unwrap();
        let original = root.join("Falcon-2026-08-01.csv");
        let duplicate = root.join("Falcon-2026-08-02.csv");
        fs::write(&original, synthetic()).unwrap();
        fs::copy(&original, &duplicate).unwrap();
        state::moved_sources(&root, &database).unwrap();
        let first = history(&root, &books, "Falcon", &database).unwrap();
        assert_eq!(first.sources.len(), 2);
        let source = &first.sources[0];
        assert_eq!(source.candidate.id, first.sources[1].candidate.id);
        assert_ne!(source.relative_path, first.sources[1].relative_path);
        let mut db = decision_db(&database).unwrap();
        super::super::remember(&mut db, &books, &source.candidate.id, Decision::Reject).unwrap();
        let rejected = history(&root, &books, "Falcon", &database).unwrap();
        assert_eq!(rejected.sources[0].decision, Decision::Reject);
        let other = history(&root, &files.path().join("other"), "Falcon", &database).unwrap();
        assert_ne!(other.sources[0].decision, Decision::Reject);
        let scope = crate::site_data::root_key(&root);
        let key = crate::site_data::path_key(original.strip_prefix(&root).unwrap());
        db.execute("INSERT INTO library_recordings(library,relative,model,membership) VALUES (?1,?2,'Falcon',1)",[&scope,&key]).unwrap();
        // Freeze only the old timing. A different active backup with the same
        // rounded Markdown key must not override the historical source.
        let flight = &source.candidate;
        let summary = serde_json::json!({
            "path": original, "classification": "flight", "hasGps": false,
            "flightCount": 1, "canMoveNonFlight": false,
            "flights": [{
                "id": flight.id, "displayStart": flight.display_start, "duration": flight.duration,
                "confidence": flight.confidence, "evidence": flight.evidence,
                "startSourceRow": flight.start_source_row, "endSourceRow": flight.end_source_row,
                "startTimestamp": flight.start, "endTimestamp": flight.end,
                "startSeconds": flight.start_seconds, "endSeconds": flight.end_seconds
            }]
        });
        db.execute(
            "INSERT INTO library_catalog(library,relative,original_path,model,size,version,summary)
             VALUES (?1,?2,'Falcon-2026-08-01.csv','Falcon',1,1,?3)",
            rusqlite::params![scope, key, summary.to_string()],
        )
        .unwrap();
        fs::write(&original, "archived content no longer readable").unwrap();
        fs::write(&duplicate, synthetic().replace(";123;", ";124;")).unwrap();
        let collision = history(&root, &books, "Falcon", &database).unwrap();
        assert!(collision.errors.is_empty());
        assert_eq!(collision.sources.len(), 1);
        assert_ne!(collision.sources[0].digest, source.digest);
        let active = &collision.sources[0].candidate;
        assert_eq!(
            serde_json::to_value(&collision.archived).unwrap(),
            serde_json::json!([
                {"displayStart": active.display_start, "duration": active.duration}
            ])
        );
        assert!(history(&root, &books, "Other", &database)
            .unwrap()
            .archived
            .is_empty());
        fs::write(&original, synthetic()).unwrap();
        fs::remove_file(&duplicate).unwrap();
        assert!(history(&root, &books, "Falcon", &database)
            .unwrap()
            .sources
            .is_empty());
        let check = crate::SourceCheck {
            root: root.clone(),
            aircraft: "Falcon".into(),
            digest: source.digest.clone(),
            previous_log_id: None,
        };
        assert!(
            crate::read_log(&original, "primary-2", Some((&check, &database)))
                .err()
                .unwrap()
                .contains("no longer active")
        );
        let request = TraceRequest {
            root,
            aircraft: "Falcon".into(),
            path: original,
            digest: source.digest.clone(),
            start: source.candidate.start_source_row,
            end: source.candidate.end_source_row,
            channel: 7,
        };
        assert!(request.read(&database).is_err());
    }
}
