//! Simultaneous derived measurements. Never subtract unrelated extrema.
use super::*;
use std::collections::BTreeMap;

fn derived(sources: &[&Source], role: Role, label: String, values: Vec<f64>) -> Source {
    let first = sources[0];
    Source {
        label,
        unit: "V".into(),
        original: "V".into(),
        role,
        device: first.device.clone(),
        aux: None,
        cell: None,
        index: first.index,
        suffix: first.suffix.clone(),
        values,
        contributors: sources.iter().map(|s| s.label.clone()).collect(),
        ambiguous: sources.iter().any(|s| s.ambiguous),
        resolution: sources.iter().map(|s| s.resolution).fold(0., f64::max),
    }
}

fn rail_pair(left: &str, right: &str) -> bool {
    [("left", "right"), ("1", "2"), ("a", "b")]
        .into_iter()
        .any(|(a, b)| {
            left.strip_suffix(a)
                .is_some_and(|prefix| right.strip_suffix(b) == Some(prefix))
                || right
                    .strip_suffix(a)
                    .is_some_and(|prefix| left.strip_suffix(b) == Some(prefix))
        })
}

pub(super) fn collect(sources: &[Source]) -> Vec<Source> {
    let mut result = vec![];
    let mut cells: BTreeMap<&str, Vec<&Source>> = BTreeMap::new();
    let mut rails: BTreeMap<&str, Vec<&Source>> = BTreeMap::new();
    for s in sources {
        match s.role {
            Role::CellVoltage => cells.entry(&s.device).or_default().push(s),
            Role::Rail => rails.entry(&s.suffix).or_default().push(s),
            _ => {}
        }
    }
    for (device, mut group) in cells {
        group.sort_by_key(|s| s.cell);
        if group.len() < 2 || group.iter().enumerate().any(|(n, s)| s.cell != Some(n + 1)) {
            continue;
        }
        let mut lows = vec![];
        let mut spreads = vec![];
        for i in 0..group[0].values.len() {
            // An unconnected or absent cell cannot participate in a complete row.
            let row = group
                .iter()
                .try_fold((f64::INFINITY, 0.0_f64), |(low, high), s| {
                    let v = s.at(i).filter(|&v| v > 0.)?;
                    Some((low.min(v), high.max(v)))
                });
            lows.push(row.map_or(f64::NAN, |(low, _)| low));
            spreads.push(row.map_or(f64::NAN, |(low, high)| voltage_difference(high, low)));
        }
        result.push(derived(
            &group,
            Role::CellSpread,
            format!("{device} cell spread (V)"),
            spreads,
        ));
        result.push(derived(
            &group,
            Role::WeakestCell,
            format!("{device} weakest cell (V)"),
            lows,
        ));
    }
    for (suffix, group) in rails {
        let [a, b] = group.as_slice() else { continue };
        if !rail_pair(&source::compact(&a.label), &source::compact(&b.label)) {
            continue;
        }
        let values = a
            .values
            .iter()
            .zip(&b.values)
            .map(|(&x, &y)| voltage_difference(x, y))
            .collect();
        let mut diff = derived(
            &group,
            Role::RailDifference,
            format!("Rail difference (V){suffix}"),
            values,
        );
        diff.device = format!("Receiver power{suffix}");
        result.push(diff);
    }
    result
}
