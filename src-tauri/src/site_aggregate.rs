// Reception aggregation adapted from SloppyLogExplorer's reception.py,
// heatmap_cubes.py, history_cells.py and history_sources.py at
// ba1659f4bf4568e3ec1cee118451005618ed55dc, GPL-3.0-or-later.

mod fixes;
mod geometry;

use std::collections::{BTreeMap, BTreeSet};

use chrono::NaiveDate;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::site_data::{channel_aliases, SiteData};
use crate::site_index::{load_recording, IndexRecord, Site};
use crate::telemetry::header_unit;

use fixes::{site_fixes, Fix};
use geometry::{
    ground_key, local_distance, lon_lat, neighborhood, percentile, site_bounds, valid_coordinates,
    wrap_longitude, CubeKey, GroundKey, ViewportPoint, VIEWPORT_RADIUS_M,
};

const HISTORY_EDGES: [u32; 2] = [2, 5];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CombinedQuery {
    pub date_from: String,
    pub date_to: String,
    pub channel: String,
    pub edge: u32,
    pub reference: Option<String>,
    pub mode: Option<String>,
    pub bounds: Option<[f64; 2]>,
    pub height_source: Option<String>,
}

#[derive(Clone, Copy)]
enum HeightSource {
    Gps,
    Altitude,
}

impl HeightSource {
    fn parse(source: &str) -> Result<Self, String> {
        match source {
            "gps" => Ok(Self::Gps),
            "altitude" => Ok(Self::Altitude),
            _ => Err("Choose GPS altitude or barometric altitude.".into()),
        }
    }
}

#[derive(Clone, Copy)]
enum Normalization {
    Ratio(Option<[f64; 2]>),
    Difference,
    DbPower { reference_db_offset: f64 },
}

fn normalization(query: &CombinedQuery) -> Result<Option<Normalization>, String> {
    if query.reference.as_deref() == Some(query.channel.as_str()) {
        return Err("Choose a different reference channel.".into());
    }
    match (query.reference.as_deref(), query.mode.as_deref()) {
        (None, None) => Ok(None),
        (Some(_), Some("ratio")) => {
            let bounds = query
                .bounds
                .map(|[left, right]| {
                    if !left.is_finite() || !right.is_finite() {
                        return Err("Reference bounds must be finite numbers.");
                    }
                    Ok([left.min(right), left.max(right)])
                })
                .transpose()?;
            Ok(Some(Normalization::Ratio(bounds)))
        }
        (Some(_), Some("difference")) => Ok(Some(Normalization::Difference)),
        (Some(reference), Some("db_power")) => {
            if !matches!(
                telemetry_unit(&query.channel).to_ascii_lowercase().as_str(),
                "db" | "dbm"
            ) {
                return Err(
                    "Choose a source channel measured in dB or dBm for dB power correction.".into(),
                );
            }
            // Express the reference power relative to 1 mW in either input unit.
            let reference_db_offset = match telemetry_unit(reference) {
                "mW" => 0.0,
                "W" => 30.0,
                _ => {
                    return Err(
                        "Choose a power reference measured in mW or W for dB power correction."
                            .into(),
                    )
                }
            };
            Ok(Some(Normalization::DbPower {
                reference_db_offset,
            }))
        }
        _ => Err("Choose both a reference channel and a normalization mode.".into()),
    }
}

fn check_cancelled(cancel: &dyn Fn() -> bool) -> Result<(), String> {
    if cancel() {
        return Err("Site query was cancelled.".into());
    }
    Ok(())
}

fn validate_edge(edge: u32) -> Result<f64, String> {
    if HISTORY_EDGES.contains(&edge) {
        return Ok(f64::from(edge));
    }
    Err("Choose a 2 m or 5 m grid.".into())
}

fn validate_dates(from: &str, to: &str) -> Result<(), String> {
    for date in [from, to] {
        if !date.is_empty()
            && !NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .is_ok_and(|parsed| parsed.format("%Y-%m-%d").to_string() == date)
        {
            return Err("Use YYYY-MM-DD dates for the heatmap.".into());
        }
    }
    if !from.is_empty() && !to.is_empty() && from > to {
        return Err("The start date must be on or before the end date.".into());
    }
    Ok(())
}

fn channel_groups<'a>(names: impl IntoIterator<Item = &'a str>) -> BTreeMap<&'a str, Vec<usize>> {
    let names = names.into_iter().collect::<Vec<_>>();
    let aliases = channel_aliases(names.iter().copied());
    let mut groups = BTreeMap::<&str, Vec<usize>>::new();
    for (index, name) in names.into_iter().enumerate() {
        let group = aliases.get(name).copied().unwrap_or(name);
        groups.entry(group).or_default().push(index);
    }
    groups
}

fn reception_channel(name: &str) -> bool {
    let name = name.to_lowercase();
    let word = |character: char| character == '_' || character.is_alphanumeric();
    let matches = name.split(|character| !word(character)).any(|token| {
        let radio = token
            .strip_prefix("rx")
            .or_else(|| token.strip_prefix("tx"))
            .unwrap_or(token);
        radio == "vfr"
            || radio
                .strip_prefix("rssi")
                .is_some_and(|suffix| suffix.bytes().all(|byte| byte.is_ascii_digit()))
            || matches!(
                token,
                "1rss"
                    | "2rss"
                    | "rqly"
                    | "tqly"
                    | "rsnr"
                    | "tsnr"
                    | "rrss"
                    | "trss"
                    | "lq"
                    | "snr"
            )
    });
    matches
        || [
            "link quality",
            "signal strength",
            "spektrum a fades",
            "spektrum b fades",
            "spektrum l fades",
            "spektrum r fades",
            "spektrum frame losses",
            "spektrum holds",
        ]
        .iter()
        .any(|phrase| {
            name.match_indices(phrase).any(|(start, matching)| {
                !name[..start].chars().next_back().is_some_and(word)
                    && !name[start + matching.len()..]
                        .chars()
                        .next()
                        .is_some_and(word)
            })
        })
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_unstable_by(f64::total_cmp);
    let middle = values.len() / 2;
    if values.len() % 2 == 1 {
        values[middle]
    } else {
        values[middle - 1].midpoint(values[middle])
    }
}

fn row_value(data: &SiteData, columns: &[usize], row: usize, scratch: &mut Vec<f64>) -> f64 {
    scratch.clear();
    scratch.extend(columns.iter().filter_map(|&index| {
        data.channels[index]
            .1
            .get(row)
            .copied()
            .filter(|value| value.is_finite())
    }));
    if scratch.is_empty() {
        f64::NAN
    } else {
        median(scratch)
    }
}

#[derive(Default)]
struct NormalizationStats {
    invalid: usize,
    clamped: usize,
    observed: Option<[f64; 2]>,
}

fn paired_values(
    data: &SiteData,
    fixes: &[Fix],
    columns: &[usize],
    reference_columns: &[usize],
    mode: Option<Normalization>,
    stats: &mut NormalizationStats,
    cancel: &dyn Fn() -> bool,
) -> Result<Vec<f64>, String> {
    let mut scratch = Vec::with_capacity(columns.len().max(reference_columns.len()));
    let mut values = Vec::with_capacity(fixes.len());
    let mut references = Vec::new();
    if mode.is_some() {
        references.reserve(fixes.len());
    }
    for (index, fix) in fixes.iter().enumerate() {
        if index % 4096 == 0 {
            check_cancelled(cancel)?;
        }
        values.push(row_value(data, columns, fix.row, &mut scratch));
        if mode.is_some() {
            references.push(row_value(data, reference_columns, fix.row, &mut scratch));
        }
    }
    let Some(mode) = mode else {
        return Ok(values);
    };
    let lowest_positive = if matches!(mode, Normalization::DbPower { .. }) {
        references
            .iter()
            .copied()
            .filter(|&value| value > 0.0)
            .fold(f64::NAN, f64::min)
    } else {
        f64::NAN
    };
    for (index, (value, reference)) in values.iter_mut().zip(references).enumerate() {
        if index % 4096 == 0 {
            check_cancelled(cancel)?;
        }
        if !value.is_finite() {
            continue;
        }
        if reference.is_finite() {
            let [min, max] = stats.observed.get_or_insert([reference, reference]);
            *min = min.min(reference);
            *max = max.max(reference);
        }
        *value = match mode {
            Normalization::Ratio(bounds) => {
                let denominator = if let Some([min, max]) = bounds {
                    let clamped = reference.clamp(min, max);
                    stats.clamped += usize::from(reference.is_finite() && reference != clamped);
                    clamped
                } else {
                    reference
                };
                *value / denominator
            }
            Normalization::Difference => *value - reference,
            Normalization::DbPower {
                reference_db_offset,
            } => {
                let power = if reference == 0.0 {
                    lowest_positive
                } else {
                    reference
                };
                *value - (10.0 * power.log10() + reference_db_offset)
            }
        };
        stats.invalid += usize::from(!value.is_finite());
    }
    Ok(values)
}

#[derive(Default, Serialize)]
struct SourceCoverage {
    recordings: usize,
    readings: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct HeightCoverage {
    eligible_recordings: usize,
    eligible_readings: usize,
    gps: SourceCoverage,
    altitude: SourceCoverage,
}

impl HeightCoverage {
    fn merge(&mut self, other: Self) {
        self.eligible_recordings += other.eligible_recordings;
        self.eligible_readings += other.eligible_readings;
        self.gps.recordings += other.gps.recordings;
        self.gps.readings += other.gps.readings;
        self.altitude.recordings += other.altitude.recordings;
        self.altitude.readings += other.altitude.readings;
    }
}

type Bins<K> = BTreeMap<K, Vec<f64>>;
type GroundRow = (i64, i64, f64, usize);
type CubeRow = (i64, i64, i64, f64, usize);
type HistoryGrids = BTreeMap<u32, BTreeMap<String, Vec<GroundRow>>>;

fn bin_cubes(
    data: &SiteData,
    fixes: &[Fix],
    values: &[f64],
    origin: [f64; 2],
    edge: f64,
    source: HeightSource,
    cancel: &dyn Fn() -> bool,
) -> Result<(Bins<CubeKey>, HeightCoverage), String> {
    let mut bins = Bins::new();
    let mut coverage = HeightCoverage::default();
    for (index, (fix, value)) in fixes.iter().zip(values).enumerate() {
        if index % 4096 == 0 {
            check_cancelled(cancel)?;
        }
        if !value.is_finite() {
            continue;
        }
        let height = |column: &[Option<f64>]| {
            column
                .get(fix.row)
                .copied()
                .flatten()
                .filter(|height| height.is_finite())
        };
        let gps = height(&data.gps_alt_m);
        let altitude = height(&data.baro_alt_m);
        coverage.eligible_readings += 1;
        coverage.gps.readings += usize::from(gps.is_some());
        coverage.altitude.readings += usize::from(altitude.is_some());
        let selected = match source {
            HeightSource::Gps => gps,
            HeightSource::Altitude => altitude,
        };
        if let Some(height) = selected {
            let [x, y] = ground_key(fix.position, origin, edge);
            let z = (height.max(0.0) / edge).floor() as i64;
            bins.entry([x, y, z]).or_default().push(*value);
        }
    }
    coverage.eligible_recordings = usize::from(coverage.eligible_readings > 0);
    coverage.gps.recordings = usize::from(coverage.gps.readings > 0);
    coverage.altitude.recordings = usize::from(coverage.altitude.readings > 0);
    Ok((bins, coverage))
}

#[derive(Default)]
struct FlightValues {
    medians: Vec<f64>,
    samples: usize,
}

impl FlightValues {
    fn push(&mut self, mut values: Vec<f64>) {
        self.samples += values.len();
        self.medians.push(median(&mut values));
    }

    fn aggregate(mut self) -> (f64, usize, usize) {
        (median(&mut self.medians), self.samples, self.medians.len())
    }
}

#[derive(Default)]
struct CombinedCounts {
    logs_considered: usize,
    logs_used: usize,
    date_inferred_count: usize,
    missing_channel_count: usize,
    missing_reference_count: usize,
    off_site_sample_count: usize,
    error_count: usize,
}

pub(crate) fn combined(
    site: &Site,
    query: &CombinedQuery,
    cancel: &(dyn Fn() -> bool + Sync),
) -> Result<Value, String> {
    let edge = validate_edge(query.edge)?;
    validate_dates(&query.date_from, &query.date_to)?;
    if !valid_coordinates(site.center) {
        return Err("The site needs a valid latitude and longitude.".into());
    }
    let mut query = query.clone();
    query.channel = site.combined_channel(&query.channel).to_owned();
    if let Some(reference) = &mut query.reference {
        *reference = site.combined_channel(reference).to_owned();
    }
    let mode = normalization(&query)?;
    let source = query
        .height_source
        .as_deref()
        .map(HeightSource::parse)
        .transpose()?;
    let mut ground = BTreeMap::<GroundKey, FlightValues>::new();
    let mut cubes = BTreeMap::<CubeKey, FlightValues>::new();
    let mut coverage = HeightCoverage::default();
    let mut counts = CombinedCounts::default();
    let mut stats = NormalizationStats::default();

    let indexed = |record: &IndexRecord, channel: &str| {
        record
            .channels
            .iter()
            .any(|name| site.combined_channel(name) == channel)
    };
    let mut eligible = Vec::new();
    for record in site.records.iter().filter(|record| {
        (query.date_from.is_empty() || record.date >= query.date_from)
            && (query.date_to.is_empty() || record.date <= query.date_to)
    }) {
        check_cancelled(cancel)?;
        counts.logs_considered += 1;
        counts.date_inferred_count += usize::from(record.inferred);
        if !indexed(record, &query.channel) {
            counts.missing_channel_count += 1;
            continue;
        }
        eligible.push(record);
    }

    let mut remaining = eligible.as_slice();
    while !remaining.is_empty() {
        let len =
            crate::recording_batch::batch_len(remaining.iter().map(|record| record.input_bytes()));
        let (batch, rest) = remaining.split_at(len);
        remaining = rest;
        // Keep each result paired with its indexed channels, in site order.
        let loaded = batch
            .par_iter()
            .map(|record| check_cancelled(cancel).map(|_| load_recording(record)))
            .collect::<Vec<_>>();
        for (record, result) in batch.iter().zip(loaded) {
            check_cancelled(cancel)?;
            let data = match result? {
                Ok(data) => data,
                Err(_) => {
                    counts.error_count += 1;
                    continue;
                }
            };
            let columns_for = |channel| {
                data.channels
                    .iter()
                    .enumerate()
                    .filter_map(|(index, (name, _))| {
                        (site.combined_channel(name) == channel).then_some(index)
                    })
                    .collect::<Vec<_>>()
            };
            let columns = columns_for(query.channel.as_str());
            if columns.is_empty() || data.gps.is_empty() {
                counts.missing_channel_count += 1;
                continue;
            }
            let reference_columns = query
                .reference
                .as_deref()
                .map(columns_for)
                .unwrap_or_default();
            if query
                .reference
                .as_deref()
                .is_some_and(|name| !indexed(record, name) || reference_columns.is_empty())
            {
                counts.missing_reference_count += 1;
                continue;
            }
            let (fixes, off_site) = site_fixes(&data, site.center, cancel)?;
            counts.off_site_sample_count += off_site;
            let paired = paired_values(
                &data,
                &fixes,
                &columns,
                &reference_columns,
                mode,
                &mut stats,
                cancel,
            )?;
            if let Some(source) = source {
                let (binned, record_coverage) =
                    bin_cubes(&data, &fixes, &paired, site.center, edge, source, cancel)?;
                for (key, values) in binned {
                    cubes.entry(key).or_default().push(values);
                }
                coverage.merge(record_coverage);
            } else {
                let mut binned = Bins::<GroundKey>::new();
                for (index, (fix, value)) in fixes.iter().zip(paired).enumerate() {
                    if index % 4096 == 0 {
                        check_cancelled(cancel)?;
                    }
                    if value.is_finite() {
                        binned
                            .entry(ground_key(fix.position, site.center, edge))
                            .or_default()
                            .push(value);
                    }
                }
                counts.logs_used += usize::from(!binned.is_empty());
                for (key, values) in binned {
                    ground.entry(key).or_default().push(values);
                }
            }
        }
    }
    check_cancelled(cancel)?;

    if source.is_some() {
        let status = if cubes.is_empty() { "empty" } else { "ok" };
        let cubes = cubes
            .into_iter()
            .map(|([x, y, z], values)| {
                let (value, samples, flights) = values.aggregate();
                (x, y, z, value, samples, flights)
            })
            .collect::<Vec<_>>();
        return Ok(json!({
            "status": status,
            "origin": [site.center[1], site.center[0]],
            "cell_size_m": edge,
            "cubes": cubes,
            "coverage": coverage,
            "error_count": counts.error_count,
        }));
    }
    Ok(ground_payload(
        site.center,
        &query,
        edge,
        mode,
        counts,
        stats,
        ground,
    ))
}

#[derive(Serialize)]
struct CombinedCell {
    latitude: f64,
    longitude: f64,
    polygon: [[f64; 2]; 5],
    value: f64,
    sample_count: usize,
    flight_count: usize,
}

fn ground_payload(
    center: [f64; 2],
    query: &CombinedQuery,
    edge: f64,
    mode: Option<Normalization>,
    counts: CombinedCounts,
    stats: NormalizationStats,
    ground: BTreeMap<GroundKey, FlightValues>,
) -> Value {
    let mut cells = Vec::with_capacity(ground.len());
    let mut points = Vec::with_capacity(ground.len());
    let half = edge / 2.0;
    for ([x, y], data) in ground {
        let position = [x as f64 * edge, y as f64 * edge];
        let [longitude, latitude] = lon_lat(position, center);
        let [east, north] = position;
        let polygon = [
            [east - half, north - half],
            [east + half, north - half],
            [east + half, north + half],
            [east - half, north + half],
            [east - half, north - half],
        ]
        .map(|corner| lon_lat(corner, center));
        let (value, samples, flights) = data.aggregate();
        cells.push(CombinedCell {
            latitude,
            longitude,
            polygon,
            value,
            sample_count: samples,
            flight_count: flights,
        });
        points.push(ViewportPoint {
            position,
            samples,
            flights,
        });
    }
    let mut values = cells.iter().map(|cell| cell.value).collect::<Vec<_>>();
    values.sort_unstable_by(f64::total_cmp);
    let color_range = color_range(&values);
    let bounds = if let Some(Normalization::Ratio(bounds)) = mode {
        bounds.or(stats.observed)
    } else {
        None
    };
    let mut payload = json!({
        "status": if cells.is_empty() { "empty" } else { "ok" },
        "message": if cells.is_empty() { "No valid GPS and telemetry samples matched the selected filters." } else { "" },
        "telemetry_column": query.channel,
        "telemetry_label": normalization_label(&query.channel, query.reference.as_deref(), mode, bounds),
        "telemetry_unit": normalized_unit(&query.channel, query.reference.as_deref(), mode),
        "reference_column": query.reference,
        "normalization_mode": query.mode,
        "reference_auto_range": matches!(mode, Some(Normalization::Ratio(None))),
        "reference_observed_min": stats.observed.map(|bounds| bounds[0]),
        "reference_observed_max": stats.observed.map(|bounds| bounds[1]),
        "reference_range_min": bounds.map(|bounds| bounds[0]),
        "reference_range_max": bounds.map(|bounds| bounds[1]),
        "cells": cells,
        "auto_color_range": color_range,
        "value_min": values.first(),
        "value_max": values.last(),
        "cell_size_m": edge,
        "logs_considered": counts.logs_considered,
        "logs_used": counts.logs_used,
        "date_inferred_count": counts.date_inferred_count,
        "missing_channel_count": counts.missing_channel_count,
        "missing_reference_count": counts.missing_reference_count,
        "invalid_reference_sample_count": stats.invalid,
        "clamped_reference_sample_count": stats.clamped,
        "error_count": counts.error_count,
        "off_site_sample_count": counts.off_site_sample_count,
    });
    if let Some(focus) = neighborhood(&points) {
        let [longitude, latitude] = lon_lat(focus.center, center);
        let samples = focus
            .points
            .iter()
            .map(|point| point.samples)
            .sum::<usize>();
        let squared = focus
            .points
            .iter()
            .map(|point| {
                point.samples as f64 * local_distance(point.position, focus.center).powi(2)
            })
            .sum::<f64>();
        payload["viewport_focus"] = json!({
            "latitude": latitude,
            "longitude": wrap_longitude(longitude),
            "radius_m": VIEWPORT_RADIUS_M,
            "cell_count": focus.points.len(),
            "sample_count": samples,
            "flight_count": focus.points.iter().map(|point| point.flights).sum::<usize>(),
            "rms_distance_m": (squared / samples as f64).sqrt(),
        });
    }
    payload
}

fn color_range(sorted: &[f64]) -> [f64; 2] {
    if sorted.is_empty() {
        return [0.0, 1.0];
    }
    let low = percentile(sorted, 0.05).floor();
    let high = percentile(sorted, 0.95).ceil();
    if low == high {
        [low - 1.0, high + 1.0]
    } else {
        [low, high]
    }
}

fn normalization_label(
    source: &str,
    reference: Option<&str>,
    mode: Option<Normalization>,
    bounds: Option<[f64; 2]>,
) -> String {
    match (reference, mode, bounds) {
        (Some(reference), Some(Normalization::Ratio(_)), Some([min, max])) => {
            format!("{source} ÷ clamp({reference}, {min}, {max})")
        }
        (Some(reference), Some(Normalization::Ratio(_)), None) => format!("{source} ÷ {reference}"),
        (Some(reference), Some(Normalization::Difference), _) => format!("{source} − {reference}"),
        (Some(reference), Some(Normalization::DbPower { .. }), _) => {
            if telemetry_unit(source).eq_ignore_ascii_case("dBm") {
                format!("{source} − {reference} converted to dBm (gain in dB)")
            } else {
                format!("{source} − 10·log10({reference} / 1 mW)")
            }
        }
        _ => source.to_owned(),
    }
}

fn telemetry_unit(name: &str) -> &str {
    header_unit(name).unwrap_or_default()
}

fn normalized_unit<'a>(
    source: &'a str,
    reference: Option<&str>,
    mode: Option<Normalization>,
) -> &'a str {
    let unit = telemetry_unit(source);
    match mode {
        None => unit,
        Some(Normalization::Difference)
            if reference.is_some_and(|name| telemetry_unit(name) == unit) =>
        {
            unit
        }
        Some(Normalization::DbPower { .. }) => "dB",
        _ => "",
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryRecording<'a, T> {
    id: usize,
    date: &'a str,
    model: &'a str,
    inferred: bool,
    date_source: &'a str,
    #[serde(flatten)]
    data: T,
}

#[derive(Serialize)]
struct Surface {
    grids: HistoryGrids,
}

#[derive(Serialize)]
struct Volume {
    cubes: Vec<CubeRow>,
    coverage: HeightCoverage,
}

fn record_surface(
    data: &SiteData,
    site: &Site,
    cancel: &dyn Fn() -> bool,
) -> Result<Option<Surface>, String> {
    let channels = channel_groups(data.channels.iter().map(|(name, _)| name.as_str()));
    if !channels.keys().any(|name| reception_channel(name)) {
        return Ok(None);
    }
    let (fixes, _) = site_fixes(data, site.center, cancel)?;
    if fixes.is_empty() {
        return Ok(None);
    }
    let keys = HISTORY_EDGES.map(|edge| {
        fixes
            .iter()
            .map(|fix| ground_key(fix.position, site.origin, f64::from(edge)))
            .collect::<Vec<_>>()
    });
    let mut grids = HistoryGrids::new();
    for (name, columns) in channels
        .into_iter()
        .filter(|(name, _)| reception_channel(name))
    {
        let values = paired_values(
            data,
            &fixes,
            &columns,
            &[],
            None,
            &mut NormalizationStats::default(),
            cancel,
        )?;
        if !values.iter().any(|value| value.is_finite()) {
            continue;
        }
        for (edge, keys) in HISTORY_EDGES.into_iter().zip(&keys) {
            let mut binned = Bins::new();
            for (index, (key, &value)) in keys.iter().zip(&values).enumerate() {
                if index % 4096 == 0 {
                    check_cancelled(cancel)?;
                }
                if value.is_finite() {
                    binned.entry(*key).or_default().push(value);
                }
            }
            let observations = binned
                .into_iter()
                .map(|([x, y], mut values)| (x, y, median(&mut values), values.len()))
                .collect();
            grids
                .entry(edge)
                .or_default()
                .insert(name.to_owned(), observations);
        }
    }
    Ok((!grids.is_empty()).then_some(Surface { grids }))
}

fn record_volume(
    data: &SiteData,
    site: &Site,
    channel: &str,
    edge: f64,
    source: HeightSource,
    cancel: &dyn Fn() -> bool,
) -> Result<Option<Volume>, String> {
    if !reception_channel(channel) {
        return Ok(None);
    }
    let groups = channel_groups(data.channels.iter().map(|(name, _)| name.as_str()));
    let Some(columns) = groups.get(channel) else {
        return Ok(None);
    };
    let (fixes, _) = site_fixes(data, site.center, cancel)?;
    let values = paired_values(
        data,
        &fixes,
        columns,
        &[],
        None,
        &mut NormalizationStats::default(),
        cancel,
    )?;
    let (bins, coverage) = bin_cubes(data, &fixes, &values, site.origin, edge, source, cancel)?;
    if coverage.eligible_readings == 0 {
        return Ok(None);
    }
    let cubes = bins
        .into_iter()
        .map(|([x, y, z], mut values)| (x, y, z, median(&mut values), values.len()))
        .collect();
    Ok(Some(Volume { cubes, coverage }))
}

type HistoryCounts = BTreeMap<String, usize>;

fn history_recordings<'a, T>(
    records: impl IntoIterator<Item = &'a IndexRecord>,
    cancel: &dyn Fn() -> bool,
    summarize: impl Fn(&SiteData) -> Result<Option<T>, String>,
) -> Result<(Vec<HistoryRecording<'a, T>>, HistoryCounts), String> {
    let mut logs = Vec::new();
    let mut counts = HistoryCounts::new();
    for record in records {
        check_cancelled(cancel)?;
        let status = match load_recording(record) {
            Ok(data) => match summarize(&data)? {
                Some(data) => {
                    logs.push(HistoryRecording {
                        id: record.id,
                        date: &record.date,
                        model: &record.model,
                        inferred: record.inferred,
                        date_source: &record.date_source,
                        data,
                    });
                    "included".to_owned()
                }
                None => "no_paired_reception".to_owned(),
            },

            Err(_) => "read_error".to_owned(),
        };
        *counts.entry(status).or_default() += 1;
    }
    check_cancelled(cancel)?;
    logs.sort_by(|left, right| {
        (left.date, left.model, left.id).cmp(&(right.date, right.model, right.id))
    });
    Ok((logs, counts))
}

fn history_bounds(logs: &[HistoryRecording<'_, Surface>]) -> Option<[f64; 4]> {
    let mut points = BTreeMap::<GroundKey, ViewportPoint>::new();
    for log in logs {
        let Some(layers) = log.data.grids.get(&5) else {
            continue;
        };
        // Count a GPS fix once even when several radio readings accompany it.
        let mut per_recording = BTreeMap::<GroundKey, usize>::new();
        for &(x, y, _, count) in layers.values().flatten() {
            let samples = per_recording.entry([x, y]).or_default();
            *samples = (*samples).max(count);
        }
        for (key, count) in per_recording {
            let point = points.entry(key).or_insert_with(|| ViewportPoint {
                position: key.map(|axis| axis as f64 * 5.0),
                samples: 0,
                flights: 0,
            });
            point.samples += count;
            point.flights += 1;
        }
    }
    site_bounds(&points.into_values().collect::<Vec<_>>())
}

pub(crate) fn history(site: &Site, cancel: &dyn Fn() -> bool) -> Result<Value, String> {
    let (logs, counts) = history_recordings(&site.records, cancel, |data| {
        record_surface(data, site, cancel)
    })?;
    let bounds = history_bounds(&logs);
    check_cancelled(cancel)?;
    Ok(json!({
        "logs": logs,
        "counts": counts,
        "siteBounds": bounds,
        "siteCenter": site.center,
        "gridOrigin": site.origin,
        "center": site.origin,
    }))
}

pub(crate) fn volume(
    site: &Site,
    ids: &[usize],
    channel: &str,
    edge: u32,
    height_source: &str,
    cancel: &dyn Fn() -> bool,
) -> Result<Value, String> {
    let edge = validate_edge(edge)?;
    let source = HeightSource::parse(height_source)?;
    let by_id = site
        .records
        .iter()
        .map(|record| (record.id, record))
        .collect::<BTreeMap<_, _>>();
    let selected = BTreeSet::from_iter(ids.iter().copied())
        .into_iter()
        .map(|id| {
            by_id
                .get(&id)
                .copied()
                .ok_or("A recording ID is invalid for this site snapshot.")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let (logs, counts) = history_recordings(selected, cancel, |data| {
        record_volume(data, site, channel, edge, source, cancel)
    })?;
    Ok(json!({ "logs": logs, "counts": counts }))
}

#[cfg(test)]
mod tests;
