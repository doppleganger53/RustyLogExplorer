//! Flight and ground classifications adapted from SloppyLogExplorer's
//! _flight_log_engine.py at ba1659f4bf4568e3ec1cee118451005618ed55dc.

mod identity;
mod records;
mod segments;

use std::collections::{BTreeMap, HashSet};
use std::fmt::Write;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::NaiveDateTime;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) use self::records::Stamp;
use self::records::{merge_maximum, normalize_header, Bucket, RangeStats};
use self::segments::Classification;

const BUCKET_SECONDS: i64 = 1;
const ROLLING_SECONDS: i64 = 12;
const MERGE_GAP_SECONDS: i64 = 45;
const MIN_FLIGHT_SECONDS: i64 = 60;
const VFR_NAMES: [&str; 4] = ["Rx", "2.4GHz", "LoRa", "900MHz"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct MetricPolicy {
    pub(crate) max_sensors: Vec<String>,
    pub(crate) exclude_sensors: Vec<String>,
    pub(crate) auto_vfr: bool,
    pub(crate) auto_temperatures: bool,
    pub(crate) auto_servo_currents: bool,
}

impl Default for MetricPolicy {
    fn default() -> Self {
        Self {
            max_sensors: Vec::new(),
            exclude_sensors: Vec::new(),
            auto_vfr: true,
            auto_temperatures: true,
            auto_servo_currents: true,
        }
    }
}

#[derive(Debug)]
pub(crate) struct Analysis {
    pub(crate) sha256: String,
    pub(crate) headers: Vec<String>,
    pub(crate) candidates: Vec<Candidate>,
    pub(crate) rejected_segments: Vec<RejectedSegment>,
    pub(crate) status: String,
    pub(crate) detail: String,
    pub(crate) has_telemetry_schema: bool,
    pub(crate) archive_interval: Option<(NaiveDateTime, NaiveDateTime)>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    pub(crate) id: String,
    pub(crate) path: PathBuf,
    pub(crate) aircraft: String,
    pub(crate) start: String,
    pub(crate) end: String,
    pub(crate) start_seconds: f64,
    pub(crate) end_seconds: f64,
    pub(crate) start_source_row: usize,
    pub(crate) end_source_row: usize,
    pub(crate) display_start: String,
    pub(crate) duration: String,
    pub(crate) confidence: String,
    pub(crate) evidence: String,
    pub(crate) notes: String,
    pub(crate) metrics: BTreeMap<String, Option<f64>>,
    #[serde(skip)]
    pub(crate) temperature_headers: Vec<String>,
    #[serde(skip)]
    pub(crate) maximum_headers: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct RejectedSegment {
    pub(crate) start: String,
    pub(crate) duration: String,
    pub(crate) classification: String,
    pub(crate) evidence: String,
}

pub(crate) fn infer_aircraft(path: &Path, root: &Path) -> String {
    static TIMESTAMPED_FILENAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(.+?)[-_ ]\d{4}[-_]\d{2}[-_]\d{2}(?:[-_ ]\d{2}[-_]\d{2}[-_]\d{2})?(?:\b|$)")
            .expect("valid timestamped filename pattern")
    });
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    if let Some(prefix) = TIMESTAMPED_FILENAME.captures(&stem) {
        let aircraft = prefix[1].trim_matches([' ', '-', '_']);
        if !aircraft.is_empty() {
            return aircraft.to_owned();
        }
    }
    if let Ok(relative) = path.strip_prefix(root) {
        let mut components = relative.components();
        if let Some(first) = components.next() {
            if components.next().is_some() {
                return first.as_os_str().to_string_lossy().into_owned();
            }
        }
    }
    path.parent()
        .and_then(Path::file_name)
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Unsorted".into())
}

pub(crate) fn analyze(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
) -> Result<Analysis, String> {
    analyze_with_check(path, aircraft, policy, &|| Ok(()))
}

pub(crate) fn analyze_with_check(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Analysis, String> {
    check()?;
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("csv") || extension.eq_ignore_ascii_case("log")
        })
    {
        return Err("Supported telemetry files are .csv and .log".into());
    }
    let bytes = fs::read(path).map_err(|error| format!("Could not read the telemetry: {error}"))?;
    analyze_bytes_with_check(path, aircraft, policy, &bytes, check, None)
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hex, "{byte:02x}").expect("writing to a String is infallible");
    }
    hex
}

pub(crate) fn analyze_bytes(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
    bytes: &[u8],
) -> Result<Analysis, String> {
    analyze_bytes_with_check(path, aircraft, policy, bytes, &|| Ok(()), None)
}

// Only Flight History needs the detector's exact per-row clock. Other callers
// retain the bucket-only memory footprint.
pub(crate) fn analyze_with_clock(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
    bytes: &[u8],
) -> Result<(Analysis, Vec<Option<Stamp>>), String> {
    let mut clock = Vec::new();
    let analysis =
        analyze_bytes_with_check(path, aircraft, policy, bytes, &|| Ok(()), Some(&mut clock))?;
    Ok((analysis, clock))
}

fn analyze_bytes_with_check(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
    bytes: &[u8],
    check: &impl Fn() -> Result<(), String>,
    clock: Option<&mut Vec<Option<Stamp>>>,
) -> Result<Analysis, String> {
    check()?;
    let excluded: HashSet<_> = policy
        .exclude_sensors
        .iter()
        .map(|s| normalize_header(s))
        .collect();
    // Sloppy hashes the effective policy after removing exact duplicates and
    // requests shadowed by an exclusion. The original spelling and order matter.
    let mut seen = HashSet::new();
    let max_sensors: Vec<_> = policy
        .max_sensors
        .iter()
        .filter(|sensor| !excluded.contains(&normalize_header(sensor)) && seen.insert(*sensor))
        .map(String::as_str)
        .collect();
    let recording = records::load(bytes, policy, &max_sensors, &excluded, check, clock)?;
    check()?;
    let mut analysis = Analysis {
        sha256: sha256(bytes),
        headers: recording.headers,
        candidates: Vec::new(),
        rejected_segments: Vec::new(),
        status: "not-flight".into(),
        detail: recording.detail.into(),
        has_telemetry_schema: recording.has_telemetry_schema,
        archive_interval: None,
    };
    let buckets = &recording.buckets;
    let Some(first) = buckets.first() else {
        return Ok(analysis);
    };
    let intervals = segments::find(buckets);
    let mut all_ground = true;
    for &(start, end) in &intervals {
        check()?;
        let interval = &buckets[start..=end];
        let (classification, evidence) = segments::classify(interval);
        all_ground &= classification == Classification::Ground;
        if matches!(
            classification,
            Classification::Confirmed | Classification::Uncertain
        ) {
            let mut candidate = summarize(
                path,
                aircraft,
                first.first,
                interval,
                classification,
                evidence,
            );
            candidate.id = identity::candidate_id(
                &analysis.sha256,
                aircraft,
                &candidate.start,
                &candidate.end,
                policy,
                &max_sensors,
            )?;
            add_metrics(
                &mut candidate,
                &analysis.headers,
                &recording.vfr_present,
                interval,
            );
            analysis.candidates.push(candidate);
        } else {
            analysis.rejected_segments.push(RejectedSegment {
                start: interval[0].first.display(),
                duration: display_duration(interval),
                classification: classification.label().into(),
                evidence,
            });
        }
    }
    if !analysis.candidates.is_empty() {
        analysis.status = "flight".into();
    } else if !analysis.rejected_segments.is_empty() {
        analysis.detail = format!(
            "{} candidate(s) rejected by airborne validation",
            analysis.rejected_segments.len()
        );
    }
    if analysis.candidates.is_empty() && recording.complete && all_ground {
        if let Some(evidence) = segments::archive_airborne_evidence(buckets) {
            analysis.detail = format!("Recording retained because telemetry shows {evidence}");
        } else if intervals.is_empty() && !segments::has_unsegmented_ground_evidence(buckets) {
            analysis.detail =
                "Recording retained because telemetry does not establish ground activity.".into();
        } else if let Some(last) = buckets.last() {
            analysis.archive_interval = Some((first.first.local, last.last.local));
        }
    }
    Ok(analysis)
}

fn merge_output_vfr(interval: &[Bucket]) -> [RangeStats; VFR_NAMES.len()] {
    let mut result = [RangeStats::default(); VFR_NAMES.len()];
    for bucket in interval {
        for (merged, stats) in result.iter_mut().zip(bucket.output_vfr) {
            merged.merge(stats);
        }
    }
    result
}

fn add_metrics(
    candidate: &mut Candidate,
    headers: &[String],
    vfr_present: &[bool; VFR_NAMES.len()],
    interval: &[Bucket],
) {
    for (index, stats) in merge_output_vfr(interval).into_iter().enumerate() {
        if vfr_present[index] {
            candidate
                .metrics
                .insert(format!("Minimum {} VFR", VFR_NAMES[index]), stats.minimum);
        }
    }
    let mut temperatures = Vec::new();
    let mut maxima = Vec::new();
    for bucket in interval {
        for &(index, value) in &bucket.temperatures {
            merge_maximum(&mut temperatures, index, value);
        }
        for &(index, value) in &bucket.maxima {
            merge_maximum(&mut maxima, index, value);
        }
    }
    for (group, labels) in [
        (temperatures, &mut candidate.temperature_headers),
        (maxima, &mut candidate.maximum_headers),
    ] {
        for (index, value) in group {
            let label = format!("Maximum {}", headers[index]);
            candidate.metrics.insert(label.clone(), Some(value));
            labels.push(label);
        }
    }
}

fn summarize(
    path: &Path,
    aircraft: &str,
    origin: Stamp,
    interval: &[Bucket],
    classification: Classification,
    evidence: String,
) -> Candidate {
    let start = interval[0].first;
    let end = interval[interval.len() - 1].last;
    let mut notes = Vec::new();
    if classification == Classification::Uncertain {
        notes.push("Uncertain flight".into());
    }
    for (name, stats) in VFR_NAMES.into_iter().zip(merge_output_vfr(interval)) {
        if stats.low_count >= 2 {
            notes.push(format!("{name} VFR dropout"));
        }
    }
    let max_gap = interval
        .windows(2)
        .map(|pair| pair[1].first.seconds_since(pair[0].last))
        .fold(0.0, f64::max);
    if max_gap >= 5.0 {
        notes.push(format!("Telemetry gap {max_gap:.1}s"));
    }
    Candidate {
        id: String::new(),
        path: path.to_owned(),
        aircraft: aircraft.to_owned(),
        start: start.isoformat(),
        end: end.isoformat(),
        start_seconds: start.seconds_since(origin),
        end_seconds: end.seconds_since(origin),
        start_source_row: interval
            .iter()
            .map(|bucket| bucket.first_source_row)
            .min()
            .unwrap(),
        end_source_row: interval
            .iter()
            .map(|bucket| bucket.last_source_row)
            .max()
            .unwrap(),
        display_start: start.display(),
        duration: display_duration(interval),
        confidence: classification.label().into(),
        evidence,
        notes: notes.join("; "),
        metrics: BTreeMap::new(),
        temperature_headers: Vec::new(),
        maximum_headers: Vec::new(),
    }
}

fn display_duration(interval: &[Bucket]) -> String {
    let seconds = interval[interval.len() - 1]
        .last
        .seconds_since(interval[0].first);
    let seconds = seconds.round_ties_even() as u64;
    format!(
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    )
}

#[cfg(test)]
mod tests;
