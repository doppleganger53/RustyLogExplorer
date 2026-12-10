use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, TimeDelta};

pub(crate) struct Timestamp {
    pub(crate) local: NaiveDateTime,
    pub(crate) offset: Option<i32>,
}

impl Timestamp {
    pub(crate) fn utc_nanos(self) -> Option<i64> {
        self.local
            .checked_sub_signed(TimeDelta::seconds(i64::from(self.offset.unwrap_or(0))))?
            .and_utc()
            .timestamp_nanos_opt()
    }
}

const ISO_DATES: [&str; 4] = ["%Y-%m-%d", "%Y%m%d", "%G-W%V-%u", "%GW%V%u"];

fn parse_date(value: &str) -> Option<NaiveDate> {
    ISO_DATES
        .iter()
        .chain(["%Y/%m/%d", "%Y.%m.%d", "%m/%d/%Y"].iter())
        .find_map(|format| NaiveDate::parse_from_str(value, format).ok())
}

pub(crate) fn parse_split_timestamp(date: &str, time: &str) -> Option<Timestamp> {
    let date = parse_date(date)?;
    let (clock, offset) = parse_clock(time)?;
    Some(Timestamp {
        local: date.and_time(clock),
        offset,
    })
}

pub(crate) fn parse_timestamp(value: &str) -> Option<Timestamp> {
    let value = value.trim();
    if let Ok(stamp) = DateTime::parse_from_rfc3339(value) {
        return Some(Timestamp {
            local: stamp.naive_local(),
            offset: Some(stamp.offset().local_minus_utc()),
        });
    }
    if let Some((date, time)) = value.split_once(['T', ' ']) {
        if let Some(stamp) = parse_split_timestamp(date, time.trim()) {
            return Some(stamp);
        }
    }
    if let Some(date) = parse_date(value) {
        return Some(Timestamp {
            local: date.and_hms_opt(0, 0, 0)?,
            offset: None,
        });
    }
    // ISO timestamps can use a single nonstandard date/time separator.
    for date_length in [10, 8] {
        let Some((date, suffix)) = value.split_at_checked(date_length) else {
            continue;
        };
        let mut parts = suffix.chars();
        if parts.next().is_none() {
            continue;
        }
        if let Some(date) = ISO_DATES
            .iter()
            .find_map(|format| NaiveDate::parse_from_str(date, format).ok())
        {
            let (clock, offset) = parse_clock(parts.as_str())?;
            return Some(Timestamp {
                local: date.and_time(clock),
                offset,
            });
        }
    }
    None
}

fn parse_clock(value: &str) -> Option<(NaiveTime, Option<i32>)> {
    let (clock, offset) = if let Some(value) = value.strip_suffix(['Z', 'z']) {
        (value, Some(0))
    } else if let Some(index) = value.find(['+', '-']) {
        let (clock, timezone) = value.split_at(index);
        let digits = timezone[1..].replace(':', "");
        let hours: i32 = digits.get(..2)?.parse().ok()?;
        let minutes: i32 = if digits.len() >= 4 {
            digits.get(2..4)?.parse().ok()?
        } else {
            0
        };
        let seconds: i32 = if digits.len() == 6 {
            digits.get(4..6)?.parse().ok()?
        } else {
            0
        };
        if !matches!(digits.len(), 2 | 4 | 6) || hours >= 24 || minutes >= 60 || seconds >= 60 {
            return None;
        }
        let sign = if timezone.starts_with('-') { -1 } else { 1 };
        (clock, Some(sign * (hours * 3600 + minutes * 60 + seconds)))
    } else {
        (value, None)
    };
    let clock = clock.replace(',', ".");
    let time = ["%H:%M:%S%.f", "%H:%M", "%H%M%S%.f", "%H%M"]
        .iter()
        .find_map(|format| NaiveTime::parse_from_str(&clock, format).ok())
        .or_else(|| {
            (clock.len() == 2)
                .then(|| clock.parse().ok())
                .flatten()
                .and_then(|hour| NaiveTime::from_hms_opt(hour, 0, 0))
        })?;
    Some((time, offset))
}
