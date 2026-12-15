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

#[test]
fn test_and_offset_keep_stored_assignments_but_limit_modern_routes() {
    for (key, template) in [
        (
            31,
            include_bytes!("../../../../fixtures/models/decoder/mix-followup/k31-default.bin")
                .as_slice(),
        ),
        (
            32,
            include_bytes!("../../../../fixtures/models/decoder/mix-followup/k32-default.bin")
                .as_slice(),
        ),
    ] {
        let stock = Model::parse(template).unwrap();
        let header = &template[stock.field("mixes[0].key").unwrap().range.start
            ..stock.field("mixes[0].channels.count").unwrap().range.start];
        for base in [
            template,
            include_bytes!("../../../../fixtures/models/m4/modern/26.1.0-16.bin"),
            include_bytes!("../../../../fixtures/models/m4/modern/26.1.2-16.bin"),
        ] {
            let modern = base[6] == 2;
            let original = Model::parse(base).unwrap();
            let start = original.field("mixes.count").unwrap().range.start;
            let end = original.field("curves.count").unwrap().range.start;
            for n in [0u8, 1, 16, 17, 23, 24, 25, 32, 65] {
                let mut bytes = base[..start].to_vec();
                bytes.extend([1, 0]);
                bytes.extend(header);
                bytes.push(n);
                let after_count = bytes.len();
                bytes.extend(1..=n);
                if key == 31 {
                    bytes.extend([5, 5, 20, 80, 0, 10, 0, 10]);
                } else {
                    bytes.extend([0x81, 0x50]);
                    let mut mask = vec![0; usize::from(n.div_ceil(8))];
                    for slot in [8, 9, 24, 25] {
                        if slot <= usize::from(n) {
                            mask[(slot - 1) / 8] |= 1 << ((slot - 1) % 8);
                        }
                    }
                    bytes.extend(mask);
                }
                bytes.extend(&base[end..]);
                let len = (bytes.len() - 16) as u32;
                bytes[8..12].copy_from_slice(&len.to_le_bytes());
                let check = ethos_model::crc16(&bytes[16..]);
                bytes[14..16].copy_from_slice(&check.to_le_bytes());
                let saved = Model::parse(&bytes).unwrap();
                assert_eq!(saved.to_bytes(), bytes);
                if n == 0 || n > 64 {
                    assert_eq!(saved.decode_stop().unwrap().offset, after_count);
                    assert!(saved.field("mixes[0].channels[0].index").is_none());
                    assert!(saved.field("curves.count").is_none());
                    continue;
                }
                assert!(
                    saved.decode_stop().is_none(),
                    "{key}/{n}: {:?}",
                    saved.warnings()
                );
                assert_eq!(
                    saved.field("curves.count").unwrap().range.start,
                    bytes.len() - (base.len() - end)
                );
                let uncertain = modern && n > 16;
                assert_eq!(
                    saved
                        .warnings()
                        .iter()
                        .any(|warning| warning.contains("More than 16 destinations")),
                    uncertain
                );
                let graph = saved.signal_graph();
                let links: Vec<_> = graph
                    .links
                    .iter()
                    .filter(|link| link.from == "mixes[0]" && link.role == SignalRole::Destination)
                    .collect();
                assert_eq!(links.len(), usize::from(n));
                let status = if uncertain {
                    SignalStatus::Unresolved
                } else {
                    SignalStatus::Resolved
                };
                assert!(
                    links.iter().all(|link| link.status == status),
                    "{key}/{n}: {:?}",
                    links
                );
                assert_eq!(
                    graph
                        .coverage
                        .partial_mix_reasons
                        .get("mixes[0]")
                        .is_some_and(|reasons| reasons
                            .contains(&format!("{n} destinations unverified on this firmware"))),
                    uncertain
                );
            }
        }
    }
}
