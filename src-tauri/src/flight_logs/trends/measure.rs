//! Trends uses the detector's clock, in original CSV row order. Telemetry's
//! plotting axis may have a different origin, or even use sample indexes.
mod weighted;

use std::collections::HashSet;
use std::path::Path;

use super::model::{Settings, Summary, Window};
use super::signals;
use crate::flight_detection::{self, Candidate, MetricPolicy, Stamp};
use crate::flight_logs::history::flight_times;
use crate::telemetry::{
    decode_text, radio_inputs, sensor_header, table_header, unique_labels, Recording,
    RecordingInterval,
};

const SECOND: i64 = 1_000_000;

fn seconds(us: i64) -> f64 {
    us as f64 / SECOND as f64
}

fn micros(seconds: f64) -> Option<i64> {
    (seconds.is_finite() && seconds >= 0.0).then(|| (seconds * SECOND as f64).round() as i64)
}

pub(super) fn recording(
    path: &Path,
    aircraft: &str,
    policy: &MetricPolicy,
    bytes: &[u8],
    digest: &str,
    settings: &Settings,
) -> Result<Vec<(Candidate, RecordingInterval, Summary)>, String> {
    let (analysis, clock) = flight_detection::analyze_with_clock(path, aircraft, policy, bytes)?;
    if analysis.sha256 != digest {
        return Err("Recording changed before Trends measurement.".into());
    }
    if analysis.headers.len() < 2 {
        return Err(analysis.detail);
    }
    if analysis.candidates.is_empty() {
        return Ok(vec![]);
    }
    let text = decode_text(bytes);
    let (_, header) = table_header(text.as_bytes())?;
    let controls = radio_inputs(&header);
    let sensors = sensor_header(&header, &controls);
    let mut seen = HashSet::new();
    let duplicates: HashSet<_> = sensors.iter().filter(|name| !seen.insert(*name)).collect();
    let mut recording = Recording::parse(&text)?;
    // A sensor can share a label with a stick or switch. Match the labels and
    // duplicate flags of parse_sensors while keeping controls for context.
    for (id, label) in unique_labels(&sensors).into_iter().enumerate() {
        if let Some(channel) = &mut recording.channels[id] {
            if !label.is_empty() {
                channel.info.label = label;
            }
        }
    }
    let mut results = Vec::with_capacity(analysis.candidates.len());
    let mut prior_end = 0usize;
    let mut radio = Vec::with_capacity(controls.len());
    for flight in analysis.candidates {
        let times = flight_times(&clock, &flight)?;
        let start = flight.start_source_row;
        let end = flight.end_source_row;
        // A recording can carry dozens of switches and outputs. Skip their
        // means and extrema altogether without renumbering the sensor slots.
        for &id in &controls {
            radio.push((id, recording.channels[id].take()));
        }
        let mut interval = recording
            .interval_where(start, end, |row| times[row - start].is_some())
            .ok_or("Detected interval is outside this recording.")?;
        for (id, channel) in radio.drain(..) {
            recording.channels[id] = channel;
        }
        for metric in &mut interval.metrics {
            metric.duplicate_header = duplicates.contains(&sensors[metric.channel_id]);
        }
        interval.timing.start_timestamp = Some(flight.start.clone());
        interval.timing.end_timestamp = Some(flight.end.clone());
        interval.timing.start_seconds = Some(flight.start_seconds);
        interval.timing.end_seconds = Some(flight.end_seconds);
        interval.timing.duration_seconds = times.iter().flatten().max().copied().map(seconds);
        // Never take a preflight reference from an earlier flight. Keep the
        // timestamp at the boundary as the exclusive end of this prefix.
        let prefix: Vec<_> = clock[prior_end.min(start)..=start]
            .iter()
            .map(|stamp| stamp.map(Stamp::absolute_microseconds))
            .collect();
        prior_end = prior_end.max(end + 1);
        let input = Input::new(
            aircraft,
            &flight.display_start,
            &recording,
            &interval,
            &times,
            &prefix,
        );
        let summary = signals::summarize(&input, settings);
        results.push((flight, interval, summary));
    }
    Ok(results)
}

pub(super) struct Input<'a> {
    pub aircraft: &'a str,
    pub display_start: &'a str,
    pub recording: &'a Recording,
    pub interval: &'a RecordingInterval,
    pub times: &'a [Option<i64>],
    pub start: usize,
    steps: Vec<i64>,
    limit: i64,
    prefix: &'a [Option<i64>],
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Coverage {
    pub rows: usize,
    pub valid: usize,
    pub observed: f64,
    pub duration: f64,
}

impl Coverage {
    pub fn qualified(&self) -> bool {
        self.duration > 0.0
            && self.valid * 4 >= self.rows * 3
            && (self.observed * 1e6).round() * 4.0 >= (self.duration * 1e6).round() * 3.0
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Run {
    pub start: f64,
    pub end: f64,
    pub first: usize,
    pub last: usize,
}

impl Run {
    pub fn duration(&self) -> f64 {
        ((self.end - self.start) * 1e6).round() / 1e6
    }
}

pub(super) fn max_gap(times: &[Option<i64>]) -> i64 {
    let mut positive: Vec<_> = times
        .windows(2)
        .filter_map(|pair| Some(pair[1]? - pair[0]?))
        .filter(|&d| d > 0)
        .collect();
    let n = positive.len();
    if n == 0 {
        return 0;
    }
    let (lower, upper, _) = positive.select_nth_unstable(n / 2);
    let upper = *upper;
    let lower = if n % 2 == 0 {
        *lower.iter().max().unwrap()
    } else {
        upper
    };
    ((upper.min(SECOND) + lower.min(SECOND)) * 3 / 2).min(SECOND)
}

impl<'a> Input<'a> {
    fn new(
        aircraft: &'a str,
        display_start: &'a str,
        recording: &'a Recording,
        interval: &'a RecordingInterval,
        times: &'a [Option<i64>],
        prefix: &'a [Option<i64>],
    ) -> Self {
        // Each weight belongs to the row on the left. A missing reading at
        // the next timestamp ends support there. The last row has no weight.
        let mut steps: Vec<_> = times
            .windows(2)
            .map(|pair| match pair {
                [Some(a), Some(b)] => b - a,
                _ => 0,
            })
            .collect();
        let limit = max_gap(times);
        // After a backwards jump, do not credit the same flight time twice.
        let mut watermark = 0;
        for (i, d) in steps.iter_mut().enumerate() {
            if let Some(t) = times[i] {
                if t < watermark || *d <= 0 || *d > limit {
                    *d = 0;
                }
                watermark = watermark.max(t);
            }
        }
        Self {
            aircraft,
            display_start,
            recording,
            interval,
            times,
            steps,
            limit,
            prefix,
            start: interval.timing.start_source_row,
        }
    }

    pub fn values(&self, channel: usize) -> &[f64] {
        &self.recording.channels[channel]
            .as_ref()
            .expect("numeric channel")
            .values[self.start..self.start + self.times.len()]
    }

    pub fn coverage(&self, values: &[f64]) -> Coverage {
        let mut valid = 0;
        let mut observed = 0;
        for (i, (&value, time)) in values.iter().zip(self.times).enumerate() {
            if value.is_finite() && time.is_some() {
                valid += 1;
                observed += self.steps.get(i).copied().unwrap_or_default();
            }
        }
        Coverage {
            rows: self.times.len(),
            valid,
            observed: seconds(observed),
            duration: self.interval.timing.duration_seconds.unwrap_or_default(),
        }
    }

    pub fn runs(&self, predicate: impl Fn(usize) -> bool) -> Vec<Run> {
        let mut result = Vec::new();
        let mut i = 0;
        while i < self.steps.len() {
            let first = i;
            while i < self.steps.len() && self.steps[i] > 0 && predicate(i) {
                i += 1;
            }
            if i > first {
                result.push(Run {
                    start: seconds(self.times[first].unwrap()),
                    end: seconds(self.times[i].unwrap()),
                    first: self.start + first,
                    last: self.start + i - 1,
                });
            }
            i += 1;
        }
        result
    }

    pub fn preflight(&self, channel: usize, allowed_range: f64) -> Option<f64> {
        self.baseline(channel, self.start, allowed_range)
    }

    pub fn prearm(&self, channel: usize, arming_channel: usize, allowed_range: f64) -> Option<f64> {
        let armed = &self
            .recording
            .channels
            .get(arming_channel)?
            .as_ref()?
            .values;
        let mut edge = self.start;
        if armed[edge] != 1.0 {
            return None;
        }
        loop {
            self.prefix_step(edge)?;
            match armed[edge - 1] {
                0.0 => return self.baseline(channel, edge, allowed_range),
                1.0 => edge -= 1,
                _ => return None,
            }
        }
    }

    fn prefix_step(&self, end: usize) -> Option<i64> {
        if self.times.first()? != &Some(0) {
            return None;
        }
        let i = self.prefix.len().checked_sub(self.start + 1 - end)?;
        let step = self.prefix[i]? - self.prefix[i.checked_sub(1)?]?;
        (step > 0 && step <= self.limit).then_some(step)
    }

    fn baseline(&self, channel: usize, mut end: usize, allowed_range: f64) -> Option<f64> {
        let values = &self.recording.channels.get(channel)?.as_ref()?.values;
        let mut samples = vec![];
        let mut remaining = 5 * SECOND;
        let (mut low, mut high) = (f64::INFINITY, f64::NEG_INFINITY);
        while remaining > 0 {
            let step = self.prefix_step(end)?.min(remaining);
            end -= 1;
            let value = values[end];
            low = low.min(value);
            high = high.max(value);
            if !value.is_finite() || high - low > allowed_range + 1e-10 {
                return None;
            }
            samples.push((value, step));
            remaining -= step;
        }
        weighted::median(samples, false)
    }
}

#[cfg(test)]
pub(super) fn with_input<T>(
    text: &str,
    aircraft: &str,
    start: usize,
    times: &[Option<i64>],
    f: impl FnOnce(&Input<'_>) -> T,
) -> T {
    let recording = Recording::parse(text).unwrap();
    let mut interval = recording
        .interval_where(start, start + times.len() - 1, |row| {
            times[row - start].is_some()
        })
        .unwrap();
    let controls = radio_inputs(&table_header(text.as_bytes()).unwrap().1);
    interval
        .metrics
        .retain(|m| !controls.contains(&m.channel_id));
    interval.timing.duration_seconds = times.iter().flatten().max().copied().map(seconds);
    let prefix: Vec<_> = recording.elapsed_seconds[..=start]
        .iter()
        .map(|time| time.and_then(micros))
        .collect();
    f(&Input::new(
        aircraft, "", &recording, &interval, times, &prefix,
    ))
}

#[cfg(test)]
mod tests;
