// SPDX-License-Identifier: GPL-3.0-or-later
// Position and altitude conventions follow SloppyLogExplorer's parser.py at ba1659f.
use csv::{Reader, StringRecord};
use serde::Serialize;
use tauri::State;

use crate::Session;

const NON_POSITION_FIELDS: &[&str] = &[
    "alt",
    "course",
    "heading",
    "bearing",
    "speed",
    "satellite",
    "hdop",
    "vdop",
    "distance",
    "fix",
    "accuracy",
    "quality",
    "status",
];

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fix {
    pub(crate) latitude: f64,
    pub(crate) longitude: f64,
    altitude_meters: Option<f64>,
    #[serde(skip)]
    pub(crate) packed_altitude_meters: Option<f64>,
}

impl Fix {
    fn new(latitude: f64, longitude: f64, altitude_meters: Option<f64>) -> Option<Self> {
        ((-90.0..=90.0).contains(&latitude)
            && (-180.0..=180.0).contains(&longitude)
            && (latitude.abs() > 1e-9 || longitude.abs() > 1e-9))
            .then_some(Self {
                latitude,
                longitude,
                altitude_meters,
                packed_altitude_meters: None,
            })
    }
}

pub(crate) struct GpsReader {
    packed: Option<usize>,
    packed_meters_per_unit: f64,
    split: Option<(usize, usize)>,
    altitude: Option<(usize, f64)>,
    packed_fixes: Vec<Option<Fix>>,
    split_fixes: Vec<Option<Fix>>,
    altitudes: Vec<Option<f64>>,
}

impl GpsReader {
    pub(crate) fn new(header: &StringRecord) -> Self {
        let names: Vec<_> = header.iter().map(str::to_ascii_lowercase).collect();
        let index_of = |aliases: &[&str]| {
            names.iter().position(|name| {
                name.split(|c: char| !c.is_alphanumeric())
                    .any(|word| aliases.contains(&word))
                    || aliases.contains(&name.as_str())
            })
        };
        let latitude = index_of(&["lat", "latitude", "gpslat"]).or_else(|| {
            names.iter().position(|name| {
                name.contains("gps") && name.contains("la") && is_position_field(name)
            })
        });
        let longitude = index_of(&["lon", "long", "lng", "longitude", "gpslon"]).or_else(|| {
            names.iter().position(|name| {
                name.contains("gps") && name.contains("lo") && is_position_field(name)
            })
        });
        let packed = names.iter().position(|name| {
            let name = name.split(['(', '[']).next().unwrap_or_default().trim();
            matches!(name, "gps" | "gps data")
                || (name.contains("position") || name.contains("coord")) && !name.contains("alt")
        });
        let split = latitude.zip(longitude).filter(|(lat, lon)| lat != lon);
        let altitude = names
            .iter()
            .position(|name| name.contains("alt"))
            .or_else(|| index_of(&["height"]))
            .or_else(|| {
                names
                    .iter()
                    .position(|name| matches!(name.as_str(), "gps z" | "gpsz"))
            })
            .map(|index| (index, altitude_scale(&names[index]).unwrap_or(1.0)));
        Self {
            packed,
            packed_meters_per_unit: packed
                .and_then(|index| altitude_scale(&names[index]))
                .unwrap_or(1.0),
            split,
            altitude,
            packed_fixes: Vec::new(),
            split_fixes: Vec::new(),
            altitudes: Vec::new(),
        }
    }

    pub(crate) fn push(&mut self, row: &StringRecord) {
        let field = |index| row.get(index).unwrap_or_default();
        let altitude = self
            .altitude
            .and_then(|(index, scale)| numeric(field(index)).map(|value| value * scale));
        if let Some(index) = self.packed {
            self.packed_fixes
                .push(parse_packed(field(index), self.packed_meters_per_unit));
            self.altitudes.push(altitude);
        }
        if let Some((latitude, longitude)) = self.split {
            self.split_fixes.push(
                coordinate(field(latitude), Hemisphere::Latitude)
                    .zip(coordinate(field(longitude), Hemisphere::Longitude))
                    .and_then(|(lat, lon)| Fix::new(lat, lon, altitude)),
            );
        }
    }

    pub(crate) fn finish(mut self) -> Vec<Option<Fix>> {
        if self.packed_fixes.iter().flatten().take(2).count() < 2
            && self.split_fixes.iter().any(Option::is_some)
        {
            return self.split_fixes;
        }
        if self
            .packed_fixes
            .iter()
            .flatten()
            .all(|fix| fix.altitude_meters.is_none())
        {
            for (fix, altitude) in self.packed_fixes.iter_mut().zip(self.altitudes) {
                if let Some(fix) = fix {
                    fix.altitude_meters = altitude;
                }
            }
        }
        self.packed_fixes
    }
}

fn coordinate_hint(name: &str) -> bool {
    [
        "gps", "lat", "lon", "lng", "north", "south", "east", "west", "coord", "position",
    ]
    .iter()
    .any(|hint| name.contains(hint))
}

pub(crate) fn is_position_field(name: &str) -> bool {
    coordinate_hint(name)
        && !(name.contains("gps") && NON_POSITION_FIELDS.iter().any(|hint| name.contains(hint)))
}

pub(crate) fn possible_packed(text: &str) -> bool {
    let text = text.trim_start_matches(|c: char| c.is_whitespace() || "([{".contains(c));
    if text.len() < 4 {
        return false;
    }
    let number = |c: char| c.is_ascii_digit() || "+-−.".contains(c);
    let plausible_start = text.starts_with(number)
        || text.starts_with(|c| direction(c).is_some())
            && text[1..].trim_start().starts_with(number);
    plausible_start && text.contains(|c: char| c.is_whitespace() || ",;|/".contains(c))
}

fn name_bonus(name: &str, latitude: bool) -> f64 {
    let compass = if latitude { "north" } else { "east" };
    let full = if latitude { "latitude" } else { "longitude" };
    let short = if latitude { "lat" } else { "lon" };
    let mut score = if name.contains("gps") { 0.5 } else { 0.0 };
    if name.contains(full) {
        score += 4.0;
    } else if name.contains(short) || !latitude && name.contains("lng") {
        score += 3.0;
    }
    if name.contains(compass) {
        score += 1.0;
    }
    score
}

fn available_altitude(
    names: &[String],
    columns: &[Option<&[f64]>],
    prefer_gps: bool,
) -> Option<(usize, f64)> {
    let find = |fragments: &[&str]| {
        names.iter().enumerate().find_map(|(index, name)| {
            (columns[index].is_some() && fragments.iter().all(|word| name.contains(word)))
                .then_some(index)
        })
    };
    prefer_gps
        .then(|| find(&["gps", "alt"]))
        .flatten()
        .or_else(|| find(&["alt"]))
        .or_else(|| find(&["height"]))
        .or_else(|| find(&["gps", "z"]))
        .map(|index| (index, altitude_scale(&names[index]).unwrap_or(1.0)))
}

fn altitude_at(
    columns: &[Option<&[f64]>],
    altitude: Option<(usize, f64)>,
    row: usize,
) -> Option<f64> {
    let (index, scale) = altitude?;
    let value = columns[index]?[row];
    value.is_finite().then_some(value * scale)
}

pub(crate) fn packed_from_text(
    names: &[String],
    columns: &[Option<&[f64]>],
    possible: &[bool],
    reader: &mut Reader<&[u8]>,
    row_count: usize,
) -> Result<Option<Vec<Option<Fix>>>, csv::Error> {
    let mut candidates: Vec<_> = possible
        .iter()
        .enumerate()
        .filter(|&(index, candidate)| {
            *candidate && (columns[index].is_none() || coordinate_hint(&names[index]))
        })
        .map(|(index, _)| {
            (
                index,
                altitude_scale(&names[index]).unwrap_or(1.0),
                Vec::new(),
            )
        })
        .collect();
    if candidates.is_empty() {
        return Ok(None);
    }
    let mut row = StringRecord::new();
    let mut source_row = 0;
    while reader.read_record(&mut row)? {
        for (index, scale, fixes) in &mut candidates {
            let field = row.get(*index).unwrap_or_default();
            if possible_packed(field) {
                if let Some(fix) = parse_packed(field, *scale) {
                    fixes.push((source_row, fix));
                }
            }
        }
        source_row += 1;
    }
    // Ties retain source column order, like the reference's strictly higher score check.
    let score = |index: usize, count: usize| {
        count as f64 + name_bonus(&names[index], true) + name_bonus(&names[index], false)
    };
    let Some((_, _, best)) = candidates
        .into_iter()
        .rev()
        .filter(|(_, _, fixes)| fixes.len() >= 2)
        .max_by(|left, right| {
            score(left.0, left.2.len()).total_cmp(&score(right.0, right.2.len()))
        })
    else {
        return Ok(None);
    };
    let external = if best.iter().all(|(_, fix)| fix.altitude_meters.is_none()) {
        available_altitude(names, columns, true)
    } else {
        None
    };
    let mut fixes = vec![None; row_count];
    for (row, mut fix) in best {
        fix.altitude_meters = fix
            .altitude_meters
            .or_else(|| altitude_at(columns, external, row));
        fixes[row] = Some(fix);
    }
    Ok(Some(fixes))
}

struct AxisCandidate<'a> {
    values: &'a [f64],
    latitude_score: Option<f64>,
    longitude_score: Option<f64>,
    median: f64,
    span: f64,
}

fn median(values: &mut [f64]) -> f64 {
    let middle = values.len() / 2;
    let even = values.len() % 2 == 0;
    let (left, value, _) = values.select_nth_unstable_by(middle, f64::total_cmp);
    if even {
        let below = left.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        below / 2.0 + *value / 2.0
    } else {
        *value
    }
}

fn in_latitude(value: f64) -> bool {
    (-90.0..=90.0).contains(&value)
}
fn in_longitude(value: f64) -> bool {
    (-180.0..=180.0).contains(&value)
}

fn axis_candidate<'a>(values: &'a [f64], name: &str) -> Option<AxisCandidate<'a>> {
    let mut valid: Vec<_> = values
        .iter()
        .copied()
        .filter(|value| value.is_finite())
        .collect();
    if valid.len() < 2 {
        return None;
    }
    let latitude =
        valid.iter().filter(|&&value| in_latitude(value)).count() as f64 / valid.len() as f64;
    let longitude =
        valid.iter().filter(|&&value| in_longitude(value)).count() as f64 / valid.len() as f64;
    if longitude < 0.8 {
        return None;
    }
    let span = valid.iter().copied().fold(f64::NEG_INFINITY, f64::max)
        - valid.iter().copied().fold(f64::INFINITY, f64::min);
    let midpoint = median(&mut valid);
    valid.iter_mut().for_each(|value| *value = value.abs());
    let absolute = median(&mut valid);
    let score = |coverage: f64, is_latitude: bool, bound: f64| {
        (coverage >= 0.8)
            .then(|| coverage * 10.0 + name_bonus(name, is_latitude) + (absolute / bound).min(1.0))
    };
    Some(AxisCandidate {
        values,
        latitude_score: score(latitude, true, 90.0),
        longitude_score: score(longitude, false, 180.0),
        median: midpoint,
        span,
    })
}

pub(crate) fn split_from_numeric(
    names: &[String],
    columns: &[Option<&[f64]>],
) -> Option<Vec<Option<Fix>>> {
    let eligible = names
        .iter()
        .zip(columns)
        .filter_map(|(name, values)| {
            if is_position_field(name) {
                Some((name, (*values)?))
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    if eligible.len() < 2 {
        return None;
    }
    let candidates: Vec<_> = eligible
        .into_iter()
        .filter_map(|(name, values)| axis_candidate(values, name))
        .collect();
    let mut best = None;
    for (index, latitude) in candidates.iter().enumerate() {
        let Some(lat_score) = latitude.latitude_score else {
            continue;
        };
        for (other, longitude) in candidates.iter().enumerate() {
            if index == other {
                continue;
            }
            let Some(lon_score) = longitude.longitude_score else {
                continue;
            };
            let joint = latitude
                .values
                .iter()
                .zip(longitude.values)
                .filter(|&(&lat, &lon)| in_latitude(lat) && in_longitude(lon))
                .count();
            if joint < 2 {
                continue;
            }
            let score = lat_score
                + lon_score
                + joint as f64 * 0.1
                + if latitude.median * longitude.median < 0.0 {
                    1.5
                } else {
                    0.0
                }
                + if latitude.median.abs() <= longitude.median.abs() {
                    0.5
                } else {
                    0.0
                };
            if best.is_none_or(|(previous, _, _)| score > previous) {
                best = Some((score, latitude, longitude));
            }
        }
    }
    let (_, latitude, longitude) = best?;
    if latitude.span > 5.0 || longitude.span > 5.0 {
        return None;
    }
    let altitude = available_altitude(names, columns, false);
    let fixes: Vec<_> = latitude
        .values
        .iter()
        .zip(longitude.values)
        .enumerate()
        .map(|(row, (&lat, &lon))| Fix::new(lat, lon, altitude_at(columns, altitude, row)))
        .collect();
    (fixes.iter().flatten().take(2).count() == 2).then_some(fixes)
}

fn numeric(text: &str) -> Option<f64> {
    let value: f64 = text.trim().parse().ok()?;
    value.is_finite().then_some(value)
}

#[derive(Clone, Copy, PartialEq)]
enum Hemisphere {
    Latitude,
    Longitude,
}

fn direction(letter: char) -> Option<(Hemisphere, f64)> {
    match letter.to_ascii_uppercase() {
        'N' => Some((Hemisphere::Latitude, 1.0)),
        'S' => Some((Hemisphere::Latitude, -1.0)),
        'E' => Some((Hemisphere::Longitude, 1.0)),
        'W' => Some((Hemisphere::Longitude, -1.0)),
        _ => None,
    }
}

fn coordinate_token(token: &str) -> Option<(f64, Option<Hemisphere>)> {
    let token = token.trim().trim_end_matches('°').trim_end();
    for (letter, value) in [
        (token.chars().next()?, token.get(1..)),
        (token.chars().last()?, token.get(..token.len() - 1)),
    ] {
        if let Some((axis, sign)) = direction(letter) {
            let value = value?.trim().trim_end_matches('°');
            return Some((numeric(value)?.abs() * sign, Some(axis)));
        }
    }
    Some((numeric(token)?, None))
}

fn coordinate(text: &str, axis: Hemisphere) -> Option<f64> {
    let (value, actual_axis) = coordinate_token(text)?;
    actual_axis
        .is_none_or(|actual| actual == axis)
        .then_some(value)
}

fn altitude_scale(text: &str) -> Option<f64> {
    text.split(|c: char| !c.is_ascii_alphabetic())
        .find_map(|word| match word.to_ascii_lowercase().as_str() {
            "ft" | "feet" | "foot" => Some(0.3048),
            "m" | "meter" | "meters" | "metre" | "metres" => Some(1.0),
            _ => None,
        })
}

pub(crate) fn parse_packed(text: &str, meters_per_unit: f64) -> Option<Fix> {
    let cleaned = text
        .trim()
        .trim_matches(|c| "()[]{}".contains(c))
        .replace('−', "-");
    let mut parts: Vec<String> = Vec::new();
    let mut prefix = None;
    for part in cleaned.split(|c: char| c.is_whitespace() || ",;|/".contains(c)) {
        if part.is_empty()
            || altitude_scale(part).is_some() && part.chars().all(char::is_alphabetic)
        {
            continue;
        }
        if part.len() == 1 && direction(part.chars().next()?).is_some() {
            match parts.last_mut() {
                Some(previous) if numeric(previous.trim_end_matches('°')).is_some() => {
                    previous.push_str(part);
                }
                _ => prefix = Some(part),
            }
        } else {
            parts.push(format!("{}{part}", prefix.take().unwrap_or_default()));
        }
    }
    let (first, first_axis) = coordinate_token(parts.first()?)?;
    let (second, second_axis) = coordinate_token(parts.get(1)?)?;
    if parts.len() > 3 || first_axis.is_some() && first_axis == second_axis {
        return None;
    }
    let swapped = first_axis == Some(Hemisphere::Longitude)
        || second_axis == Some(Hemisphere::Latitude)
        || first_axis.is_none() && second_axis.is_none() && first.abs() > 90.0;
    let (latitude, longitude) = if swapped {
        (second, first)
    } else {
        (first, second)
    };
    let altitude = parts.get(2).and_then(|value| {
        let value = value.trim_matches(|c| "()[]{}".contains(c));
        let amount = numeric(value.trim_end_matches(|c: char| c.is_ascii_alphabetic()))?;
        Some(amount * altitude_scale(&cleaned).unwrap_or(meters_per_unit))
    });
    let mut fix = Fix::new(latitude, longitude, altitude)?;
    fix.packed_altitude_meters = altitude;
    Some(fix)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FlightMapTrack {
    fixes: Vec<TrackFix>,
    x: Vec<f64>,
    elapsed_seconds: Vec<Option<f64>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackFix {
    source_row: usize,
    #[serde(flatten)]
    fix: Fix,
}

#[tauri::command]
pub(crate) async fn flight_map_track(
    log_id: String,
    state: State<'_, Session>,
) -> Result<FlightMapTrack, String> {
    let recording = state.recording(&log_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let fixes = recording
            .gps_fixes
            .iter()
            .enumerate()
            .filter_map(|(source_row, fix)| {
                Some(TrackFix {
                    source_row,
                    fix: (*fix)?,
                })
            })
            .collect::<Vec<_>>();
        let has_fixes = !fixes.is_empty();
        FlightMapTrack {
            fixes,
            x: if has_fixes {
                recording.x.clone()
            } else {
                Vec::new()
            },
            elapsed_seconds: if has_fixes {
                recording.elapsed_seconds.clone()
            } else {
                Vec::new()
            },
        }
    })
    .await
    .map_err(|error| format!("Map track preparation stopped: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_packed_signed_and_hemisphere_coordinates() {
        assert!(!possible_packed("Normal Cruise"));
        assert!(possible_packed("N 0.125 W 140.25"));
        let signed = parse_packed("(-140.25,0.125,100)", 1.0).unwrap();
        let hemi = parse_packed("140.25 W 0.125 N 328.084 ft", 1.0).unwrap();
        for fix in [signed, hemi] {
            assert_eq!(fix.latitude, 0.125);
            assert_eq!(fix.longitude, -140.25);
            assert!((fix.altitude_meters.unwrap() - 100.0).abs() < 1e-4);
        }
        assert!(parse_packed("0,0", 1.0).is_none());
        assert!(parse_packed("45N, 181E", 1.0).is_none());
    }

    #[test]
    fn preserves_source_rows_and_uses_named_external_altitude() {
        let mut reader = GpsReader::new(&StringRecord::from(vec!["Date", "GPS", "GPS Alt(ft)"]));
        reader.push(&StringRecord::from(vec!["2026-01-12", "", ""]));
        reader.push(&StringRecord::from(vec![
            "2026-01-12",
            "0.125 -140.25",
            "100",
        ]));
        let rows = reader.finish();
        assert!(rows[0].is_none());
        let fix = rows[1].unwrap();
        assert_eq!(fix.longitude, -140.25);
        assert_eq!(fix.altitude_meters, Some(30.48));
    }

    #[test]
    fn converts_split_feet_to_meters() {
        let mut reader = GpsReader::new(&StringRecord::from(vec![
            "Time",
            "Latitude",
            "Longitude",
            "GPS Alt (ft)",
        ]));
        reader.push(&StringRecord::from(vec![
            "00:00:00", "0.125", "-140.25", "330",
        ]));
        reader.push(&StringRecord::from(vec![
            "00:00:01", "0.126", "-140.25", "340",
        ]));
        let rows = reader.finish();
        let rise =
            rows[1].unwrap().altitude_meters.unwrap() - rows[0].unwrap().altitude_meters.unwrap();
        assert!((rise - 3.048).abs() < 1e-9);
    }
}
