mod quality;
pub(crate) mod time;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use chrono::{NaiveTime, Timelike};
use csv::{Reader, ReaderBuilder, StringRecord, Trim};
use serde::Serialize;

use crate::gps::{self, AltitudeSource, Fix, GpsReader};

pub(crate) use self::quality::{radio_inputs, sensor_header};
use self::quality::{RadioLayout, Reading};
use self::time::{parse_split_timestamp, parse_timestamp, Timestamp};

const NANOS_PER_SECOND: i128 = 1_000_000_000;
const NANOS_PER_DAY: i128 = 86_400 * NANOS_PER_SECOND;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AxisKind {
    ElapsedSeconds,
    SampleIndex,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct ChannelInfo {
    pub(crate) id: usize,
    pub(crate) label: String,
    pub(crate) unit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogInfo {
    pub(crate) log_id: String,
    pub(crate) file_name: String,
    pub(crate) sample_count: usize,
    pub(crate) axis_kind: AxisKind,
    pub(crate) channels: Vec<ChannelInfo>,
    pub(crate) recording: RecordingInterval,
}

#[derive(Clone, Debug, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IntervalTiming {
    pub(crate) start_source_row: usize,
    pub(crate) end_source_row: usize,
    pub(crate) start_seconds: Option<f64>,
    pub(crate) end_seconds: Option<f64>,
    pub(crate) start_timestamp: Option<String>,
    pub(crate) end_timestamp: Option<String>,
    pub(crate) duration_seconds: Option<f64>,
}

#[derive(Clone, Debug, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordingInterval {
    #[serde(flatten)]
    pub(crate) timing: IntervalTiming,
    pub(crate) has_gps: bool,
    pub(crate) excluded_rows: usize,
    pub(crate) metrics: Vec<ChannelExtrema>,
}

#[derive(Clone, Debug, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChannelExtrema {
    pub(crate) channel_id: usize,
    pub(crate) duplicate_header: bool,
    pub(crate) label: String,
    pub(crate) unit: Option<String>,
    pub(crate) min: Extremum,
    pub(crate) max: Extremum,
    pub(crate) average: Option<f64>,
}

#[derive(Clone, Copy, Debug, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Extremum {
    pub(crate) value: f64,
    pub(crate) source_row: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SeriesData {
    pub(crate) channel_id: usize,
    pub(crate) values: Vec<Option<f64>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlotData {
    pub(crate) x: Vec<f64>,
    pub(crate) clock_seconds: Vec<Option<f64>>,
    pub(crate) elapsed_seconds: Vec<Option<f64>>,
    pub(crate) source_rows: Vec<usize>,
    pub(crate) series: Vec<SeriesData>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SampleData {
    pub(crate) source_row: usize,
    pub(crate) has_exclusions: bool,
    pub(crate) x: f64,
    pub(crate) timestamp: Option<String>,
    pub(crate) values: Vec<Option<f64>>,
}

pub(crate) struct Channel {
    pub(crate) info: ChannelInfo,
    duplicate_header: bool,
    // Non-finite input and missing fields both use NaN internally. IPC exposes null.
    pub(crate) values: Vec<f64>,
}

pub(crate) struct Recording {
    axis_kind: AxisKind,
    timeline_kind: Option<TimelineKind>,
    rows_with_exclusions: Vec<usize>,
    pub(crate) x: Vec<f64>,
    pub(crate) timestamps: Vec<Option<String>>,
    pub(crate) clock_seconds: Vec<Option<f64>>,
    pub(crate) elapsed_seconds: Vec<Option<f64>>,
    pub(crate) channels: Vec<Option<Channel>>,
    pub(crate) gps_fixes: Vec<Option<Fix>>,
    pub(crate) map_altitude_source: Option<AltitudeSource>,
}

impl Recording {
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let bytes = read_recording_bytes(path)?;
        Self::parse(&decode_text(&bytes))
    }

    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        Self::parse_columns(text, |_| HashSet::new())
    }

    pub(crate) fn parse_sensors(text: &str) -> Result<Self, String> {
        Self::parse_columns(text, radio_inputs)
    }

    fn parse_columns(
        text: &str,
        skip: impl FnOnce(&StringRecord) -> HashSet<usize>,
    ) -> Result<Self, String> {
        let (header, mut reader) = open_table(text.as_bytes())?;
        let names: Vec<_> = header.iter().map(str::to_ascii_lowercase).collect();
        let mut layout = RadioLayout::new(&names);
        let skipped = skip(&header);
        let header = if skipped.is_empty() {
            header
        } else {
            sensor_header(&header, &skipped)
        };
        let labels = unique_labels(&header);
        let mut seen = HashSet::new();
        let duplicates: HashSet<_> = header.iter().filter(|name| !seen.insert(*name)).collect();
        let mut columns: Vec<_> = header
            .iter()
            .zip(labels)
            .enumerate()
            .map(|(id, (name, label))| InputColumn {
                reading: Reading::for_header(name),
                channel: Channel {
                    duplicate_header: duplicates.contains(name),
                    info: ChannelInfo {
                        id,
                        label,
                        unit: header_unit(name).map(str::to_owned),
                    },
                    values: Vec::new(),
                },
                time: TimeRole::from_header(name).map(|role| TimeField {
                    role,
                    cells: Vec::new(),
                }),
            })
            .collect();

        let mut rows_with_exclusions = Vec::new();
        let mut gps = GpsReader::new(&names);
        let mut gps_text_candidates = vec![false; header.len()];
        // Keep the original CSV width and IDs for row validation and source
        // jumps, but don't parse or allocate sample arrays for skipped fields.
        let mut sampled: Vec<_> = columns
            .iter_mut()
            .filter(|column| !column.channel.info.label.is_empty())
            .collect();
        let mut row_count = 0;
        let mut row = StringRecord::new();
        while reader.read_record(&mut row).map_err(csv_error)? {
            let unreliable = layout
                .as_mut()
                .map_or(0..0, |radio| radio.unreliable_columns(&row));
            let mut excluded = !unreliable.is_empty();
            gps.push(&row);
            for column in &mut sampled {
                let index = column.channel.info.id;
                let field = row.get(index).unwrap_or_default();
                let value = number(field).filter(|&value| {
                    let valid = !unreliable.contains(&index) && column.reading.accepts(value);
                    excluded |= !valid;
                    valid
                });
                if !gps_text_candidates[index] && column.time.is_none() && value.is_none() {
                    gps_text_candidates[index] = gps::possible_packed(field);
                }
                column.channel.values.push(value.unwrap_or(f64::NAN));
                if let Some(time) = &mut column.time {
                    time.cells.push(field.to_owned());
                }
            }
            if excluded {
                rows_with_exclusions.push(row_count);
            }
            row_count += 1;
        }
        if row_count == 0 {
            return Err("The telemetry header has no samples below it.".into());
        }

        if let Some(layout) = &layout {
            layout.check_reordering(&mut columns, &mut rows_with_exclusions);
        }
        let timeline = detect_timeline(&columns, row_count);
        let channels: Vec<_> = columns
            .into_iter()
            .map(|column| {
                let channel = column.channel;
                let is_timeline = timeline
                    .as_ref()
                    .is_some_and(|time| time.columns.contains(&channel.info.id));
                (!is_timeline && channel.values.iter().any(|value| value.is_finite()))
                    .then_some(channel)
            })
            .collect();
        let numbers: Vec<_> = channels
            .iter()
            .map(|channel| channel.as_ref().map(|channel| channel.values.as_slice()))
            .collect();
        let mut gps_track = gps.finish(&names, &numbers);
        if gps_track.fixes.iter().flatten().take(2).count() < 2 {
            let packed = if gps_text_candidates.iter().any(|&found| found) {
                let (_, mut gps_rows) = open_table(text.as_bytes())?;
                gps::packed_from_text(
                    &names,
                    &numbers,
                    &gps_text_candidates,
                    &mut gps_rows,
                    row_count,
                )
                .map_err(csv_error)?
            } else {
                None
            };
            if let Some(detected) = packed.or_else(|| gps::split_from_numeric(&names, &numbers)) {
                gps_track = detected;
            }
        }
        if channels.iter().all(Option::is_none) && gps_track.fixes.iter().all(Option::is_none) {
            return Err("The recording has no usable numeric telemetry channels.".into());
        }

        let axes = match timeline {
            Some(timeline) => timeline.axes(),
            None => TimeAxes {
                kind: AxisKind::SampleIndex,
                timeline_kind: None,
                x: sample_indices(row_count),
                timestamps: vec![None; row_count],
                clock: vec![None; row_count],
                elapsed: vec![None; row_count],
            },
        };
        Ok(Self {
            axis_kind: axes.kind,
            timeline_kind: axes.timeline_kind,
            rows_with_exclusions,
            x: axes.x,
            timestamps: axes.timestamps,
            clock_seconds: axes.clock,
            elapsed_seconds: axes.elapsed,
            channels,
            gps_fixes: gps_track.fixes,
            map_altitude_source: gps_track.altitude_source,
        })
    }

    pub(crate) fn info(&self, log_id: &str, file_name: &str) -> LogInfo {
        LogInfo {
            log_id: log_id.to_owned(),
            file_name: file_name.to_owned(),
            sample_count: self.x.len(),
            axis_kind: self.axis_kind,
            channels: self
                .channels
                .iter()
                .flatten()
                .map(|channel| channel.info.clone())
                .collect(),
            recording: self.whole_interval(),
        }
    }

    pub(crate) fn has_timeline(&self) -> bool {
        self.timeline_kind.is_some()
    }

    pub(crate) fn first_recorded_timestamp(&self) -> Option<(Timestamp, String)> {
        if !matches!(
            self.timeline_kind,
            Some(TimelineKind::Dated | TimelineKind::Date)
        ) {
            return None;
        }
        self.timestamps
            .iter()
            .find_map(|sample| self.calendar_timestamp(sample.as_deref()?))
    }

    fn calendar_timestamp(&self, sample: &str) -> Option<(Timestamp, String)> {
        let format = match self.timeline_kind? {
            TimelineKind::Dated => "%Y-%m-%dT%H:%M:%S%.f",
            TimelineKind::Date => "%Y-%m-%d",
            _ => return None,
        };
        let stamp = parse_timestamp(sample)?;
        let display = stamp.local.format(format).to_string();
        Some((stamp, display))
    }

    fn interval_timestamp(&self, row: usize) -> Option<String> {
        let sample = self.timestamps[row].as_deref()?;
        if self.timeline_kind == Some(TimelineKind::Clock) {
            return Some(sample.to_owned());
        }
        self.calendar_timestamp(sample).map(|(_, display)| display)
    }

    // The shared plot axis can be UTC, elapsed time or sample index. Preserve the
    // recorded local clock for the Library, including changes of UTC offset.
    pub(crate) fn clock_minutes(&self) -> Vec<Option<u16>> {
        let Some(kind @ (TimelineKind::Clock | TimelineKind::Dated)) = self.timeline_kind else {
            return Vec::new();
        };
        self.timestamps
            .iter()
            .map(|stamp| {
                let raw = stamp.as_deref()?;
                let time = match kind {
                    TimelineKind::Clock => parse_clock(raw)?,
                    _ => parse_timestamp(raw)?.local.time(),
                };
                Some((time.hour() * 60 + time.minute()) as u16)
            })
            .collect()
    }

    pub(crate) fn whole_interval(&self) -> RecordingInterval {
        // The channel ranges cover every sampled row. When a boundary row
        // lacks time, the displayed period uses the first/last available times.
        self.interval(0, self.x.len() - 1)
            .expect("a parsed recording has at least one sample")
    }

    pub(crate) fn timing(&self, start: usize, end: usize) -> Option<IntervalTiming> {
        if start > end {
            return None;
        }
        let elapsed = self.elapsed_seconds.get(start..=end)?;
        let first = elapsed.iter().position(Option::is_some).map(|i| start + i);
        let last = elapsed.iter().rposition(Option::is_some).map(|i| start + i);
        let seconds = |row: usize| {
            if self.timeline_kind == Some(TimelineKind::Date) {
                None
            } else {
                self.elapsed_seconds[row]
            }
        };
        let start_seconds = first.and_then(seconds);
        let end_seconds = last.and_then(seconds);
        Some(IntervalTiming {
            start_source_row: start,
            end_source_row: end,
            start_seconds,
            end_seconds,
            start_timestamp: first.and_then(|row| self.interval_timestamp(row)),
            end_timestamp: last.and_then(|row| self.interval_timestamp(row)),
            duration_seconds: start_seconds.zip(end_seconds).and_then(|(from, to)| {
                (to >= from && (first != last || start == end)).then_some(to - from)
            }),
        })
    }

    pub(crate) fn interval(&self, start: usize, end: usize) -> Option<RecordingInterval> {
        self.interval_where(start, end, |_| true)
    }

    pub(crate) fn interval_where(
        &self,
        start: usize,
        end: usize,
        include: impl Fn(usize) -> bool,
    ) -> Option<RecordingInterval> {
        let timing = self.timing(start, end)?;
        let mut excluded = self
            .rows_with_exclusions
            .partition_point(|&row| row < start);
        let mut excluded_rows = 0;
        let mut has_gps = false;
        for row in start..=end {
            let quality_gap = self.rows_with_exclusions.get(excluded) == Some(&row);
            excluded += usize::from(quality_gap);
            let included = include(row);
            excluded_rows += usize::from(quality_gap || !included);
            has_gps |= included && self.gps_fixes.get(row).is_some_and(Option::is_some);
        }
        Some(RecordingInterval {
            timing,
            has_gps,
            excluded_rows,
            metrics: self
                .channels
                .iter()
                .flatten()
                .filter_map(|channel| channel.extrema(start, end, &include))
                .collect(),
        })
    }

    pub(crate) fn plot(&self, channel_ids: &[usize]) -> Result<PlotData, String> {
        let series = self
            .selected_channels(channel_ids)?
            .into_iter()
            .map(|channel| SeriesData {
                channel_id: channel.info.id,
                values: channel.values.iter().copied().map(finite).collect(),
            })
            .collect();
        Ok(PlotData {
            x: self.x.clone(),
            clock_seconds: self.clock_seconds.clone(),
            elapsed_seconds: self.elapsed_seconds.clone(),
            source_rows: (0..self.x.len()).collect(),
            series,
        })
    }

    pub(crate) fn sample(
        &self,
        source_row: usize,
        channel_ids: &[usize],
    ) -> Result<SampleData, String> {
        let &x = self
            .x
            .get(source_row)
            .ok_or_else(|| format!("Sample row {source_row} is outside the recording."))?;
        let values = self
            .selected_channels(channel_ids)?
            .into_iter()
            .map(|channel| finite(channel.values[source_row]))
            .collect();
        Ok(SampleData {
            source_row,
            has_exclusions: self.rows_with_exclusions.binary_search(&source_row).is_ok(),
            x,
            timestamp: self.timestamps[source_row].clone(),
            values,
        })
    }

    fn selected_channels(&self, channel_ids: &[usize]) -> Result<Vec<&Channel>, String> {
        channel_ids
            .iter()
            .map(|&id| {
                self.channels
                    .get(id)
                    .and_then(Option::as_ref)
                    .ok_or_else(|| format!("Unknown numeric telemetry channel {id}."))
            })
            .collect()
    }
}

impl Channel {
    fn extrema(
        &self,
        start: usize,
        end: usize,
        include: impl Fn(usize) -> bool,
    ) -> Option<ChannelExtrema> {
        let values = &self.values[start..=end];
        let mut samples = values.iter().copied().enumerate().filter_map(|(i, value)| {
            finite(value)
                .filter(|_| include(start + i))
                .map(|value| Extremum {
                    value,
                    source_row: start + i,
                })
        });
        let mut min = samples.next()?;
        let mut max = min;
        let mut count = 1.0;
        let mut mean = min.value;
        for sample in samples {
            count += 1.0;
            mean = mean * ((count - 1.0) / count) + sample.value / count;
            if sample.value < min.value {
                min = sample;
            }
            if sample.value > max.value {
                max = sample;
            }
        }
        Some(ChannelExtrema {
            channel_id: self.info.id,
            duplicate_header: self.duplicate_header,
            label: self.info.label.clone(),
            unit: self.info.unit.clone(),
            min,
            max,
            average: finite(mean),
        })
    }
}

fn check_recording_path(path: &Path) -> Result<(), String> {
    let supported = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("csv") || extension.eq_ignore_ascii_case("log")
        });
    if !supported {
        return Err("Choose a .csv or text .log telemetry recording.".into());
    }
    Ok(())
}

pub(crate) fn read_recording_bytes(path: &Path) -> Result<Vec<u8>, String> {
    check_recording_path(path)?;
    fs::read(path).map_err(|error| format!("Could not read the telemetry text: {error}"))
}

/// A file still being copied must not grow past its batch reservation.
pub(crate) fn read_recording_snapshot(path: &Path, expected: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    check_recording_path(path)?;
    let limit = expected.saturating_add(1);
    let mut bytes = Vec::new();
    let capacity = usize::try_from(limit).map_err(|e| e.to_string())?;
    bytes
        .try_reserve_exact(capacity)
        .map_err(|e| e.to_string())?;
    fs::File::open(path)
        .and_then(|file| file.take(limit).read_to_end(&mut bytes))
        .map_err(|error| format!("Could not read the telemetry text: {error}"))?;
    if bytes.len() as u64 != expected {
        return Err("Recording changed during read. Refresh to retry.".into());
    }
    Ok(bytes)
}

pub(crate) fn decode_text(bytes: &[u8]) -> Cow<'_, str> {
    String::from_utf8_lossy(bytes)
}

fn csv_error(error: csv::Error) -> String {
    format!("Could not parse the telemetry table: {error}")
}

pub(crate) fn open_table(bytes: &[u8]) -> Result<(StringRecord, Reader<&[u8]>), String> {
    detect_table(bytes).map(|(_, header, reader)| (header, reader))
}

pub(crate) fn table_header(bytes: &[u8]) -> Result<(u8, StringRecord), String> {
    detect_table(bytes).map(|(delimiter, header, _)| (delimiter, header))
}

fn detect_table(bytes: &[u8]) -> Result<(u8, StringRecord, Reader<&[u8]>), String> {
    let mut best: Option<(u8, StringRecord, Reader<&[u8]>)> = None;
    for delimiter in [b',', b';', b'\t'] {
        let mut reader = ReaderBuilder::new()
            .delimiter(delimiter)
            .has_headers(false)
            .flexible(true)
            .trim(Trim::All)
            .from_reader(bytes);
        let mut header = StringRecord::new();
        while reader.read_record(&mut header).map_err(csv_error)? {
            if header.iter().any(|cell| !cell.is_empty()) {
                break;
            }
        }
        if header.iter().any(is_header_name)
            && best
                .as_ref()
                .is_none_or(|(_, other, _)| header.len() > other.len())
        {
            best = Some((delimiter, header, reader));
        }
    }
    best.ok_or_else(|| "The recording is empty or has no usable delimited telemetry header.".into())
}

fn is_header_name(value: &str) -> bool {
    value.chars().any(char::is_alphabetic)
        && value.parse::<f64>().is_err()
        && parse_dated(value).is_none()
}

pub(crate) fn unique_labels(header: &StringRecord) -> Vec<String> {
    let reserved: HashSet<_> = header.iter().collect();
    let mut used = HashSet::new();
    let mut next_suffix = HashMap::new();
    header
        .iter()
        .map(|name| {
            if name.is_empty() || used.insert(name.to_owned()) {
                return name.to_owned();
            }
            let suffix = next_suffix.entry(name).or_insert(1);
            loop {
                let label = format!("{name}.{suffix}");
                *suffix += 1;
                if !reserved.contains(label.as_str()) && used.insert(label.clone()) {
                    return label;
                }
            }
        })
        .collect()
}

pub(crate) fn suffix_base(name: &str) -> Option<&str> {
    let (base, suffix) = name.rsplit_once('.')?;
    (!base.is_empty()
        && !suffix.is_empty()
        && !suffix.starts_with('0')
        && suffix.bytes().all(|byte| byte.is_ascii_digit()))
    .then_some(base)
}

pub(crate) fn header_parts(header: &str) -> Option<(&str, &str)> {
    let header = header.trim_end();
    let header = suffix_base(header).unwrap_or(header).trim_end();
    let (name, unit) = header
        .strip_suffix(')')
        .and_then(|header| header.rsplit_once('('))
        .or_else(|| header.strip_suffix(']')?.rsplit_once('['))
        .or_else(|| {
            // Accept bare length units only on known height sensors.
            let (name, unit) = header.rsplit_once(char::is_whitespace)?;
            gps::AltitudeUnit::parse(unit)?;
            gps::height_sensor(name)?;
            Some((name, unit))
        })?;
    let unit = unit.trim();
    (!name.trim().is_empty() && !unit.is_empty()).then_some((name.trim(), unit))
}

pub(crate) fn header_unit(header: &str) -> Option<&str> {
    header_parts(header).map(|(_, unit)| unit)
}

fn finite(value: f64) -> Option<f64> {
    value.is_finite().then_some(value)
}

fn number(text: &str) -> Option<f64> {
    finite(text.parse().ok()?)
}

fn sample_indices(row_count: usize) -> Vec<f64> {
    (0..row_count).map(|row| row as f64).collect()
}

struct InputColumn {
    reading: Reading,
    channel: Channel,
    time: Option<TimeField>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TimeRole {
    Date,
    Time,
    Timestamp,
}

impl TimeRole {
    fn from_header(header: &str) -> Option<Self> {
        let name = header.to_ascii_lowercase();
        let has_word = |word| {
            name.split(|ch: char| !ch.is_ascii_alphanumeric())
                .any(|part| part == word)
        };
        if name.contains("datetime")
            || name.contains("timestamp")
            || (has_word("date") && has_word("time"))
        {
            Some(Self::Timestamp)
        } else if has_word("time") || has_word("elapsed") {
            Some(Self::Time)
        } else if has_word("date") {
            Some(Self::Date)
        } else {
            None
        }
    }
}

struct TimeField {
    role: TimeRole,
    cells: Vec<String>,
}

struct Timeline {
    columns: Vec<usize>,
    samples: Vec<Option<(i64, String)>>,
    kind: TimelineKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TimelineKind {
    Dated,
    Date,
    Clock,
    Elapsed,
}

struct TimeAxes {
    kind: AxisKind,
    timeline_kind: Option<TimelineKind>,
    x: Vec<f64>,
    timestamps: Vec<Option<String>>,
    clock: Vec<Option<f64>>,
    elapsed: Vec<Option<f64>>,
}

impl Timeline {
    fn axes(self) -> TimeAxes {
        let row_count = self.samples.len();
        let mut timestamps = Vec::with_capacity(row_count);
        let mut x = Vec::with_capacity(row_count);
        let mut clock = Vec::with_capacity(row_count);
        let mut elapsed_rows = Vec::with_capacity(row_count);
        let mut day_offset = 0;
        let mut previous_clock_value = None;
        let mut start = None;
        let mut last_x = 0.0;
        let mut nondecreasing = true;
        for sample in self.samples {
            let Some((nanos, timestamp)) = sample else {
                x.push(last_x);
                timestamps.push(None);
                clock.push(None);
                elapsed_rows.push(None);
                continue;
            };
            let nanos = i128::from(nanos);
            if self.kind == TimelineKind::Clock
                && previous_clock_value.is_some_and(|previous| previous - nanos > NANOS_PER_DAY / 2)
            {
                day_offset += NANOS_PER_DAY;
            }
            previous_clock_value = Some(nanos);
            let absolute_nanos = nanos + day_offset;
            let elapsed = (absolute_nanos - *start.get_or_insert(absolute_nanos)) as f64
                / NANOS_PER_SECOND as f64;
            clock.push(Some(absolute_nanos as f64 / NANOS_PER_SECOND as f64));
            elapsed_rows.push(Some(elapsed));
            nondecreasing &= elapsed >= last_x;
            last_x = elapsed;
            x.push(elapsed);
            timestamps.push(Some(timestamp));
        }
        // Plots need sorted x coordinates. Keep recorded row order and timestamps.
        let (kind, x) = if nondecreasing {
            (AxisKind::ElapsedSeconds, x)
        } else {
            (AxisKind::SampleIndex, sample_indices(row_count))
        };
        TimeAxes {
            kind,
            timeline_kind: Some(self.kind),
            x,
            timestamps,
            clock,
            elapsed: elapsed_rows,
        }
    }
}

fn detect_timeline(columns: &[InputColumn], row_count: usize) -> Option<Timeline> {
    let fields: Vec<_> = columns
        .iter()
        .filter_map(|column| {
            column
                .time
                .as_ref()
                .map(|field| (column.channel.info.id, field))
        })
        .collect();
    let minimum = (row_count / 3).max(1);

    let date = fields
        .iter()
        .find(|(_, field)| field.role == TimeRole::Date);
    let time = fields
        .iter()
        .find(|(_, field)| field.role == TimeRole::Time);
    if let (Some((date_id, dates)), Some((time_id, times))) = (date, time) {
        let combined = fields
            .iter()
            .find(|(_, field)| field.role == TimeRole::Timestamp);
        let mut used_split = false;
        let mut used_combined = None;
        let samples: Vec<_> = dates
            .cells
            .iter()
            .zip(&times.cells)
            .enumerate()
            .map(|(row, (date, time))| {
                if let Some(nanos) =
                    parse_split_timestamp(date, time).and_then(|stamp| stamp.utc_nanos())
                {
                    used_split = true;
                    return Some((nanos, format!("{date} {time}")));
                }
                let (id, field) = combined?;
                let value = &field.cells[row];
                // A number is elapsed time and cannot fill a missing calendar time.
                if number(value).is_some() {
                    return None;
                }
                let nanos = parse_dated(value)?;
                used_combined = Some(*id);
                Some((nanos, value.clone()))
            })
            .collect();
        if used_split && samples.iter().flatten().count() >= minimum {
            let mut columns = vec![*date_id, *time_id];
            columns.extend(used_combined);
            return Some(Timeline {
                columns,
                samples,
                kind: TimelineKind::Dated,
            });
        }
    }

    for role in [TimeRole::Timestamp, TimeRole::Time, TimeRole::Date] {
        for &(id, field) in fields.iter().filter(|(_, field)| field.role == role) {
            if let Some(timeline) = single_field_timeline(id, field, minimum) {
                return Some(timeline);
            }
        }
    }
    None
}

type TimestampParser = fn(&str) -> Option<i64>;

fn single_field_timeline(id: usize, field: &TimeField, minimum: usize) -> Option<Timeline> {
    // Bare numbers remain elapsed seconds when a compact date has the same
    // spelling. A Date header explicitly identifies a calendar field.
    let parsers: [(TimestampParser, TimelineKind); 3] = [
        (parse_numeric_seconds, TimelineKind::Elapsed),
        (parse_clock_nanos, TimelineKind::Clock),
        (parse_dated, TimelineKind::Dated),
    ];
    let allowed = if field.role == TimeRole::Date {
        &parsers[2..]
    } else {
        &parsers[..]
    };
    let mut best = None;
    let mut best_count = minimum - 1;
    for &(parse, kind) in allowed {
        let nanos: Vec<_> = field.cells.iter().map(|cell| parse(cell)).collect();
        let count = nanos.iter().flatten().count();
        if count > best_count {
            best = Some((nanos, kind));
            best_count = count;
        }
    }
    let (nanos, kind) = best?;
    let samples = nanos
        .into_iter()
        .zip(&field.cells)
        .map(|(nanos, cell)| nanos.map(|nanos| (nanos, cell.clone())))
        .collect();
    Some(Timeline {
        columns: vec![id],
        samples,
        kind: if field.role == TimeRole::Date {
            TimelineKind::Date
        } else {
            kind
        },
    })
}

fn parse_clock(value: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(value, "%H:%M:%S%.f").ok()
}

fn parse_clock_nanos(value: &str) -> Option<i64> {
    let time = parse_clock(value)?;
    Some(
        i64::from(time.num_seconds_from_midnight()) * NANOS_PER_SECOND as i64
            + i64::from(time.nanosecond()),
    )
}

fn parse_dated(value: &str) -> Option<i64> {
    parse_timestamp(value)?.utc_nanos()
}

fn parse_numeric_seconds(value: &str) -> Option<i64> {
    let seconds = number(value)?;
    let nanos = (seconds * NANOS_PER_SECOND as f64).round();
    (nanos >= i64::MIN as f64 && nanos < i64::MAX as f64).then_some(nanos as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    #[test]
    fn flight_logs_skip_radio_banks_without_shifting_or_hiding_sensors() {
        for (extras, outputs) in [("", false), (",Ext1,Ext2", true), ("", true)] {
            let mut header = format!(
                "Date,Time,TxBat(V),CH1(V),SA,Rx VFR(%),Rudder,Elevator,Throttle,Aileron,Pot1,Pot2,Pot3{extras},Slider left,Slider right,SA,SB,SC,SD,SE,SF,SG,SH,SI,SJ"
            );
            if outputs {
                header.push_str(",SK,SL,LS1,LS19");
                for i in 1..=64 {
                    header.push_str(&format!(",CH{i}"));
                }
            }
            let after = header.split(',').count();
            let row = format!("2026-01-01,12:00:00,8,4,2,84,{}7,", "0,".repeat(after - 6));
            let text = format!("{header},Servo current(A),\n{row}\n{row}\n");
            let log = Recording::parse_sensors(&text).unwrap();
            assert!(log.channels[6..after].iter().all(Option::is_none));
            let metrics = log.whole_interval().metrics;
            assert_eq!(
                metrics.iter().map(|m| m.channel_id).collect::<Vec<_>>(),
                [2, 3, 4, 5, after]
            );
            assert_eq!(metrics[2].label, "SA");
            assert!(!metrics[2].duplicate_header);
            assert_eq!(metrics[3].min.value, 84.0);
            assert_eq!(metrics[4].max.value, 7.0);
            let full = Recording::parse(&text).unwrap();
            assert!(full.channels[6..after].iter().all(Option::is_some));
        }
    }

    #[test]
    fn switches_without_sticks_leave_servo_telemetry_and_sensor_names_intact() {
        let text = concat!(
            "Date,Time,TxBat(V),SRV2 curr(A),SA,SB,SC,SD,SE,SF,SG,SH,SI,SJ,LS1,LS2,CH1,SB,\n",
            "2026-01-01,12:00:00,8,4,1,0,1,0,1,0,1,0,1,0,1,0,3,2,\n"
        );
        let metrics = Recording::parse_sensors(text)
            .unwrap()
            .whole_interval()
            .metrics;
        assert_eq!(
            metrics.iter().map(|m| m.label.as_str()).collect::<Vec<_>>(),
            ["TxBat(V)", "SRV2 curr(A)", "CH1", "SB"]
        );
        assert!(!metrics[3].duplicate_header);
    }

    #[test]
    fn preview_clocks_keep_source_offsets_and_scope_gps_to_the_interval() {
        let log = Recording::parse(concat!(
            "Date,Time,RxBatt(V),GPS Lat,GPS Lon\n",
            "2026-11-01,01:59:59.999-04:00,5,0.125,-140.25\n",
            "2026-11-01,01:00:00-05:00,4,,\n",
            "2026-11-01,01:00:00.200-05:00,6,,\n",
            "2026-11-01,01:00:00.300-05:00,5,0.126,-140.24\n",
        ))
        .unwrap();
        assert_eq!(
            log.clock_minutes(),
            [Some(119), Some(60), Some(60), Some(60)]
        );
        assert!(log.whole_interval().has_gps);
        let interval = log.interval(1, 2).unwrap();
        assert!(!interval.has_gps);
        assert!((interval.timing.duration_seconds.unwrap() - 0.2).abs() < 1e-9);
        assert_eq!(interval.metrics[0].min.source_row, 1);
        assert_eq!(interval.metrics[0].average, Some(5.0));
        let missing = Recording::parse("Time,Voltage(V)\n0,5\n1,4").unwrap();
        assert!(!missing.whole_interval().has_gps);
        assert!(missing.clock_minutes().is_empty());
    }

    #[test]
    fn irregular_radio_rows_preserve_time_and_tx_without_borrowing_shifted_values() {
        let log = Recording::parse(concat!(
            "Date,Time,TxBat(V),RxBatt(V),VFR(%),Altitude(m),Throttle\n",
            "2026-01-01,12:00:00,7.4,5.2,96,-12,-1024\n",
            "2026-01-01,12:00:01,6.8,-1024\n",
            "2026-01-01,12:00:02,7.1,1.2,5.0,89,555,-1024\n",
            "2026-01-01,12:00:03,7.5,5.1,80,-15,1024\n",
            "2026-01-01,1,0,0\n",
        ))
        .unwrap();
        let plot = log.plot(&[2, 3, 4, 5]).unwrap();
        assert_eq!(plot.source_rows, [0, 1, 2, 3, 4]);
        assert_eq!(
            plot.series[0].values,
            [Some(7.4), Some(6.8), Some(7.1), Some(7.5), None]
        );
        assert_eq!(
            plot.series[1].values,
            [Some(5.2), None, None, Some(5.1), None]
        );
        assert_eq!(log.sample(2, &[3, 4, 5]).unwrap().values, [None; 3]);
        let sample = log.sample(1, &[2, 3]).unwrap();
        assert_eq!(sample.timestamp.as_deref(), Some("2026-01-01 12:00:01"));
        assert_eq!(sample.values, [Some(6.8), None]);
        assert!(sample.has_exclusions);
        assert!(!log.sample(3, &[4]).unwrap().has_exclusions);
        let whole = log.whole_interval();
        assert_eq!(whole.excluded_rows, 3);
        assert_eq!(whole.metrics[0].min.source_row, 1);
        assert_eq!(whole.metrics[1].min.source_row, 3);
        assert_eq!(whole.metrics[2].min.value, 80.0);
        assert_eq!(whole.metrics[3].max.value, -12.0);
        let interval = log.interval(1, 3).unwrap();
        assert_eq!(interval.excluded_rows, 2);
        assert_eq!(interval.metrics[1].average, Some(5.1));
        assert_eq!(log.interval(3, 3).unwrap().excluded_rows, 0);
    }

    #[test]
    fn rejects_impossible_sensor_readings_individually_even_at_the_expected_width() {
        let log = Recording::parse(concat!(
            "Time;RxBatt Left(V);RxBatt Right(V);Rx VFR(%);VFR 900M(%);Current(A);Voltage(V);TxBat(V)\n",
            "0;-1;8;101;100;-2;-3;0\n",
            "1;7;0;0;-0.2;4;5;-6\n",
        )).unwrap();
        assert_eq!(
            log.sample(0, &[1, 2, 3, 4, 5, 6, 7]).unwrap().values,
            [
                None,
                Some(8.0),
                None,
                Some(100.0),
                Some(-2.0),
                Some(-3.0),
                Some(0.0)
            ]
        );
        assert_eq!(
            log.sample(1, &[1, 2, 3, 4, 5, 6, 7]).unwrap().values,
            [
                Some(7.0),
                Some(0.0),
                Some(0.0),
                None,
                Some(4.0),
                Some(5.0),
                None
            ]
        );
        assert_eq!(log.whole_interval().excluded_rows, 2);
    }

    #[test]
    fn displaced_switches_invalidate_rediscovered_sensors_even_when_width_recovers() {
        let log = Recording::parse(concat!(
            "Date,Time,TxBat(V),RxBatt(V),VFR(%),Rudder,Elevator,Throttle,Aileron,SA,SB,SC,SD,SE,SF,SG,SH,CH1,\n",
            "2026-01-01,12:00:00,7.5,5.2,97,10,20,-1024,40,1,0,0,-1,1,0,1,0,125,\n",
            "2026-01-01,12:00:01,7.4,10,20,-1024,40,1,0,0,-1,1,0,1,0,125,\n",
            "2026-01-01,12:00:02,7.3,97,5.2,10,20,-1024,40,1,0,0,-1,1,0,1,0,125,\n",
        )).unwrap();
        assert_eq!(log.whole_interval().excluded_rows, 2);
        assert_eq!(
            log.sample(2, &[2, 3, 4, 7, 17]).unwrap().values,
            [Some(7.3), None, None, Some(-1024.0), Some(125.0)]
        );
        assert!(log
            .interval(1, 2)
            .unwrap()
            .metrics
            .iter()
            .all(|m| m.channel_id != 3 && m.channel_id != 4));
    }

    #[test]
    fn sensor_reset_is_detected_when_logical_switches_look_like_physical_switches() {
        let log = Recording::parse(concat!(
            "Date,Time,TxBat(V),VFR(%),RxBatt(V),Rudder,Elevator,Throttle,Aileron,SA,SB,SC,SD,SE,SF,SG,SH,LS1,LS2,\n",
            "2026-01-01,12:00:00,7.5,96,5.1,1,2,-1024,4,-1,0,1,0,0,0,0,0,0,1,\n",
            "2026-01-01,12:00:01,7.3,1,2,-1024,4,-1,0,1,0,0,0,0,0,0,1,\n",
            "2026-01-01,12:00:02,7.1,5.2,98,1,2,-1024,4,-1,0,1,0,0,0,0,0,0,1,\n",
        )).unwrap();
        assert_eq!(
            log.sample(2, &[2, 3, 4, 7]).unwrap().values,
            [Some(7.1), None, None, Some(-1024.0)]
        );
    }

    #[test]
    fn two_consecutive_sensor_swaps_break_identity_but_a_lone_drop_is_preserved() {
        let data = concat!(
            "Date,Time,TxBat(V),RX,ADC2(V),RxBatt(V),VFR(%),,Rudder,Elevator,Throttle,Aileron,SA,SB,SC,SD,SE,SF,SG,SH,\n",
            "2026-01-01,12:00:00,7.5,0,0.00,8.01,98,,1,2,-1024,4,-1,0,1,0,0,0,0,0,\n",
            "2026-01-01,12:00:01,7.3,0,8.01,0.00,98,,1,2,-1024,4,-1,0,1,0,0,0,0,0,\n",
            "2026-01-01,12:00:02,7.2,8.01,0,0.00,98,,1,2,-1024,4,-1,0,1,0,0,0,0,0,\n",
            "2026-01-01,12:00:03,7.1,8.01,0,98,0.00,,1,2,-1024,4,-1,0,1,0,0,0,0,0,\n",
        );
        let log = Recording::parse(data).unwrap();
        assert_eq!(log.whole_interval().excluded_rows, 3);
        assert_eq!(
            log.sample(1, &[2, 5, 6, 10]).unwrap().values,
            [Some(7.3), None, None, Some(-1024.0)]
        );
        assert_eq!(
            log.sample(3, &[2, 5, 6]).unwrap().values,
            [Some(7.1), None, None]
        );
        let lone = Recording::parse(&data.replace("7.2,8.01,0", "7.2,0,8.01")).unwrap();
        assert_eq!(lone.sample(1, &[5]).unwrap().values, [Some(0.0)]);
    }

    #[test]
    fn optional_terminating_delimiters_do_not_shift_ethos_sensors() {
        for (header, row) in [(",", ""), ("", ",")] {
            let log = Recording::parse(&format!(
                "Date,Time,TxBat(V),RxBatt(V),Rx VFR(%){header}\n2026-01-01,12:00:00,7.5,5.1,92{row}\n"
            )).unwrap();
            assert_eq!(log.whole_interval().excluded_rows, 0);
            assert_eq!(
                log.sample(0, &[3, 4]).unwrap().values,
                [Some(5.1), Some(92.0)]
            );
        }
    }

    #[test]
    fn optional_output_banks_do_not_hide_valid_earlier_sensors() {
        let header = "Date,Time,TxBat(V),RxBatt Left(V),RxBatt Right(V),Rudder,Elevator,Throttle,Aileron,SA,SB,SC,SD,SE,SF,SG,SH,";
        let base = "2026-01-01,12:00:00,7.5,8.1,7.9,0,0,-1024,50,1,0,0,-1,1,0,1,0,";
        let channels = (1..=64).map(|i| format!("CH{i},")).collect::<String>();
        let output = "42,".repeat(64);
        let long = format!("{header}LS1,LS2,{channels}");
        let log = Recording::parse(&format!(
            "{long}\n{base}0,1,{output}\n{base}\n{base}0,{output}\n"
        ))
        .unwrap();
        assert_eq!(
            log.sample(1, &[3, 4]).unwrap().values,
            [Some(8.1), Some(7.9)]
        );
        assert_eq!(
            log.sample(2, &[3, 4, 18, 19]).unwrap().values,
            [Some(8.1), Some(7.9), None, None]
        );
        let short = Recording::parse(&format!("{header}\n{base}\n{base}0,1,{output}\n")).unwrap();
        assert_eq!(
            short.sample(1, &[3, 4]).unwrap().values,
            [Some(8.1), Some(7.9)]
        );
    }

    #[test]
    fn finds_packed_fixes_in_text_columns_without_changing_sensor_ids() {
        for heading in ["Frame data", ""] {
            let data = format!(
                "Time,Voltage(V),{heading},RSSI(dB)\n\
                 0,16.8,,90\n\
                 1,16.7,\"39.5 -75.1 21 m\",88\n\
                 2,16.6,,86\n\
                 3,16.5,\"39.6 -75.2 22 m\",84\n"
            );
            let log = Recording::parse(&data).unwrap();
            if heading.is_empty() {
                assert!(log.gps_fixes.is_empty());
                continue;
            }
            let fixes = serde_json::to_value(&log.gps_fixes).unwrap();
            assert!(fixes[0].is_null());
            assert_eq!(fixes[1]["latitude"].as_f64(), Some(39.5));
            assert_eq!(fixes[1]["longitude"].as_f64(), Some(-75.1));
            assert!(fixes[2].is_null());
            assert_eq!(fixes[3]["altitudeMeters"].as_f64(), Some(22.0));
            let info = log.info("gps", "packed.csv");
            let ids: Vec<_> = info.channels.iter().map(|channel| channel.id).collect();
            assert_eq!(ids, [1, 3]);
            assert_eq!(
                log.sample(3, &ids).unwrap().values,
                [Some(16.5), Some(84.0)]
            );
        }
    }

    #[test]
    fn uses_numeric_gps_altitude_for_packed_coordinates() {
        let fixture = include_str!("../../fixtures/library/packed-gps-altitude.csv");
        for heading in ["GPS", "Frame data"] {
            let text = fixture.replace(",GPS,", &format!(",{heading},"));
            let log = Recording::parse(&text).unwrap();
            let fixes = serde_json::to_value(&log.gps_fixes).unwrap();
            for (row, feet) in [330.0, 430.0, 370.0].into_iter().enumerate() {
                let meters = fixes[row]["altitudeMeters"].as_f64().unwrap();
                assert!((meters - feet * 0.3048).abs() < 1e-9, "{heading}: {meters}");
            }
            assert_eq!(
                log.sample(1, &[3, 4]).unwrap().values,
                [Some(0.0), Some(430.0)]
            );
        }
    }

    #[test]
    fn uses_the_detector_slash_date_for_source_reopening() {
        let data = "Timestamp,Voltage(V)\n07/03/2026 09:00:00,16.8\n07/03/2026 09:01:00,16.7\n";
        let recording = Recording::parse(data).unwrap();
        assert_eq!(
            recording.info("flight", "slash.log").axis_kind,
            AxisKind::ElapsedSeconds
        );
        assert_eq!(recording.x, [0.0, 60.0]);
        assert_eq!(
            recording.clock_seconds[0],
            Some(
                NaiveDate::from_ymd_opt(2026, 7, 3)
                    .unwrap()
                    .and_hms_opt(9, 0, 0)
                    .unwrap()
                    .and_utc()
                    .timestamp() as f64
            ),
        );
    }

    #[test]
    fn accepts_gps_only_with_no_exposed_helper_channels() {
        let log = Recording::parse("Time,Frame data\n0,39.5 -75.1\n1,39.6 -75.2\n").unwrap();
        assert!(log.info("gps", "packed.csv").channels.is_empty());
        assert_eq!(log.gps_fixes.iter().flatten().count(), 2);
    }

    #[test]
    fn scores_ambiguous_split_fields_and_rejects_nonposition_and_wide_channels() {
        let text = "Time,GPS A,GPS B,GPS fix,GPS quality,Altitude(ft)\n\
                    0,-140.2500,0.1250,1,8,330\n\
                    1,-140.2498,0.1252,2,9,340\n\
                    2,-140.2497,0.1254,3,7,350\n";
        let log = Recording::parse(text).unwrap();
        let fixes = serde_json::to_value(&log.gps_fixes).unwrap();
        assert_eq!(fixes[0]["latitude"].as_f64(), Some(0.125));
        assert_eq!(fixes[0]["longitude"].as_f64(), Some(-140.25));
        let rise = fixes[1]["altitudeMeters"].as_f64().unwrap()
            - fixes[0]["altitudeMeters"].as_f64().unwrap();
        assert!((rise - 3.048).abs() < 1e-9);
        assert_eq!(log.sample(1, &[5]).unwrap().values, [Some(340.0)]);

        let wide = text.replace("-140.2497", "-132.0");
        assert!(Recording::parse(&wide).unwrap().gps_fixes.is_empty());
        let quality = "Time,GPS fix,GPS quality\n0,1,8\n1,2,9\n";
        assert!(Recording::parse(quality).unwrap().gps_fixes.is_empty());
    }

    #[test]
    fn opens_a_loose_text_log() {
        let fixture = Path::new(file!())
            .parent()
            .unwrap()
            .join("../tests/fixtures/opentx-synthetic.log");
        let log = Recording::open(&fixture).unwrap();
        let info = log.info("flight1", "opentx-synthetic.log");
        assert_eq!(info.sample_count, 3);
        let plot = log.plot(&[3, 2]).unwrap();
        assert_eq!(plot.x, [0.0, 0.5, 1.0]);
        assert_eq!(plot.series[0].values, [Some(-405.0), None, Some(183.0)]);
        assert_eq!(log.sample(1, &[2, 3]).unwrap().values, [Some(17.17), None]);
    }

    #[test]
    fn parses_split_radio_time_and_keeps_original_channel_ids() {
        let log = Recording::parse(concat!(
            "\u{feff}Date,Time,VFAS(V),GPS, Temp(°C),Current(A),Current(A),Current(A).1,\r\n",
            "2025-06-15,23:59:59.875,16.80,\"39.10,-75.10\",40.5,4,5,6,\r\n",
            "2025-06-16,00:00:00.125,16.71,\"39.11,-75.11\",40.75,7,8,9,,\r\n",
            "2025-06-16,00:00:00.5,16.7,,41,-1.125\r\n",
        ))
        .unwrap();
        let info = log.info("flight1", "flight.csv");
        assert_eq!(info.sample_count, 3);
        assert_eq!(info.axis_kind, AxisKind::ElapsedSeconds);
        assert_eq!(
            info.channels
                .iter()
                .map(|channel| (channel.id, channel.label.as_str(), channel.unit.as_deref()))
                .collect::<Vec<_>>(),
            [
                (2, "VFAS(V)", Some("V")),
                (4, "Temp(°C)", Some("°C")),
                (5, "Current(A)", Some("A")),
                (6, "Current(A).2", Some("A")),
                (7, "Current(A).1", Some("A")),
            ],
        );
        let plot = log.plot(&[6, 2, 5]).unwrap();
        assert_eq!(plot.x, [0.0, 0.25, 0.625]);
        assert_eq!(plot.source_rows, [0, 1, 2]);
        assert_eq!(plot.series[0].channel_id, 6);
        assert_eq!(plot.series[0].values, [Some(5.0), Some(8.0), None]);
        let sample = log.sample(2, &[6, 2, 5]).unwrap();
        assert_eq!(sample.source_row, 2);
        assert_eq!(sample.x, 0.625);
        assert_eq!(sample.timestamp.as_deref(), Some("2025-06-16 00:00:00.5"));
        assert_eq!(sample.values, [None, Some(16.7), Some(-1.125)]);
    }

    #[test]
    fn handles_quoted_fields_in_semicolon_and_tab_recordings() {
        for delimiter in [";", "\t"] {
            let input = [
                ["Time", "\"Aux, sensor [V]\"", "State"].join(delimiter),
                ["1", "16.787\u{a0}", r#""two ""quotes"", and; delimiters""#].join(delimiter),
                ["2", "16.741", "Armed", ""].join(delimiter),
            ]
            .join("\n");
            let log = Recording::parse(&input).unwrap();
            let info = log.info("id", "flight.log");
            assert_eq!(info.channels.len(), 1);
            assert_eq!(info.channels[0].label, "Aux, sensor [V]");
            assert_eq!(info.channels[0].unit.as_deref(), Some("V"));
            let plot = log.plot(&[1]).unwrap();
            assert_eq!(plot.x, [0.0, 1.0]);
            assert_eq!(plot.series[0].values, [Some(16.787), Some(16.741)]);
        }
    }

    #[test]
    fn repeated_headers_remain_distinct_from_an_explicit_numbered_sensor() {
        let log = Recording::parse("Probe(A),Probe(A),Probe(A).1\n1,2,3\n4,5,6\n").unwrap();
        let metrics = log.whole_interval().metrics;
        assert!(metrics[0].duplicate_header);
        assert!(metrics[1].duplicate_header);
        assert!(!metrics[2].duplicate_header);
        assert_eq!(metrics[1].label, "Probe(A).2");
    }

    #[test]
    fn midnight_and_time_holes_keep_duplicate_source_rows_accessible() {
        let log = Recording::parse(concat!(
            "Time,VFAS(V),Rx RSSI\n",
            ",16.85,81\n",
            "23:59:59.125,16.80,80\n",
            "00:00:00.500,16.7,\n",
            "broken,16.55,inf\n",
            "00:00:00.500,NaN,75\n",
            "00:00:01,-inf,72\n",
        ))
        .unwrap();
        let plot = log.plot(&[1, 2]).unwrap();
        assert_eq!(plot.x, [0.0, 0.0, 1.375, 1.375, 1.375, 1.875]);
        assert_eq!(
            plot.clock_seconds,
            [
                None,
                Some(86399.125),
                Some(86400.5),
                None,
                Some(86400.5),
                Some(86401.0)
            ]
        );
        assert_eq!(plot.elapsed_seconds[3], None);
        assert_eq!(plot.source_rows, [0, 1, 2, 3, 4, 5]);
        assert_eq!(
            plot.series[0].values,
            [Some(16.85), Some(16.8), Some(16.7), Some(16.55), None, None]
        );
        assert_eq!(
            plot.series[1].values,
            [Some(81.0), Some(80.0), None, None, Some(75.0), Some(72.0)]
        );
        assert_eq!(log.sample(3, &[2, 1]).unwrap().values, [None, Some(16.55)]);
        assert_eq!(log.sample(3, &[2, 1]).unwrap().timestamp, None);
        assert_eq!(
            log.sample(4, &[2, 1]).unwrap().timestamp.as_deref(),
            Some("00:00:00.500")
        );
    }

    #[test]
    fn aligns_offset_aware_and_naive_timestamps_and_keeps_raw_text() {
        let log = Recording::parse(concat!(
            "Timestamp,Voltage\n",
            "2025-12-31T19:00:00-05:00,12.8\n",
            "2026-01-01T00:00:00.025,12.7\n",
            "2026-01-01T00:00:01.5Z,12.6\n",
        ))
        .unwrap();
        assert_eq!(log.plot(&[1]).unwrap().x, [0.0, 0.025, 1.5]);
        assert_eq!(
            log.sample(0, &[1]).unwrap().timestamp.as_deref(),
            Some("2025-12-31T19:00:00-05:00")
        );
    }

    #[test]
    fn preserves_numeric_elapsed_seconds_that_look_like_compact_dates() {
        let timed = Recording::parse("Timestamp,RSSI\n20260831,51\n20260901,50\n").unwrap();
        assert_eq!(timed.plot(&[1]).unwrap().x, [0.0, 70.0]);
        let dated = Recording::parse("Date,RSSI\n20260831,51\n20260901,50\n").unwrap();
        assert_eq!(dated.plot(&[1]).unwrap().x, [0.0, 86_400.0]);

        let split = Recording::parse(concat!(
            "Date,Time,Timestamp,RSSI\n",
            "2026-08-31,09:00:00,20260831,51\n",
            ",,20260901,50\n",
            "2026-08-31,09:00:02,20260902,49\n",
        ))
        .unwrap();
        assert_eq!(split.plot(&[2]).unwrap().x, [0.0, 0.0, 2.0]);
        assert_eq!(split.sample(1, &[2]).unwrap().values, [Some(20260901.0)]);
    }

    #[test]
    fn ignores_overflowing_timestamps_without_discarding_telemetry() {
        let log = Recording::parse("Time,Rx RSSI\n100,50\n101.25,55\n1e100,60\n102,45\n").unwrap();
        assert_eq!(log.plot(&[1]).unwrap().x, [0.0, 1.25, 1.25, 2.0]);
        let sample = log.sample(2, &[1]).unwrap();
        assert_eq!(sample.timestamp, None);
        assert_eq!(sample.values, [Some(60.0)]);
    }

    #[test]
    fn uses_sample_indices_for_unavailable_or_out_of_order_time() {
        let untimed = Recording::parse("Alt(m),Mode\n5,A\n,B\n9,C\n").unwrap();
        assert_eq!(
            untimed.info("id", "recording.log").axis_kind,
            AxisKind::SampleIndex
        );
        assert_eq!(untimed.plot(&[0]).unwrap().x, [0.0, 1.0, 2.0]);
        assert_eq!(untimed.sample(1, &[0]).unwrap().values, [None]);

        let unordered =
            Recording::parse("Time,Alt(m)\n12:00:00,5\n12:00:05,7\n12:00:04,9\n").unwrap();
        assert_eq!(
            unordered.info("id", "recording.log").axis_kind,
            AxisKind::SampleIndex
        );
        assert_eq!(unordered.plot(&[1]).unwrap().x, [0.0, 1.0, 2.0]);
        assert_eq!(
            unordered.plot(&[1]).unwrap().elapsed_seconds,
            [Some(0.0), Some(5.0), Some(4.0)]
        );
        assert_eq!(
            unordered.sample(2, &[1]).unwrap().timestamp.as_deref(),
            Some("12:00:04")
        );
    }

    #[test]
    fn rejects_unusable_recordings_and_invalid_cursor_requests() {
        for input in [
            "",
            "Date,Time\n",
            "Time,Mode\n0,Armed\n",
            "0,16.8\n1,16.7\n",
            "NaN,inf\n1,16.7\n",
        ] {
            assert!(Recording::parse(input).is_err(), "parsed {input:?}");
        }
        let log = Recording::parse("Time,Voltage\n0,16.8\n1,16.7\n").unwrap();
        assert!(log.plot(&[0]).is_err());
        assert!(log.sample(2, &[1]).is_err());
    }
}
