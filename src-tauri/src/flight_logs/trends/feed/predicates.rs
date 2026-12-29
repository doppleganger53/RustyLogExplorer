//! Inputs that require original samples. Scoring, qualification and attention
//! edits use the existing summaries, including during a subsequent warm scan.
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use super::super::model::{sensor_id, Assignment, Direction, Observation, Patch, Role};
use super::{flight_id, key, measure, resolve_sources, Fleet, Flight, Measurements, Settings};
use crate::flight_logs::history::checked_recording_bytes;
use crate::logbook;

#[derive(serde::Serialize, PartialEq)]
struct Predicate<'a> {
    assignment: Option<&'a Assignment>,
    confirmed: bool,
    installation: String,
    window: f64,
    event: (Option<f64>, Option<f64>),
    critical: Option<(Direction, f64, f64)>,
}

pub(super) fn canonical<'a>(aircraft: &'a str, settings: &'a Settings) -> &'a str {
    settings
        .aliases
        .get(aircraft)
        .map_or(aircraft, String::as_str)
}

fn predicate<'a>(
    aircraft: &str,
    start: &str,
    o: &Observation,
    settings: &'a Settings,
) -> Predicate<'a> {
    let target = canonical(aircraft, settings);
    let linked;
    let id = if target == aircraft {
        &o.id
    } else {
        let role = if o.calculation.is_some() {
            Role::Calculated
        } else {
            o.role
        };
        linked = sensor_id(target, &o.label, &o.original_unit, role);
        &linked
    };
    let rule = settings.effective_at(target, id, o.role, o.group, start);
    Predicate {
        assignment: settings
            .assignments
            .get(id)
            .or_else(|| settings.assignments.get(&o.id)),
        confirmed: rule.confirmed,
        installation: rule.installation,
        window: rule.window,
        event: (rule.event_threshold, rule.event_seconds),
        critical: rule.critical.map(|c| (c.direction, c.threshold, c.seconds)),
    }
}

pub(super) fn fingerprint(aircraft: &str, flights: &Measurements, settings: &Settings) -> String {
    // A recording can straddle an equipment change. Each flight uses its
    // own exposure limits, even for repeated measurements of the same sensor.
    let mut inputs = Vec::new();
    for (candidate, _, summary) in flights {
        for o in &summary.observations {
            inputs.push((
                &candidate.display_start,
                &o.id,
                o.role,
                o.group,
                predicate(aircraft, &candidate.display_start, o, settings),
            ));
        }
    }
    key((canonical(aircraft, settings), inputs))
}

fn originals(fleet: &Fleet) -> impl Iterator<Item = &Flight> {
    fleet
        .original_flights
        .as_ref()
        .unwrap_or(&fleet.flights)
        .iter()
        .filter(|f| f.interval.is_some())
        .chain(
            fleet
                .conflicts
                .iter()
                .filter(|c| !super::selection::overlap(c))
                .flat_map(|c| &c.options),
        )
}

// Scoring-only changes need no per-flight period lookup. Compare sparse
// inputs before resolving inheritance, preserving an explicit false or zero.
fn same_measurement_overrides(before: &Settings, after: &Settings) -> bool {
    let inputs = |patch: Option<&Patch>| {
        (
            patch.and_then(|p| p.confirmed),
            patch.and_then(|p| p.installation.clone()),
            patch.and_then(|p| p.event_threshold),
            patch.and_then(|p| p.event_seconds),
            patch
                .and_then(|p| p.critical.as_ref())
                .map(|c| (c.direction, c.threshold, c.seconds)),
        )
    };
    before
        .overrides
        .keys()
        .chain(after.overrides.keys())
        .all(|id| inputs(before.overrides.get(id)) == inputs(after.overrides.get(id)))
}

pub(in crate::flight_logs::trends) fn needs_remeasurement(
    fleet: &Fleet,
    before: &Settings,
    after: &Settings,
) -> bool {
    if before.assignments == after.assignments
        && before.aliases == after.aliases
        && before.equipment == after.equipment
        && before.archived_limits == after.archived_limits
        && same_measurement_overrides(before, after)
    {
        return false;
    }
    // Only reuse a comparison across flights in the absence of boundaries.
    let has_periods = !before.equipment.is_empty() || !after.equipment.is_empty();
    let mut seen = BTreeSet::new();
    originals(fleet).any(|flight| {
        let name = &flight.aircraft;
        canonical(name, before) != canonical(name, after)
            || flight.summary.observations.iter().any(|o| {
                (has_periods || seen.insert((&o.id, o.role, o.group)))
                    && predicate(name, &flight.display_start, o, before)
                        != predicate(name, &flight.display_start, o, after)
            })
    })
}

// No preview writes to SQLite. The next refresh validates its compact cache
// against the committed predicates. Read one verified recording at a time,
// including when several affected intervals share it.
pub(in crate::flight_logs::trends) fn remeasure(
    fleet: &Fleet,
    root: &Path,
    output: &Path,
    database: &Path,
    before: &Settings,
    after: &Settings,
) -> Result<Fleet, String> {
    let mut affected = BTreeMap::<_, BTreeSet<_>>::new();
    for flight in originals(fleet) {
        let name = &flight.aircraft;
        if canonical(name, before) != canonical(name, after)
            || flight.summary.observations.iter().any(|o| {
                predicate(name, &flight.display_start, o, before)
                    != predicate(name, &flight.display_start, o, after)
            })
        {
            affected
                .entry((name, &flight.path, &flight.digest))
                .or_default()
                .insert(&flight.id);
        }
    }
    let mut replacements = BTreeMap::new();
    for ((aircraft, path, digest), mut ids) in affected {
        let bytes = checked_recording_bytes(database, root, aircraft, path, digest)?;
        let policy = logbook::load_settings(output, aircraft)?.policy;
        for (candidate, _, summary) in
            measure::recording(path, aircraft, &policy, &bytes, digest, after)?
        {
            let id = flight_id(&candidate, digest);
            if ids.remove(&id) {
                replacements.insert(id, summary);
            }
        }
        if !ids.is_empty() {
            return Err("Flight intervals changed. Refresh Trends before recalculating.".into());
        }
    }
    let mut result = resolve_sources(fleet, after);
    for flight in result
        .flights
        .iter_mut()
        .chain(result.original_flights.iter_mut().flatten())
        .chain(result.conflicts.iter_mut().flat_map(|c| &mut c.options))
    {
        if let Some(summary) = replacements.get(&flight.id) {
            flight.summary = summary.clone();
        }
    }
    Ok(result)
}
