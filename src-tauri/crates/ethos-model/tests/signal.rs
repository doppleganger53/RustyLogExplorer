use ethos_model::{crc16, Model, SignalDirection, SignalNodeKind, SignalRole, SignalStatus, Value};
use std::{collections::BTreeSet, path::Path};

fn fixture(name: &str) -> Model {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/models");
    Model::open(&dir.join(format!("{name}.bin"))).unwrap()
}

fn trace_fixture() -> Model {
    fixture("controls/controls-trace")
}

fn patch(model: &Model, edits: &[(&str, &[u8])]) -> Model {
    let mut bytes = model.to_bytes();
    let mut edits: Vec<_> = edits
        .iter()
        .map(|(path, bytes)| (model.field(path).unwrap().range.clone(), *bytes))
        .collect();
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    for (range, replacement) in edits {
        bytes.splice(range, replacement.iter().copied());
    }
    let len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    Model::parse(&bytes).unwrap()
}

#[test]
fn stock_stick_links_use_the_saved_mix_key_on_supported_boards() {
    let model = fixture("category-glider");
    let graph = model.signal_graph();
    let fields = model.fields();
    for (key, label) in [(4, "Aileron"), (5, "Elevator"), (6, "Rudder")] {
        let field = fields
            .iter()
            .find(|field| {
                field.path.starts_with("mixes[")
                    && field.path.ends_with("].key")
                    && matches!(field.typed, Value::Enum { raw, .. } if raw == key)
            })
            .unwrap();
        let mix = field.path.strip_suffix(".key").unwrap();
        let link = graph
            .links
            .iter()
            .find(|link| link.field == field.path)
            .unwrap();
        let stick = graph
            .nodes
            .iter()
            .find(|node| node.id == link.from)
            .unwrap();
        assert_eq!(stick.kind, SignalNodeKind::Control);
        assert_eq!(stick.label, label);
        assert_eq!(link.to, mix);
        assert_eq!(link.role, SignalRole::Value);
        assert_eq!(link.status, SignalStatus::Resolved);
        assert_eq!(link.value, field.typed);
    }

    // Keep the same mix records but change the board to the read-only X20RS.
    let mut bytes = model.to_bytes();
    bytes[12..14].copy_from_slice(&0x1581u16.to_le_bytes());
    let other = Model::parse(&bytes).unwrap().signal_graph();
    assert_eq!(other.coverage.decoded_mixes, graph.coverage.decoded_mixes);
    assert_eq!(
        other
            .links
            .iter()
            .filter(|link| link.field.ends_with(".key"))
            .count(),
        3
    );
}

#[test]
fn follows_shared_value_and_switch_roles_in_both_directions() {
    let model = trace_fixture();
    let graph = model.signal_graph();
    let aileron = graph
        .nodes
        .iter()
        .find(|node| node.label == "Aileron")
        .unwrap();
    let sa = graph.nodes.iter().find(|node| node.label == "SA").unwrap();
    assert_eq!(aileron.kind, SignalNodeKind::Control);
    assert_eq!(graph.coverage.declared_mixes, Some(2));
    assert_eq!(graph.coverage.decoded_mixes, 2);
    assert!(graph.coverage.partial_mixes.is_empty());
    assert!(graph.coverage.stop.is_none());
    assert_eq!(
        graph
            .links
            .iter()
            .filter(|l| l.field.starts_with("mixes["))
            .count(),
        5
    );
    for (from, to, role, field) in [
        (
            aileron.id.as_str(),
            "mixes[0]",
            SignalRole::Value,
            "mixes[0].input",
        ),
        (
            aileron.id.as_str(),
            "mixes[1]",
            SignalRole::Value,
            "mixes[1].input",
        ),
        (
            sa.id.as_str(),
            "mixes[0]",
            SignalRole::Activation,
            "mixes[0].active_condition",
        ),
        (
            "mixes[0]",
            "channels[0]",
            SignalRole::Destination,
            "mixes[0].channels[0].index",
        ),
        (
            "mixes[1]",
            "channels[1]",
            SignalRole::Destination,
            "mixes[1].channels[0].index",
        ),
    ] {
        let link = graph.links.iter().find(|link| link.field == field).unwrap();
        assert_eq!(
            (link.from.as_str(), link.to.as_str(), link.role),
            (from, to, role)
        );
        assert_eq!(link.status, SignalStatus::Resolved);
        assert_eq!(link.value, model.field(field).unwrap().typed);
    }
    let forward = graph.trace(&aileron.id, SignalDirection::Forward).unwrap();
    assert_eq!(
        forward.nodes,
        BTreeSet::from([
            aileron.id.as_str(),
            "mixes[0]",
            "mixes[1]",
            "channels[0]",
            "channels[1]",
        ])
    );
    let backward = graph
        .trace("channels[0]", SignalDirection::Backward)
        .unwrap();
    assert_eq!(
        backward.nodes,
        BTreeSet::from([
            aileron.id.as_str(),
            sa.id.as_str(),
            "mixes[0]",
            "channels[0]",
        ])
    );
    assert_eq!(
        backward.fields,
        BTreeSet::from([
            "mixes[0].input",
            "mixes[0].active_condition",
            "mixes[0].channels[0].index",
        ])
    );
    assert!(graph
        .trace("unavailable", SignalDirection::Forward)
        .is_none());
    let serialized = serde_json::to_value(graph).unwrap();
    assert_eq!(serialized["coverage"]["declaredMixes"], 2);
    let condition = serialized["links"]
        .as_array()
        .unwrap()
        .iter()
        .find(|link| link["field"] == "mixes[0].active_condition")
        .unwrap();
    assert_eq!(condition["role"], "activation");
    assert_eq!(condition["value"]["stored"]["member"], 1);
}

#[test]
fn keeps_each_destination_and_missing_channel_field() {
    let model = patch(
        &trace_fixture(),
        &[
            ("mixes[0].channels.count", &[3]),
            ("mixes[0].channels[0].index", &[1, 4, 65]),
        ],
    );
    let graph = model.signal_graph();
    let forward = graph.trace("mixes[0]", SignalDirection::Forward).unwrap();
    assert_eq!(
        forward.nodes,
        BTreeSet::from(["mixes[0]", "channels[0]", "channels[3]", "channels[64]"])
    );
    assert_eq!(forward.fields.len(), 3);
    let missing = graph
        .links
        .iter()
        .find(|link| link.to == "channels[64]")
        .unwrap();
    assert_eq!(missing.role, SignalRole::Destination);
    assert_eq!(missing.field, "mixes[0].channels[2].index");
    assert_eq!(missing.status, SignalStatus::Missing);
    assert_eq!(graph.coverage.partial_mixes, ["mixes[0]"]);
    assert_eq!(
        graph.coverage.partial_mix_reasons["mixes[0]"],
        ["Destination missing (mixes[0].channels[2].index)"]
    );
    assert_eq!(missing.value, Value::Integer(65));
    assert!(graph
        .nodes
        .iter()
        .find(|node| node.id == missing.to)
        .unwrap()
        .setting
        .is_none());
}

#[test]
fn terminates_cycles_without_reversing_existing_dependencies() {
    let model = patch(
        &trace_fixture(),
        &[
            ("mixes[0].input", &[16, 0, 1, 0]),
            ("mixes[1].input", &[16, 0, 0, 0]),
        ],
    );
    let dependencies = model.dependencies();
    assert!(dependencies.outgoing["mixes[0]"].contains("channels[1]"));
    assert!(!dependencies.outgoing.contains_key("channels[1]"));

    let graph = model.signal_graph();
    let forward = graph
        .trace("channels[0]", SignalDirection::Forward)
        .unwrap();
    assert_eq!(
        forward.nodes,
        BTreeSet::from(["channels[0]", "channels[1]", "mixes[0]", "mixes[1]"])
    );
    assert_eq!(forward.fields.len(), 4);
    let backward = graph
        .trace("channels[0]", SignalDirection::Backward)
        .unwrap();
    assert!(backward.nodes.is_superset(&forward.nodes));
    assert_eq!(backward.nodes.len(), 5); // Also reaches the enabling switch.
    assert_eq!(backward.fields.len(), 5);
}

#[test]
fn retains_unresolved_operands_and_distinguishes_absence_and_constants() {
    let model = patch(
        &trace_fixture(),
        &[
            ("mixes[0].input", &[8, 0x40, 0xad, 0x12]), // Unknown analog member and options.
            ("mixes[0].active_condition", &[11, 2, 4, 0]), // Unverified non-physical category.
            ("mixes[1].input", &[0x81, 0xfb]),          // Constant -5.
            ("mixes[1].channels[0].index", &[0]),
        ],
    );
    let graph = model.signal_graph();
    assert_eq!(graph.coverage.partial_mixes, ["mixes[0]"]);
    assert_eq!(
        graph.coverage.partial_mix_reasons["mixes[0]"],
        [
            "Condition unresolved (mixes[0].active_condition)",
            "Input unresolved (mixes[0].input)",
        ]
    );
    for (field, from, category, options, member) in [
        ("mixes[0].input", "source:1381:08:12ad:40", 8, 0x40, 0x12ad),
        (
            "mixes[0].active_condition",
            "source:1381:0b:0004:02",
            11,
            2,
            4,
        ),
    ] {
        let link = graph.links.iter().find(|link| link.field == field).unwrap();
        assert_eq!(link.from, from);
        assert_eq!(link.to, "mixes[0]");
        assert_eq!(link.status, SignalStatus::Unresolved);
        assert_eq!(
            link.value,
            Value::Source {
                category,
                options,
                member
            }
        );
    }
    let constant = graph
        .links
        .iter()
        .find(|link| link.field == "mixes[1].input")
        .unwrap();
    assert_eq!(constant.from, "constant:-5");
    assert_eq!(constant.value, Value::Integer(-5));
    assert!(graph
        .links
        .iter()
        .all(|link| link.field != "mixes[1].channels[0].index"));
    assert!(graph
        .links
        .iter()
        .all(|link| link.field != "mixes[1].active_condition"));
    let no_source = patch(&trace_fixture(), &[("mixes[1].input", &[0])]);
    assert!(no_source
        .signal_graph()
        .links
        .iter()
        .all(|link| link.field != "mixes[1].input"));
}

#[test]
fn resolves_a_logical_activation_to_its_model_slot() {
    let logic = fixture("logic-switch");
    let start = logic.field("logic_switches.count").unwrap().range.start;
    let end = logic.field("variables.count").unwrap().range.start;
    let model = patch(
        &trace_fixture(),
        &[
            ("mixes[0].active_condition", &[13, 0, 0, 0]),
            ("logic_switches.count", logic.raw(start..end).unwrap()),
        ],
    );
    let graph = model.signal_graph();
    let activation = graph
        .links
        .iter()
        .find(|link| link.field == "mixes[0].active_condition")
        .unwrap();
    assert_eq!(activation.from, "logic_switches[0]");
    assert_eq!(activation.role, SignalRole::Activation);
    assert_eq!(activation.status, SignalStatus::Resolved);
    let node = graph
        .nodes
        .iter()
        .find(|node| node.id == activation.from)
        .unwrap();
    assert_eq!(node.kind, SignalNodeKind::Logic);
    assert!(!model.physical_sources().contains_key(&activation.field));
    assert!(model.dependencies().outgoing["mixes[0]"].contains("logic_switches[0]"));
}

#[test]
fn keeps_verified_records_before_a_stop_and_marks_unmodeled_relationships() {
    let partial = patch(&trace_fixture(), &[("mixes[1].key", &[255, 0, 0, 0])]).signal_graph();
    assert_eq!(partial.coverage.declared_mixes, Some(2));
    assert_eq!(partial.coverage.decoded_mixes, 1);
    let stop = partial.coverage.stop.unwrap();
    assert_eq!(stop.path, "mixes[1]");
    assert_eq!(stop.reason, "mix key 255");
    assert!(partial
        .nodes
        .iter()
        .any(|n| n.id == "mixes[1]" && n.setting.as_deref() == Some("mixes[1].key")));
    assert_eq!(partial.coverage.partial_mixes, ["mixes[1]"]);
    assert_eq!(partial.links.len(), 3);
    assert!(partial
        .links
        .iter()
        .all(|link| link.field.starts_with("mixes[0]")));

    let unread = patch(&trace_fixture(), &[("channels[0].default", &[255])]).signal_graph();
    assert_eq!(unread.coverage.declared_mixes, None);
    assert_eq!(unread.coverage.decoded_mixes, 0);
    assert_eq!(unread.coverage.stop.unwrap().path, "channels[0]");
    assert!(unread.links.is_empty());

    let trace = trace_fixture();
    let widget_key = "screens[0].widgets[1].key";
    let mut unknown = trace
        .raw(trace.field(widget_key).unwrap().range.clone())
        .unwrap()
        .to_vec();
    unknown[0] = 0xfe;
    let late = patch(&trace, &[(widget_key, &unknown)]).signal_graph();
    assert_eq!(
        late.links,
        trace
            .signal_graph()
            .links
            .into_iter()
            .filter(|l| !l.field.starts_with("screens["))
            .collect::<Vec<_>>()
    );
    assert_eq!(late.coverage.decoded_mixes, 2);
    assert!(late.coverage.stop.unwrap().reason.contains("widget"));

    let stock = fixture("category-multi").signal_graph();
    assert_eq!(stock.coverage.declared_mixes, Some(5));
    assert_eq!(stock.coverage.decoded_mixes, 5);
    assert!(stock.coverage.partial_mixes.is_empty());
    assert!(stock.coverage.stop.is_none());
    assert!(stock
        .links
        .iter()
        .any(|link| link.role == SignalRole::Destination));

    let empty = fixture("default").signal_graph();
    assert_eq!(empty.coverage.declared_mixes, Some(0));
    assert_eq!(empty.coverage.decoded_mixes, 0);
    assert!(empty.coverage.stop.is_none());
}
