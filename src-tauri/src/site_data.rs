use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::SystemTime;

use chrono::{DateTime, Datelike, Utc};

use crate::telemetry::Recording;

pub(crate) fn suffix_base(name: &str) -> Option<&str> {
    let (base, suffix) = name.rsplit_once('.')?;
    (!base.is_empty()
        && !suffix.is_empty()
        && !suffix.starts_with('0')
        && suffix.bytes().all(|byte| byte.is_ascii_digit()))
    .then_some(base)
}

pub(crate) fn channel_aliases<'a>(
    names: impl IntoIterator<Item = &'a str>,
) -> BTreeMap<&'a str, &'a str> {
    let unique = names.into_iter().collect::<BTreeSet<_>>();
    let mut siblings = BTreeMap::<&str, usize>::new();
    for base in unique.iter().copied().filter_map(suffix_base) {
        *siblings.entry(base).or_default() += 1;
    }
    unique
        .iter()
        .copied()
        .filter_map(|name| {
            let base = suffix_base(name)?;
            (unique.contains(base) || siblings.get(base).is_some_and(|&count| count > 1))
                .then_some((name, base))
        })
        .collect()
}

pub(crate) fn root_key(path: &Path) -> String {
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    path_key(&resolved)
}

pub(crate) fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        let conventional = if let Some(network) = text.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{network}")
        } else {
            text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
        };
        conventional.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    text.into_owned()
}

pub(crate) struct SiteData {
    pub channels: Vec<(String, Vec<f64>)>,
    pub gps: Vec<Option<[f64; 2]>>,
    pub gps_alt_m: Vec<Option<f64>>,
    pub baro_alt_m: Vec<Option<f64>>,
    pub elapsed: Vec<Option<f64>>,
    pub timestamps: Vec<Option<String>>,
    pub date: Option<String>,
}

pub(crate) fn distance_m(a: [f64; 2], b: [f64; 2]) -> f64 {
    let dy = ((b[0] - a[0]).to_radians() * 0.5).sin();
    let dx = ((b[1] - a[1]).to_radians() * 0.5).sin();
    let h = dy * dy + a[0].to_radians().cos() * b[0].to_radians().cos() * dx * dx;
    12_742_017.6 * h.clamp(0.0, 1.0).sqrt().asin()
}

impl SiteData {
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        let log = Recording::parse(text)?;
        let length = log.x.len();
        let channels: Vec<_> = log
            .channels
            .into_iter()
            .flatten()
            .map(|c| (c.info.label, c.values))
            .collect();
        let mut gps = Vec::with_capacity(length);
        let mut gps_alt_m = Vec::with_capacity(length);
        let mut baro_alt_m = Vec::with_capacity(length);
        let gps_alt = height_column(&channels, true);
        let baro_alt = height_column(&channels, false);
        for row in 0..length {
            let fix = log.gps_fixes.get(row).copied().flatten();
            gps.push(fix.map(|f| [f.latitude, f.longitude]));
            gps_alt_m.push(match gps_alt {
                Some(channel) => scaled_value(channel, row),
                None => fix.and_then(|f| f.packed_altitude_meters),
            });
            baro_alt_m.push(baro_alt.and_then(|channel| scaled_value(channel, row)));
        }
        let date = recorded_date(&log.timestamps, &log.clock_seconds);
        Ok(Self {
            channels,
            gps,
            gps_alt_m,
            baro_alt_m,
            elapsed: log.elapsed_seconds,
            timestamps: log.timestamps,
            date,
        })
    }
}

fn height_column(channels: &[(String, Vec<f64>)], gps: bool) -> Option<(&[f64], f64)> {
    let mut feet = None;
    for (name, values) in channels {
        let compact = name
            .split_whitespace()
            .collect::<String>()
            .to_ascii_lowercase();
        let Some((sensor, unit)) = compact.split_once('(') else {
            continue;
        };
        let matches = if gps {
            sensor == "gpsalt" || sensor == "gpsaltitude"
        } else {
            sensor == "altitude"
        };
        if matches {
            match unit {
                "m)" => return Some((values, 1.0)),
                "ft)" => feet = Some((values.as_slice(), 0.3048)),
                _ => {}
            }
        }
    }
    feet
}

fn scaled_value((values, scale): (&[f64], f64), row: usize) -> Option<f64> {
    let value = *values.get(row)?;
    value.is_finite().then_some(value * scale)
}

fn recorded_date(timestamps: &[Option<String>], clock: &[Option<f64>]) -> Option<String> {
    let (i, first) = timestamps
        .iter()
        .enumerate()
        .find_map(|(i, t)| Some((i, t.as_ref()?)))?;
    // Calendar timestamps begin with a four-digit year; clock-only and numeric timelines
    // must keep the recording's date fallback from the file or archive metadata.
    let date_prefix = first.as_bytes().get(..10)?;
    if !date_prefix[..4].iter().all(u8::is_ascii_digit)
        || !matches!(date_prefix[4], b'-' | b'/' | b'.')
    {
        return None;
    }
    let timestamp = DateTime::from_timestamp(clock[i]?.floor() as i64, 0)?;
    let now: DateTime<Utc> = SystemTime::now().into();
    (1980..=now.year() + 1)
        .contains(&timestamp.year())
        .then(|| timestamp.date_naive().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_gps_and_pressure_heights_distinct_and_raw_readings_intact() {
        let text = "Date,Time,GPS,Altitude(m),VFR(%)\n2026-01-01,12:00:01,\"0.125 -140.25 100 ft\",7,55\n2026-01-01,12:00:02,\"0.126 -140.25 110 ft\",9,56\n";
        let flight = SiteData::parse(text).unwrap();
        assert!((flight.gps_alt_m[1].unwrap() - 33.528).abs() < 1e-9);
        assert_eq!(flight.baro_alt_m, [Some(7.0), Some(9.0)]);
        assert_eq!(flight.date.as_deref(), Some("2026-01-01"));
        let text = "Time,GPS Lat,GPS Lon,Altitude(m)\n12:00:01,1.1,2.2,7\n12:00:02,1.2,2.2,8\n";
        let flight = SiteData::parse(text).unwrap();
        assert_eq!(flight.gps_alt_m, [None, None]);
        assert_eq!(flight.date, None);
    }
}
