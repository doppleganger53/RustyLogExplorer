use ethos_model::fleet::{FleetIndex, SportFilter};
use ethos_model::{crc16, Edit, Model, TelemetryCoverage, Value};
use std::{fs, path::Path};

type Target = (u16, u8, usize);
const GROUPS: &[(&str, &[Target])] = &[
    ("0df0-1", &[(0x0df0, 1, 2)]),
    ("0e20-1", &[(0x0e20, 1, 2)]),
    ("controls", &[(0x0e60, 0, 2), (0xf105, 0, 2)]),
    (
        "mixed",
        &[
            (0x0b60, 1, 2),
            (0x0f20, 0, 10),
            (0x0e5f, 0, 10),
            (0x0302, 255, 10),
            (0x0401, 0, 6),
            (0x0b30, 0, 2),
            (0x0303, 255, 10),
            (0x0e6c, 0, 2),
        ],
    ),
    (
        "additional",
        &[
            (0x0b50, 1, 2),
            (0x0f20, 1, 10),
            (0x0e5f, 1, 2),
            (0x0d9f, 1, 2),
            (0x0600, 0, 2),
            (0x0b30, 1, 2),
            (0x0d8e, 0, 2),
            (0x0d90, 0, 2),
        ],
    ),
    (
        "following",
        &[
            (0x0b70, 0, 6),
            (0x0f20, 2, 2),
            (0x0dcf, 0, 2),
            (0x0d8e, 1, 2),
        ],
    ),
    (
        "chain",
        &[
            (0x0b50, 0, 10),
            (0x0b60, 0, 7),
            (0x0f00, 0, 10),
            (0x0f00, 1, 2),
            (0x0f00, 2, 10),
            (0x0f00, 3, 2),
            (0x0dcf, 1, 2),
            (0x0dbf, 1, 2),
            (0x0dbf, 0, 2),
            (0x0d9f, 0, 2),
            (0x0f80, 0, 2),
            (0x0f80, 1, 2),
            (0x0f80, 2, 2),
            (0x0f80, 3, 2),
            (0x0def, 0, 10),
            (0x0def, 1, 10),
            (0x0dae, 0, 2),
            (0x0dae, 1, 2),
            (0x0dce, 0, 2),
            (0x0dce, 1, 2),
            (0x0dde, 0, 2),
            (0x0dde, 1, 2),
            (0x0d9e, 0, 2),
        ],
    ),
];

fn fixture(name: &str) -> Vec<u8> {
    fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/m4/sport")
            .join(format!("{name}.bin")),
    )
    .unwrap()
}

fn inspect(bytes: &[u8], count: u16) -> Model {
    let model = Model::parse(bytes).unwrap();
    assert_eq!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { records: count }
    );
    assert_eq!(model.sensors().len(), usize::from(count));
    assert_eq!(
        model.field("checklist.throttle_value").unwrap().typed,
        Value::Integer(-100)
    );
    assert_eq!(
        model.field("telemetry.competition").unwrap().range.start,
        model.sensors().last().unwrap().range.end
    );
    assert_eq!(model.to_bytes(), bytes);
    assert_eq!(model.supports_edits(), bytes[13] == 0x13);
    assert!(!model.supports_sensor_edits());
    assert!(model.fields().iter().all(|f| !f.editable));
    assert!(model.copy_sensor(0).is_err());
    assert!(model
        .serialize(&[Edit {
            slot: 0,
            physical_id: Some(2),
            application_id: None
        }])
        .is_err());
    model
}

#[test]
fn native_saves_align_in_isolation_and_both_orders() {
    for &(group, targets) in GROUPS {
        let boards: &[&str] = match group {
            "0df0-1" | "0e20-1" => &["aw"],
            "controls" => &["rs"],
            _ => &["aw", "rs", "s"],
        };
        for &board in boards {
            for order in ["forward", "reverse"] {
                let bytes = fixture(&format!("{board}-{group}-{order}"));
                let mixed = inspect(&bytes, targets.len() as u16 + 2);
                let rows = mixed.sensors();
                let reverse = order == "reverse";
                assert_eq!(
                    (
                        rows[0].application_id,
                        rows[targets.len() + 1].application_id
                    ),
                    if reverse {
                        (0x6803, 0x0900)
                    } else {
                        (0x0900, 0x6803)
                    }
                );
                for (i, &(app, sub, len)) in targets.iter().enumerate() {
                    let slot = if reverse { targets.len() - i } else { 1 + i };
                    let row = &rows[slot];
                    assert_eq!((row.application_id, row.sub_id), (app, sub));
                    assert_eq!(row.range.end, rows[slot + 1].range.start);
                    let params = mixed
                        .field(&format!("telemetry.sensors[{slot}].parameters"))
                        .unwrap();
                    assert!(params.is_opaque());
                    assert_eq!(params.range, row.range.end - len..row.range.end);
                    let source = match (board, app, sub) {
                        ("rs", 0x0e60 | 0xf105, 0) => "rs",
                        (_, 0x0f20, 2) | (_, 0x0b70, 0) => "rs",
                        (_, 0x0dcf, 0) => "s",
                        (_, 0x0b50 | 0x0f20 | 0x0e5f, 1) => "rs",
                        (_, 0x0d9f, 1) | (_, 0x0600, 0) => "s",
                        ("rs", 0x0b60, 1) | ("rs", 0x0f20, 0) => "rs",
                        ("s", 0x0401, _) => "s",
                        _ => "aw",
                    };
                    let alone = fixture(&format!("{source}-{app:04x}-{sub}-alone"));
                    let single = inspect(&alone, 1);
                    assert_eq!(
                        bytes[row.range.clone()],
                        alone[single.sensors()[0].range.clone()]
                    );
                    if source == board {
                        assert_eq!(
                            bytes[rows[targets.len() + 1].range.end..],
                            alone[single.sensors()[0].range.end..]
                        );
                    }
                }
            }
        }
    }
}

fn repair(bytes: &mut [u8]) {
    let size = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&size.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
}

#[test]
fn unknown_pairs_and_short_suffixes_do_not_consume_the_next_record() {
    for &(group, targets) in GROUPS {
        let board = if group == "controls" { "rs" } else { "aw" };
        let bytes = fixture(&format!("{board}-{group}-forward"));
        let model = inspect(&bytes, targets.len() as u16 + 2);
        for (i, &(_, _, len)) in targets.iter().enumerate() {
            let slot = i + 1;
            let row = &model.sensors()[slot];
            for offset in [4, 7] {
                let mut unknown = bytes.clone();
                unknown[row.range.start + offset] = 0xfe;
                repair(&mut unknown);
                let partial = Model::parse(&unknown).unwrap();
                assert_eq!(
                    partial.telemetry_coverage(),
                    TelemetryCoverage::Partial {
                        decoded_records: slot as u16,
                        declared_records: targets.len() as u16 + 2
                    }
                );
                assert_eq!(
                    partial.decode_stop().unwrap().path,
                    format!("telemetry.sensors[{slot}]")
                );
                assert!(partial.copy_sensor(0).is_err());
                assert_eq!(partial.to_bytes(), unknown);
            }
            for cut in row.range.end - len..row.range.end {
                let mut short = bytes[..cut].to_vec();
                short.extend_from_slice(&bytes[bytes.len() - 4..]);
                repair(&mut short);
                let err = Model::parse(&short).unwrap_err().to_string();
                assert!(
                    err.contains(&format!("telemetry.sensors[{slot}]: truncated field")),
                    "{err}"
                );
            }
        }
    }
}

#[test]
fn probes_are_searchable_only_in_a_complete_collection() {
    for app in [0x0df0, 0x0e20] {
        check_probe(&format!("aw-{app:04x}-1-forward"), app, 1, 3);
    }
    check_probe("rs-controls-forward", 0x0e60, 0, 4);
    check_probe("rs-controls-reverse", 0xf105, 0, 4);
}

fn check_probe(name: &str, app: u16, sub: u8, count: u16) {
    let dir = tempfile::tempdir().unwrap();
    let bytes = fixture(name);
    fs::write(dir.path().join("complete.bin"), &bytes).unwrap();
    let model = inspect(&bytes, count);
    let end = if app == 0xf105 { 434 } else { 424 };
    assert_eq!(model.sensors()[1].range, end - 35..end);
    let delay = if app == 0xf105 { 0u16 } else { 10000 };
    assert_eq!(bytes[end - 2..end], delay.to_le_bytes());
    assert!(model.copy_sensor(1).is_err());

    for board in [0x05, 0x13, 0x15] {
        if board == bytes[13] {
            continue;
        }
        let mut other = bytes.clone();
        other[13] = board;
        let partial = Model::parse(&other).unwrap();
        assert_eq!(partial.decode_stop().unwrap().path, "telemetry.sensors[1]");
        assert_eq!(partial.to_bytes(), other);
    }

    // Even a verified key must not yield a fleet match if the following record stops.
    let mut unknown = bytes;
    unknown[model.sensors()[2].range.start + 7] = 0xfe;
    repair(&mut unknown);
    let partial = Model::parse(&unknown).unwrap();
    assert_eq!(
        partial.signal_graph().coverage.stop.unwrap().path,
        "telemetry.sensors[2]"
    );
    assert_eq!(
        partial.telemetry_coverage(),
        TelemetryCoverage::Partial {
            decoded_records: 2,
            declared_records: count
        }
    );
    assert!(!partial.supports_sensor_edits());
    assert!(partial.copy_sensor(1).is_err());
    assert_eq!(partial.to_bytes(), unknown);
    fs::write(dir.path().join("partial.bin"), unknown).unwrap();

    let index = FleetIndex::scan(dir.path()).unwrap();
    let report = index
        .find(&SportFilter {
            application_id: Some(app),
            sub_id: Some(sub),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(report.matched_slot_count(), 1);
    assert_eq!(report.matched[0].matches[0].slot, 1);
    assert!(!report.matched[0].model.editable);
    assert_eq!(report.unreadable.len(), 1);
    assert!(report.unreadable[0].reason.contains("Telemetry incomplete"));
    assert!(report.unaffected.is_empty());
}
