//! Sequential X20 Pro AW 0.1.37 model sections. No field is located by searching for its text.

use super::{legacy::Cursor, Field, Result, Value};
use serde::Serialize;
type Fields = Vec<Field>;

#[derive(Clone, Debug, Serialize)]
pub(crate) struct AudioAction {
    #[serde(rename = "type")]
    kind: AudioKind,
    start: u16,
    step: u16,
    haptic: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    filename: Option<String>,
}
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum AudioKind {
    CountdownValue,
    CountdownBeep,
    PlayFile,
    PlayValue,
}
fn read_actions(c: &mut Cursor<'_>) -> Result<Vec<AudioAction>> {
    let n = c.count(10)?;
    let mut result = Vec::new();
    for _ in 0..n {
        let tag = c.byte()?;
        let kind = match tag {
            0 => AudioKind::CountdownValue,
            1 => AudioKind::CountdownBeep,
            2 => AudioKind::PlayFile,
            3 => AudioKind::PlayValue,
            _ => return Err(c.unsupported("timer audio action")),
        };
        let start = c.word()?;
        let step = c.word()?;
        let filename = if tag == 2 { Some(c.text()?.1) } else { None };
        let haptic = c.byte()?;
        if haptic > 1 {
            return Err(c.unsupported("timer audio haptic flag"));
        }
        result.push(AudioAction {
            kind,
            start,
            step,
            haptic: haptic != 0,
            filename,
        });
    }
    Ok(result)
}

pub(crate) fn default_channel_fields(f: &mut Fields, root: &str, at: usize) {
    let span = at..at + 1;
    f.push(
        Field::new(
            "Outputs",
            format!("{root}.name"),
            span.clone(),
            Value::Text(String::new()),
            "",
            false,
        )
        .defaulted(),
    );
    f.push(
        Field::new(
            "Outputs",
            format!("{root}.invert"),
            span.clone(),
            Value::Enum {
                raw: 0,
                label: Some("Off".into()),
            },
            "Off",
            false,
        )
        .defaulted(),
    );
    for (key, v) in [("limit_min", -1000), ("limit_max", 1000), ("center", 0)] {
        f.push(
            Field::new(
                "Outputs",
                format!("{root}.{key}"),
                span.clone(),
                Value::FixedPoint { raw: v, scale: 10 },
                format!("{}%", v / 10),
                false,
            )
            .defaulted(),
        );
    }
}

pub(crate) fn byte(c: &mut Cursor<'_>, f: &mut Fields, section: &str, path: &str) -> Result<u8> {
    let p = c.pos;
    let n = c.byte()?;
    f.push(Field::number(section, path, p..c.pos, n));
    Ok(n)
}
pub(crate) fn label(
    c: &mut Cursor<'_>,
    f: &mut Fields,
    section: &str,
    path: &str,
    limit15: bool,
) -> Result<()> {
    let (r, s) = if limit15 {
        c.limited_text(15)?
    } else {
        c.text()?
    };
    f.push(Field::new(
        section,
        path,
        r,
        Value::Text(s.clone()),
        s,
        false,
    ));
    Ok(())
}
pub(crate) fn source(c: &mut Cursor<'_>, f: &mut Fields, section: &str, path: &str) -> Result<()> {
    let (r, v, s) = c.source()?;
    f.push(Field::new(section, path, r, v, s, false));
    Ok(())
}
pub(crate) fn count(
    c: &mut Cursor<'_>,
    f: &mut Fields,
    section: &str,
    path: &str,
    max: u16,
) -> Result<usize> {
    c.path = path.into();
    let p = c.pos;
    let n = c.count(max)?;
    f.push(Field::number(
        section,
        format!("{path}.count"),
        p..c.pos,
        n as u32,
    ));
    Ok(n)
}
pub(crate) fn fixed(
    c: &mut Cursor<'_>,
    f: &mut Fields,
    section: &str,
    path: &str,
    n: usize,
) -> Result<()> {
    let p = c.pos;
    c.bytes(n)?;
    f.push(Field::opaque(section, path, p..c.pos));
    Ok(())
}
pub(crate) fn expected(c: &mut Cursor<'_>, n: u8) -> Result<()> {
    let actual = c.byte()?;
    if actual != n {
        return Err(c.unsupported(&format!("expected record tag {n:02X}, found {actual:02X}")));
    }
    Ok(())
}
pub(super) fn decode(
    c: &mut Cursor<'_>,
    f: &mut Fields,
    curves: &mut Vec<std::ops::Range<usize>>,
) -> Result<()> {
    c.path = "model".into();
    let at = c.pos;
    let kind = c.byte()?;
    let category = match kind {
        0 => Some("Plane"),
        1 => Some("Glider"),
        2 => Some("Helicopter"),
        3 => Some("Multirotor"),
        4 => Some("Other"),
        _ => None,
    };
    f.push(enumeration(
        "Model",
        "model.type",
        at..c.pos,
        kind.into(),
        category,
    ));
    byte(c, f, "Model", "model.category_options")?;
    label(c, f, "Model", "model.name", true)?;
    let p = c.pos;
    let bitmap = c.bytes(16)?;
    let valid = &bitmap[..bitmap.iter().position(|v| *v == 0).unwrap_or(bitmap.len())];
    if let Ok(s) = std::str::from_utf8(valid) {
        f.push(Field::new(
            "Model",
            "model.bitmap",
            p..c.pos,
            Value::Text(s.into()),
            s,
            false,
        ));
    } else {
        f.push(Field::opaque("Model", "model.bitmap", p..c.pos));
    }
    for i in 0..2 {
        let p = c.pos;
        let kind = c.byte()?;
        let name = if kind == 255 {
            Some("Off")
        } else {
            super::radio::module_name(kind)
        };
        f.push(enumeration(
            "RF",
            format!("rf.module_types[{i}]"),
            p..c.pos,
            kind.into(),
            name,
        ));
    }
    for i in 0..2 {
        byte(c, f, "RF", &format!("rf.model_ids[{i}]"))?;
    }
    // Each category has different fixed model options before the independent trim count.
    let option_bytes = match kind {
        0 | 1 => 9,
        2 => 6,
        3 => 8,
        4 => 4,
        _ => {
            c.path = "model.type".into();
            return Err(c.unsupported(&format!("unverified aircraft category {kind}")));
        }
    };
    let options_at = c.pos;
    fixed(c, f, "Model", "model.airframe_options", option_bytes)?;
    if kind == 1 {
        let at = options_at + 4;
        f.push(Field::number("Model", "model.flaps_count", at..at + 1, c.data[at]).projected());
    } else if kind == 2 {
        let at = options_at + 3;
        let swash = c.data[at];
        let name = if swash == 4 {
            Some("Three servos, 135 degrees")
        } else {
            None
        };
        f.push(
            enumeration("Model", "model.swash_type", at..at + 1, swash.into(), name).projected(),
        );
    }
    super::trims::decode(c, f)?;
    let n = byte(c, f, "Trims", "cross_trims.count")?;
    for i in 0..n {
        byte(c, f, "Trims", &format!("cross_trims[{i}]"))?;
    }
    source(c, f, "Trims", "trims.instant_trim")?;
    channels(c, f)?;
    super::radio::decode(c, f)?;
    flight_modes(c, f)?;
    mixes(c, f)?;
    super::curves::decode(c, f, curves)?;
    super::logic::switches(c, f)?;
    super::variables::decode(c, f)?;
    functions(c, f)?;
    super::trainer::decode(c, f)?;
    timers(c, f)
}

pub(crate) fn enumeration(
    section: &str,
    path: impl Into<String>,
    range: std::ops::Range<usize>,
    raw: i64,
    label: Option<&str>,
) -> Field {
    let display = label.map_or_else(|| raw.to_string(), str::to_string);
    Field::new(
        section,
        path,
        range,
        Value::Enum {
            raw,
            label: label.map(str::to_string),
        },
        display,
        false,
    )
}
pub(crate) fn on_off(c: &mut Cursor<'_>, f: &mut Fields, section: &str, path: &str) -> Result<u8> {
    let start = c.pos;
    let n = c.byte()?;
    f.push(enumeration(
        section,
        path,
        start..c.pos,
        n.into(),
        match n {
            0 => Some("Off"),
            1 => Some("On"),
            _ => None,
        },
    ));
    Ok(n)
}
pub(crate) fn percent_source(
    c: &mut Cursor<'_>,
    f: &mut Fields,
    section: &str,
    path: &str,
) -> Result<()> {
    let (range, typed, display) = c.source()?;
    match typed {
        Value::Integer(raw) => {
            let value = format!("{}%", raw as f64 / 10.0);
            f.push(Field::new(
                section,
                path,
                range,
                Value::FixedPoint { raw, scale: 10 },
                value,
                false,
            ));
        }
        _ => f.push(Field::new(section, path, range, typed, display, false)),
    }
    Ok(())
}
pub(crate) fn channels(c: &mut Cursor<'_>, f: &mut Fields) -> Result<()> {
    for i in 0..64 {
        let path = format!("channels[{i}]");
        c.path = path.clone();
        let p = c.pos;
        let tag = c.byte()?;
        match tag {
            1 => {
                f.push(Field::new(
                    "Outputs",
                    format!("{path}.default"),
                    p..c.pos,
                    Value::Enum {
                        raw: 1,
                        label: Some("Default".into()),
                    },
                    "Default",
                    false,
                ));
                default_channel_fields(f, &path, p);
            }
            0 => {
                f.push(enumeration(
                    "Outputs",
                    format!("{path}.default"),
                    p..c.pos,
                    0,
                    Some("Custom"),
                ));
                on_off(c, f, "Outputs", &format!("{path}.invert"))?;
                for name in ["offset_1", "offset_2"] {
                    source(c, f, "Outputs", &format!("{path}.{name}"))?;
                }
                percent_source(c, f, "Outputs", &format!("{path}.limit_max"))?;
                percent_source(c, f, "Outputs", &format!("{path}.limit_min"))?;
                percent_source(c, f, "Outputs", &format!("{path}.center"))?;
                let p = c.pos;
                c.bytes(3)?;
                super::curves::reference(c, f, &format!("{path}.curve"))?;
                let no_delay_count = matches!(c.data.get(5..8), Some([0, 1, 17 | 19 | 22 | 23]));
                let n = if no_delay_count { 0 } else { c.byte()? };
                if n > 0 {
                    c.byte()?;
                    for _ in 0..n {
                        c.source()?;
                    }
                }
                c.bytes(2)?;
                f.push(Field::opaque(
                    "Outputs",
                    format!("{path}.parameters"),
                    p..c.pos,
                ));
                label(c, f, "Outputs", &format!("{path}.name"), true)?;
            }
            _ => return Err(c.unsupported("channel encoding")),
        }
    }
    Ok(())
}

pub(crate) fn flight_modes(c: &mut Cursor<'_>, f: &mut Fields) -> Result<()> {
    for i in 0..count(c, f, "Flight modes", "flight_modes", 20)? {
        let path = format!("flight_modes[{i}]");
        c.path = path.clone();
        let start = c.pos;
        expected(c, 0)?;
        source(c, f, "Flight modes", &format!("{path}.active_condition"))?;
        label(c, f, "Flight modes", &format!("{path}.name"), true)?;
        label(c, f, "Flight modes", &format!("{path}.audio"), false)?;
        for name in ["fade_in", "fade_out"] {
            let (range, typed, display) = c.source()?;
            let (value, label) = match typed {
                Value::Integer(raw) => (
                    Value::FixedPoint { raw, scale: 10 },
                    format!("{} s", raw as f64 / 10.),
                ),
                _ => (typed, display),
            };
            f.push(Field::new(
                "Flight modes",
                format!("{path}.{name}"),
                range,
                value,
                label,
                false,
            ));
        }
        c.record(path, start);
    }
    Ok(())
}

pub(crate) fn mix_channels(
    c: &mut Cursor<'_>,
    f: &mut Fields,
    root: &str,
    key: u32,
) -> Result<usize> {
    let n = byte(c, f, "Mixes", &format!("{root}.channels.count"))?;
    // Enforce only the ranges measured in the native Mixes editor.
    let supported = match key {
        18 | 22 | 27 | 29 => (1..=4).contains(&n),
        20 => (1..=12).contains(&n),
        23 => (1..=8).contains(&n),
        24 => n == 1,
        // Storage bound. X20RS 26.1.x execution has a narrower verified
        // range (see modern::unverified_destinations).
        31 | 32 => (1..=64).contains(&n),
        _ => true,
    };
    if !supported {
        return Err(c.unsupported(&format!("mix key {key} output count {n}")));
    }
    for j in 0..n {
        byte(c, f, "Mixes", &format!("{root}.channels[{j}].index"))?;
    }
    Ok(usize::from(n))
}
fn mix_duration(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    let start = c.pos;
    let duration = c.byte()?;
    f.push(Field::new(
        "Mixes",
        path,
        start..c.pos,
        Value::FixedPoint {
            raw: duration.into(),
            scale: 10,
        },
        format!("{} s", f64::from(duration) / 10.),
        false,
    ));
    Ok(())
}
pub(crate) fn mix_curve(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    super::curves::reference(c, f, &format!("{path}.default"))?;
    let n = count(c, f, "Mixes", &format!("{path}.rates"), 120)?;
    for i in 0..n {
        let rate = format!("{path}.rates[{i}]");
        super::curves::reference(c, f, &format!("{rate}.curve"))?;
        source(c, f, "Mixes", &format!("{rate}.condition"))?;
    }
    Ok(())
}
// The 0.2.20 writer refuses to open a carried-over 24-way Free mix. Both
// overlapping 16-way projections independently round-trip in native ETHOS.
// Recognize only the verified record shape at the current cursor. Other
// widths or contents must stop before any supposed channel is consumed.
fn carried_free_mix(c: &Cursor<'_>, activation: Option<&Field>) -> bool {
    if c.data.get(5..8) != Some(&[0, 2, 20])
        || !matches!(
            activation.map(|field| &field.typed),
            Some(Value::Source {
                category: 12,
                options: 0,
                member: 0..=5
            })
        )
    {
        return false;
    }
    let Some(body) = c.data.get(c.pos..c.pos + 43) else {
        return false;
    };
    let (channels, tail) = body.split_at(24);
    channels.iter().all(|ch| (1..=64).contains(ch))
        && matches!(
            tail,
            [
                8,
                0,
                0..=3,
                0, // stick function
                0,
                _,
                _,
                _, // Add and three inversion flag bytes
                1,
                0,
                1, // one Weight action
                1,
                0,
                0,
                0, // Always on
                0x81,
                _,
                0,
                0 // signed literal, no conditional rates
            ]
        )
}

pub(crate) fn free_mix(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    let activation = f.len().checked_sub(1);
    let n = byte(c, f, "Mixes", &format!("{path}.channels.count"))?;
    // The modern native editor accepts fewer destinations. Older profiles
    // before the variable-width flags use their own decoder.
    let limit = match c.data.get(5..8) {
        Some([0, 2, 20 | 22]) => 16,
        Some([0, 1, 22..=37]) => 24,
        _ => 8,
    };
    if n == 0 || (n > limit && !(n == 24 && carried_free_mix(c, activation.and_then(|i| f.get(i)))))
    {
        return Err(c.unsupported("unverified Free mix destination count"));
    }
    for j in 0..n {
        byte(c, f, "Mixes", &format!("{path}.channels[{j}].index"))?;
    }
    source(c, f, "Mixes", &format!("{path}.input"))?;
    let p = c.pos;
    let op = c.byte()?;
    f.push(enumeration(
        "Mixes",
        format!("{path}.operation"),
        p..c.pos,
        op.into(),
        match op {
            0 => Some("Add"),
            1 => Some("Multiply"),
            2 => Some("Replace"),
            _ => None,
        },
    ));
    byte(c, f, "Mixes", &format!("{path}.inverted_outputs"))?;
    for j in 1..n.div_ceil(8) {
        byte(c, f, "Mixes", &format!("{path}.inverted_outputs[{j}]"))?;
    }
    free_actions(c, f, path)
}

pub(crate) fn free_actions(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    let n = count(c, f, "Mixes", &format!("{path}.actions"), 120)?;
    for j in 0..n {
        let action = format!("{path}.actions[{j}]");
        let p = c.pos;
        let variant = c.byte()?;
        f.push(enumeration(
            "Mixes",
            format!("{action}.key"),
            p..c.pos,
            variant.into(),
            match variant {
                0 => Some("Curve"),
                1 => Some("Weight"),
                2 => Some("Differential"),
                3 => Some("Offset"),
                4 => Some("Slow"),
                5 => Some("Trim"),
                _ => None,
            },
        ));
        source(c, f, "Mixes", &format!("{action}.active_condition"))?;
        match variant {
            0 => mix_curve(c, f, &format!("{action}.curve"))?,
            1 => {
                let (r, v, s) = c.source()?;
                f.push(Field::new(
                    "Mixes",
                    format!("{action}.weight"),
                    r,
                    v,
                    s,
                    false,
                ));
                let n = count(c, f, "Mixes", &format!("{action}.rates"), 120)?;
                for k in 0..n {
                    source(c, f, "Mixes", &format!("{action}.rates[{k}].condition"))?;
                    source(c, f, "Mixes", &format!("{action}.rates[{k}].value"))?;
                }
            }
            2 => {
                source(c, f, "Mixes", &format!("{action}.differential"))?;
            }
            3 => {
                source(c, f, "Mixes", &format!("{action}.offset_active"))?;
                source(c, f, "Mixes", &format!("{action}.offset_inactive"))?;
            }
            4 => {
                source(c, f, "Mixes", &format!("{action}.slow_up"))?;
                source(c, f, "Mixes", &format!("{action}.slow_down"))?;
            }
            5 => {
                source(c, f, "Mixes", &format!("{action}.trim"))?;
            }
            _ => return Err(c.unsupported("free mix action")),
        }
    }
    Ok(())
}
/// ETHOS stores one inclusion bit per zero-based mode. Bits above the
/// model's declared mode count are retained, but do not describe assignments.
pub(crate) fn mode_mask(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    let start = c.pos;
    let bits = c.dword()?;
    let count = f
        .iter()
        .find_map(|field| match field.typed {
            Value::Integer(n) if field.path == "flight_modes.count" => Some(n),
            _ => None,
        })
        .unwrap_or(0);
    let excluded = (0..count.min(32))
        .filter(|i| bits & (1 << i) == 0)
        .map(|i| format!("FM{i}"))
        .collect::<Vec<_>>();
    let display = if count == 0 {
        "No saved modes".to_owned()
    } else if excluded.is_empty() {
        "All saved modes".to_owned()
    } else {
        format!("Excluded from {}", excluded.join(", "))
    };
    f.push(Field::new(
        "Mixes",
        format!("{path}.flight_mode_mask"),
        start..c.pos,
        Value::Integer(bits.into()),
        format!("{display} · 0x{bits:08X}"),
        false,
    ));
    Ok(())
}

fn trim_switch(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    let at = c.pos;
    let trim = c.byte()?;
    f.push(enumeration(
        "Mixes",
        format!("{path}.trim"),
        at..c.pos,
        trim.into(),
        match trim {
            0 => Some("On"),
            1 => Some("Off"),
            _ => None,
        },
    ));
    Ok(())
}

pub(crate) fn mixes(c: &mut Cursor<'_>, f: &mut Fields) -> Result<()> {
    for i in 0..count(c, f, "Mixes", "mixes", 120)? {
        let path = format!("mixes[{i}]");
        c.path = path.clone();
        let start = c.pos;
        let p = c.pos;
        let key = c.dword()?;
        let kind = match key {
            1 => Some("Free"),
            4 => Some("Ailerons"),
            5 => Some("Elevators"),
            6 => Some("Rudders"),
            7 => Some("Flaps"),
            8 => Some("Helicopter ailerons"),
            9 => Some("Helicopter elevators"),
            10 => Some("Helicopter rudders"),
            11 => Some("Helicopter pitch"),
            12 => Some("Multirotor aileron"),
            13 => Some("Multirotor elevator"),
            14 => Some("Multirotor rudder"),
            15 => Some("Bank"),
            16 => Some("Throttle"),
            17 => Some("Ailerons to flaps"),
            18 => Some("Ail => Rud"),
            20 => Some("Butterfly"),
            21 => Some("Camber"),
            22 => Some("Flaps to elevator"),
            23 => Some("Ele => Camber"),
            24 if c.data[5..8] == [0, 1, 34] && c.data[12..14] == [0x81, 0x05] => {
                Some("Helicopter gyro")
            }
            26 => Some("Rud => Ail"),
            27 => Some("Rud => Ele"),
            29 => Some("Thr => Ele"),
            30 if matches!(c.data.get(5..8), Some([0, 1, 11..=35])) => Some("Thr => Rud"),
            31 => Some("Test mix"),
            32 => Some("Offset"),
            _ => None,
        };
        f.push(enumeration(
            "Mixes",
            format!("{path}.key"),
            p..c.pos,
            key.into(),
            kind,
        ));
        expected(c, 1)?;
        label(c, f, "Mixes", &format!("{path}.name"), true)?;
        mode_mask(c, f, &path)?;
        source(c, f, "Mixes", &format!("{path}.active_condition"))?;
        let p = c.pos;
        match key {
            1 | 7 | 22 | 27 if matches!(c.data.get(5..8), Some([0, 1, 11 | 15..=17])) => {
                super::early::variant(c, f, &path, key)?;
            }
            30 if matches!(c.data.get(5..8), Some([0, 1, 11..=35])) => {
                super::early::variant(c, f, &path, key)?;
            }
            1 => free_mix(c, f, &path)?,
            4 | 5 | 6 | 17 => {
                mix_curve(c, f, &format!("{path}.curve"))?;
                c.path = path.clone();
                mix_channels(c, f, &path, key)?;
                source(c, f, "Mixes", &format!("{path}.weight"))?;
                let rates = count(c, f, "Mixes", &format!("{path}.rates"), 120)?;
                for j in 0..rates {
                    source(c, f, "Mixes", &format!("{path}.rates[{j}].condition"))?;
                    source(c, f, "Mixes", &format!("{path}.rates[{j}].value"))?;
                }
                trim_switch(c, f, &path)?;
                source(c, f, "Mixes", &format!("{path}.differential"))?;
            }
            7 => {
                mix_curve(c, f, &format!("{path}.curve"))?;
                c.path = path.clone();
                let n = mix_channels(c, f, &path, key)?;
                for j in 0..n {
                    source(c, f, "Mixes", &format!("{path}.weights[{j}]"))?;
                }
                source(c, f, "Mixes", &format!("{path}.input"))?;
                c.bytes(2)?;
            }
            18 | 20..=23 | 26 | 27 | 29 => {
                mix_curve(c, f, &format!("{path}.curve"))?;
                c.path = path.clone();
                let n = mix_channels(c, f, &path, key)?;
                if matches!(key, 20 | 21 | 23) {
                    source(c, f, "Mixes", &format!("{path}.input"))?;
                }
                for j in 0..n {
                    source(c, f, "Mixes", &format!("{path}.weights[{j}]"))?;
                }
                // Flaps => Ele stores its input after the per-output weights.
                if key == 22 {
                    source(c, f, "Mixes", &format!("{path}.input"))?;
                }
            }
            31 => {
                mix_channels(c, f, &path, key)?;
                for name in ["slow_up", "slow_down"] {
                    mix_duration(c, f, &format!("{path}.{name}"))?;
                }
                // Whole percentages. The offset here is a single signed byte,
                // unlike the packed operand in the Offset mix.
                for name in ["range.min", "range.max", "offset"] {
                    let start = c.pos;
                    let stored = c.byte()?;
                    let value = if name == "range.max" {
                        i64::from(stored)
                    } else {
                        i64::from(stored as i8)
                    };
                    f.push(Field::new(
                        "Mixes",
                        format!("{path}.{name}"),
                        start..c.pos,
                        Value::Integer(value),
                        format!("{value}%"),
                        false,
                    ));
                }
                for name in ["delay_up", "delay_mid", "delay_down"] {
                    mix_duration(c, f, &format!("{path}.{name}"))?;
                }
            }
            32 => {
                let n = mix_channels(c, f, &path, key)?;
                source(c, f, "Mixes", &format!("{path}.offset"))?;
                // Bit zero reverses the first assignment. Keep each stored
                // byte, including any unused bits in the last group.
                for j in 0..n.div_ceil(8) {
                    byte(c, f, "Mixes", &format!("{path}.inverted_outputs[{j}]"))?;
                }
            }
            8 | 9 | 10 | 12 | 13 | 14 => {
                mix_curve(c, f, &format!("{path}.curve"))?;
                c.path = path.clone();
                mix_channels(c, f, &path, key)?;
                source(c, f, "Mixes", &format!("{path}.weight"))?;
                let n = count(c, f, "Mixes", &format!("{path}.rates"), 120)?;
                for j in 0..n {
                    source(c, f, "Mixes", &format!("{path}.rates[{j}].condition"))?;
                    source(c, f, "Mixes", &format!("{path}.rates[{j}].value"))?;
                }
                if matches!(key, 10 | 12..=14) {
                    trim_switch(c, f, &path)?;
                } else {
                    byte(c, f, "Mixes", &format!("{path}.trim"))?;
                }
            }
            11 | 15 | 24 if kind.is_some() => {
                mix_curve(c, f, &format!("{path}.curve"))?;
                c.path = path.clone();
                let n = mix_channels(c, f, &path, key)?;
                for j in 0..n {
                    source(c, f, "Mixes", &format!("{path}.weights[{j}]"))?;
                }
                source(c, f, "Mixes", &format!("{path}.input"))?;
            }
            16 => {
                source(c, f, "Mixes", &format!("{path}.input"))?;
                mix_curve(c, f, &format!("{path}.curve"))?;
                c.path = path.clone();
                mix_channels(c, f, &path, key)?;
                source(c, f, "Mixes", &format!("{path}.cut.active_condition"))?;
                source(c, f, "Mixes", &format!("{path}.cut.trigger_value"))?;
                source(c, f, "Mixes", &format!("{path}.cut.idle_value"))?;
                // The whole byte is persisted, but only its low bit describes the sticky option.
                // Different fresh wizard saves can contain different high bits.
                let p = c.pos;
                let flags = c.byte()?;
                f.push(
                    enumeration(
                        "Mixes",
                        format!("{path}.cut.sticky"),
                        p..c.pos,
                        (flags & 1).into(),
                        Some(if flags & 1 != 0 { "On" } else { "Off" }),
                    )
                    .projected(),
                );
                source(c, f, "Mixes", &format!("{path}.hold.active_condition"))?;
                source(c, f, "Mixes", &format!("{path}.hold.value"))?;
                if on_off(c, f, "Mixes", &format!("{path}.low_position_trim"))? > 1 {
                    return Err(c.unsupported("throttle low-position trim flag"));
                }

                // Only these two input-trim encodings are selectors, not trim slot references.
                let trim = format!("{path}.input_trim");
                let start = c.pos;
                match c.data.get(start..start + 4) {
                    Some([14, 0, member @ (0xff | 0xfe), 0xff]) => {
                        let (raw, label) = if *member == 0xff {
                            (-1, "Default")
                        } else {
                            (-2, "None")
                        };
                        c.bytes(4)?;
                        f.push(enumeration("Mixes", trim, start..c.pos, raw, Some(label)));
                    }
                    _ => source(c, f, "Mixes", &trim)?,
                }
            }
            _ => return Err(c.unsupported(&format!("mix key {key}"))),
        }
        if !matches!(key, 1 | 18 | 20..=23 | 26 | 27 | 29 | 31 | 32) {
            f.push(Field::opaque(
                "Mixes",
                format!("{path}.parameters"),
                p..c.pos,
            ));
        }
        c.record(path, start);
    }
    Ok(())
}
fn function_timing(c: &mut Cursor<'_>, f: &mut Fields, path: &str) -> Result<()> {
    if matches!(c.data.get(5..8), Some([0, 2, 20 | 22])) {
        byte(c, f, "Special functions", &format!("{path}.repeat"))?;
        on_off(
            c,
            f,
            "Special functions",
            &format!("{path}.skip_on_model_load"),
        )?;
        fixed(c, f, "Special functions", &format!("{path}.timing"), 1)?;
    } else {
        fixed(c, f, "Special functions", &format!("{path}.timing"), 8)?;
    }
    Ok(())
}

pub(crate) fn functions(c: &mut Cursor<'_>, f: &mut Fields) -> Result<()> {
    for i in 0..count(c, f, "Special functions", "functions", 100)? {
        let path = format!("functions[{i}]");
        c.path = path.clone();
        let p = c.pos;
        let k = c.byte()?;
        f.push(enumeration(
            "Special functions",
            format!("{path}.key"),
            p..c.pos,
            k.into(),
            match k {
                0 => Some("Reset"),
                1 => Some("Screenshot"),
                2 => Some("Set failsafe"),
                3 => Some("Play audio"),
                5 => Some("Play haptic"),
                6 => Some("Write logs"),
                7 => Some("Play text"),
                8 => Some("Go to screen"),
                9 => Some("Lock touchscreen"),
                10 => Some("Load model"),
                11 => Some("Play vario"),
                _ => None,
            },
        ));
        expected(c, 1)?;
        on_off(c, f, "Special functions", &format!("{path}.enabled"))?;
        source(
            c,
            f,
            "Special functions",
            &format!("{path}.active_condition"),
        )?;
        match k {
            0 => {
                source(c, f, "Special functions", &format!("{path}.target"))?;
            }
            1 | 9 => {}
            2 => {
                let at = c.pos;
                let m = c.byte()?;
                f.push(enumeration(
                    "Special functions",
                    format!("{path}.module"),
                    at..c.pos,
                    m.into(),
                    match m {
                        0 => Some("Internal"),
                        1 => Some("External"),
                        _ => None,
                    },
                ));
            }
            3 => {
                source(
                    c,
                    f,
                    "Special functions",
                    &format!("{path}.reset_condition"),
                )?;
                byte(c, f, "Special functions", &format!("{path}.mode"))?;
                // Largest sequence verified on both boards, not a firmware maximum.
                let n = c.count(74)?;
                for j in 0..n {
                    let at = c.pos;
                    let kind = c.byte()?;
                    match kind {
                        0 => {
                            label(
                                c,
                                f,
                                "Special functions",
                                &format!("{path}.elements[{j}].audio"),
                                false,
                            )?;
                            c.byte()?;
                        }
                        1 => {
                            source(
                                c,
                                f,
                                "Special functions",
                                &format!("{path}.elements[{j}].source"),
                            )?;
                            c.bytes(2)?;
                        }
                        2 => {
                            f.push(enumeration(
                                "Special functions",
                                format!("{path}.elements[{j}].key"),
                                at..c.pos,
                                kind.into(),
                                Some("Wait duration"),
                            ));
                            let at = c.pos;
                            let duration = c.byte()?;
                            f.push(Field::new(
                                "Special functions",
                                format!("{path}.elements[{j}].duration"),
                                at..c.pos,
                                Value::FixedPoint {
                                    raw: duration.into(),
                                    scale: 10,
                                },
                                format!("{} s", f64::from(duration) / 10.),
                                false,
                            ));
                        }
                        3 => {
                            f.push(enumeration(
                                "Special functions",
                                format!("{path}.elements[{j}].key"),
                                at..c.pos,
                                kind.into(),
                                Some("Wait condition"),
                            ));
                            source(
                                c,
                                f,
                                "Special functions",
                                &format!("{path}.elements[{j}].condition"),
                            )?;
                        }
                        _ => return Err(c.unsupported(&format!("function element {kind}"))),
                    }
                }
                function_timing(c, f, &path)?;
            }
            5 => {
                byte(c, f, "Special functions", &format!("{path}.pattern"))?;
                byte(c, f, "Special functions", &format!("{path}.strength"))?;
                byte(c, f, "Special functions", &format!("{path}.select"))?;
                function_timing(c, f, &path)?;
            }
            6 => {
                on_off(
                    c,
                    f,
                    "Special functions",
                    &format!("{path}.write_sticks_and_pots"),
                )?;
                on_off(c, f, "Special functions", &format!("{path}.write_switches"))?;
                on_off(
                    c,
                    f,
                    "Special functions",
                    &format!("{path}.write_logic_switches"),
                )?;
                on_off(c, f, "Special functions", &format!("{path}.write_channels"))?;
                byte(c, f, "Special functions", &format!("{path}.write_interval"))?;
            }
            7 => {
                label(c, f, "Special functions", &format!("{path}.text"), false)?;
                function_timing(c, f, &path)?;
            }
            8 => {
                byte(c, f, "Special functions", &format!("{path}.screen"))?;
            }
            10 => {
                label(c, f, "Special functions", &format!("{path}.path"), false)?;
                on_off(c, f, "Special functions", &format!("{path}.confirmation"))?;
            }
            11 => {
                source(c, f, "Special functions", &format!("{path}.source"))?;
                for leaf in ["range_min", "range_max", "center_min", "center_max"] {
                    let at = c.pos;
                    let v = c.word()? as i16;
                    f.push(Field::number(
                        "Special functions",
                        format!("{path}.{leaf}"),
                        at..c.pos,
                        v,
                    ));
                }
                on_off(c, f, "Special functions", &format!("{path}.center_silent"))?;
            }
            _ => return Err(c.unsupported(&format!("special function key {k}"))),
        }
        c.record(path, p);
    }
    Ok(())
}
pub(crate) fn timers(c: &mut Cursor<'_>, f: &mut Fields) -> Result<()> {
    for i in 0..count(c, f, "Timers", "timers", 8)? {
        let path = format!("timers[{i}]");
        c.path = path.clone();
        let start = c.pos;
        expected(c, 0)?;
        label(c, f, "Timers", &format!("{path}.name"), true)?;
        let p = c.pos;
        let mode = c.byte()?;
        f.push(Field::new(
            "Timers",
            format!("{path}.mode"),
            p..c.pos,
            Value::Enum {
                raw: mode.into(),
                label: match mode {
                    0 => Some("Up".into()),
                    1 => Some("Down".into()),
                    _ => None,
                },
            },
            match mode {
                0 => "Up".into(),
                1 => "Down".into(),
                _ => mode.to_string(),
            },
            false,
        ));
        for key in ["start_value", "alarm_value"] {
            let p = c.pos;
            let n = c.dword()?;
            f.push(Field::number(
                "Timers",
                format!("{path}.{key}"),
                p..c.pos,
                n as i32,
            ));
        }
        byte(c, f, "Timers", &format!("{path}.flags"))?;
        let p = c.pos;
        let persist = c.byte()?;
        f.push(enumeration(
            "Timers",
            format!("{path}.persistent"),
            p..c.pos,
            persist.into(),
            match persist {
                0 => Some("Off"),
                1 => Some("On"),
                2 => Some("Manual reset"),
                _ => None,
            },
        ));
        if persist != 0 {
            let p = c.pos;
            let val = c.dword()? as i32;
            f.push(Field::number(
                "Timers",
                format!("{path}.stored_value"),
                p..c.pos,
                val,
            ));
        }
        source(c, f, "Timers", &format!("{path}.start_condition"))?;
        source(c, f, "Timers", &format!("{path}.reset_condition"))?;
        let p = c.pos;
        let actions = read_actions(c)?;
        let display = serde_json::to_string(&actions).expect("timer actions serialize");
        f.push(Field::new(
            "Timers",
            format!("{path}.audio_actions"),
            p..c.pos,
            Value::Text(display.clone()),
            display,
            false,
        ));
        let custom = on_off(c, f, "Timers", &format!("{path}.custom_stop"))?;
        if custom != 0 {
            source(c, f, "Timers", &format!("{path}.stop_condition"))?;
        }
        source(c, f, "Timers", &format!("{path}.counting_source"))?;
        c.record(path, start);
    }
    Ok(())
}
