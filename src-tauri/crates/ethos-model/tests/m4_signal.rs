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

fn duplicate(model: &Model, count: &str, next: &str) -> Vec<u8> {
    let record = model
        .raw(model.field(count).unwrap().range.end..model.field(next).unwrap().range.start)
        .unwrap();
    assert_eq!(model.field(count).unwrap().range.len(), 2);
    [&[2, 0][..], record, record].concat()
}

#[test]
fn write_logs_traces_each_selected_class_to_its_own_flag() {
    let logic = duplicate(
        &fixture("logic-and"),
        "logic_switches.count",
        "variables.count",
    );
    let logs = duplicate(&fixture("sf-write-logs"), "functions.count", "trainer.mode");
    let model = patch(
        &trace_fixture(),
        &[("logic_switches.count", &logic), ("functions.count", &logs)],
    );
    let model = patch(
        &model,
        &[
            ("functions[0].enabled", &[1]),
            ("functions[0].active_condition", &[13, 0, 0, 0]),
            ("functions[1].enabled", &[1]),
            ("functions[1].write_switches", &[0]),
            ("functions[1].write_sticks_and_pots", &[2]),
            ("functions[1].write_channels", &[1]),
        ],
    );
    let graph = model.signal_graph();
    let uses: Vec<_> = graph
        .links
        .iter()
        .filter(|link| link.field.contains(".write_"))
        .collect();
    let mut expected = BTreeSet::new();
    for i in [0, 1, 2, 3, 4, 5, 8, 9, 10] {
        expected.insert((
            format!("control:1381:analog:{i}"),
            "functions[0].write_sticks_and_pots",
        ));
    }
    for i in 0..12 {
        expected.insert((
            format!("control:1381:switch:{i}"),
            "functions[0].write_switches",
        ));
    }
    for i in 0..2 {
        for flag in [
            "functions[0].write_logic_switches",
            "functions[1].write_logic_switches",
        ] {
            expected.insert((format!("logic_switches[{i}]"), flag));
        }
    }
    assert_eq!(uses.len(), expected.len());
    for link in uses {
        assert!(
            expected.remove(&(link.from.clone(), link.field.as_str())),
            "{link:?}"
        );
        assert_eq!(link.to, link.field.split_once('.').unwrap().0);
        assert_eq!(link.role, SignalRole::Value);
        assert_eq!(link.status, SignalStatus::Resolved);
        assert_eq!(link.value, model.field(&link.field).unwrap().typed);
        let forward = graph.trace(&link.from, SignalDirection::Forward).unwrap();
        let backward = graph.trace(&link.to, SignalDirection::Backward).unwrap();
        assert!(
            forward.nodes.contains(link.to.as_str())
                && forward.fields.contains(link.field.as_str())
        );
        assert!(
            backward.nodes.contains(link.from.as_str())
                && backward.fields.contains(link.field.as_str())
        );
    }
    assert!(graph.links.iter().any(|l| l.from == "logic_switches[0]"
        && l.role == SignalRole::Activation
        && l.field == "functions[0].active_condition"));
    assert!(!model
        .dependencies()
        .links
        .iter()
        .any(|link| link.field.contains(".write_")));
}

#[test]
fn write_logs_requires_enabled_action_and_known_on_flags() {
    let logs = fixture("sf-write-logs");
    for enabled in [0, 2] {
        let model = patch(&logs, &[("functions[0].enabled", &[enabled])]);
        assert!(!model
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field.contains(".write_")));
    }
    for raw in [0, 2] {
        let model = patch(
            &logs,
            &[
                ("functions[0].enabled", &[1]),
                ("functions[0].write_switches", &[raw]),
                ("functions[0].write_sticks_and_pots", &[raw]),
                ("functions[0].write_logic_switches", &[raw]),
                (
                    "logic_switches.count",
                    &duplicate(
                        &fixture("logic-and"),
                        "logic_switches.count",
                        "variables.count",
                    ),
                ),
            ],
        );
        assert!(model.field("logic_switches[1].key").is_some());
        assert!(!model
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field.contains(".write_")));
    }
}

#[test]
fn one_logic_chain_can_drive_two_functions_and_their_distinct_operands() {
    let logic = duplicate(
        &fixture("logic-and"),
        "logic_switches.count",
        "variables.count",
    );
    let actions = duplicate(&fixture("sf-play-vario"), "functions.count", "trainer.mode");
    let model = patch(
        &trace_fixture(),
        &[
            ("logic_switches.count", &logic),
            ("functions.count", &actions),
        ],
    );
    let model = patch(
        &model,
        &[
            ("logic_switches[1].values[0]", &[13, 1, 0, 0]),
            ("functions[0].active_condition", &[13, 0, 1, 0]),
            ("functions[1].active_condition", &[13, 0, 1, 0]),
            ("functions[0].source", &[16, 0, 0, 0]),
            ("functions[1].source", &[16, 0, 1, 0]),
        ],
    );
    let graph = model.signal_graph();
    assert!(graph
        .links
        .iter()
        .any(|l| l.field == "logic_switches[1].values[0]"
            && l.status == SignalStatus::Resolved
            && l.value
                == Value::Source {
                    category: 13,
                    options: 1,
                    member: 0
                }));
    let trace = graph
        .trace("logic_switches[0]", SignalDirection::Forward)
        .unwrap();
    assert_eq!(
        trace.fields,
        BTreeSet::from([
            "logic_switches[1].values[0]",
            "functions[0].active_condition",
            "functions[1].active_condition"
        ])
    );
    for i in 0..2 {
        let id = format!("functions[{i}]");
        let upstream = graph.trace(&id, SignalDirection::Backward).unwrap();
        assert!(upstream.nodes.contains(format!("mixes[{i}]").as_str()));
        assert!(upstream.fields.contains("logic_switches[0].values[1]"));
        assert!(graph.links.iter().any(|l| l.to == id
            && l.role == SignalRole::Activation
            && l.from == "logic_switches[1]"));
        assert!(graph.links.iter().any(|l| l.to == id
            && l.role == SignalRole::Value
            && l.from == format!("channels[{i}]")));
    }
}

#[test]
fn repeated_curve_assignments_retain_exact_owner_role_and_condition() {
    let model = patch(
        &fixture("curve-mix-rate"),
        &[
            (
                "channels[0].default",
                &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0],
            ),
            ("mixes[0].channels[0].index", &[1]),
        ],
    );
    let graph = model.signal_graph();
    let uses: Vec<_> = graph
        .links
        .iter()
        .filter(|l| l.from == "curves[0]")
        .collect();
    assert_eq!(
        uses.iter().map(|l| l.field.as_str()).collect::<Vec<_>>(),
        [
            "channels[0].curve",
            "mixes[0].actions[1].curve.default",
            "mixes[0].actions[1].curve.rates[0].curve"
        ]
    );
    assert!(uses
        .iter()
        .all(|l| l.role == SignalRole::Modifier && l.status == SignalStatus::Resolved));
    assert_eq!(uses[0].to, "channels[0]");
    assert_eq!(uses[1].to, uses[2].to);
    let condition = "mixes[0].actions[1].curve.rates[0].condition";
    assert!(graph
        .links
        .iter()
        .any(|l| l.field == condition && l.role == SignalRole::Activation));
    let absent = patch(&model, &[(condition, &[0])]);
    assert_eq!(absent.field(condition).unwrap().typed, Value::Absent);
    assert!(!absent
        .signal_graph()
        .links
        .iter()
        .any(|l| l.field == condition));
    let unknown = patch(&model, &[(condition, &[11, 0, 1, 0])]);
    assert!(unknown
        .signal_graph()
        .links
        .iter()
        .any(|l| l.field == condition && l.status == SignalStatus::Unresolved));
}

#[test]
fn ordered_writes_to_virtual_channel_keep_feedback_and_modifiers() {
    let model = patch(
        &trace_fixture(),
        &[
            ("mixes[0].channels[0].index", &[64]),
            ("mixes[1].channels[0].index", &[64]),
            ("mixes[0].operation", &[1]),
            ("mixes[1].operation", &[2]),
            ("mixes[1].input", &[16, 0, 63, 0]),
            ("mixes[0].actions[0].weight", &[17, 0, 5, 0]),
        ],
    );
    let graph = model.signal_graph();
    let writes: Vec<_> = graph
        .links
        .iter()
        .filter(|l| l.to == "channels[63]")
        .map(|l| l.from.as_str())
        .collect();
    assert_eq!(writes, ["mixes[0]", "mixes[1]"]);
    assert_eq!(model.field("mixes[0].operation").unwrap().value, "Multiply");
    assert_eq!(model.field("mixes[1].operation").unwrap().value, "Replace");
    let trace = graph
        .trace("channels[63]", SignalDirection::Backward)
        .unwrap();
    assert!(trace.fields.contains("mixes[1].input"));
    assert!(graph.links.iter().any(|l| l.from == "variables[5]"
        && l.role == SignalRole::Modifier
        && l.status == SignalStatus::Missing));
}

#[test]
fn cross_trim_changes_button_assignment_but_not_the_mix_trim_value() {
    let model = patch(
        &fixture("category-glider"),
        &[
            ("cross_trims[3]", &[1]),
            ("mixes[0].active_condition", &[15, 0, 7, 0]),
        ],
    );
    assert!(!model
        .dependencies()
        .links
        .iter()
        .any(|l| l.field == "mixes[0].active_condition"));
    let graph = model.signal_graph();
    assert!(graph.links.iter().any(|l| l.from == "control:1381:trim:3"
        && l.to == "mixes[0]"
        && l.role == SignalRole::Activation));
    assert!(graph
        .links
        .iter()
        .any(|l| l.from == "trims[3]" && l.to == "mixes[0]" && l.field == "mixes[0].trim"));
    assert!(!graph
        .links
        .iter()
        .any(|l| l.from == "trims[1]" && l.to == "mixes[0]"));
    let off = patch(&model, &[("mixes[0].trim", &[1])]);
    assert!(!off
        .signal_graph()
        .links
        .iter()
        .any(|l| l.to == "mixes[0]" && l.from.starts_with("trims[")));
}

#[test]
fn default_throttle_trim_follows_the_function_on_each_native_board() {
    for board in ["x20s", "x20rs", "x20proaw"] {
        let seed = fixture(&format!("m4/controls/{board}-plane"));
        let model = patch(&seed, &[("cross_trims[2]", &[1])]);
        let graph = model.signal_graph();
        assert!(graph.links.iter().any(|l| l.from == "trims[2]"
            && l.to == "mixes[2]"
            && l.field == "mixes[2].input_trim"
            && l.status == SignalStatus::Resolved));
        assert!(!graph
            .links
            .iter()
            .any(|l| l.from == "trims[1]" && l.to == "mixes[2]"));
    }
}

#[test]
fn reversed_cross_trims_keep_functional_modifiers_and_saved_assignments_separate() {
    for profile in [
        "X20S-1.5.13",
        "X20S-1.5.18",
        "X20S-1.6.0",
        "X20S-1.6.1",
        "X20S-1.6.3",
        "X20RS-1.6.3",
        "X20PROAW-1.6.3",
        "X20S-1.6.4",
        "X20RS-1.6.4",
        "X20RS-26.1.0",
        "X20RS-26.1.2",
    ] {
        let model = fixture(&format!("m4/trims/{profile}-reversed"));
        let graph = model.signal_graph();
        let deps = model.dependencies();
        assert!(
            !graph
                .coverage
                .partial_mix_reasons
                .values()
                .flatten()
                .any(|reason| reason == "Stick trim mapping unverified"),
            "{profile}"
        );
        for (mix, slot) in [3, 1, 2, 0].into_iter().enumerate() {
            let id = format!("mixes[{mix}]");
            let selector = if mix == 2 { "input_trim" } else { "trim" };
            assert!(deps.incoming[&format!("trims[{}]", 3 - slot)]
                .contains(&format!("cross_trims[{slot}]")));
            let modifiers: Vec<_> = graph
                .links
                .iter()
                .filter(|l| l.to == id && l.from.starts_with("trims["))
                .collect();
            assert_eq!(modifiers.len(), 1, "{profile} {id}");
            let link = modifiers[0];
            assert_eq!(link.from, format!("trims[{slot}]"), "{profile} {id}");
            assert_eq!(link.field, format!("{id}.{selector}"));
            assert_eq!(link.status, SignalStatus::Resolved);
            assert_eq!(link.role, SignalRole::Modifier);
        }
        for (selector, expected) in [([14, 0, 254, 255], None), ([14, 0, 0, 0], Some("trims[0]"))] {
            let altered = patch(
                &model,
                &[("mixes[2].input_trim", &selector), ("mixes[0].trim", &[1])],
            );
            let graph = altered.signal_graph();
            assert!(!graph
                .links
                .iter()
                .any(|l| l.to == "mixes[0]" && l.from.starts_with("trims[")));
            let trims: Vec<_> = graph
                .links
                .iter()
                .filter(|l| l.to == "mixes[2]" && l.from.starts_with("trims["))
                .map(|l| l.from.as_str())
                .collect();
            assert_eq!(trims, expected.into_iter().collect::<Vec<_>>());
        }
    }
}

#[test]
fn divergent_unmeasured_cross_trim_is_a_gap() {
    // Synthetic X20RS 0.1.33 prefix using the same airplane mix layout.
    let mut bytes = fixture("m4/trims/X20RS-1.6.3-reversed").to_bytes();
    bytes[7] = 33;
    let model = Model::parse(&bytes).unwrap();
    let graph = model.signal_graph();
    assert!(graph
        .coverage
        .partial_mixes
        .contains(&"mixes[0]".to_string()));
    assert!(!graph
        .links
        .iter()
        .any(|l| l.to == "mixes[0]" && l.from.starts_with("trims[")));
    let identity = patch(&model, &[("cross_trims[3]", &[3])]);
    assert!(identity
        .signal_graph()
        .links
        .iter()
        .any(|l| l.to == "mixes[0]" && l.from == "trims[3]" && l.field == "mixes[0].trim"));
}

#[test]
fn x20s_163_fixed_mixes_use_functional_trims_only_for_measured_settings() {
    for (kind, rudder) in [("heli", 3), ("multi", 2)] {
        let model = fixture(&format!("m4/trims/X20S-1.6.3-{kind}-reversed"));
        let graph = model.signal_graph();
        let deps = model.dependencies();
        for (mix, slot) in [(0, 3), (1, 1), (rudder, 0)] {
            let id = format!("mixes[{mix}]");
            assert!(deps.incoming[&format!("trims[{}]", 3 - slot)]
                .contains(&format!("cross_trims[{slot}]")));
            let links: Vec<_> = graph
                .links
                .iter()
                .filter(|l| l.to == id && l.from.starts_with("trims["))
                .collect();
            assert_eq!(links.len(), 1, "{kind} {id}");
            assert_eq!(links[0].from, format!("trims[{slot}]"));
            assert_eq!(links[0].field, format!("{id}.trim"));
            assert_eq!(links[0].role, SignalRole::Modifier);
            assert_eq!(links[0].status, SignalStatus::Resolved);
            assert!(!graph.coverage.partial_mixes.contains(&id));
            let changed = patch(&model, &[(&format!("{id}.trim"), &[1])]).signal_graph();
            assert!(!changed
                .links
                .iter()
                .any(|l| l.to == id && l.from.starts_with("trims[")));
            if kind == "heli" && mix < 2 {
                assert!(changed.coverage.partial_mix_reasons[&id]
                    .iter()
                    .any(|s| s == "Stick trim mapping unverified"));
            }
        }
        if kind == "heli" {
            let swash = patch(&model, &[("model.swash_type", &[4])]).signal_graph();
            for id in ["mixes[0]", "mixes[1]", "mixes[3]"] {
                assert!(swash.coverage.partial_mix_reasons[id]
                    .iter()
                    .any(|s| s == "Stick trim mapping unverified"));
            }
        }
    }
}

#[test]
fn historical_stock_controls_exclude_other_mix_types_selectors_and_throttle_inputs() {
    let seed = fixture("m4/trims/X20S-1.6.3-reversed");
    // Cyclic and multirotor mixes omit the airplane differential operand.
    for (key, input) in [(8u32, [8, 0, 1, 0]), (12, [8, 1, 2, 0])] {
        let model = patch(
            &seed,
            &[
                ("mixes[0].key", &key.to_le_bytes()),
                ("mixes[0].differential", &[]),
                ("mixes[1].trim", &[2]),
                ("mixes[2].input", &input),
            ],
        );
        let graph = model.signal_graph();
        for (id, expected) in [
            ("mixes[0]", "Stick trim mapping unverified"),
            ("mixes[1]", "Unknown trim setting"),
            ("mixes[2]", "Stick trim mapping unverified"),
        ] {
            assert!(graph.coverage.partial_mix_reasons[id]
                .iter()
                .any(|s| s == expected));
            assert!(!graph
                .links
                .iter()
                .any(|l| l.to == id && l.from.starts_with("trims[")));
        }
    }
}

#[test]
fn sg_middle_identifies_a_saved_trigger_without_promising_a_physical_detent() {
    let path = "mixes[0].active_condition";
    let seed = fixture("category-glider");
    for (member, options, expected) in [
        (19, 0, SignalStatus::Resolved),
        (19, 64, SignalStatus::Unresolved),
        (16, 0, SignalStatus::Unresolved),
    ] {
        let model = patch(&seed, &[(path, &[10, options, member, 0])]);
        let sources = model.physical_sources();
        let use_site = &sources[path];
        assert!(use_site.uncertainty.is_some());
        assert_eq!(use_site.control.as_ref().unwrap().positions.len(), 2);
        let graph = model.signal_graph();
        let link = graph.links.iter().find(|l| l.field == path).unwrap();
        assert_eq!(link.status, expected);
        if expected == SignalStatus::Resolved {
            assert_eq!(link.from, "control:1381:switch:6");
            assert!(graph.coverage.partial_mixes.is_empty());
        }
    }
}

#[test]
fn native_aw_aileron_to_flaps_has_an_implicit_input_and_optional_trim() {
    let seed = fixture("category-glider-flaps");
    let model = patch(
        &seed,
        &[
            ("mixes[0].key", &17u32.to_le_bytes()),
            ("mixes[0].active_condition", &[0]),
            ("cross_trims[3]", &[0]),
        ],
    );
    let graph = model.signal_graph();
    assert!(graph.coverage.partial_mixes.is_empty());
    assert!(graph.links.iter().any(|l| l.from == "control:1381:analog:3"
        && l.field == "mixes[0].key"
        && l.role == SignalRole::Value));
    assert!(graph
        .links
        .iter()
        .any(|l| l.from == "trims[3]" && l.field == "mixes[0].trim"));
    let off = patch(&model, &[("mixes[0].trim", &[1])]);
    assert!(!off
        .signal_graph()
        .links
        .iter()
        .any(|l| l.from == "trims[3]" && l.to == "mixes[0]"));
}

#[test]
fn x20rs_163_flap_pair_is_a_prerequisite_and_not_an_input() {
    let seed = fixture("m4/trims/X20RS-1.6.3-paired-reversed");
    for model in [
        seed.clone(),
        patch(
            &seed,
            &[
                ("mixes[4].weight", &[129, 100]),
                ("mixes[4].active_condition", &[0]),
            ],
        ),
        patch(&seed, &[("mixes[4].trim", &[1])]),
    ] {
        let graph = model.signal_graph();
        assert!(!graph.coverage.partial_mix_reasons.contains_key("mixes[4]"));
        let incoming: Vec<_> = graph.links.iter().filter(|l| l.to == "mixes[4]").collect();
        assert!(incoming.iter().any(|l| l.from == "control:1581:analog:3"
            && l.field == "mixes[4].key"
            && l.status == SignalStatus::Resolved
            && l.role == SignalRole::Value));
        assert!(!incoming.iter().any(|l| l.from == "mixes[3]"));
        assert_eq!(
            incoming
                .iter()
                .any(|l| l.from == "trims[3]" && l.field == "mixes[4].trim"),
            model.field("mixes[4].trim").unwrap().value == "On"
        );
    }
    let mut options = seed
        .raw(seed.field("model.airframe_options").unwrap().range.clone())
        .unwrap()
        .to_vec();
    options[4] = 0;
    for (field, replacement) in [
        ("model.airframe_options", options.as_slice()),
        ("mixes[3].channels[0].index", &[5]),
        ("mixes[4].channels[1].index", &[6]),
        ("mixes[4].active_condition", &[1, 1, 0, 0]),
        ("mixes[4].weight", &[129, 38]),
        ("mixes[4].flight_mode_mask", &[1, 0, 0, 0]),
        ("mixes[4].differential", &[129, 5]),
        ("mixes[4].trim", &[2]),
    ] {
        let graph = patch(&seed, &[(field, replacement)]).signal_graph();
        assert!(
            graph.coverage.partial_mix_reasons["mixes[4]"]
                .iter()
                .any(|s| s == "Implicit input unverified"),
            "{field}"
        );
        assert!(!graph
            .links
            .iter()
            .any(|l| matches!(l.field.as_str(), "mixes[4].key" | "mixes[4].trim")));
    }
}

#[test]
fn channel_spans_and_other_effects_preserve_each_use() {
    let graph = fixture("rf-external-ppm").signal_graph();
    let channels: Vec<_> = graph
        .links
        .iter()
        .filter(|l| l.to == "rf.modules[1]" && l.field == "rf.modules[1].channel_range")
        .map(|l| l.from.clone())
        .collect();
    assert_eq!(
        channels,
        (0..8).map(|i| format!("channels[{i}]")).collect::<Vec<_>>()
    );
    let model = patch(
        &fixture("special-function"),
        &[("functions[0].target", &[21, 0, 0, 0])],
    );
    let graph = model.signal_graph();
    let trace = graph
        .trace("functions[0]", SignalDirection::Forward)
        .unwrap();
    assert!(trace.nodes.contains("timers[0]"));
    assert!(trace.nodes.contains("screens[0].widgets[1]"));
    let model = patch(
        &fixture("calc-power"),
        &[("telemetry.sensors[0].current_source", &[20, 0, 0, 0])],
    );
    let graph = model.signal_graph();
    assert!(graph
        .nodes
        .iter()
        .any(|n| n.kind == SignalNodeKind::Trainer && n.label == "Trainer1"));
    assert!(graph
        .links
        .iter()
        .any(|l| l.to == "telemetry.sensors[0]" && l.from == "control:1381:trainer:0"));
}

#[test]
fn trainer_routes_keep_master_and_per_channel_conditions_separate() {
    let model = patch(
        &fixture("trainer-master-destination"),
        &[
            ("trainer.condition", &[10, 0, 0, 0]),
            ("trainer.channels[0].active_condition", &[10, 0, 3, 0]),
        ],
    );
    let graph = model.signal_graph();
    let trace = graph
        .trace("control:1381:analog:2", SignalDirection::Backward)
        .unwrap();
    for field in [
        "trainer.condition",
        "trainer.channels[0].mode",
        "trainer.channels[0].active_condition",
        "trainer.channels[0].destination",
    ] {
        assert!(trace.fields.contains(field));
    }
    assert!(!trace.fields.contains("trainer.channels[1].destination"));
}

#[test]
fn modern_glasses_widget_and_connector_are_independent_effects() {
    for version in ["26.1.0", "26.1.2"] {
        let model = patch(
            &fixture(&format!("m4/modern/{version}-stock")),
            &[("sport_connector.power_condition", &[10, 0, 0, 0])],
        );
        let graph = model.signal_graph();
        assert!(graph.links.iter().any(|l| l.from == "timers[0]"
            && l.to == "glasses_screen.widgets[0]"
            && l.role == SignalRole::Value));
        assert!(graph
            .links
            .iter()
            .any(|l| l.to == "sport_connector" && l.role == SignalRole::Activation));
    }
}
#[test]
fn modern_trainer_keeps_configured_rows_and_distinguishes_unknown_modes() {
    for version in ["26.1.0", "26.1.2"] {
        let model = fixture(&format!("m4/modern/{version}-trainer"));
        let graph = model.signal_graph();
        let trace = graph
            .trace("trainer.links[0]", SignalDirection::Forward)
            .unwrap();
        // Saved relationships survive both State Disable and channel Off.
        assert!(trace.nodes.contains("trainer.bluetooth"));
        assert!(trace
            .fields
            .contains("trainer.bluetooth.channels[0].destination"));
        assert!(!trace.nodes.contains("trainer.cable"));
        for (i, label) in ["Off", "Add", "Replace"].iter().enumerate() {
            let path = format!("trainer.bluetooth.channels[{i}].mode");
            assert!(graph.links.iter().any(|l| l.field == path
                && l.status == SignalStatus::Resolved
                && matches!(&l.value, Value::Enum {raw, label: Some(name)} if *raw == i as i64 && name == label)));
        }

        let path = "trainer.bluetooth.channels[1].mode";
        let unknown_state = patch(&model, &[("trainer.bluetooth.mode", &[99])]);
        assert!(unknown_state
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == "trainer.links[0]" && l.status == SignalStatus::Unresolved));
        let unknown = patch(&model, &[("trainer.bluetooth.mode", &[2]), (path, &[99])]);
        assert!(unknown.signal_graph().links.iter().any(|l| l.field == path
            && l.status == SignalStatus::Unresolved
            && l.value
                == Value::Enum {
                    raw: 99,
                    label: None
                }));
    }
}

#[test]
fn verified_inverted_mode_keeps_its_saved_option_and_other_bits_stay_unknown() {
    let model = patch(
        &trace_fixture(),
        &[
            ("mixes[0].active_condition", &[24, 1, 0, 0]),
            ("mixes[1].active_condition", &[24, 2, 0, 0]),
        ],
    );
    let graph = model.signal_graph();
    for (i, status) in [SignalStatus::Resolved, SignalStatus::Unresolved]
        .iter()
        .enumerate()
    {
        let field = format!("mixes[{i}].active_condition");
        let link = graph.links.iter().find(|l| l.field == field).unwrap();
        assert_eq!(link.from, "flight_modes[0]");
        assert_eq!(link.status, *status);
        assert_eq!(link.value, model.field(&field).unwrap().typed);
    }
}

#[test]
fn restricted_mask_offers_each_allowed_mode_as_an_alternative() {
    let seed = fixture("m4/matrix/X20PROAW");
    let count = seed.field("flight_modes.count").unwrap();
    let rows = seed
        .raw(count.range.end..seed.field("mixes.count").unwrap().range.start)
        .unwrap();
    let four = [&[4, 0][..], rows].concat();
    let path = "mixes[0].flight_mode_mask";
    for (bits, allowed) in [
        (5u32, vec!["flight_modes[0]", "flight_modes[2]"]),
        (15, vec![]),
        (0, vec![]),
    ] {
        let model = patch(&seed, &[(&count.path, &four), (path, &bits.to_le_bytes())]);
        assert_eq!(
            model.field(path).unwrap().typed,
            Value::Integer(bits.into())
        );
        let graph = model.signal_graph();
        let modes: Vec<_> = graph
            .links
            .iter()
            .filter(|l| l.field == path && l.role == SignalRole::Activation && l.to == "mixes[0]")
            .map(|l| l.from.as_str())
            .collect();
        assert_eq!(modes, allowed);
    }
}

#[test]
fn native_163_inverted_events_require_the_measured_board_member_and_slot() {
    for board in ["x20rs", "x20s"] {
        let seed = fixture(&format!("m4/controls/{board}-34-and"));
        for slot in 0..4 {
            let path = format!("logic_switches[0].values[{slot}]");
            for member in [1, 2] {
                let model = patch(&seed, &[(&path, &[27, 1, member, 0])]);
                let graph = model.signal_graph();
                let link = graph.links.iter().find(|l| l.field == path).unwrap();
                assert_eq!(
                    link.status == SignalStatus::Resolved,
                    (board == "x20rs" && slot == 1) || (member == 2 && slot == 3),
                    "{board} member {member} slot {slot}"
                );
                assert_eq!(link.value, model.field(&path).unwrap().typed);
            }
        }
    }
}

#[test]
fn throttle_inversion_is_scoped_to_measured_and_operands() {
    let logic = duplicate(
        &fixture("logic-and"),
        "logic_switches.count",
        "variables.count",
    );
    let path = "logic_switches[0].values[1]";
    for (profile, expected) in [
        ("default", SignalStatus::Resolved),
        ("m4/trims/X20RS-1.6.4-reversed", SignalStatus::Resolved),
        ("m4/controls/x20rs-plane", SignalStatus::Resolved),
        ("m4/modern/26.1.0-stock", SignalStatus::Resolved),
        ("m4/modern/26.1.2-stock", SignalStatus::Unresolved),
        ("m4/trims/X20S-1.6.4-reversed", SignalStatus::Unresolved),
        ("m4/controls/x20s-plane", SignalStatus::Unresolved),
    ] {
        let seed = patch(&fixture(profile), &[("logic_switches.count", &logic)]);
        for (member, label) in [(1, "Throttle cut"), (2, "Throttle active")] {
            let model = patch(&seed, &[(path, &[27, 1, member, 0])]);
            let graph = model.signal_graph();
            let link = graph.links.iter().find(|l| l.field == path).unwrap();
            assert_eq!(link.status, expected, "{profile}");
            assert_eq!(link.role, SignalRole::Value);
            assert_eq!(link.value, model.field(path).unwrap().typed);
            if expected == SignalStatus::Resolved {
                assert!(graph
                    .nodes
                    .iter()
                    .any(|n| n.id == link.from && n.label == label));
            }
        }
    }
    let first = "logic_switches[0].values[0]";
    for (seed, raw) in [
        ("logic-gt", [27, 1, 1, 0]),
        ("logic-or", [27, 1, 2, 0]),
        ("logic-and", [27, 1, 3, 0]),
        ("logic-and", [27, 3, 1, 0]),
    ] {
        let model = patch(&fixture(seed), &[(first, &raw)]);
        assert!(model
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == first && l.status == SignalStatus::Unresolved));
    }
}

#[test]
fn telemetry_alive_inversion_requires_a_known_sensor_and_boolean_use() {
    let sensors = fixture("throttle-before");
    let records = sensors
        .raw(
            sensors
                .field("telemetry.sensors.count")
                .unwrap()
                .range
                .start..sensors.field("telemetry.competition").unwrap().range.start,
        )
        .unwrap();
    let operand = "logic_switches[0].values[1]";
    let pause = "screens[1].widgets[0].pause_condition";
    for (seed, path, role) in [
        ("logic-and", operand, SignalRole::Value),
        ("chart-widget", pause, SignalRole::Activation),
    ] {
        let seed = patch(&fixture(seed), &[("telemetry.sensors.count", records)]);
        for (raw, expected) in [
            ([23, 0, 1, 0], SignalStatus::Resolved),
            ([23, 1, 1, 0], SignalStatus::Resolved),
            ([23, 1, 200, 0], SignalStatus::Missing),
            ([23, 3, 1, 0], SignalStatus::Unresolved),
            ([22, 1, 1, 0], SignalStatus::Unresolved),
        ] {
            let model = patch(&seed, &[(path, &raw)]);
            let graph = model.signal_graph();
            let link = graph.links.iter().find(|l| l.field == path).unwrap();
            assert_eq!(link.role, role);
            assert_eq!(link.status, expected);
            assert_eq!(link.from, format!("telemetry.sensors[{}]", raw[2]));
            assert_eq!(link.value, model.field(path).unwrap().typed);
            if expected == SignalStatus::Resolved {
                assert!(graph
                    .nodes
                    .iter()
                    .any(|n| n.id == link.from && n.label == "Throttle volts"));
            }
        }
    }
    let logic = duplicate(
        &fixture("logic-and"),
        "logic_switches.count",
        "variables.count",
    );
    let rs = patch(
        &fixture("m4/controls/x20rs-plane"),
        &[
            ("logic_switches.count", &logic),
            ("telemetry.sensors.count", records),
        ],
    );
    let rs = patch(&rs, &[(operand, &[23, 1, 1, 0])]);
    assert!(rs
        .signal_graph()
        .links
        .iter()
        .any(|l| l.field == operand && l.status == SignalStatus::Unresolved));
    for (seed, path) in [
        ("logic-gt", "logic_switches[0].values[0]"),
        ("chart-widget", "screens[1].widgets[0].source"),
        ("logic-and", "logic_switches[0].active_condition"),
    ] {
        let model = patch(
            &fixture(seed),
            &[("telemetry.sensors.count", records), (path, &[23, 1, 1, 0])],
        );
        assert!(model
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == path && l.status == SignalStatus::Unresolved));
    }
}

#[test]
fn source_options_keep_verified_identity_and_never_fill_a_missing_slot() {
    let trace = trace_fixture();
    for (cat, option, member, label) in [
        (1, 1, 0, "Always off"),
        (27, 1, 2, "Throttle active"),
        (27, 0, 6, "Flight reset"),
        (28, 0, 0, "Maximum"),
    ] {
        let model = patch(
            &trace,
            &[("mixes[0].active_condition", &[cat, option, member, 0])],
        );
        let graph = model.signal_graph();
        let link = graph
            .links
            .iter()
            .find(|l| l.field == "mixes[0].active_condition")
            .unwrap();
        assert_eq!(link.status, SignalStatus::Resolved);
        assert!(graph
            .nodes
            .iter()
            .any(|n| n.id == link.from && n.label == label));
    }
    let layout = fixture("layout-references");
    for (option, slot, expected) in [
        (2, 1, SignalStatus::Resolved),
        (4, 1, SignalStatus::Resolved),
        (10, 1, SignalStatus::Resolved),
        (64, 1, SignalStatus::Unresolved),
        (2, 200, SignalStatus::Missing),
    ] {
        let model = patch(
            &layout,
            &[("timers[0].start_condition", &[22, option, slot, 0])],
        );
        let graph = model.signal_graph();
        let link = graph
            .links
            .iter()
            .find(|l| l.field == "timers[0].start_condition")
            .unwrap();
        assert_eq!(link.from, format!("telemetry.sensors[{slot}]"));
        assert_eq!(link.status, expected);
    }
}

#[test]
fn saved_fades_preserve_units_and_source_valued_settings() {
    let model = patch(
        &fixture("flight-mode"),
        &[
            ("flight_modes[1].fade_in", &[0x81, 15]),
            ("flight_modes[1].fade_out", &[8, 0, 3, 0]),
        ],
    );
    let fade = model.field("flight_modes[1].fade_in").unwrap();
    assert_eq!(fade.typed, Value::FixedPoint { raw: 15, scale: 10 });
    assert_eq!(fade.value, "1.5 s");
    assert!(model
        .signal_graph()
        .links
        .iter()
        .any(|l| l.field == "flight_modes[1].fade_out"
            && l.from == "control:1381:analog:3"
            && l.role == SignalRole::Modifier));
}

#[test]
fn unknown_operation_retains_record_boundaries_but_cannot_verify_destination_flow() {
    let model = patch(&trace_fixture(), &[("mixes[0].operation", &[255])]);
    assert!(model.decode_stop().is_none());
    let graph = model.signal_graph();
    assert_eq!(graph.coverage.decoded_mixes, 2);
    assert_eq!(graph.coverage.partial_mixes, ["mixes[0]"]);
    assert!(graph.links.iter().any(|l| l.from == "mixes[0]"
        && l.role == SignalRole::Destination
        && l.status == SignalStatus::Unresolved));
    assert!(graph.links.iter().any(|l| l.from == "mixes[1]"
        && l.role == SignalRole::Destination
        && l.status == SignalStatus::Resolved));
}

#[test]
fn extra_trim_members_start_after_the_boards_physical_trims() {
    let source = fixture("extra-trim-name");
    let start = source.field("extra_trims.count").unwrap().range.start;
    let end = source.field("cross_trims.count").unwrap().range.start;
    let rows = source.raw(start..end).unwrap();
    for (seed, first) in [(trace_fixture(), 6), (fixture("m4/matrix/X20S"), 4)] {
        let model = patch(
            &seed,
            &[
                ("extra_trims.count", rows),
                ("mixes[0].input", &[14, 0, first, 0]),
            ],
        );
        let graph = model.signal_graph();
        let input = graph
            .links
            .iter()
            .find(|l| l.field == "mixes[0].input")
            .unwrap();
        assert_eq!(input.from, "extra_trims[0]");
        assert_eq!(input.status, SignalStatus::Resolved);
        let missing = patch(&seed, &[("mixes[0].input", &[14, 0, first, 0])]);
        assert!(missing
            .signal_graph()
            .links
            .iter()
            .any(|l| l.field == "mixes[0].input" && l.status == SignalStatus::Missing));
    }
}

#[test]
fn native_163_abs_greater_accepts_only_the_measured_analog_operands() {
    let seed = fixture("m4/controls/x20s-34-abs08");
    let path = "logic_switches[0].values[0]";
    for threshold in [10, 50] {
        for member in [0, 1, 3] {
            let model = patch(
                &seed,
                &[
                    (path, &[8, 8, member, 0]),
                    ("logic_switches[0].values[1]", &[129, threshold]),
                ],
            );
            assert!(model
                .signal_graph()
                .links
                .iter()
                .any(|l| l.field == path && l.status == SignalStatus::Resolved));
        }
    }
    for (member, options, resolved) in [
        (0, 8, true),
        (1, 8, true),
        (3, 8, true),
        (2, 8, false),
        (0, 9, false),
    ] {
        let m = patch(&seed, &[(path, &[8, options, member, 0])]);
        let sources = m.physical_sources();
        assert_eq!(sources[path].options, options);
        assert_eq!(sources[path].unknown_options == 0, resolved);
        let graph = m.signal_graph();
        let link = graph.links.iter().find(|l| l.field == path).unwrap();
        assert_eq!(link.status == SignalStatus::Resolved, resolved);
        assert_eq!(link.value, m.field(path).unwrap().typed);
    }
    for (field, bytes) in [
        ("logic_switches[0].key", &[3][..]),
        ("logic_switches[0].values[1]", &[129, 49]),
    ] {
        let model = patch(&seed, &[(field, bytes)]);
        assert_eq!(model.physical_sources()[path].unknown_options, 8);
    }
}

#[test]
fn native_163_variable_edge_is_limited_to_fs3() {
    let seed = fixture("m4/controls/x20rs-34-fs38");
    let path = "variables[0].actions[0].condition";
    for (member, options, resolved) in [(2, 8, true), (2, 9, true), (1, 8, false), (2, 10, false)] {
        let model = patch(&seed, &[(path, &[12, options, member, 0])]);
        let sources = model.physical_sources();
        assert_eq!(sources[path].options, options);
        assert_eq!(sources[path].inverted, Some(options & 1 != 0));
        assert_eq!(sources[path].unknown_options == 0, resolved);
        let graph = model.signal_graph();
        let link = graph.links.iter().find(|l| l.field == path).unwrap();
        assert_eq!(link.status == SignalStatus::Resolved, resolved);
        assert_eq!(link.value, model.field(path).unwrap().typed);
    }
}

#[test]
fn variable_function_switch_edge_keeps_one_control_and_two_qualifiers() {
    let field = "variables[0].actions[0].condition";
    for (options, inverted) in [(8, false), (9, true)] {
        let m = patch(
            &fixture("var-action-switch"),
            &[(field, &[12, options, 2, 0])],
        );
        let sources = m.physical_sources();
        let source = &sources[field];
        assert_eq!(source.control.as_ref().unwrap().name, "FS3");
        assert_eq!(source.options, options);
        assert_eq!(source.unknown_options, 0);
        assert_eq!(source.inverted, Some(inverted));
        assert!(m.signal_graph().links.iter().any(|link| link.field == field
            && link.from == "control:1381:function_switch:2"
            && link.status == SignalStatus::Resolved));
    }
    // The same byte on an unverified value operand should still be flagged.
    let unknown = patch(&trace_fixture(), &[("mixes[0].input", &[12, 8, 2, 0])]);
    assert_eq!(
        unknown.physical_sources()["mixes[0].input"].unknown_options,
        8
    );
    assert_eq!(unknown.signal_graph().coverage.partial_mixes, ["mixes[0]"]);
}
