// SPDX-License-Identifier: GPL-3.0-or-later
// Center-constrained site clustering follows SloppyLogExplorer's reception.py at ba1659f.
const EARTH_RADIUS_M: f64 = 6_371_008.8;
pub(super) const SITE_RADIUS_M: f64 = 2_000.0;

pub(super) fn centroid(points: impl Iterator<Item = [f64; 2]>) -> [f64; 2] {
    let [x, y, z] = points.fold([0.0_f64; 3], |[x, y, z], [lat, lon]| {
        let (lat, lon) = (lat.to_radians(), lon.to_radians());
        [
            x + lat.cos() * lon.cos(),
            y + lat.cos() * lon.sin(),
            z + lat.sin(),
        ]
    });
    [z.atan2(x.hypot(y)).to_degrees(), y.atan2(x).to_degrees()]
}

pub(super) fn distance(a: [f64; 2], b: [f64; 2]) -> f64 {
    let (lat_a, lat_b) = (a[0].to_radians(), b[0].to_radians());
    let delta_lat = lat_b - lat_a;
    let delta_lon = (b[1] - a[1]).to_radians();
    let chord = (delta_lat / 2.0).sin().powi(2)
        + lat_a.cos() * lat_b.cos() * (delta_lon / 2.0).sin().powi(2);
    2.0 * EARTH_RADIUS_M * chord.sqrt().min(1.0).asin()
}

#[derive(Clone)]
pub(super) struct Cluster {
    pub center: [f64; 2],
    pub members: Vec<usize>,
}

pub(super) fn cluster(points: &[(usize, [f64; 2])]) -> Vec<Cluster> {
    let mut groups: Vec<Vec<(usize, [f64; 2])>> = Vec::new();
    for &(index, point) in points {
        let member = (index, point);
        let compatible = groups
            .iter()
            .enumerate()
            .filter_map(|(group, previous)| {
                let points = previous.iter().chain([&member]);
                let center = eligible_center(points)?;
                Some((distance(center, point), group))
            })
            .min_by(|left, right| left.0.total_cmp(&right.0).then(left.1.cmp(&right.1)));
        if let Some((_, group)) = compatible {
            groups[group].push(member);
        } else {
            groups.push(vec![member]);
        }
    }
    loop {
        let centers: Vec<_> = groups
            .iter()
            .map(|group| centroid(group.iter().map(|(_, point)| *point)))
            .collect();
        let mut best: Option<(f64, usize, usize)> = None;
        for (i, left) in groups.iter().enumerate() {
            for (j, right) in groups.iter().enumerate().skip(i + 1) {
                if eligible_center(left.iter().chain(right)).is_some() {
                    let separation = distance(centers[i], centers[j]);
                    if best.is_none_or(|(previous, _, _)| separation < previous) {
                        best = Some((separation, i, j));
                    }
                }
            }
        }
        let Some((_, left, right)) = best else { break };
        let moved = groups.remove(right);
        groups[left].extend(moved);
        groups[left].sort_unstable_by_key(|&(index, _)| index);
    }
    let mut clusters: Vec<_> = groups
        .into_iter()
        .map(|members| Cluster {
            center: centroid(members.iter().map(|(_, point)| *point)),
            members: members.into_iter().map(|(index, _)| index).collect(),
        })
        .collect();
    let rounded = |coordinate: f64| (coordinate * 1e10).round_ties_even();
    clusters.sort_by(|left, right| {
        rounded(left.center[0])
            .total_cmp(&rounded(right.center[0]))
            .then_with(|| rounded(left.center[1]).total_cmp(&rounded(right.center[1])))
            .then_with(|| left.members[0].cmp(&right.members[0]))
    });
    clusters
}

fn eligible_center<'a>(
    points: impl Iterator<Item = &'a (usize, [f64; 2])> + Clone,
) -> Option<[f64; 2]> {
    let center = centroid(points.clone().map(|(_, point)| *point));
    points
        .map(|(_, point)| *point)
        .all(|point| distance(center, point) <= SITE_RADIUS_M + 1e-6)
        .then_some(center)
}
