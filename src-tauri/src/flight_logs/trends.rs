//! Passive fleet monitoring. No command in this module writes a logbook.
mod feed;
mod score;
pub(crate) mod session;
pub(crate) use session::TrendSession;

use crate::telemetry::RecordingInterval;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fleet {
    aircraft: Vec<String>,
    flights: Vec<Flight>,
    files: usize,
    read_count: usize,
    analyzed: usize,
    duplicates: usize,
    pending: usize,
    manual: usize,
    library_changed: bool,
    updates: Vec<FileUpdate>,
    #[serde(skip)]
    incomplete: BTreeSet<String>,
    errors: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct FileUpdate {
    path: String,
    aircraft: String,
    changed: bool,
    automatic: usize,
    manual: usize,
    duplicates: usize,
    pending: usize,
    error: Option<String>,
    // Conflicting sources and malformed data need a changed input, not a retry.
    retryable: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Flight {
    id: String,
    aircraft: String,
    display_start: String,
    duration: String,
    number: Option<u64>,
    digest: String,
    start_source_row: usize,
    end_source_row: usize,
    excluded_rows: usize,
    // None for an eligible flight, Some for a saved gap.
    reason: Option<String>,
    manual: bool,
    #[serde(skip)]
    interval: Option<RecordingInterval>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Metric {
    ServoCurrent,
    ServoTemperature,
    Vfr,
    Rpm,
    ReceiverVoltage,
    EscTemperature,
    PackVoltage,
    CellVoltage,
    Rssi,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Rule {
    enabled: bool,
    // Positive magnitude in percent, percentage points, degrees F, volts or dB.
    limit: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Rules {
    repeat: usize,
    defaults: BTreeMap<Metric, Rule>,
    overrides: BTreeMap<String, Rule>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    rules: Rules,
    periods: BTreeMap<String, Vec<Period>>,
    omitted: BTreeMap<String, BTreeSet<String>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Period {
    start: Option<String>,
    start_date: Option<String>,
    reference: Vec<String>,
    fixed: Option<f64>,
    reviewed: Option<String>,
    aircraft: String,
    label: String,
    unit: String,
    metric: Option<Metric>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Learning,
    New,
    Ongoing,
    Recovered,
    InRange,
    Paused,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Point {
    flight_id: String,
    suspect: Option<String>,
    value: Option<f64>,
    reason: Option<String>,
    hit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transition {
    flight_id: String,
    status: Status,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Series {
    id: String,
    aircraft: String,
    label: String,
    unit: String,
    metric: Metric,
    // Same component independent of units. Pair only within aircraft and metric family.
    component: String,
    peak: bool,
    relative: bool,
    rule: Rule,
    points: Vec<Point>,
    markers: Vec<String>,
    reference: Vec<String>,
    recent: Vec<String>,
    previous: Vec<String>,
    fixed: Option<f64>,
    current: Option<f64>,
    change: Option<f64>,
    previous_change: Option<f64>,
    threshold: Option<f64>,
    status: Status,
    hits: usize,
    recovery: usize,
    opened: Option<String>,
    episode: Option<String>,
    unread: bool,
    transitions: Vec<Transition>,
    warnings: Vec<String>,
}
