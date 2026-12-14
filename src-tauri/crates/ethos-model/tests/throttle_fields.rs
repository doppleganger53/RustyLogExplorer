use ethos_model::{crc16, Edit, Field, Model, ReferenceStatus, SignalRole, SignalStatus, Value};
use std::{fs, path::Path};

fn open(name: &str) -> Model {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../fixtures/models/decoder/throttle")
        .join(format!("k16-{name}.bin"));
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

fn field<'a>(model: &'a Model, leaf: &str) -> &'a Field {
    model
        .field(&format!("mixes[0].{leaf}"))
        .unwrap_or_else(|| panic!("missing {leaf}"))
}

fn source(category: u8, member: u16) -> Value {
    Value::Source {
        category,
        options: 0,
        member,
    }
}

#[test]
fn isolated_edits_identify_the_packed_operands_and_flags() {
    let stock = open("default");
    for (name, leaf, before, after) in [
        ("input", "input", source(8, 2), source(8, 1)),
        ("cut", "cut.active_condition", Value::Absent, source(12, 0)),
        (
            "trigger-value",
            "cut.trigger_value",
            Value::Integer(-85),
            Value::Integer(-83),
        ),
        (
            "idle-value",
            "cut.idle_value",
            Value::Integer(-100),
            Value::Integer(-99),
        ),
        (
            "hold",
            "hold.active_condition",
            Value::Absent,
            source(12, 1),
        ),
        (
            "hold-value",
            "hold.value",
            Value::Integer(-100),
            Value::Integer(-97),
        ),
        (
            "curve",
            "curve.default",
            Value::Absent,
            Value::Reference {
                collection: "curves".into(),
                slot: 0,
            },
        ),
        (
            "rate",
            "curve.rates.count",
            Value::Integer(0),
            Value::Integer(1),
        ),
    ] {
        assert_eq!(field(&stock, leaf).typed, before);
        assert_eq!(field(&open(name), leaf).typed, after);
    }
    assert_eq!(field(&stock, "low_position_trim").value, "Off");
    assert_eq!(field(&open("low-trim"), "low_position_trim").value, "On");
    assert_eq!(field(&stock, "cut.sticky").value, "On");
    assert_eq!(field(&open("cut"), "cut.sticky").value, "Off");
}

#[test]
fn only_explicit_trims_create_slot_links() {
    for (name, raw, label) in [("default", -1, "Default"), ("trim-none", -2, "None")] {
        let model = open(name);
        let trim = field(&model, "input_trim");
        assert_eq!(
            trim.typed,
            Value::Enum {
                raw,
                label: Some(label.into())
            }
        );
        assert_eq!(trim.range, 351..355);
        assert!(!model
            .dependencies()
            .links
            .iter()
            .any(|link| link.owner == "mixes[0]" && link.target.starts_with("trims[")));
        assert!(model.health().defects.is_empty());
    }
    assert_eq!(field(&open("trim"), "input_trim").typed, source(14, 0));
}

#[test]
fn ls_curve_and_trim_keep_precise_links_beside_a_free_mix_on_the_same_output() {
    let model = open("following-free");
    let seed = open("ls-seed");
    assert_eq!(field(&model, "key").range.start, 310);
    assert_eq!(field(&model, "input_trim").range.end, 366);
    assert_eq!(model.field("mixes[1].key").unwrap().range.start, 366);
    assert_eq!(model.field("mixes[1].key").unwrap().value, "Free");
    assert_eq!(model.field("curves.count").unwrap().range.start, 407);
    assert_eq!(model.to_bytes()[407..], seed.to_bytes()[284..]);
    assert_eq!(
        field(&model, "curve.rates[0].condition").typed,
        source(13, 0)
    );
    let deps = model.dependencies();
    for (leaf, target) in [
        ("curve.default", "curves[0]"),
        ("curve.rates[0].curve", "curves[0]"),
        ("curve.rates[0].condition", "logic_switches[0]"),
        ("input_trim", "trims[0]"),
    ] {
        assert!(
            deps.links
                .iter()
                .any(|link| link.field == field(&model, leaf).path
                    && link.target == target
                    && link.status == ReferenceStatus::Resolved),
            "{leaf}"
        );
    }
    assert!(field(&model, "parameters").is_opaque());
    assert!(deps
        .notes
        .iter()
        .any(|s| s.starts_with("mixes[0].parameters:")));
    assert!(model
        .fields()
        .iter()
        .filter(|f| f.section == "Mixes")
        .all(|f| !f.editable));
    let graph = model.signal_graph();
    assert_eq!(graph.coverage.partial_mixes, ["mixes[0]"]);
    for (leaf, role) in [
        ("curve.default", SignalRole::Modifier),
        ("curve.rates[0].curve", SignalRole::Modifier),
        ("curve.rates[0].condition", SignalRole::Activation),
        ("input_trim", SignalRole::Modifier),
    ] {
        assert!(graph
            .links
            .iter()
            .any(|l| l.field == field(&model, leaf).path
                && l.to == "mixes[0]"
                && l.role == role
                && l.status == SignalStatus::Resolved));
    }
    for mix in ["mixes[0]", "mixes[1]"] {
        assert!(graph.links.iter().any(|l| l.role == SignalRole::Value
            && l.to == mix
            && l.status == SignalStatus::Resolved
            && l.value == source(8, 1)));
        assert!(graph.links.iter().any(|l| l.role == SignalRole::Destination
            && l.from == mix
            && l.to == "channels[2]"
            && l.status == SignalStatus::Resolved));
    }
}

fn envelope(mut bytes: Vec<u8>) -> Vec<u8> {
    let len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    bytes
}

#[test]
fn unverified_or_truncated_operands_never_invent_a_following_record() {
    let model = open("following-free");
    let original = model.to_bytes();
    for (leaf, tag, reason) in [
        ("input", 255, "source encoding FF"),
        ("curve.rates[0].curve", 255, "curve selector 255"),
        ("cut.active_condition", 255, "source encoding FF"),
        ("hold.value", 255, "source encoding FF"),
        ("low_position_trim", 2, "low-position trim flag"),
        ("input_trim", 255, "source encoding FF"),
    ] {
        let mut bytes = original.clone();
        bytes[field(&model, leaf).range.start] = tag;
        let bytes = envelope(bytes);
        let partial = Model::parse(&bytes).unwrap();
        let graph = partial.signal_graph();
        assert!(graph.coverage.stop.unwrap().reason.contains(reason));
        assert_eq!(graph.coverage.decoded_mixes, 0);
        assert!(graph.links.is_empty());
        assert!(partial.field("mixes[1].key").is_none());
        assert!(partial.field("model.unverified").unwrap().is_opaque());
        assert_eq!(partial.serialize(&[]).unwrap(), bytes);
        assert!(!partial.supports_sensor_edits());
        assert!(partial
            .serialize(&[Edit {
                slot: 0,
                physical_id: Some(2),
                application_id: None
            }])
            .is_err());
    }
    for end in 332..366 {
        let mut bytes = original[..end].to_vec();
        bytes.extend_from_slice(&original[original.len() - 4..]);
        let err = Model::parse(&envelope(bytes)).unwrap_err();
        assert!(err.to_string().contains("truncated field"), "{end}: {err}");
    }
}
