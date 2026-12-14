use ethos_model::{crc16, Edit, Model, ReferenceStatus, TelemetryCoverage, Value};

const ONE: &[u8] = include_bytes!("../../../../fixtures/models/decoder/threshold/pressure-one.bin");
const MAX: &[u8] = include_bytes!("../../../../fixtures/models/decoder/threshold/pressure-max.bin");
const SIGNED: &[u8] =
    include_bytes!("../../../../fixtures/models/decoder/threshold/signed-boundaries.bin");
const CONTEXTS: &[u8] =
    include_bytes!("../../../../fixtures/models/decoder/threshold/contexts.bin");

fn open(bytes: &[u8]) -> Model {
    let model = Model::parse(bytes).unwrap();
    assert!(model.warnings().is_empty(), "{:?}", model.warnings());
    assert_eq!(model.to_bytes(), bytes);
    assert_eq!(model.serialize(&[]).unwrap(), bytes);
    model
}

fn repair(bytes: &mut [u8]) {
    let len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
}

#[test]
fn native_threshold_edit_moves_the_following_record_by_three_bytes() {
    assert_eq!(&ONE[16..304], &MAX[16..304]);
    assert_eq!(&ONE[306..], &MAX[309..]);
    assert_eq!(&MAX[304..309], &[0x1e, 0, 0xca, 0x9a, 0x3b]);
    for (bytes, end, value) in [(ONE, 306, 1), (MAX, 309, 1_000_000_000)] {
        let model = open(bytes);
        let field = model.field("logic_switches[0].values[1]").unwrap();
        assert_eq!(field.range, 304..end);
        assert_eq!(field.typed, Value::Integer(value));
        assert!(!field.editable);
        assert_eq!(
            model
                .field("logic_switches[0].active_condition")
                .unwrap()
                .range
                .start,
            end
        );
        assert_eq!(model.field("variables.count").unwrap().range.start, end + 9);
        assert_eq!(model.sensors()[0].application_id, 0x0e68);
        assert!(model.copy_sensor(0).unwrap().with_ids(8, 0x0e69).is_err());
    }
    // Preserve the existing decoder's 83 behavior independently of firmware evidence.
    let mut legacy = MAX.to_vec();
    legacy[304] = 0x83;
    repair(&mut legacy);
    assert_eq!(
        open(&legacy)
            .field("logic_switches[0].values[1]")
            .unwrap()
            .typed,
        Value::Integer(1_000_000_000)
    );
}

#[test]
fn signed_thresholds_keep_the_telemetry_and_following_and_references_distinct() {
    let model = open(SIGNED);
    let graph = model.dependencies();
    let numbers = [
        0,
        1,
        -1,
        127,
        128,
        -128,
        -129,
        32767,
        -32768,
        32768,
        -32769,
        65536,
        0x01020304,
        -0x01020304,
        i32::MAX,
        i32::MIN,
    ];
    for (i, number) in numbers.into_iter().enumerate() {
        let root = format!("logic_switches[{i}]");
        let key = model.field(&format!("{root}.key")).unwrap();
        assert_eq!(key.value, if i % 2 == 0 { "Less" } else { "Greater" });
        let literal = model.field(&format!("{root}.values[1]")).unwrap();
        assert_eq!(literal.typed, Value::Integer(number.into()));
        assert_eq!(literal.value, number.to_string());
        if i16::try_from(number).is_err() {
            assert_eq!(literal.range.len(), 5);
            assert_eq!(SIGNED[literal.range.start], 0x1e);
        }
        assert!(!graph.links.iter().any(|l| l.field == literal.path));
        for (suffix, target) in [
            ("values[0]", "telemetry.sensors[0]"),
            ("active_condition", "logic_switches[16]"),
        ] {
            assert!(graph
                .links
                .iter()
                .any(|l| l.field == format!("{root}.{suffix}")
                    && l.target == target
                    && l.status == ReferenceStatus::Resolved));
        }
    }
    assert_eq!(model.field("logic_switches[16].key").unwrap().value, "AND");
    for (i, label) in ["SA Up", "SB Up"].iter().enumerate() {
        assert_eq!(
            model
                .field(&format!("logic_switches[16].values[{i}]"))
                .unwrap()
                .value,
            *label
        );
    }
    assert_eq!(model.field("variables.count").unwrap().range.start, 773);
    assert_eq!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { records: 1 }
    );
    assert_eq!(
        model.field("checklist.throttle_value").unwrap().typed,
        Value::Integer(-100)
    );
}

#[test]
fn wide_literals_share_framing_across_mix_logic_and_variable_operands() {
    let model = open(CONTEXTS);
    for (path, n) in [
        ("mixes[0].actions[0].weight", -40001),
        ("logic_switches[0].values[1]", 40002),
        ("variables[0].default", -40005),
        ("variables[0].minimum", -50006),
        ("variables[0].maximum", 50007),
    ] {
        let field = model.field(path).unwrap();
        assert_eq!(field.typed, Value::Integer(n));
        assert_eq!(field.range.len(), 5);
        assert_eq!(CONTEXTS[field.range.start], 0x1e);
    }
    for (i, raw) in [40003, 40004].into_iter().enumerate() {
        assert_eq!(
            model
                .field(&format!("logic_switches[1].values[{i}]"))
                .unwrap()
                .typed,
            Value::FixedPoint { raw, scale: 10 }
        );
    }
}

#[test]
fn unknown_literals_preserve_the_opaque_tail_and_block_edits_and_copy() {
    let sensor = open(MAX).copy_sensor(0).unwrap();
    for tag in [0x1f, 0x84, 0xff] {
        let mut bytes = MAX.to_vec();
        bytes[304] = tag;
        repair(&mut bytes);
        let model = Model::parse(&bytes).unwrap();
        let stop = model.signal_graph().coverage.stop.unwrap();
        assert_eq!(stop.reason, format!("source encoding {tag:02X}"));
        assert_eq!(
            model.field("model.unverified").unwrap().range,
            304..bytes.len() - 4
        );
        assert_eq!(model.telemetry_coverage(), TelemetryCoverage::Unread);
        assert!(model.field("logic_switches[0].active_condition").is_none());
        assert!(!model.supports_sensor_edits());
        assert!(model.copy_sensor(0).is_err());
        assert!(model.paste_sensor(&sensor).is_err());
        assert!(model
            .serialize(&[Edit {
                slot: 0,
                physical_id: Some(3),
                application_id: None
            }])
            .is_err());
        assert_eq!(model.serialize(&[]).unwrap(), bytes);
    }
    for end in 304..309 {
        let mut bytes = MAX[..end].to_vec();
        bytes.extend_from_slice(&[0; 4]);
        repair(&mut bytes);
        let error = Model::parse(&bytes).unwrap_err();
        assert!(
            error.to_string().contains("truncated field"),
            "{end}: {error}"
        );
    }
}
