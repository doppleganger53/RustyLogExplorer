use ethos_model::{crc16, Model, SignalRole};

// Synthetic 0.1.34 stream, inserting a gyro before the fixture's Free mix.
// ETHOS 26.2.0 reported these settings as heli_gyro. ETHOS 1.6.8
// retained the payload up to the runtime when upgrading to 0.1.37.
fn gyro(version: u8, outputs: u8) -> Vec<u8> {
    let mut b = include_bytes!("../../../../fixtures/models/m4/later/X20S.bin").to_vec();
    b[7] = version;
    b[269] = 2;
    b.splice(
        271..271,
        [
            24, 0, 0, 0, 1, 0, 255, 255, 255, 255, 1, 0, 0, 0, 1, 129, 33, 1, 0, 1, 129, 44, 1, 0,
            0, 0, // Expo 33, one conditional Expo 44.
            outputs, 12, 129, 224, 8, 0, 2, 0, // CH12, weight -32, analog member 2.
        ],
    );
    let len = (b.len() - 16) as u32;
    b[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&b[16..]);
    b[14..16].copy_from_slice(&crc.to_le_bytes());
    b
}

#[test]
fn gyro_uses_explicit_source_after_weight_and_preserves_next_mix() {
    let b = gyro(34, 1);
    let m = Model::parse(&b).unwrap();
    assert_eq!(m.to_bytes(), b);
    assert!(!m.supports_edits());
    assert!(m.warnings().is_empty(), "{:?}", m.warnings());
    for (path, expected) in [
        ("mixes[0].key", "Helicopter gyro"),
        ("mixes[0].curve.default.exponent", "33"),
        ("mixes[0].curve.rates[0].curve.exponent", "44"),
        ("mixes[0].channels[0].index", "12"),
        ("mixes[0].weights[0]", "-32"),
        ("mixes[1].key", "Free"),
    ] {
        assert_eq!(m.field(path).unwrap().value, expected, "{path}");
    }
    assert_eq!(m.field("mixes[0].input").unwrap().range, 301..305);
    let g = m.signal_graph();
    assert!(g.links.iter().any(|l| l.from == "control:0581:analog:2"
        && l.field == "mixes[0].input"
        && l.role == SignalRole::Value
        && l.to == "mixes[0]"));
    assert!(g.links.iter().any(|l| l.from == "mixes[0]"
        && l.role == SignalRole::Destination
        && l.to == "channels[11]"));
}

#[test]
fn unsupported_gyro_shapes_stop_before_following_fields() {
    for b in [gyro(35, 1), gyro(34, 0), gyro(34, 2)] {
        let m = Model::parse(&b).unwrap();
        assert_eq!(m.to_bytes(), b);
        assert_eq!(m.decode_stop().unwrap().path, "mixes[0]");
        assert!(m.field("mixes[0].input").is_none());
        assert!(m.field("mixes[1].key").is_none());
    }
}
