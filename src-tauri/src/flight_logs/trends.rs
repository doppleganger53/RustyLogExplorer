//! Passive fleet monitoring. No command in this module writes a logbook.
mod feed;
mod health;
mod measure;
mod model;
pub(crate) mod session;
mod signals;
pub(crate) use session::TrendSession;

use crate::telemetry::RecordingInterval;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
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
    #[serde(default)]
    incomplete: BTreeSet<String>,
    #[serde(default)]
    pending_flights: Vec<model::PendingFlight>,
    #[serde(default)]
    conflicts: Vec<model::SourceConflict>,
    // Flight Logs always sees the original decisions even after a Trends-only resolution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    original_flights: Option<Vec<Flight>>,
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
    #[serde(skip)]
    summary: model::Summary,
    #[serde(skip)]
    path: std::path::PathBuf,
    #[serde(default)]
    source_name: String,
    #[serde(skip)]
    conflict: Option<String>,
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

// Factory values in the previous preferences schema, used only during import.
impl Default for Rules {
    fn default() -> Self {
        use Metric::*;
        Self {
            repeat: 3,
            defaults: [
                (ServoCurrent, 40.0),
                (ServoTemperature, 20.0),
                (Vfr, 8.0),
                (Rpm, 10.0),
                (ReceiverVoltage, 0.30),
                (EscTemperature, 25.0),
                (PackVoltage, 6.0),
                (CellVoltage, 0.25),
                (Rssi, 7.0),
            ]
            .into_iter()
            .map(|(metric, limit)| {
                (
                    metric,
                    Rule {
                        enabled: true,
                        limit,
                    },
                )
            })
            .collect(),
            overrides: BTreeMap::new(),
        }
    }
}
