//! Compare only replayed aircraft. Reference indices are meaningful within
//! one sensor history, so return flight identities across revisions.
use super::*;

fn reference(s: &Sensor) -> Vec<String> {
    s.points
        .last()
        .into_iter()
        .flat_map(|p| p.reference.iter())
        .filter_map(|&index| s.points.get(index).map(|p| p.flight_id.clone()))
        .collect()
}

fn open(health: &Health, affected: &BTreeSet<String>) -> BTreeSet<String> {
    health
        .findings
        .iter()
        .filter(|f| affected.contains(&f.aircraft) && f.queue != Queue::History)
        .map(|f| f.incident_id.clone())
        .collect()
}

pub(super) fn diff(
    before: &Health,
    after: &Health,
    affected: &BTreeSet<String>,
    warnings: Vec<String>,
) -> Preview {
    let old = open(before, affected);
    let new = open(after, affected);
    let mut result = Preview {
        opened: new.difference(&old).count(),
        cleared: old.difference(&new).count(),
        warnings,
        ..Default::default()
    };
    let mut pairs = BTreeMap::<&str, (Option<&Sensor>, Option<&Sensor>)>::new();
    for s in before
        .sensors
        .iter()
        .filter(|s| affected.contains(&s.aircraft))
    {
        pairs.entry(&s.id).or_default().0 = Some(s);
    }
    for s in &after.sensors {
        pairs.entry(&s.id).or_default().1 = Some(s);
    }
    let empty = Sensor::default();
    for (id, (a, b)) in pairs {
        if a == b {
            continue;
        }
        let label = b.or(a).unwrap();
        let a = a.unwrap_or(&empty);
        let b = b.unwrap_or(&empty);
        result.impacts.push(Impact {
            sensor_id: id.to_owned(),
            label: format!("{} · {}", label.aircraft, label.label),
            before_reference: reference(a),
            after_reference: reference(b),
            before_qualified: a.points.iter().filter(|p| p.qualified).count(),
            after_qualified: b.points.iter().filter(|p| p.qualified).count(),
            before_threshold: a.points.last().and_then(|p| p.threshold),
            after_threshold: b.points.last().and_then(|p| p.threshold),
            before_hits: a.points.iter().filter(|p| p.hit).count(),
            after_hits: b.points.iter().filter(|p| p.hit).count(),
        });
    }
    result
}
