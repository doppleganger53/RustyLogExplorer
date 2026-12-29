//! Role-based model standards extraction and read-only fleet comparison (#174).
use ethos_model::{
    ControlUncertainty, Field, Model, PhysicalSource, SignalNodeKind, TelemetryCoverage, Value,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StandardRole {
    ThrottleCut,
    ThrottleHold,
    FlightTimer,
    SdLogging,
    Failsafe,
    TelemetryAlarms,
    FlightModes,
    Trainer,
    SwitchAssignments,
    PreflightChecklist,
}

impl StandardRole {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::ThrottleCut => "Throttle Cut",
            Self::ThrottleHold => "Throttle Hold",
            Self::FlightTimer => "Flight Timer",
            Self::SdLogging => "SD Logging Switch",
            Self::Failsafe => "Failsafe Policy",
            Self::TelemetryAlarms => "Telemetry Alarms & Callouts",
            Self::FlightModes => "Flight Modes Switch",
            Self::Trainer => "Trainer",
            Self::SwitchAssignments => "Standard Switch Assignments",
            Self::PreflightChecklist => "Preflight Checklist",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StandardDefinition {
    pub id: String,
    pub name: String,
    pub description: String,
    pub builtin: bool,
    pub roles: Vec<StandardRole>,
}

pub(crate) fn builtin_standards() -> Vec<StandardDefinition> {
    vec![
        StandardDefinition {
            id: "core-safety-controls".into(),
            name: "Core Safety & Controls".into(),
            description: "Throttle cut, flight timer, SD logging, telemetry alarms, flight modes, failsafe, trainer, and switch assignments.".into(),
            builtin: true,
            roles: vec![
                StandardRole::ThrottleCut,
                StandardRole::FlightTimer,
                StandardRole::SdLogging,
                StandardRole::TelemetryAlarms,
                StandardRole::FlightModes,
                StandardRole::Failsafe,
                StandardRole::Trainer,
                StandardRole::SwitchAssignments,
            ],
        },
        StandardDefinition {
            id: "safety-essentials".into(),
            name: "Safety Essentials".into(),
            description: "Throttle cut, throttle hold, failsafe policy, preflight checklist, and telemetry alarms.".into(),
            builtin: true,
            roles: vec![
                StandardRole::ThrottleCut,
                StandardRole::ThrottleHold,
                StandardRole::Failsafe,
                StandardRole::PreflightChecklist,
                StandardRole::TelemetryAlarms,
            ],
        },
        StandardDefinition {
            id: "telemetry-logging".into(),
            name: "Telemetry & Logging".into(),
            description: "SD logging switch, telemetry alarms & callouts, and flight timer.".into(),
            builtin: true,
            roles: vec![
                StandardRole::SdLogging,
                StandardRole::TelemetryAlarms,
                StandardRole::FlightTimer,
            ],
        },
    ]
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoleItem {
    pub slot_label: String,
    pub summary: String,
    pub settings: BTreeMap<String, String>,
    pub signature: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(crate) enum RoleExtraction {
    Present { items: Vec<RoleItem> },
    Absent,
    Uncertain { reason: String },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelStandardsProfile {
    pub roles: BTreeMap<StandardRole, RoleExtraction>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CompareStatus {
    Same,
    Different,
    Missing,
    CannotDetermine,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingDiff {
    pub setting: String,
    pub reference: String,
    pub target: String,
    pub differs: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StandardsCell {
    pub role: StandardRole,
    pub status: CompareStatus,
    pub target_summary: String,
    pub match_note: String,
    pub diffs: Vec<SettingDiff>,
    pub ethos_steps: Vec<String>,
    pub target_setting_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StandardsTargetColumn {
    pub source_key: String,
    pub name: String,
    pub board: String,
    pub reference_summaries: BTreeMap<StandardRole, String>,
    pub cells: BTreeMap<StandardRole, StandardsCell>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StandardsComparisonReport {
    pub standard: StandardDefinition,
    pub reference_key: String,
    pub reference_name: String,
    pub reference_board: String,
    pub reference_summaries: BTreeMap<StandardRole, String>,
    pub targets: Vec<StandardsTargetColumn>,
    pub same_count: usize,
    pub different_count: usize,
    pub missing_count: usize,
    pub cannot_determine_count: usize,
}

fn field_map<'a>(fields: &'a [Field]) -> BTreeMap<&'a str, &'a Field> {
    fields.iter().map(|f| (f.path.as_str(), f)).collect()
}

fn int_val(fields: &BTreeMap<&str, &Field>, path: &str) -> Option<i64> {
    match &fields.get(path)?.typed {
        Value::Integer(n) => Some(*n),
        Value::Enum { raw, .. } => Some(*raw),
        _ => None,
    }
}

fn text_val<'a>(fields: &'a BTreeMap<&str, &Field>, path: &str) -> Option<&'a str> {
    fields.get(path).map(|f| f.value.as_str())
}

fn is_always_off(field: Option<&&Field>) -> bool {
    matches!(
        field.map(|f| &f.typed),
        Some(Value::Source {
            category: 1,
            member: 0,
            options: 1,
        })
    )
}

fn normalize_source(
    path: &str,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
) -> std::result::Result<String, String> {
    let Some(field) = fields.get(path) else {
        return Err(format!("Missing field {path}"));
    };
    if field.is_opaque() {
        return Err(format!("{path} is opaque"));
    }
    if field.is_unresolved_enum() {
        return Err(format!("{path} is an unresolved enum"));
    }
    if let Some(src) = physical.get(path) {
        if let Some(uncertainty) = &src.uncertainty {
            return Err(format!("{path} control uncertainty: {uncertainty:?}"));
        }
        if let Some(ctrl) = &src.control {
            let mut parts = vec![ctrl.name.to_owned()];
            if let Some(pos) = &src.position {
                parts.push(format!("{pos:?}").to_lowercase());
            }
            if src.inverted == Some(true) {
                parts.push("inverted".into());
            }
            if (src.options & 8) != 0 && (src.unknown_options & 8) == 0 {
                parts.push("edge".into());
            }
            return Ok(parts.join(" "));
        }
        return Err(format!("{path} refers to an unknown physical control"));
    }
    match &field.typed {
        Value::Absent => Ok("None".into()),
        Value::Reference { collection, slot } => {
            let name = fields
                .get(format!("{collection}[{slot}].name").as_str())
                .map(|f| f.value.as_str())
                .filter(|s| !s.is_empty());
            Ok(match name {
                Some(n) => format!("{collection}:{n}"),
                None => format!("{collection}[{slot}]"),
            })
        }
        _ => Ok(field.value.clone()),
    }
}

fn stop_before_or_in(model: &Model, prefix: &str) -> Option<String> {
    let stop = model.decode_stop()?;
    if stop.path.starts_with(prefix) || prefix == "any" {
        return Some(format!("Decoder stopped at {}: {}", stop.path, stop.reason));
    }
    None
}

fn extract_throttle_role(
    model: &Model,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
    is_hold: bool,
) -> RoleExtraction {
    let sg = model.signal_graph();
    if sg.coverage.declared_mixes != Some(sg.coverage.decoded_mixes) {
        return RoleExtraction::Uncertain {
            reason: "Mixes section is partially decoded.".into(),
        };
    }
    if let Some(reason) = stop_before_or_in(model, "mixes") {
        return RoleExtraction::Uncertain { reason };
    }
    let count = int_val(fields, "mixes.count").unwrap_or(0).max(0) as usize;
    let mut items = Vec::new();
    for i in 0..count {
        let root = format!("mixes[{i}]");
        if int_val(fields, &format!("{root}.key")) != Some(16) {
            continue;
        }
        if sg.coverage.partial_mixes.contains(&root) {
            return RoleExtraction::Uncertain {
                reason: format!("Throttle mix M{} ({root}) is partially decoded.", i + 1),
            };
        }
        let cond_path = if is_hold {
            format!("{root}.hold.active_condition")
        } else {
            format!("{root}.cut.active_condition")
        };
        let cond_field = fields.get(cond_path.as_str());
        if matches!(cond_field.map(|f| &f.typed), Some(Value::Absent)) || is_always_off(cond_field)
        {
            continue;
        }
        let cond = match normalize_source(&cond_path, fields, physical) {
            Ok(v) => v,
            Err(reason) => return RoleExtraction::Uncertain { reason },
        };
        let mut settings = BTreeMap::new();
        settings.insert("Active condition".into(), cond.clone());
        let ch_count = int_val(fields, &format!("{root}.channels.count"))
            .unwrap_or(0)
            .max(0) as usize;
        let channels: Vec<String> = (0..ch_count)
            .filter_map(|j| {
                int_val(fields, &format!("{root}.channels[{j}].index"))
                    .filter(|&c| c > 0)
                    .map(|c| format!("CH{c}"))
            })
            .collect();
        settings.insert(
            "Output channels".into(),
            if channels.is_empty() {
                "None".into()
            } else {
                channels.join(", ")
            },
        );
        if is_hold {
            let hold_val = match normalize_source(&format!("{root}.hold.value"), fields, physical) {
                Ok(v) => v,
                Err(reason) => return RoleExtraction::Uncertain { reason },
            };
            settings.insert("Hold value".into(), hold_val.clone());
            let sig = format!("hold|{cond}|{hold_val}|{}", settings["Output channels"]);
            items.push(RoleItem {
                slot_label: format!(
                    "M{} ({})",
                    i + 1,
                    text_val(fields, &format!("{root}.name")).unwrap_or("Throttle")
                ),
                summary: format!("M{} · {cond} → {hold_val}", i + 1),
                settings,
                signature: sig,
            });
        } else {
            let trig =
                match normalize_source(&format!("{root}.cut.trigger_value"), fields, physical) {
                    Ok(v) => v,
                    Err(reason) => return RoleExtraction::Uncertain { reason },
                };
            let idle = match normalize_source(&format!("{root}.cut.idle_value"), fields, physical) {
                Ok(v) => v,
                Err(reason) => return RoleExtraction::Uncertain { reason },
            };
            let sticky = text_val(fields, &format!("{root}.cut.sticky"))
                .unwrap_or("Unknown")
                .to_owned();
            settings.insert("Trigger value".into(), trig.clone());
            settings.insert("Idle value".into(), idle.clone());
            settings.insert("Sticky".into(), sticky.clone());
            let sig = format!(
                "cut|{cond}|{trig}|{idle}|{sticky}|{}",
                settings["Output channels"]
            );
            items.push(RoleItem {
                slot_label: format!(
                    "M{} ({})",
                    i + 1,
                    text_val(fields, &format!("{root}.name")).unwrap_or("Throttle")
                ),
                summary: format!("M{} · {cond} → {trig}", i + 1),
                settings,
                signature: sig,
            });
        }
    }
    if items.is_empty() {
        RoleExtraction::Absent
    } else {
        RoleExtraction::Present { items }
    }
}

fn extract_timers(
    model: &Model,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
) -> RoleExtraction {
    if let Some(reason) = stop_before_or_in(model, "timers") {
        return RoleExtraction::Uncertain { reason };
    }
    let Some(count) = int_val(fields, "timers.count") else {
        return RoleExtraction::Uncertain {
            reason: "Timers collection was not decoded.".into(),
        };
    };
    let mut items = Vec::new();
    for i in 0..(count.max(0) as usize) {
        let root = format!("timers[{i}]");
        let mode = text_val(fields, &format!("{root}.mode"))
            .unwrap_or("Unknown")
            .to_owned();
        let start_val = text_val(fields, &format!("{root}.start_value"))
            .unwrap_or("0")
            .to_owned();
        let alarm_val = text_val(fields, &format!("{root}.alarm_value"))
            .unwrap_or("0")
            .to_owned();
        let persist = text_val(fields, &format!("{root}.persistent"))
            .unwrap_or("Off")
            .to_owned();
        let start_cond =
            match normalize_source(&format!("{root}.start_condition"), fields, physical) {
                Ok(v) => v,
                Err(reason) => return RoleExtraction::Uncertain { reason },
            };
        let reset_cond =
            match normalize_source(&format!("{root}.reset_condition"), fields, physical) {
                Ok(v) => v,
                Err(reason) => return RoleExtraction::Uncertain { reason },
            };
        let mut settings = BTreeMap::new();
        settings.insert("Mode".into(), mode.clone());
        settings.insert("Start value".into(), start_val.clone());
        settings.insert("Alarm value".into(), alarm_val.clone());
        settings.insert("Start condition".into(), start_cond.clone());
        settings.insert("Reset condition".into(), reset_cond.clone());
        settings.insert("Persistent".into(), persist.clone());
        let name = text_val(fields, &format!("{root}.name")).unwrap_or("");
        let label = if name.is_empty() {
            format!("T{}", i + 1)
        } else {
            format!("T{} ({name})", i + 1)
        };
        let sig = format!("{mode}|{start_val}|{alarm_val}|{start_cond}|{reset_cond}|{persist}");
        items.push(RoleItem {
            slot_label: label,
            summary: format!("T{} · {mode} · {start_cond}", i + 1),
            settings,
            signature: sig,
        });
    }
    if items.is_empty() {
        RoleExtraction::Absent
    } else {
        RoleExtraction::Present { items }
    }
}

fn extract_sd_logging(
    model: &Model,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
) -> RoleExtraction {
    if let Some(reason) = stop_before_or_in(model, "functions") {
        return RoleExtraction::Uncertain { reason };
    }
    let Some(count) = int_val(fields, "functions.count") else {
        return RoleExtraction::Uncertain {
            reason: "Special functions collection was not decoded.".into(),
        };
    };
    let mut items = Vec::new();
    for i in 0..(count.max(0) as usize) {
        let root = format!("functions[{i}]");
        if int_val(fields, &format!("{root}.key")) != Some(6) {
            continue;
        }
        let enabled = text_val(fields, &format!("{root}.enabled"))
            .unwrap_or("Unknown")
            .to_owned();
        let cond = match normalize_source(&format!("{root}.active_condition"), fields, physical) {
            Ok(v) => v,
            Err(reason) => return RoleExtraction::Uncertain { reason },
        };
        let interval = text_val(fields, &format!("{root}.write_interval"))
            .unwrap_or("?")
            .to_owned();
        let sticks = text_val(fields, &format!("{root}.write_sticks_and_pots"))
            .unwrap_or("?")
            .to_owned();
        let switches = text_val(fields, &format!("{root}.write_switches"))
            .unwrap_or("?")
            .to_owned();
        let logic = text_val(fields, &format!("{root}.write_logic_switches"))
            .unwrap_or("?")
            .to_owned();
        let channels = text_val(fields, &format!("{root}.write_channels"))
            .unwrap_or("?")
            .to_owned();
        let mut settings = BTreeMap::new();
        settings.insert("Enabled".into(), enabled.clone());
        settings.insert("Active condition".into(), cond.clone());
        settings.insert("Write interval".into(), interval.clone());
        settings.insert("Write sticks & pots".into(), sticks.clone());
        settings.insert("Write switches".into(), switches.clone());
        settings.insert("Write logic switches".into(), logic.clone());
        settings.insert("Write channels".into(), channels.clone());
        let sig = format!("{enabled}|{cond}|{interval}|{sticks}|{switches}|{logic}|{channels}");
        items.push(RoleItem {
            slot_label: format!("SF{}", i + 1),
            summary: format!("SF{} · {cond} ({interval})", i + 1),
            settings,
            signature: sig,
        });
    }
    if items.is_empty() {
        RoleExtraction::Absent
    } else {
        RoleExtraction::Present { items }
    }
}

fn extract_failsafe(model: &Model, fields: &BTreeMap<&str, &Field>) -> RoleExtraction {
    if let Some(reason) = stop_before_or_in(model, "rf") {
        return RoleExtraction::Uncertain { reason };
    }
    let mut settings = BTreeMap::new();
    let mut sig_parts = Vec::new();
    let mut any_rf = false;
    for slot in 0..=1 {
        let root = format!("rf.modules[{slot}]");
        let Some(enabled) = int_val(fields, &format!("{root}.enabled")) else {
            continue;
        };
        any_rf = true;
        if enabled != 1 {
            continue;
        }
        let Some(fs_field) = fields.get(format!("{root}.failsafe_mode").as_str()) else {
            return RoleExtraction::Uncertain {
                reason: format!("{root}.failsafe_mode was not decoded."),
            };
        };
        if fs_field.is_unresolved_enum() || fs_field.is_opaque() {
            return RoleExtraction::Uncertain {
                reason: format!(
                    "RF module {} failsafe mode ({}) is outside verified coverage.",
                    slot + 1,
                    fs_field.value
                ),
            };
        }
        let mod_name = text_val(fields, &format!("{root}.type")).unwrap_or("Module");
        settings.insert(
            format!("RF{} ({mod_name}) failsafe", slot + 1),
            fs_field.value.clone(),
        );
        sig_parts.push(format!("rf{slot}:{}", fs_field.value));
    }
    if !any_rf {
        return RoleExtraction::Uncertain {
            reason: "RF module records were not decoded.".into(),
        };
    }
    if let Some(cl_fs) = text_val(fields, "checklist.failsafe") {
        settings.insert("Checklist failsafe".into(), cl_fs.to_owned());
        sig_parts.push(format!("cl:{cl_fs}"));
    }
    if settings.is_empty() {
        RoleExtraction::Absent
    } else {
        let summary = settings.values().cloned().collect::<Vec<_>>().join(" · ");
        RoleExtraction::Present {
            items: vec![RoleItem {
                slot_label: "RF Failsafe".into(),
                summary,
                settings,
                signature: sig_parts.join("|"),
            }],
        }
    }
}

fn extract_telemetry_alarms(
    model: &Model,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
) -> RoleExtraction {
    if !matches!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { .. }
    ) {
        return RoleExtraction::Uncertain {
            reason: "Telemetry sensor collection is incomplete.".into(),
        };
    }
    if let Some(reason) = stop_before_or_in(model, "functions") {
        return RoleExtraction::Uncertain { reason };
    }
    let Some(count) = int_val(fields, "functions.count") else {
        return RoleExtraction::Uncertain {
            reason: "Special functions were not decoded.".into(),
        };
    };
    let sg = model.signal_graph();
    let mut items = Vec::new();
    for i in 0..(count.max(0) as usize) {
        let root = format!("functions[{i}]");
        let Some(key) = int_val(fields, &format!("{root}.key")) else {
            continue;
        };
        if !matches!(key, 3 | 5 | 7 | 11) {
            continue;
        }
        if int_val(fields, &format!("{root}.enabled")) != Some(1) {
            continue;
        }
        // Check if this function links directly or via a logic switch to a sensor.
        let direct_sensor = sg
            .links
            .iter()
            .any(|l| l.to == root && l.from.starts_with("telemetry.sensors["));
        let via_logic = sg.links.iter().any(|l| {
            l.to == root
                && l.from.starts_with("logic_switches[")
                && sg
                    .links
                    .iter()
                    .any(|sl| sl.to == l.from && sl.from.starts_with("telemetry.sensors["))
        });
        if !direct_sensor && !via_logic {
            continue;
        }
        let cond = match normalize_source(&format!("{root}.active_condition"), fields, physical) {
            Ok(v) => v,
            Err(reason) => return RoleExtraction::Uncertain { reason },
        };
        let action = text_val(fields, &format!("{root}.key"))
            .unwrap_or("Callout")
            .to_owned();
        let detail = text_val(fields, &format!("{root}.text"))
            .or_else(|| text_val(fields, &format!("{root}.elements[0].audio")))
            .unwrap_or("")
            .to_owned();
        let mut settings = BTreeMap::new();
        settings.insert("Action".into(), action.clone());
        settings.insert("Condition".into(), cond.clone());
        if !detail.is_empty() {
            settings.insert("Callout".into(), detail.clone());
        }
        let sig = format!("{action}|{cond}|{detail}");
        items.push(RoleItem {
            slot_label: format!("SF{}", i + 1),
            summary: format!("SF{} · {action} · {cond}", i + 1),
            settings,
            signature: sig,
        });
    }
    if items.is_empty() {
        RoleExtraction::Absent
    } else {
        RoleExtraction::Present { items }
    }
}

fn extract_flight_modes(
    model: &Model,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
) -> RoleExtraction {
    if let Some(reason) = stop_before_or_in(model, "flight_modes") {
        return RoleExtraction::Uncertain { reason };
    }
    let Some(count) = int_val(fields, "flight_modes.count") else {
        return RoleExtraction::Uncertain {
            reason: "Flight modes collection was not decoded.".into(),
        };
    };
    if count <= 0 {
        return RoleExtraction::Absent;
    }
    let mut settings = BTreeMap::new();
    settings.insert("Mode count".into(), count.to_string());
    let mut mode_sigs = Vec::new();
    for i in 0..(count as usize) {
        let root = format!("flight_modes[{i}]");
        let cond = match normalize_source(&format!("{root}.active_condition"), fields, physical) {
            Ok(v) => v,
            Err(reason) => return RoleExtraction::Uncertain { reason },
        };
        let fade_in = text_val(fields, &format!("{root}.fade_in")).unwrap_or("0 s");
        settings.insert(format!("FM{i} activation"), cond.clone());
        mode_sigs.push(format!("{cond}@{fade_in}"));
    }
    mode_sigs.sort();
    RoleExtraction::Present {
        items: vec![RoleItem {
            slot_label: format!("{count} flight modes"),
            summary: format!("{count} modes"),
            settings,
            signature: mode_sigs.join("|"),
        }],
    }
}

fn extract_trainer(
    model: &Model,
    fields: &BTreeMap<&str, &Field>,
    physical: &BTreeMap<String, PhysicalSource>,
) -> RoleExtraction {
    if let Some(reason) = stop_before_or_in(model, "trainer") {
        return RoleExtraction::Uncertain { reason };
    }
    let Some(mode_field) = fields.get("trainer.mode") else {
        return RoleExtraction::Uncertain {
            reason: "Trainer section was not decoded.".into(),
        };
    };
    if mode_field.is_unresolved_enum() || mode_field.is_opaque() {
        return RoleExtraction::Uncertain {
            reason: "Trainer mode is outside verified coverage.".into(),
        };
    }
    let mode = mode_field.value.clone();
    if mode == "Off" {
        return RoleExtraction::Absent;
    }
    let link = text_val(fields, "trainer.link")
        .or_else(|| text_val(fields, "trainer.links[0]"))
        .unwrap_or("Unknown")
        .to_owned();
    let cond = fields
        .get("trainer.condition")
        .map(|_| normalize_source("trainer.condition", fields, physical))
        .transpose()
        .unwrap_or(None)
        .unwrap_or_else(|| "None".into());
    let mut settings = BTreeMap::new();
    settings.insert("Mode".into(), mode.clone());
    settings.insert("Link".into(), link.clone());
    settings.insert("Condition".into(), cond.clone());
    RoleExtraction::Present {
        items: vec![RoleItem {
            slot_label: "Trainer".into(),
            summary: format!("{mode} · {link} · {cond}"),
            settings,
            signature: format!("{mode}|{link}|{cond}"),
        }],
    }
}

fn extract_switch_assignments(
    model: &Model,
    physical: &BTreeMap<String, PhysicalSource>,
) -> RoleExtraction {
    if model.decode_stop().is_some() {
        return RoleExtraction::Uncertain {
            reason: "Model decoding is incomplete; switch assignments cannot be confirmed.".into(),
        };
    }
    let sg = model.signal_graph();
    let mut by_control: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (field, src) in physical {
        if let Some(u) = &src.uncertainty {
            if matches!(
                u,
                ControlUncertainty::UnsupportedBoard | ControlUncertainty::UnknownMember
            ) {
                return RoleExtraction::Uncertain {
                    reason: format!("Physical control uncertainty on {field}: {u:?}"),
                };
            }
        }
        let Some(ctrl) = &src.control else {
            continue;
        };
        if matches!(
            ctrl.kind,
            ethos_model::ControlKind::Stick | ethos_model::ControlKind::Trim
        ) {
            continue;
        }
        let owner = field.split('.').next().unwrap_or(field.as_str());
        let role = sg
            .nodes
            .iter()
            .find(|n| n.id == owner)
            .map(|n| match n.kind {
                SignalNodeKind::Mix => format!("Mix ({})", n.label),
                SignalNodeKind::Function => format!("SF ({})", n.label),
                SignalNodeKind::Mode => "Flight mode".into(),
                SignalNodeKind::Timer => "Timer".into(),
                SignalNodeKind::Logic => "Logical switch".into(),
                _ => owner.to_owned(),
            })
            .unwrap_or_else(|| owner.to_owned());
        by_control
            .entry(ctrl.name.to_owned())
            .or_default()
            .insert(role);
    }
    if by_control.is_empty() {
        return RoleExtraction::Absent;
    }
    let mut settings = BTreeMap::new();
    let mut sig_parts = Vec::new();
    for (ctrl, roles) in &by_control {
        let joined = roles.iter().cloned().collect::<Vec<_>>().join(", ");
        settings.insert(ctrl.clone(), joined.clone());
        sig_parts.push(format!("{ctrl}={joined}"));
    }
    RoleExtraction::Present {
        items: vec![RoleItem {
            slot_label: format!("{} controls", by_control.len()),
            summary: format!("{} controls assigned", by_control.len()),
            settings,
            signature: sig_parts.join("|"),
        }],
    }
}

fn extract_checklist(model: &Model, fields: &BTreeMap<&str, &Field>) -> RoleExtraction {
    if let Some(reason) = stop_before_or_in(model, "checklist") {
        return RoleExtraction::Uncertain { reason };
    }
    let Some(fs) = text_val(fields, "checklist.failsafe") else {
        return RoleExtraction::Uncertain {
            reason: "Preflight checklist was not decoded.".into(),
        };
    };
    let mut settings = BTreeMap::new();
    settings.insert("Failsafe check".into(), fs.to_owned());
    if let Some(sa) = text_val(fields, "checklist.switches.sa") {
        settings.insert("SA check".into(), sa.to_owned());
    }
    let sig = settings
        .iter()
        .map(|(k, v)| format!("{k}:{v}"))
        .collect::<Vec<_>>()
        .join("|");
    RoleExtraction::Present {
        items: vec![RoleItem {
            slot_label: "Checklist".into(),
            summary: format!("Failsafe {fs}"),
            settings,
            signature: sig,
        }],
    }
}

pub(crate) fn extract_profile(model: &Model) -> ModelStandardsProfile {
    let raw_fields = model.fields();
    let fields = field_map(&raw_fields);
    let physical = model.physical_sources();
    let mut roles = BTreeMap::new();
    roles.insert(
        StandardRole::ThrottleCut,
        extract_throttle_role(model, &fields, &physical, false),
    );
    roles.insert(
        StandardRole::ThrottleHold,
        extract_throttle_role(model, &fields, &physical, true),
    );
    roles.insert(
        StandardRole::FlightTimer,
        extract_timers(model, &fields, &physical),
    );
    roles.insert(
        StandardRole::SdLogging,
        extract_sd_logging(model, &fields, &physical),
    );
    roles.insert(StandardRole::Failsafe, extract_failsafe(model, &fields));
    roles.insert(
        StandardRole::TelemetryAlarms,
        extract_telemetry_alarms(model, &fields, &physical),
    );
    roles.insert(
        StandardRole::FlightModes,
        extract_flight_modes(model, &fields, &physical),
    );
    roles.insert(
        StandardRole::Trainer,
        extract_trainer(model, &fields, &physical),
    );
    roles.insert(
        StandardRole::SwitchAssignments,
        extract_switch_assignments(model, &physical),
    );
    roles.insert(
        StandardRole::PreflightChecklist,
        extract_checklist(model, &fields),
    );
    ModelStandardsProfile { roles }
}

fn summarize_role(ext: &RoleExtraction) -> String {
    match ext {
        RoleExtraction::Absent => "Not configured".into(),
        RoleExtraction::Uncertain { .. } => "Cannot determine".into(),
        RoleExtraction::Present { items } => items
            .first()
            .map(|i| i.summary.clone())
            .unwrap_or_else(|| "Configured".into()),
    }
}

pub(crate) struct ModelForStandards {
    pub source_key: String,
    pub name: String,
    pub board: String,
    pub profile: ModelStandardsProfile,
}

pub(crate) fn compare_standards(
    reference: &ModelForStandards,
    targets: &[ModelForStandards],
    standard: &StandardDefinition,
) -> StandardsComparisonReport {
    let mut ref_summaries = BTreeMap::new();
    for &role in &standard.roles {
        let ext = reference
            .profile
            .roles
            .get(&role)
            .cloned()
            .unwrap_or(RoleExtraction::Absent);
        ref_summaries.insert(role, summarize_role(&ext));
    }

    let mut same_count = 0usize;
    let mut different_count = 0usize;
    let mut missing_count = 0usize;
    let mut cannot_determine_count = 0usize;

    let target_cols = targets
        .iter()
        .map(|target| {
            let mut cells = BTreeMap::new();
            for &role in &standard.roles {
                let ref_ext = reference
                    .profile
                    .roles
                    .get(&role)
                    .cloned()
                    .unwrap_or(RoleExtraction::Absent);
                let tgt_ext = target
                    .profile
                    .roles
                    .get(&role)
                    .cloned()
                    .unwrap_or(RoleExtraction::Absent);

                let cell = match (&ref_ext, &tgt_ext) {
                    (RoleExtraction::Uncertain { reason }, _)
                    | (_, RoleExtraction::Uncertain { reason }) => {
                        cannot_determine_count += 1;
                        StandardsCell {
                            role,
                            status: CompareStatus::CannotDetermine,
                            target_summary: "Decoder limit".into(),
                            match_note: format!(
                                "{reason} Uncertain results are never reported as matches."
                            ),
                            diffs: Vec::new(),
                            ethos_steps: vec![format!(
                                "Verify {} manually on {} in ETHOS.",
                                role.title(),
                                target.name
                            )],
                            target_setting_path: None,
                        }
                    }
                    (RoleExtraction::Absent, RoleExtraction::Absent) => {
                        same_count += 1;
                        StandardsCell {
                            role,
                            status: CompareStatus::Same,
                            target_summary: "Not configured".into(),
                            match_note: "Not configured in either model.".into(),
                            diffs: Vec::new(),
                            ethos_steps: vec!["No changes required.".into()],
                            target_setting_path: None,
                        }
                    }
                    (RoleExtraction::Present { items: ref_items }, RoleExtraction::Absent) => {
                        missing_count += 1;
                        let ref_item = &ref_items[0];
                        let diffs = ref_item
                            .settings
                            .iter()
                            .map(|(k, v)| SettingDiff {
                                setting: k.clone(),
                                reference: v.clone(),
                                target: "Missing".into(),
                                differs: true,
                            })
                            .collect();
                        StandardsCell {
                            role,
                            status: CompareStatus::Missing,
                            target_summary: "Not configured".into(),
                            match_note: format!(
                                "Present in {} ({}) but missing in {}.",
                                reference.name, ref_item.slot_label, target.name
                            ),
                            diffs,
                            ethos_steps: vec![
                                format!("Open {} on the radio in ETHOS.", target.name),
                                format!(
                                    "Add a {} entry matching {} ({}).",
                                    role.title(),
                                    reference.name,
                                    ref_item.summary
                                ),
                            ],
                            target_setting_path: None,
                        }
                    }
                    (RoleExtraction::Absent, RoleExtraction::Present { items: tgt_items }) => {
                        different_count += 1;
                        let tgt_item = &tgt_items[0];
                        let diffs = tgt_item
                            .settings
                            .iter()
                            .map(|(k, v)| SettingDiff {
                                setting: k.clone(),
                                reference: "Not configured".into(),
                                target: v.clone(),
                                differs: true,
                            })
                            .collect();
                        StandardsCell {
                            role,
                            status: CompareStatus::Different,
                            target_summary: tgt_item.summary.clone(),
                            match_note: format!(
                                "Configured in {} ({}) while {} has none.",
                                target.name, tgt_item.slot_label, reference.name
                            ),
                            diffs,
                            ethos_steps: vec![format!(
                                "Review {} ({}) in {} and remove or disable if not intended.",
                                role.title(),
                                tgt_item.slot_label,
                                target.name
                            )],
                            target_setting_path: None,
                        }
                    }
                    (
                        RoleExtraction::Present { items: ref_items },
                        RoleExtraction::Present { items: tgt_items },
                    ) => {
                        // Greedy 1-to-1 matching across ALL reference and target items:
                        // exact signature matches first, then best setting overlap.
                        let mut used_tgt = vec![false; tgt_items.len()];
                        let mut pairs: Vec<(&RoleItem, Option<&RoleItem>)> =
                            Vec::with_capacity(ref_items.len());
                        let mut unassigned_ref = Vec::new();
                        for (ri, r_item) in ref_items.iter().enumerate() {
                            if let Some(ti) = tgt_items
                                .iter()
                                .enumerate()
                                .position(|(ti, t)| !used_tgt[ti] && t.signature == r_item.signature)
                            {
                                used_tgt[ti] = true;
                                pairs.push((r_item, Some(&tgt_items[ti])));
                            } else {
                                unassigned_ref.push((ri, r_item));
                            }
                        }
                        for (_, r_item) in unassigned_ref {
                            let best_ti = tgt_items
                                .iter()
                                .enumerate()
                                .filter(|(ti, _)| !used_tgt[*ti])
                                .max_by_key(|(_, cand)| {
                                    r_item
                                        .settings
                                        .iter()
                                        .filter(|(k, v)| cand.settings.get(*k) == Some(*v))
                                        .count()
                                })
                                .map(|(ti, _)| ti);
                            if let Some(ti) = best_ti {
                                used_tgt[ti] = true;
                                pairs.push((r_item, Some(&tgt_items[ti])));
                            } else {
                                pairs.push((r_item, None));
                            }
                        }

                        let multi = ref_items.len() > 1 || tgt_items.len() > 1;
                        let mut diffs: Vec<SettingDiff> = Vec::new();
                        let mut steps: Vec<String> = Vec::new();
                        let mut notes: Vec<String> = Vec::new();

                        for (idx, (r_item, maybe_t)) in pairs.iter().enumerate() {
                            let prefix = if multi {
                                format!("[#{} {}] ", idx + 1, r_item.slot_label)
                            } else {
                                String::new()
                            };
                            let Some(t_item) = maybe_t else {
                                diffs.push(SettingDiff {
                                    setting: format!("{}{} (missing)", prefix, r_item.slot_label),
                                    reference: r_item.summary.clone(),
                                    target: "Missing".into(),
                                    differs: true,
                                });
                                steps.push(format!(
                                    "Add {} entry on {} matching {} ({}).",
                                    role.title(),
                                    target.name,
                                    r_item.slot_label,
                                    r_item.summary
                                ));
                                continue;
                            };

                            if r_item.slot_label != t_item.slot_label {
                                notes.push(format!(
                                    "Matched by role (not slot index): {} ↔ {}.",
                                    r_item.slot_label, t_item.slot_label
                                ));
                            } else {
                                notes.push(format!(
                                    "Matched {} by role and behavior.",
                                    t_item.slot_label
                                ));
                            }

                            let mut keys: BTreeSet<&str> = BTreeSet::new();
                            keys.extend(r_item.settings.keys().map(String::as_str));
                            keys.extend(t_item.settings.keys().map(String::as_str));
                            let mut item_diffs = Vec::new();
                            for k in keys {
                                let rv = r_item
                                    .settings
                                    .get(k)
                                    .cloned()
                                    .unwrap_or_else(|| "—".into());
                                let tv = t_item
                                    .settings
                                    .get(k)
                                    .cloned()
                                    .unwrap_or_else(|| "—".into());
                                let differs = rv != tv;
                                item_diffs.push(SettingDiff {
                                    setting: format!("{prefix}{k}"),
                                    reference: rv,
                                    target: tv,
                                    differs,
                                });
                            }
                            if item_diffs.iter().any(|d| d.differs) {
                                steps.push(format!(
                                    "Open {} → {} on {}.",
                                    role.title(),
                                    t_item.slot_label,
                                    target.name
                                ));
                                for d in item_diffs.iter().filter(|d| d.differs) {
                                    steps.push(format!(
                                        "Change {} from '{}' to '{}'.",
                                        d.setting, d.target, d.reference
                                    ));
                                }
                            }
                            diffs.extend(item_diffs);
                        }

                        for (ti, t_item) in tgt_items.iter().enumerate() {
                            if used_tgt[ti] {
                                continue;
                            }
                            diffs.push(SettingDiff {
                                setting: format!("{} (extra in target)", t_item.slot_label),
                                reference: "Not in reference".into(),
                                target: t_item.summary.clone(),
                                differs: true,
                            });
                            steps.push(format!(
                                "Review extra {} entry ({}) in {} and remove or disable if unintended.",
                                role.title(),
                                t_item.slot_label,
                                target.name
                            ));
                        }

                        let any_diff = diffs.iter().any(|d| d.differs);
                        let target_summary = if tgt_items.len() == 1 {
                            tgt_items[0].summary.clone()
                        } else {
                            format!("{} entries ({})", tgt_items.len(), tgt_items[0].summary)
                        };
                        let match_note = if notes.is_empty() {
                            format!("Compared {} reference entries.", ref_items.len())
                        } else {
                            notes.join(" ")
                        };

                        if !any_diff {
                            same_count += 1;
                            StandardsCell {
                                role,
                                status: CompareStatus::Same,
                                target_summary,
                                match_note,
                                diffs,
                                ethos_steps: vec!["Already matches the reference standard.".into()],
                                target_setting_path: None,
                            }
                        } else {
                            different_count += 1;
                            StandardsCell {
                                role,
                                status: CompareStatus::Different,
                                target_summary,
                                match_note,
                                diffs,
                                ethos_steps: steps,
                                target_setting_path: None,
                            }
                        }
                    }
                };
                cells.insert(role, cell);
            }
            StandardsTargetColumn {
                source_key: target.source_key.clone(),
                name: target.name.clone(),
                board: target.board.clone(),
                reference_summaries: ref_summaries.clone(),
                cells,
            }
        })
        .collect();

    StandardsComparisonReport {
        standard: standard.clone(),
        reference_key: reference.source_key.clone(),
        reference_name: reference.name.clone(),
        reference_board: reference.board.clone(),
        reference_summaries: ref_summaries,
        targets: target_cols,
        same_count,
        different_count,
        missing_count,
        cannot_determine_count,
    }
}
