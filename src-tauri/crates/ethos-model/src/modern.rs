//! X20RS 26.1.0 and 26.1.2 native model records.
use super::{
    legacy::{self, Cursor},
    prefix::{self, byte, expected, fixed, label, source},
    Field, Model, Result, Value,
};
use std::ops::Range;

pub(super) fn unverified_destinations<'a>(
    model: &Model,
    field: &'a Field,
) -> Option<(&'a str, &'static str)> {
    let id = field.path.strip_suffix(".channels.count")?;
    if model.board != 0x1581 || !id.starts_with("mixes[") {
        return None;
    }
    let Value::Integer(n @ 17..) = field.typed else {
        return None;
    };
    let Value::Enum { raw, .. } = model.field(&format!("{id}.key"))?.typed else {
        return None;
    };
    match (&model.bytes[5..8], raw, n) {
        ([0, 2, 20], 1, 24) => Some((id, "ETHOS 26.1.0 rejected this configuration.")),
        ([0, 2, 20 | 22], 31 | 32, _) => Some((
            id,
            "More than 16 destinations are unverified on this firmware.",
        )),
        _ => None,
    }
}

pub(super) fn decode(model: &mut Model) -> Result<()> {
    legacy::decode_with(model, settings)?;
    for field in &model.fields {
        if let Some((id, reason)) = unverified_destinations(model, field)
            .filter(|(id, _)| model.records.iter().any(|record| record.path == *id))
        {
            model.warnings.push(format!(
                "{id}: {} saved destinations. {reason} Only the stored relationships are shown.",
                field.value
            ));
        }
    }
    Ok(())
}

fn trainer_enum(
    c: &mut Cursor<'_>,
    f: &mut Vec<Field>,
    path: &str,
    labels: &[(u8, &str)],
) -> Result<u8> {
    let start = c.pos;
    let raw = c.byte()?;
    let label = labels
        .iter()
        .find(|(n, _)| *n == raw)
        .map(|(_, name)| *name);
    f.push(prefix::enumeration(
        "Trainer",
        path,
        start..c.pos,
        raw.into(),
        label,
    ));
    Ok(raw)
}

fn trainer(c: &mut Cursor<'_>, f: &mut Vec<Field>, link: &str) -> Result<()> {
    let path = format!("trainer.{link}");
    c.path = path.clone();
    // The link can retain its entire Master configuration while disabled.
    trainer_enum(
        c,
        f,
        &format!("{path}.mode"),
        &[(0, "Disabled"), (2, "Master")],
    )?;
    match trainer_enum(
        c,
        f,
        &format!("{path}.settings_type"),
        &[(0, "None"), (2, "Master")],
    )? {
        0 => return Ok(()),
        2 => {}
        _ => return Err(c.unsupported("trainer settings variant")),
    }
    source(c, f, "Trainer", &format!("{path}.condition"))?;
    for i in 0..16 {
        let row = format!("{path}.channels[{i}]");
        c.path = row.clone();
        trainer_enum(
            c,
            f,
            &format!("{row}.mode"),
            &[(0, "Off"), (1, "Add"), (2, "Replace")],
        )?;
        let p = c.pos;
        let weight = c.byte()? as i8;
        f.push(Field::number(
            "Trainer",
            format!("{row}.weight"),
            p..c.pos,
            weight,
        ));
        for name in ["destination", "active_condition"] {
            source(c, f, "Trainer", &format!("{row}.{name}"))?;
        }
    }
    Ok(())
}

fn settings(c: &mut Cursor<'_>, f: &mut Vec<Field>, curves: &mut Vec<Range<usize>>) -> Result<()> {
    if byte(c, f, "Model", "model.type")? != 0 {
        return Err(c.unsupported("aircraft category"));
    }
    byte(c, f, "Model", "model.category_options")?;
    label(c, f, "Model", "model.name", true)?;
    fixed(c, f, "Model", "model.bitmap", 16)?;
    for attr in ["module_types", "model_ids"] {
        for i in 0..2 {
            byte(c, f, "RF", &format!("rf.{attr}[{i}]"))?;
        }
    }
    fixed(c, f, "Model", "model.options", 4)?;
    source(c, f, "RF", "sport_connector.power_condition")?;
    expected(c, 0)?;
    trainer(c, f, "cable")?;
    trainer(c, f, "bluetooth")?;
    c.path = "bluetooth.last_connection".into();
    for _ in 0..8 {
        expected(c, 0)?;
    }
    c.path = "trainer.links".into();
    let links = byte(c, f, "Trainer", "trainer.links")?;
    match links {
        0 => {}
        1 => {
            let link = trainer_enum(c, f, "trainer.links[0]", &[(0, "Cable"), (1, "Bluetooth")])?;
            if link > 1 {
                return Err(c.unsupported("trainer link type"));
            }
        }
        _ => return Err(c.unsupported("trainer link list")),
    }
    fixed(c, f, "Model", "model.airframe_options", 6)?;
    super::trims::decode(c, f)?;
    let n = byte(c, f, "Trims", "cross_trims.count")?;
    for i in 0..n {
        byte(c, f, "Trims", &format!("cross_trims[{i}]"))?;
    }
    source(c, f, "Trims", "trims.instant_trim")?;
    prefix::channels(c, f)?;
    super::radio::decode(c, f)?;
    prefix::flight_modes(c, f)?;
    prefix::mixes(c, f)?;
    super::curves::decode(c, f, curves)?;
    super::logic::switches(c, f)?;
    super::variables::decode(c, f)?;
    prefix::functions(c, f)?;
    prefix::timers(c, f)
}

pub(crate) fn after_telemetry(c: &mut Cursor<'_>, f: &mut Vec<Field>) -> Result<()> {
    c.path = "telemetry.options".into();
    fixed(c, f, "Telemetry", "telemetry.additional_flags", 2)?;
    super::sections_after::screens(c, f)?;

    // The glasses display is separate from the main screens. Its source
    // widget has no title byte, unlike the regular Value widget.
    c.path = "glasses_screen".into();
    if c.bytes(10)? != [0, 1, 0, 0, 0, 0, 0, 0, 0, 0] {
        return Err(c.unsupported("glasses screen layout"));
    }
    let n = prefix::count(c, f, "Screens", "glasses_screen.widgets", 1)?;
    if n == 1 {
        let start = c.pos;
        let row = "glasses_screen.widgets[0]";
        c.path = row.into();
        if c.bytes(8)? != [2, 0, 0, 0, 0, 0, 0, 0] {
            return Err(c.unsupported("glasses widget type"));
        }
        f.push(prefix::enumeration(
            "Screens",
            format!("{row}.key"),
            start..c.pos,
            2,
            Some("Value"),
        ));
        source(c, f, "Screens", &format!("{row}.source"))?;
        c.record(row.into(), start);
    }
    fixed(c, f, "Screens", "glasses_screen.options", 2)?;
    super::sections_after::checklist(c, f)?;
    fixed(c, f, "Model", "model.additional_controls", 2)?;
    for path in ["lua.sources", "lua.tasks"] {
        prefix::count(c, f, "Lua", path, 0)?;
    }
    if c.pos != c.data.len() {
        c.path = "model.trailing".into();
        return Err(c.unsupported("unverified trailing model bytes"));
    }
    Ok(())
}
