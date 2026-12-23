// SPDX-License-Identifier: GPL-3.0-or-later
// Sparse row selection and local fix validation follow SloppyLogExplorer's reception.py at ba1659f.
use std::{collections::BTreeMap, io::Read};

use csv::{ReaderBuilder, StringRecord, Trim, WriterBuilder};

use crate::{gps, site_data::SiteData, telemetry};

use super::{check_cancel, geometry, source, Failure};

const STRIDE: usize = 20;
const PROBE_ROWS: usize = 200;
const HEADER_LOOKAHEAD: u64 = 64 * 1024;

pub(super) struct Sample {
    pub data: SiteData,
    pub channels: Vec<String>,
    pub probe_only: bool,
}

pub(super) fn text(
    reader: &mut dyn Read,
    drain: bool,
    force_full: bool,
    cancel: &dyn Fn() -> bool,
) -> Result<Sample, Failure> {
    let mut prefix = Vec::new();
    (&mut *reader)
        .take(HEADER_LOOKAHEAD)
        .read_to_end(&mut prefix)
        .map_err(|_| Failure::Io)?;
    let (delimiter, header) = telemetry::table_header(&prefix).map_err(|_| Failure::Malformed)?;
    let mut table = Rows::new(header);
    let full = force_full || table.hinted();
    let mut csv = ReaderBuilder::new()
        .delimiter(delimiter)
        .has_headers(false)
        .flexible(true)
        .trim(Trim::All)
        .from_reader(prefix.as_slice().chain(reader));
    let mut row = StringRecord::new();
    while csv.read_record(&mut row).map_err(csv_failure)? {
        check_cancel(cancel)?;
        if row.iter().any(|cell| !cell.is_empty()) {
            break;
        }
    }
    while full || table.count < PROBE_ROWS {
        check_cancel(cancel)?;
        if !csv.read_record(&mut row).map_err(csv_failure)? {
            break;
        }
        table.push(&row);
    }
    if drain {
        // Read the rest of a ZIP member so its decoder validates the complete payload.
        source::read_chunks(&mut csv.into_inner(), cancel, |_| {})?;
    }
    let probe_only = !full && table.count >= PROBE_ROWS;
    let mut sample = table.finish()?;
    sample.probe_only = probe_only;
    Ok(sample)
}

fn csv_failure(error: csv::Error) -> Failure {
    if error.is_io_error() {
        Failure::Io
    } else {
        Failure::Malformed
    }
}

type Row = (StringRecord, Option<[f64; 2]>);

#[derive(Default)]
struct FixRows {
    count: usize,
    first: Vec<(usize, Row)>,
    spaced: Vec<(usize, Row)>,
}

impl FixRows {
    fn save(&mut self, position: usize, row: &StringRecord, point: [f64; 2]) {
        if self.count < STRIDE {
            self.first.push((position, (row.clone(), Some(point))));
        }
        if self.count % STRIDE == 0 {
            self.spaced.push((position, (row.clone(), Some(point))));
        }
        self.count += 1;
    }

    fn samples(self) -> Vec<(usize, Row)> {
        if self.count <= STRIDE {
            self.first
        } else {
            self.spaced
        }
    }
}

pub(super) struct Rows {
    header: StringRecord,
    positions: Vec<usize>,
    text_gps: bool,
    count: usize,
    first: BTreeMap<usize, Row>,
    spaced: BTreeMap<usize, Row>,
    gps: FixRows,
    resolved: FixRows,
    labels: Vec<String>,
    unobserved: Vec<usize>,
    numeric: Vec<Option<String>>,
}

impl Rows {
    pub fn new(header: StringRecord) -> Self {
        let positions: Vec<_> = header
            .iter()
            .enumerate()
            .filter(|(_, name)| gps::is_position_field(&name.to_ascii_lowercase()))
            .map(|(index, _)| index)
            .collect();
        let text_gps = positions.iter().any(|&index| {
            let name = header.get(index).unwrap().to_ascii_lowercase();
            let base = name.split(['(', '[']).next().unwrap_or_default().trim();
            matches!(base, "gps" | "gps data")
                || name.contains("position")
                || name.contains("coord")
        });
        // Keep the source layout in sampled rows for the shared radio quality
        // checks. Only look for numeric evidence in actual sensor columns.
        let inputs = telemetry::radio_inputs(&header);
        let labels = telemetry::unique_labels(&telemetry::sensor_header(&header, &inputs));
        let unobserved = (0..labels.len())
            .filter(|&i| !labels[i].is_empty())
            .collect();
        let numeric = vec![None; header.len()];
        Self {
            header,
            labels,
            unobserved,
            positions,
            text_gps,
            numeric,
            count: 0,
            first: BTreeMap::new(),
            spaced: BTreeMap::new(),
            gps: FixRows::default(),
            resolved: FixRows::default(),
        }
    }

    fn hinted(&self) -> bool {
        self.text_gps || self.positions.len() >= 2
    }

    pub fn push(&mut self, row: &StringRecord) {
        self.unobserved.retain(|&i| {
            let field = row.get(i).unwrap_or_default();
            if field.parse::<f64>().is_ok_and(f64::is_finite) {
                self.numeric[i] = Some(field.to_owned());
                return false;
            }
            true
        });
        let coord = self.signature(row);
        let position = self.count;
        self.count += 1;
        if position < STRIDE {
            self.first.insert(position, (row.clone(), coord));
        }
        if position % STRIDE == 0 {
            self.spaced.insert(position, (row.clone(), coord));
        }
        if let Some(point) = coord {
            self.gps.save(position, row, point);
            if fully_resolved(point) {
                self.resolved.save(position, row, point);
            }
        }
    }

    fn signature(&self, row: &StringRecord) -> Option<[f64; 2]> {
        // Try a packed fix, then a joint pair from the position columns. A
        // telemetry field with no coordinate hint never advances fix cadence.
        let position_fields = || self.positions.iter().filter_map(|&index| row.get(index));
        let numbers = || position_fields().filter_map(|value| value.parse::<f64>().ok());
        if let Some(fix) = position_fields()
            .filter(|value| gps::possible_packed(value))
            .find_map(|value| gps::parse_packed(value, None))
        {
            return Some([fix.latitude, fix.longitude]);
        }
        for (index, latitude) in numbers().enumerate() {
            if !(-90.0..=90.0).contains(&latitude) {
                continue;
            }
            for (other, longitude) in numbers().enumerate() {
                if index != other
                    && (-180.0..=180.0).contains(&longitude)
                    && (latitude.abs() > 1e-9 || longitude.abs() > 1e-9)
                {
                    return Some([latitude, longitude]);
                }
            }
        }
        None
    }

    pub fn finish(self) -> Result<Sample, Failure> {
        let mut rows = if self.count <= STRIDE {
            self.first
        } else {
            self.spaced
        };
        if self.count > STRIDE {
            rows.extend(self.gps.samples());
        }
        let mut writer = WriterBuilder::new().flexible(true).from_writer(Vec::new());
        writer.write_record(&self.header).map_err(csv_failure)?;
        let has_resolved = self.resolved.count >= 2;
        if has_resolved {
            rows.extend(self.resolved.samples());
        }
        let labels = self.labels;
        let mut observed_in_sample = vec![false; labels.len()];
        for (row, point) in rows.values() {
            let partial = has_resolved && point.is_some_and(|point| !fully_resolved(point));
            let values = row
                .iter()
                .take(labels.len())
                .enumerate()
                .map(|(index, cell)| {
                    if partial && self.positions.contains(&index) {
                        return "";
                    }
                    if !labels[index].is_empty() {
                        observed_in_sample[index] |= cell.parse::<f64>().is_ok_and(f64::is_finite);
                    }
                    cell
                });
            writer.write_record(values).map_err(csv_failure)?;
        }
        let kept_channel = |name: &str| {
            let lower = name.to_ascii_lowercase();
            let base = lower.split(['(', '[']).next().unwrap_or_default().trim();
            let axis = [
                "lat",
                "latitude",
                "lon",
                "lng",
                "long",
                "longitude",
                "northing",
                "easting",
                "gpslat",
                "gpslon",
            ]
            .iter()
            .any(|token| {
                base.split(|c: char| !c.is_alphanumeric())
                    .any(|word| word == *token)
            });
            !(name.is_empty()
                || lower.starts_with("unnamed")
                || name.starts_with("__")
                || axis && gps::is_position_field(&lower)
                || matches!(base, "gps" | "gps data" | "gps position"))
        };
        // A channel can be populated only between sample rows. Preserve the
        // evidence without adding the row's GPS fix or changing its weight.
        let mut evidence = Vec::new();
        for (index, (label, value)) in labels.iter().zip(&self.numeric).enumerate() {
            if observed_in_sample[index] || !kept_channel(label) {
                evidence.push("");
                continue;
            }
            evidence.push(value.as_deref().unwrap_or_default());
        }
        let text = String::from_utf8(writer.into_inner().map_err(|_| Failure::Io)?)
            .map_err(|_| Failure::Malformed)?;
        let data = match SiteData::parse(&text) {
            Ok(data) => data,
            Err(_) if evidence.iter().any(|cell| !cell.is_empty()) => {
                let mut extra = WriterBuilder::new().from_writer(text.into_bytes());
                extra.write_record(evidence).map_err(csv_failure)?;
                let text = String::from_utf8(extra.into_inner().map_err(|_| Failure::Io)?)
                    .map_err(|_| Failure::Malformed)?;
                SiteData::parse(&text).map_err(|_| Failure::Malformed)?
            }
            Err(_) => return Err(Failure::Malformed),
        };
        let channels = labels
            .into_iter()
            .enumerate()
            .filter_map(|(index, label)| {
                let timeline = [
                    "time",
                    "date",
                    "timestamp",
                    "datetime",
                    "elapsed",
                    "seconds",
                ]
                .iter()
                .any(|header| label.eq_ignore_ascii_case(header));
                (kept_channel(&label)
                    && (data.channels.iter().any(|(channel, _)| channel == &label)
                        || self.numeric[index].is_some() && !timeline))
                    .then_some(label)
            })
            .collect();
        Ok(Sample {
            data,
            channels,
            probe_only: false,
        })
    }
}

pub(super) fn fully_resolved(point: [f64; 2]) -> bool {
    point[0].abs() > 1e-9 && point[1].abs() > 1e-9
}

pub(super) fn center(data: &SiteData) -> Option<[f64; 2]> {
    let mut fixes: Vec<_> = data.gps.iter().copied().flatten().collect();
    let resolved = fixes
        .iter()
        .filter(|&&point| fully_resolved(point))
        .take(2)
        .count()
        == 2;
    if resolved {
        fixes.retain(|&point| fully_resolved(point));
    }
    // Drop isolated GPS jumps before selecting the dominant site cloud, using
    // the same deliberately wide threshold as the shared reference track.
    while fixes.len() >= 3 {
        let plausible = |first, second| geometry::distance(first, second) <= 1_000_000.0;
        let mut filtered = Vec::with_capacity(fixes.len());
        for (index, &point) in fixes.iter().enumerate() {
            let keep = if index == 0 {
                plausible(point, fixes[1]) || !plausible(fixes[1], fixes[2])
            } else if index == fixes.len() - 1 {
                plausible(fixes[index - 1], point) || !plausible(fixes[index - 2], fixes[index - 1])
            } else {
                let (before, after) = (fixes[index - 1], fixes[index + 1]);
                plausible(before, point) || plausible(point, after) || !plausible(before, after)
            };
            if keep {
                filtered.push(point);
            }
        }
        if filtered.len() == fixes.len() {
            break;
        }
        fixes = filtered;
    }
    if fixes.len() < 2 {
        return None;
    }
    let longitude = fixes[0][1];
    let seed = [
        median(fixes.iter().map(|fix| fix[0]).collect()),
        wrap(median(
            fixes
                .iter()
                .map(|fix| longitude + wrap(fix[1] - longitude))
                .collect(),
        )),
    ];
    let local = |center| {
        fixes
            .iter()
            .copied()
            .filter(|&fix| geometry::distance(fix, center) <= 10_000.0 + 1e-6)
            .collect::<Vec<_>>()
    };
    let majority = |count| count >= 2 && count > fixes.len() / 2;
    let initial = local(seed);
    if !majority(initial.len()) {
        return None;
    }
    let refined = local(geometry::centroid(initial.into_iter()));
    majority(refined.len()).then(|| geometry::centroid(refined.into_iter()))
}

fn wrap(longitude: f64) -> f64 {
    (longitude + 180.0).rem_euclid(360.0) - 180.0
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_unstable_by(f64::total_cmp);
    let middle = values.len() / 2;
    (values[middle] + values[(values.len() - 1) / 2]) / 2.0
}
