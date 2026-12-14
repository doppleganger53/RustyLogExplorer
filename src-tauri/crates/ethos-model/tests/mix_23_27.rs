use ethos_model::{crc16, Edit, Field, Model, ReferenceStatus, SignalRole, SignalStatus, Value};
use std::{fs, path::Path};

fn open(name: &str) -> Model {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../fixtures/models/decoder/mix")
        .join(format!("{name}.bin"));
    let bytes = fs::read(path).unwrap();
    let model = Model::parse(&bytes).unwrap();
    assert!(
        model.warnings().is_empty(),
        "{name}: {:?}",
        model.warnings()
    );
    assert_eq!(model.to_bytes(), bytes);
    assert_eq!(model.serialize(&[]).unwrap(), bytes);
    model
}

fn field<'a>(model: &'a Model, path: &str) -> &'a Field {
    model
        .field(path)
        .unwrap_or_else(|| panic!("missing {path}"))
}

fn envelope(mut bytes: Vec<u8>) -> Vec<u8> {
    let len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    bytes
}

#[test]
fn output_counts_frame_one_weight_per_channel_and_only_23_stores_input() {
    for (name, key, count, end) in [
        ("k23-default", 23, 2, 325),
        ("k23-min", 23, 1, 322),
        ("k23-max", 23, 8, 343),
        ("k27-default", 27, 1, 315),
        ("k27-max", 27, 4, 324),
    ] {
        let model = open(name);
        let label = if key == 23 {
            "Ele => Camber"
        } else {
            "Rud => Ele"
        };
        assert_eq!(
            field(&model, "mixes[0].key").typed,
            Value::Enum {
                raw: key,
                label: Some(label.into())
            }
        );
        assert_eq!(
            field(&model, "mixes[0].channels.count").typed,
            Value::Integer(count)
        );
        assert_eq!(
            model.field("mixes[0].input").map(|f| &f.typed),
            (key == 23).then_some(&Value::Source {
                category: 8,
                options: 0,
                member: 1
            })
        );
        for i in 0..count {
            assert_eq!(
                field(&model, &format!("mixes[0].channels[{i}].index")).typed,
                Value::Integer(0)
            );
            assert_eq!(
                field(&model, &format!("mixes[0].weights[{i}]")).typed,
                Value::Integer(10)
            );
        }
        assert_eq!(field(&model, "curves.count").range.start, end);
        assert_eq!(field(&model, "curves[0].name").value, "Bench curve");
        assert!(model
            .signal_graph()
            .links
            .iter()
            .all(|l| l.role != SignalRole::Destination));
    }
}

#[test]
fn explicit_input_activation_and_ordered_destinations_keep_their_setting_paths() {
    let model = open("k23-k27-k26-curves");
    assert_eq!(field(&model, "mixes[0].key").range.start, 284);
    for (last, next, offset) in [
        ("mixes[0].weights[1]", "mixes[1].key", 326),
        ("mixes[1].weights[0]", "mixes[2].key", 357),
        ("mixes[2].weights[1]", "curves.count", 391),
    ] {
        assert_eq!(field(&model, last).range.end, offset);
        assert_eq!(field(&model, next).range.start, offset);
    }
    assert_eq!(field(&model, "mixes[2].name").value, "Rud => Ail");
    assert_eq!(field(&model, "curves[0].name").value, "Bench curve");
    assert!(model.field("mixes[1].input").is_none());
    let graph = model.signal_graph();
    assert_eq!(
        graph.coverage.partial_mixes,
        ["mixes[0]", "mixes[1]", "mixes[2]"]
    );
    assert_eq!(
        graph
            .links
            .iter()
            .filter(|l| l.field.starts_with("mixes["))
            .count(),
        7
    );
    for i in [1, 2] {
        assert!(graph
            .links
            .iter()
            .any(|l| l.field == format!("mixes[{i}].key")
                && l.from == "control:1381:analog:0"
                && l.role == SignalRole::Value
                && l.to == format!("mixes[{i}]")));
    }
    for (path, role, status, target) in [
        (
            "mixes[0].input",
            SignalRole::Value,
            SignalStatus::Resolved,
            "mixes[0]",
        ),
        (
            "mixes[0].active_condition",
            SignalRole::Activation,
            SignalStatus::Resolved,
            "mixes[0]",
        ),
        (
            "mixes[1].active_condition",
            SignalRole::Activation,
            SignalStatus::Resolved,
            "mixes[1]",
        ),
        (
            "mixes[0].channels[0].index",
            SignalRole::Destination,
            SignalStatus::Resolved,
            "channels[3]",
        ),
        (
            "mixes[1].channels[0].index",
            SignalRole::Destination,
            SignalStatus::Resolved,
            "channels[2]",
        ),
    ] {
        let link = graph.links.iter().find(|l| l.field == path).unwrap();
        assert_eq!(
            (link.role, link.status, link.to.as_str()),
            (role, status, target)
        );
        assert_eq!(link.value, field(&model, path).typed);
    }
    for (name, slot, leaf, bytes) in [
        ("k23-input", 0, "input", &[8, 0, 0, 0][..]),
        ("k23-activation", 0, "active_condition", &[12, 0, 0, 0][..]),
        ("k27-activation", 1, "active_condition", &[12, 0, 0, 0][..]),
        ("k27-output", 1, "channels[0].index", &[3][..]),
    ] {
        let single = open(name);
        let saved = field(&single, &format!("mixes[0].{leaf}"));
        assert_eq!(single.raw(saved.range.clone()), Some(bytes));
        assert_eq!(
            saved.typed,
            field(&model, &format!("mixes[{slot}].{leaf}")).typed
        );
    }
    let wide = open("k27-weight");
    for (example, weight, bytes) in [
        (&model, -200, [0x82, 0x38, 0xff]),
        (&wide, 200, [0x82, 0xc8, 0]),
    ] {
        let saved = field(example, "mixes[0].weights[0]");
        assert_eq!(saved.typed, Value::Integer(weight));
        assert_eq!(example.raw(saved.range.clone()), Some(&bytes[..]));
    }
    let ordered = open("k23-output-order").dependencies();
    for (slot, target) in [(0, "channels[3]"), (1, "channels[1]")] {
        assert!(ordered
            .links
            .iter()
            .any(|l| l.field == format!("mixes[0].channels[{slot}].index")
                && l.target == target
                && l.status == ReferenceStatus::Resolved));
    }
}

#[test]
fn conditional_selectors_reference_the_following_curve_without_claiming_a_value_input() {
    for (name, start, end) in [("k23-curves", 311, 330), ("k27-curves", 308, 320)] {
        let model = open(name);
        let links = model.dependencies().links;
        for path in ["mixes[0].curve.default", "mixes[0].curve.rates[0].curve"] {
            assert!(links.iter().any(|l| l.field == path
                && l.target == "curves[0]"
                && l.status == ReferenceStatus::Resolved));
        }
        assert_eq!(field(&model, "mixes[0].curve.default").range.start, start);
        let condition = field(&model, "mixes[0].curve.rates[0].condition");
        assert_eq!(condition.range, start + 4..start + 8);
        assert_eq!(
            condition.typed,
            Value::Source {
                category: 12,
                options: 0,
                member: 0
            }
        );
        assert_eq!(field(&model, "curves.count").range.start, end);
        assert!(model
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == condition.path
                && l.role == SignalRole::Activation
                && l.status == SignalStatus::Resolved));
        let bytes = model.to_bytes();
        for cut in 284..end {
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

const EDIT: Edit = Edit {
    slot: 0,
    physical_id: Some(2),
    application_id: None,
};

#[test]
fn guarded_sensor_edit_preserves_saved_masks_and_mix_records() {
    let model = open("k23-k27-telemetry");
    assert_eq!(model.sensors().len(), 4);
    assert!(model
        .fields()
        .iter()
        .filter(|f| f.section == "Mixes")
        .all(|f| !f.editable));
    for i in 0..2 {
        let mask = field(&model, &format!("mixes[{i}].flight_mode_mask"));
        assert_eq!(mask.typed, Value::Integer(u32::MAX.into()));
        assert_eq!(model.raw(mask.range.clone()), Some(&[0xff; 4][..]));
    }
    let copy = Model::parse(&model.serialize(&[EDIT]).unwrap()).unwrap();
    assert_eq!(copy.sensors()[0].physical_id, 2);
    assert_eq!(model.sensors()[0].physical_id, 3);
    let range = field(&model, "mixes.count").range.start..field(&model, "curves.count").range.start;
    assert_eq!(copy.raw(range.clone()), model.raw(range));
    // A board-word mutation tests the read-only policy, not a native X20RS save.
    let mut bytes = model.to_bytes();
    bytes[12..14].copy_from_slice(&0x1581u16.to_le_bytes());
    let read_only = Model::parse(&bytes).unwrap();
    assert_eq!(read_only.to_bytes(), bytes);
    assert!(read_only.serialize(&[]).is_err());
    assert!(!read_only.supports_sensor_edits());
    assert!(read_only.serialize(&[EDIT]).is_err());
}

#[test]
fn unknown_variants_stop_before_later_records_and_block_edits() {
    let model = open("k23-k27-telemetry");
    for (path, byte, reason) in [
        ("mixes[0].input", 255, "source encoding FF"),
        ("mixes[0].channels.count", 9, "output count 9"),
        ("mixes[1].channels.count", 0, "output count 0"),
        ("mixes[1].channels.count", 5, "output count 5"),
        ("mixes[1].curve.default", 255, "curve selector 255"),
        ("mixes[1].weights[0]", 255, "source encoding FF"),
        ("mixes[1].key", 99, "mix key 99"),
    ] {
        let mut bytes = model.to_bytes();
        bytes[field(&model, path).range.start] = byte;
        let bytes = envelope(bytes);
        let partial = Model::parse(&bytes).unwrap();
        let coverage = partial.signal_graph().coverage;
        assert!(
            coverage.stop.unwrap().reason.contains(reason),
            "{path}: {:?}",
            partial.warnings()
        );
        assert_eq!(
            coverage.decoded_mixes,
            usize::from(path.starts_with("mixes[1]"))
        );
        assert!(partial.field("curves.count").is_none());
        assert!(!partial.supports_sensor_edits());
        assert!(partial.serialize(&[EDIT]).is_err());
        assert_eq!(partial.serialize(&[]).unwrap(), bytes);
    }
}
