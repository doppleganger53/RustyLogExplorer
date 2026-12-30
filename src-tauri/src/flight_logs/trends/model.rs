//! Shared measurement, replay and edit contracts for fleet health.
use super::{Flight, Metric};
use crate::flight_detection::sha256;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Group {
    #[default]
    Rf,
    Pack,
    Receiver,
    Servos,
    Propulsion,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Role {
    #[default]
    Unmapped,
    ReceiverVfr,
    PathVfr,
    Rssi,
    CellSpread,
    WeakestCell,
    CellVoltage,
    PackVoltage,
    Fuel,
    Rail,
    RailDifference,
    ReceiverCurrent,
    ServoCurrent,
    ServoVoltage,
    ServoTemperature,
    SmokeCurrent,
    SmokeTemperature,
    ElectricCurrent,
    Rpm,
    EscTemperature,
    CylinderTemperature,
    ExhaustTemperature,
    TurbineEgt,
    Calculated,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Severity {
    #[default]
    Watch,
    Investigate,
    Critical,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Condition {
    #[default]
    Unavailable,
    ContextOnly,
    Unmapped,
    Learning,
    InRange,
    Paused,
    Stale,
    Incomplete,
    Watch,
    Investigate,
    Critical,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Kind {
    #[default]
    Trend,
    Drift,
    Event,
    Setup,
    Streak,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Queue {
    #[default]
    Active,
    Later,
    History,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Direction {
    #[default]
    Above,
    Below,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Decision {
    #[default]
    Inherit,
    Include,
    Exclude,
    Explainable,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    #[default]
    Acknowledge,
    Unacknowledge,
    Snooze,
    Mute,
    Unmute,
    Pause,
    Resume,
    Wake,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Critical {
    pub enabled: bool,
    pub threshold: f64,
    pub unit: String,
    pub direction: Direction,
    pub seconds: f64,
    pub hardware: String,
    pub period: String,
    pub provenance: String,
    pub note: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct RuleSpec {
    pub confirmed: bool,
    pub installation: String,
    pub enabled: bool,
    pub trend: bool,
    pub direction: Direction,
    pub absolute: f64,
    pub fraction: f64,
    pub minimum_scale: f64,
    pub window: f64,
    pub consecutive: bool,
    pub drift: bool,
    pub minimum_duration: f64,
    pub event_period: String,
    pub event_enabled: bool,
    pub event_threshold: Option<f64>,
    pub event_seconds: Option<f64>,
    pub critical: Option<Critical>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Patch {
    pub confirmed: Option<bool>,
    pub installation: Option<String>,
    pub enabled: Option<bool>,
    pub absolute: Option<f64>,
    pub fraction: Option<f64>,
    pub minimum_scale: Option<f64>,
    pub drift: Option<bool>,
    pub minimum_duration: Option<f64>,
    pub event_period: Option<String>,
    pub event_enabled: Option<bool>,
    pub event_threshold: Option<f64>,
    pub event_seconds: Option<f64>,
    pub critical: Option<Critical>,
    pub reset: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Choice {
    pub decision: Decision,
    pub reason: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Boundary {
    pub scope_id: String,
    pub first_flight_id: String,
    pub start: String,
    pub note: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Attention {
    pub acknowledged: Option<Severity>,
    pub muted: bool,
    pub paused: bool,
    pub until: Option<i64>,
    pub flights: Option<usize>,
    pub since: String,
    pub observed: BTreeSet<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Assignment {
    pub group: Group,
    pub confirmed_meaning: String,
    pub role: Role,
    pub defaults: Option<Patch>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Pause {
    pub sensor_id: String,
    pub start: String,
    pub end: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Settings {
    pub overrides: BTreeMap<String, Patch>,
    pub archived_limits: BTreeMap<String, Patch>,
    pub quality: BTreeMap<String, Choice>,
    pub qualified: BTreeMap<String, Choice>,
    pub equipment: Vec<Boundary>,
    pub attention: BTreeMap<String, Attention>,
    pub reviewed: BTreeSet<String>,
    pub review_batches: BTreeMap<String, String>,
    pub reviewed_through: BTreeMap<String, String>,
    pub pauses: Vec<Pause>,
    pub assignments: BTreeMap<String, Assignment>,
    pub aliases: BTreeMap<String, String>,
    pub sources: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct PendingFlight {
    pub aircraft: String,
    pub candidate_id: String,
    pub display_start: String,
    pub duration: String,
    pub path: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct SourceConflict {
    pub id: String,
    pub aircraft: String,
    pub display_start: String,
    pub reason: String,
    pub selected: Option<String>,
    pub options: Vec<Flight>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Window {
    pub value: f64,
    pub row: usize,
    pub start_row: usize,
    pub end_row: usize,
    pub start: f64,
    pub end: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Run {
    pub rule: String,
    pub severity: Severity,
    pub start: f64,
    pub end: f64,
    pub row: usize,
    pub end_row: usize,
    pub value: f64,
    pub threshold: f64,
    pub device_group: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ContextValue {
    pub label: String,
    pub value: Option<f64>,
    pub unit: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Observation {
    pub id: String,
    pub label: String,
    pub unit: String,
    pub original_unit: String,
    pub role: Role,
    pub group: Group,
    pub device: String,
    pub channel_id: usize,
    pub context_key: String,
    pub resolution: f64,
    pub raw: Option<Window>,
    pub sustained: Option<Window>,
    pub absolute_raw: Option<f64>,
    pub absolute_sustained: Option<f64>,
    pub row_coverage: f64,
    pub time_coverage: f64,
    pub reason: Option<String>,
    pub runs: Vec<Run>,
    pub context: Vec<ContextValue>,
    pub raw_context: Vec<ContextValue>,
    pub contributors: Vec<String>,
    pub related: Vec<String>,
    pub calculation: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Summary {
    pub bench: bool,
    pub observations: Vec<Observation>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Assessment {
    pub id: String,
    pub flight_id: String,
    pub period: String,
    pub raw: Option<Window>,
    pub sustained: Option<Window>,
    pub absolute_raw: Option<f64>,
    pub absolute_sustained: Option<f64>,
    pub row_coverage: f64,
    pub time_coverage: f64,
    pub reason: Option<String>,
    pub qualified: bool,
    pub explained: bool,
    pub hit: bool,
    pub hits: usize,
    pub denominator: usize,
    pub reference: Vec<usize>,
    pub median: Option<f64>,
    pub threshold: Option<f64>,
    pub margin: Option<f64>,
    pub context: Vec<ContextValue>,
    pub raw_context: Vec<ContextValue>,
    pub runs: Vec<Run>,
    pub contributors: Vec<String>,
    pub related: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Sensor {
    pub id: String,
    pub aircraft: String,
    pub label: String,
    pub unit: String,
    pub original_unit: String,
    pub group: Group,
    pub role: Role,
    pub device: String,
    pub condition: Condition,
    pub rule: RuleSpec,
    pub period_rules: BTreeMap<String, RuleSpec>,
    pub fleet_scope: String,
    pub aircraft_scope: String,
    pub group_scope: String,
    pub markers: Vec<String>,
    pub points: Vec<Assessment>,
    pub warnings: Vec<String>,
    pub calculation: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Evidence {
    pub id: String,
    pub flight_id: String,
    pub run: Run,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriftLine {
    // Indices locate the measurements on the full timeline. The regression's
    // x coordinates are their zero-based ordinals in this list.
    pub indices: Vec<usize>,
    pub slope: f64,
    pub intercept: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Finding {
    pub id: String,
    pub incident_id: String,
    pub sensor_id: String,
    pub aircraft: String,
    pub group: Group,
    pub severity: Severity,
    pub kind: Kind,
    pub queue: Queue,
    pub opened: String,
    pub latest: String,
    pub recovered: Option<String>,
    pub title: String,
    pub explanation: String,
    pub acknowledged: bool,
    pub muted: bool,
    pub paused: bool,
    pub snoozed: bool,
    pub evidence: Vec<Evidence>,
    pub drift: Option<DriftLine>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Health {
    pub sensors: Vec<Sensor>,
    pub findings: Vec<Finding>,
    pub unread: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Change {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Impact {
    pub sensor_id: String,
    pub label: String,
    pub before_reference: Vec<String>,
    pub after_reference: Vec<String>,
    pub before_qualified: usize,
    pub after_qualified: usize,
    pub before_threshold: Option<f64>,
    pub after_threshold: Option<f64>,
    pub before_hits: usize,
    pub after_hits: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Preview {
    pub impacts: Vec<Impact>,
    pub opened: usize,
    pub cleared: usize,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Update {
    pub scope_id: String,
    pub patch: Patch,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Edit {
    ConfigureMany {
        updates: Vec<Update>,
    },
    Quality {
        sensor_id: String,
        flight_id: String,
        decision: Decision,
        #[serde(default)]
        reason: String,
    },
    Qualify {
        aircraft_id: String,
        flight_id: String,
        decision: Decision,
        reason: String,
    },
    Configure {
        scope_id: String,
        patch: Patch,
    },
    Equipment {
        scope_id: String,
        first_flight_id: String,
        note: String,
        proposal_id: Option<String>,
    },
    Attention {
        finding_id: String,
        action: Action,
        expiry: Option<i64>,
    },
    ReviewEvent {
        event_id: String,
        observed_evidence_ids: Vec<String>,
    },
    Assign {
        calculation_ids: Vec<String>,
        group: Group,
        confirmed_meaning: String,
        role: Role,
        defaults: Option<Patch>,
    },
    LinkHistory {
        source_ids: Vec<String>,
        canonical_id: String,
        resolution: String,
    },
    ResolveSource {
        conflict_id: String,
        flight_id: Option<String>,
    },
    Undo {
        change_id: String,
    },
}

impl Role {
    pub(super) fn group(self) -> Group {
        use Role::*;
        match self {
            ReceiverVfr | PathVfr | Rssi => Group::Rf,
            CellSpread | WeakestCell | CellVoltage | PackVoltage | Fuel => Group::Pack,
            Rail | RailDifference | ReceiverCurrent => Group::Receiver,
            ServoCurrent | ServoVoltage | ServoTemperature => Group::Servos,
            SmokeCurrent | SmokeTemperature | ElectricCurrent | Rpm | EscTemperature
            | CylinderTemperature | ExhaustTemperature | TurbineEgt => Group::Propulsion,
            // Calculations use the pilot's assignment when available.
            Calculated | Unmapped => Group::default(),
        }
    }
}

pub(super) fn key(value: impl Serialize) -> String {
    sha256(&serde_json::to_vec(&value).expect("serialize Trends identity"))
}

// Derived decimal thresholds can differ by a few representable floats from
// the same number in a CSV. Do not round readings to the displayed precision.
pub(super) fn at_least(value: f64, bound: f64) -> bool {
    value >= bound || (value - bound).abs() <= 4.0 * f64::EPSILON * value.abs().max(bound.abs())
}

// Keep the v1 key for physical channels, including the old choice of extremum.
// A derived statistic can never claim the source sensor's settings.
pub(super) fn sensor_id(aircraft: &str, label: &str, unit: &str, role: Role) -> String {
    use Role::*;
    let (metric, peak) = match role {
        ReceiverVfr | PathVfr => (Metric::Vfr, false),
        Rssi => (Metric::Rssi, false),
        Rail => (Metric::ReceiverVoltage, false),
        PackVoltage => (Metric::PackVoltage, false),
        CellVoltage => (Metric::CellVoltage, false),
        ServoCurrent => (Metric::ServoCurrent, true),
        ServoTemperature => (Metric::ServoTemperature, true),
        Rpm => (Metric::Rpm, true),
        EscTemperature => (Metric::EscTemperature, true),
        _ => return key(("v2", aircraft, label, unit, role)),
    };
    key((aircraft, label, unit, metric, peak))
}

pub(super) fn point_id(sensor_id: &str, flight_id: &str) -> String {
    key((sensor_id, flight_id))
}

pub(super) fn scope_id(aircraft: Option<&str>, role: Role) -> String {
    key(("profile", aircraft, role))
}

pub(super) fn group_scope(aircraft: &str, group: Group) -> String {
    key(("subsystem", aircraft, group))
}

pub(super) fn period_key(id: &str, period: &str) -> String {
    key((id, period))
}

impl Settings {
    // Measurement runs before the fleet is sorted. Use the verified boundary's
    // original timestamp to select the same hardware as chronological replay.
    pub(super) fn effective_at(
        &self,
        aircraft: &str,
        id: &str,
        role: Role,
        group: Group,
        start: &str,
    ) -> RuleSpec {
        if self.equipment.is_empty() {
            return self.effective(aircraft, id, role);
        }
        let subsystem = group_scope(aircraft, group);
        let period = self
            .equipment
            .iter()
            .filter(|b| b.scope_id == id || b.scope_id == aircraft || b.scope_id == subsystem)
            .filter(|b| !b.start.is_empty() && b.start.as_str() <= start)
            .max_by_key(|b| &b.start)
            .map_or("initial", |b| &b.first_flight_id);
        self.for_period(aircraft, id, role, period)
    }

    pub(super) fn for_period(
        &self,
        aircraft: &str,
        id: &str,
        role: Role,
        period: &str,
    ) -> RuleSpec {
        let mut rule = self.effective(aircraft, id, role);
        if !self.archived_limits.is_empty() {
            if let Some(saved) = self.archived_limits.get(&period_key(id, period)) {
                // An absent limit on an old installation must remain absent.
                rule.critical.clone_from(&saved.critical);
                if role == Role::TurbineEgt {
                    rule.event_threshold = saved.event_threshold;
                    rule.event_seconds = saved.event_seconds;
                }
                saved.apply(&mut rule);
            }
        }
        rule
    }

    pub(super) fn effective(&self, aircraft: &str, id: &str, role: Role) -> RuleSpec {
        let mut rule = super::signals::defaults(role);
        if let Some(defaults) = self.assignments.get(id).and_then(|a| a.defaults.as_ref()) {
            if role == Role::Calculated && defaults.absolute.is_some() {
                rule.trend = true;
            }
            defaults.apply(&mut rule);
        }
        if !self.overrides.is_empty() {
            for scope in [scope_id(None, role), scope_id(Some(aircraft), role)] {
                if let Some(patch) = self.overrides.get(&scope) {
                    patch.apply(&mut rule);
                }
            }
            if let Some(patch) = self.overrides.get(id) {
                patch.apply(&mut rule);
            }
        }
        rule
    }
}

impl Patch {
    pub(super) fn merge(&mut self, update: &Patch) -> Result<(), String> {
        let mut next = self.clone();
        for field in &update.reset {
            match field.as_str() {
                "enabled" => next.enabled = None,
                "confirmed" => next.confirmed = None,
                "installation" => next.installation = None,
                "absolute" => next.absolute = None,
                "fraction" => next.fraction = None,
                "minimumScale" => next.minimum_scale = None,
                "minimumDuration" => next.minimum_duration = None,
                "drift" => next.drift = None,
                "eventEnabled" => next.event_enabled = None,
                "eventThreshold" => next.event_threshold = None,
                "eventSeconds" => next.event_seconds = None,
                "eventPeriod" => next.event_period = None,
                "critical" => next.critical = None,
                _ => return Err("Unknown setting to reset.".into()),
            }
        }
        macro_rules! merge {
            ($($field:ident),*) => {$(if update.$field.is_some() {
                next.$field.clone_from(&update.$field);
            })*}
        }
        merge!(
            enabled,
            confirmed,
            installation,
            absolute,
            fraction,
            minimum_scale,
            minimum_duration,
            drift,
            event_enabled,
            event_threshold,
            event_seconds,
            event_period,
            critical
        );
        *self = next;
        Ok(())
    }

    fn apply(&self, rule: &mut RuleSpec) {
        macro_rules! assign {
            ($($field:ident),*) => {$(if let Some(value) = &self.$field {
                rule.$field.clone_from(value);
            })*}
        }
        assign!(
            enabled,
            confirmed,
            installation,
            absolute,
            fraction,
            minimum_scale,
            minimum_duration,
            drift,
            event_enabled,
            event_period
        );
        if let Some(threshold) = self.event_threshold {
            rule.event_threshold = Some(threshold);
        }
        if let Some(seconds) = self.event_seconds {
            rule.event_seconds = Some(seconds);
        }
        if self.critical.is_some() {
            rule.critical.clone_from(&self.critical);
        }
    }
}
