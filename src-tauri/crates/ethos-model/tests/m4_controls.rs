use ethos_model::{
    ControlKind, ControlUncertainty, Model, SignalDirection, SignalStatus, SwitchPosition, Value,
};
use std::{collections::BTreeSet, path::Path};

const BOARDS: [(&str, &str); 3] = [("x20s", "0581"), ("x20rs", "1581"), ("x20proaw", "1381")];

fn fixture(board: &str, case: &str) -> Model {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
        "../../../fixtures/models/m4/controls/{board}-{case}.bin"
    ));
    let bytes = std::fs::read(file).unwrap();
    let model = Model::parse(&bytes).unwrap();
    assert_eq!(model.to_bytes(), bytes);
    assert!(model.warnings().is_empty(), "{:?}", model.warnings());
    model
}

#[test]
fn wizard_sticks_retain_the_exact_operand_in_both_directions() {
    for (board, id) in BOARDS {
        let model = fixture(board, "plane");
        let graph = model.signal_graph();
        for (key, member, channel) in [(4, 3, 0), (5, 1, 1), (6, 0, 3), (16, 2, 2)] {
            let key_field = model
                .fields()
                .into_iter()
                .find(|f| {
                    f.path.starts_with("mixes[")
                        && f.path.ends_with(".key")
                        && matches!(f.typed, Value::Enum { raw, .. } if raw == key)
                })
                .unwrap_or_else(|| panic!("{board} {key} {graph:?}"));
            let mix = key_field.path.strip_suffix(".key").unwrap();
            let path = if key == 16 {
                format!("{mix}.input")
            } else {
                key_field.path.clone()
            };
            let stick = format!("control:{id}:analog:{member}");
            let link = graph
                .links
                .iter()
                .find(|l| l.field == path && l.from == stick && l.to == mix)
                .unwrap();
            assert_eq!(link.value, model.field(&path).unwrap().typed);
            let output = &graph
                .links
                .iter()
                .find(|l| l.from == mix && l.to == format!("channels[{channel}]"))
                .unwrap()
                .to;
            let forward = graph.trace(&stick, SignalDirection::Forward).unwrap();
            let reverse = graph.trace(output, SignalDirection::Backward).unwrap();
            assert!(
                forward.nodes.contains(output.as_str()) && reverse.nodes.contains(stick.as_str())
            );
            assert!(
                forward.fields.contains(path.as_str()) && reverse.fields.contains(path.as_str())
            );
        }
    }
}

#[test]
fn inventories_are_board_specific_and_include_isolated_controls() {
    for (board, id) in BOARDS {
        let model = fixture(board, "inputs");
        let inventory = model.control_inventory();
        assert_eq!(
            inventory.len(),
            match board {
                "x20s" => 35,
                "x20rs" => 37,
                _ => 39,
            }
        );
        let unique: BTreeSet<_> = inventory.iter().map(|c| &c.id).collect();
        assert_eq!(unique.len(), inventory.len());
        assert!(inventory
            .iter()
            .all(|c| c.id.starts_with(&format!("control:{id}:"))));
        let sources = model.physical_sources();
        assert!(sources
            .values()
            .all(|s| s.control.as_ref().is_none_or(|c| c.name != "SB")));
        assert!(inventory.iter().any(|c| c.name == "SB"));
        let pot = &sources["timers[0].start_condition"];
        assert_eq!(
            pot.control.as_ref().map(|c| c.name),
            (board == "x20s").then_some("Pot3")
        );
        assert_eq!(
            pot.uncertainty,
            (board != "x20s").then_some(ControlUncertainty::RadioConfiguration)
        );
        let sg = &sources["timers[0].reset_condition"];
        assert_eq!(sg.position, Some(SwitchPosition::Middle));
        assert_eq!(
            sg.control.as_ref().unwrap().positions.len(),
            if board == "x20proaw" { 2 } else { 3 }
        );
        assert_eq!(
            sg.uncertainty,
            (board == "x20proaw").then_some(ControlUncertainty::RadioConfiguration)
        );
        for (path, name) in [
            ("timers[1].start_condition", "FS6"),
            ("timers[1].reset_condition", "Trim RV"),
            ("timers[2].start_condition", "Gyro X axis"),
            ("timers[2].reset_condition", "Gyro Right"),
        ] {
            let source = &sources[path];
            assert_eq!(source.inverted, Some(true));
            assert_eq!(source.control.as_ref().unwrap().name, name);
            assert!(inventory.contains(source.control.as_ref().unwrap()));
        }
        assert_eq!(
            sources["timers[1].reset_condition"].position,
            Some(SwitchPosition::Up)
        );
    }
}

#[test]
fn distinguishes_trim_buttons_cross_assignments_and_external_inputs() {
    for (board, _) in BOARDS {
        let cross = fixture(board, "cross");
        assert_eq!(
            cross.field("cross_trims[0]").unwrap().typed,
            Value::Integer(1)
        );
        assert_eq!(
            cross.field("cross_trims[1]").unwrap().typed,
            Value::Integer(1)
        );
        let extra = fixture(board, "extra");
        let sources = extra.physical_sources();
        let trainer = sources["timers[0].start_condition"]
            .control
            .as_ref()
            .unwrap();
        assert_eq!(trainer.kind, ControlKind::Trainer);
        assert_eq!(trainer.name, "Trainer16");
        assert!(!extra.control_inventory().contains(trainer));
        assert!(!sources.contains_key("timers[0].reset_condition"));
        assert_eq!(
            sources["timers[1].start_condition"].position,
            Some(if board == "x20proaw" {
                SwitchPosition::Down
            } else {
                SwitchPosition::Left
            })
        );
        assert_eq!(
            sources["timers[1].reset_condition"].uncertainty,
            (board == "x20rs").then_some(ControlUncertainty::RadioConfiguration)
        );
        assert_eq!(
            sources["timers[2].start_condition"]
                .control
                .as_ref()
                .unwrap()
                .name,
            if board == "x20s" {
                "Slider right"
            } else {
                "Pot3"
            }
        );
    }
}

#[test]
fn repeated_labels_cannot_supply_a_missing_or_reassigned_input() {
    for (board, id) in BOARDS {
        let model = fixture(board, "plane");
        let mut bytes = model.to_bytes();
        // Keep valid source encoding, but replace Throttle by inverted Aileron.
        let path = "mixes[2].input";
        bytes[model.field(path).unwrap().range.clone()].copy_from_slice(&[8, 1, 3, 0]);
        for i in (0..4).rev() {
            let range = model
                .field(&format!("mixes[{i}].name"))
                .unwrap()
                .range
                .clone();
            bytes.splice(range, *b"\x08Throttle");
        }
        let length = (bytes.len() - 16) as u32;
        bytes[8..12].copy_from_slice(&length.to_le_bytes());
        let crc = ethos_model::crc16(&bytes[16..]);
        bytes[14..16].copy_from_slice(&crc.to_le_bytes());
        let altered = Model::parse(&bytes).unwrap();
        let graph = altered.signal_graph();
        for (index, member) in [(0, 3), (1, 1), (2, 3), (3, 0)] {
            let mix = format!("mixes[{index}]");
            let stick = format!("control:{id}:analog:{member}");
            assert!(graph.links.iter().any(|l| l.from == stick && l.to == mix));
        }
        assert_eq!(altered.physical_sources()[path].inverted, Some(true));
        assert!(!graph
            .links
            .iter()
            .any(|l| l.from == format!("control:{id}:analog:2") && l.to == "mixes[2]"));

        for (category, target, status) in [
            (17, "variables[30]", ethos_model::ReferenceStatus::Missing),
            (29, "lua.sources[30]", ethos_model::ReferenceStatus::Unknown),
        ] {
            let mut bytes = altered.to_bytes();
            bytes[altered.field(path).unwrap().range.clone()]
                .copy_from_slice(&[category, 0, 30, 0]);
            let crc = ethos_model::crc16(&bytes[16..]);
            bytes[14..16].copy_from_slice(&crc.to_le_bytes());
            let missing = Model::parse(&bytes).unwrap();
            assert!(!missing.physical_sources().contains_key(path));
            assert!(missing
                .dependencies()
                .links
                .iter()
                .any(|l| l.field == path && l.target == target && l.status == status));
        }
    }
}

#[test]
fn x20rs_35_fs3_edge_survives_variable_action_resave() {
    let path = "variables[0].actions[0].condition";
    for (options, inverted) in [(8, false), (9, true)] {
        for suffix in ["", "-reopen"] {
            let model = fixture("x20rs", &format!("35-option{options}{suffix}"));
            let sources = model.physical_sources();
            let source = &sources[path];
            assert_eq!(
                (source.category, source.member, source.options),
                (12, 2, options)
            );
            assert_eq!(source.inverted, Some(inverted));
            assert_eq!(source.unknown_options, 0);
            assert!(model
                .signal_graph()
                .links
                .iter()
                .any(|link| link.field == path
                    && link.from == "control:1581:function_switch:2"
                    && link.status == SignalStatus::Resolved));
        }
    }
}

#[test]
fn x20rs_35_edge_stays_scoped_to_measured_variable_conditions() {
    let model = fixture("x20rs", "35-option9");
    let condition = "variables[0].actions[0].condition";
    for (path, member, options, unknown) in [
        (condition, 1, 9, 8),
        (condition, 2, 0x49, 0x40),
        ("timers[0].start_condition", 2, 9, 8),
    ] {
        let mut bytes = model.to_bytes();
        bytes.splice(
            model.field(path).unwrap().range.clone(),
            [12, options, member, 0],
        );
        let length = (bytes.len() - 16) as u32;
        bytes[8..12].copy_from_slice(&length.to_le_bytes());
        let crc = ethos_model::crc16(&bytes[16..]);
        bytes[14..16].copy_from_slice(&crc.to_le_bytes());
        let altered = Model::parse(&bytes).unwrap();
        let sources = altered.physical_sources();
        assert_eq!(sources[path].unknown_options, unknown);
        assert_eq!(sources[path].inverted, Some(true));
        assert!(altered
            .signal_graph()
            .links
            .iter()
            .any(|link| link.field == path && link.status == SignalStatus::Unresolved));
    }

    // Header substitutions are negative controls only, not firmware captures.
    for (board, version) in [(0x0581_u16, 35), (0x0581, 34), (0x1581, 33)] {
        let mut bytes = model.to_bytes();
        bytes[12..14].copy_from_slice(&board.to_le_bytes());
        bytes[7] = version;
        let altered = Model::parse(&bytes).unwrap();
        assert_eq!(altered.physical_sources()[condition].unknown_options, 8);
    }
}
