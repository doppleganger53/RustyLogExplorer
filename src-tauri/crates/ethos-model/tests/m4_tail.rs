use ethos_model::{crc16, Model, Value};
use std::fs;

fn seal(b: &mut [u8]) {
    let len = (b.len() - 16) as u32;
    b[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&b[16..]);
    b[14..16].copy_from_slice(&crc.to_le_bytes());
}

fn model(board: u16, v: u8) -> Vec<u8> {
    let mut b = fs::read(format!(
        "{}/../../../fixtures/models/m4/tail/{board:04x}-{v}.prefix",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let key = |n: u8| [n, 0, 0, 0, 0, 0, 0, 0];
    let timer = if v == 51 { 19 } else { 20 };
    if v != 51 {
        b.extend([1, 0]);
    }
    b.extend([2, 0, 0, 4, 0]);
    b.extend(key(1));
    if v != 51 {
        b.extend([0, 0]);
    }
    b.extend(key(2));
    b.extend([timer, 0, 0, 0, 1]);
    b.extend(key(2));
    b.extend([timer + 1, 0, 3, 0, 0]);
    b.extend(key(0));
    b.extend([2, 6, 0]);
    b.extend(key(6));
    b.extend([1, 3, 4, 2, 7, 1, 3, 5, 6, 8]);
    b.extend([8, b't', b'e', b's', b't', 0, 0, 0, 1, 5, 0, 4, 13, 0, 1, 0]);
    if v == 51 {
        b.extend([0; 24]);
    } else {
        b.extend(key(7));
        b.extend([timer + 1, 0, 4, 0, 13, 0, 0, 0, 17, 1, 1]);
        b.extend(key(7));
        b.extend([
            timer + 1,
            0,
            4,
            0,
            0,
            12,
            0,
            0,
            87,
            0,
            0,
            0,
            253,
            255,
            255,
            255,
        ]);
        b.extend(key(3));
        b.extend([timer, 0, 0, 0, 0, 1]);
    }
    b.extend(key(2));
    b.extend([13, 0, 0, 0, 1]);
    let pots = if board == 0x0581 { 5 } else { 7 };
    b.extend([0, 86, 85, 85, 85, 0, 3, 0, 0, 0, pots, 5]);
    b.extend(vec![0; pots as usize - 1]);
    b.extend([176, 5, 1, 0xaa, 0xbb, 0xcc, 0xdd]);
    seal(&mut b);
    b
}

#[test]
fn original_screen_keys_sources_and_reserved_slots() {
    for (board, v) in [
        (0x0581, 51),
        (0x0581, 11),
        (0x0581, 15),
        (0x0581, 16),
        (0x0581, 17),
        (0x0581, 19),
        (0x1581, 19),
    ] {
        let b = model(board, v);
        let m = Model::parse(&b).unwrap();
        assert_eq!(m.to_bytes(), b);
        assert!(!m.supports_edits());
        assert_eq!(
            m.field("model.after_telemetry").unwrap().range,
            b.len() - 4..b.len(),
            "{:?}",
            m.warnings()
        );
        assert_eq!(m.field("telemetry.competition").is_some(), v != 51);
        let timer = m.field("screens[0].widgets[1].source").unwrap();
        assert_eq!(b[timer.range.start], if v == 51 { 19 } else { 20 });
        assert!(matches!(
            timer.typed,
            Value::Source {
                category: 21,
                member: 0,
                ..
            }
        ));
        assert!(matches!(
            m.field("screens[0].widgets[2].source").unwrap().typed,
            Value::Source {
                category: 22,
                member: 3,
                ..
            }
        ));
        assert_eq!(m.field("checklist.throttle_value").unwrap().value, "-80");
        assert_eq!(m.field("checklist.function_switches").unwrap().value, "261");
        let graph = m.dependencies();
        let links = |field: &str, target: &str| {
            graph
                .links
                .iter()
                .any(|l| l.field == field && l.target == target)
        };
        assert!(links("screens[1].widgets[0].channels[0]", "channels[3]"));
        assert!(!links("screens[1].widgets[0].channels[3]", "channels[0]"));
        assert!(links("screens[1].widgets[5].source", "logic_switches[0]"));
        if v != 51 {
            assert!(links(
                "screens[1].widgets[2].pause_condition",
                "logic_switches[0]"
            ));
            assert_eq!(
                m.field("screens[1].widgets[3].minimum").unwrap().value,
                "-3"
            );
            assert!(links("screens[1].widgets[4].source", "timers[0]"));
        }
    }
}

#[test]
fn unknown_widget_keeps_following_settings_opaque() {
    for v in [19, 51] {
        let mut b = model(0x0581, v);
        let start = Model::parse(&b)
            .unwrap()
            .field("screens[1].widgets[1].key")
            .unwrap()
            .range
            .start;
        b[start] = if v == 51 { 7 } else { 254 };
        seal(&mut b);
        let m = Model::parse(&b).unwrap();
        assert_eq!(
            m.field("model.after_telemetry").unwrap().range,
            start..b.len()
        );
        assert!(m.field("screens[1].widgets[5].source").is_none());
        assert!(m.field("checklist.switches").is_none());
        assert_eq!(m.to_bytes(), b);
    }
}
