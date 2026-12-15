use ethos_model::{
    crc16, ControlKind, ControlUncertainty, Model, ReferenceStatus, SwitchPosition, Value,
};
use std::{fs, path::Path};

fn fixture(name: &str) -> Model {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/models");
    let bytes = fs::read(dir.join(format!("{name}.bin"))).unwrap();
    let model = Model::parse(&bytes).unwrap();
    assert!(
        model.warnings().is_empty(),
        "{name}: {:?}",
        model.warnings()
    );
    assert_eq!(model.serialize(&[]).unwrap(), bytes, "{name}");
    model
}

#[test]
fn resolves_saved_stick_pot_and_slider_assignments() {
    use ControlKind::{Pot, Slider, Stick};

    let sticks = fixture("controls/controls-sticks").physical_sources();
    let analog = fixture("controls/controls-analog").physical_sources();
    for (i, (member, kind, name)) in [
        (0, Stick, "Rudder"),
        (1, Stick, "Elevator"),
        (2, Stick, "Throttle"),
        (3, Stick, "Aileron"),
        (4, Pot, "Pot1"),
        (5, Pot, "Pot2"),
        (8, Pot, "Pot3"),
        (9, Slider, "Slider left"),
        (10, Slider, "Slider right"),
    ]
    .into_iter()
    .enumerate()
    {
        let (sources, slot) = if i < 6 {
            (&sticks, i)
        } else {
            (&analog, i - 6)
        };
        let setting = if slot % 2 == 0 {
            "start_condition"
        } else {
            "reset_condition"
        };
        let source = &sources[&format!("timers[{}].{setting}", slot / 2)];
        let control = source.control.as_ref().unwrap();
        assert_eq!(source.member, member);
        assert_eq!(source.inverted, Some(false));
        assert_eq!(source.uncertainty, None);
        assert_eq!((control.kind.clone(), control.name), (kind, name));
    }

    let inverted = &analog["timers[2].reset_condition"];
    let normal = &sticks["timers[1].reset_condition"];
    assert_eq!(inverted.options, 1);
    assert_eq!(inverted.inverted, Some(true));
    assert_ne!(inverted.id, normal.id);
    assert_eq!(inverted.control, normal.control);

    for (path, member) in [
        ("timers[1].reset_condition", 6),
        ("timers[2].start_condition", 7),
    ] {
        let extension = &analog[path];
        assert_eq!((extension.category, extension.member), (8, member));
        assert_eq!(
            extension.uncertainty,
            Some(ControlUncertainty::RadioConfiguration)
        );
        assert!(extension.control.is_none());
    }
}

#[test]
fn shares_switch_control_identity_while_retaining_positions_and_options() {
    let switches = fixture("controls/controls-switches").physical_sources();
    let assignments = fixture("controls/controls-positions").physical_sources();
    let options = fixture("controls/controls-options").physical_sources();
    let up = &assignments["timers[0].start_condition"];
    let middle = &assignments["timers[0].reset_condition"];
    let down = &assignments["timers[1].start_condition"];
    let proportional = &switches["timers[0].start_condition"];
    assert_eq!(proportional.control.as_ref().unwrap().name, "SA");
    assert_eq!(proportional.position, None);
    let inverted_value = &switches["timers[0].reset_condition"];
    assert_eq!(inverted_value.control, proportional.control);
    assert_eq!(inverted_value.inverted, Some(true));
    for (source, member, position) in [
        (up, 0, SwitchPosition::Up),
        (middle, 1, SwitchPosition::Middle),
        (down, 2, SwitchPosition::Down),
    ] {
        assert_eq!(source.member, member);
        assert_eq!(source.position.as_ref(), Some(&position));
        assert_eq!(source.control, proportional.control);
        assert_eq!(source.uncertainty, None);
        assert_ne!(source.id, proportional.id);
    }
    assert_ne!(up.id, middle.id);
    assert_ne!(middle.id, down.id);
    assert_eq!(middle, &options["timers[0].start_condition"]);
    let inverted = &options["timers[0].reset_condition"];
    assert_ne!(middle.id, inverted.id);
    assert_eq!(middle.control, inverted.control);
    assert_eq!(inverted.inverted, Some(true));
    assert_eq!(inverted.unknown_options, 0);

    let end = &assignments["timers[1].reset_condition"];
    assert_eq!(end.control.as_ref().unwrap().name, "SL");
    assert_eq!(end.position, Some(SwitchPosition::Down));
    let unavailable_middle = &assignments["timers[2].start_condition"];
    assert_eq!(unavailable_middle.control.as_ref().unwrap().name, "SF");
    assert_eq!(unavailable_middle.position, Some(SwitchPosition::Middle));
    assert_eq!(
        unavailable_middle.uncertainty,
        Some(ControlUncertainty::RadioConfiguration)
    );
    let unavailable_switch = &assignments["timers[2].reset_condition"];
    assert_eq!(unavailable_switch.member, 36);
    assert!(unavailable_switch.control.is_none());
    assert_eq!(
        unavailable_switch.uncertainty,
        Some(ControlUncertainty::RadioConfiguration)
    );

    let unknown = &options["timers[2].reset_condition"];
    assert_eq!(unknown.member, 2);
    assert_eq!(unknown.options, 129);
    assert_eq!(unknown.unknown_options, 128);
    assert_eq!(unknown.inverted, Some(true));
    assert_eq!(unknown.control, down.control);
    let combined = &options["timers[1].reset_condition"];
    assert_eq!(combined.options, 9);
    assert_eq!(combined.unknown_options, 0); // Invert and Edge
    assert_eq!(combined.inverted, Some(true));
    assert_eq!(
        options["timers[2].start_condition"]
            .control
            .as_ref()
            .unwrap()
            .name,
        "FS1"
    );
}

#[test]
fn retains_raw_values_for_unknown_members_and_read_only_boards() {
    let mut bytes = fixture("controls/controls-trace").to_bytes();
    let input = "mixes[0].input";
    let model = Model::parse(&bytes).unwrap();
    let range = model.field(input).unwrap().range.clone();
    bytes[range].copy_from_slice(&[8, 0x40, 0xad, 0x12]);
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    let different_member = Model::parse(&bytes).unwrap();
    let mapped = different_member.physical_sources();
    let source = &mapped[input];
    assert_eq!(source.category, 8);
    assert_eq!(source.member, 0x12ad);
    assert_eq!(source.options, 0x40);
    assert_eq!(source.unknown_options, 0x40);
    assert_eq!(source.uncertainty, Some(ControlUncertainty::UnknownMember));
    assert!(source.control.is_none());

    bytes[12..14].copy_from_slice(&0x1581u16.to_le_bytes());
    let read_only = Model::parse(&bytes).unwrap();
    assert!(!read_only.supports_edits());
    let other_board = read_only.physical_sources();
    assert_eq!(
        other_board[input].uncertainty,
        Some(ControlUncertainty::UnknownMember)
    );
    assert!(other_board[input].control.is_none());
    assert_eq!(
        other_board["mixes[1].input"].control.as_ref().unwrap().name,
        "Aileron"
    );
    assert_ne!(other_board[input].id, mapped[input].id);
    assert_eq!(other_board[input].member, mapped[input].member);
    assert_eq!(other_board[input].options, mapped[input].options);
}

#[test]
fn exposes_distinct_settings_and_preserves_stored_reference_checks() {
    let trace = fixture("controls/controls-trace");
    let sources = trace.physical_sources();
    assert_eq!(sources["mixes[0].input"], sources["mixes[1].input"]);
    assert_eq!(
        sources["mixes[0].input"].control.as_ref().unwrap().name,
        "Aileron"
    );
    assert_eq!(
        sources["mixes[0].active_condition"].position,
        Some(SwitchPosition::Middle)
    );
    let json = serde_json::to_value(&sources).unwrap();
    assert_eq!(json["mixes[0].active_condition"]["position"], "middle");
    assert_eq!(json["mixes[0].active_condition"]["unknownOptions"], 0);
    assert_eq!(
        trace.field("mixes[0].channels[0].index").unwrap().typed,
        Value::Integer(1)
    );
    assert_eq!(
        trace.field("mixes[1].channels[0].index").unwrap().typed,
        Value::Integer(2)
    );
    assert!(trace
        .dependencies()
        .links
        .iter()
        .any(|link| link.field == "mixes[0].channels[0].index" && link.target == "channels[0]"));

    let layout = fixture("layout-references");
    assert!(!layout
        .physical_sources()
        .contains_key("timers[0].start_condition"));
    let deps = layout.dependencies();
    assert!(deps
        .links
        .iter()
        .any(|link| link.field == "timers[0].start_condition"
            && link.target == "telemetry.sensors[1]"
            && link.status == ReferenceStatus::Resolved));
}
