use super::*;
use Role::*;

fn varying(s: &Source) -> bool {
    s.resolution > 0.
}

// A flat column alone is not evidence of freshness. A participating companion
// on the same device can give independent evidence of ongoing updates.
fn fresh(all: &[Source], s: &Source) -> bool {
    if varying(s) {
        return true;
    }
    all.iter().any(|p| {
        !p.ambiguous
            && p.suffix == s.suffix
            && varying(p)
            && match s.role {
                ServoCurrent | ServoTemperature | ServoVoltage => {
                    p.device == s.device
                        && matches!(p.role, ServoCurrent | ServoTemperature | ServoVoltage)
                }
                SmokeCurrent | SmokeTemperature => {
                    p.device == s.device && matches!(p.role, SmokeCurrent | SmokeTemperature)
                }
                CellSpread | WeakestCell | RailDifference => s.contributors.contains(&p.label),
                _ => false,
            }
    })
}

pub(super) fn applicable(all: &[Source], s: &Source, rule: &RuleSpec, o: &mut Observation) -> bool {
    let reason = if s.ambiguous {
        Some("Ambiguous duplicate source column")
    } else if o.raw.is_none() {
        Some("No valid observations")
    } else if o.role == Calculated && !rule.trend {
        Some("Confirm the calculation and pilot rule")
    } else if o.role == Unmapped {
        Some("Unmapped probe")
    } else if o.role == PathVfr
        && source::band(&source::compact(&s.label)).is_empty()
        && (!rule.confirmed || rule.installation.trim().is_empty())
    {
        Some("Confirm the active path and installation")
    } else if o.role == Fuel && !rule.confirmed {
        Some("Confirm a calibrated physical remaining-fuel gauge")
    } else if o.role == Fuel && (!monotonic(&s.values, false) || !varying(s)) {
        Some("Gauge stale, reset or uncertain direction")
    } else if o.role == TurbineEgt && (!rule.confirmed || rule.installation.trim().is_empty()) {
        Some("Confirm the turbine and probe installation")
    } else {
        None
    };
    if let Some(reason) = reason {
        skip(o, reason);
        return false;
    }
    // RF freshness is verified on the credited interval so unverified
    // exposure remains available as distinct, non-voting evidence.
    if !matches!(o.role, ReceiverVfr | PathVfr) && !fresh(all, s) {
        skip(o, "Freshness unverified on a constant signal");
        return false;
    }
    true
}

fn monotonic(values: &[f64], increasing: bool) -> bool {
    let mut readings = values.iter().copied().filter(|v| v.is_finite());
    let Some(mut previous) = readings.next() else {
        return false;
    };
    readings.all(|v| {
        let ok = if increasing {
            v >= previous
        } else {
            v <= previous
        };
        previous = v;
        ok
    })
}

fn load<'a>(all: &'a [Source], s: &Source) -> Option<&'a Source> {
    let esc = source::compact(&s.label).starts_with("esc");
    unique(all, |p| {
        p.role == ElectricCurrent
            && p.suffix == s.suffix
            && source::compact(&p.label).starts_with("esc") == esc
    })
}

pub(super) fn operating(
    input: &Input<'_>,
    all: &[Source],
    s: &Source,
    rule: &RuleSpec,
    o: &mut Observation,
    keys: &mut Vec<String>,
) -> Option<Vec<f64>> {
    let (peer, threshold, reason) = match o.role {
        SmokeCurrent | SmokeTemperature => {
            let current = if o.role == SmokeCurrent {
                Some(s)
            } else {
                unique(all, |p| p.role == SmokeCurrent && p.device == s.device)
            };
            (current, 0.10, "Running smoke current unavailable")
        }
        Rpm | ElectricCurrent => {
            if !rule.confirmed || (o.role == Rpm && rule.installation.trim().is_empty()) {
                skip(
                    o,
                    if o.role == Rpm {
                        "Confirm shaft, pulse scale, gearing, governor and demand"
                    } else {
                        "Confirm calibrated drive current and demand"
                    },
                );
            }
            (aux(all, Aux::Demand), 90., "Verified demand unavailable")
        }
        PackVoltage | WeakestCell | CellSpread | EscTemperature => {
            if !rule.confirmed || rule.installation.trim().is_empty() {
                skip(
                    o,
                    if o.role == EscTemperature {
                        "Confirm ESC and operating conditions"
                    } else {
                        "Confirm pack configuration and measured load"
                    },
                );
            }
            keys.extend(s.contributors.iter().cloned());
            (load(all, s), 0., "Matched measured load unavailable")
        }
        _ => return None,
    };
    let Some(peer) = peer else {
        skip(o, reason);
        if matches!(
            o.role,
            CellSpread | WeakestCell | PackVoltage | EscTemperature
        ) {
            // A missing comparison context does not erase a directly
            // observable statistic. Demand and pump use, by contrast,
            // explicitly define which rows can enter their windows.
            return None;
        }
        return Some(vec![f64::NAN; s.values.len()]);
    };
    if !input.coverage(&peer.values).qualified() {
        skip(o, "Insufficient coverage of required operating input");
    }
    keys.push(peer.label.clone());
    if matches!(o.role, SmokeCurrent | SmokeTemperature) {
        let running = input
            .runs(|i| peer.values[i] >= threshold)
            .iter()
            .filter(|run| run.duration() >= 3.)
            .map(|run| run.duration())
            .sum();
        detail(o, "Smoke operation", Some(running), "s");
    }
    Some(
        s.values
            .iter()
            .zip(&peer.values)
            .map(|(&v, &p)| {
                if p >= threshold && (threshold > 0. || p > 0.) && (o.role != PackVoltage || v > 0.)
                {
                    v
                } else {
                    f64::NAN
                }
            })
            .collect(),
    )
}

pub(super) fn rise(
    input: &Input<'_>,
    all: &[Source],
    s: &Source,
    o: &mut Observation,
    keys: &mut Vec<String>,
) {
    let range = if s.fahrenheit() { 3.6 } else { 2. };
    let before_arming =
        aux(all, Aux::Armed).and_then(|arming| input.prearm(s.index, arming.index, range));
    let (kind, baseline) = if let Some(value) = before_arming {
        ("Before arming", Some(value))
    } else {
        ("Preflight estimate", input.preflight(s.index, range))
    };
    let Some(base) = baseline.map(|v| s.number(v)) else {
        skip(
            o,
            "No stable 5 s temperature baseline. Absolute readings only",
        );
        return;
    };
    detail(o, kind, Some(base), "°C");
    keys.push(kind.into());
    if let Some(restart) = aux(all, Aux::WarmRestart) {
        let warm = restart.at(0).filter(|&v| v == 0. || v == 1.);
        keys.push(format!("Restart={warm:?}"));
        detail(o, "Warm restart", warm, "");
    }
    if let Some(raw) = &mut o.raw {
        o.absolute_raw = Some(raw.value);
        raw.value -= base;
    }
    if let Some(window) = &mut o.sustained {
        o.absolute_sustained = Some(window.value);
        window.value -= base;
    }
}

pub(super) fn bench(input: &Input<'_>, all: &[Source]) -> bool {
    let (Some(height), Some(ground), Some(armed)) = (
        aux(all, Aux::Height),
        aux(all, Aux::Ground),
        aux(all, Aux::Armed),
    ) else {
        return false;
    };
    let duration = input.interval.timing.duration_seconds.unwrap_or_default();
    duration > 0.
        && [height, ground, armed]
            .iter()
            .all(|p| input.coverage(&p.values).observed >= duration)
        && height.values.iter().all(|v| v.abs() < 5.)
        && ground.values.iter().all(|&v| v == 1.)
        && armed.values.iter().all(|&v| v == 0.)
        && all
            .iter()
            .filter(|p| p.role == Rpm || p.aux == Some(Aux::Demand))
            .all(|p| p.values.iter().all(|&v| v == 0.))
        && all
            .iter()
            .any(|p| p.aux == Some(Aux::Control) && varying(p))
}

fn related(s: &Source, p: &Source) -> bool {
    if p.aux.is_some()
        || p.index == s.index
        || p.ambiguous
        || s.suffix != p.suffix
        || s.contributors.contains(&p.label)
    {
        return false;
    }
    match s.role {
        ReceiverVfr | PathVfr | Rssi => {
            matches!(p.role, ReceiverVfr | PathVfr | Rssi)
                && (s.role == ReceiverVfr
                    || p.role == ReceiverVfr
                    || s.device == p.device
                    || s.role == PathVfr && p.role == PathVfr)
        }
        Rail | RailDifference | ReceiverCurrent => matches!(p.role, Rail | ReceiverCurrent),
        ServoCurrent | ServoTemperature | ServoVoltage => {
            matches!(p.role, ServoCurrent | ServoTemperature | ServoVoltage) && s.device == p.device
        }
        SmokeCurrent | SmokeTemperature => {
            matches!(p.role, SmokeCurrent | SmokeTemperature) && s.device == p.device
        }
        PackVoltage | CellVoltage | WeakestCell | CellSpread => {
            matches!(p.role, PackVoltage | ElectricCurrent)
        }
        ElectricCurrent | Rpm | EscTemperature => {
            matches!(p.role, ElectricCurrent | Rpm | EscTemperature | PackVoltage)
        }
        _ => false,
    }
}

pub(super) fn describe(
    input: &Input<'_>,
    all: &[Source],
    s: &Source,
    o: &mut Observation,
    keys: &mut Vec<String>,
) {
    let Some(anchor) = o
        .sustained
        .as_ref()
        .or(o.raw.as_ref())
        .map(|w| w.row - input.start)
    else {
        return;
    };
    let raw_anchor = o
        .raw
        .as_ref()
        .map(|w| w.row - input.start)
        .filter(|&i| i != anchor);
    for p in all {
        if p.ambiguous {
            continue;
        }
        let peer = related(s, p);
        if peer {
            o.related.push(p.label.clone());
        }
        let show = match p.aux {
            Some(Aux::Throttle | Aux::Demand | Aux::Mode) => true,
            Some(Aux::Control) => o.group == Group::Servos,
            Some(Aux::SmokeCommand | Aux::SmokeVoltage) => {
                matches!(o.role, SmokeCurrent | SmokeTemperature)
            }
            Some(Aux::Power) => {
                o.group == Group::Rf
                    && p.suffix == s.suffix
                    && (s.role == ReceiverVfr
                        || source::band(&source::compact(&p.label))
                            == source::band(&source::compact(&s.label)))
            }
            _ => peer,
        };
        if !show {
            continue;
        }
        let at = |i| p.at(i).filter(|&v| p.aux != Some(Aux::Power) || v > 0.);
        let value = at(anchor);
        detail(o, p.label.clone(), value, &p.unit);
        if let Some(raw) = raw_anchor {
            o.raw_context.push(ContextValue {
                label: p.label.clone(),
                value: at(raw),
                unit: p.unit.clone(),
            });
        }
        if p.aux == Some(Aux::Power) || p.aux == Some(Aux::Mode) && o.group == Group::Propulsion {
            keys.push(format!("{}={value:?}", p.label));
            if let Some(w) = &o.sustained {
                if p.values[w.start_row - input.start..=w.end_row - input.start]
                    .iter()
                    .any(|&x| {
                        let observed =
                            (x.is_finite() && (p.aux != Some(Aux::Power) || x > 0.)).then_some(x);
                        observed != value
                    })
                {
                    skip(o, "Operating mode or power changed during the window");
                }
            }
        }
    }
    if o.group == Group::Rf {
        if !o.context.iter().any(|c| c.unit == "mW") {
            detail(o, "Transmit power", None, "mW");
        }
        keys.extend(
            all.iter()
                .filter(|p| p.role == PathVfr && p.suffix == s.suffix)
                .map(|p| p.label.clone()),
        );
    }
    if matches!(o.role, SmokeCurrent | SmokeTemperature) {
        if aux(all, Aux::SmokeCommand).is_none() {
            detail(o, "Smoke command", None, "%");
        }
        if aux(all, Aux::SmokeVoltage).is_none() {
            detail(o, "Pump voltage", None, "V");
        }
    }
    if matches!(
        o.role,
        CellSpread | WeakestCell | PackVoltage | EscTemperature
    ) {
        if let Some(current) = load(all, s) {
            // Do not silently introduce a universal load tolerance.
            if let Some(w) = &o.sustained {
                if let Some(amps) = input.range(&current.values, w.start, w.end, true) {
                    keys.push(format!("{} A", amps.value));
                    detail(o, "Window load", Some(amps.value), "A");
                } else {
                    skip(o, "No verified common load window");
                }
            }
            if o.role == PackVoltage {
                sag(input, s, current, o);
            }
        }
    }
    if o.role == PackVoltage {
        if let Some(counter) = unique(all, |p| {
            p.aux == Some(Aux::Counter)
                && p.suffix == s.suffix
                && source::compact(&p.label).starts_with("esc")
                    == source::compact(&s.label).starts_with("esc")
        }) {
            consumption(input, counter, o);
        }
    }
    if matches!(o.role, WeakestCell | CellSpread) {
        for p in all.iter().filter(|p| s.contributors.contains(&p.label)) {
            detail(o, p.label.clone(), p.at(anchor), "V");
            if let Some(raw) = raw_anchor {
                o.raw_context.push(ContextValue {
                    label: p.label.clone(),
                    value: p.at(raw),
                    unit: "V".into(),
                });
            }
        }
    }
}

fn consumption(input: &Input<'_>, counter: &Source, o: &mut Observation) {
    let Some(duration) = input.interval.timing.duration_seconds.filter(|&v| v > 3.) else {
        return;
    };
    if input.coverage(&counter.values).observed < duration || !monotonic(&counter.values, true) {
        return;
    }
    let (Some(start), Some(end), Some(first), Some(last)) = (
        counter.at(0),
        counter.at(counter.values.len() - 1),
        input.range(&counter.values, 0., 3., false),
        input.range(&counter.values, duration - 3., duration, false),
    ) else {
        return;
    };
    if start < 0. || end <= start {
        return;
    }
    detail(o, "Consumption", Some(end - start), "mAh");
    detail(o, "Counter duration", Some(duration), "s");
    detail(
        o,
        "Consumption rate",
        Some((last.value - first.value) * 60. / (duration - 3.)),
        "mAh/min",
    );
}

// Use the largest observed positive current step. Check that the load persists
// on both sides and that neither channel has a gap in the supporting intervals.
fn sag(input: &Input<'_>, s: &Source, current: &Source, o: &mut Observation) {
    let step = current
        .values
        .windows(2)
        .enumerate()
        .filter_map(|(i, p)| {
            let at = input.times[i + 1]? as f64 / 1e6;
            (at >= 3. && p[1] > p[0] && at + 3. <= input.interval.timing.duration_seconds?)
                .then_some((at, p[1] - p[0]))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1));
    let Some((t, _)) = step else { return };
    let (Some(before), Some(after), Some(low), Some(high)) = (
        input.range(&s.values, t - 3., t, false),
        input.range(&s.values, t, t + 3., false),
        input.range(&current.values, t - 3., t, true),
        input.range(&current.values, t, t + 3., true),
    ) else {
        return;
    };
    if before.value > 0. && after.value > 0. && low.value >= 0. && high.value > low.value {
        detail(o, "Before load", Some(low.value), "A");
        detail(o, "Loaded", Some(high.value), "A");
        detail(
            o,
            "Sag",
            Some(100. * (before.value - after.value) / before.value),
            "%",
        );
    }
}
