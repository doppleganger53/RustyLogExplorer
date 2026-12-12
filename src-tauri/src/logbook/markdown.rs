use std::collections::HashSet;
use std::ops::Range;
use std::path::Path;

use chrono::{Duration, NaiveDateTime};

use crate::flight_detection::Candidate;

pub(super) const DATE_FORMAT: &str = "%Y-%m-%d %H:%M:%S";
const NUMBER: &str = "Flight number";
const START: &str = "Date/time";
const DURATION: &str = "Flight duration";
const NOTES: &str = "Notes";
const MAXIMUM: &str = "Maximum ";
const VFR: [&str; 4] = [
    "Minimum Rx VFR",
    "Minimum 2.4GHz VFR",
    "Minimum LoRa VFR",
    "Minimum 900MHz VFR",
];
const LEGACY_RX: &str = "Minimum RxVFR";

#[derive(Debug)]
pub(super) struct Row {
    pub number: u64,
    pub start: NaiveDateTime,
    pub end: NaiveDateTime,
    pub duration: String,
    pub notes: String,
    pub cells: Vec<String>,
    pub note_span: Range<usize>,
}

#[derive(Debug)]
pub(super) struct Table {
    pub headers: Vec<String>,
    pub rows: Vec<Row>,
    pub span: Range<usize>,
}

impl Table {
    pub(super) fn parse(path: &Path, text: &str) -> Result<Self, String> {
        let lines = line_ranges(text);
        let (index, headers) = lines
            .iter()
            .enumerate()
            .find_map(|(index, span)| headers(&text[span.clone()]).map(|headers| (index, headers)))
            .ok_or_else(|| {
                super::file_error(path, "Missing the expected flight-log table header")
            })?;
        let separator = lines
            .get(index + 1)
            .and_then(|span| cell_spans(&text[span.clone()]).map(|cells| (span, cells)));
        let Some((separator_span, cells)) = separator else {
            return Err(super::file_error(
                path,
                "Missing the expected flight-log table separator",
            ));
        };
        let separator_line = &text[separator_span.clone()];
        if cells.len() != headers.len()
            || cells.iter().any(|span| {
                let inner = separator_line[span.clone()].trim();
                let inner = inner.strip_prefix(':').unwrap_or(inner);
                let inner = inner.strip_suffix(':').unwrap_or(inner);
                inner.len() < 3 || !inner.bytes().all(|byte| byte == b'-')
            })
        {
            return Err(super::file_error(
                path,
                "Invalid flight-log table separator",
            ));
        }

        let at = |name| {
            headers
                .iter()
                .position(|header| header == name)
                .expect("required column")
        };
        let (number_index, start_index, duration_index, notes_index) =
            (at(NUMBER), at(START), at(DURATION), at(NOTES));
        let mut rows: Vec<Row> = Vec::new();
        let mut table_end = separator_span.end;
        for (line_index, span) in lines.iter().enumerate().skip(index + 2) {
            let line = &text[span.clone()];
            let Some(spans) = cell_spans(line) else {
                break;
            };
            let error = |reason: &str| {
                super::file_error(
                    path,
                    format!("Cannot safely parse row {}: {reason}", line_index + 1),
                )
            };
            if spans.len() != headers.len() {
                return Err(error("wrong cell count"));
            }
            let cells = decode_cells(line, &spans);
            let number = cells[number_index]
                .parse::<u64>()
                .ok()
                .filter(|number| *number > 0)
                .ok_or_else(|| error("invalid flight number"))?;
            let start =
                parse_date(&cells[start_index]).ok_or_else(|| error("invalid date/time"))?;
            let duration = &cells[duration_index];
            let end = parse_duration(duration)
                .and_then(|elapsed| start.checked_add_signed(elapsed))
                .ok_or_else(|| error("invalid flight duration"))?;
            if rows
                .last()
                .is_some_and(|last| last.start > start || last.number >= number)
            {
                return Err(error("flight dates and numbers must be ascending"));
            }
            let note_token = &spans[notes_index];
            let note_span = content_span(&line[note_token.clone()], span.start + note_token.start);
            rows.push(Row {
                number,
                start,
                end,
                duration: duration.clone(),
                notes: cells[notes_index].clone(),
                cells,
                note_span,
            });
            table_end = span.end;
        }
        Ok(Self {
            headers,
            rows,
            span: lines[index].start..table_end,
        })
    }
}

fn line_ranges(text: &str) -> Vec<Range<usize>> {
    let mut start = 0;
    let mut ends = text.match_indices(['\n', '\r']).peekable();
    let mut result = Vec::new();
    while let Some((index, ending)) = ends.next() {
        let mut end = index + 1;
        if ending == "\r" && ends.next_if_eq(&(end, "\n")).is_some() {
            end += 1;
        }
        result.push(start..end);
        start = end;
    }
    if start < text.len() {
        result.push(start..text.len());
    }
    result
}

fn cell_spans(line: &str) -> Option<Vec<Range<usize>>> {
    let prefix = line.len() - line.trim_start_matches('\u{feff}').trim_start().len();
    let end = line.trim_end().len();
    if line.as_bytes().get(prefix) != Some(&b'|') || prefix >= end {
        return None;
    }
    let mut cells = Vec::new();
    let mut start = prefix + 1;
    for (offset, byte) in line.bytes().enumerate().take(end).skip(start) {
        if byte == b'|' && line.as_bytes()[offset - 1] != b'\\' {
            cells.push(start..offset);
            start = offset + 1;
        }
    }
    if start < end {
        cells.push(start..end);
    }
    Some(cells)
}

fn decode_cells(line: &str, spans: &[Range<usize>]) -> Vec<String> {
    spans
        .iter()
        .map(|span| line[span.clone()].trim().replace("\\|", "|"))
        .collect()
}

fn content_span(cell: &str, base: usize) -> Range<usize> {
    let stripped = cell.trim_start();
    let leading = cell.len() - stripped.len();
    let inner = stripped.trim_end();
    if !inner.is_empty() {
        return base + leading..base + leading + inner.len();
    }
    let middle = cell
        .char_indices()
        .nth(1)
        .map_or(cell.len(), |(offset, _)| offset);
    base + middle..base + middle
}

fn headers(line: &str) -> Option<Vec<String>> {
    let values = decode_cells(line, &cell_spans(line)?);
    if [NUMBER, START, DURATION, NOTES]
        .iter()
        .any(|name| !values.iter().any(|value| value == name))
    {
        return None;
    }
    let mut seen = HashSet::new();
    for name in &values {
        let key = match name.as_str() {
            NUMBER | START | DURATION | NOTES => name.clone(),
            LEGACY_RX => VFR[0].into(),
            value if VFR.contains(&value) => name.clone(),
            value
                if value
                    .strip_prefix(MAXIMUM)
                    .is_some_and(|label| !label.trim().is_empty()) =>
            {
                normalized(value)
            }
            _ => return None,
        };
        if !seen.insert(key) {
            return None;
        }
    }
    Some(values)
}

pub(super) fn parse_date(value: &str) -> Option<NaiveDateTime> {
    if value.len() != 19 {
        return None;
    }
    for (index, byte) in value.bytes().enumerate() {
        let valid = match index {
            4 | 7 => byte == b'-',
            10 => byte == b' ',
            13 | 16 => byte == b':',
            _ => byte.is_ascii_digit(),
        };
        if !valid {
            return None;
        }
    }
    NaiveDateTime::parse_from_str(value, DATE_FORMAT).ok()
}

fn parse_duration(value: &str) -> Option<Duration> {
    let mut parts = value.split(':');
    let hours = parts.next()?;
    let minutes = parts.next()?;
    let seconds = parts.next()?;
    if parts.next().is_some()
        || hours.len() < 2
        || !hours.bytes().all(|byte| byte.is_ascii_digit())
        || ![minutes, seconds]
            .into_iter()
            .all(|part| matches!(part.as_bytes(), [b'0'..=b'5', b'0'..=b'9']))
    {
        return None;
    }
    let elapsed = hours
        .parse::<i64>()
        .ok()?
        .checked_mul(3600)?
        .checked_add(minutes.parse::<i64>().ok()? * 60 + seconds.parse::<i64>().ok()?)?;
    Duration::try_seconds(elapsed)
}

pub(super) fn normalized(value: &str) -> String {
    value
        .replace('\u{feff}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub(super) fn same_metric(before: &str, after: &str) -> bool {
    (before == LEGACY_RX && after == VFR[0])
        || (before.starts_with(MAXIMUM)
            && after.starts_with(MAXIMUM)
            && normalized(before) == normalized(after))
        || before == after
}

pub(super) fn collected_columns<'a>(
    flights: impl Iterator<Item = &'a Candidate> + Clone,
) -> Vec<String> {
    let mut found = VFR
        .iter()
        .filter(|&&column| {
            flights
                .clone()
                .any(|flight| flight.metrics.contains_key(column))
        })
        .map(|column| (*column).to_owned())
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    for temperature in [true, false] {
        for flight in flights.clone() {
            let headers = if temperature {
                &flight.temperature_headers
            } else {
                &flight.maximum_headers
            };
            for header in headers {
                if seen.insert(normalized(header)) {
                    found.push(header.clone());
                }
            }
        }
    }
    found
}

pub(super) fn canonical_columns(metrics: Vec<String>) -> Vec<String> {
    [NUMBER, START, DURATION]
        .into_iter()
        .map(str::to_owned)
        .chain(metrics)
        .chain([NOTES.to_owned()])
        .collect()
}

pub(super) fn has_canonical_order(headers: &[String]) -> bool {
    let metrics = headers
        .iter()
        .filter(|name| VFR.contains(&name.as_str()) || name == &LEGACY_RX)
        .map(|name| {
            if name == LEGACY_RX {
                VFR[0].to_owned()
            } else {
                name.clone()
            }
        })
        .chain(
            headers
                .iter()
                .filter(|name| name.starts_with(MAXIMUM))
                .cloned(),
        )
        .collect();
    headers == canonical_columns(metrics)
}

pub(super) fn escape_cell(value: &str) -> String {
    value
        .replace('|', "\\|")
        .replace(['\r', '\n'], " ")
        .trim()
        .to_owned()
}

fn format_metric(value: Option<f64>) -> String {
    let Some(value) = value.filter(|value| value.is_finite()) else {
        return String::new();
    };
    let rounded = value.round();
    if (value - rounded).abs() < 1e-9 {
        if rounded == 0.0 {
            "0".into()
        } else {
            format!("{rounded:.0}")
        }
    } else {
        format!("{value:.1}")
    }
}

pub(super) fn format_history(
    number: u64,
    row: &Row,
    before: &[String],
    headers: &[String],
) -> String {
    let cells = headers
        .iter()
        .map(|name| {
            if name == NUMBER {
                return number.to_string();
            }
            before
                .iter()
                .position(|old| same_metric(old, name))
                .map(|index| escape_cell(&row.cells[index]))
                .unwrap_or_default()
        })
        .collect::<Vec<_>>();
    format!("| {} |", cells.join(" | "))
}

pub(super) fn format_flight(
    number: u64,
    flight: &Candidate,
    notes: &str,
    headers: &[String],
) -> String {
    let cells = headers
        .iter()
        .map(|name| match name.as_str() {
            NUMBER => number.to_string(),
            START => flight.display_start.clone(),
            DURATION => flight.duration.clone(),
            NOTES => escape_cell(notes),
            LEGACY_RX => format_metric(flight.metrics.get(VFR[0]).copied().flatten()),
            column => format_metric(
                flight
                    .metrics
                    .get(column)
                    .copied()
                    .or_else(|| {
                        flight
                            .metrics
                            .iter()
                            .find(|(label, _)| same_metric(column, label))
                            .map(|(_, &value)| value)
                    })
                    .flatten(),
            ),
        })
        .collect::<Vec<_>>();
    format!("| {} |", cells.join(" | "))
}

pub(super) fn table_text(
    headers: &[String],
    rows: impl Iterator<Item = String>,
    newline: &str,
) -> String {
    let heading = headers
        .iter()
        .map(|column| escape_cell(column))
        .collect::<Vec<_>>()
        .join(" | ");
    let separator = headers
        .iter()
        .map(|column| {
            if [START, NOTES].contains(&column.as_str()) {
                "---"
            } else {
                "---:"
            }
        })
        .collect::<Vec<_>>()
        .join("|");
    let mut table = format!("| {heading} |{newline}|{separator}|{newline}");
    for row in rows {
        table.push_str(&row);
        table.push_str(newline);
    }
    table
}
