//! RF module records in model format 0.1.37.
use super::legacy::Cursor;
use super::prefix::{byte, enumeration, expected, fixed, source};
use super::{Field, Result, Value};

pub(crate) fn module_name(kind: u8) -> Option<&'static str> {
    Some(match kind {
        2 => "XJT Lite",
        5 => "R9M Lite",
        6 => "R9M Lite ACCESS",
        7 => "R9M Lite Pro ACCESS",
        8 => "X20S internal module",
        10 => "Twin Lite Pro",
        11 => "X20 Pro AW internal module",
        12 => "X20RS internal module",
        13 => "PPM",
        15 => "Multimodule",
        18 => "SBUS",
        _ => return None,
    })
}

fn protocol_name(kind: u8, protocol: u8) -> Option<&'static str> {
    match kind {
        2 => ["D16", "D8", "LR12"].get(usize::from(protocol)).copied(),
        5 => ["FCC", "EU", "FLEX 868MHz", "FLEX 915MHz"]
            .get(usize::from(protocol))
            .copied(),
        6 | 7 if protocol == 0 => Some("ACCESS"),
        10 => ["ACCESS", "ACCST D16", "ELRS", "TW Mode"]
            .get(usize::from(protocol))
            .copied(),
        11 => ["ACCESS/ACCST D16", "TD Mode", "TW Mode"]
            .get(usize::from(protocol))
            .copied(),
        15 if protocol == 6 => Some("Spektrum"),
        15 if protocol == 28 => Some("FlySky AFHDS 2A"),
        _ => None,
    }
}

fn fixed_label(c: &mut Cursor<'_>, fields: &mut Vec<Field>, path: &str) -> Result<()> {
    let start = c.pos;
    let bytes = c.bytes(8)?;
    let end = bytes.iter().position(|v| *v == 0).unwrap_or(bytes.len());
    let field = match std::str::from_utf8(&bytes[..end]) {
        Ok(s) => Field::new("RF", path, start..c.pos, Value::Text(s.into()), s, false),
        Err(_) => Field::opaque("RF", path, start..c.pos),
    };
    fields.push(field);
    Ok(())
}

fn display_range(first: u8, last: u8) -> String {
    format!("CH{first}-CH{last}")
}

pub(crate) fn decode(c: &mut Cursor<'_>, fields: &mut Vec<Field>) -> Result<()> {
    module(c, fields, 0)?;
    module(c, fields, 1)
}

pub(crate) fn module(c: &mut Cursor<'_>, fields: &mut Vec<Field>, slot: usize) -> Result<()> {
    let root = format!("rf.modules[{slot}]");
    c.path = root.clone();
    expected(c, 1)?;
    let enabled_at = c.pos;
    let enabled = c.byte()?;
    let type_at = c.pos;
    let kind = c.byte()?;
    fields.push(enumeration(
        "RF",
        format!("{root}.type"),
        type_at..c.pos,
        kind.into(),
        module_name(kind),
    ));
    if module_name(kind).is_none()
        || (kind == 8 && (slot != 0 || c.data.get(12..14) != Some(&[0x81, 0x05])))
    {
        return Err(c.unsupported(&format!("RF module type {kind}")));
    }
    if kind == 15 && slot != 1 {
        return Err(c.unsupported("internal RF module type 15"));
    }
    let protocol_at = c.pos;
    let protocol = c.byte()?;
    let version = c.data.get(5..8);
    let historical_multi = kind == 15
        && matches!(
            version,
            Some([0, 0, 51] | [0, 1, 11 | 15 | 16 | 17 | 19 | 22 | 23 | 28 | 31])
        );
    // Labels follow FrSky's pinned multi registration. Older records
    // have a distinct tail and only the tested variants may advance.
    let protocol_label = match (kind, protocol, version) {
        (15, 3, Some([0, 0, 51] | [0, 1, 11 | 15 | 16 | 19 | 33 | 34])) => Some("FrSky D8"),
        (15, 21, Some([0, 1, 19 | 22 | 23 | 31 | 33 | 34])) => Some("Futaba/SFHSS"),
        (15, 21, Some([0, 1, 37])) if c.data.get(12..14) == Some(&[0x81, 0x15]) => {
            Some("Futaba/SFHSS")
        }
        (15, 15, Some([0, 1, 34])) => Some("FrskyX"),
        (15, 28, Some([0, 0, 51] | [0, 1, 17])) => None,
        _ => protocol_name(kind, protocol),
    };
    fields.push(enumeration(
        "RF",
        format!("{root}.protocol"),
        protocol_at..c.pos,
        protocol.into(),
        protocol_label,
    ));
    if kind == 15 && protocol_label.is_none() {
        return Err(c.unsupported(&format!("Multimodule protocol {protocol}")));
    }
    byte(c, fields, "RF", &format!("{root}.power"))?;
    fixed(c, fields, "RF", &format!("{root}.flags"), 4)?;
    let channels_at = c.pos;
    let from = byte(c, fields, "RF", &format!("{root}.channels_start"))?;
    let count = byte(c, fields, "RF", &format!("{root}.channels_count"))?;
    byte(c, fields, "RF", &format!("{root}.frequency"))?;
    fixed_label(c, fields, &format!("{root}.registration_id"))?;
    let failsafe_at = c.pos;
    let failsafe = c.byte()?;
    let failsafe_label = if matches!((kind, protocol), (2, 0) | (15, 28)) {
        ["Not set", "Hold", "Custom", "No pulses", "Receiver"]
            .get(usize::from(failsafe))
            .copied()
    } else {
        None
    };
    fields.push(enumeration(
        "RF",
        format!("{root}.failsafe_mode"),
        failsafe_at..c.pos,
        failsafe.into(),
        failsafe_label,
    ));
    if kind == 15 {
        // External Multimodule settings replace the three receiver names.
        let sub = byte(c, fields, "RF", &format!("{root}.subprotocol"))?;
        let supported = match (protocol, version) {
            (3 | 21, _) => sub == 0,
            (15, _) => sub == 1,
            (6, Some([0, 1, 22 | 28 | 33])) => matches!(sub, 0 | 2 | 3),
            (6, Some([0, 1, 34])) => sub <= 3,
            (6, Some([0, 1, 19 | 23 | 35])) => matches!(sub, 2 | 3),
            (6, _) if historical_multi => sub == 3,
            (28, Some([0, 1, 11..=35])) => sub == 0,
            (6 | 28, _) => sub <= 5,
            _ => false,
        };
        if !supported {
            return Err(c.unsupported(&format!("Multimodule subprotocol {sub}")));
        }
        let start = c.pos;
        let options = c.dword()?;
        fields.push(Field::number(
            "RF",
            format!("{root}.options"),
            start..c.pos,
            options,
        ));
    } else {
        for receiver in 0..3 {
            fixed_label(c, fields, &format!("{root}.receivers[{receiver}]"))?;
        }
    }

    // The JSON oracle materializes three radio bands for every module.
    // The original file stores only the bands assigned to that module.
    let bands: &[u8] = match kind {
        11 | 12 => &[0, 1, 2],
        8 => &[0, 1],
        10 => &[0, 2],
        _ => &[0],
    };
    for band in bands {
        let band_path = format!("{root}.bands[{band}]");
        if bands.len() > 1 {
            super::prefix::on_off(c, fields, "RF", &format!("{band_path}.enabled"))?;
        }
        byte(c, fields, "RF", &format!("{band_path}.antenna"))?;
        byte(c, fields, "RF", &format!("{band_path}.power"))?;
    }
    if bands.len() > 1 {
        byte(c, fields, "RF", &format!("{root}.extra_options"))?;
    }
    let historical_xjt = slot == 1
        && kind == 2
        && protocol == 0
        && matches!(version, Some([0, 0, 51] | [0, 1, 22 | 23]));
    if historical_xjt
        && !matches!(
            (version, c.data.get(12..14)),
            (Some([0, 0, 51]), Some([0x81, 0x05])) | (Some([0, 1, 22 | 23]), Some([0x81, 0x15]))
        )
    {
        return Err(c.unsupported("unverified historical XJT module"));
    }
    if historical_multi || historical_xjt {
        fixed(c, fields, "RF", &format!("{root}.legacy_options"), 2)?;
    }
    source(c, fields, "RF", &format!("{root}.racing_mode_condition"))?;

    fields.push(enumeration(
        "RF",
        format!("{root}.enabled"),
        enabled_at..enabled_at + 1,
        enabled.into(),
        match enabled {
            0 => Some("Off"),
            1 => Some("On"),
            _ => None,
        },
    ));

    if slot == 1 && matches!(kind, 13 | 18) {
        let min_count = if kind == 13 { 4 } else { 16 };
        if (min_count..=16).contains(&count) && u16::from(from) + u16::from(count) <= 64 {
            let span = display_range(from + 1, from + count);
            fields.push(
                Field::new(
                    "RF",
                    format!("{root}.channel_range"),
                    channels_at..channels_at + 2,
                    Value::Text(span.clone()),
                    span,
                    false,
                )
                .summary(),
            );
        }
    }
    Ok(())
}

#[test]
fn historical_external_module_boundaries_preserve_the_racing_source() {
    for (version, board, kind, protocol, sub, size) in [
        ([0, 0, 51], 0x0581u16, 15, 3, 0, 31),
        ([0, 1, 19], 0x0581, 15, 6, 2, 31),
        ([0, 1, 22], 0x1581, 2, 0, 0, 50),
        ([0, 1, 23], 0x0581, 15, 21, 0, 31),
        ([0, 1, 28], 0x0581, 15, 6, 0, 31),
        ([0, 1, 31], 0x0581, 15, 28, 0, 31),
        ([0, 1, 33], 0x1581, 15, 3, 0, 29),
        ([0, 1, 34], 0x1581, 15, 15, 1, 29),
        ([0, 1, 35], 0x1581, 15, 6, 3, 29),
    ] {
        let mut data = vec![0; 16 + size];
        data[5..8].copy_from_slice(&version);
        data[12..14].copy_from_slice(&board.to_le_bytes());
        data[16..20].copy_from_slice(&[1, 1, kind, protocol]);
        data[16 + 21] = sub;
        data[16 + size - 3..16 + size - 1].copy_from_slice(&[0, 10]);
        let mut c = Cursor {
            data: &data,
            pos: 16,
            path: String::new(),
            records: vec![],
            references: vec![],
        };
        let mut fields = vec![];
        module(&mut c, &mut fields, 1).unwrap();
        let condition = fields
            .iter()
            .find(|field| field.path == "rf.modules[1].racing_mode_condition")
            .unwrap();
        assert_eq!(condition.range, data.len() - 1..data.len());
        assert_eq!(c.pos, data.len());
    }
}
