//! Interpret telemetry in the detector's flight interval. Derived values and
//! event predicates are evaluated on aligned original rows, before replay.
mod context;
mod derived;
mod events;
mod rf;
mod source;
#[cfg(test)]
mod tests;

use super::{measure::Input, model::*};
pub(super) use source::convert;
use source::{Aux, Source};

pub(super) const UNVERIFIED_RF_WINDOW: &str = "RF freshness unverified during sustained window";

// Subtracting decimal CSV voltages can make identical spreads sort differently
// (5.15 - 5.10 versus 5.10 - 5.05). Restore a decimal only within the rounding
// error of the operands. Keep the original result for finer recorded values.
pub(super) fn voltage_difference(a: f64, b: f64) -> f64 {
    let difference = (a - b).abs();
    let uncertainty = a.abs().max(b.abs()) * f64::EPSILON;
    let mut scale = 1.;
    for _ in 0..=12 {
        let decimal = (difference * scale).round() / scale;
        if (decimal - difference).abs() <= uncertainty {
            return decimal;
        }
        scale *= 10.;
    }
    difference
}

pub(super) fn defaults(role: Role) -> RuleSpec {
    use Direction::*;
    use Role::*;
    let (direction, window, absolute, fraction) = match role {
        ReceiverVfr => (Below, 3., 10., 0.),
        PathVfr => (Below, 3., 15., 0.),
        CellSpread => (Above, 3., 0.05, 0.),
        WeakestCell => (Below, 3., 0.10, 0.),
        PackVoltage => (Below, 3., 0.50, 0.05),
        Rail => (Below, 3., 0.30, 0.),
        ReceiverCurrent => (Above, 5., 1., 0.50),
        ServoCurrent => (Above, 5., 0.50, 0.50),
        ServoTemperature | EscTemperature => (Above, 5., 10., 0.),
        SmokeCurrent => (Above, 3., 0.30, 0.20),
        SmokeTemperature => (Above, 3., 10., 0.),
        ElectricCurrent => (Above, 3., 5., 0.15),
        Rpm => (Below, 5., 200., 0.10),
        CylinderTemperature | ExhaustTemperature => (Above, 5., 15., 0.),
        RailDifference | TurbineEgt | Unmapped => (Above, 3., 0., 0.),
        Rssi | CellVoltage | Fuel | ServoVoltage | Calculated => (Below, 3., 0., 0.),
    };
    let event = match role {
        ReceiverVfr => Some((80., 4.)),
        PathVfr => Some((55., 10.)),
        WeakestCell => Some((3.50, 3.)),
        Fuel => Some((15., 3.)),
        Rail => Some((80., 2.)),
        RailDifference => Some((0.20, 3.)),
        ServoCurrent => Some((4., 1.)),
        _ => None,
    };
    RuleSpec {
        enabled: role != Unmapped,
        trend: absolute > 0.,
        direction,
        window,
        absolute,
        fraction,
        minimum_scale: if role == ServoCurrent { 0.50 } else { 0. },
        consecutive: matches!(
            role,
            PathVfr | ReceiverCurrent | SmokeCurrent | SmokeTemperature
        ),
        drift: absolute > 0.,
        minimum_duration: 45.,
        event_enabled: event.is_some(),
        event_threshold: event.map(|(threshold, _)| threshold),
        event_seconds: event.map(|(_, seconds)| seconds),
        ..Default::default()
    }
}

pub(super) fn assignable(unit: &str, role: Role) -> bool {
    use Role::*;
    match role {
        Calculated => true,
        Rssi => matches!(unit, "dB" | "dBm"),
        PathVfr | ReceiverVfr => unit == "%",
        PackVoltage | Rail | ServoVoltage => unit == "V",
        ReceiverCurrent | ServoCurrent | SmokeCurrent | ElectricCurrent => unit == "A",
        ServoTemperature | SmokeTemperature | EscTemperature | CylinderTemperature
        | ExhaustTemperature => unit == "°C",
        Rpm => unit == "rpm",
        Unmapped | CellSpread | CellVoltage | WeakestCell | Fuel | RailDifference | TurbineEgt => {
            false
        }
    }
}

fn unique(sources: &[Source], predicate: impl Fn(&Source) -> bool) -> Option<&Source> {
    let mut matches = sources.iter().filter(|s| predicate(s));
    let result = matches.next()?;
    (!result.ambiguous && matches.next().is_none()).then_some(result)
}

fn aux(sources: &[Source], kind: Aux) -> Option<&Source> {
    unique(sources, |s| s.aux == Some(kind))
}

fn raw(input: &Input<'_>, values: &[f64], high: bool) -> Option<Window> {
    let mut best: Option<Window> = None;
    for (i, &v) in values.iter().enumerate() {
        if !v.is_finite()
            || best
                .as_ref()
                .is_some_and(|w| if high { w.value >= v } else { w.value <= v })
        {
            continue;
        }
        let Some(time) = input.times[i] else { continue };
        let start = time as f64 / 1e6;
        let row = input.start + i;
        best = Some(Window {
            value: v,
            row,
            start_row: row,
            end_row: row,
            start,
            end: start,
        });
    }
    best
}

fn detail(o: &mut Observation, label: impl Into<String>, value: Option<f64>, unit: &str) {
    o.context.push(ContextValue {
        label: label.into(),
        value: value.filter(|n| n.is_finite()),
        unit: unit.into(),
    });
}

fn skip(o: &mut Observation, reason: &str) {
    o.reason.get_or_insert_with(|| reason.to_owned());
}

fn observe(input: &Input<'_>, settings: &Settings, all: &[Source], s: &Source) -> Observation {
    use Role::*;
    let id = sensor_id(input.aircraft, &s.label, &s.original, s.role);
    let aircraft = settings
        .aliases
        .get(input.aircraft)
        .map_or(input.aircraft, String::as_str);
    // A calculation belongs to its original source chain. An alias with an
    // identically named calculation cannot supply its meaning or limits.
    let canonical = if aircraft == input.aircraft || s.role == Calculated {
        id.clone()
    } else {
        sensor_id(aircraft, &s.label, &s.original, s.role)
    };
    let assignment = (s.role == Calculated)
        .then(|| settings.assignments.get(&id))
        .flatten()
        .filter(|a| assignable(&s.unit, a.role) && !a.confirmed_meaning.trim().is_empty());
    let role = assignment.map_or(s.role, |a| a.role);
    let group = assignment.map_or_else(
        || match role {
            Unmapped => Group::Propulsion,
            Calculated => Group::Pack,
            _ => role.group(),
        },
        |a| a.group,
    );
    let rule = settings.effective_at(aircraft, &canonical, role, group, input.display_start);
    let high = rule.direction == Direction::Above || role == Rpm;
    // Gate each physical channel independently. Non-overlapping omissions can
    // lower their intersection below 75% even when each input qualifies.
    // Windows and runs still require uninterrupted common time.
    let mut coverage = input.coverage(&s.values);
    if !s.contributors.is_empty() {
        coverage.valid = coverage.rows;
        coverage.observed = coverage.duration;
        for source in all.iter().filter(|p| s.contributors.contains(&p.label)) {
            let underlying = input.coverage(&source.values);
            coverage.valid = coverage.valid.min(underlying.valid);
            coverage.observed = coverage.observed.min(underlying.observed);
        }
    }
    let mut o = Observation {
        id,
        label: s.label.clone(),
        unit: s.unit.clone(),
        original_unit: s.original.clone(),
        role,
        group,
        device: s.device.clone(),
        channel_id: s.index,
        resolution: s.resolution,
        row_coverage: coverage.valid as f64 / coverage.rows.max(1) as f64,
        time_coverage: if coverage.duration > 0. {
            (coverage.observed / coverage.duration).min(1.)
        } else {
            0.
        },
        raw: raw(input, &s.values, high),
        contributors: s.contributors.clone(),
        calculation: (s.role == Calculated).then(|| {
            assignment.map_or_else(
                || "Recorded calculation. Formula and source chain unavailable in the CSV.".into(),
                |a| a.confirmed_meaning.clone(),
            )
        }),
        ..Default::default()
    };
    let mut keys = vec![
        rule.installation.clone(),
        o.calculation.clone().unwrap_or_default(),
    ];
    let valid = context::applicable(all, s, &rule, &mut o);
    if !coverage.qualified() {
        skip(&mut o, "Less than 75% valid rows or observed time");
    }
    let filtered = context::operating(input, all, s, &rule, &mut o, &mut keys);
    let values = filtered.as_deref().unwrap_or(&s.values);
    o.sustained = input.window(values, rule.window, high);
    if o.sustained.is_none() {
        skip(&mut o, "No complete window under the required conditions");
    }
    if role == PackVoltage && o.sustained.as_ref().is_some_and(|w| w.value <= 0.) {
        skip(&mut o, "Nonpositive pack voltage");
    }
    if matches!(
        role,
        ServoTemperature | EscTemperature | CylinderTemperature | ExhaustTemperature
    ) {
        context::rise(input, all, s, &mut o, &mut keys);
    }
    context::describe(input, all, s, &mut o, &mut keys);
    if valid {
        events::evaluate(input, all, s, &rule, &mut o);
    }
    o.context_key = key((role, keys));
    o
}

pub(super) fn summarize(input: &Input<'_>, settings: &Settings) -> Summary {
    let sources = source::read(input);
    let derived = derived::collect(&sources);
    let observations = sources
        .iter()
        .filter(|s| s.aux.is_none())
        .chain(&derived)
        .map(|s| observe(input, settings, &sources, s))
        .collect();
    Summary {
        bench: context::bench(input, &sources),
        observations,
    }
}
