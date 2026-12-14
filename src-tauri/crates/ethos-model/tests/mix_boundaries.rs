use ethos_model::{crc16, Edit, Field, Model, ReferenceStatus, SignalRole, SignalStatus, Value};
use std::{fs, path::Path};

fn open(name: &str) -> Model {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../fixtures/models/decoder/boundary")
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
fn elevator_baseline_before_adding_the_flaps_mix() {
    let model = open("k22-elevator");
    assert_eq!(field(&model, "mixes.count").typed, Value::Integer(1));
    assert_eq!(field(&model, "mixes[0].key").value, "Elevators");
    assert_eq!(field(&model, "mixes[0].name").value, "Elevators");
    assert_eq!(field(&model, "curves[0].name").value, "Bench curve");
}

#[test]
fn output_count_controls_the_weight_list_and_the_following_curve_boundary() {
    for (name, slot, n, end) in [
        ("k20-min", 0, 1, 315),
        ("k20-default", 0, 3, 321),
        ("k20-max", 0, 12, 348),
        ("k22-default", 1, 1, 379),
        ("k22-max", 1, 4, 388),
    ] {
        let model = open(name);
        let root = format!("mixes[{slot}]");
        assert_eq!(
            field(&model, &format!("{root}.channels.count")).typed,
            Value::Integer(n)
        );
        assert_eq!(field(&model, &format!("{root}.input")).typed, Value::Absent);
        for j in 0..n {
            assert_eq!(
                field(&model, &format!("{root}.weights[{j}]")).typed,
                Value::Integer(10)
            );
        }
        assert!(model.field(&format!("{root}.weights[{n}]")).is_none());
        assert_eq!(field(&model, "curves.count").range.start, end);
        assert_eq!(field(&model, "curves[0].name").value, "Bench curve");
    }
}

#[test]
fn former_source_and_tag_bytes_belong_to_the_following_mix_name() {
    for (name, start, following, next_name, byte, curves) in [
        ("k20-middle", 391, 428, "Flaps", 0x61, 460),
        ("k20-middle-input", 391, 431, "Flaps", 0x61, 463),
        ("k22-free", 345, 383, "safe", 0x66, 417),
        ("k22-var-free", 345, 384, "safe", 0x66, 418),
    ] {
        let model = open(name);
        assert_eq!(field(&model, "mixes[0].name").value, "Elevators");
        assert_eq!(field(&model, "mixes[1].key").range.start, start);
        let input = field(&model, "mixes[1].input");
        let first = field(&model, "mixes[1].weights[0]");
        if byte == 0x61 {
            assert_eq!(input.range.end, first.range.start);
            assert_eq!(field(&model, "mixes[1].weights[2]").range.end, following);
        } else {
            assert_eq!(first.range.end, input.range.start);
            assert_eq!(input.range.end, following);
        }
        assert_eq!(field(&model, "mixes[2].key").range.start, following);
        assert_eq!(field(&model, "mixes[2].name").value, next_name);
        let bytes = model.to_bytes();
        assert_eq!(bytes[following + 4], 1);
        assert_eq!(bytes[following + 8], byte);
        assert_eq!(field(&model, "curves.count").range.start, curves);
        assert!(model
            .signal_graph()
            .coverage
            .partial_mixes
            .iter()
            .any(|m| m == "mixes[1]"));
        assert_eq!(
            field(&model, "mixes[1].flight_mode_mask").typed,
            Value::Integer(u32::MAX.into())
        );
        assert!(model
            .fields()
            .iter()
            .filter(|f| f.section == "Mixes")
            .all(|f| !f.editable));
        for cut in start..following {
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

fn resolved(model: &Model, path: &str, target: &str) {
    assert!(
        model.dependencies().links.iter().any(|l| l.field == path
            && l.target == target
            && l.status == ReferenceStatus::Resolved),
        "{path} -> {target}"
    );
}

#[test]
fn explicit_sources_ordered_outputs_and_curves_link_to_their_own_fields() {
    let ordered = open("k20-ordered");
    for (i, j) in [0, 3, 1].into_iter().enumerate() {
        resolved(
            &ordered,
            &format!("mixes[0].channels[{i}].index"),
            &format!("channels[{j}]"),
        );
    }
    for name in ["k20-input", "k20-wide", "k20-ordered"] {
        let m = open(name);
        assert_eq!(
            field(&m, "mixes[0].input").typed,
            Value::Source {
                category: 8,
                options: 0,
                member: 2
            }
        );
        assert!(m
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == "mixes[0].input"
                && l.role == SignalRole::Value
                && l.status == SignalStatus::Resolved));
    }
    assert_eq!(
        field(&open("k20-wide"), "mixes[0].weights[0]").typed,
        Value::Integer(-200)
    );
    for name in ["k22-input", "k22-curve", "k22-wide", "k22-free"] {
        let m = open(name);
        resolved(&m, "mixes[1].input", "channels[4]");
        if matches!(name, "k22-wide" | "k22-free") {
            assert_eq!(field(&m, "mixes[1].weights[0]").typed, Value::Integer(200));
        }
    }
    for name in ["k22-var-input", "k22-var-weight", "k22-var-free"] {
        let m = open(name);
        resolved(&m, "mixes[1].input", "channels[5]");
        if name != "k22-var-input" {
            resolved(&m, "mixes[1].weights[0]", "variables[0]");
        }
    }
    for (name, slot) in [("k20-curves", 0), ("k22-curves", 1)] {
        let m = open(name);
        let path = format!("mixes[{slot}].curve");
        resolved(&m, &format!("{path}.default"), "curves[0]");
        resolved(&m, &format!("{path}.rates[0].curve"), "curves[0]");
        assert_eq!(
            field(&m, &format!("{path}.rates[0].condition")).typed,
            Value::Source {
                category: 12,
                member: 0,
                options: 0
            }
        );
    }
}

#[test]
fn actual_unknown_tags_sources_and_counts_still_stop_before_later_records() {
    let edit = Edit {
        slot: 0,
        physical_id: Some(2),
        application_id: None,
    };
    for (name, max) in [("k20-middle-input", 12), ("k22-var-free", 4)] {
        let model = open(name);
        let offset = |path| field(&model, path).range.start;
        for (position, byte, reason, complete) in [
            (offset("mixes[1].channels.count"), 0, "output count 0", 1),
            (
                offset("mixes[1].channels.count"),
                max + 1,
                "output count",
                1,
            ),
            (offset("mixes[1].input"), 0x61, "source encoding 61", 1),
            (offset("mixes[1].weights[0]"), 255, "source encoding FF", 1),
            (
                offset("mixes[1].curve.default"),
                255,
                "curve selector 255",
                1,
            ),
            (
                offset("mixes[2].key") + 4,
                0x66,
                "expected record tag 01, found 66",
                2,
            ),
        ] {
            let mut bytes = model.to_bytes();
            bytes[position] = byte;
            let bytes = envelope(bytes);
            let partial = Model::parse(&bytes).unwrap();
            let coverage = partial.signal_graph().coverage;
            assert!(
                coverage.stop.unwrap().reason.contains(reason),
                "{name}: {:?}",
                partial.warnings()
            );
            assert_eq!(coverage.decoded_mixes, complete);
            assert!(partial.field("curves.count").is_none());
            assert!(!partial.supports_sensor_edits());
            assert!(partial.serialize(&[edit]).is_err());
            assert_eq!(partial.serialize(&[]).unwrap(), bytes);
        }
        let mut bytes = model.to_bytes();
        bytes[12..14].copy_from_slice(&0x1581u16.to_le_bytes());
        let read_only = Model::parse(&bytes).unwrap();
        assert_eq!(read_only.to_bytes(), bytes);
        assert!(read_only.serialize(&[]).is_err());
    }
}
