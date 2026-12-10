// SPDX-License-Identifier: GPL-3.0-or-later
// AirWare frame pairing follows SloppyLogExplorer's spektrum_history.py at ba1659f.
use std::io::{self, BufReader, Read};

use chrono::NaiveDate;
use csv::StringRecord;

use crate::site_data::SiteData;

use super::{
    check_cancel,
    sample::{Rows, Sample},
    Failure,
};

const MAX_PAIR_TICKS: u32 = 100;
const CHANNELS: [&str; 9] = [
    "Spektrum RSSI (dBm)",
    "Spektrum RSSI (%)",
    "Spektrum RSSI B (dBm)",
    "Spektrum A fades (/s)",
    "Spektrum B fades (/s)",
    "Spektrum L fades (/s)",
    "Spektrum R fades (/s)",
    "Spektrum frame losses (/s)",
    "Spektrum holds (/s)",
];

fn header() -> StringRecord {
    ["Date", "Time", "GPS Lat", "GPS Lon"]
        .into_iter()
        .chain(CHANNELS)
        .collect()
}

pub(super) fn index(
    reader: &mut dyn Read,
    date: NaiveDate,
    cancel: &dyn Fn() -> bool,
) -> Result<(Sample, String), Failure> {
    let mut output = Rows::new(header());
    let model = decode(reader, date, cancel, |row| {
        output.push(row);
        Ok(())
    })?;
    Ok((output.finish()?, model))
}

pub(super) fn load(reader: &mut dyn Read, date: NaiveDate) -> Result<SiteData, Failure> {
    let mut writer = csv::WriterBuilder::new()
        .flexible(true)
        .from_writer(Vec::new());
    writer.write_record(&header()).map_err(|_| Failure::Io)?;
    decode(reader, date, &|| false, |row| {
        writer.write_record(row).map_err(|_| Failure::Io)
    })?;
    let text = String::from_utf8(writer.into_inner().map_err(|_| Failure::Io)?)
        .map_err(|_| Failure::Malformed)?;
    SiteData::parse(&text).map_err(|_| Failure::Malformed)
}

pub(super) fn date(name: &str, fallback: NaiveDate) -> (NaiveDate, &'static str) {
    let bytes = name.as_bytes();
    for start in 0..bytes.len().saturating_sub(7) {
        if start > 0 && bytes[start - 1].is_ascii_digit() {
            continue;
        }
        let Some(year) = decimal(bytes, start, 4) else {
            continue;
        };
        if !(1900..2100).contains(&year) {
            continue;
        }
        let month_at = skip_separator(bytes, start + 4);
        let day_at = skip_separator(bytes, month_at + 2);
        if bytes.get(day_at + 2).is_some_and(u8::is_ascii_digit) {
            continue;
        }
        if let Some(date) = decimal(bytes, month_at, 2)
            .zip(decimal(bytes, day_at, 2))
            .and_then(|(month, day)| NaiveDate::from_ymd_opt(year as i32, month, day))
        {
            return (date, "filename");
        }
    }
    (fallback, "mtime")
}

fn skip_separator(bytes: &[u8], at: usize) -> usize {
    at + usize::from(matches!(bytes.get(at), Some(b'_' | b'-')))
}

fn decimal(bytes: &[u8], at: usize, width: usize) -> Option<u32> {
    bytes
        .get(at..at + width)?
        .iter()
        .try_fold(0, |value, &byte| {
            byte.is_ascii_digit()
                .then(|| value * 10 + u32::from(byte - b'0'))
        })
}

fn decode(
    reader: &mut dyn Read,
    date: NaiveDate,
    cancel: &dyn Fn() -> bool,
    mut emit: impl FnMut(&StringRecord) -> Result<(), Failure>,
) -> Result<String, Failure> {
    let mut reader = BufReader::new(reader);
    let date = date.to_string();
    let mut model = String::new();
    let mut gps = None;
    let mut previous = None;
    let mut last_tick = 0;
    let (mut saw_gps, mut wrote) = (false, false);
    let mut stamp = [0; 4];
    while read_frame(&mut reader, &mut stamp)? {
        check_cancel(cancel)?;
        if stamp == [0xff; 4] {
            let mut header = [0; 32];
            if !read_frame(&mut reader, &mut header)? {
                return Err(Failure::Io);
            }
            if header[0] == 0x12 {
                let name: String = header[6..]
                    .iter()
                    .take_while(|&&byte| byte != 0)
                    .map(|&byte| {
                        if byte.is_ascii() {
                            char::from(byte)
                        } else {
                            '\u{fffd}'
                        }
                    })
                    .collect();
                let name = name.trim();
                if !name.is_empty() {
                    if !model.is_empty() && model != name {
                        return Err(Failure::MultipleModels);
                    }
                    model = name.to_owned();
                }
            }
            gps = None;
            previous = None;
            last_tick = 0;
            continue;
        }
        let mut payload = [0; 16];
        if !read_frame(&mut reader, &mut payload)? {
            break; // A final complete clock word can occur at EOF.
        }
        let tick = u32::from_le_bytes(stamp);
        if tick < last_tick {
            gps = None;
            previous = None;
        }
        last_tick = tick;
        let sensor = if payload[1] == 0 {
            payload[0]
        } else {
            payload[1]
        };
        if matches!(sensor, 0x16 | 0x26) {
            gps = fix(&payload, sensor).map(|coord| (tick, coord));
            if let Some((_, coord)) = gps {
                saw_gps = true;
                emit(&row(&date, tick, coord, &[]))?;
            } else {
                previous = None;
            }
            continue;
        }
        let Some((fix_tick, coord)) = gps.filter(|(at, _)| tick - at <= MAX_PAIR_TICKS) else {
            previous = None;
            continue;
        };
        debug_assert!(fix_tick <= tick);
        let mut values = [None; CHANNELS.len()];
        match sensor {
            0x7e => {
                let (a, b) = (payload[8] as i8, payload[9] as i8);
                values[0] = (a < -1).then_some(f64::from(a));
                let percent = if b > 0 { b } else { a };
                values[1] = (1..=100).contains(&percent).then_some(f64::from(percent));
                values[2] = (b < -1).then_some(f64::from(b));
            }
            0x7f => {
                let counters: [u16; 6] = std::array::from_fn(|index| {
                    let offset = 2 + index * 2;
                    u16::from_be_bytes([payload[offset], payload[offset + 1]])
                });
                if let Some((before, old)) = previous {
                    let interval = tick - before;
                    if (1..=MAX_PAIR_TICKS).contains(&interval) {
                        for (index, (previous, current)) in
                            std::iter::zip(old, counters).enumerate()
                        {
                            let unavailable = if (1..=3).contains(&index) {
                                0xfffe
                            } else {
                                0xffff
                            };
                            if previous <= current && current < unavailable {
                                values[3 + index] = Some(
                                    f64::from(current - previous) * 100.0 / f64::from(interval),
                                );
                            }
                        }
                    }
                }
                previous = Some((tick, counters));
            }
            _ => {}
        }
        if values.iter().any(Option::is_some) {
            emit(&row(&date, tick, coord, &values))?;
            wrote = true;
        }
    }
    if wrote {
        Ok(model)
    } else if saw_gps {
        Err(Failure::NoReception)
    } else {
        Err(Failure::NoGps)
    }
}

fn read_frame(reader: &mut dyn Read, bytes: &mut [u8]) -> Result<bool, Failure> {
    // Distinguish an empty frame at EOF from a truncated clock or payload.
    let first = loop {
        match reader.read(&mut bytes[..1]) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            read => break read.map_err(|_| Failure::Io)?,
        }
    };
    if first == 0 {
        return Ok(false);
    }
    reader
        .read_exact(&mut bytes[1..])
        .map_err(|_| Failure::Io)?;
    Ok(true)
}

fn row(date: &str, tick: u32, coord: [f64; 2], values: &[Option<f64>]) -> StringRecord {
    let seconds = tick / 100;
    [
        date.to_owned(),
        format!(
            "{:02}:{:02}:{:02}.{:02}",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60,
            tick % 100
        ),
        coord[0].to_string(),
        coord[1].to_string(),
    ]
    .into_iter()
    .chain(
        values
            .iter()
            .map(|value| value.map_or_else(String::new, |value| value.to_string())),
    )
    .collect()
}

fn fix(payload: &[u8; 16], sensor: u8) -> Option<[f64; 2]> {
    let flags = payload[15];
    let (latitude, longitude) = if sensor == 0x26 {
        if !(3..0xff).contains(&flags) {
            return None;
        }
        let lat = i32::from_be_bytes(payload[4..8].try_into().unwrap());
        let lon = i32::from_be_bytes(payload[8..12].try_into().unwrap());
        (f64::from(lat) / 1e7, f64::from(lon) / 1e7)
    } else {
        if flags & 8 == 0 {
            return None;
        }
        let lat = bcd_coordinate(&payload[4..8])?;
        let lon = bcd_coordinate(&payload[8..12])? + if flags & 4 == 0 { 0.0 } else { 100.0 };
        (
            if flags & 1 == 0 { -lat } else { lat },
            if flags & 2 == 0 { -lon } else { lon },
        )
    };
    (latitude.abs() <= 90.0 && longitude.abs() <= 180.0 && (latitude != 0.0 || longitude != 0.0))
        .then_some([latitude, longitude])
}

fn bcd_coordinate(bytes: &[u8]) -> Option<f64> {
    let total = bytes.iter().rev().try_fold(0_u32, |total, &byte| {
        let (high, low) = (byte >> 4, byte & 0xf);
        (high < 10 && low < 10).then_some(total * 100 + u32::from(high) * 10 + u32::from(low))
    })?;
    let minutes = f64::from(total % 1_000_000) / 10_000.0;
    (minutes < 60.0).then_some(f64::from(total / 1_000_000) + minutes / 60.0)
}
