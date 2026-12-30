//! Only match documented sensor families together with their physical units.
//! Keep the original header (including suffix) for identity and trace handoff.
use super::*;
use crate::telemetry::{header_parts, suffix_base};
use regex::Regex;
use std::sync::LazyLock;

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub(super) enum Aux {
    Demand,
    Throttle,
    Control,
    Height,
    Armed,
    Mode,
    Power,
    Counter,
    SmokeCommand,
    Ground,
    SmokeVoltage,
    WarmRestart,
}

pub(super) struct Source {
    pub label: String,
    pub original: String,
    pub unit: String,
    pub role: Role,
    pub aux: Option<Aux>,
    pub device: String,
    pub suffix: String,
    pub index: usize,
    pub values: Vec<f64>,
    pub ambiguous: bool,
    pub resolution: f64,
    pub cell: Option<usize>,
    pub contributors: Vec<String>,
}

impl Source {
    pub fn at(&self, i: usize) -> Option<f64> {
        self.values.get(i).copied().filter(|v| v.is_finite())
    }

    pub fn number(&self, raw: f64) -> f64 {
        convert(&self.original, raw)
    }

    pub fn fahrenheit(&self) -> bool {
        matches!(self.original.to_ascii_lowercase().as_str(), "f" | "°f")
    }
}

fn canonical(unit: &str) -> &str {
    match unit.to_ascii_lowercase().as_str() {
        "v" | "mv" | "volt" | "volts" => "V",
        "ma" | "a" => "A",
        "c" | "f" | "°c" | "°f" => "°C",
        "r/m" | "r/min" | "rpm" | "rev/min" => "rpm",
        "db" => "dB",
        "dbm" => "dBm",
        "mah" => "mAh",
        "mw" | "w" => "mW",
        "ft" => "m",
        _ => unit,
    }
}

pub(in crate::flight_logs::trends) fn convert(unit: &str, value: f64) -> f64 {
    match unit.to_ascii_lowercase().as_str() {
        "mv" | "ma" => value / 1000.,
        "f" | "°f" => (value - 32.) / 1.8,
        "w" => value * 1000.,
        "ft" => value * 0.3048,
        _ => value,
    }
}

pub(super) fn compact(label: &str) -> String {
    let name = header_parts(label).map_or(label, |(name, _)| name);
    name.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

pub(super) fn band(name: &str) -> &'static str {
    if name.contains("24g") {
        "2.4 GHz"
    } else if name.contains("900m") || name.contains("r9m") {
        "900 MHz"
    } else if name.contains("lora") {
        "LoRa"
    } else {
        ""
    }
}

fn device_field(name: &str) -> &str {
    for field in [
        "temperature",
        "current",
        "voltage",
        "volt",
        "curr",
        "temp",
        "rpm",
        "status",
    ] {
        if let Some(device) = name
            .strip_suffix(field)
            .or_else(|| name.strip_prefix(field))
        {
            return device;
        }
    }
    name
}

fn servo(name: &str) -> bool {
    static SERVO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:servo|srv|(?:left|right|[lr])?(?:ail|aileron|rud|rudder|elev?|elevator|thr|throttle|flp|flap|spoiler|twheel|elevon)(?:left|right|[lr])?)\d*$").unwrap()
    });
    SERVO.is_match(name)
}

fn classify(name: &str, unit: &str) -> Option<(Role, String, Option<usize>)> {
    use Role::*;
    static RAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:(?:rx|receiver)\d*(?:batt?(?:ery)?(?:voltage)?|voltage|volts?|v|bt|rail)|becvoltage|rail)(?:\d+|left|right|a|b)?$").unwrap()
    });
    static CELL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(lipo|cell)([1-9]\d?)(?:voltage|volt|v)?$").unwrap());
    static RPM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:left|right|[lr])?(?:motor|engine|turbine|esc|aes)?\d*rpm(?:adv|left|right|[lr]|\d+)?$").unwrap()
    });

    let stem = device_field(name);
    let mut device = stem.to_owned();
    let mut cell = None;
    let role = match (unit, name) {
        (_, n)
            if n.contains("calc")
                || n.contains("average")
                || n.starts_with("avg")
                || n.starts_with("corr")
                || n.contains("1cell")
                || n.contains("cellmin")
                || n.starts_with("mincell") =>
        {
            Calculated
        }
        ("%", "rxvfr" | "receivervfr") => {
            device = "Receiver".into();
            ReceiverVfr
        }
        (
            "%",
            "vfr" | "vfr24g" | "vfr24ghz" | "vfr900m" | "vfr900mhz" | "vfrlora" | "24gvfr"
            | "900mvfr" | "loravfr",
        ) => {
            device = if band(name).is_empty() {
                "Unspecified path"
            } else {
                band(name)
            }
            .into();
            PathVfr
        }
        ("dB" | "dBm", n) if n.starts_with("rssi") || n.ends_with("rssi") => {
            if !band(name).is_empty() {
                device = band(name).into();
            }
            Rssi
        }
        ("V", n) if RAIL.is_match(n) => Rail,
        ("V", n) if CELL.is_match(n) => {
            let parts = CELL.captures(n)?;
            let index = parts[2].parse::<usize>().ok()?;
            // Multi-bank exports encode the bank before the cell number.
            let (bank, position) = if &parts[1] == "lipo" && index > 10 {
                (index / 10, index % 10)
            } else {
                (0, index)
            };
            device = if bank > 0 {
                format!("{} {bank}", &parts[1])
            } else {
                parts[1].into()
            };
            cell = Some(position);
            CellVoltage
        }
        (
            "V",
            "vfas" | "vbat" | "pack" | "packvoltage" | "flightpack" | "flightpackvoltage"
            | "escvoltage" | "motorvoltage" | "batteryvoltage",
        ) => PackVoltage,
        ("%", "fuel" | "fuelremaining" | "rdtfuel" | "rdtgaugefuel" | "gasfuel" | "aesrespect") => {
            Fuel
        }
        ("A", "rxcurrent" | "receivercurrent" | "rxcurr" | "beccurrent") => ReceiverCurrent,
        ("A", _) if servo(stem) => ServoCurrent,
        ("V", _) if servo(stem) => ServoVoltage,
        ("°C", _) if servo(stem) => ServoTemperature,
        ("A", _) if matches!(stem, "sp" | "smoke" | "smokepump") => SmokeCurrent,
        ("°C", _) if matches!(stem, "sp" | "smoke" | "smokepump") => SmokeTemperature,
        (
            "A",
            "current" | "esccurrent" | "esccurr" | "packcurrent" | "motorcurrent" | "drivecurrent",
        ) => ElectricCurrent,
        ("rpm", n) if RPM.is_match(n) => Rpm,
        ("°C", n) if n.starts_with("esc") && n.contains("temp") => EscTemperature,
        ("°C", n) if n.contains("cyl") || n.starts_with("cht") => CylinderTemperature,
        ("°C", n) if n.contains("exst") || n.contains("exhaust") && !n.contains("turbine") => {
            ExhaustTemperature
        }
        ("°C", "egt" | "turbineegt" | "turbineexhaust" | "egttemp") => TurbineEgt,
        ("°C", _) => Unmapped,
        _ => return None,
    };
    if device.is_empty() {
        device = if role == Rpm { "Motor" } else { "Drive" }.into();
    }
    Some((role, device, cell))
}

fn auxiliary(name: &str, unit: &str) -> Option<Aux> {
    use Aux::*;
    Some(match (unit, name) {
        ("%", "demand" | "motordemand" | "escdemand" | "throttledemand" | "throttle") => Demand,
        ("", "throttle") => Throttle,
        ("" | "%", "rudder" | "aileron" | "elevator") => Control,
        ("m", "relativeheight" | "relativealtitude" | "heightagl") => Height,
        ("", "groundactivity" | "onground") => Ground,
        ("", "armed" | "arming" | "motorarmed") => Armed,
        ("", "warmrestart" | "hotrestart") => WarmRestart,
        ("", "flightmode" | "governormode") => Mode,
        ("mW", n) if n.contains("power") => Power,
        ("mAh", n) if n.contains("consum") => Counter,
        ("%" | "", "smokecommand" | "smokepumpcommand" | "spcommand") => SmokeCommand,
        ("V", "spvoltage" | "smokepumpvoltage" | "smokevoltage") => SmokeVoltage,
        _ => return None,
    })
}

// Numeric CSV parsing discards trailing zeroes. Use the finest observed decimal
// precision in the original unit. A constant column provides no step evidence.
fn resolution(values: &[f64], unit: &str) -> f64 {
    let mut scale = 1.;
    let mut first = None;
    let mut changed = false;
    for &v in values.iter().filter(|v| v.is_finite()) {
        changed |= *first.get_or_insert(v) != v;
        while scale < 1e6 && ((v * scale).round() - v * scale).abs() > 1e-8 {
            scale *= 10.;
        }
        if changed && scale >= 1e6 {
            break;
        }
    }
    if changed {
        (convert(unit, 1. / scale) - convert(unit, 0.)).abs()
    } else {
        0.
    }
}

pub(super) fn read(input: &Input<'_>) -> Vec<Source> {
    input
        .recording
        .channels
        .iter()
        .flatten()
        .filter_map(|channel| {
            let info = &channel.info;
            let label = &info.label;
            let original = info.unit.as_deref().unwrap_or_default();
            let unit = canonical(original);
            let name = compact(label);
            let suffix = suffix_base(label).map_or("", |base| &label[base.len()..]);
            let aux = auxiliary(&name, unit);
            let (role, mut device, cell) = if aux.is_some() {
                (Role::Unmapped, device_field(&name).to_owned(), None)
            } else {
                classify(&name, unit)?
            };
            device.push_str(suffix);
            let mut data = input.values(info.id).to_vec();
            for (v, t) in data.iter_mut().zip(input.times) {
                if t.is_none() {
                    *v = f64::NAN;
                }
            }
            let resolution = resolution(&data, original);
            for v in &mut data {
                if unit != original {
                    *v = convert(original, *v);
                }
                if !v.is_finite()
                    || match unit {
                        "%" => !(0.0..=100.).contains(v),
                        "V" | "rpm" => *v < 0.,
                        "°C" => *v < -273.15,
                        _ => false,
                    }
                {
                    *v = f64::NAN;
                }
            }
            let ambiguous = input
                .interval
                .metrics
                .iter()
                .any(|m| m.channel_id == info.id && m.duplicate_header);
            Some(Source {
                label: label.clone(),
                original: original.into(),
                unit: unit.into(),
                role,
                aux,
                device,
                suffix: suffix.into(),
                index: info.id,
                values: data,
                ambiguous,
                resolution,
                cell,
                contributors: vec![],
            })
        })
        .collect()
}
