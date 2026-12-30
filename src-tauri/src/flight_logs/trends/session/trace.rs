//! Resolve a live assessment first. Neither paths, channel indexes nor flight
//! bounds from the WebView are authority to read a recording.
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use super::{Snapshot, TrendSession, STALE};
use crate::flight_detection::{self, MetricPolicy, Stamp};
use crate::flight_logs::history::{checked_recording_bytes, flight_times};
use crate::flight_logs::trends::model::{Assessment, Observation, Role, Sensor, Window};
use crate::flight_logs::trends::{feed, measure, signals, Flight};
use crate::flight_logs::{blocking, data_dir};
use crate::telemetry::{
    decode_text, table_header, unique_labels, ChannelInfo, Recording, RecordingInterval, SeriesData,
};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Anchor {
    Raw,
    Sustained,
}

#[derive(Serialize)]
pub(crate) struct Trace {
    primary: Side,
    baseline: Option<Side>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Side {
    path: PathBuf,
    aircraft: String,
    digest: String,
    flight_id: String,
    interval: RecordingInterval,
    start_seconds: f64,
    end_seconds: f64,
    start_source_row: usize,
    end_source_row: usize,
    anchor_row: usize,
    anchor_seconds: f64,
    window: Option<[f64; 2]>,
    target: usize,
    contributors: Vec<usize>,
    channels: Vec<ChannelInfo>,
    missing: Vec<String>,
    // Times are elapsed since the detector's flight start. Row IDs are
    // absolute recording indexes, even when CSV order differs from time.
    x: Vec<f64>,
    timestamps: Vec<Option<String>>,
    source_rows: Vec<usize>,
    gaps: Vec<[f64; 2]>,
    series: Vec<SeriesData>,
}

fn snapshot(session: &TrendSession, revision: u64) -> Result<Arc<Snapshot>, String> {
    let current = session.current.lock().map_err(|_| STALE)?;
    let live = current.as_ref().ok_or(STALE)?;
    if revision == 0 || live.snapshot.revision != revision {
        return Err(STALE.into());
    }
    Ok(Arc::clone(&live.snapshot))
}

#[tauri::command]
pub(crate) async fn trend_trace(
    revision: u64,
    point_id: String,
    anchor: Anchor,
    finding_id: Option<String>,
    baseline_flight_id: Option<String>,
    app: AppHandle,
    session: State<'_, Arc<TrendSession>>,
) -> Result<Trace, String> {
    let database = data_dir(&app)?.join("rusty-state.sqlite3");
    let session = Arc::clone(&session);
    blocking(move || {
        let generation = session.generation.load(Ordering::Acquire);
        let view = snapshot(&session, revision)?;
        let (sensor, point) = view
            .health
            .sensors
            .iter()
            .find_map(|sensor| {
                sensor
                    .points
                    .iter()
                    .find(|p| p.id == point_id)
                    .map(|p| (sensor, p))
            })
            .ok_or(STALE)?;
        if let Some(id) = finding_id {
            if !view
                .health
                .findings
                .iter()
                .any(|f| f.id == id && f.sensor_id == sensor.id)
            {
                return Err(STALE.into());
            }
        }
        let baseline = baseline_flight_id
            .as_ref()
            .map(|id| {
                closest(sensor, point)
                    .filter(|p| p.flight_id == *id)
                    .ok_or("This flight is no longer an eligible reference.")
            })
            .transpose()?;
        let read = |p: &Assessment| {
            let flight = view
                .fleet
                .flights
                .iter()
                .find(|f| f.id == p.flight_id && f.reason.is_none())
                .ok_or(STALE)?;
            read_side(&database, &view.root, flight, sensor, p, anchor)
        };
        // Read each interval independently. A second flight need not have a
        // distinct file path or occupy the Telemetry comparison slot.
        let primary = read(point)?;
        let baseline = baseline.map(read).transpose()?;
        if session.generation.load(Ordering::Acquire) != generation
            || !Arc::ptr_eq(&snapshot(&session, revision)?, &view)
        {
            return Err(STALE.into());
        }
        Ok(Trace { primary, baseline })
    })
    .await
}

// Assessment order is chronological, with stable identity for equal starts.
// Selection uses the sustained statistic, even for a raw-extreme cursor.
pub(super) fn closest<'a>(sensor: &'a Sensor, point: &Assessment) -> Option<&'a Assessment> {
    let median = point.median?;
    point
        .reference
        .iter()
        .filter_map(|&i| {
            let p = sensor.points.get(i)?;
            if p.flight_id == point.flight_id
                || !p.qualified
                || p.period != point.period
                || p.raw.is_none()
            {
                return None;
            }
            Some(((p.sustained.as_ref()?.value - median).abs(), i, p))
        })
        .min_by(|a, b| {
            a.0.total_cmp(&b.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.2.flight_id.cmp(&b.2.flight_id))
        })
        .map(|(_, _, p)| p)
}

fn selected_window<'a>(
    anchor: Anchor,
    point: &'a Assessment,
    observation: &Observation,
) -> Result<&'a Window, String> {
    let (selected, original) = match anchor {
        Anchor::Raw => (&point.raw, &observation.raw),
        Anchor::Sustained => (&point.sustained, &observation.sustained),
    };
    selected
        .as_ref()
        .filter(|_| selected == original)
        .ok_or_else(|| STALE.into())
}

pub(super) fn read_side(
    database: &Path,
    root: &Path,
    flight: &Flight,
    sensor: &Sensor,
    point: &Assessment,
    anchor: Anchor,
) -> Result<Side, String> {
    let observations = &flight.summary.observations;
    let primary = observations
        .iter()
        .find(|o| {
            o.label == sensor.label
                && o.original_unit == sensor.original_unit
                && o.role == sensor.role
        })
        .ok_or(STALE)?;
    let window = selected_window(anchor, point, primary)?;
    let bytes = checked_recording_bytes(
        database,
        root,
        &flight.aircraft,
        &flight.path,
        &flight.digest,
    )?;
    let (analysis, clock) = flight_detection::analyze_with_clock(
        &flight.path,
        &flight.aircraft,
        &MetricPolicy::default(),
        &bytes,
    )?;
    let start = flight.start_source_row;
    let end = flight.end_source_row;
    let candidate = analysis
        .candidates
        .iter()
        .find(|c| c.start_source_row == start && c.end_source_row == end)
        .ok_or(STALE)?;
    let interval = flight.interval.as_ref().ok_or(STALE)?;
    let timing = &interval.timing;
    if feed::flight_id(candidate, &flight.digest) != flight.id
        || timing.start_timestamp.as_ref() != Some(&candidate.start)
        || timing.end_timestamp.as_ref() != Some(&candidate.end)
    {
        return Err(STALE.into());
    }
    let times = flight_times(&clock, candidate)?;
    let at = |row: usize| {
        row.checked_sub(start)
            .and_then(|i| times.get(i).copied().flatten())
            .ok_or(STALE)
    };
    let anchor_time = at(window.row)?;
    let from = (window.start * 1e6).round() as i64;
    let to = (window.end * 1e6).round() as i64;
    let highlight = if matches!(anchor, Anchor::Sustained) {
        if window.row < window.start_row
            || window.row > window.end_row
            || from >= to
            || from < at(window.start_row)?
            || from >= at(window.start_row.checked_add(1).ok_or(STALE)?)?
            || to != at(window.end_row.checked_add(1).ok_or(STALE)?)?
        {
            return Err(STALE.into());
        }
        Some([window.start, window.end])
    } else {
        if from != anchor_time
            || to != anchor_time
            || window.start_row != window.row
            || window.end_row != window.row
        {
            return Err(STALE.into());
        }
        None
    };

    let text = decode_text(&bytes);
    let recording = Recording::parse_sensors(&text)?;
    // Telemetry includes controls, so disambiguation of a shared header may
    // differ. Verify the Trends label before returning the viewer's label.
    let labels = unique_labels(&table_header(text.as_bytes())?.1);
    let mut last = 0;
    let mut rows: Vec<_> = times
        .iter()
        .enumerate()
        .map(|(i, t)| {
            last = t.unwrap_or(last);
            (last, i + start)
        })
        .collect();
    rows.sort_unstable();
    let limit = measure::max_gap(&times);
    let gaps = rows
        .windows(2)
        .filter_map(|pair| {
            let [(a, prev), (b, next)] = pair else {
                unreachable!()
            };
            (b > a && (b - a > limit || *next != prev + 1))
                .then_some([*a as f64 / 1e6, *b as f64 / 1e6])
        })
        .collect();
    let source_rows: Vec<_> = rows.iter().map(|r| r.1).collect();
    let timestamps = source_rows
        .iter()
        .map(|&row| times[row - start].and(clock[row]).map(Stamp::isoformat))
        .collect();
    let mut side = Side {
        path: flight.path.clone(),
        aircraft: flight.aircraft.clone(),
        digest: flight.digest.clone(),
        flight_id: flight.id.clone(),
        interval: interval.clone(),
        start_seconds: candidate.start_seconds,
        end_seconds: candidate.end_seconds,
        start_source_row: start,
        end_source_row: end,
        anchor_row: window.row,
        anchor_seconds: anchor_time as f64 / 1e6,
        window: highlight,
        target: primary.channel_id,
        contributors: vec![],
        channels: vec![],
        missing: vec![],
        x: rows.iter().map(|r| r.0 as f64 / 1e6).collect(),
        timestamps,
        source_rows,
        gaps,
        series: vec![],
    };
    let required = if primary.contributors.is_empty() {
        vec![primary.label.as_str()]
    } else {
        primary.contributors.iter().map(String::as_str).collect()
    };
    let mut weakest = f64::INFINITY;
    let mut highest = f64::NEG_INFINITY;
    // Related labels come from the same flight's role/device mapping only.
    for name in required
        .iter()
        .copied()
        .chain(primary.related.iter().map(String::as_str))
    {
        let mandatory = required.contains(&name);
        let Some(source) = observations
            .iter()
            .find(|o| o.label == name && o.contributors.is_empty())
        else {
            if mandatory {
                return Err(STALE.into());
            }
            side.missing.push(name.to_owned());
            continue;
        };
        let id = source.channel_id;
        if side.channels.iter().any(|c| c.id == id) {
            continue;
        }
        let channel = recording
            .channels
            .get(id)
            .and_then(Option::as_ref)
            .filter(|c| {
                c.info.label == source.label
                    && c.info.unit.as_deref().unwrap_or_default() == source.original_unit
            })
            .ok_or(STALE)?;
        if mandatory {
            let value = signals::convert(&source.original_unit, channel.values[window.row]);
            if !value.is_finite() {
                return Err(STALE.into());
            }
            if !primary.contributors.is_empty() {
                side.contributors.push(id);
                if side.contributors.len() == 1
                    || (primary.role == Role::WeakestCell && value < weakest)
                {
                    side.target = id;
                }
            }
            weakest = weakest.min(value);
            highest = highest.max(value);
        }
        let values: Vec<_> = side
            .source_rows
            .iter()
            .map(|&row| {
                let value = channel.values[row];
                (times[row - start].is_some() && value.is_finite()).then_some(value)
            })
            .collect();
        if !mandatory && values.iter().all(Option::is_none) {
            side.missing.push(name.to_owned());
            continue;
        }
        let mut info = channel.info.clone();
        info.label = labels[id].clone();
        side.channels.push(info);
        side.series.push(SeriesData {
            channel_id: id,
            values,
        });
    }
    let observed = match primary.role {
        Role::CellSpread | Role::RailDifference => {
            super::super::signals::voltage_difference(highest, weakest)
        }
        _ => weakest,
    };
    let expected = match anchor {
        Anchor::Raw => primary.absolute_raw,
        Anchor::Sustained => primary.absolute_sustained,
    }
    .unwrap_or(window.value);
    // A cached summary may have crossed a JSON round trip. Allow a few
    // floating-point ulps, never a different recorded value.
    if (observed - expected).abs() > 8. * f64::EPSILON * expected.abs().max(1.) {
        return Err(STALE.into());
    }
    Ok(side)
}
