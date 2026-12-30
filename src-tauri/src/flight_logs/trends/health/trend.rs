//! One replay per comparable context within a confirmed equipment period.
use super::*;

const SEED: usize = 7;
const MAX_REFERENCE: usize = 15;
const DELAY: usize = 5;
const DRIFT_WINDOW: usize = 12;

pub(super) fn median(mut values: Vec<f64>) -> f64 {
    debug_assert!(!values.is_empty());
    values.sort_unstable_by(f64::total_cmp);
    let n = values.len();
    values[n / 2].midpoint(values[(n - 1) / 2])
}

fn sign(direction: Direction) -> f64 {
    match direction {
        Direction::Above => 1.,
        Direction::Below => -1.,
    }
}

// Compare to the computed trigger (e.g. 6.0 - 0.3) to avoid cancellation
// from subtracting the reading first. Never round to UI precision.
fn reached(value: f64, trigger: f64, direction: Direction) -> bool {
    at_least(sign(direction) * value, sign(direction) * trigger)
}

#[derive(Clone, Copy)]
struct Sample {
    index: usize,
    value: f64,
    resolution: f64,
}

struct Baseline {
    center: f64,
    mad: f64,
    resolution: f64,
    margin: f64,
}

impl Baseline {
    fn new(members: &[Sample], resolution: f64, sensor: &Sensor) -> Self {
        let center = median(members.iter().map(|m| m.value).collect());
        let mad = median(members.iter().map(|m| (m.value - center).abs()).collect());
        let resolution = members
            .iter()
            .map(|m| m.resolution)
            .fold(resolution, f64::max);
        let rule = &sensor.rule;
        let relative = if sensor.role == Role::ServoCurrent && center.abs() < rule.minimum_scale {
            0.
        } else {
            center.abs() * rule.fraction
        };
        let margin = rule.absolute.max(relative).max(resolution).max(3. * mad);
        Self {
            center,
            mad,
            resolution,
            margin,
        }
    }
}

fn setup_change(history: &[Sample], sensor: &Sensor) -> Option<usize> {
    let (prior, changed) = history
        .get(history.len().checked_sub(SEED + 3)?..)?
        .split_at(SEED);
    let resolution = changed.iter().map(|m| m.resolution).fold(0., f64::max);
    let base = Baseline::new(prior, resolution, sensor);
    let first_jump = (changed[0].value - prior[SEED - 1].value).abs();
    if prior
        .windows(2)
        .any(|pair| at_least((pair[1].value - pair[0].value).abs(), first_jump))
    {
        return None;
    }
    let side = (changed[0].value - base.center).signum();
    let floor = base.resolution.max(sensor.rule.absolute);
    let meaningful = base.center > 0. && base.center >= sensor.rule.minimum_scale;
    let mut low = f64::INFINITY;
    let mut high = f64::NEG_INFINITY;
    for m in changed {
        let exceeds = |limit| !at_least(side * base.center + limit, side * m.value);
        if !exceeds(floor)
            || !(exceeds(3. * base.mad) || (meaningful && exceeds(0.5 * base.center)))
        {
            return None;
        }
        low = low.min(m.value);
        high = high.max(m.value);
    }
    at_least(low + 2. * base.margin, high).then_some(changed[0].index)
}

fn drift_slope(samples: &[Sample]) -> f64 {
    debug_assert_eq!(samples.len(), DRIFT_WINDOW);
    let mut slopes = Vec::with_capacity(66);
    for (i, start) in samples.iter().enumerate() {
        for (j, end) in samples.iter().enumerate().skip(i + 1) {
            slopes.push((end.value - start.value) / (j - i) as f64);
        }
    }
    median(slopes)
}

#[derive(Default)]
struct Votes {
    recent: Vec<(f64, bool)>,
    open: Option<usize>,
}

impl Votes {
    fn push(
        &mut self,
        value: f64,
        trigger: f64,
        direction: Direction,
        consecutive: bool,
        kind: Kind,
        out: &mut Episodes<'_>,
    ) -> (bool, usize, usize) {
        let hit = reached(value, trigger, direction);
        if self.recent.len() == if consecutive { 2 } else { 5 } {
            self.recent.remove(0);
        }
        self.recent.push((value, hit));
        let hits = self.recent.iter().filter(|(_, hit)| *hit).count();
        let count = self.recent.len();
        if hit && hits >= 2 && self.open.is_none() {
            self.open = Some(out.open(kind, out.index));
        }
        if let Some(id) = self.open {
            let finding = &mut out.findings[id];
            if hit {
                finding.latest.clone_from(&out.flight.id);
                if !consecutive && hits >= 3 {
                    finding.severity = Severity::Investigate;
                }
            }
            let recent = median(self.recent.iter().map(|(v, _)| *v).collect());
            finding.explanation = if kind == Kind::Streak {
                format!("VFR stayed low for at least {trigger} s on {hits} of {count} flights. Longest run on the latest flight was {value:.2} s, with a recent median of {recent:.2} s.")
            } else {
                format!("{hits} of {count} qualified flights reached the trigger. Recent median {recent:.3} {}.", out.sensor.unit)
            };
            if !hit && !reached(recent, trigger, direction) {
                out.close(id);
                self.open = None;
            }
        }
        (hit, hits, count)
    }
}

#[derive(Default)]
pub(super) struct Trend {
    members: Vec<Sample>,
    pending: Vec<(usize, Sample)>,
    qualified: usize,
    history: Vec<Sample>,
    votes: Votes,
    frozen: Option<Baseline>,
    path: Votes,
    first_path_hit: Option<Evidence>,
    drift: Option<usize>,
    prior_slope_hit: Option<bool>,
    setup: Option<usize>,
}

impl Trend {
    pub(super) fn learning(&self) -> bool {
        self.members.len() < SEED
    }

    fn blocked(&self) -> bool {
        self.setup.is_some()
            || self.votes.open.is_some()
            || self.drift.is_some()
            || self.path.open.is_some()
    }

    pub(super) fn reference(&self, point: &mut Assessment) {
        point.reference = self.members.iter().map(|m| m.index).collect();
        point.denominator = self.votes.recent.len();
        point.hits = self.votes.recent.iter().filter(|(_, hit)| *hit).count();
        if !self.members.is_empty() {
            point.median = Some(median(self.members.iter().map(|m| m.value).collect()));
        }
    }

    pub(super) fn path_streak(&mut self, point: &Assessment, out: &mut Episodes<'_>) {
        let rule = &out.sensor.rule;
        if out.sensor.role != Role::PathVfr || !rule.event_enabled {
            return;
        }
        let longest = point
            .runs
            .iter()
            .filter(|run| run.rule == "Path VFR low")
            .max_by(|a, b| {
                run_duration(a)
                    .total_cmp(&run_duration(b))
                    .then_with(|| b.row.cmp(&a.row))
            });
        let seconds = rule.event_seconds.unwrap_or(10.);
        let verified = longest.map_or(0., run_duration);
        if verified < seconds
            && point
                .runs
                .iter()
                .any(|r| r.rule == "Path VFR low (unverified)" && run_duration(r) >= seconds)
        {
            // A possibly qualifying exposure is neither a hit nor a clean
            // flight. Preserve the prior streak and any open episode.
            return;
        }
        let (hit, _, _) =
            self.path
                .push(verified, seconds, Direction::Above, true, Kind::Streak, out);
        let Some(run) = longest.filter(|_| hit) else {
            self.first_path_hit = None;
            return;
        };
        let evidence = Evidence {
            id: key((out.scope, &point.id, out.period, run)),
            flight_id: point.flight_id.clone(),
            run: run.clone(),
        };
        if let Some(index) = self.path.open {
            let runs = &mut out.findings[index].evidence;
            runs.extend(self.first_path_hit.take());
            runs.push(evidence);
        } else {
            self.first_path_hit = Some(evidence);
        }
    }

    pub(super) fn score(
        &mut self,
        point: &mut Assessment,
        resolution: f64,
        event_freeze: bool,
        out: &mut Episodes<'_>,
    ) {
        let sample = Sample {
            index: out.index,
            value: point
                .sustained
                .as_ref()
                .expect("qualified observation")
                .value,
            resolution,
        };
        let was_blocked = self.blocked();
        self.qualified += 1;
        if self.history.len() == DRIFT_WINDOW {
            self.history.remove(0);
        }
        self.history.push(sample);
        if self.learning() {
            if !event_freeze && !self.blocked() && self.first_path_hit.is_none() {
                self.members.push(sample);
                self.reference(point);
            }
            return;
        }
        let rule = &out.sensor.rule;
        let baseline = self
            .frozen
            .take()
            .unwrap_or_else(|| Baseline::new(&self.members, resolution, out.sensor));
        let trigger = baseline.center + sign(rule.direction) * baseline.margin;
        point.median = Some(baseline.center);
        point.threshold = Some(trigger);
        point.margin = Some(baseline.margin);
        (point.hit, point.hits, point.denominator) = self.votes.push(
            sample.value,
            trigger,
            rule.direction,
            rule.consecutive,
            Kind::Trend,
            out,
        );
        if rule.drift && self.history.len() == DRIFT_WINDOW {
            let slope = drift_slope(&self.history);
            let hit = at_least(sign(rule.direction) * slope * 11., baseline.margin);
            if self.prior_slope_hit == Some(hit) {
                if hit && self.drift.is_none() {
                    self.drift = Some(out.open(Kind::Drift, out.index));
                } else if !hit {
                    if let Some(id) = self.drift.take() {
                        out.close(id);
                    }
                }
            }
            self.prior_slope_hit = Some(hit);
            // A miss can lead to recovery, but it must not replace the
            // adverse window that explains this episode.
            if let Some(id) = self.drift.filter(|_| hit) {
                let finding = &mut out.findings[id];
                finding.latest.clone_from(&out.flight.id);
                finding.drift = Some(DriftLine {
                    indices: self.history.iter().map(|m| m.index).collect(),
                    slope,
                    intercept: median(
                        self.history
                            .iter()
                            .enumerate()
                            .map(|(i, m)| m.value - slope * i as f64)
                            .collect(),
                    ),
                });
                finding.explanation = format!("The median of 66 slopes across 12 comparable flights was {slope:.3} {} per flight. The trigger for the full span was {:.3} {}.", out.sensor.unit, baseline.margin, out.sensor.unit);
            }
        }
        if self.setup.is_none() {
            if let Some(first) = setup_change(&self.history, out.sensor) {
                let id = out.open(Kind::Setup, first);
                out.findings[id].explanation = "Three consecutive readings shifted in the same direction compared with the previous seven. Check the setup on the first affected flight.".into();
                self.setup = Some(id);
            }
        }
        if self.blocked() {
            self.frozen = Some(baseline);
            return;
        }
        // An event freezes admissions, never comparisons or recovery. This
        // also holds clean candidates already waiting for five follow-ups.
        if event_freeze {
            return;
        }
        if !was_blocked && !point.hit && self.first_path_hit.is_none() {
            self.pending.push((self.qualified, sample));
        }
        // Even a clean candidate is absent from all five follow-up comparisons.
        while self
            .pending
            .first()
            .is_some_and(|(at, _)| self.qualified - at >= DELAY)
        {
            if self.members.len() == MAX_REFERENCE {
                self.members.remove(0);
            }
            self.members.push(self.pending.remove(0).1);
        }
    }
}
