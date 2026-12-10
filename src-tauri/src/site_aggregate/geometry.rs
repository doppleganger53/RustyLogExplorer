// Aggregation geometry adapted from SloppyLogExplorer's reception.py and
// history_cells.py at ba1659f4bf4568e3ec1cee118451005618ed55dc, GPL-3.0-or-later.

use std::collections::BTreeMap;

pub(super) const EARTH_RADIUS_M: f64 = 6_371_008.8;
pub(super) const VIEWPORT_RADIUS_M: f64 = 2_000.0;
const VIEWPORT_BUCKET_M: f64 = 250.0;

pub(super) type GroundKey = [i64; 2];
pub(super) type CubeKey = [i64; 3];

pub(super) fn valid_coordinates([lat, lon]: [f64; 2]) -> bool {
    (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon)
}

pub(super) fn wrap_longitude(lon: f64) -> f64 {
    (lon + 180.0).rem_euclid(360.0) - 180.0
}

pub(super) fn ground_key([lat, lon]: [f64; 2], center: [f64; 2], edge: f64) -> GroundKey {
    let east = EARTH_RADIUS_M
        * center[0].to_radians().cos()
        * wrap_longitude(lon - center[1]).to_radians();
    let north = EARTH_RADIUS_M * (lat - center[0]).to_radians();
    [east, north].map(|offset| ((offset + edge / 2.0) / edge).floor() as i64)
}

pub(super) fn lon_lat([east, north]: [f64; 2], [lat, lon]: [f64; 2]) -> [f64; 2] {
    let longitude_scale = lat.to_radians().cos().max(1e-9);
    [
        lon + (east / (EARTH_RADIUS_M * longitude_scale)).to_degrees(),
        lat + (north / EARTH_RADIUS_M).to_degrees(),
    ]
}

pub(super) fn percentile(sorted: &[f64], quantile: f64) -> f64 {
    let index = (sorted.len() - 1) as f64 * quantile;
    let low = index.floor() as usize;
    let high = index.ceil() as usize;
    sorted[low] + (sorted[high] - sorted[low]) * index.fract()
}

#[derive(Clone, Copy)]
pub(super) struct ViewportPoint {
    pub(super) position: [f64; 2],
    pub(super) samples: usize,
    pub(super) flights: usize,
}

#[derive(Default)]
struct Bucket {
    samples: f64,
    flights: f64,
    cells: f64,
    weighted_position: [f64; 2],
}

impl Bucket {
    fn center(&self) -> [f64; 2] {
        self.weighted_position.map(|value| value / self.samples)
    }
}

pub(super) struct Neighborhood {
    pub(super) center: [f64; 2],
    pub(super) points: Vec<ViewportPoint>,
}

pub(super) fn local_distance(left: [f64; 2], right: [f64; 2]) -> f64 {
    (left[0] - right[0]).hypot(left[1] - right[1])
}

pub(super) fn neighborhood(points: &[ViewportPoint]) -> Option<Neighborhood> {
    let mut buckets = BTreeMap::<GroundKey, Bucket>::new();
    for point in points {
        let key = point
            .position
            .map(|coord| (coord / VIEWPORT_BUCKET_M).floor() as i64);
        let bucket = buckets.entry(key).or_default();
        let weight = point.samples as f64;
        bucket.samples += weight;
        bucket.flights += point.flights as f64;
        bucket.cells += 1.0;
        bucket.weighted_position[0] += point.position[0] * weight;
        bucket.weighted_position[1] += point.position[1] * weight;
    }

    let neighbor_span = (VIEWPORT_RADIUS_M / VIEWPORT_BUCKET_M).ceil() as i64 + 1;
    let mut best: Option<([f64; 6], [f64; 2])> = None;
    // Score the finite bucket set instead of comparing every occupied cell to every other cell.
    for (&[x, y], bucket) in &buckets {
        let center = bucket.center();
        let mut score = [0.0; 6];
        for offset_x in -neighbor_span..=neighbor_span {
            for offset_y in -neighbor_span..=neighbor_span {
                let Some(other) = buckets.get(&[x + offset_x, y + offset_y]) else {
                    continue;
                };
                let distance = local_distance(other.center(), center);
                if distance > VIEWPORT_RADIUS_M {
                    continue;
                }
                let weight = 1.0 - (distance / VIEWPORT_RADIUS_M).powi(2);
                score[0] += other.samples * weight;
                score[1] += other.samples;
                score[2] += other.flights * weight;
                score[3] += other.flights;
                score[4] += other.cells;
                score[5] += other.samples * distance * distance;
            }
        }
        score[5] = -(score[5] / score[1]).sqrt();
        if best.map_or(true, |(best_score, best_center)| {
            score > best_score || (score == best_score && center < best_center)
        }) {
            best = Some((score, center));
        }
    }

    let (_, mut center) = best?;
    let members = |position| {
        points
            .iter()
            .copied()
            .filter(|point| local_distance(point.position, position) <= VIEWPORT_RADIUS_M + 1e-9)
            .collect::<Vec<_>>()
    };
    let mut nearby = Vec::new();
    for _ in 0..8 {
        nearby = members(center);
        if nearby.is_empty() {
            if let Some(nearest) = points.iter().min_by(|left, right| {
                local_distance(left.position, center)
                    .total_cmp(&local_distance(right.position, center))
            }) {
                nearby.push(*nearest);
            }
        }
        let weight: usize = nearby.iter().map(|point| point.samples).sum();
        let next = [0, 1].map(|axis| {
            nearby
                .iter()
                .map(|point| point.position[axis] * point.samples as f64)
                .sum::<f64>()
                / weight as f64
        });
        let shift = local_distance(center, next);
        center = next;
        if shift < 0.05 {
            break;
        }
    }
    let final_members = members(center);
    Some(Neighborhood {
        center,
        points: if final_members.is_empty() {
            nearby
        } else {
            final_members
        },
    })
}

pub(super) fn site_bounds(points: &[ViewportPoint]) -> Option<[f64; 4]> {
    if points.is_empty() {
        return None;
    }
    let selected;
    let points = if points.len() > 2 {
        selected = neighborhood(points)?.points;
        &selected
    } else {
        points
    };
    let coordinates = [0, 1].map(|axis| {
        let mut values = points
            .iter()
            .map(|point| point.position[axis])
            .collect::<Vec<_>>();
        values.sort_unstable_by(f64::total_cmp);
        values
    });
    let center = coordinates.each_ref().map(|values| percentile(values, 0.5));
    let mut radii = points
        .iter()
        .map(|point| local_distance(point.position, center))
        .collect::<Vec<_>>();
    radii.sort_unstable_by(f64::total_cmp);
    let q1 = percentile(&radii, 0.25);
    let q3 = percentile(&radii, 0.75);
    let outer_limit = q3 + 1.5 * (q3 - q1) + 5.0_f64.hypot(5.0);
    let mut bounds = [
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
    ];
    for point in points {
        let [east, north] = point.position;
        if local_distance(point.position, center) <= outer_limit {
            bounds[0] = bounds[0].min(east);
            bounds[1] = bounds[1].max(east);
            bounds[2] = bounds[2].min(north);
            bounds[3] = bounds[3].max(north);
        }
    }
    Some(bounds)
}
