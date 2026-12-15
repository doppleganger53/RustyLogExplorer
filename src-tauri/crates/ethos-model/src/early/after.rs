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
    c.path = "model.after_checklist".into();
    Err(c.unsupported("unverified settings after early checklist"))
}
