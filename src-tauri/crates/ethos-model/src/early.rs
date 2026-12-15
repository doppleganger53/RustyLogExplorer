//! Early model files. Read the original bytes in order, without upgrading them.
use super::{
    legacy::{self, Cursor},
    prefix::{self, byte, count, enumeration, fixed, label, source},
    Field, Model, Result, Value,
};
use std::ops::Range;
pub(crate) mod after;
mod v51;

pub(super) fn decode(model: &mut Model) -> Result<()> {
    legacy::decode_with(model, settings)
}

fn settings(c: &mut Cursor<'_>, f: &mut Vec<Field>, curves: &mut Vec<Range<usize>>) -> Result<()> {
    let oldest = c.data[6] == 0;
    let kind = c.byte()?;
    if kind != 0 {
        return Err(c.unsupported("early airframe category"));
    }
    f.push(enumeration("Model", "model.type", 16..17, 0, Some("Plane")));
    if !oldest {
        byte(c, f, "Model", "model.category_options")?;
    }
    label(c, f, "Model", "model.name", true)?;
    fixed(c, f, "Model", "model.bitmap", 16)?;
    for key in ["module_types", "model_ids"] {
        for i in 0..2 {
            byte(c, f, "RF", &format!("rf.{key}[{i}]"))?;
        }
    }
    fixed(
        c,
        f,
        "Model",
        "model.airframe_options",
        if oldest { 8 } else { 9 },
    )?;
    if oldest || c.data[7] == 11 {
        old_trims(c, f, oldest)?;
    } else {
        super::trims::decode(c, f)?;
    }
    let n = byte(c, f, "Trims", "cross_trims.count")?;
    for i in 0..n {
        byte(c, f, "Trims", &format!("cross_trims[{i}]"))?;
    }
    if !oldest {
        source(c, f, "Trims", "trims.instant_trim")?;
    }
    if matches!(c.data[7], 17 | 19) {
        prefix::channels(c, f)?;
    } else {
        fixed_channels(c, f, oldest)?;
    }
    super::radio::decode(c, f)?;
    if oldest {
        return v51::decode(c, f, curves);
    }
    prefix::flight_modes(c, f)?;
    prefix::mixes(c, f)?;
    super::curves::decode(c, f, curves)?;
    super::logic::switches(c, f)?;
    super::variables::decode(c, f)?;
    prefix::functions(c, f)?;
    super::trainer::decode(c, f)?;
    prefix::timers(c, f)
}

fn old_trims(c: &mut Cursor<'_>, f: &mut Vec<Field>, oldest: bool) -> Result<()> {
    let n = byte(c, f, "Trims", "trims.count")?;
    for i in 0..n {
        let path = format!("trims[{i}]");
        c.path = path.clone();
        byte(c, f, "Trims", &format!("{path}.step"))?;
        byte(c, f, "Trims", &format!("{path}.range"))?;
        let style = byte(c, f, "Trims", &format!("{path}.mode"))?;
        byte(c, f, "Trims", &format!("{path}.custom_step"))?;
        match style {
            0 => fixed(c, f, "Trims", &format!("{path}.parameters"), 4)?,
            1 if !oldest => {
                let n = byte(c, f, "Trims", &format!("{path}.lines.count"))?;
                for j in 0..n {
                    let at = c.pos;
                    let value = c.word()? as i16;
                    f.push(Field::number(
                        "Trims",
                        format!("{path}.lines[{j}].value"),
                        at..c.pos,
                        value,
                    ));
                }
            }
            _ => return Err(c.unsupported("early trim mode")),
        }
    }
    if !oldest && count(c, f, "Trims", "extra_trims", 5)? != 0 {
        return Err(c.unsupported("early additional trim"));
    }
    Ok(())
}

fn fixed_channels(c: &mut Cursor<'_>, f: &mut Vec<Field>, oldest: bool) -> Result<()> {
    for i in 0..64 {
        let path = format!("channels[{i}]");
        c.path = path.clone();
        prefix::on_off(c, f, "Outputs", &format!("{path}.invert"))?;
        for name in ["offset_1", "offset_2"] {
            byte(c, f, "Outputs", &format!("{path}.{name}"))?;
        }
        for name in ["limit_max", "limit_min", "center"] {
            let at = c.pos;
            let raw = i64::from(c.word()? as i16);
            f.push(Field::new(
                "Outputs",
                format!("{path}.{name}"),
                at..c.pos,
                Value::FixedPoint { raw, scale: 10 },
                format!("{}%", raw as f64 / 10.0),
                false,
            ));
        }
        fixed(
            c,
            f,
            "Outputs",
            &format!("{path}.parameters"),
            if oldest { 7 } else { 6 },
        )?;
        label(c, f, "Outputs", &format!("{path}.name"), true)?;
    }
    Ok(())
}

pub(crate) fn variant(c: &mut Cursor<'_>, f: &mut Vec<Field>, path: &str, key: u32) -> Result<()> {
    if key == 1 {
        prefix::mix_channels(c, f, path, key)?;
        source(c, f, "Mixes", &format!("{path}.input"))?;
        let at = c.pos;
        let operation = c.byte()?;
        f.push(enumeration(
            "Mixes",
            format!("{path}.operation"),
            at..c.pos,
            operation.into(),
            ["Add", "Multiply", "Replace"]
                .get(usize::from(operation))
                .copied(),
        ));
        byte(c, f, "Mixes", &format!("{path}.inverted_outputs"))?;
        fixed(c, f, "Mixes", &format!("{path}.additional_flags"), 7)?;
        return prefix::free_actions(c, f, path);
    }
    prefix::mix_curve(c, f, &format!("{path}.curve"))?;
    let n = prefix::mix_channels(c, f, path, key)?;
    if !(1..=4).contains(&n) {
        return Err(c.unsupported("early mix destination count"));
    }
    for i in 0..n {
        source(c, f, "Mixes", &format!("{path}.weights[{i}]"))?;
    }
    if c.data[7] < 19 {
        // Firmware discards the unused weight slots on conversion. They must
        // not contribute saved references to the active signal graph.
        let start = c.pos;
        let references = c.references.len();
        for _ in n..4 {
            let result = c.source();
            c.references.truncate(references);
            result?;
        }
        if start != c.pos {
            f.push(Field::opaque(
                "Mixes",
                format!("{path}.unused_weights"),
                start..c.pos,
            ));
        }
    }
    if matches!(key, 7 | 22) {
        source(c, f, "Mixes", &format!("{path}.input"))?;
        if key == 7 {
            fixed(c, f, "Mixes", &format!("{path}.flags"), 2)?;
        }
    }
    Ok(())
}
