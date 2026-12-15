use ethos_model::{crc16, Model, SignalRole, SignalStatus, Value};
use std::path::Path;

fn fixture(name: &str) -> Model {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/models");
    Model::open(&dir.join(format!("{name}.bin"))).unwrap()
}

#[test]
fn explicit_unassigned_and_fixed_inputs_are_decoded_choices() {
    for (name, keys) in [
        ("category-glider-flaps", &[4, 5, 6, 7][..]),
        ("decoder/throttle/k16-default", &[16]),
        ("decoder/boundary/k22-default", &[5, 22]),
        ("decoder/mix/k23-default", &[23]),
    ] {
        let model = fixture(name);
        let graph = model.signal_graph();
        assert_eq!(graph.coverage.decoded_mixes, keys.len(), "{name}");
        assert!(graph.coverage.partial_mixes.is_empty(), "{name}");
        assert!(graph.coverage.partial_mix_reasons.is_empty());
        for (i, key) in keys.iter().enumerate() {
            let id = format!("mixes[{i}]");
            let field = model.field(&format!("{id}.key")).unwrap();
            assert!(matches!(field.typed, Value::Enum { raw, .. } if raw == *key));
            let input = model.field(&format!("{id}.input"));
            let unassigned = input.is_some_and(|f| f.typed == Value::Absent);
            assert_eq!(unassigned, matches!(key, 7 | 22));
            assert_eq!(
                graph.links.iter().any(|l| l.to == id
                    && l.role == SignalRole::Value
                    && l.status == SignalStatus::Resolved),
                !unassigned
            );
        }
    }
}

#[test]
fn unknown_implicit_input_and_trim_keep_their_other_links() {
    let model = fixture("category-glider");
    let mut bytes = model.to_bytes();
    bytes[model.field("mixes[0].key").unwrap().range.start] = 17;
    bytes[model.field("mixes[1].trim").unwrap().range.start] = 255;
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    let graph = Model::parse(&bytes).unwrap().signal_graph();
    assert_eq!(graph.coverage.decoded_mixes, 3);
    assert_eq!(graph.coverage.partial_mixes, ["mixes[0]", "mixes[1]"]);
    let json = serde_json::to_value(&graph.coverage).unwrap();
    assert_eq!(
        json["partialMixReasons"],
        serde_json::json!({
            "mixes[0]": ["Implicit input unverified"],
            "mixes[1]": ["Unknown trim setting"],
        })
    );
    assert!(!graph
        .links
        .iter()
        .any(|l| l.to == "mixes[0]" && l.role == SignalRole::Value));
    for id in &graph.coverage.partial_mixes {
        assert!(graph.links.iter().any(|l| &l.from == id
            && l.role == SignalRole::Destination
            && l.status == SignalStatus::Resolved));
    }
}
