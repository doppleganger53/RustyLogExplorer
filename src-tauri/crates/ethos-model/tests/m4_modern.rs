use ethos_model::{crc16, open_zip_model, Model, Value};
use std::{fs, io::Write};
use zip::{write::SimpleFileOptions, ZipWriter};

const FREE: [&[u8]; 2] = [
    include_bytes!("../../../../fixtures/models/m4/modern/26.1.0-16.bin"),
    include_bytes!("../../../../fixtures/models/m4/modern/26.1.2-16.bin"),
];
const STOCK: [&[u8]; 2] = [
    include_bytes!("../../../../fixtures/models/m4/modern/26.1.0-stock.bin"),
    include_bytes!("../../../../fixtures/models/m4/modern/26.1.2-stock.bin"),
];

#[test]
fn stock_mixes_preserve_rates_and_assignment_order() {
    for b in STOCK {
        let m = Model::parse(b).unwrap();
        assert_eq!(m.decode_stop(), None);
        for (i, key) in [4, 5, 6, 17].into_iter().enumerate() {
            let field = |name: &str| m.field(&format!("mixes[{i}].{name}")).unwrap();
            assert!(matches!(field("key").typed,Value::Enum{raw,..} if raw==key));
            for (name, value) in [
                ("curve.default.exponent", 35),
                ("curve.rates[0].curve.exponent", 23),
                ("channels[0].index", 6),
                ("channels[1].index", 5),
                ("weight", 80),
                ("rates[0].value", 55),
                ("differential", 25),
            ] {
                assert_eq!(field(name).typed, Value::Integer(value));
            }
            assert_eq!(field("trim").value, "Off");
            for (name, category, member) in [
                ("active_condition", 12, 1),
                ("curve.rates[0].condition", 10, 2),
                ("rates[0].condition", 12, 3),
            ] {
                assert_eq!(
                    field(name).typed,
                    Value::Source {
                        category,
                        member,
                        options: 0
                    }
                );
                assert_eq!(
                    &b[field(name).range.clone()],
                    &[category, 0, member as u8, 0]
                );
            }
        }
    }
}

#[test]
fn free_widths_and_trailing_records_are_read_only_in_loose_files_and_backups() {
    for b in FREE {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.bin");
        fs::write(&path, b).unwrap();
        let zip = dir.path().join("backup.zip");
        let mut archive = ZipWriter::new(fs::File::create(&zip).unwrap());
        let member = "radio/models/nested/model.bin";
        archive
            .start_file(member, SimpleFileOptions::default())
            .unwrap();
        archive.write_all(b).unwrap();
        archive.finish().unwrap();
        for m in [
            Model::open(&path).unwrap(),
            open_zip_model(&zip, member).unwrap(),
        ] {
            assert!(m.decode_stop().is_none());
            assert_eq!(m.to_bytes(), b);
            assert!(!m.supports_edits() && !m.supports_sensor_edits());
            assert!(m.serialize(&[]).is_err());
            assert!(m.save_decoded_copy(&dir.path().join("copy.bin")).is_err());
            assert!(m.fields().iter().all(|f| !f.editable));
            for i in 0..16 {
                let field = |name: &str| m.field(&format!("mixes[{i}].{name}")).unwrap();
                assert_eq!(field("channels.count").typed, Value::Integer(i + 1));
                assert_eq!(field("inverted_outputs").typed, Value::Integer(1));
                assert_eq!(
                    m.field(&format!("mixes[{i}].inverted_outputs[1]"))
                        .is_some(),
                    i >= 8
                );
                assert_eq!(field("actions[0].weight").typed, Value::Integer(80));
            }
            assert_eq!(
                m.field("functions[0].repeat").unwrap().typed,
                Value::Integer(4)
            );
            assert_eq!(
                m.field("functions[0].skip_on_model_load").unwrap().value,
                "On"
            );
            assert_eq!(
                m.field("glasses_screen.widgets[0].source").unwrap().typed,
                Value::Source {
                    category: 21,
                    options: 0,
                    member: 0
                }
            );
            assert!(m.field("lua.tasks.count").is_some());
        }
    }
}

#[test]
fn unknown_free_width_never_decodes_downstream_fields() {
    for b in FREE {
        let mut copy = b.to_vec();
        let start = Model::parse(b)
            .unwrap()
            .field("mixes[1].channels.count")
            .unwrap()
            .range
            .start;
        copy[start] = 24;
        let crc = crc16(&copy[16..]);
        copy[14..16].copy_from_slice(&crc.to_le_bytes());
        let m = Model::parse(&copy).unwrap();
        assert_eq!(m.to_bytes(), copy);
        let stop = m.decode_stop().unwrap();
        assert_eq!(stop.path, "mixes[1]");
        assert_eq!(stop.offset, start + 1);
        assert!(m.field("mixes[0].input").is_some());
        assert!(m.field("mixes[1].channels[0].index").is_none());
        assert!(m.field("functions.count").is_none());
    }
}

#[test]
fn trainer_link_and_channel_conditions_have_independent_fields() {
    for b in [
        include_bytes!("../../../../fixtures/models/m4/modern/26.1.0-trainer.bin").as_slice(),
        include_bytes!("../../../../fixtures/models/m4/modern/26.1.2-trainer.bin").as_slice(),
    ] {
        let m = Model::parse(b).unwrap();
        assert!(m.decode_stop().is_none());
        assert_eq!(m.field("trainer.links[0]").unwrap().value, "Bluetooth");
        assert_eq!(
            m.field("trainer.bluetooth.condition").unwrap().typed,
            Value::Source {
                category: 12,
                member: 2,
                options: 0
            }
        );
        assert_eq!(m.field("trainer.bluetooth.mode").unwrap().value, "Disabled");
        assert_eq!(
            m.field("trainer.bluetooth.settings_type").unwrap().value,
            "Master"
        );
        for i in 0..3 {
            let row = |k: &str| {
                m.field(&format!("trainer.bluetooth.channels[{i}].{k}"))
                    .unwrap()
            };
            assert_eq!(
                row("mode").typed,
                Value::Enum {
                    raw: i,
                    label: Some(["Off", "Add", "Replace"][i as usize].into())
                }
            );
            assert_eq!(row("weight").typed, Value::Integer(95));
            assert_eq!(
                row("destination").typed,
                Value::Source {
                    category: 8,
                    member: i as u16,
                    options: 0
                }
            );
            assert_eq!(
                row("active_condition").typed,
                Value::Source {
                    category: 10,
                    member: 1,
                    options: 0
                }
            );
        }
        assert_eq!(m.field("mixes.count").unwrap().typed, Value::Integer(4));
    }
}

#[test]
fn modern_trainer_link_state_and_unknown_modes_are_preserved() {
    for b in [
        include_bytes!("../../../../fixtures/models/m4/modern/26.1.0-trainer.bin").as_slice(),
        include_bytes!("../../../../fixtures/models/m4/modern/26.1.2-trainer.bin").as_slice(),
    ] {
        // Move the Master settings to the cable slot and select the cable tab.
        // Both original link states are disabled in these native fixtures.
        for (link, offset) in [("cable", 45), ("bluetooth", 47)] {
            let mut bytes = b.to_vec();
            if link == "cable" {
                bytes[45..174].rotate_left(2);
                bytes[183] = 0;
            }
            bytes[offset] = 2;
            let crc = crc16(&bytes[16..]);
            bytes[14..16].copy_from_slice(&crc.to_le_bytes());
            let m = Model::parse(&bytes).unwrap();
            assert!(m.decode_stop().is_none());
            assert_eq!(m.to_bytes(), bytes);
            let mode = format!("trainer.{link}.mode");
            assert_eq!(m.field(&mode).unwrap().value, "Master");
            assert_eq!(m.field(&mode).unwrap().range, offset..offset + 1);
            let row = format!("trainer.{link}.channels[1].mode");
            bytes[m.field(&row).unwrap().range.start] = 99;
            bytes[offset] = 99;
            let crc = crc16(&bytes[16..]);
            bytes[14..16].copy_from_slice(&crc.to_le_bytes());
            let m = Model::parse(&bytes).unwrap();
            for path in [&mode, &row] {
                assert_eq!(
                    m.field(path).unwrap().typed,
                    Value::Enum {
                        raw: 99,
                        label: None
                    }
                );
            }
            assert_eq!(m.to_bytes(), bytes);
        }
    }
}
