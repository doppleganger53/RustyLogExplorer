use super::*;

// Events accumulate over flights until review. A batch records exactly which
// evidence a pilot saw, so a later run (even on that flight) remains active.
#[derive(Default)]
pub(super) struct Events {
    items: BTreeMap<(String, Option<String>), usize>,
    open: bool,
    reviewed_through: Option<String>,
}

fn critical_applies<'a>(sensor: &'a Sensor, period: &str) -> Option<&'a Critical> {
    sensor.rule.critical.as_ref().filter(|limit| {
        limit.enabled
            && limit.period == period
            && limit.unit == sensor.unit
            && !limit.hardware.trim().is_empty()
            && (limit.provenance == "pilot"
                || limit.provenance == "manufacturer" && !limit.note.trim().is_empty())
            && limit.threshold.is_finite()
            && limit.seconds > 0.
    })
}

pub(super) fn has_monitor(sensor: &Sensor, period: &str) -> bool {
    let rule = &sensor.rule;
    if critical_applies(sensor, period).is_some() {
        return true;
    }
    rule.event_enabled
        && rule.event_threshold.is_some_and(f64::is_finite)
        && rule.event_seconds.is_some_and(|seconds| seconds > 0.)
        && match sensor.role {
            Role::TurbineEgt => {
                rule.confirmed
                    && !rule.installation.trim().is_empty()
                    && rule.event_period == period
            }
            Role::Fuel | Role::WeakestCell => rule.confirmed,
            Role::ReceiverVfr
            | Role::PathVfr
            | Role::Rail
            | Role::RailDifference
            | Role::ServoCurrent => true,
            _ => false,
        }
}

pub(super) fn applies(run: &Run, sensor: &Sensor, period: &str) -> bool {
    let rule = &sensor.rule;
    if run.end <= run.start || !run.start.is_finite() || !run.end.is_finite() {
        return false;
    }
    if run.severity == Severity::Critical || run.rule == "Critical" {
        return critical_applies(sensor, period).is_some_and(|limit| {
            limit.threshold == run.threshold && run_duration(run) >= limit.seconds
        });
    }
    if sensor.role == Role::TurbineEgt {
        return rule.event_enabled
            && rule.confirmed
            && !rule.installation.trim().is_empty()
            && rule.event_period == period
            && rule.event_threshold == Some(run.threshold)
            && rule
                .event_seconds
                .is_some_and(|seconds| seconds > 0. && run_duration(run) >= seconds);
    }
    rule.event_enabled
}

impl Events {
    // Keep the reference frozen for exactly the history the pilot saw at
    // review. A single unreviewed run still holds the entire sensor.
    pub(super) fn frozen_at(&self, flight: &Flight) -> bool {
        self.open
            || self
                .reviewed_through
                .as_ref()
                .is_some_and(|end| &flight.display_start <= end)
    }

    pub(super) fn push(&mut self, point: &Assessment, settings: &Settings, out: &mut Episodes<'_>) {
        for run in &point.runs {
            if run.rule.ends_with(" (unverified)")
                || matches!(
                    run.rule.as_str(),
                    "Path VFR low" | "Both paths low (support)"
                )
            {
                continue;
            }
            let id = key((out.scope, &point.id, out.period, run));
            let reviewed = settings.reviewed.contains(&id);
            if reviewed {
                let at = &out.flight.display_start;
                let through = settings
                    .reviewed_through
                    .get(&id)
                    .map_or(at, |date| date.max(at));
                if self
                    .reviewed_through
                    .as_ref()
                    .is_none_or(|end| end < through)
                {
                    self.reviewed_through = Some(through.clone());
                }
            } else {
                self.open = true;
            }
            let batch = reviewed.then(|| {
                settings
                    .review_batches
                    .get(&id)
                    .cloned()
                    .unwrap_or_default()
            });
            let index = *self
                .items
                .entry((run.rule.clone(), batch.clone()))
                .or_insert_with(|| {
                    let index = out.open(Kind::Event, out.index);
                    let finding = &mut out.findings[index];
                    finding.id = batch
                        .filter(|b| !b.is_empty())
                        .map(|b| key(("review", b)))
                        .unwrap_or_else(|| key((&finding.id, &run.rule, &id)));
                    finding.incident_id.clone_from(&finding.id);
                    finding.title.clone_from(&run.rule);
                    if reviewed {
                        finding.queue = Queue::History;
                    }
                    index
                });
            let event = &mut out.findings[index];
            if event
                .evidence
                .iter()
                .rev()
                .take_while(|e| e.flight_id == point.flight_id)
                .any(|e| e.id == id)
            {
                continue;
            }
            event.latest.clone_from(&point.flight_id);
            event.severity = event.severity.max(run.severity);
            event.evidence.push(Evidence {
                id,
                flight_id: point.flight_id.clone(),
                run: run.clone(),
            });
            let count = event.evidence.len();
            let duration = run_duration(run);
            event.explanation = if count == 1 {
                format!(
                    "One continuous run lasted {duration:.3} s. Threshold {} {}.",
                    run.threshold, out.sensor.unit
                )
            } else {
                format!(
                    "{count} continuous runs. The latest lasted {duration:.3} s. Threshold {} {}.",
                    run.threshold, out.sensor.unit
                )
            };
        }
    }
}

// A device can have multiple runs. Give it at most one incident. Anchor a
// group at the earliest ending run and require every member to contain a
// common instant strictly before that end. Never take a transitive closure.
pub(super) fn group_events(health: &mut Health) {
    let sensors: BTreeMap<_, _> = health.sensors.iter().map(|s| (&s.id, s)).collect();
    let mut runs = BTreeMap::new();
    for (i, f) in health
        .findings
        .iter()
        .enumerate()
        .filter(|(_, f)| f.kind == Kind::Event)
    {
        let Some(open) = sensors
            .get(&f.sensor_id)
            .and_then(|s| s.points.iter().find(|p| p.flight_id == f.opened))
        else {
            continue;
        };
        for e in &f.evidence {
            if e.run.device_group.is_empty() {
                continue;
            }
            runs.entry((
                f.aircraft.clone(),
                e.flight_id.clone(),
                f.group,
                e.run.device_group.clone(),
                &open.period,
                f.queue == Queue::History,
            ))
            .or_insert_with(Vec::new)
            .push((e.run.start, e.run.end, i));
        }
    }
    let mut grouped = BTreeSet::new();
    for (_, mut bucket) in runs {
        bucket.sort_unstable_by(|a, b| {
            a.1.total_cmp(&b.1)
                .then(a.0.total_cmp(&b.0))
                .then(a.2.cmp(&b.2))
        });
        for (k, &(_, end, first)) in bucket.iter().enumerate() {
            if grouped.contains(&first) {
                continue;
            }
            let members: BTreeSet<_> = bucket[k..]
                .iter()
                .filter(|(start, _, i)| *start < end && !grouped.contains(i))
                .map(|r| r.2)
                .collect();
            if members.len() < 2 {
                continue;
            }
            let keys: BTreeSet<_> = members
                .iter()
                .map(|i| health.findings[*i].id.as_str())
                .collect();
            let incident = key(keys);
            for i in members {
                health.findings[i].incident_id.clone_from(&incident);
                grouped.insert(i);
            }
        }
    }
}

pub(super) fn attention(
    sensor: &Sensor,
    flights: &[&Flight],
    findings: &mut [Finding],
    settings: &Settings,
    now: i64,
) {
    let muted = settings.attention.get(&sensor.id).is_some_and(|a| a.muted);
    let paused = settings
        .pauses
        .iter()
        .any(|pause| pause.sensor_id == sensor.id && pause.end.is_none());
    for finding in findings.iter_mut().filter(|f| f.queue != Queue::History) {
        finding.muted = muted;
        finding.paused = paused && finding.kind != Kind::Event;
        // A newly discovered older run can move the opening flight without
        // replacing the event the pilot snoozed. Keep its action target so
        // Wake, review and undo still address the same item.
        if finding.kind == Kind::Event && !settings.attention.contains_key(&finding.id) {
            if let Some((id, _)) = settings.attention.iter().find(|(_, state)| {
                !state.observed.is_empty()
                    && finding
                        .evidence
                        .iter()
                        .any(|e| state.observed.contains(&e.id))
            }) {
                finding.id.clone_from(id);
                finding.incident_id.clone_from(id);
            }
        }
        if let Some(state) = settings.attention.get(&finding.id) {
            finding.acknowledged = state
                .acknowledged
                .is_some_and(|level| level >= finding.severity);
            let new_critical = finding.evidence.iter().any(|e| {
                e.run.severity == Severity::Critical
                    && !state.observed.contains(&e.id)
                    && flights
                        .iter()
                        .any(|f| f.id == e.flight_id && f.display_start >= state.since)
            });
            finding.snoozed = !new_critical
                && (state.until.is_some_and(|until| until > now)
                    || state.flights.is_some_and(|n| {
                        sensor
                            .points
                            .iter()
                            .zip(flights)
                            .filter(|(p, f)| p.qualified && f.display_start > state.since)
                            .take(n)
                            .count()
                            < n
                    }));
        }
        if finding.muted || finding.paused || finding.snoozed {
            finding.queue = Queue::Later;
        }
    }
    // A setup suggestion is also a shortcut on the underlying open finding.
    if let Some(index) = findings
        .iter()
        .position(|f| f.kind == Kind::Setup && f.queue != Queue::History)
    {
        if let Some(underlying) = findings.iter().find(|f| {
            matches!(f.kind, Kind::Trend | Kind::Drift) && f.queue == findings[index].queue
        }) {
            findings[index].incident_id = underlying.incident_id.clone();
        }
    }
}
