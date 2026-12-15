use ethos_model::{crc16, Edit, Model, SensorDraft, TelemetryCoverage, Value};
use std::{fs, path::Path};

const START: usize = 355;
const SEED: &[u8] = include_bytes!("../../../../fixtures/models/checklist-throttle-min.bin");
type Pair = (u16, u8);
const GROUPS: &[(&str, &[Pair])] = &[
    (
        "motion",
        &[
            (0x0700, 0),
            (0x0710, 0),
            (0x0110, 0),
            (0x0720, 0),
            (0x0730, 0),
            (0x0730, 1),
        ],
    ),
    ("rpm", &[(0x0510, 0), (0x0dd0, 0)]),
    (
        "aes",
        &[
            (0x0d9e, 1),
            (0x0e68, 0),
            (0x0dbe, 0),
            (0x0dbe, 1),
            (0x0dee, 0),
            (0x0dee, 1),
        ],
    ),
    ("additional", &[(0x0840, 0), (0x0200, 0), (0x0dc0, 1)]),
];

fn fixture(name: &str) -> Vec<u8> {
    fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/decoder/sport-conditions")
            .join(format!("{name}.bin")),
    )
    .unwrap()
}

fn complete(bytes: &[u8], records: usize) -> Model {
    let model = Model::parse(bytes).unwrap();
    assert!(model.warnings().is_empty(), "{:?}", model.warnings());
    assert_eq!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete {
            records: records as u16
        }
    );
    assert_eq!(model.sensors().len(), records);
    assert_eq!(model.serialize(&[]).unwrap(), bytes);
    assert_eq!(
        model.field("checklist.throttle_value").unwrap().typed,
        Value::Integer(-100)
    );
    let mut offset = START;
    for (slot, row) in model.sensors().iter().enumerate() {
        assert_eq!((row.slot, row.range.start), (slot, offset));
        assert_eq!((row.module, row.band, row.routing), (0, 1, 0));
        let [lo, hi] = row.application_id.to_le_bytes();
        assert_eq!(
            bytes[offset..offset + 8],
            [0, 0, 1, 0, row.sub_id, row.physical_id, lo, hi]
        );
        assert_eq!(
            row.name.as_bytes(),
            &bytes[offset + 9..offset + 9 + bytes[offset + 8] as usize]
        );
        offset = row.range.end;
    }
    assert_eq!(
        model.field("telemetry.competition").unwrap().range.start,
        offset
    );
    assert_eq!(&bytes[offset..], &SEED[START..]);
    model
}

#[test]
fn both_orders_match_isolated_records_and_adjacent_controls() {
    for &(group, pairs) in GROUPS {
        let control = if group == "aes" {
            fixture("aes-known-forward")
        } else {
            fixture("../sport/known-brackets")
        };
        let brackets = complete(&control, 2);
        let mut expected = vec![control[brackets.sensors()[0].range.clone()].to_vec()];
        for &(app, sub) in pairs {
            let bytes = fixture(&format!("{app:04x}-{sub}-alone"));
            let model = complete(&bytes, 1);
            let row = &model.sensors()[0];
            assert_eq!((row.application_id, row.sub_id), (app, sub));
            expected.push(bytes[row.range.clone()].to_vec());
            let params = model.field("telemetry.sensors[0].parameters").unwrap();
            assert!(params.is_opaque());
            let reset = model.field("telemetry.sensors[0].reset_source").unwrap();
            assert_eq!(params.range, reset.range.end..row.range.end);
            let suffix: &[u8] = match app {
                0x0510 => &[0, 1, 1, 1, 1, 0x10, 0x27],
                0x0dee => &[0xe8, 3, 0, 0, 0, 0, 0, 0, 0x10, 0x27],
                _ => &[0x10, 0x27],
            };
            assert_eq!(&bytes[params.range.clone()], suffix);
            assert!(!params.editable);
            assert!(row.application_id_range().is_none());
            assert!(
                !model
                    .field("telemetry.sensors[0].application_id")
                    .unwrap()
                    .editable
            );
            assert!(model
                .copy_sensor(0)
                .unwrap()
                .with_ids(row.physical_id, app + 1)
                .is_err());
            assert!(model
                .serialize(&[Edit {
                    slot: 0,
                    physical_id: None,
                    application_id: Some(app + 1)
                }])
                .is_err());
            // Only the physical ID and checksum may change, including on opaque records.
            let new_id = row.physical_id ^ 1;
            let edited = model
                .serialize(&[Edit {
                    slot: 0,
                    physical_id: Some(new_id),
                    application_id: None,
                }])
                .unwrap();
            let mut expected_bytes = bytes.to_vec();
            expected_bytes[row.range.start + 5] = new_id;
            repair_header(&mut expected_bytes);
            assert_eq!(edited, expected_bytes);
            let draft = SensorDraft {
                values: [
                    "New".into(),
                    "0".into(),
                    "1".into(),
                    "0".into(),
                    sub.to_string(),
                    "07".into(),
                    format!("{app:04X}"),
                ],
            };
            assert!(Model::parse(SEED).unwrap().append_sensor(&draft).is_err());
        }
        expected.push(control[brackets.sensors()[1].range.clone()].to_vec());
        for order in ["forward", "reverse"] {
            let bytes = fixture(&format!("{group}-mixed-{order}"));
            let model = complete(&bytes, expected.len());
            for (row, record) in model.sensors().iter().zip(&expected) {
                assert_eq!(&bytes[row.range.clone()], record);
            }
            expected.reverse();
        }
    }
}

fn repair_header(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
}

#[test]
fn unverified_keys_stop_at_the_affected_slot_and_withhold_all_sensor_edits() {
    for &(group, pairs) in GROUPS {
        let bytes = fixture(&format!("{group}-mixed-forward"));
        let model = complete(&bytes, pairs.len() + 2);
        for (index, &(app, sub)) in pairs.iter().enumerate() {
            let slot = index + 1;
            let offset = model.sensors()[slot].range.start;
            let other = if matches!(app, 0x0730 | 0x0d9e | 0x0dc0 | 0x0dd0 | 0x0dbe | 0x0dee) {
                2
            } else {
                1 - sub
            };
            // Adjacent AES IDs now have measured layouts on 0.1.37.
            let unknown_app = if matches!(app, 0x0d9e | 0x0dbe | 0x0dee) {
                app + 3
            } else {
                app + 1
            };
            for (unknown, id) in [(app, other), (unknown_app, sub)] {
                let mut bad = bytes.clone();
                bad[offset + 4] = id;
                bad[offset + 6..offset + 8].copy_from_slice(&unknown.to_le_bytes());
                repair_header(&mut bad);
                let partial = Model::parse(&bad).unwrap();
                let stop = partial.decode_stop().unwrap();
                assert_eq!(stop.path, format!("telemetry.sensors[{slot}]"));
                assert_eq!(
                    stop.reason,
                    format!("S.Port Application ID {unknown:04X}, sub-ID {id}")
                );
                assert_eq!(
                    partial.telemetry_coverage(),
                    TelemetryCoverage::Partial {
                        decoded_records: slot as u16,
                        declared_records: (pairs.len() + 2) as u16
                    }
                );
                assert!(partial.sensors().is_empty());
                assert!(!partial.supports_sensor_edits());
                assert!(partial.fields().iter().all(|field| !field.editable));
                assert!(partial.copy_sensor(0).is_err());
                assert!(partial
                    .paste_sensor(&model.copy_sensor(slot).unwrap())
                    .is_err());
                assert!(partial
                    .serialize(&[Edit {
                        slot: 0,
                        physical_id: Some(8),
                        application_id: None
                    }])
                    .is_err());
                assert_eq!(partial.serialize(&[]).unwrap(), bad);
            }
        }
    }
}

#[test]
fn each_truncated_suffix_fails_before_the_runtime_trailer() {
    for &(group, pairs) in GROUPS {
        let bytes = fixture(&format!("{group}-mixed-forward"));
        let model = complete(&bytes, pairs.len() + 2);
        for slot in 1..=pairs.len() {
            let path = format!("telemetry.sensors[{slot}]");
            let suffix = model.field(&format!("{path}.parameters")).unwrap();
            for cut in suffix.range.clone() {
                let mut short = bytes[..cut].to_vec();
                short.extend_from_slice(&bytes[bytes.len() - 4..]);
                repair_header(&mut short);
                let error = Model::parse(&short).unwrap_err().to_string();
                assert!(
                    error.contains(&format!("{path}: truncated field"))
                        && error.contains(&format!("needs {} bytes", suffix.range.len())),
                    "{error}"
                );
            }
        }
    }
}

#[test]
fn existing_aes_temperature_sub_id_one_still_has_a_two_byte_suffix() {
    let bytes = include_bytes!("../../../../fixtures/models/sensor-variants.bin");
    let model = Model::parse(bytes).unwrap();
    let row = &model.sensors()[11];
    assert_eq!((row.application_id, row.sub_id), (0x0dd0, 1));
    let params = model.field("telemetry.sensors[11].parameters").unwrap();
    assert_eq!(bytes[params.range.clone()], [0x10, 0x27]);
    assert_eq!(params.range.end, model.sensors()[12].range.start);
    assert_eq!(model.sensors()[12].application_id, 0x0df0);
    assert_eq!(model.serialize(&[]).unwrap(), bytes);
}
