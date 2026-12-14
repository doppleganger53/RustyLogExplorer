use ethos_model::{crc16, open_zip_model, Model, Value};
use std::io::Write;

const S: &[u8] = include_bytes!("../../../../fixtures/models/m4/later/X20S.bin");
const RS: &[u8] = include_bytes!("../../../../fixtures/models/m4/later/X20RS.bin");

#[test]
fn native_164_saves_are_read_only_loose_and_archived() {
    let dir = tempfile::tempdir().unwrap();
    for (bytes, at) in [(S, 255), (RS, 274)] {
        let path = dir.path().join("model.bin");
        std::fs::write(&path, bytes).unwrap();
        let archive = dir.path().join("models.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
        zip.start_file("models/test.bin", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(bytes).unwrap();
        drop(zip.finish().unwrap());
        for m in [
            Model::open(&path).unwrap(),
            open_zip_model(&archive, "models/test.bin").unwrap(),
        ] {
            assert_eq!(m.to_bytes(), bytes);
            assert!(m.warnings().is_empty());
            assert!(!m.supports_edits());
            assert!(m.fields().iter().all(|f| !f.editable));
            assert!(m.save_decoded_copy(&dir.path().join("copy.bin")).is_err());
            assert!(m.save_copy(&dir.path().join("copy.bin"), &[]).is_err());
            assert!(!dir.path().join("copy.bin").exists());
            for (key, offset, value) in [
                ("flight_modes.count", 0, "2"),
                ("mixes[0].key", 16, "Free"),
                ("mixes[0].channels[0].index", 39, "0"),
                ("mixes[0].operation", 41, "Add"),
                ("mixes[0].actions[0].weight", 50, "100"),
            ] {
                let field = m.field(key).unwrap();
                assert_eq!(field.range.start, at + offset);
                assert_eq!(field.value, value);
            }
        }
    }
}

// Assemble a deliberately incomplete record stream from known section
// encodings. Only the two unmodified fixtures above are native saves.
fn historical(version: u8, protocol: u8, sub: u8) -> Vec<u8> {
    let mut b = b"FRSK\x01\x00\x01".to_vec();
    b.push(version);
    b.extend([0, 0, 0, 0, 0x81, 5, 0, 0]);
    b.extend(&S[16..85]);
    // Custom output, no offsets, literal limits, direct curve slot 0.
    b.extend([
        0, 0, 0, 0, 0x82, 0xe8, 3, 0x82, 0x18, 0xfc, 0x80, 1, 0, 0, 2,
    ]);
    if version >= 28 {
        b.push(0);
    }
    b.extend([99, 1, 1, b'A']);
    b.extend(&S[86..202]);
    b.extend([1, 1, 15, protocol, 0, 0, 0, 0, 0, 0, 16, 0]);
    b.extend([0; 8]);
    b.extend([0, sub, 0, 0, 0, 0, 0, 10]);
    if version <= 31 {
        b.extend([0, 10]);
    }
    b.push(0);
    b.extend(&S[255..285]);
    b.extend(0x55555u32.to_le_bytes());
    b.extend([if version <= 28 { 23 } else { 24 }, 1, 1, 0]);
    b.extend(&S[293..295]);
    b.extend([if version <= 28 { 21 } else { 22 }, 0, 2, 0]);
    b.extend(&S[296..309]);
    // Two easy-mode Y coordinates, then an unsupported logic switch.
    b.extend([1, 0, 0, 0, 3, 0x80, 2, 1, 0, 0x81, 10, 0x81, 246, 1, 0, 255]);
    if version != 22 {
        b.extend(123u32.to_le_bytes());
    }
    finish(b)
}

fn finish(mut b: Vec<u8>) -> Vec<u8> {
    let len = (b.len() - 16) as u32;
    b[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&b[16..]);
    b[14..16].copy_from_slice(&crc.to_le_bytes());
    b
}

#[test]
fn short_channel_multimodule_and_category_changes_have_independent_boundaries() {
    for v in [22, 23, 28, 31, 33, 34, 35] {
        let b = historical(v, 6, 3);
        let m = Model::parse(&b).unwrap();
        assert_eq!(m.to_bytes(), b);
        assert!(!m.supports_edits());
        assert_eq!(
            m.decode_stop().unwrap().path,
            "logic_switches[0]",
            "v{v} {:?}",
            m.warnings()
        );
        assert!(m.field("functions.count").is_none());
        assert_eq!(
            m.field("mixes[0].flight_mode_mask").unwrap().typed,
            Value::Integer(0x55555)
        );
        assert_eq!(m.field("channels[0].name").unwrap().value, "A");
        assert_eq!(m.field("rf.modules[1].legacy_options").is_some(), v <= 31);
        for (key, cat, options, member) in [
            ("mixes[0].active_condition", 24, 1, 1),
            ("mixes[0].input", 22, 0, 2),
        ] {
            let f = m.field(key).unwrap();
            assert_eq!(
                f.typed,
                Value::Source {
                    category: cat,
                    options,
                    member
                }
            );
            assert_eq!(b[f.range.start], cat - u8::from(v <= 28));
        }
        assert_eq!(
            m.field("curves[0].points[0].y").unwrap().value,
            if v <= 23 { "10%" } else { "1%" }
        );
        assert_eq!(
            m.field("model.runtime").map(|f| f.value.as_str()),
            (v != 22).then_some("123")
        );
    }
}

#[test]
fn verified_multi_tails_preserve_the_following_modes() {
    for (v, protocol, sub) in [
        (22, 6, 0),
        (22, 6, 2),
        (23, 21, 0),
        (28, 28, 0),
        (31, 21, 0),
        (33, 3, 0),
        (34, 15, 1),
        (33, 6, 0),
        (34, 6, 0),
        (34, 6, 1),
        (35, 28, 0),
    ] {
        let m = Model::parse(&historical(v, protocol, sub)).unwrap();
        assert_eq!(m.field("flight_modes.count").unwrap().value, "2");
        assert_eq!(m.field("mixes[0].name").unwrap().value, "Free mix");
    }
    let m = Model::parse(&historical(23, 21, 99)).unwrap();
    assert_eq!(m.decode_stop().unwrap().path, "rf.modules[1]");
    assert!(m.field("flight_modes.count").is_none());
}

#[test]
fn two_altitude_suffix_bytes_before_the_next_sensor_in_22_and_23() {
    for v in [22, 23, 28] {
        let mut b = historical(v, 6, 3);
        let logic = Model::parse(&b)
            .unwrap()
            .field("logic_switches.count")
            .unwrap()
            .range
            .start;
        b.truncate(logic);
        b.extend(&S[311..378]);
        b.extend(2u16.to_le_bytes());
        for (app, name) in [(0x0100u16, b'A'), (0x0110, b'B')] {
            b.extend([0, 0, 0, 0, 0, 1]);
            b.extend(app.to_le_bytes());
            b.extend([1, name]);
            b.extend([0; 12]);
            b.extend([0, 0]);
            if app == 0x0100 && v == 28 {
                b.push(0);
            }
        }
        let end = b.len();
        // Unsupported widget type after the two saved telemetry flags.
        b.extend([0, 0, 1, 0]);
        b.extend(7u64.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(255u64.to_le_bytes());
        if v != 22 {
            b.extend(123u32.to_le_bytes());
        }
        let b = finish(b);
        let m = Model::parse(&b).unwrap();
        assert_eq!(m.to_bytes(), b);
        assert_eq!(m.field("telemetry.sensors[1].name").unwrap().value, "B");
        assert_eq!(
            m.field("telemetry.sensors[1].parameters")
                .unwrap()
                .range
                .end,
            end
        );
        assert_eq!(m.decode_stop().unwrap().path, "screens[0].widgets[0].key");
    }
}

#[test]
fn rs_xjt_keeps_the_extra_pair_before_the_mode_list() {
    for version in [22, 23] {
        let mut b = b"FRSK\x01\x00\x01".to_vec();
        b.push(version);
        b.extend([0, 0, 0, 0, 0x81, 0x15, 0, 0]);
        b.extend(&RS[16..221]);
        b.extend([1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 16, 0]);
        b.extend([0; 33]);
        b.extend([0, 10, 0, 10, 0]);
        b.extend(&RS[274..290]);
        // Stop at an unsupported mix key after both modes.
        b.extend(255u32.to_le_bytes());
        b.extend([1, 0, 0, 0, 0, 0, 0]);
        if version == 23 {
            b.extend([0; 4]);
        }
        let m = Model::parse(&finish(b)).unwrap();
        assert_eq!(
            m.field("rf.modules[1].legacy_options").unwrap().range,
            268..270
        );
        assert_eq!(m.field("flight_modes.count").unwrap().range, 271..273);
        assert_eq!(m.decode_stop().unwrap().path, "mixes[0]");
    }
}
