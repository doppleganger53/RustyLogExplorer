use ethos_model::{crc16, open_zip_model, Model, SignalStatus, Value};
use std::{fs, io::Write};
use zip::{write::SimpleFileOptions, ZipWriter};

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

const PROFILES: [(u16, u8); 7] = [
    (0x0581, 51),
    (0x0581, 11),
    (0x0581, 15),
    (0x0581, 16),
    (0x0581, 17),
    (0x0581, 19),
    (0x1581, 19),
];

#[test]
fn original_screen_keys_sources_and_reserved_slots() {
    for (board, v) in PROFILES {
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
fn x20rs_163_persisted_fs3_precedes_both_lua_lists() {
    for state in [0, 4] {
        let mut b = fs::read(format!(
            "{}/../../../fixtures/models/m4/controls/x20rs-34-fs38-persist-{state}.bin",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let m = Model::parse(&b).unwrap();
        assert!(m.warnings().is_empty(), "{:?}", m.warnings());
        assert_eq!(m.to_bytes(), b);
        assert!(!m.supports_edits() && !m.supports_sensor_edits());
        let end = b.len() - 4; // Runtime counter follows the Lua lists.
        let controls = m.field("model.additional_controls").unwrap();
        assert_eq!(controls.range, end - 7..end - 5);
        assert_eq!(&b[controls.range.clone()], &[3, 1]);
        let saved = m.field("model.function_switches.stored_state").unwrap();
        assert_eq!(saved.range, end - 5..end - 4);
        assert_eq!(saved.typed, Value::Integer(state));
        assert!(!saved.editable);
        for (path, start) in [("lua.sources.count", end - 4), ("lua.tasks.count", end - 2)] {
            let count = m.field(path).unwrap();
            assert_eq!(count.range, start..start + 2);
            assert_eq!(count.typed, Value::Integer(0));
        }
        let graph = m.signal_graph();
        for (from, to) in [
            ("control:1581:function_switch:2", "variables[0]"),
            ("variables[0]", "mixes[0]"),
            ("mixes[0]", "channels[0]"),
        ] {
            assert!(
                graph
                    .links
                    .iter()
                    .any(|l| l.from == from && l.to == to && l.status == SignalStatus::Resolved),
                "{from} -> {to}"
            );
        }
        b.drain(end - 5..end);
        seal(&mut b);
        let error = Model::parse(&b).err().unwrap().to_string();
        assert!(
            error.contains("model.function_switches.stored_state"),
            "{error}"
        );
    }
}

#[test]
fn other_x20rs_163_control_pairs_keep_the_two_byte_layout() {
    let seed = include_bytes!("../../../../fixtures/models/m4/controls/x20rs-34-fs38.bin");
    for pair in [[3, 0], [1, 1], [3, 3]] {
        let mut b = seed.to_vec();
        let end = b.len() - 4;
        b[end - 6..end - 4].copy_from_slice(&pair);
        seal(&mut b);
        let m = Model::parse(&b).unwrap();
        assert!(m.field("model.function_switches.stored_state").is_none());
        assert_eq!(
            m.field("lua.sources.count").unwrap().range,
            end - 4..end - 2
        );
    }
}

fn with_tail(board: u16, v: u8, tail: &[u8]) -> Vec<u8> {
    let mut b = model(board, v);
    b.truncate(b.len() - 4);
    b.extend(tail);
    seal(&mut b);
    b
}

#[test]
fn switch_configurations_and_empty_lists() {
    for (board, v) in PROFILES {
        for (config, label) in [
            "6-Pos with OFF",
            "6-POS",
            "2 x 3-Pos",
            "6 x 2-Pos",
            "Momentary",
        ]
        .into_iter()
        .enumerate()
        {
            let tail = [config as u8, 0, 0, 0, 0, 0];
            let b = with_tail(board, v, &tail[..if v == 51 { 4 } else { 6 }]);
            let m = Model::parse(&b).unwrap();
            assert_eq!(m.to_bytes(), b);
            assert_eq!(
                m.field("model.function_switches.config").unwrap().value,
                label
            );
            assert_eq!(
                m.field("model.function_switches.persistent").unwrap().value,
                "Off"
            );
            assert!(m.field("model.function_switches.stored_state").is_none());
            if v == 51 {
                assert_eq!(m.decode_stop().unwrap().offset, b.len() - 2);
                assert!(m.field("lua.sources.count").is_none());
            } else {
                assert!(m.decode_stop().is_none());
                for key in ["lua.sources.count", "lua.tasks.count"] {
                    assert_eq!(m.field(key).unwrap().value, "0");
                }
            }
        }
    }
}

fn registrations() -> Vec<u8> {
    let mut tail = vec![3, 1, 42, 2, 0];
    tail.extend(b"FxSrc\0\0\0\x03\0abc");
    tail.extend(b"FxAlt\0\0\0\0\0");
    tail.extend(b"\x01\0FxTask\0\0\x02\0de");
    tail
}

#[test]
fn stored_state_and_ordered_registrations_are_inspection_only() {
    for (board, v) in PROFILES {
        let tail = if v == 51 {
            vec![3, 1, 42, 0, 0]
        } else {
            registrations()
        };
        let b = with_tail(board, v, &tail);
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("test.zip");
        let mut zip = ZipWriter::new(fs::File::create(&archive).unwrap());
        zip.start_file("models/test.bin", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&b).unwrap();
        zip.finish().unwrap();
        for m in [
            Model::parse(&b).unwrap(),
            open_zip_model(&archive, "models/test.bin").unwrap(),
        ] {
            assert_eq!(m.to_bytes(), b);
            assert!(!m.supports_edits());
            assert!(m.fields().iter().all(|f| !f.editable));
            assert!(m.save_copy(&dir.path().join("copy.bin"), &[]).is_err());
            assert_eq!(
                m.field("model.function_switches.persistent").unwrap().value,
                "On"
            );
            assert_eq!(
                m.field("model.function_switches.stored_state")
                    .unwrap()
                    .value,
                "42"
            );
            if v == 51 {
                assert_eq!(
                    m.decode_stop().unwrap().path,
                    "model.after_function_switches"
                );
                assert_eq!(
                    m.field("model.after_telemetry").unwrap().range,
                    b.len() - 2..b.len()
                );
                assert!(m.field("lua.sources.count").is_none());
                continue;
            }
            assert!(m.decode_stop().is_none());
            assert_eq!(m.field("lua.sources[0].key").unwrap().value, "FxSrc");
            assert_eq!(m.field("lua.sources[1].key").unwrap().value, "FxAlt");
            assert_eq!(m.field("lua.tasks[0].key").unwrap().value, "FxTask");
            assert_eq!(
                &b[m.field("lua.sources[0].configuration")
                    .unwrap()
                    .range
                    .clone()],
                b"abc"
            );
            assert_eq!(
                &b[m.field("lua.tasks[0].configuration").unwrap().range.clone()],
                b"de"
            );
        }
    }
}

#[test]
fn unverified_and_short_tails_keep_verified_prefix() {
    let mut tail = registrations();
    for end in 0..tail.len() {
        let b = with_tail(0x0581, 19, &tail[..end]);
        let m = Model::parse(&b).unwrap();
        assert!(m.decode_stop().is_some(), "cut at {end}");
        assert!(m.field("checklist.function_switches").is_some());
        assert_eq!(m.to_bytes(), b);
    }
    tail.push(99);
    for (i, value, path) in [
        (tail.len() - 1, 99, "model.after_lua"),
        (1, 2, "model.function_switches.flags"),
        (0, 5, "model.function_switches.config"),
        (0, 127, "model.function_switches.config"),
    ] {
        tail[i] = value;
        let b = with_tail(0x0581, 19, &tail);
        let m = Model::parse(&b).unwrap();
        let stop = m.decode_stop().unwrap();
        assert_eq!(stop.path, path);
        assert_eq!(stop.offset, b.len() - tail.len() + i);
        assert_eq!(
            m.field("model.after_telemetry").unwrap().range,
            stop.offset..b.len()
        );
        assert_eq!(m.to_bytes(), b);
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
