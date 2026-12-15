//! Original early screen headers use a single layout byte. Only dispatch the
//! widget forms measured in these formats. See docs/models/tail.md.
use super::{count, enumeration, fixed, Cursor, Field, Result};
use crate::sections_after;

pub(crate) fn decode(c: &mut Cursor<'_>, f: &mut Vec<Field>) -> Result<()> {
    let oldest = c.data[6] == 0;
    c.path = "model.after_telemetry".into();
    // Even with no screens, a count, selection and checklist must follow.
    if c.data.len() - c.pos < 2 + 1 + 13 {
        return Err(c.unsupported("incomplete early screen settings"));
    }
    if !oldest {
        for name in ["competition", "bluetooth"] {
            c.path = format!("telemetry.{name}");
            let p = c.pos;
            let raw = c.byte()?;
            let labels = if name == "competition" {
                ["Off", "On"]
            } else {
                ["None", "Telemetry"]
            };
            f.push(enumeration(
                "Telemetry",
                &c.path,
                p..c.pos,
                raw.into(),
                labels.get(raw as usize).copied(),
            ));
        }
    }
    for i in 0..count(c, f, "Screens", "screens", u16::MAX)? {
        let path = format!("screens[{i}]");
        let start = c.pos;
        let layout = c.byte()?;
        let label = match layout {
            0 => Some("1+3 with trims"),
            2 => Some("3x2"),
            _ => None,
        };
        f.push(enumeration(
            "Screens",
            format!("{path}.layout"),
            start..c.pos,
            layout.into(),
            label,
        ));
        let widgets = format!("{path}.widgets");
        for j in 0..count(c, f, "Screens", &widgets, u16::MAX)? {
            let widget = format!("{widgets}[{j}]");
            let start = c.pos;
            c.path = format!("{widget}.key");
            match c.data.get(start).copied() {
                Some(1) if oldest => {
                    if c.data.get(start..start + 8) != Some(&[1, 0, 0, 0, 0, 0, 0, 0]) {
                        return Err(c.unsupported("early bitmap widget key"));
                    }
                    c.bytes(8)?;
                    f.push(enumeration(
                        "Screens",
                        &c.path,
                        start..c.pos,
                        1,
                        Some("Bitmap"),
                    ));
                }
                Some(1) if c.data.get(start + 8..start + 10) != Some(&[0, 0]) => {
                    return Err(c.unsupported("early bitmap widget variant"));
                }
                Some(0 | 1 | 2 | 6 | 8) => sections_after::read_widget(c, f, &widget)?,
                Some(3 | 7) if !oldest => sections_after::read_widget(c, f, &widget)?,
                _ => return Err(c.unsupported("unverified early widget")),
            }
            c.record(widget, start);
        }
    }
    fixed(c, f, "Screens", "screens.selection", 1)?;
    sections_after::checklist(c, f)?;
    // A short tail previously left the verified checklist available for inspection.
    after_checklist(c, f, oldest).map_err(|error| match error {
        crate::Error::Invalid(_) => c.unsupported("incomplete early settings after checklist"),
        other => other,
    })
}

fn after_checklist(c: &mut Cursor<'_>, f: &mut Vec<Field>, oldest: bool) -> Result<()> {
    c.path = "model.function_switches.config".into();
    let start = c.pos;
    let labels = [
        "6-Pos with OFF",
        "6-POS",
        "2 x 3-Pos",
        "6 x 2-Pos",
        "Momentary",
    ];
    let raw = c
        .data
        .get(start)
        .ok_or_else(|| c.unsupported("missing function switch configuration"))?;
    let label = labels
        .get(*raw as usize)
        .ok_or_else(|| c.unsupported("unverified function switch configuration"))?;
    let config = c.byte()?;
    f.push(enumeration(
        "Model",
        &c.path,
        start..c.pos,
        config.into(),
        Some(label),
    ));

    c.path = "model.function_switches.flags".into();
    let start = c.pos;
    if matches!(c.data.get(start), Some(2..)) {
        return Err(c.unsupported("unverified function switch flags"));
    }
    let flags = c.byte()?;
    f.push(Field::number("Model", &c.path, start..c.pos, flags));
    f.push(enumeration(
        "Model",
        "model.function_switches.persistent",
        start..c.pos,
        (flags & 1).into(),
        Some(if flags & 1 == 1 { "On" } else { "Off" }),
    ));
    if flags & 1 == 1 {
        c.path = "model.function_switches.stored_state".into();
        let start = c.pos;
        let state = c.byte()?;
        f.push(Field::number("Model", &c.path, start..c.pos, state));
    }
    if oldest {
        c.path = "model.after_function_switches".into();
        return Err(c.unsupported("unverified settings after 0.0.51 function switches"));
    }
    sections_after::lua_registrations(c, f, "lua.sources")?;
    sections_after::lua_registrations(c, f, "lua.tasks")?;
    if c.pos != c.data.len() {
        c.path = "model.after_lua".into();
        return Err(c.unsupported("unverified trailing model bytes"));
    }
    Ok(())
}
