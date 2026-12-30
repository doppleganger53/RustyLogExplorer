//! Deterministic replay from compact, verified measurements. All indices in
//! the result address the same chronological aircraft history, including gaps.
mod incidents;
#[cfg(test)]
mod tests;
mod trend;

use super::{model::*, signals::UNVERIFIED_RF_WINDOW, Fleet, Flight};
use crate::telemetry::time::parse_timestamp;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn evaluate(fleet: &Fleet, settings: &Settings, scope: &str) -> Health {
    replay(
        fleet,
        settings,
        scope,
        None,
        chrono::Utc::now().timestamp_millis(),
    )
}

pub(super) fn evaluate_filtered(
    fleet: &Fleet,
    settings: &Settings,
    scope: &str,
    affected: &BTreeSet<String>,
) -> Health {
    replay(
        fleet,
        settings,
        scope,
        Some(affected),
        chrono::Utc::now().timestamp_millis(),
    )
}

pub(super) fn sort(health: &mut Health) {
    health.sensors.sort_unstable_by(|a, b| {
        (&a.aircraft, a.group, &a.label, &a.id).cmp(&(&b.aircraft, b.group, &b.label, &b.id))
    });
    health
        .findings
        .sort_unstable_by(|a, b| b.severity.cmp(&a.severity).then_with(|| a.id.cmp(&b.id)));
    health.unread = health
        .findings
        .iter()
        .filter(|f| {
            f.queue == Queue::Active && !f.acknowledged && f.severity >= Severity::Investigate
        })
        .map(|f| &f.incident_id)
        .collect::<BTreeSet<_>>()
        .len();
}

fn timestamp(flight: &Flight) -> Option<i64> {
    let stamp = flight
        .interval
        .as_ref()
        .and_then(|r| r.timing.start_timestamp.as_deref())
        .unwrap_or(&flight.display_start);
    parse_timestamp(stamp).and_then(|t| t.utc_nanos())
}

struct History<'a> {
    flights: Vec<&'a Flight>,
    limits: Vec<f64>,
    settings: &'a Settings,
    scope: &'a str,
    incomplete: bool,
    now: i64,
}

fn replay(
    fleet: &Fleet,
    settings: &Settings,
    scope: &str,
    affected: Option<&BTreeSet<String>>,
    now: i64,
) -> Health {
    let mut health = Health::default();
    let mut groups = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for flight in &fleet.flights {
        let aircraft = settings
            .aliases
            .get(&flight.aircraft)
            .unwrap_or(&flight.aircraft);
        if affected.is_none_or(|set| set.contains(aircraft)) && seen.insert(&flight.id) {
            groups.entry(aircraft).or_insert_with(Vec::new).push(flight);
        }
    }
    for (aircraft, mut flights) in groups {
        flights.sort_by_cached_key(|f| (timestamp(f), &f.display_start, &f.id));
        let mut channels = BTreeMap::new();
        for (index, flight) in flights.iter().enumerate() {
            for obs in &flight.summary.observations {
                // Equal labels do not establish equivalent calculations
                // across linked histories, even after both are assigned.
                let id = if &flight.aircraft == aircraft || obs.calculation.is_some() {
                    obs.id.clone()
                } else {
                    sensor_id(aircraft, &obs.label, &obs.original_unit, obs.role)
                };
                let points = channels
                    .entry(id)
                    .or_insert_with(|| vec![None; flights.len()]);
                points[index] = Some(obs);
            }
        }
        let history = History {
            incomplete: fleet.incomplete.contains(aircraft)
                || fleet
                    .incomplete
                    .iter()
                    .any(|a| settings.aliases.get(a) == Some(aircraft)),
            limits: duration_limits(&flights),
            flights,
            settings,
            scope,
            now,
        };
        for (id, points) in channels {
            let sensor = history.score_sensor(id, aircraft, points, &mut health.findings);
            health.sensors.push(sensor);
        }
    }
    incidents::group_events(&mut health);
    sort(&mut health);
    health
}

fn duration(flight: &Flight) -> Option<f64> {
    flight
        .interval
        .as_ref()?
        .timing
        .duration_seconds
        .filter(|d| d.is_finite() && *d >= 0.)
}

// The measurement clock is integral microseconds. Restore its precision
// after subtracting two elapsed timestamps stored as seconds.
fn run_duration(run: &Run) -> f64 {
    ((run.end - run.start) * 1e6).round() / 1e6
}

fn duration_limits(flights: &[&Flight]) -> Vec<f64> {
    // Keep every accepted airborne duration, even those below the prior gate.
    let mut prior: Vec<f64> = Vec::new();
    flights
        .iter()
        .map(|f| {
            let n = prior.len();
            let limit = if n < 5 {
                0.
            } else {
                (0.35 * prior[n / 2].midpoint(prior[(n - 1) / 2])).min(180.)
            };
            if let Some(d) = duration(f).filter(|_| f.reason.is_none() && !f.summary.bench) {
                let at = prior.partition_point(|v| *v < d);
                prior.insert(at, d);
            }
            limit
        })
        .collect()
}

struct Episodes<'a> {
    scope: &'a str,
    sensor: &'a Sensor,
    period: &'a str,
    index: usize,
    flight: &'a Flight,
    findings: &'a mut Vec<Finding>,
}

impl Episodes<'_> {
    fn open(&mut self, kind: Kind, first: usize) -> usize {
        let opened = if first == self.index {
            &self.flight.id
        } else {
            &self.sensor.points[first].flight_id
        };
        let id = key((
            self.scope,
            &self.sensor.aircraft,
            self.period,
            self.sensor.group,
            &self.sensor.id,
            opened,
            kind,
        ));
        let title = match kind {
            Kind::Trend if self.sensor.rule.consecutive => "Consecutive change",
            Kind::Trend => "Repeated change",
            Kind::Drift => "Gradual drift",
            Kind::Event => "Continuous exposure",
            Kind::Streak => "Consecutive low path VFR",
            Kind::Setup => "Possible setup change",
        };
        let index = self.findings.len();
        self.findings.push(Finding {
            incident_id: id.clone(),
            id,
            sensor_id: self.sensor.id.clone(),
            aircraft: self.sensor.aircraft.clone(),
            group: self.sensor.group,
            kind,
            title: title.into(),
            opened: opened.clone(),
            latest: self.flight.id.clone(),
            ..Finding::default()
        });
        index
    }

    fn close(&mut self, index: usize) {
        let finding = &mut self.findings[index];
        finding.queue = Queue::History;
        finding.recovered = Some(self.flight.id.clone());
    }
}

impl History<'_> {
    fn score_sensor(
        &self,
        id: String,
        aircraft: &str,
        points: Vec<Option<&Observation>>,
        findings: &mut Vec<Finding>,
    ) -> Sensor {
        let sample = points
            .iter()
            .rev()
            .flatten()
            .next()
            .expect("discovered sensor");
        let mut period = "initial";
        let mut sensor = Sensor {
            rule: self.settings.for_period(aircraft, &id, sample.role, period),
            id,
            aircraft: aircraft.into(),
            label: sample.label.clone(),
            unit: sample.unit.clone(),
            original_unit: sample.original_unit.clone(),
            group: sample.group,
            role: sample.role,
            device: sample.device.clone(),
            calculation: sample.calculation.clone(),
            fleet_scope: scope_id(None, sample.role),
            aircraft_scope: scope_id(Some(aircraft), sample.role),
            group_scope: group_scope(aircraft, sample.group),
            points: Vec::with_capacity(points.len()),
            ..Sensor::default()
        };
        let boundaries: BTreeSet<_> = self
            .settings
            .equipment
            .iter()
            .filter(|b| {
                b.scope_id == sensor.id
                    || b.scope_id == sensor.group_scope
                    || b.scope_id == aircraft
            })
            .map(|b| b.first_flight_id.as_str())
            .collect();
        let missing = boundaries.iter().any(|id| {
            !self
                .flights
                .iter()
                .any(|f| f.id == *id && f.reason.is_none())
        });
        if missing {
            sensor.warnings.push(
                "The first flight after an equipment change is missing. Restore the flight or undo the change."
                    .into(),
            );
        }
        if self.incomplete {
            sensor
                .warnings
                .push("Incomplete scan. Refresh to verify this aircraft.".into());
        }
        if self
            .flights
            .iter()
            .rev()
            .take(2)
            .filter(|f| f.reason.is_none() && f.summary.bench)
            .count()
            == 2
        {
            sensor
                .warnings
                .push("Two consecutive bench flights. You can mute this sensor.".into());
        }
        let mut trends = BTreeMap::new();
        let mut events = incidents::Events::default();
        let start = findings.len();
        let mut period_start = start;
        let mut learning = true;
        for (index, (flight, observation)) in self.flights.iter().zip(points).enumerate() {
            if boundaries.contains(flight.id.as_str()) {
                sensor
                    .period_rules
                    .insert(period.to_owned(), sensor.rule.clone());
                for finding in &mut findings[period_start..] {
                    if finding.queue != Queue::History {
                        finding.queue = Queue::History;
                        finding
                            .explanation
                            .push_str(" A setup change ended this episode.");
                    }
                }
                period_start = findings.len();
                period = &flight.id;
                // The profile follows the replay cursor. Only the current
                // equipment's settings remain on the sensor after replay.
                sensor.rule = self
                    .settings
                    .for_period(aircraft, &sensor.id, sensor.role, period);
                sensor.markers.push(flight.id.clone());
                trends.clear();
                events = incidents::Events::default();
                learning = true;
            }
            let mut point = Assessment {
                // Quality decisions belong to the original reading. Linking
                // an aircraft changes its profile, never this identity.
                id: point_id(observation.map_or(&sensor.id, |o| &o.id), &flight.id),
                flight_id: flight.id.clone(),
                period: period.into(),
                reason: flight.reason.clone(),
                ..Assessment::default()
            };
            if let Some(obs) = observation {
                copy_evidence(&mut point, obs);
                let choice = self.settings.quality.get(&point.id);
                let excluded = choice.is_some_and(|q| q.decision == Decision::Exclude);
                point.explained = choice.is_some_and(|q| q.decision == Decision::Explainable);
                let mut out = Episodes {
                    scope: self.scope,
                    sensor: &sensor,
                    period,
                    index,
                    flight,
                    findings,
                };
                // Supported raw exposure is independent of the trend's
                // duration, coverage, context, reference and pause interval.
                let needs_confirmation = sensor.role == Role::PathVfr
                    && sensor.device.starts_with("Unspecified path")
                    && (!sensor.rule.confirmed
                        || sensor.rule.installation.trim().is_empty()
                        || !(sensor.rule.event_period == period
                            || period == "initial" && sensor.rule.event_period.is_empty()));
                point
                    .runs
                    .retain(|run| !needs_confirmation && incidents::applies(run, &sensor, period));
                if !missing && !excluded && flight.reason.is_none() {
                    events.push(&point, self.settings, &mut out);
                }
                let trend = trends
                    .entry((obs.context_key.as_str(), obs.role, obs.unit.as_str()))
                    .or_insert_with(trend::Trend::default);
                trend.reference(&mut point);
                // An unsupported extreme can invalidate the sustained
                // reading while a separate verified path run still votes.
                let exposure_only = sensor.role == Role::PathVfr
                    && obs.reason.as_deref() == Some(UNVERIFIED_RF_WINDOW)
                    && point.runs.iter().any(|r| {
                        r.rule == "Path VFR low"
                            && run_duration(r) >= sensor.rule.event_seconds.unwrap_or(10.)
                    });
                if flight.reason.is_none() {
                    point.reason = if missing {
                        Some("Equipment change flight unavailable".into())
                    } else if needs_confirmation {
                        Some("Confirm the active path for this installation and setup".into())
                    } else {
                        self.skip(&out, obs, choice, exposure_only)
                    };
                }
                if point.explained && point.reason.is_none() {
                    point.reason = Some("Skipped for trend analysis.".into());
                }
                if point.reason.is_none() {
                    trend.path_streak(&point, &mut out);
                    if exposure_only {
                        point.reason.clone_from(&obs.reason);
                    } else if sensor.rule.trend {
                        trend.score(
                            &mut point,
                            obs.resolution,
                            events.frozen_at(flight),
                            &mut out,
                        );
                    }
                }
                point.qualified = point.reason.is_none();
                learning = trend.learning();
            } else {
                if trends.len() == 1 {
                    trends.values().next().unwrap().reference(&mut point);
                }
                if point.reason.is_none() {
                    point.reason = Some("Sensor unavailable on this flight".into());
                }
            }
            sensor.points.push(point);
        }
        incidents::attention(
            &sensor,
            &self.flights,
            &mut findings[start..],
            self.settings,
            self.now,
        );
        sensor.condition = self.condition(&sensor, &findings[period_start..], learning, missing);
        sensor
    }

    fn skip(
        &self,
        out: &Episodes<'_>,
        obs: &Observation,
        choice: Option<&Choice>,
        exposure_only: bool,
    ) -> Option<String> {
        let sensor = out.sensor;
        let rule = &sensor.rule;
        let flight = out.flight;
        if let Some(q) = choice.filter(|q| q.decision == Decision::Exclude) {
            return Some(format!("Excluded by pilot. {}", q.reason));
        }
        if let Some(reason) = obs.reason.as_ref().filter(|_| !exposure_only) {
            return Some(reason.clone());
        }
        if !(obs.row_coverage >= 0.75 && obs.time_coverage + f64::EPSILON >= 0.75) {
            return Some("Below 75% valid rows or observed flight time".into());
        }
        let Some(value) = obs
            .sustained
            .as_ref()
            .map(|w| w.value)
            .filter(|v| v.is_finite())
        else {
            return Some("No complete sustained window".into());
        };
        if rule.fraction > 0. && sensor.role != Role::ServoCurrent && value <= 0. {
            return Some("Percentage comparison requires a positive reading".into());
        }
        let Some(duration) = duration(flight) else {
            return Some("Flight duration unavailable".into());
        };
        let include = choice.is_some_and(|q| q.decision == Decision::Include)
            || self
                .settings
                .qualified
                .get(&flight.id)
                .is_some_and(|q| q.decision == Decision::Include);
        if !include {
            if flight.summary.bench {
                return Some("Bench activity confirmed".into());
            }
            let minimum = self.limits[out.index].max(rule.minimum_duration);
            if duration < minimum {
                return Some(format!(
                    "Short flight. Duration {duration:.2} s, minimum {minimum:.2} s."
                ));
            }
        }
        if !rule.enabled && rule.trend {
            return Some("Trend disabled".into());
        }
        if self.settings.pauses.iter().any(|p| {
            p.sensor_id == sensor.id
                && flight.display_start > p.start
                && p.end
                    .as_ref()
                    .is_none_or(|end| &flight.display_start <= end)
        }) {
            return Some("Trend paused for this flight".into());
        }
        None
    }

    fn condition(
        &self,
        sensor: &Sensor,
        findings: &[Finding],
        learning: bool,
        missing: bool,
    ) -> Condition {
        if self.incomplete || missing {
            return Condition::Incomplete;
        }
        if let Some(level) = findings
            .iter()
            .filter(|f| f.queue != Queue::History && !f.paused)
            .map(|f| f.severity)
            .max()
        {
            return match level {
                Severity::Critical => Condition::Critical,
                Severity::Investigate => Condition::Investigate,
                Severity::Watch => Condition::Watch,
            };
        }
        if sensor.role == Role::Unmapped
            || (sensor.role == Role::Calculated
                && !self.settings.assignments.contains_key(&sensor.id))
        {
            return Condition::Unmapped;
        }
        if self
            .settings
            .pauses
            .iter()
            .any(|p| p.sensor_id == sensor.id && p.end.is_none())
            || (sensor.rule.trend && !sensor.rule.enabled)
        {
            return Condition::Paused;
        }
        let Some(latest) = sensor.points.last() else {
            return Condition::Unavailable;
        };
        if !latest.qualified {
            if latest
                .reason
                .as_ref()
                .is_some_and(|r| r.to_lowercase().contains("stale"))
                || sensor
                    .points
                    .iter()
                    .any(|p| p.qualified && p.period == latest.period)
            {
                return Condition::Stale;
            }
            return Condition::Unavailable;
        }
        if sensor.rule.trend && learning {
            Condition::Learning
        } else if !sensor.rule.trend && !incidents::has_monitor(sensor, &latest.period) {
            Condition::ContextOnly
        } else {
            Condition::InRange
        }
    }
}

fn copy_evidence(point: &mut Assessment, obs: &Observation) {
    point.raw.clone_from(&obs.raw);
    point.sustained.clone_from(&obs.sustained);
    point.absolute_raw = obs.absolute_raw;
    point.absolute_sustained = obs.absolute_sustained;
    point.row_coverage = obs.row_coverage;
    point.time_coverage = obs.time_coverage;
    point.context.clone_from(&obs.context);
    point.raw_context.clone_from(&obs.raw_context);
    point.runs.clone_from(&obs.runs);
    point.contributors.clone_from(&obs.contributors);
    point.related.clone_from(&obs.related);
}
