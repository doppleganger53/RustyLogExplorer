use std::collections::{HashMap, HashSet};

use super::records::{Bucket, RangeStats, Signal};
use super::{BUCKET_SECONDS, MERGE_GAP_SECONDS, MIN_FLIGHT_SECONDS, ROLLING_SECONDS, VFR_NAMES};

const MIN_DIRECT_ALTITUDE_SPAN_M: f64 = 15.0;
const STRONG_DIRECT_ALTITUDE_SPAN_M: f64 = 25.0;
const MAX_GROUND_ALTITUDE_SPAN_M: f64 = 12.0;
const MIN_DIRECT_SPEED_MPH: f64 = 20.0;
const MIN_DIRECT_SPEED_SECONDS: usize = 10;
const MIN_SPEED_ONLY_SECONDS: usize = 30;
const MIN_INDIRECT_FLIGHT_SECONDS: f64 = 180.0;
const MIN_RECEPTION_ROBUST_SPAN: f64 = 15.0;
const MIN_RECEPTION_SWINGS: usize = 7;
const VFR_SWING_THRESHOLD: f64 = 10.0;
const RSSI_SWING_THRESHOLD: f64 = 6.0;
const SPEED_SIGNALS: [Signal; 2] = [Signal::GpsSpeed, Signal::Airspeed];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Classification {
    Confirmed,
    Uncertain,
    Ground,
    Rejected,
}

impl Classification {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::Uncertain => "uncertain",
            Self::Ground => "ground",
            Self::Rejected => "rejected",
        }
    }
}

fn throttle_ratio(active: usize, count: usize) -> f64 {
    if count == 0 {
        0.0
    } else {
        active as f64 / count as f64
    }
}

pub(super) fn find(buckets: &[Bucket]) -> Vec<(usize, usize)> {
    let radius = (ROLLING_SECONDS / BUCKET_SECONDS / 2).max(1);
    let max_gap = MERGE_GAP_SECONDS / BUCKET_SECONDS;
    let mut groups = Vec::<(usize, usize)>::new();
    for (position, bucket) in buckets.iter().enumerate() {
        let left = position
            - buckets[..position]
                .iter()
                .rev()
                .take_while(|other| bucket.index - other.index <= radius)
                .count();
        let right = position
            + buckets[position + 1..]
                .iter()
                .take_while(|other| other.index - bucket.index <= radius)
                .count();
        if !is_seed(&buckets[left..=right]) {
            continue;
        }
        let group = groups
            .last_mut()
            .filter(|(_, end)| bucket.index - buckets[*end].index <= max_gap);
        if let Some((_, end)) = group {
            *end = position;
        } else {
            groups.push((position, position));
        }
    }

    let extension = (radius + max_gap) as usize;
    let mut segments = Vec::<(usize, usize)>::new();
    for (first, last) in groups {
        let search_start = first.saturating_sub(extension);
        let search_end = (last + extension).min(buckets.len() - 1);
        let mut support = (search_start..=search_end)
            .filter(|&pos| buckets[pos].throttle_active > 0 || buckets[pos].motion);
        let Some(start) = support.next() else {
            continue;
        };
        let end = support.next_back().unwrap_or(start);
        if buckets[end].last.seconds_since(buckets[start].first) < MIN_FLIGHT_SECONDS as f64 {
            continue;
        }
        let adjacent = segments
            .last_mut()
            .filter(|(_, previous)| buckets[start].index - buckets[*previous].index <= max_gap);
        if let Some((_, last)) = adjacent {
            *last = end;
        } else {
            segments.push((start, end));
        }
    }
    segments
}

fn is_seed(window: &[Bucket]) -> bool {
    let mut controls = [RangeStats::default(); 3];
    let mut active = 0;
    let mut samples = 0;
    let mut motion = false;
    for bucket in window {
        for (merged, stats) in controls.iter_mut().zip(bucket.controls) {
            merged.merge(stats);
        }
        active += bucket.throttle_active;
        samples += bucket.throttle_samples;
        motion |= bucket.motion;
    }
    let spans = controls.map(RangeStats::span);
    let active_axes = spans.iter().filter(|&&span| span >= 60.0).count();
    let control_dynamic = active_axes >= 2
        || (spans.into_iter().any(|span| span >= 140.0) && spans.iter().sum::<f64>() >= 220.0);
    if !control_dynamic || (!motion && throttle_ratio(active, samples) < 0.20) {
        return false;
    }
    let mut vfr = [RangeStats::default(); VFR_NAMES.len()];
    let mut rssi = HashMap::<usize, RangeStats>::new();
    for bucket in window {
        for (merged, stats) in vfr.iter_mut().zip(bucket.vfr) {
            merged.merge(stats);
        }
        for (&name, &stats) in &bucket.rssi {
            rssi.entry(name).or_default().merge(stats);
        }
    }
    vfr.into_iter()
        .chain(rssi.into_values())
        .any(|stats| stats.count >= 2 && stats.span() >= 3.0)
}

fn percentile(ordered: &[f64], fraction: f64) -> f64 {
    let index = ((ordered.len() - 1) as f64 * fraction).round_ties_even() as usize;
    ordered[index]
}

fn robust_span(mut values: Vec<f64>) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable_by(f64::total_cmp);
    Some(percentile(&values, 0.95) - percentile(&values, 0.05))
}

fn series(buckets: &[Bucket], signal: Signal) -> Vec<f64> {
    buckets
        .iter()
        .filter_map(|bucket| bucket.signal(signal).midpoint())
        .collect()
}

fn speed_seconds(speeds: &[f64]) -> usize {
    speeds
        .iter()
        .filter(|&&speed| speed >= MIN_DIRECT_SPEED_MPH)
        .count()
}

pub(super) fn archive_airborne_evidence(buckets: &[Bucket]) -> Option<&'static str> {
    if SPEED_SIGNALS
        .into_iter()
        .any(|signal| speed_seconds(&series(buckets, signal)) >= MIN_DIRECT_SPEED_SECONDS)
    {
        return Some("sustained flight speed");
    }
    if vertical_activity(buckets) {
        return Some("climb and descent");
    }
    // Require three samples at each extreme to discount isolated spikes and
    // ignore zeros during initial GPS acquisition.
    let mut altitudes = series(buckets, Signal::Altitude);
    altitudes.retain(|&value| value != 0.0);
    if altitudes.len() >= 6 {
        altitudes.sort_unstable_by(f64::total_cmp);
        if altitudes[altitudes.len() - 3] - altitudes[2] >= STRONG_DIRECT_ALTITUDE_SPAN_M {
            return Some("sustained altitude change");
        }
    }
    None
}

pub(super) fn has_unsegmented_ground_evidence(buckets: &[Bucket]) -> bool {
    if buckets.len() < MIN_DIRECT_SPEED_SECONDS {
        return false;
    }
    let mut speed_covers_recording = true;
    let mut altitude_covers_recording = true;
    let mut altitude_range = RangeStats::default();
    let mut altitude_buckets = 0;
    let origin = buckets[0].first;
    let mut previous = origin;
    for bucket in buckets {
        if bucket.first.seconds_since(previous) >= MIN_FLIGHT_SECONDS as f64 {
            return false;
        }
        previous = bucket.last;
        let mut has_slow_speed = false;
        for signal in SPEED_SIGNALS {
            let speed = bucket.signal(signal);
            if let Some((low, high)) = speed.minimum.zip(speed.maximum) {
                if low < 0.0 || high >= 10.0 {
                    return false;
                }
                has_slow_speed = true;
            }
        }
        speed_covers_recording &= has_slow_speed;

        let vertical = bucket.signal(Signal::VerticalSpeed);
        if vertical.minimum.is_some_and(|low| low <= -1.0)
            || vertical.maximum.is_some_and(|high| high >= 1.0)
        {
            return false;
        }
        let altitude = bucket.signal(Signal::Altitude);
        if altitude.count == 0
            || bucket.altitude_has_sentinel
            || altitude.minimum == Some(0.0)
            || altitude.maximum == Some(0.0)
        {
            // Tolerate initial GPS acquisition if the gap is shorter than an
            // entire candidate. All buckets after the first fix need coverage.
            if altitude_buckets > 0
                || bucket.last.seconds_since(origin) >= MIN_FLIGHT_SECONDS as f64
            {
                altitude_covers_recording = false;
            }
            continue;
        }
        altitude_range.merge(altitude);
        altitude_buckets += 1;
        if altitude_range.span() >= MAX_GROUND_ALTITUDE_SPAN_M {
            return false;
        }
    }
    speed_covers_recording
        || (altitude_covers_recording && altitude_buckets >= MIN_DIRECT_SPEED_SECONDS)
}

fn directional_swings(values: &[f64], threshold: f64) -> usize {
    let smoothed = (0..values.len()).map(|position| {
        let mut window = [0.0; 5];
        let samples = &values[position.saturating_sub(2)..(position + 3).min(values.len())];
        let slice = &mut window[..samples.len()];
        slice.copy_from_slice(samples);
        slice.sort_unstable_by(f64::total_cmp);
        percentile(slice, 0.5)
    });
    let mut values = smoothed;
    let Some(anchor) = values.next() else {
        return 0;
    };
    let mut direction = 0;
    let mut extreme = anchor;
    let mut swings = 0;
    for value in values {
        if direction == 0 {
            if value - anchor >= threshold {
                direction = 1;
                extreme = value;
            } else if anchor - value >= threshold {
                direction = -1;
                extreme = value;
            }
        } else if direction > 0 {
            if value > extreme {
                extreme = value;
            } else if extreme - value >= threshold {
                direction = -1;
                extreme = value;
                swings += 1;
            }
        } else if value < extreme {
            extreme = value;
        } else if value - extreme >= threshold {
            direction = 1;
            extreme = value;
            swings += 1;
        }
    }
    swings
}

fn link_is_dynamic(values: Vec<f64>, threshold: f64) -> bool {
    if values.len() < 20 {
        return false;
    }
    let mut ordered = values.clone();
    ordered.sort_unstable_by(f64::total_cmp);
    percentile(&ordered, 0.90) - percentile(&ordered, 0.10) >= MIN_RECEPTION_ROBUST_SPAN
        && directional_swings(&values, threshold) >= MIN_RECEPTION_SWINGS
}

fn reception_dynamics(buckets: &[Bucket]) -> bool {
    if (0..VFR_NAMES.len()).any(|family| {
        let values = buckets
            .iter()
            .filter_map(|bucket| bucket.vfr[family].midpoint())
            .collect();
        link_is_dynamic(values, VFR_SWING_THRESHOLD)
    }) {
        return true;
    }
    let rssi_names: HashSet<_> = buckets
        .iter()
        .flat_map(|bucket| bucket.rssi.keys())
        .collect();
    rssi_names.into_iter().any(|name| {
        let values = buckets
            .iter()
            .filter_map(|bucket| bucket.rssi.get(name)?.midpoint())
            .collect();
        link_is_dynamic(values, RSSI_SWING_THRESHOLD)
    })
}

fn control_activity(buckets: &[Bucket]) -> bool {
    let mut active_axes = 0;
    let mut total_events = 0;
    for axis in 0..3 {
        let values: Vec<_> = buckets
            .iter()
            .filter_map(|bucket| bucket.controls[axis].midpoint())
            .collect();
        if values.len() < 2 {
            continue;
        }
        active_axes += usize::from(span(&values) >= 100.0);
        total_events += values
            .windows(2)
            .filter(|pair| (pair[1] - pair[0]).abs() >= 30.0)
            .count();
    }
    active_axes >= 2 && total_events >= 10
}

fn span(values: &[f64]) -> f64 {
    values.iter().copied().fold(f64::NEG_INFINITY, f64::max)
        - values.iter().copied().fold(f64::INFINITY, f64::min)
}

fn propulsion_activity(buckets: &[Bucket]) -> bool {
    let active = buckets.iter().map(|bucket| bucket.throttle_active).sum();
    let samples = buckets.iter().map(|bucket| bucket.throttle_samples).sum();
    if throttle_ratio(active, samples) < 0.20 {
        return false;
    }
    let rpm_seconds = buckets
        .iter()
        .filter(|bucket| {
            bucket
                .signal(Signal::Rpm)
                .maximum
                .is_some_and(|rpm| rpm >= 1200.0)
        })
        .count();
    let current = series(buckets, Signal::PropulsionCurrent);
    let consumption = series(buckets, Signal::PropulsionConsumption);
    rpm_seconds >= 30
        || (!current.is_empty() && span(&current) >= 2.0)
        || consumption
            .first()
            .zip(consumption.last())
            .is_some_and(|(first, last)| last - first >= 20.0)
}

fn vertical_activity(buckets: &[Bucket]) -> bool {
    let values = series(buckets, Signal::VerticalSpeed);
    values.iter().filter(|&&value| value >= 1.0).count() >= 5
        && values.iter().filter(|&&value| value <= -1.0).count() >= 5
}

fn acceleration_activity(buckets: &[Bucket]) -> bool {
    [Signal::AccelX, Signal::AccelY, Signal::AccelZ]
        .into_iter()
        .filter(|&signal| robust_span(series(buckets, signal)).is_some_and(|span| span >= 0.30))
        .count()
        >= 2
}

pub(super) fn classify(buckets: &[Bucket]) -> (Classification, String) {
    let duration = buckets[buckets.len() - 1]
        .last
        .seconds_since(buckets[0].first);
    let altitude = series(buckets, Signal::Altitude);
    let altitude_usable = altitude.len() >= MIN_DIRECT_SPEED_SECONDS;
    let speeds = SPEED_SIGNALS.map(|signal| series(buckets, signal));
    let speed_usable = speeds
        .iter()
        .any(|speed| speed.len() >= MIN_DIRECT_SPEED_SECONDS);
    let speed_seconds = speeds
        .iter()
        .map(|speed| speed_seconds(speed))
        .max()
        .unwrap_or_default();

    if altitude_usable {
        let span = robust_span(altitude).expect("at least ten altitude values");
        if span >= STRONG_DIRECT_ALTITUDE_SPAN_M {
            return (
                Classification::Confirmed,
                format!("altitude span {span:.1}m"),
            );
        }
        if span >= MIN_DIRECT_ALTITUDE_SPAN_M && speed_seconds >= MIN_DIRECT_SPEED_SECONDS {
            return (
                Classification::Confirmed,
                format!("altitude span {span:.1}m; speed {speed_seconds}s"),
            );
        }
        if span < MAX_GROUND_ALTITUDE_SPAN_M {
            let mut evidence = format!("flat altitude {span:.1}m");
            if !speed_usable || speed_seconds < MIN_DIRECT_SPEED_SECONDS {
                evidence.push_str("; no sustained flight speed");
            }
            return (Classification::Ground, evidence);
        }
    } else if speed_usable {
        if speed_seconds >= MIN_SPEED_ONLY_SECONDS {
            return (
                Classification::Confirmed,
                format!("flight speed {speed_seconds}s"),
            );
        }
        if speed_seconds < MIN_DIRECT_SPEED_SECONDS {
            return (Classification::Ground, "no sustained flight speed".into());
        }
    }

    if duration < MIN_INDIRECT_FLIGHT_SECONDS {
        return (
            Classification::Rejected,
            format!("only {duration:.0}s without direct airborne evidence"),
        );
    }
    let controls = control_activity(buckets);
    let reception = reception_dynamics(buckets);
    let components = [
        (controls, "controls"),
        (reception, "reception"),
        (propulsion_activity(buckets), "propulsion"),
        (vertical_activity(buckets), "vertical"),
        (acceleration_activity(buckets), "acceleration"),
    ];
    let present: Vec<_> = components
        .into_iter()
        .filter_map(|(active, name)| active.then_some(name))
        .collect();
    let evidence = if present.is_empty() {
        "candidate only".into()
    } else {
        present.join(", ")
    };
    let confidence = if controls && reception {
        Classification::Confirmed
    } else {
        Classification::Uncertain
    };
    (confidence, format!("indirect {evidence}"))
}
