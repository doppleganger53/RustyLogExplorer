use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Timelike};
use csv::StringRecord;
use regex::Regex;

use crate::telemetry::open_table;

use super::{MetricPolicy, BUCKET_SECONDS, VFR_NAMES};

const CONTROL_NAMES: [&str; 4] = ["rudder", "elevator", "aileron", "throttle"];
const THROTTLE: usize = 3;

#[derive(Clone, Copy, Debug)]
pub(super) struct Stamp {
    pub(super) local: NaiveDateTime,
    offset: Option<i32>,
}

impl Stamp {
    fn new(local: NaiveDateTime, offset: Option<i32>) -> Self {
        Self {
            local: local
                .with_nanosecond(local.nanosecond() / 1000 * 1000)
                .unwrap_or(local),
            offset,
        }
    }

    fn absolute_microseconds(self) -> i64 {
        self.local.and_utc().timestamp_micros() - i64::from(self.offset.unwrap_or(0)) * 1_000_000
    }

    fn microseconds_since(self, earlier: Self) -> i64 {
        self.absolute_microseconds() - earlier.absolute_microseconds()
    }

    pub(super) fn seconds_since(self, earlier: Self) -> f64 {
        self.microseconds_since(earlier) as f64 / 1_000_000.0
    }

    pub(super) fn isoformat(self) -> String {
        let mut result = self.local.format("%Y-%m-%dT%H:%M:%S").to_string();
        if self.local.nanosecond() != 0 {
            result.push_str(&self.local.format("%.6f").to_string());
        }
        if let Some(offset) = self.offset {
            let sign = if offset < 0 { '-' } else { '+' };
            let seconds = offset.unsigned_abs();
            result.push_str(&format!(
                "{sign}{:02}:{:02}",
                seconds / 3600,
                seconds / 60 % 60
            ));
            if seconds % 60 != 0 {
                result.push_str(&format!(":{:02}", seconds % 60));
            }
        }
        result
    }

    pub(super) fn display(self) -> String {
        self.local.format("%Y-%m-%d %H:%M:%S").to_string()
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct RangeStats {
    pub(super) minimum: Option<f64>,
    pub(super) maximum: Option<f64>,
    pub(super) count: usize,
    pub(super) low_count: usize,
}

impl RangeStats {
    fn add(&mut self, value: f64) {
        if value.is_finite() {
            self.minimum = Some(self.minimum.map_or(value, |current| current.min(value)));
            self.maximum = Some(self.maximum.map_or(value, |current| current.max(value)));
            self.count += 1;
        }
    }

    fn add_vfr(&mut self, value: f64) {
        self.add(value);
        self.low_count += usize::from(value <= 5.0);
    }

    pub(super) fn merge(&mut self, other: Self) {
        if let Some(value) = other.minimum {
            self.minimum = Some(self.minimum.map_or(value, |current| current.min(value)));
        }
        if let Some(value) = other.maximum {
            self.maximum = Some(self.maximum.map_or(value, |current| current.max(value)));
        }
        self.count += other.count;
        self.low_count += other.low_count;
    }

    pub(super) fn span(self) -> f64 {
        self.minimum
            .zip(self.maximum)
            .map_or(0.0, |(low, high)| high - low)
    }

    pub(super) fn midpoint(self) -> Option<f64> {
        Some((self.minimum? + self.maximum?) / 2.0)
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Signal {
    Airspeed,
    GpsSpeed,
    Rpm,
    Altitude,
    VerticalSpeed,
    AccelX,
    AccelY,
    AccelZ,
    PropulsionCurrent,
    PropulsionConsumption,
}

const SIGNAL_COUNT: usize = Signal::PropulsionConsumption as usize + 1;

#[derive(Debug)]
pub(super) struct Bucket {
    pub(super) index: i64,
    pub(super) first: Stamp,
    pub(super) last: Stamp,
    pub(super) controls: [RangeStats; CONTROL_NAMES.len()],
    pub(super) vfr: [RangeStats; VFR_NAMES.len()],
    pub(super) output_vfr: [RangeStats; VFR_NAMES.len()],
    pub(super) rssi: HashMap<usize, RangeStats>,
    pub(super) motion: bool,
    evidence: [RangeStats; SIGNAL_COUNT],
    pub(super) temperatures: Vec<(usize, f64)>,
    pub(super) maxima: Vec<(usize, f64)>,
    pub(super) throttle_active: usize,
    pub(super) throttle_samples: usize,
    pub(super) altitude_has_sentinel: bool,
}

impl Bucket {
    fn new(index: i64, stamp: Stamp) -> Self {
        Self {
            index,
            first: stamp,
            last: stamp,
            controls: [RangeStats::default(); CONTROL_NAMES.len()],
            vfr: [RangeStats::default(); VFR_NAMES.len()],
            output_vfr: [RangeStats::default(); VFR_NAMES.len()],
            rssi: HashMap::new(),
            motion: false,
            evidence: [RangeStats::default(); SIGNAL_COUNT],
            temperatures: Vec::new(),
            maxima: Vec::new(),
            throttle_active: 0,
            throttle_samples: 0,
            altitude_has_sentinel: false,
        }
    }

    pub(super) fn signal(&self, signal: Signal) -> RangeStats {
        self.evidence[signal as usize]
    }
}

#[derive(Default)]
struct Columns {
    date: Option<usize>,
    time: Option<usize>,
    timestamp: Option<usize>,
    control: [Option<usize>; CONTROL_NAMES.len()],
    vfr: Vec<(usize, usize, bool)>,
    rssi: Vec<(usize, usize)>,
    motion: Vec<(usize, f64)>,
    evidence: Vec<(usize, Signal, f64)>,
    temperatures: Vec<(usize, Temperature)>,
    maxima: Vec<usize>,
}

#[derive(Clone, Copy)]
enum Temperature {
    Celsius,
    Fahrenheit,
}

impl Temperature {
    fn valid(self, value: f64) -> bool {
        let celsius = match self {
            Self::Celsius => value,
            Self::Fahrenheit => (value - 32.0) * 5.0 / 9.0,
        };
        (-100.0..=1200.0).contains(&celsius)
    }
}

pub(super) struct Telemetry {
    pub(super) headers: Vec<String>,
    pub(super) buckets: Vec<Bucket>,
    pub(super) vfr_present: [bool; VFR_NAMES.len()],
    pub(super) detail: &'static str,
    pub(super) complete: bool,
}

impl Telemetry {
    fn unusable(headers: Vec<String>, detail: &'static str) -> Self {
        Self {
            headers,
            buckets: Vec::new(),
            vfr_present: [false; VFR_NAMES.len()],
            detail,
            complete: false,
        }
    }
}

pub(super) fn load(
    bytes: &[u8],
    policy: &MetricPolicy,
    max_sensors: &[&str],
    excluded: &HashSet<String>,
) -> Result<Telemetry, String> {
    let text = String::from_utf8_lossy(bytes);
    if text.trim_start_matches('\u{feff}').trim().is_empty() {
        return Ok(Telemetry::unusable(Vec::new(), "empty file"));
    }
    let (header, mut reader) = open_table(text.as_bytes())?;
    let headers = deduplicate_headers(&header);
    let normalized: Vec<_> = headers.iter().map(|name| normalize_header(name)).collect();
    let columns = classify_columns(&normalized, policy, max_sensors, excluded);
    if columns.date.is_none() && columns.time.is_none() && columns.timestamp.is_none() {
        return Ok(Telemetry::unusable(headers, "no usable timestamp column"));
    }
    if columns.control.iter().any(Option::is_none) {
        return Ok(Telemetry::unusable(
            headers,
            "missing one or more primary control columns",
        ));
    }
    if columns.vfr.is_empty() && columns.rssi.is_empty() {
        return Ok(Telemetry::unusable(
            headers,
            "no VFR or RSSI link-quality column",
        ));
    }

    let mut origin: Option<Stamp> = None;
    let mut buckets = BTreeMap::new();
    let mut complete = true;
    let mut row = StringRecord::new();
    while reader
        .read_record(&mut row)
        .map_err(|error| error.to_string())?
    {
        complete &= row.len() == headers.len();
        let Some(stamp) = timestamp(&row, &columns) else {
            complete = false;
            continue;
        };
        let first = *origin.get_or_insert(stamp);
        let elapsed = stamp.microseconds_since(first);
        if stamp.offset.is_some() != first.offset.is_some() || elapsed < 0 {
            complete = false;
            continue;
        }
        let index = elapsed / (1_000_000 * BUCKET_SECONDS);
        let bucket = buckets
            .entry(index)
            .or_insert_with(|| Bucket::new(index, stamp));
        if stamp.microseconds_since(bucket.first) < 0 {
            bucket.first = stamp;
        }
        if stamp.microseconds_since(bucket.last) > 0 {
            bucket.last = stamp;
        }
        complete &= add_row(bucket, &row, &columns, &normalized);
    }
    let mut vfr_present = [false; VFR_NAMES.len()];
    for &(_, family, capture) in &columns.vfr {
        vfr_present[family] |= capture;
    }
    Ok(Telemetry {
        headers,
        buckets: buckets.into_values().collect(),
        vfr_present,
        detail: "",
        complete,
    })
}

pub(super) fn normalize_header(value: &str) -> String {
    value
        .replace('\u{feff}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn deduplicate_headers(header: &StringRecord) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    header
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let raw = name.replace('\u{feff}', "");
            let name = raw.trim();
            let name = if name.is_empty() {
                format!("Unnamed: {index}")
            } else {
                name.to_owned()
            };
            let count = counts.entry(name.clone()).or_default();
            let unique = if *count == 0 {
                name
            } else {
                format!("{name}.{count}")
            };
            *count += 1;
            unique
        })
        .collect()
}

fn timestamp(row: &StringRecord, columns: &Columns) -> Option<Stamp> {
    if let Some((date, time)) = columns
        .date
        .and_then(|i| row.get(i))
        .zip(columns.time.and_then(|i| row.get(i)))
    {
        if !date.is_empty() && !time.is_empty() {
            if let Some(stamp) = parse_timestamp(&format!("{date} {time}")) {
                return Some(stamp);
            }
        }
    }
    columns
        .timestamp
        .and_then(|i| row.get(i))
        .and_then(parse_timestamp)
}

fn parse_timestamp(value: &str) -> Option<Stamp> {
    let value = value.trim();
    if let Ok(stamp) = DateTime::parse_from_rfc3339(value) {
        return Some(Stamp::new(
            stamp.naive_local(),
            Some(stamp.offset().local_minus_utc()),
        ));
    }
    for format in ["%Y-%m-%d", "%Y%m%d", "%G-W%V-%u", "%GW%V%u"] {
        if let Ok(date) = NaiveDate::parse_from_str(value, format) {
            return Some(Stamp::new(date.and_hms_opt(0, 0, 0)?, None));
        }
    }
    // ISO timestamps permit a single date/time separator. The two slash date
    // forms are accepted by the reference detector's strptime fallback.
    for date_length in [10, 8] {
        let Some(date_text) = value.get(..date_length) else {
            continue;
        };
        let Some(separator_and_time) = value.get(date_length..) else {
            continue;
        };
        let mut parts = separator_and_time.chars();
        let Some(separator) = parts.next() else {
            continue;
        };
        let formats: &[&str] = if date_text.contains('/') && separator == ' ' {
            &["%Y/%m/%d", "%m/%d/%Y"]
        } else {
            &["%Y-%m-%d", "%Y%m%d", "%G-W%V-%u", "%GW%V%u"]
        };
        let Some(date) = formats
            .iter()
            .find_map(|format| NaiveDate::parse_from_str(date_text, format).ok())
        else {
            continue;
        };
        let time = parts.as_str();
        if let Some((clock, offset)) = parse_clock(time) {
            return Some(Stamp::new(date.and_time(clock), offset));
        }
    }
    None
}

fn parse_clock(value: &str) -> Option<(NaiveTime, Option<i32>)> {
    let (clock, offset) = if let Some(value) = value.strip_suffix('Z') {
        (value, Some(0))
    } else if let Some(index) = value.find(['+', '-']) {
        let (clock, timezone) = value.split_at(index);
        let digits = timezone[1..].replace(':', "");
        let hours: i32 = digits.get(..2)?.parse().ok()?;
        let minutes: i32 = if digits.len() >= 4 {
            digits.get(2..4)?.parse().ok()?
        } else {
            0
        };
        let seconds: i32 = if digits.len() == 6 {
            digits.get(4..6)?.parse().ok()?
        } else {
            0
        };
        if !matches!(digits.len(), 2 | 4 | 6) || hours >= 24 || minutes >= 60 || seconds >= 60 {
            return None;
        }
        let sign = if timezone.starts_with('-') { -1 } else { 1 };
        (clock, Some(sign * (hours * 3600 + minutes * 60 + seconds)))
    } else {
        (value, None)
    };
    let clock = clock.replace(',', ".");
    let time = ["%H:%M:%S%.f", "%H:%M", "%H%M%S%.f", "%H%M"]
        .iter()
        .find_map(|format| NaiveTime::parse_from_str(&clock, format).ok())
        .or_else(|| {
            (clock.len() == 2)
                .then(|| clock.parse().ok())
                .flatten()
                .and_then(|hour| NaiveTime::from_hms_opt(hour, 0, 0))
        })?;
    Some((time, offset))
}

fn temperature_unit(header: &str) -> Option<Temperature> {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"temp(?:erature)?|\bcht\b|\begt\b").unwrap());
    static FAHRENHEIT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"°\s*f\b|\(\s*f\s*\)|fahrenheit\b").unwrap());
    static CELSIUS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"°\s*c\b|\(\s*c\s*\)|celsius\b").unwrap());
    if !NAME.is_match(header) {
        return None;
    }
    if FAHRENHEIT.is_match(header) {
        Some(Temperature::Fahrenheit)
    } else if CELSIUS.is_match(header) {
        Some(Temperature::Celsius)
    } else {
        None
    }
}

fn servo_current_columns(headers: &[String]) -> Vec<usize> {
    static UNIT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(.*?)\s*\(\s*(ma|a|°?\s*[cf])\s*\)(\.\d+)?$").unwrap());
    static SUFFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?:current|curr|cur|temperature|temp)\s*(\d*)$").unwrap());
    static PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:current|curr|cur|temperature|temp)\b").unwrap());
    static POWER_DEVICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:esc|s?bec|battery|batt|pack|rx|receiver|tx|motor|engine|turbine)\d*\b")
            .unwrap()
    });
    let mut temperatures = HashSet::new();
    let mut currents = Vec::new();
    for (index, header) in headers.iter().enumerate() {
        let Some(unit) = UNIT.captures(header) else {
            continue;
        };
        let suffix_removed = SUFFIX.replace(&unit[1], " $1");
        let prefix_removed = PREFIX.replace(suffix_removed.trim(), "");
        let name = prefix_removed.trim();
        if !name.chars().any(char::is_alphabetic) || POWER_DEVICE.is_match(name) {
            continue;
        }
        let identity = (
            name.chars()
                .filter(|c| c.is_alphanumeric())
                .collect::<String>(),
            unit.get(3).map_or("", |value| value.as_str()),
        );
        if matches!(&unit[2], "a" | "ma") {
            currents.push((index, identity));
        } else {
            temperatures.insert(identity);
        }
    }
    currents
        .into_iter()
        .filter_map(|(index, key)| temperatures.contains(&key).then_some(index))
        .collect()
}

fn classify_columns(
    names: &[String],
    policy: &MetricPolicy,
    max_sensors: &[&str],
    excluded: &HashSet<String>,
) -> Columns {
    static ACCELERATION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^acc[xyz](?:\(|\b)").unwrap());
    let mut columns = Columns {
        date: names.iter().position(|name| name == "date"),
        time: names.iter().position(|name| name == "time"),
        timestamp: names
            .iter()
            .position(|name| name.contains("datetime") || name.contains("timestamp")),
        control: CONTROL_NAMES.map(|control| {
            names.iter().position(|name| {
                name.strip_prefix(control)
                    .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with(['(', ' ']))
            })
        }),
        ..Columns::default()
    };
    let mut requested: HashSet<_> = max_sensors
        .iter()
        .map(|sensor| normalize_header(sensor))
        .collect();
    if policy.auto_servo_currents {
        requested.extend(
            servo_current_columns(names)
                .into_iter()
                .map(|index| names[index].clone()),
        );
    }
    let mut rssi_names = HashMap::new();
    for (index, name) in names.iter().enumerate() {
        let capture = !excluded.contains(name);
        if capture && policy.auto_temperatures {
            if let Some(unit) = temperature_unit(name) {
                columns.temperatures.push((index, unit));
            }
        }
        if capture && requested.contains(name) {
            columns.maxima.push(index);
        }
        if let Some(family) = vfr_family(name) {
            columns
                .vfr
                .push((index, family, capture && policy.auto_vfr));
        }
        if name.contains("rssi") && !name.starts_with("tx rssi") {
            // Spelling differences that normalize to the same name share evidence.
            let group = *rssi_names.entry(name).or_insert(index);
            columns.rssi.push((index, group));
        }
        if name.contains("speed") && (name.contains("air") || name.contains("gps")) {
            let (motion_threshold, scale) = if name.contains("knot") {
                (8.0, 1.15078)
            } else if name.contains("km/h") || name.contains("kph") {
                (10.0, 0.621371)
            } else {
                (10.0, 1.0)
            };
            let family = if name.contains("air") {
                Signal::Airspeed
            } else {
                Signal::GpsSpeed
            };
            columns.motion.push((index, motion_threshold));
            columns.evidence.push((index, family, scale));
        } else if name.contains("rpm") && !name.contains("consum") {
            columns.motion.push((index, 1200.0));
            columns.evidence.push((index, Signal::Rpm, 1.0));
        }
        if name.contains("gps alt") || name.starts_with("altitude(") || name == "altitude" {
            let scale = if name.contains("ft") { 0.3048 } else { 1.0 };
            columns.evidence.push((index, Signal::Altitude, scale));
        }
        if name.contains("vspeed") || name.contains("vertical speed") {
            let scale = if name.contains("ft/min") || name.contains("fpm") {
                0.00508
            } else {
                1.0
            };
            columns.evidence.push((index, Signal::VerticalSpeed, scale));
        }
        if ACCELERATION.is_match(name) && name.contains("(g") {
            let signal = match name.as_bytes()[3] {
                b'x' => Signal::AccelX,
                b'y' => Signal::AccelY,
                _ => Signal::AccelZ,
            };
            columns.evidence.push((index, signal, 1.0));
        }
        if name.contains("current(a)")
            && !["rxcurrent", "rx current", "s.p current", "bec current"]
                .iter()
                .any(|token| name.contains(token))
        {
            columns
                .evidence
                .push((index, Signal::PropulsionCurrent, 1.0));
        }
        if name.contains("consum") && name.contains("mah") && !name.starts_with("rx consum") {
            columns
                .evidence
                .push((index, Signal::PropulsionConsumption, 1.0));
        }
    }
    columns
}

fn vfr_family(name: &str) -> Option<usize> {
    if !name.contains("vfr") {
        None
    } else if name.contains("2.4") || name.contains("2g4") {
        Some(1)
    } else if name.contains("lora") || name.contains("lo ra") {
        Some(2)
    } else if name.contains("900") {
        Some(3)
    } else if name.starts_with("rx vfr") || matches!(name, "rxvfr" | "vfr(%)" | "vfr") {
        Some(0)
    } else {
        None
    }
}

fn number(row: &StringRecord, column: usize) -> Option<f64> {
    let value = row.get(column)?.trim().parse::<f64>().ok()?;
    value.is_finite().then_some(value)
}

fn active_throttle(value: f64, header: &str) -> bool {
    if header.contains('%') || (0.0..=100.0).contains(&value) {
        value > 15.0
    } else if (-1100.0..=1100.0).contains(&value) {
        value > -700.0
    } else {
        value > 0.15
    }
}

fn add_row(bucket: &mut Bucket, row: &StringRecord, columns: &Columns, headers: &[String]) -> bool {
    let mut complete = true;
    for (axis, column) in columns.control.iter().copied().enumerate() {
        let Some((column, value)) = column.and_then(|index| number(row, index).map(|v| (index, v)))
        else {
            complete = false;
            continue;
        };
        bucket.controls[axis].add(value);
        if axis == THROTTLE {
            bucket.throttle_samples += 1;
            bucket.throttle_active += usize::from(active_throttle(value, &headers[column]));
        }
    }
    let mut has_link = false;
    for &(column, family, capture) in &columns.vfr {
        if let Some(value) = number(row, column).filter(|value| (0.0..=100.0).contains(value)) {
            has_link = true;
            bucket.vfr[family].add_vfr(value);
            if capture {
                bucket.output_vfr[family].add_vfr(value);
            }
        }
    }
    for &(column, name) in &columns.rssi {
        if let Some(value) = number(row, column).filter(|value| (-150.0..=120.0).contains(value)) {
            has_link = true;
            bucket.rssi.entry(name).or_default().add(value);
        }
    }
    for &(column, threshold) in &columns.motion {
        bucket.motion |= number(row, column).is_some_and(|value| value >= threshold);
    }
    for &(column, signal, scale) in &columns.evidence {
        if let Some(value) = number(row, column) {
            let scaled = value * scale;
            if matches!(signal, Signal::VerticalSpeed) && scaled.abs() > 50.0 {
                continue;
            }
            if matches!(signal, Signal::Altitude) && value == -1024.0 {
                bucket.altitude_has_sentinel = true;
            }
            bucket.evidence[signal as usize].add(scaled);
        }
    }
    for &(column, unit) in &columns.temperatures {
        if let Some(value) = number(row, column).filter(|value| unit.valid(*value)) {
            merge_maximum(&mut bucket.temperatures, column, value);
        }
    }
    for &column in &columns.maxima {
        if let Some(value) = number(row, column).filter(|&value| value != -1024.0) {
            merge_maximum(&mut bucket.maxima, column, value);
        }
    }
    complete && has_link
}

pub(super) fn merge_maximum(values: &mut Vec<(usize, f64)>, index: usize, value: f64) {
    if let Some((_, maximum)) = values.iter_mut().find(|(column, _)| *column == index) {
        *maximum = maximum.max(value);
    } else {
        values.push((index, value));
    }
}
