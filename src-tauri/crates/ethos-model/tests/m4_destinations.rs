use ethos_model::{Model, SignalRole, SignalStatus, Value};

#[test]
fn free_mix_flag_bytes_follow_the_number_of_assignments() {
    for (bytes, count, flags) in [
        (
            include_bytes!("../../../../fixtures/models/m4/destinations/inv9.bin").as_slice(),
            9,
            &[1, 1][..],
        ),
        (
            include_bytes!("../../../../fixtures/models/m4/destinations/rs17x.bin").as_slice(),
            17,
            &[1, 0, 1],
        ),
        (
            include_bytes!("../../../../fixtures/models/m4/destinations/inv24.bin").as_slice(),
            24,
            &[1, 0, 128],
        ),
        (
            include_bytes!("../../../../fixtures/models/m4/destinations/s24x.bin").as_slice(),
            24,
            &[1, 0, 128],
        ),
    ] {
        let m = Model::parse(bytes).unwrap();
        assert_eq!(m.to_bytes(), bytes);
        assert!(m.decode_stop().is_none(), "{:?}", m.warnings());
        let field = |leaf: &str| m.field(&format!("mixes[0].{leaf}")).unwrap();
        assert_eq!(field("channels.count").typed, Value::Integer(count));
        let start = field("inverted_outputs").range.start;
        assert_eq!(
            m.raw(start..field("actions.count").range.start),
            Some(flags)
        );
        assert_eq!(field("actions.count").typed, Value::Integer(1));
        assert!(m.field("mixes[0].actions[0].weight").is_some());
        assert!(m.field("timers.count").is_some());
    }
}

#[test]
fn carried_over_assignments_are_read_only_with_a_firmware_warning() {
    let base = include_bytes!("../../../../fixtures/models/m4/modern/26.1.0-16.bin");
    let model = Model::parse(base).unwrap();
    let offset = |name: &str| {
        model
            .field(&format!("mixes[15].{name}"))
            .unwrap()
            .range
            .start
    };
    let mut bytes = base.to_vec();
    let count = offset("channels.count");
    bytes[count] = 24;
    bytes.insert(offset("actions.count"), 0x81);
    bytes.splice(offset("input")..offset("input"), 17..=24);
    let len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&len.to_le_bytes());
    let check = ethos_model::crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&check.to_le_bytes());
    let saved = Model::parse(&bytes).unwrap();
    assert_eq!(saved.to_bytes(), bytes);
    assert!(saved.decode_stop().is_none(), "{:?}", saved.warnings());
    assert!(!saved.supports_edits());
    assert!(saved
        .warnings()
        .iter()
        .any(|message| message.contains("ETHOS 26.1.0 rejected")));
    let graph = saved.signal_graph();
    let destinations: Vec<_> = graph
        .links
        .iter()
        .filter(|link| link.from == "mixes[15]" && link.role == SignalRole::Destination)
        .collect();
    assert_eq!(destinations.len(), 24);
    assert!(destinations
        .iter()
        .all(|link| link.status == SignalStatus::Unresolved));
    assert!(graph
        .links
        .iter()
        .any(|link| link.to == "mixes[15]" && link.status == SignalStatus::Resolved));
    assert!(model
        .signal_graph()
        .links
        .iter()
        .any(|link| link.from == "mixes[15]"
            && link.role == SignalRole::Destination
            && link.status == SignalStatus::Resolved));
    assert!(graph
        .coverage
        .partial_mixes
        .iter()
        .any(|id| id == "mixes[15]"));
    assert_eq!(
        saved.field("mixes[15].channels[23].index").unwrap().typed,
        Value::Integer(24)
    );
    assert_eq!(
        saved.field("mixes[15].actions[0].weight").unwrap().typed,
        Value::Integer(80)
    );
    assert_eq!(
        saved.field("functions[0].repeat").unwrap().typed,
        Value::Integer(4)
    );
    for (i, value) in [
        (0, 0),
        (23, 65),
        (24, 7),
        (28, 1),
        (32, 2),
        (39, 0x82),
        (42, 1),
    ] {
        let mut bad = bytes.clone();
        bad[count + 1 + i] = value;
        let check = ethos_model::crc16(&bad[16..]);
        bad[14..16].copy_from_slice(&check.to_le_bytes());
        let stopped = Model::parse(&bad).unwrap();
        assert_eq!(stopped.decode_stop().unwrap().offset, count + 1);
        assert!(stopped.field("mixes[15].channels[0].index").is_none());
    }
}
