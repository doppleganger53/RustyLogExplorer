//! The first generation predates ordered free-mix actions and packed throttle limits.
use super::*;

pub(super) fn decode(
    c: &mut Cursor<'_>,
    f: &mut Vec<Field>,
    curves: &mut Vec<Range<usize>>,
) -> Result<()> {
    // Only the single, unnamed default mode with four zero trim values was verified.
    c.path = "flight_modes".into();
    let at = c.pos;
    if c.data.get(at..at + 15) != Some(&[1, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]) {
        return Err(c.unsupported("early flight mode or trim values"));
    }
    count(c, f, "Flight modes", "flight_modes", 1)?;
    let mode = c.pos;
    prefix::expected(c, 0)?;
    source(c, f, "Flight modes", "flight_modes[0].active_condition")?;
    fixed(c, f, "Flight modes", "flight_modes[0].parameters", 11)?;
    for leaf in ["fade_in", "fade_out"] {
        let start = c.pos;
        let raw = i64::from(c.byte()?);
        f.push(Field::new(
            "Flight modes",
            format!("flight_modes[0].{leaf}"),
            start..c.pos,
            Value::FixedPoint { raw, scale: 10 },
            format!("{} s", raw as f64 / 10.),
            false,
        ));
    }
    c.record("flight_modes[0]".into(), mode);
    for i in 0..count(c, f, "Mixes", "mixes", 120)? {
        let path = format!("mixes[{i}]");
        c.path = path.clone();
        let start = c.pos;
        let key = c.dword()?;
        let name = match key {
            1 => "Free",
            4 => "Ailerons",
            5 => "Elevators",
            6 => "Rudders",
            7 => "Flaps",
            16 => "Throttle",
            _ => return Err(c.unsupported("early mix type")),
        };
        f.push(enumeration(
            "Mixes",
            format!("{path}.key"),
            start..c.pos,
            key.into(),
            Some(name),
        ));
        prefix::expected(c, 1)?;
        label(c, f, "Mixes", &format!("{path}.name"), true)?;
        prefix::mode_mask(c, f, &path)?;
        source(c, f, "Mixes", &format!("{path}.active_condition"))?;
        if key == 16 {
            source(c, f, "Mixes", &format!("{path}.input"))?;
        }
        let curve = format!("{path}.curve");
        selector(c, f, &format!("{curve}.default"))?;
        for j in 0..count(c, f, "Mixes", &format!("{curve}.rates"), 120)? {
            let rate = format!("{curve}.rates[{j}]");
            selector(c, f, &format!("{rate}.curve"))?;
            source(c, f, "Mixes", &format!("{rate}.condition"))?;
        }
        c.path = path.clone();
        match key {
            1 => free(c, f, &path)?,
            4..=6 => {
                if key == 4 {
                    source(c, f, "Mixes", &format!("{path}.differential"))?;
                }
                if key != 4 {
                    prefix::mix_channels(c, f, &path, key)?;
                }
                source(c, f, "Mixes", &format!("{path}.weight"))?;
                for j in 0..count(c, f, "Mixes", &format!("{path}.rates"), 120)? {
                    for leaf in ["condition", "value"] {
                        source(c, f, "Mixes", &format!("{path}.rates[{j}].{leaf}"))?;
                    }
                }
                if key == 4 {
                    prefix::mix_channels(c, f, &path, key)?;
                }
                if key == 5 {
                    source(c, f, "Mixes", &format!("{path}.differential"))?;
                }
            }
            7 => {
                let n = prefix::mix_channels(c, f, &path, key)?;
                if !(1..=4).contains(&n) {
                    return Err(c.unsupported("flap destinations"));
                }
                for j in 0..n {
                    source(c, f, "Mixes", &format!("{path}.weights[{j}]"))?;
                }
                for _ in n..4 {
                    let at = c.pos;
                    if !matches!(c.data.get(at), Some(0x80..=0x82)) {
                        return Err(c.unsupported("unused flap weight"));
                    }
                    c.source()?;
                }
                source(c, f, "Mixes", &format!("{path}.input"))?;
                fixed(c, f, "Mixes", &format!("{path}.flags"), 2)?;
            }
            16 => throttle(c, f, &path)?,
            _ => unreachable!(),
        }
        c.record(path, start);
    }
    curve_table(c, f, curves)?;
    super::super::logic::switches(c, f)?;
    functions(c, f)?;
    if c.data.get(c.pos..c.pos + 2) != Some(&[0, 0]) {
        c.path = "trainer".into();
        return Err(c.unsupported("early trainer role"));
    }
    super::super::trainer::decode(c, f)?;
    timers(c, f)
}

fn selector(c: &mut Cursor<'_>, f: &mut Vec<Field>, path: &str) -> Result<()> {
    let old = c.data.get(c.pos).copied();
    super::super::curves::reference(c, f, path)?;
    if old != Some(1) {
        prefix::expected(c, 0x80)?;
    }
    Ok(())
}

fn free(c: &mut Cursor<'_>, f: &mut Vec<Field>, path: &str) -> Result<()> {
    prefix::mix_channels(c, f, path, 1)?;
    source(c, f, "Mixes", &format!("{path}.input"))?;
    let start = c.pos;
    let operation = c.byte()?;
    f.push(enumeration(
        "Mixes",
        format!("{path}.operation"),
        start..c.pos,
        operation.into(),
        ["Add", "Multiply", "Replace"]
            .get(usize::from(operation))
            .copied(),
    ));
    byte(c, f, "Mixes", &format!("{path}.inverted_outputs"))?;
    fixed(c, f, "Mixes", &format!("{path}.additional_flags"), 7)?;
    source(c, f, "Mixes", &format!("{path}.offset"))?;
    if count(c, f, "Mixes", &format!("{path}.rates"), 120)? != 0 {
        return Err(c.unsupported("early free mix rates"));
    }
    source(c, f, "Mixes", &format!("{path}.weight"))?;
    source(c, f, "Mixes", &format!("{path}.negative_weight"))?;
    Ok(())
}

fn throttle(c: &mut Cursor<'_>, f: &mut Vec<Field>, path: &str) -> Result<()> {
    prefix::mix_channels(c, f, path, 16)?;
    for state in ["cut", "hold"] {
        source(c, f, "Mixes", &format!("{path}.{state}.active_condition"))?;
        if state == "cut" {
            let at = c.pos;
            let value = c.word()? as i16;
            f.push(Field::number(
                "Mixes",
                format!("{path}.cut.trigger_value"),
                at..c.pos,
                value,
            ));
        }
        let at = c.pos;
        let value = if state == "cut" {
            i32::from(c.word()? as i16)
        } else {
            c.dword()? as i32
        };
        let field = if state == "cut" {
            "cut.idle_value"
        } else {
            "hold.value"
        };
        f.push(Field::number(
            "Mixes",
            format!("{path}.{field}"),
            at..c.pos,
            value,
        ));
        if state == "cut" {
            let p = c.pos;
            let flags = c.byte()?;
            f.push(
                Field::number("Mixes", format!("{path}.cut.sticky"), p..c.pos, flags & 1)
                    .projected(),
            );
        }
    }
    // The complete last word is lowPositionTrim. The newer inputTrim selector
    // has no separately verified storage in this format.
    let at = c.pos;
    let raw = c.dword()?;
    f.push(enumeration(
        "Mixes",
        format!("{path}.low_position_trim"),
        at..c.pos,
        raw.into(),
        match raw {
            0 => Some("Off"),
            1 => Some("On"),
            _ => None,
        },
    ));
    Ok(())
}

fn curve_table(
    c: &mut Cursor<'_>,
    f: &mut Vec<Field>,
    ranges: &mut Vec<Range<usize>>,
) -> Result<()> {
    for i in 0..count(c, f, "Curves", "curves", 50)? {
        let path = format!("curves[{i}]");
        c.path = path.clone();
        let start = c.pos;
        prefix::expected(c, 0)?;
        label(c, f, "Curves", &format!("{path}.name"), true)?;
        let at = c.pos;
        let kind = c.byte()?;
        let name = match kind {
            0 => "None",
            3 => "Custom",
            _ => return Err(c.unsupported("early curve type")),
        };
        f.push(enumeration(
            "Curves",
            format!("{path}.type"),
            at..c.pos,
            kind.into(),
            Some(name),
        ));
        if kind == 3 {
            let n = byte(c, f, "Curves", &format!("{path}.points.count"))?;
            if n != 3 || c.data.get(c.pos) != Some(&0) {
                return Err(c.unsupported("early curve grid"));
            }
            prefix::on_off(c, f, "Curves", &format!("{path}.easy_mode"))?;
            prefix::on_off(c, f, "Curves", &format!("{path}.smooth"))?;
            let p = c.pos;
            let mut points = Vec::new();
            for j in 0..n {
                let mut point = [0i8; 2];
                for (axis, v) in ["x", "y"].into_iter().zip(&mut point) {
                    let at = c.pos;
                    *v = c.byte()? as i8;
                    f.push(Field::new(
                        "Curves",
                        format!("{path}.points[{j}].{axis}"),
                        at..c.pos,
                        Value::FixedPoint {
                            raw: i64::from(*v),
                            scale: 1,
                        },
                        format!("{v}%"),
                        false,
                    ));
                }
                points.push(serde_json::json!({"x":point[0],"y":point[1]}));
            }
            let display = serde_json::json!(points).to_string();
            f.push(
                Field::new(
                    "Curves",
                    format!("{path}.points"),
                    p..c.pos,
                    Value::Array(points),
                    display,
                    false,
                )
                .summary(),
            );
        }
        ranges.push(start..c.pos);
    }
    Ok(())
}

fn functions(c: &mut Cursor<'_>, f: &mut Vec<Field>) -> Result<()> {
    const SECTION: &str = "Special functions";
    for i in 0..count(c, f, SECTION, "functions", 100)? {
        let path = format!("functions[{i}]");
        c.path = path.clone();
        let start = c.pos;
        let k = c.byte()?;
        let name = match k {
            1 => "Screenshot",
            3 => "Play audio",
            4 => "Play value",
            _ => return Err(c.unsupported("early special function")),
        };
        f.push(enumeration(
            SECTION,
            format!("{path}.key"),
            start..c.pos,
            k.into(),
            Some(name),
        ));
        prefix::expected(c, 1)?;
        prefix::on_off(c, f, SECTION, &format!("{path}.enabled"))?;
        source(c, f, SECTION, &format!("{path}.active_condition"))?;
        if k == 3 {
            label(c, f, SECTION, &format!("{path}.elements[0].audio"), false)?;
        }
        if k == 4 {
            source(c, f, SECTION, &format!("{path}.elements[0].source"))?;
        }
        if k != 1 {
            fixed(c, f, SECTION, &format!("{path}.timing"), 8)?;
        }
        c.record(path, start);
    }
    Ok(())
}

fn timers(c: &mut Cursor<'_>, f: &mut Vec<Field>) -> Result<()> {
    for i in 0..count(c, f, "Timers", "timers", 3)? {
        let path = format!("timers[{i}]");
        c.path = path.clone();
        let start = c.pos;
        prefix::expected(c, 0)?;
        label(c, f, "Timers", &format!("{path}.name"), true)?;
        let p = c.pos;
        let mode = c.byte()?;
        f.push(enumeration(
            "Timers",
            format!("{path}.mode"),
            p..c.pos,
            mode.into(),
            ["Up", "Down"].get(mode as usize).copied(),
        ));
        for suffix in ["start_value", "alarm_value"] {
            let p = c.pos;
            let n = c.dword()? as i32;
            f.push(Field::number(
                "Timers",
                format!("{path}.{suffix}"),
                p..c.pos,
                n,
            ));
        }
        byte(c, f, "Timers", &format!("{path}.flags"))?;
        let persist = byte(c, f, "Timers", &format!("{path}.persistent"))?;
        if persist == 1 {
            let p = c.pos;
            let n = c.dword()? as i32;
            f.push(Field::number(
                "Timers",
                format!("{path}.stored_value"),
                p..c.pos,
                n,
            ));
        } else if persist != 0 {
            return Err(c.unsupported("early timer persistence"));
        }
        source(c, f, "Timers", &format!("{path}.start_condition"))?;
        source(c, f, "Timers", &format!("{path}.reset_condition"))?;
        fixed(c, f, "Timers", &format!("{path}.audio_parameters"), 4)?;
        prefix::expected(c, 0)?;
        c.record(path, start);
    }
    Ok(())
}
