//! Only raw observations support exposure. No duration is inferred from
//! a sustained window or by adding separate runs together.
use super::*;

struct Exposure<'a, 'b> {
    input: &'a Input<'b>,
    source: &'a Source,
    group: String,
    after: f64,
    verified: Option<Vec<bool>>,
}

impl Exposure<'_, '_> {
    fn record(
        &self,
        o: &mut Observation,
        rule: &str,
        severity: Severity,
        threshold: f64,
        seconds: f64,
        predicate: impl Fn(usize, f64) -> bool,
    ) {
        let matches = |i| self.source.at(i).is_some_and(|v| predicate(i, v));
        let raw = self.input.runs(matches);
        let credited = |i| self.verified.as_ref().is_none_or(|mask| mask[i]);
        // Keep a whole unsupported raw run for inspection alongside any
        // separately verified portions. Only the latter can open a finding.
        let mut spans = Vec::new();
        for run in raw {
            let first = run.first - self.input.start;
            let last = run.last - self.input.start;
            if (first..=last).all(credited) {
                spans.push((run, false));
                continue;
            }
            if severity != Severity::Critical {
                spans.push((run, true));
            }
            let mut i = first;
            while i <= last {
                if !credited(i) {
                    i += 1;
                    continue;
                }
                let from = i;
                while i <= last && credited(i) {
                    i += 1;
                }
                let mut part = run;
                part.first = self.input.start + from;
                part.last = self.input.start + i - 1;
                part.start = self.input.times[from].unwrap() as f64 / 1e6;
                part.end = self.input.times[i].unwrap() as f64 / 1e6;
                spans.push((part, false));
            }
        }
        for (run, unverified) in spans {
            let start = run.start.max(self.after);
            if run.end <= start || ((run.end - start) * 1e6).round() / 1e6 < seconds {
                continue;
            }
            // A sample can straddle the baseline edge. Clip its elapsed
            // contribution without inventing a new sample at that time.
            let mut row = run.first;
            while row < run.last
                && self.input.times[row + 1 - self.input.start]
                    .is_some_and(|t| t as f64 / 1e6 <= start)
            {
                row += 1;
            }
            o.runs.push(Run {
                rule: if unverified {
                    format!("{rule} (unverified)")
                } else {
                    rule.into()
                },
                severity,
                start,
                end: run.end,
                row,
                end_row: run.last,
                value: self.source.values[row - self.input.start],
                threshold,
                device_group: self.group.clone(),
            });
        }
    }
}

pub(super) fn evaluate(
    input: &Input<'_>,
    all: &[Source],
    s: &Source,
    rule: &RuleSpec,
    o: &mut Observation,
) {
    use Role::*;
    use Severity::{Investigate, Watch};
    let group = match o.group {
        Group::Rf => format!("Receiver{}", s.suffix),
        Group::Receiver => format!("Receiver power{}", s.suffix),
        _ => o.device.clone(),
    };
    let verified =
        matches!(o.role, ReceiverVfr | PathVfr).then(|| rf::verified(input, all, s, o.role));
    if let (Some(mask), Some(w)) = (&verified, &o.sustained) {
        if mask[w.start_row - input.start..=w.end_row - input.start].contains(&false) {
            skip(o, UNVERIFIED_RF_WINDOW);
        }
    }
    let mut event = Exposure {
        input,
        source: s,
        group,
        after: 0.,
        verified,
    };
    // Hardware and period binding are checked during replay, including after
    // an equipment edit. Emit absolute temperatures, never deltas, here.
    if let Some(limit) = &rule.critical {
        event.record(
            o,
            "Critical",
            Severity::Critical,
            limit.threshold,
            limit.seconds,
            |_, v| match limit.direction {
                Direction::Above => at_least(v, limit.threshold),
                Direction::Below => at_least(limit.threshold, v),
            },
        );
    }
    let (Some(limit), Some(seconds)) = (rule.event_threshold, rule.event_seconds) else {
        return;
    };
    match o.role {
        ReceiverVfr => event.record(
            o,
            "Receiver VFR low",
            Investigate,
            limit,
            seconds,
            |_, v| v < limit,
        ),
        PathVfr => {
            // Replay needs even short runs for the separate duration streak.
            event.record(o, "Path VFR low", Watch, limit, 0., |_, v| v < limit);
            redundant(&mut event, all, o);
        }
        WeakestCell if rule.confirmed => {
            event.record(
                o,
                "Weakest cell low",
                Investigate,
                limit,
                seconds,
                |_, v| v < limit,
            );
        }
        Fuel => event.record(o, "Fuel low", Watch, limit, seconds, |_, v| v < limit),
        Rail => {
            let baseline = input
                .range(&s.values, 0., 10., false)
                .map(|w| w.value)
                .filter(|v| *v > 0.);
            detail(o, "First 10 s baseline", baseline, "V");
            if let Some(v) = baseline {
                let threshold = v * limit / 100.;
                event.after = 10.;
                event.record(o, "Rail drop", Investigate, threshold, seconds, |_, v| {
                    at_least(threshold, v)
                });
            }
        }
        RailDifference => event.record(o, "Rail difference", Watch, limit, seconds, |_, v| {
            at_least(v, limit)
        }),
        ServoCurrent => {
            let Some(voltage) = unique(all, |v| v.role == ServoVoltage && v.device == s.device)
            else {
                detail(o, "Servo voltage", None, "V");
                return;
            };
            let paired: Vec<_> = voltage
                .values
                .iter()
                .zip(&s.values)
                .map(|(&v, a)| if a.is_finite() { v } else { f64::NAN })
                .collect();
            let median = input.median(&paired, false);
            detail(o, "Paired flight median", median, "V");
            if let Some(median) = median.filter(|v| *v > 0.) {
                event.record(
                    o,
                    "Servo current and voltage dip",
                    Investigate,
                    limit,
                    seconds,
                    |i, v| {
                        at_least(v, limit)
                            && paired[i] < median
                            && at_least(voltage_difference(median, paired[i]), 0.50)
                    },
                );
            }
        }
        TurbineEgt if rule.confirmed && !rule.installation.is_empty() => {
            event.record(o, "Turbine EGT", Investigate, limit, seconds, |_, v| {
                at_least(v, limit)
            })
        }
        _ => {}
    }
}

fn redundant(event: &mut Exposure<'_, '_>, all: &[Source], o: &mut Observation) {
    let s = event.source;
    if source::band(&source::compact(&s.label)) != "2.4 GHz" {
        return;
    }
    let Some(other) = unique(all, |p| {
        p.role == Role::PathVfr
            && p.suffix == s.suffix
            && matches!(source::band(&source::compact(&p.label)), "900 MHz" | "LoRa")
    }) else {
        return;
    };
    let Some(primary) = &mut event.verified else {
        return;
    };
    let secondary = rf::verified(event.input, all, other, Role::PathVfr);
    for (a, b) in primary.iter_mut().zip(secondary) {
        *a &= b;
    }
    // Receiver availability classifies the complete joint run. A missing
    // receiver row cannot divide two continuously low, participating paths.
    let offset = o.runs.len();
    event.record(
        o,
        "Both paths low",
        Severity::Investigate,
        55.,
        4.,
        |i, v| v < 55. && other.at(i).is_some_and(|p| p < 55.),
    );
    if o.runs.len() == offset {
        return;
    }
    let Some(receiver) = unique(all, |r| r.role == Role::ReceiverVfr && r.suffix == s.suffix)
    else {
        return;
    };
    let covered = rf::verified(event.input, all, receiver, Role::ReceiverVfr);
    for run in &mut o.runs[offset..] {
        if run.rule == "Both paths low"
            && !covered[run.row - event.input.start..=run.end_row - event.input.start]
                .contains(&false)
        {
            run.rule = "Both paths low (support)".into();
        }
    }
}
