use ethos_model::{crc16, Edit, Field, Model, ReferenceStatus, SignalRole, SignalStatus, Value};
use std::{fs, path::Path};

fn open(name: &str) -> Model {
    let bytes = fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/decoder/mix-followup")
            .join(format!("{name}.bin")),
    )
    .unwrap();
    let model = Model::parse(&bytes).unwrap();
    assert!(
        model.warnings().is_empty(),
        "{name}: {:?}",
        model.warnings()
    );
    assert_eq!(model.to_bytes(), bytes);
    assert_eq!(model.serialize(&[]).unwrap(), bytes);
    assert!(model
        .fields()
        .iter()
        .filter(|f| f.section == "Mixes")
        .all(|f| !f.editable));
    model
}

fn field<'a>(model: &'a Model, path: &str) -> &'a Field {
    model
        .field(path)
        .unwrap_or_else(|| panic!("missing {path}"))
}

fn envelope(mut bytes: Vec<u8>) -> Vec<u8> {
    let size = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&size.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    bytes
}

#[test]
fn compound_records_reach_known_mix_then_named_curve_and_keep_partial_coverage() {
    for (name, starts, end) in [
        ("k29-k26-curves", &[284, 320][..], 354),
        ("k29-k26-activation-weight", &[284, 316], 350),
        ("k31-k26-curve", &[284, 319], 353),
        ("k32-k18-k26-curves", &[284, 310, 342], 376),
    ] {
        let model = open(name);
        let graph = model.signal_graph();
        assert_eq!(graph.coverage.decoded_mixes, starts.len());
        for (i, start) in starts.iter().enumerate() {
            let root = format!("mixes[{i}]");
            assert_eq!(field(&model, &format!("{root}.key")).range.start, *start);
            assert_eq!(
                field(&model, &format!("{root}.flight_mode_mask")).typed,
                Value::Integer(u32::MAX.into())
            );
            assert!(graph.coverage.partial_mixes.contains(&root));
            let input = graph
                .links
                .iter()
                .find(|l| l.to == root && l.role == SignalRole::Value);
            let expected = match field(&model, &format!("{root}.key")).typed {
                Value::Enum { raw: 18, .. } => Some("control:1381:analog:3"),
                Value::Enum { raw: 26, .. } => Some("control:1381:analog:0"),
                Value::Enum { raw: 29, .. } => Some("control:1381:analog:2"),
                _ => None,
            };
            assert_eq!(input.map(|l| l.from.as_str()), expected);
        }
        let last = starts.len() - 1;
        assert_eq!(
            field(&model, &format!("mixes[{last}].name")).value,
            "Rud => Ail"
        );
        assert_eq!(field(&model, "curves.count").range, end..end + 2);
        assert_eq!(field(&model, "curves[0].name").value, "Bench curve");
        let bytes = model.to_bytes();
        for cut in 284..starts[last] {
            let mut truncated = bytes[..cut].to_vec();
            truncated.extend_from_slice(&bytes[bytes.len() - 4..]);
            let error = Model::parse(&envelope(truncated)).unwrap_err();
            assert!(
                error.to_string().contains("truncated field"),
                "{name} at {cut}: {error}"
            );
        }
    }
}

const FS1: Value = Value::Source {
    category: 12,
    options: 0,
    member: 0,
};

#[test]
fn weighted_mixes_have_implicit_inputs_and_explicit_conditional_curves() {
    for (name, key, label, weight) in [
        ("k18-default", 18, "Ail => Rud", 20),
        ("k29-default", 29, "Thr => Ele", 10),
    ] {
        let model = open(name);
        assert_eq!(
            field(&model, "mixes[0].key").typed,
            Value::Enum {
                raw: key,
                label: Some(label.into())
            }
        );
        assert_eq!(
            field(&model, "mixes[0].weights[0]").typed,
            Value::Integer(weight)
        );
        assert!(model.field("mixes[0].input").is_none());
        assert_eq!(field(&model, "curves.count").range.start, 315);
    }
    for name in ["k18-rates", "k29-k26-curves"] {
        let model = open(name);
        for leaf in ["curve.default", "curve.rates[0].curve"] {
            assert!(model
                .dependencies()
                .links
                .iter()
                .any(|link| link.field == format!("mixes[0].{leaf}")
                    && link.target == "curves[0]"
                    && link.status == ReferenceStatus::Resolved));
        }
        let condition = field(&model, "mixes[0].curve.rates[0].condition");
        assert_eq!(condition.range, 312..316);
        assert_eq!(condition.typed, FS1);
    }
    assert_eq!(
        field(&open("k18-rates"), "mixes[0].weights[1]").range,
        321..323
    );
    let thr = open("k29-k26-activation-weight");
    assert_eq!(field(&thr, "mixes[0].active_condition").typed, FS1);
    assert_eq!(
        field(&thr, "mixes[0].weights[0]").typed,
        Value::Integer(-200)
    );
    assert_eq!(
        field(&open("k29-output"), "mixes[0].channels[0].index").typed,
        Value::Integer(3)
    );
}

#[test]
fn test_mix_distinguishes_signed_percentages_and_unsigned_time() {
    let stock = open("k31-default");
    let condition = field(&stock, "mixes[0].active_condition");
    assert_eq!(condition.typed, Value::Absent);
    assert_eq!(condition.range, 302..303);
    let active = open("k31-activation");
    assert_eq!(field(&active, "mixes[0].active_condition").typed, FS1);
    for i in 0..4 {
        let channel = format!("mixes[0].channels[{i}].index");
        assert_eq!(field(&active, &channel).range.start, 307 + i);
        assert!(active
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == channel && l.to == format!("channels[{i}]")));
    }
    let signed = open("k31-offset");
    for (i, (name, value)) in [("range.min", -100), ("range.max", 0), ("offset", -2)]
        .into_iter()
        .enumerate()
    {
        let f = field(&signed, &format!("mixes[0].{name}"));
        assert_eq!(f.range.start, 310 + i);
        assert_eq!(f.typed, Value::Integer(value));
    }
    let slow = open("k31-slow-up");
    for (name, start, raw) in [
        ("slow_up", 308, 250),
        ("slow_down", 309, 10),
        ("delay_up", 313, 0),
        ("delay_mid", 314, 0),
        ("delay_down", 315, 0),
    ] {
        let f = field(&slow, &format!("mixes[0].{name}"));
        assert_eq!(f.range, start..start + 1);
        assert_eq!(f.typed, Value::FixedPoint { raw, scale: 10 });
    }
}

#[test]
fn isolated_test_mix_edits_identify_each_nonzero_scalar() {
    let stock = open("k31-default").to_bytes();
    for (name, leaf, at, raw, display) in [
        ("k31-range-max", "range.max", 311, 100, "100%"),
        ("k31-slow-down", "slow_down", 309, 9, "0.9 s"),
        ("k31-delay-up", "delay_up", 313, 50, "5 s"),
        ("k31-delay-mid", "delay_mid", 314, 3, "0.3 s"),
        ("k31-delay-down", "delay_down", 315, 4, "0.4 s"),
    ] {
        let model = open(name);
        let mut expected = stock.clone();
        expected[at] = raw;
        assert_eq!(model.to_bytes(), envelope(expected), "{name}");
        let f = field(&model, &format!("mixes[0].{leaf}"));
        assert_eq!(f.range, at..at + 1);
        let raw = i64::from(raw);
        let value = if leaf == "range.max" {
            Value::Integer(raw)
        } else {
            Value::FixedPoint { raw, scale: 10 }
        };
        assert_eq!(f.typed, value);
        assert_eq!(f.value, display);
    }
}

#[test]
fn offset_operand_and_destination_are_distinct_and_reversal_scales_by_slot_count() {
    let channel = open("k32-channel");
    let offset = field(&channel, "mixes[0].offset");
    assert_eq!(offset.range, 306..310);
    assert_eq!(
        offset.typed,
        Value::Source {
            category: 16,
            options: 0,
            member: 1
        }
    );
    for (leaf, target) in [
        ("offset", "channels[1]"),
        ("channels[0].index", "channels[3]"),
    ] {
        assert!(channel
            .dependencies()
            .links
            .iter()
            .any(|l| l.field == format!("mixes[0].{leaf}")
                && l.target == target
                && l.status == ReferenceStatus::Resolved));
    }
    for (name, start, mask) in [
        ("k32-default", 307, &[0][..]),
        ("k32-count8", 314, &[0]),
        ("k32-count9", 315, &[128, 1]),
    ] {
        let model = open(name);
        for (i, value) in mask.iter().enumerate() {
            let f = field(&model, &format!("mixes[0].inverted_outputs[{i}]"));
            assert_eq!(f.range.start, start + i);
            assert_eq!(f.typed, Value::Integer(*value));
        }
        assert_eq!(
            field(&model, "curves.count").range.start,
            start + mask.len()
        );
    }
    let compound = open("k32-k18-k26-curves");
    for (path, start, end, value) in [
        ("mixes[0].channels[0].index", 305, 306, 4),
        ("mixes[0].offset", 306, 309, 200),
        ("mixes[0].inverted_outputs[0]", 309, 310, 1),
        ("mixes[1].channels[0].index", 338, 339, 3),
        ("mixes[1].weights[0]", 339, 342, 200),
    ] {
        let f = field(&compound, path);
        assert_eq!(f.range, start..end);
        assert_eq!(f.typed, Value::Integer(value));
    }
}

#[test]
fn only_source_valued_offsets_feed_the_mix_without_implying_complete_coverage() {
    for name in ["k31-offset", "k32-default"] {
        assert!(!open(name)
            .signal_graph()
            .links
            .iter()
            .any(|l| l.to == "mixes[0]" && l.role == SignalRole::Value));
    }
    for (name, options, status) in [
        ("k32-channel", 0, SignalStatus::Resolved),
        ("k32-negative-channel", 1, SignalStatus::Resolved),
    ] {
        let model = open(name);
        let graph = model.signal_graph();
        assert_eq!(graph.coverage.partial_mixes, ["mixes[0]"]);
        let value = graph
            .links
            .iter()
            .find(|l| l.role == SignalRole::Value)
            .unwrap();
        assert_eq!(value.field, "mixes[0].offset");
        assert_eq!(
            value.value,
            Value::Source {
                category: 16,
                options,
                member: 1
            }
        );
        assert_eq!(value.status, status);
        assert_eq!(value.from, "channels[1]");
        assert_eq!(value.to, "mixes[0]");
        assert!(graph.links.iter().any(|l| l.role == SignalRole::Destination
            && l.from == "mixes[0]"
            && l.to == "channels[3]"
            && l.field == "mixes[0].channels[0].index"));
        let activation = graph
            .links
            .iter()
            .find(|l| l.role == SignalRole::Activation);
        if options == 1 {
            let link = activation.unwrap();
            assert_eq!(link.field, "mixes[0].active_condition");
            assert_eq!(link.value, FS1);
            assert_eq!(
                field(&model, "mixes[0].inverted_outputs[0]").typed,
                Value::Integer(1)
            );
        } else {
            assert!(activation.is_none());
        }
    }
}

const EDIT: Edit = Edit {
    slot: 0,
    physical_id: Some(2),
    application_id: None,
};

#[test]
fn edit_copy_preserves_mix_bytes_and_read_only_board_stays_guarded() {
    let model = open("k32-k18-telemetry");
    assert_eq!(model.sensors().len(), 4);
    let edited = Model::parse(&model.serialize(&[EDIT]).unwrap()).unwrap();
    assert_eq!(edited.sensors()[0].physical_id, 2);
    assert_eq!(model.sensors()[0].physical_id, 3);
    let span = field(&model, "mixes.count").range.start..field(&model, "curves.count").range.start;
    assert_eq!(edited.raw(span.clone()), model.raw(span));
    let mut bytes = model.to_bytes();
    bytes[12..14].copy_from_slice(&0x1581u16.to_le_bytes());
    let read_only = Model::parse(&bytes).unwrap();
    assert_eq!(read_only.to_bytes(), bytes);
    assert!(read_only.serialize(&[]).is_err());
    assert!(read_only.serialize(&[EDIT]).is_err());
}

#[test]
fn unknown_framing_stops_without_guessing_a_tail_or_enabling_edits() {
    for (name, at, value, reason) in [
        ("k18-default", 311, 5, "output count 5"),
        ("k29-default", 311, 0, "output count 0"),
        ("k29-default", 308, 255, "curve selector 255"),
        ("k31-default", 303, 65, "output count 65"),
        ("k31-default", 288, 2, "record tag"),
        ("k32-channel", 306, 255, "source encoding FF"),
        ("k32-default", 304, 65, "output count 65"),
        ("k32-k18-telemetry", 289, 99, "mix key 99"),
    ] {
        let mut bytes = open(name).to_bytes();
        bytes[at] = value;
        let bytes = envelope(bytes);
        let model = Model::parse(&bytes).unwrap();
        assert!(
            model
                .signal_graph()
                .coverage
                .stop
                .unwrap()
                .reason
                .contains(reason),
            "{name}: {:?}",
            model.warnings()
        );
        assert!(model.field("curves.count").is_none());
        assert!(!model.supports_sensor_edits());
        assert!(model.serialize(&[EDIT]).is_err());
        assert_eq!(model.serialize(&[]).unwrap(), bytes);
    }
}
