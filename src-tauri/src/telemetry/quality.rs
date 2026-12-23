//! Protect numeric readings when an ETHOS log changes its list of sensors
//! mid-recording. Never infer a new sensor name from the value in its slot.

use std::collections::HashSet;
use std::ops::Range;
use std::sync::LazyLock;

use csv::StringRecord;
use regex::Regex;

use super::time::parse_split_timestamp;
use super::{header_unit, InputColumn};

fn switch_start(names: &[String]) -> Option<usize> {
    names
        .windows(8)
        .position(|block| block == ["sa", "sb", "sc", "sd", "se", "sf", "sg", "sh"])
}

// ETHOS can log sticks, switches and outputs independently. Anchor on
// banks, not isolated names such as SA or CH1 that can also be telemetry.
pub(crate) fn radio_inputs(header: &StringRecord) -> HashSet<usize> {
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:pot[1-3]|ext[12]|slider (?:left|right)|s[a-l]|ls[1-9][0-9]*)$").unwrap()
    });
    let names: Vec<_> = header.iter().map(str::to_ascii_lowercase).collect();
    let sticks = names.windows(4).position(|block| {
        block == ["rudder", "elevator", "throttle", "aileron"]
            || block == ["rudder", "elevator", "aileron", "throttle"]
    });
    let mut inputs = HashSet::new();
    if let Some(start) = sticks.or_else(|| switch_start(&names)) {
        let mut end = sticks.map_or(start, |i| i + 4);
        while names.get(end).is_some_and(|name| CONTROL.is_match(name)) {
            end += 1;
        }
        inputs.extend(start..end);
    }
    let output_start = names.windows(64).position(|bank| {
        bank[0] == "ch1"
            && bank
                .iter()
                .enumerate()
                .all(|(i, name)| *name == format!("ch{}", i + 1))
    });
    if let Some(start) = output_start {
        inputs.extend(start..start + 64);
    }
    for (i, name) in names.iter().enumerate() {
        if name == "ls1" && !inputs.contains(&i) {
            let count = names[i..]
                .iter()
                .enumerate()
                .take_while(|(offset, label)| **label == format!("ls{}", offset + 1))
                .count();
            let end = i + count;
            // A sensor named LS1 before the sticks is not part of the
            // logical switch tail. Only outputs can follow that tail.
            if (count > 1 && names[end..].iter().all(String::is_empty)) || output_start == Some(end)
            {
                inputs.extend(i..end);
            }
        }
    }
    inputs
}

// Keep original source IDs, but assign sensor labels and duplicate flags
// without interference from a switch or stick that shares a sensor name.
pub(crate) fn sensor_header(header: &StringRecord, inputs: &HashSet<usize>) -> StringRecord {
    header
        .iter()
        .enumerate()
        .map(|(i, name)| if inputs.contains(&i) { "" } else { name })
        .collect()
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Reading {
    Battery,
    Vfr,
    Other,
}

impl Reading {
    pub(super) fn for_header(header: &str) -> Self {
        static BATTERY: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"^(?:(?:rx|receiver|tx|transmitter)(?:batt?(?:ery)?(?:voltage)?|voltage|volts?|v|bt)(?:\d*|left|right)",
                r"|vfas|vbat|(?:flight|main|motor|power)?(?:pack|batt?(?:ery)?)(?:v|voltage|volts?)?)$"
            )).unwrap()
        });
        let name: String = header
            .split(['(', '['])
            .next()
            .unwrap_or_default()
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_lowercase())
            .collect();
        let unit = header_unit(header).unwrap_or_default().to_ascii_lowercase();
        if name.contains("vfr") && matches!(unit.as_str(), "" | "%") {
            Self::Vfr
        } else if matches!(unit.as_str(), "" | "v" | "mv" | "volt" | "volts")
            && BATTERY.is_match(&name)
        {
            Self::Battery
        } else {
            Self::Other
        }
    }

    pub(super) fn accepts(self, value: f64) -> bool {
        match self {
            Self::Battery => value >= 0.0,
            Self::Vfr => (0.0..=100.0).contains(&value),
            Self::Other => true,
        }
    }
}

pub(super) struct RadioLayout {
    width: usize,
    trailing_blank: bool,
    controls: usize,
    switches: Option<Range<usize>>,
    output_bank: bool,
    sensor_order_lost: bool,
}

impl RadioLayout {
    // Date, time and transmitter battery precede the variable sensor block.
    const PREFIX: usize = 3;

    pub(super) fn new(names: &[String]) -> Option<Self> {
        if names.len() <= Self::PREFIX
            || names[0] != "date"
            || names[1] != "time"
            || !names[2].starts_with("tx")
            || Reading::for_header(&names[2]) != Reading::Battery
        {
            return None;
        }
        let switches = switch_start(names).map(|first| {
            let count = names[first..]
                .iter()
                .take_while(|name| matches!(name.as_bytes(), [b's', b'a'..=b'z']))
                .count();
            first..first + count
        });
        let controls = names
            .windows(4)
            .position(|block| block == ["rudder", "elevator", "throttle", "aileron"])
            .or_else(|| switches.as_ref().map(|range| range.start))
            .unwrap_or(names.len());
        let output_bank = names.len() >= 65
            && names[names.len() - 65] == "ch1"
            && names[names.len() - 2] == "ch64"
            && names[names.len() - 1].is_empty();
        Some(Self {
            width: names.len(),
            trailing_blank: names.last().is_some_and(String::is_empty),
            controls,
            switches,
            output_bank,
            sensor_order_lost: false,
        })
    }

    pub(super) fn unreliable_columns(&mut self, row: &StringRecord) -> Range<usize> {
        // Rediscovered sensors can have a different order at the old width.
        let sensor_block = if self.sensor_order_lost {
            Self::PREFIX..self.controls
        } else {
            0..0
        };
        // A single optional final delimiter can differ between header and
        // data. Do not strip arbitrary runs of blanks: a shifted row can end
        // with the same delimiter as the original header.
        let ends_blank = row.iter().next_back() == Some("");
        if row.len() == self.width
            || (self.trailing_blank && !ends_blank && row.len() + 1 == self.width)
            || (!self.trailing_blank && ends_blank && row.len() == self.width + 1)
        {
            return sensor_block;
        }
        if row
            .get(0)
            .zip(row.get(1))
            .and_then(|(date, time)| parse_split_timestamp(date, time))
            .is_none()
        {
            // The fixed prefix itself is damaged. Do not assume a valid TxBat.
            return 2..self.width;
        }
        if let Some(switches) = &self.switches {
            let aligned = |start: usize| {
                (start..start + switches.len())
                    .all(|i| matches!(row.get(i), Some("-1" | "0" | "1")))
            };
            let stationary = aligned(switches.start);
            let displaced = row
                .len()
                .checked_sub(self.width - switches.start)
                .is_some_and(|start| start >= Self::PREFIX && aligned(start));
            // ETHOS can toggle the optional LS and CH1..CH64 bank, or change
            // the number of logical switches without moving physical switches.
            if stationary && ends_blank {
                let after_switches = switches.end + 1; // includes trailing blank
                if self.output_bank && row.len() == after_switches {
                    return sensor_block;
                }
                if let Some(outputs) = row.len().checked_sub(65) {
                    if outputs >= switches.end
                        && (switches.end..outputs).all(|i| matches!(row.get(i), Some("0" | "1")))
                    {
                        if self.width == after_switches {
                            return sensor_block;
                        }
                        if self.output_bank && !displaced && !self.sensor_order_lost {
                            return switches.end..self.width;
                        }
                    }
                }
            }
            // A completely empty sensor block is also a reset. Logical
            // switch values can look just like the missing physical switches.
            if displaced && (!stationary || row.len() == self.width - self.controls + Self::PREFIX)
            {
                self.sensor_order_lost = true;
            }
        }
        Self::PREFIX..self.width
    }

    pub(super) fn check_reordering(
        &self,
        columns: &mut [InputColumn],
        exclusions: &mut Vec<usize>,
    ) {
        if self.switches.is_none() {
            return;
        }
        let end = columns[2].channel.values.len();
        let sensors = &mut columns[Self::PREFIX..self.controls];
        // A transmitter can reorder its sensors without adding or dropping
        // fields. Look for a battery reading trading places with two neighbors
        // in successive rows. A single voltage drop (including zero) or a
        // single crossover is insufficient evidence to suppress a sensor.
        let first = sensors
            .array_windows::<3>()
            .flat_map(|[a, b, c]| [swap_sequence(a, b, c), swap_sequence(c, b, a)])
            .flatten()
            .min();
        if let Some(start) = first {
            for sensor in sensors {
                if let Some(values) = sensor.channel.values.get_mut(start..) {
                    values.fill(f64::NAN);
                }
            }
            exclusions.truncate(exclusions.partition_point(|&row| row < start));
            exclusions.extend(start..end);
        }
    }
}

fn swap_sequence(a: &InputColumn, b: &InputColumn, c: &InputColumn) -> Option<usize> {
    if a.reading != Reading::Battery || c.reading == Reading::Battery {
        return None;
    }
    let (a, b, c) = (&a.channel.values, &b.channel.values, &c.channel.values);
    if b.is_empty() || c.is_empty() {
        return None;
    }
    (1..a.len().saturating_sub(1)).find(|&i| {
        let battery = a[i - 1];
        // Integer on/off values repeat in unrelated radio columns and
        // are not distinctive enough to establish a move.
        battery.is_finite()
            && battery.fract() != 0.0
            && a[i] != battery
            && a[i] == b[i - 1]
            && b[i] == battery
            && c[i] != battery
            && c[i] == b[i + 1]
            && c[i + 1] == battery
            && c[i - 1] == c[i]
            && a[i] == a[i + 1]
    })
}
