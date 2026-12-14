use ethos_model::{crc16, open_zip_model, Model, Value};
use std::{fs, io::Write};
use zip::{write::SimpleFileOptions, ZipWriter};

fn seal(b: &mut [u8]) {
    let n = (b.len() - 16) as u32;
    b[8..12].copy_from_slice(&n.to_le_bytes());
    let crc = crc16(&b[16..]);
    b[14..16].copy_from_slice(&crc.to_le_bytes());
}

// Synthetic records through the last verified boundary. The suffix is a sentinel,
// not an attempt to produce a firmware-loadable model.
fn fixture(board: u16, version: u8) -> Vec<u8> {
    let oldest = version == 51;
    let mut b = b"FRSK".to_vec();
    b.extend([1, 0, u8::from(!oldest), version, 0, 0, 0, 0]);
    b.extend(board.to_le_bytes());
    b.extend([0, 0, 0]);
    if !oldest {
        b.push(0);
    }
    b.extend([2, b'Q', b'A']);
    b.extend([0; 16]);
    let internal = if board == 0x0581 { 8 } else { 12 };
    b.extend([internal, 255, 1, 2]);
    b.extend(vec![0; if oldest { 8 } else { 9 }]);
    b.push(4);
    for _ in 0..4 {
        if oldest || version == 11 {
            b.extend([2, 25, 0, 2, 0, 0, 0, 0]);
        } else {
            b.extend([2, 25, 0, 2, 1, 0, 0]);
        }
    }
    if !oldest {
        b.extend([0, 0]);
    }
    b.extend([4, 0, 1, 2, 3]);
    if !oldest {
        b.push(0);
    }
    if matches!(version, 17 | 19) {
        b.extend([
            0, 1, 128, 128, 130, 232, 3, 130, 24, 252, 128, 1, 0, 0, 0, 42, 0, 1, b'O',
        ]);
        b.extend([1; 63]);
    } else {
        for i in 0..64 {
            b.extend([1, 13, 244, 188, 3, 59, 252, 23, 0, 1, 0, 0, 0]);
            if oldest {
                b.push(128);
            }
            b.extend([0, 0]);
            if i == 0 {
                b.extend([1, b'O']);
            } else {
                b.push(0);
            }
        }
    }
    for (module, width) in [
        (internal, if internal == 8 { 53 } else { 56 }),
        (if oldest { 2 } else { 10 }, if oldest { 50 } else { 53 }),
    ] {
        b.extend([1, 0, module]);
        b.extend(vec![0; width - 3]);
    }
    if oldest {
        b.extend([1, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    } else {
        b.extend([1, 0, 0, 0, 0, 0, 128, 128]);
    }
    b.extend([1, 0, 4, 0, 0, 0, 1, 1, b'A', 1, 0, 0, 0, 10, 0, 9, 0]);
    if oldest {
        b.extend([1, 129, 46, 0, 0, 129, 21, 129, 91, 0, 0, 1, 25]);
        b.extend([1, 0, 0, 1, b'C', 3, 3, 0, 1, 156, 10, 0, 20, 100, 50]);
        b.extend([
            1, 0, 15, 1, 1, 2, 10, 3, 0, 10, 0, 17, 0, 129, 10, 128, 10, 0, 15, 0, 1, b'K', 1, 10,
            0,
        ]);
        b.extend([1, 0, 4, 1, 1, 13, 0, 0, 0, 20, 0, 6, 0]);
        b.extend([0; 8]);
    } else {
        b.extend([1, 129, 46, 0, 0, 1, 25, 129, 91, 0, 0, 0, 129, 21]);
        b.extend([
            1, 0, 0, 1, b'C', 3, 128, 5, 1, 1, 129, 156, 129, 177, 129, 11, 129, 75, 129, 100,
        ]);
        b.extend([
            1, 0, 10, 1, 1, 2, 3, 4, 2, 0, 10, 0, 5, 0, 12, 0, 3, 0, 1, 0, 0, 0, 1, b'K', 1,
        ]);
        if version < 19 {
            b.push(7);
        } else {
            b.extend([1, 1]);
        }
        b.extend([1, b'M']);
        b.extend([
            1, 0, 0, 1, b'V', 129, 55, 0, 0, 129, 156, 129, 100, 1, 0, 10, 0, 3, 0, 0, 129, 14,
        ]);
        b.extend([1, 0, 1, 1, 1, 13, 0, 0, 0]);
    }
    b.extend([
        0, 0, 1, 0, 0, 1, b'T', 1, 180, 0, 0, 0, 60, 0, 0, 0, 0, 0, 10, 0, 5, 0, 12, 0, 3, 0,
    ]);
    if oldest {
        b.extend([120, 0, 30, 1, 0]);
    } else {
        b.extend([0, 0, 1, 13, 0, 2, 0, 8, 0, 2, 0]);
    }
    b.extend([0, 0, 0xaa, 0xbb, 0xcc, 0xdd]);
    seal(&mut b);
    b
}

#[test]
fn early_layouts_preserve_order_and_sources_for_loose_and_zip() {
    for (board, v) in [
        (0x0581, 51),
        (0x0581, 11),
        (0x0581, 15),
        (0x0581, 16),
        (0x0581, 17),
        (0x0581, 19),
        (0x1581, 19),
    ] {
        let bytes = fixture(board, v);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.bin");
        fs::write(&path, &bytes).unwrap();
        let archive = dir.path().join("test.zip");
        let mut zip = ZipWriter::new(fs::File::create(&archive).unwrap());
        zip.start_file("models/test.bin", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&bytes).unwrap();
        zip.finish().unwrap();
        for m in [
            Model::open(&path).unwrap(),
            open_zip_model(&archive, "models/test.bin").unwrap(),
        ] {
            assert_eq!(m.to_bytes(), bytes);
            assert!(!m.supports_edits());
            assert!(m.fields().iter().all(|f| !f.editable));
            assert!(m.save_copy(&dir.path().join("copy.bin"), &[]).is_err());
            assert!(m.field("model.runtime").is_none());
            assert_eq!(
                m.decode_stop().unwrap().offset,
                bytes.len() - 4,
                "{board:X} {v}: {:?}",
                m.warnings()
            );
            assert_eq!(m.field("channels[0].name").unwrap().value, "O");
            assert_eq!(m.field("mixes[0].channels[0].index").unwrap().value, "25");
            assert_eq!(m.field("mixes[0].weight").unwrap().value, "91");
            assert_eq!(
                m.field("logic_switches[0].delay_on").unwrap().value,
                "0.1 s"
            );
            assert_eq!(m.field("timers[0].start_value").unwrap().value, "180");
            assert!(matches!(
                m.field("functions[0].active_condition").unwrap().typed,
                Value::Source {
                    category: 13,
                    member: 0,
                    ..
                }
            ));
            if v == 51 {
                let f = m.field("functions[0].elements[0].source").unwrap();
                assert!(matches!(
                    f.typed,
                    Value::Source {
                        category: 22,
                        member: 6,
                        ..
                    }
                ));
                assert_eq!(bytes[f.range.start], 20);
                assert_eq!(m.field("curves[0].points[2].y").unwrap().value, "50%");
            } else {
                assert_eq!(m.field("variables[0].default").unwrap().value, "55");
                assert_eq!(m.field("curves[0].points[2].y").unwrap().value, "11%");
            }
        }
    }
}

#[test]
fn unsupported_record_stops_before_plausible_following_bytes() {
    for v in [51, 11, 15, 16, 17, 19] {
        let mut bytes = fixture(0x0581, v);
        let at = Model::parse(&bytes)
            .unwrap()
            .field("mixes[0].key")
            .unwrap()
            .range
            .start;
        bytes[at] = 255;
        seal(&mut bytes);
        let m = Model::parse(&bytes).unwrap();
        assert!(m.field("curves.count").is_none());
        assert!(!m.telemetry_coverage().is_complete());
        assert_eq!(m.to_bytes(), bytes);
        bytes[at] ^= 1;
        assert!(Model::parse(&bytes).is_err());
    }
}

#[test]
fn a_reversed_fixed_output_without_a_name_or_consumer_is_still_configured() {
    for version in [51, 11, 15, 16] {
        let model = Model::parse(&fixture(0x0581, version)).unwrap();
        assert_eq!(model.field("channels[55].name").unwrap().value, "");
        assert_eq!(model.field("channels[55].invert").unwrap().value, "On");
        assert!(model
            .signal_graph()
            .nodes
            .iter()
            .any(|node| node.id == "channels[55]"));
    }
}

#[test]
fn v51_fades_and_throttle_tail_have_independent_original_ranges() {
    let mut bytes = fixture(0x0581, 51);
    let original = Model::parse(&bytes).unwrap();
    let count = original.field("mixes.count").unwrap().range.start;
    let first = original.field("mixes[0].key").unwrap().range.start;
    bytes[count - 2..count].copy_from_slice(&[5, 255]);
    bytes[count] = 2;
    let mut throttle = vec![
        16, 0, 0, 0, 1, 0, 255, 255, 255, 255, 1, 0, 0, 0, 8, 0, 2, 0, 0, 128, 0, 0, 1, 3, 0, 171,
        255, 156, 255, 1, 0,
    ];
    let hold = first + throttle.len();
    throttle.extend((-65_636i32).to_le_bytes());
    throttle.extend(1u32.to_le_bytes());
    bytes.splice(first..first, throttle);
    seal(&mut bytes);
    let m = Model::parse(&bytes).unwrap();
    for (leaf, at, raw) in [("fade_in", count - 2, 5), ("fade_out", count - 1, 255)] {
        let f = m.field(&format!("flight_modes[0].{leaf}")).unwrap();
        assert_eq!(f.range, at..at + 1);
        assert!(matches!(f.typed, Value::FixedPoint {raw: n,scale:10} if n == raw));
    }
    let value = m.field("mixes[0].hold.value").unwrap();
    assert_eq!(value.range, hold..hold + 4);
    assert_eq!(value.value, "-65636");
    let trim = m.field("mixes[0].low_position_trim").unwrap();
    assert_eq!(trim.range, hold + 4..hold + 8);
    assert_eq!(trim.value, "On");
    assert!(m.field("mixes[0].input_trim").is_none());
    assert_eq!(m.field("mixes[1].key").unwrap().range.start, hold + 8);
    assert_eq!(m.to_bytes(), bytes);
    let graph = m.signal_graph();
    assert_eq!(
        graph.coverage.partial_mix_reasons["mixes[0]"],
        ["Throttle input trim unverified in 0.0.51"]
    );
    assert!(graph
        .links
        .iter()
        .any(|link| link.field == "mixes[0].input"));
    bytes[hold + 4] = 2;
    seal(&mut bytes);
    let unknown = Model::parse(&bytes).unwrap().signal_graph();
    assert!(unknown.coverage.partial_mix_reasons["mixes[0]"]
        .iter()
        .any(|reason| reason == "Unknown low-position trim setting"));
}
