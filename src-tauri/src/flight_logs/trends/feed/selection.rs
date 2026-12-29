//! Trends-only source choices. Flight Logs and undo always start from the
//! original aircraft, intervals, gaps and decisions, even after several edits.
use super::{
    key, parse_timestamp, predicates::canonical, sort_flights, BTreeMap, BTreeSet, Fleet, Flight,
    Settings, SourceConflict,
};

pub(super) fn overlap(conflict: &SourceConflict) -> bool {
    conflict.id.starts_with("overlap-")
}

pub(in crate::flight_logs::trends) fn resolve_sources(fleet: &Fleet, settings: &Settings) -> Fleet {
    project(fleet.clone(), settings)
}

pub(in crate::flight_logs::trends) fn project(mut result: Fleet, settings: &Settings) -> Fleet {
    result.conflicts.retain(|conflict| !overlap(conflict));
    if let Some(original) = result.original_flights.take() {
        result.flights = original;
    }
    let mut selected = Vec::new();
    for conflict in &mut result.conflicts {
        let choice = settings
            .sources
            .get(&conflict.id)
            .and_then(|id| conflict.options.iter().find(|f| &f.id == id));
        conflict.selected = choice.map(|f| f.id.clone());
        if let Some(flight) = choice {
            selected.push(flight);
        }
    }
    let mut projection = result
        .flights
        .iter()
        .filter(|gap| {
            !selected.iter().any(|choice| {
                gap.conflict.is_some()
                    && gap.conflict == choice.conflict
                    && choice.number.is_some()
                    && choice.number == gap.number
                    && choice.duration == gap.duration
            })
        })
        .collect::<Vec<_>>();
    let has_choice = !selected.is_empty();
    projection.extend(selected);
    let (hidden, conflicts) = overlapping_recordings(&projection, settings);
    if !hidden.is_empty() || has_choice {
        let mut flights = projection
            .into_iter()
            .enumerate()
            .filter(|(index, _)| !hidden.contains(index))
            .map(|(_, flight)| flight.clone())
            .collect::<Vec<_>>();
        sort_flights(&mut flights);
        result.original_flights = Some(std::mem::replace(&mut result.flights, flights));
    }
    result.conflicts.extend(conflicts);
    result
}

fn bounds(flight: &Flight) -> Option<(i64, i64)> {
    let time = &flight.interval.as_ref()?.timing;
    let start = parse_timestamp(time.start_timestamp.as_deref()?)?.utc_nanos()?;
    let end = parse_timestamp(time.end_timestamp.as_deref()?)?.utc_nanos()?;
    Some((start, end))
}

// Different recordings of the same aircraft can start at slightly different
// times. An import can also introduce overlaps after linking. Each interval
// must win every overlapping comparison before it can contribute. Touching
// intervals and distinct flights in one recording stay independent.
fn overlapping_recordings(
    flights: &[&Flight],
    settings: &Settings,
) -> (BTreeSet<usize>, Vec<SourceConflict>) {
    let mut hidden = BTreeSet::new();
    let mut conflicts = Vec::new();
    let mut histories = BTreeMap::<_, Vec<_>>::new();
    for (i, flight) in flights.iter().enumerate() {
        if let Some((start, end)) = bounds(flight) {
            let name = canonical(&flight.aircraft, settings);
            histories
                .entry(name)
                .or_default()
                .push((start, end, name != flight.aircraft, i));
        }
    }
    for (name, mut intervals) in histories {
        intervals.sort_unstable();
        let mut seen = BTreeSet::new();
        intervals.retain(|&(_, _, _, index)| {
            let f = flights[index];
            if seen.insert((&f.digest, f.start_source_row, f.end_source_row)) {
                true
            } else {
                hidden.insert(index);
                false
            }
        });
        for (position, &(_, end, _, i)) in intervals.iter().enumerate() {
            let a = flights[i];
            for &(next, _, _, j) in &intervals[position + 1..] {
                if next >= end {
                    break;
                }
                let b = flights[j];
                if a.digest == b.digest {
                    continue;
                }
                let id = format!("overlap-{}", key((name, &a.id, &b.id)));
                let selected = settings
                    .sources
                    .get(&id)
                    .filter(|&choice| choice == &a.id || choice == &b.id);
                if selected != Some(&a.id) {
                    hidden.insert(i);
                }
                if selected != Some(&b.id) {
                    hidden.insert(j);
                }
                conflicts.push(SourceConflict {
                    id,
                    aircraft: name.to_owned(),
                    display_start: a.display_start.clone(),
                    reason: if a.aircraft == b.aircraft {
                        "Overlapping flight intervals in different recordings"
                    } else {
                        "Overlapping recordings from linked histories"
                    }
                    .into(),
                    options: vec![a.clone(), b.clone()],
                    selected: selected.cloned(),
                });
            }
        }
    }
    (hidden, conflicts)
}
