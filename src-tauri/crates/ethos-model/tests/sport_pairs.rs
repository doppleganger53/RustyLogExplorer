use ethos_model::{crc16, Edit, Model, SensorDraft, TelemetryCoverage, Value};
use std::{fs, path::Path};

const PAIRS: [(&str, u16, u8, u8, &str); 2] = [
    ("0210-0", 0x0210, 0, 4, "Test VFAS"),
    ("0300-255", 0x0300, 255, 5, "Test cells"),
];

fn fixture(name: &str) -> Vec<u8> {
    fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/decoder/sport")
            .join(format!("{name}.bin")),
    )
    .unwrap()
}

fn complete(bytes: &[u8], records: u16) -> Model {
    let model = Model::parse(bytes).unwrap();
    assert!(model.warnings().is_empty(), "{:?}", model.warnings());
    assert_eq!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { records }
    );
    assert_eq!(model.sensors().len(), usize::from(records));
    assert_eq!(model.serialize(&[]).unwrap(), bytes);
    assert_eq!(
        model.field("checklist.throttle_value").unwrap().typed,
        Value::Integer(-100)
    );
    model
}

#[test]
fn native_insertions_preserve_both_neighbors_and_the_entire_tail() {
    let seed = include_bytes!("../../../../fixtures/models/checklist-throttle-min.bin");
    let control = fixture("known-brackets");
    complete(&control, 2);
    // The seed's empty sensor list ends at byte 355. Known left is 33 bytes.
    const START: usize = 355;
    const MIDDLE: usize = START + 33;
    for (id, app, sub, phys, name) in PAIRS {
        let alone = fixture(&format!("{id}-alone"));
        let bracketed = fixture(&format!("{id}-bracketed"));
        let width = alone.len() - seed.len();
        assert_eq!(&alone[START + width..], &seed[START..]);
        assert_eq!(&bracketed[START..MIDDLE], &control[START..MIDDLE]);
        assert_eq!(
            &bracketed[MIDDLE..MIDDLE + width],
            &alone[START..START + width]
        );
        assert_eq!(&bracketed[MIDDLE + width..], &control[MIDDLE..]);

        for (bytes, slot, start, count) in [(&alone, 0, START, 1), (&bracketed, 1, MIDDLE, 3)] {
            let model = complete(bytes, count);
            let rows = model.sensors();
            let target = &rows[slot];
            assert_eq!(target.range, start..start + width);
            let expected = [
                ("Known left", 0x0900, 0, 3),
                (name, app, sub, phys),
                ("Known right", 0x6803, 1, 6),
            ];
            let mut next = model.field("telemetry.sensors.count").unwrap().range.end;
            for (i, row) in rows.iter().enumerate() {
                assert_eq!((row.slot, row.range.start), (i, next));
                assert_eq!((row.module, row.band, row.routing), (0, 1, 0));
                assert_eq!(
                    (
                        row.name.as_str(),
                        row.application_id,
                        row.sub_id,
                        row.physical_id
                    ),
                    expected[i + 1 - slot]
                );
                next = row.range.end;
            }
            assert_eq!(
                next,
                model.field("telemetry.competition").unwrap().range.start
            );
            assert_eq!(&bytes[next..], &seed[START..]);
            let [lo, hi] = app.to_le_bytes();
            assert_eq!(bytes[start..start + 8], [0, 0, 1, 0, sub, phys, lo, hi]);
            let field = |suffix| {
                model
                    .field(&format!("telemetry.sensors[{slot}].{suffix}"))
                    .unwrap()
            };
            let params = field("parameters");
            assert!(params.is_opaque());
            assert_eq!(
                params.range,
                field("reset_source").range.end..target.range.end
            );
            assert_eq!(
                bytes[params.range.clone()],
                [0xe8, 3, 0, 0, 0, 0, 0, 0, 0x10, 0x27]
            );
            assert!(!params.editable && !field("application_id").editable);
            // Only the physical ID and checksum may change, including on opaque records.
            let new_id = phys ^ 1;
            let edited = model
                .serialize(&[Edit {
                    slot,
                    physical_id: Some(new_id),
                    application_id: None,
                }])
                .unwrap();
            let mut expected_bytes = bytes.to_vec();
            expected_bytes[start + 5] = new_id;
            repair_header(&mut expected_bytes);
            assert_eq!(edited, expected_bytes);
            assert!(target.application_id_range().is_none());
            assert!(model
                .copy_sensor(slot)
                .unwrap()
                .with_ids(phys, app + 1)
                .is_err());
            assert!(model
                .serialize(&[Edit {
                    slot,
                    physical_id: None,
                    application_id: Some(app + 1)
                }])
                .is_err());
        }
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
        assert!(Model::parse(seed).unwrap().append_sensor(&draft).is_err());
    }
}

fn repair_header(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
}

#[test]
fn unknown_sub_ids_do_not_certify_even_the_first_slot() {
    for (id, app, sub, ..) in PAIRS {
        let mut bytes = fixture(&format!("{id}-bracketed"));
        let model = complete(&bytes, 3);
        let offset = model.sensors()[1].range.start + 4;
        for other in [0, 1, 255].into_iter().filter(|value| *value != sub) {
            bytes[offset] = other;
            repair_header(&mut bytes);
            let partial = Model::parse(&bytes).unwrap();
            let stop = partial.decode_stop().unwrap();
            assert_eq!(stop.path, "telemetry.sensors[1]");
            assert_eq!(
                stop.reason,
                format!("S.Port Application ID {app:04X}, sub-ID {other}")
            );
            assert_eq!(
                partial.telemetry_coverage(),
                TelemetryCoverage::Partial {
                    decoded_records: 1,
                    declared_records: 3
                }
            );
            assert!(partial.sensors().is_empty());
            assert!(!partial.supports_sensor_edits());
            assert!(partial.fields().iter().all(|field| !field.editable));
            assert!(partial.copy_sensor(0).is_err());
            assert!(partial
                .paste_sensor(&model.copy_sensor(1).unwrap())
                .is_err());
            assert!(partial
                .serialize(&[Edit {
                    slot: 0,
                    physical_id: Some(8),
                    application_id: None
                }])
                .is_err());
            assert_eq!(partial.serialize(&[]).unwrap(), bytes);
        }
    }
}

#[test]
fn short_suffix_cannot_borrow_from_the_runtime_trailer() {
    for (id, ..) in PAIRS {
        let bytes = fixture(&format!("{id}-bracketed"));
        let model = complete(&bytes, 3);
        let suffix = model.field("telemetry.sensors[1].parameters").unwrap();
        for cut in suffix.range.clone() {
            let mut short = bytes[..cut].to_vec();
            short.extend_from_slice(&bytes[bytes.len() - 4..]);
            repair_header(&mut short);
            let error = Model::parse(&short).unwrap_err().to_string();
            assert!(
                error.contains("telemetry.sensors[1]: truncated field")
                    && error.contains("needs 10 bytes"),
                "{error}"
            );
        }
    }
}
