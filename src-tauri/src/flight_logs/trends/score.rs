//! Deterministic replay of accepted, chronological flight intervals. The
//! caller supplies preferences isolated to the active library and output.
mod channel;
mod replay;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use super::{
    Fleet, Flight, Metric, Period, Point, Preferences, Rule, Rules, Series, Status, Transition,
};
use crate::{
    flight_detection::sha256,
    telemetry::{header_parts, header_unit, suffix_base},
};
use channel::{classify, Channel};
use replay::{median, Replay};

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

impl Metric {
    fn peak(self) -> bool {
        matches!(
            self,
            Self::ServoCurrent | Self::ServoTemperature | Self::Rpm | Self::EscTemperature
        )
    }

    fn relative(self) -> bool {
        matches!(self, Self::ServoCurrent | Self::Rpm | Self::PackVoltage)
    }

    fn threshold(self, unit: &str, fixed: f64, limit: f64) -> Option<f64> {
        use Metric::*;
        let value = match self {
            ServoTemperature | EscTemperature => {
                fixed
                    + match unit.to_ascii_lowercase().as_str() {
                        "c" | "°c" => limit * 5.0 / 9.0,
                        _ => limit,
                    }
            }
            ReceiverVoltage | CellVoltage if unit.eq_ignore_ascii_case("mv") => {
                fixed - limit * 1000.0
            }
            ServoCurrent | Rpm | PackVoltage if fixed <= 0.0 => return None,
            ServoCurrent => fixed * (100.0 + limit) / 100.0,
            Rpm | PackVoltage => fixed * (100.0 - limit) / 100.0,
            _ => fixed - limit,
        };
        value.is_finite().then_some(value)
    }

    fn delta(self, current: f64, base: f64) -> Option<f64> {
        if self.relative() && base <= 0.0 {
            return None;
        }
        let diff = current - base;
        let change = if self.relative() {
            100.0 * diff / base
        } else {
            diff
        };
        change.is_finite().then_some(change)
    }

    fn hit(self, value: f64, threshold: f64) -> bool {
        if matches!(
            self,
            Self::ServoCurrent | Self::ServoTemperature | Self::EscTemperature
        ) {
            value >= threshold
        } else {
            value <= threshold
        }
    }
}

fn identity(parts: impl serde::Serialize) -> String {
    sha256(&serde_json::to_vec(&parts).expect("serialize trend identifiers"))
}

fn paired(sensor: &Channel, other: &Channel) -> bool {
    use Metric::*;
    sensor.pair == other.pair
        && matches!(
            (sensor.metric, other.metric),
            (ServoCurrent, ServoTemperature) | (ServoTemperature, ServoCurrent)
        )
}

pub(super) fn evaluate(fleet: &Fleet, prefs: &mut Preferences) -> Vec<Series> {
    let mut groups: BTreeMap<&str, Vec<&Flight>> = BTreeMap::new();
    for aircraft in &fleet.aircraft {
        groups.entry(aircraft).or_default();
    }
    for flight in &fleet.flights {
        groups.entry(&flight.aircraft).or_default().push(flight);
    }
    let mut result = Vec::new();
    let mut catalog = BTreeMap::new();
    for (aircraft, flights) in groups {
        // Discover a custom servo name from a simultaneous pair, then allow
        // either channel to disappear without losing the surviving readings.
        let mut channels = BTreeMap::new();
        for periods in prefs.periods.values() {
            if let Some(p) = periods.first().filter(|p| p.aircraft == aircraft) {
                if let Some(sensor) = classify(&p.label) {
                    channels.insert(p.label.clone(), sensor);
                }
            }
        }
        for flight in &flights {
            let Some(interval) = flight.interval.as_ref().filter(|_| flight.reason.is_none())
            else {
                continue;
            };
            let known: Vec<_> = interval
                .metrics
                .iter()
                .filter(|m| !m.duplicate_header)
                .filter_map(|m| {
                    let channel = catalog
                        .entry(m.label.as_str())
                        .or_insert_with(|| classify(&m.label));
                    Some((&m.label, channel.clone()?))
                })
                .collect();
            for (label, sensor) in &known {
                if !sensor.needs_pair
                    || known.iter().any(|(_, candidate)| paired(sensor, candidate))
                {
                    channels
                        .entry((*label).clone())
                        .or_insert_with(|| (*sensor).clone());
                }
            }
        }
        let typical = median(
            flights
                .iter()
                .filter_map(|f| f.interval.as_ref()?.timing.duration_seconds)
                .collect(),
        );
        for (label, channel) in channels {
            result.push(score(
                aircraft,
                &flights,
                label,
                channel,
                typical,
                prefs,
                fleet.incomplete.contains(aircraft),
            ));
        }
    }
    result
}

fn channel_name(header: &str) -> Option<(&str, &str)> {
    let (name, _) = header_parts(header)?;
    Some((
        name,
        suffix_base(header).map_or("", |base| &header[base.len()..]),
    ))
}

fn reading(f: &Flight, label: &str, metric: Metric) -> Result<f64, String> {
    if let Some(reason) = &f.reason {
        return Err(reason.clone());
    }
    let recording = f.interval.as_ref().ok_or("Recording unavailable")?;
    let m = recording
        .metrics
        .iter()
        .find(|m| m.label == label)
        .ok_or_else(|| {
            let name = channel_name(label);
            if let Some(unit) = recording
                .metrics
                .iter()
                .find(|m| {
                    !m.duplicate_header
                        && channel_name(&m.label) == name
                        && m.unit.as_deref() != header_unit(label)
                })
                .and_then(|m| m.unit.as_ref())
            {
                format!("Different recorded unit ({unit}). Kept separate.")
            } else {
                "No valid reading for this channel and unit".to_string()
            }
        })?;
    if m.duplicate_header {
        return Err("Duplicate sensor header".into());
    }
    let sample = if metric.peak() { m.max } else { m.min };
    if m.unit.as_deref() != header_unit(label) || !sample.value.is_finite() {
        return Err("Unit mismatch or invalid sample".into());
    }
    Ok(sample.value)
}

fn short_duration(f: &Flight, typical: Option<f64>) -> Option<f64> {
    let duration = f.interval.as_ref()?.timing.duration_seconds?;
    (duration < 30.0 || typical.is_some_and(|d| duration < d / 2.0)).then_some(duration)
}

fn suspect(
    f: &Flight,
    typical: Option<f64>,
    value: f64,
    last: Option<f64>,
    unit: &str,
) -> Option<String> {
    let mut reasons = vec![];
    if f.excluded_rows > 0 {
        let total = f.end_source_row - f.start_source_row + 1;
        reasons.push(format!(
            "{} of {total} sample rows had exclusions across channels",
            f.excluded_rows
        ));
    }
    if let Some(duration) = short_duration(f, typical) {
        let seconds = |value: f64| (value * 1000.).round() / 1000.;
        let limit = match typical {
            Some(d) if d > 60.0 => format!(
                "{} s (half the aircraft median of {} s)",
                seconds(d / 2.0),
                seconds(d)
            ),
            _ => "30 s".into(),
        };
        reasons.push(format!(
            "Short flight · {} s is below {limit}",
            seconds(duration)
        ));
    }
    if let Some(old) = last {
        if old > 0.0 && value > 0.0 && (value > old * 5.0 || old > value * 5.0) {
            reasons.push(format!(
                "Large step from previous valid reading · {old} {unit} → {value} {unit} (more than 5× apart). Check source and scale"
            ));
        }
    }
    (!reasons.is_empty()).then(|| reasons.join(". "))
}

fn score(
    aircraft: &str,
    flights: &[&Flight],
    label: String,
    channel: Channel,
    typical: Option<f64>,
    prefs: &mut Preferences,
    incomplete: bool,
) -> Series {
    let metric = channel.metric;
    let unit = header_unit(&label).unwrap_or_default().to_string();
    let id = identity((aircraft, &label, &unit, metric, metric.peak()));
    let periods = prefs.periods.entry(id.clone()).or_default();
    if periods.is_empty() {
        periods.push(Period::default());
    }
    let rule = prefs
        .rules
        .overrides
        .get(&id)
        .unwrap_or(&prefs.rules.defaults[&metric])
        .clone();
    let omitted = prefs.omitted.get(&id);
    let mut last = None;
    let mut points: Vec<_> = flights
        .iter()
        .map(|f| {
            let result = reading(f, &label, metric);
            let mut point = Point {
                flight_id: f.id.clone(),
                value: result.as_ref().ok().copied(),
                reason: result.err(),
                hit: false,
                suspect: None,
            };
            if periods.iter().any(|p| p.start.as_ref() == Some(&f.id)) {
                last = None;
            }
            if let Some(v) = point.value {
                point.suspect = suspect(f, typical, v, last, &unit);
                if omitted.is_some_and(|set| set.contains(&f.id)) {
                    point.reason = Some("Omitted by data quality settings".into());
                    point.value = None;
                } else {
                    last = Some(v);
                }
            }
            point
        })
        .collect();

    let markers = periods.iter().filter_map(|p| p.start.clone()).collect();
    let starts: Vec<_> = periods
        .iter()
        .map(|p| match &p.start {
            Some(id) => points.iter().position(|point| &point.flight_id == id),
            None => Some(0),
        })
        .collect();
    for (i, p) in periods.iter().enumerate().take(periods.len() - 1) {
        if let (Some(start), Some(end), Some(fixed)) = (starts[i], starts[i + 1], p.fixed) {
            if let Some(threshold) = metric.threshold(&unit, fixed, rule.limit) {
                if let Some(slice) = points.get_mut(start..end) {
                    if let Some(last_ref) = slice
                        .iter()
                        .rposition(|point| p.reference.contains(&point.flight_id))
                    {
                        for point in &mut slice[last_ref + 1..] {
                            point.hit = point.value.is_some_and(|v| metric.hit(v, threshold));
                        }
                    }
                }
            }
        }
    }

    let period = periods.last_mut().expect("initial period");
    period.aircraft = aircraft.to_owned();
    period.label = label.clone();
    period.metric = Some(metric);
    period.unit = unit.clone();

    let start = starts.last().copied().flatten();
    let mut warnings = Vec::new();
    if start.is_none() {
        warnings.push(
            "Equipment change flight unavailable. Restore it or undo the change to resume.".into(),
        );
    }
    let from = start.unwrap_or(points.len());
    let valid: Vec<_> = points
        .iter()
        .enumerate()
        .skip(from)
        .filter_map(|(i, p)| Some((i, p.value?)))
        .collect();
    let total = points.len() - from;
    if valid.len() * 2 < total {
        warnings.push(format!(
            "Sparse coverage. {} of {total} flights have a reading.",
            valid.len()
        ));
    }
    let excluded: usize = flights[from..].iter().map(|f| f.excluded_rows).sum();
    if excluded > 0 {
        warnings.push(format!(
            "{excluded} sample rows with exclusions across channels in this setup."
        ));
    }
    if incomplete {
        warnings.push(
            "Waiting for all recordings to be readable before updating this aircraft.".into(),
        );
    } else if period.fixed.is_none() && start.is_some() {
        period.reference = valid
            .iter()
            .take(5)
            .map(|(i, _)| points[*i].flight_id.clone())
            .collect();
        if period.reference.len() == 5 {
            period.fixed = median(valid.iter().take(5).map(|(_, value)| *value).collect());
        }
    }
    let members: Vec<_> = valid
        .iter()
        .copied()
        .filter(|(i, _)| period.reference.contains(&points[*i].flight_id))
        .collect();
    let mut invalid = start.is_none() || incomplete;
    if let Some(fixed) = period.fixed {
        if members.len() != 5 || median(members.iter().map(|(_, v)| *v).collect()) != Some(fixed) {
            warnings.push(
                "Locked reference invalid. Review missing or changed flights before continuing."
                    .into(),
            );
            invalid = true;
        }
        if metric.relative() && fixed <= 0.0 {
            warnings.push("A percentage rule requires a positive reference.".into());
            invalid = true;
        } else if match metric {
            Metric::ServoCurrent if unit.eq_ignore_ascii_case("ma") => fixed < 100.0,
            Metric::ServoCurrent => fixed < 0.1,
            Metric::Rpm => fixed < 100.0,
            Metric::PackVoltage if unit.eq_ignore_ascii_case("mv") => fixed < 1000.0,
            Metric::PackVoltage => fixed < 1.0,
            _ => false,
        } {
            warnings.push(
                "Small reference. A small absolute change can look large as a percentage.".into(),
            );
        }
    }
    if members
        .iter()
        .any(|(i, _)| short_duration(flights[*i], typical).is_some())
    {
        warnings.push("Short flights in reference. Compare flight durations.".into());
    }
    let threshold = period
        .fixed
        .filter(|_| !invalid)
        .and_then(|fixed| metric.threshold(&unit, fixed, rule.limit));
    let mut replay = Replay::default();
    let mut transitions = Vec::new();
    let mut follow = vec![];
    let mut status = if invalid || (valid.is_empty() && period.start.is_none()) {
        Status::Unavailable
    } else {
        Status::Learning
    };
    if let (Some(limit), Some((end, _))) = (threshold, members.last()) {
        for &(i, value) in valid.iter().filter(|(i, _)| *i > *end) {
            let point = &mut points[i];
            point.hit = metric.hit(value, limit);
            follow.push(point.flight_id.clone());
            replay.push(i, value, point.hit, prefs.rules.repeat);
            status = match replay.opening {
                Some(_) if replay.recovered => Status::Recovered,
                Some(opening) if opening == i => Status::New,
                Some(_) => Status::Ongoing,
                None if follow.len() < prefs.rules.repeat => Status::Learning,
                None => Status::InRange,
            };
            if rule.enabled && matches!(status, Status::Recovered | Status::New) {
                transitions.push(Transition {
                    flight_id: point.flight_id.clone(),
                    status,
                });
            }
        }
        if valid.iter().take_while(|(i, _)| *i <= *end).count() > 5 {
            warnings.push("Earlier readings are visible but do not replace the locked reference or count as follow-ups.".into());
        }
    }
    let recent = follow[follow.len().saturating_sub(5)..].to_vec();
    let previous = if follow.len() >= 10 {
        follow[follow.len() - 10..follow.len() - 5].to_vec()
    } else {
        vec![]
    };
    let current = replay.recent();
    let change = current
        .zip(period.fixed)
        .and_then(|(v, base)| metric.delta(v, base));
    let previous_change = current
        .zip(replay.previous())
        .and_then(|(v, base)| metric.delta(v, base));
    if !rule.enabled {
        status = Status::Paused;
    }
    let opened = replay
        .opening
        .filter(|_| rule.enabled)
        .map(|i| points[i].flight_id.clone());
    let episode = opened.as_ref().map(|open| {
        identity((
            &id,
            &period.start,
            open,
            if replay.recovered {
                follow.last()
            } else {
                None
            },
        ))
    });
    let unread = episode.is_some() && episode != period.reviewed;
    let component = channel
        .pair
        .map_or_else(|| label.clone(), |stem| format!("device:{stem}"));
    Series {
        id,
        aircraft: aircraft.to_owned(),
        label,
        unit,
        metric,
        component,
        peak: metric.peak(),
        relative: metric.relative(),
        rule,
        points,
        markers,
        reference: period.reference.clone(),
        recent,
        previous,
        fixed: period.fixed,
        current,
        change,
        previous_change,
        threshold,
        status,
        hits: replay.hits(),
        recovery: replay.recovery,
        opened,
        episode,
        unread,
        transitions,
        warnings,
    }
}
