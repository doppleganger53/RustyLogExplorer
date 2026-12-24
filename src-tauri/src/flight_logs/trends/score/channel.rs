//! Match sensor names only for classification and cross-links. Series identity
//! always uses the original, unmodified header (including its unit and suffix).
use std::sync::LazyLock;

use regex::Regex;

use super::Metric;
use crate::telemetry::{header_parts, suffix_base};

static RECEIVER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:rx|receiver)\d*(?:batt?(?:ery)?(?:voltage)?|voltage|volts?|v|bt|rail)",
        r"(?:\d+|left|right|a|b)?$"
    ))
    .unwrap()
});
static PACK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:vfas|vbat|escvoltage|(?:flight|main|motor|power|esc)?",
        r"(?:pack|batt?(?:ery)?)\d*(?:v|voltage|volts?)?)\d*$"
    ))
    .unwrap()
});
static CELL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:lipo\d+|(?:min|lowest|pack\d*|(?:bat\d+)?1)?cell\d*(?:voltage|volts?|v|min|batt(?:lt|rt))?\d*)$").unwrap()
});
static MOTOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:left|right|[lr])?(?:esc|motor|engine|turbine|aes)?",
        r"\d*(?:rpm|speed)(?:left|right|[lr]|adv|\d+)?$"
    ))
    .unwrap()
});
static ESC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:left|right|[lr])?esc\d*temp(?:erature)?(?:left|right|[lr]|\d+)?$").unwrap()
});
static CONTROL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\b(?:switch|sw\d*|ls\d+|ch\d+|slider|pot\d*|output|input|control|",
        r"trim|target|setpoint|limit|alarm|warning|mode|logical)\b"
    ))
    .unwrap()
});
static NON_SERVO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"esc|bec|bat|pack|cell|motor|engine|turbine|power|receiver|transmitter|rx|tx|sensor|",
        r"regulator|vfas|volt|fuel|pump|gps|load|bus|amp|speed|rpm|main|total|pdb|pmu|switch"
    ))
    .unwrap()
});
static SERVO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"servo|srv\d*|aileron|elevator|rudder|flap|spoiler|elevon|",
        r"(?:^|left|right|[lr])(?:ail|ele|elev|rud)(?:$|left|right|[lr]|\d+)"
    ))
    .unwrap()
});
static FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:current|curr|cur|temperature|temp)|(?:current|curr|cur|temperature|temp)(\d*)$",
    )
    .unwrap()
});

fn compact(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn device(header: &str, stem: &str) -> String {
    let suffix = suffix_base(header).map_or("", |base| &header[base.len()..]);
    format!("{stem}{suffix}")
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Channel {
    pub metric: Metric,
    pub pair: Option<String>,
    pub needs_pair: bool,
}

pub(super) fn classify(header: &str) -> Option<Channel> {
    let (name, unit) = header_parts(header)?;
    if CONTROL.is_match(name) || name.contains('�') {
        return None;
    }
    let key = compact(name);
    let link = |field: &str| {
        key.starts_with(field)
            || key.ends_with(field)
            || name
                .split(|c: char| !c.is_alphanumeric())
                .any(|s| s.eq_ignore_ascii_case(field))
    };
    let mut pair = None;
    let mut needs_pair = false;
    let metric = match unit.to_ascii_lowercase().as_str() {
        "%" if link("vfr") => Metric::Vfr,
        "db" | "dbm" if link("rssi") => Metric::Rssi,
        "rpm" | "rev/min" | "r/min" | "r/m"
            if MOTOR.is_match(&key)
                || matches!(key.as_str(), "motor" | "engine" | "esc" | "turbine") =>
        {
            let side = key.replace("rpm", "");
            pair = Some(device(
                header,
                &side
                    .replace("motor", "")
                    .replace("engine", "")
                    .replace("esc", "")
                    .replace("speed", ""),
            ));
            Metric::Rpm
        }
        "v" | "volt" | "volts" | "mv" if RECEIVER.is_match(&key) => Metric::ReceiverVoltage,
        "v" | "volt" | "volts" | "mv" if CELL.is_match(&key) => Metric::CellVoltage,
        "v" | "volt" | "volts" | "mv" if PACK.is_match(&key) => Metric::PackVoltage,
        "°c" | "°f" | "c" | "f" if ESC.is_match(&key) => {
            pair = Some(device(
                header,
                &key.replace("esc", "")
                    .replace("temperature", "")
                    .replace("temp", ""),
            ));
            Metric::EscTemperature
        }
        u @ ("a" | "ma" | "°c" | "°f" | "c" | "f") => {
            let current = matches!(u, "a" | "ma");
            if current && key.contains("temp") || !current && key.contains("curr") {
                return None;
            }
            let stem = FIELD.replace_all(&key, "$1");
            if !stem.chars().any(char::is_alphabetic) || stem == "sp" || NON_SERVO.is_match(&stem) {
                return None;
            }
            needs_pair = !SERVO.is_match(&stem);
            pair = Some(device(header, &stem));
            if current {
                Metric::ServoCurrent
            } else {
                Metric::ServoTemperature
            }
        }
        _ => return None,
    };
    Some(Channel {
        metric,
        pair,
        needs_pair,
    })
}
