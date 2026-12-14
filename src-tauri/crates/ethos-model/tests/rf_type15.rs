use ethos_model::{crc16, Model};
use std::{fs, path::Path};

fn capture(board: &str, case: &str) -> Vec<u8> {
    fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../fixtures/models/decoder/rf")
            .join(format!("{board}-{case}.bin")),
    )
    .unwrap()
}

fn repair(bytes: &mut [u8]) {
    let size = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&size.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
}

fn aligned(m: &Model, shift: usize) {
    assert!(m.warnings().is_empty(), "{:?}", m.warnings());
    let modes = m.field("flight_modes.count").unwrap();
    assert_eq!(modes.range.start, 0xfa + shift);
    assert_eq!(modes.value, "2");
    let mixes = m.field("mixes.count").unwrap();
    assert_eq!(mixes.range.start, 0x108 + shift);
    assert_eq!(mixes.value, "1");
    assert_eq!(m.field("mixes[0].key").unwrap().value, "Free");
    assert_eq!(m.field("mixes[0].name").unwrap().value, "Free mix");
}

#[test]
fn native_multimodule_saves_preserve_fields_and_following_records() {
    for board in ["aw", "rs"] {
        for (case, protocol, sub, options, from, count) in [
            ("multi", "Spektrum", 0, 0, 0, 12),
            ("afhds", "FlySky AFHDS 2A", 0, 0, 0, 16),
            ("dsmx", "Spektrum", 3, 0, 0, 12),
            ("flags", "Spektrum", 0, 0x03008080, 0, 12),
            ("off", "Spektrum", 0, 0, 0, 12),
            ("mincount", "Spektrum", 0, 0, 0, 3),
            ("maxstart", "Spektrum", 0, 0, 52, 12),
        ] {
            let bytes = capture(board, case);
            let m = Model::parse(&bytes).unwrap();
            assert_eq!(m.to_bytes(), bytes);
            let rf = |key: &str| m.field(&format!("rf.modules[1].{key}")).unwrap();
            assert_eq!(rf("type").value, "Multimodule");
            assert_eq!(rf("protocol").value, protocol);
            assert_eq!(
                rf("enabled").value,
                if case == "off" { "Off" } else { "On" }
            );
            assert_eq!(
                m.field("rf.module_types[1]").unwrap().value,
                if case == "off" { "Off" } else { "Multimodule" }
            );
            assert_eq!(rf("channels_start").value, from.to_string());
            assert_eq!(rf("channels_count").value, count.to_string());
            assert_eq!(rf("subprotocol").range, 0xf2..0xf3);
            assert_eq!(rf("subprotocol").value, sub.to_string());
            assert_eq!(rf("options").range, 0xf3..0xf7);
            assert_eq!(rf("options").value, options.to_string());
            assert!(m.field("rf.modules[1].receivers[0]").is_none());
            assert!(m.field("rf.modules[1].bands[1].power").is_none());
            assert_eq!(rf("bands[0].antenna").range, 0xf7..0xf8);
            assert_eq!(rf("bands[0].power").range, 0xf8..0xf9);
            assert_eq!(rf("racing_mode_condition").range, 0xf9..0xfa);
            assert!(m
                .fields()
                .iter()
                .filter(|f| f.section == "RF")
                .all(|f| !f.editable));
            aligned(&m, 0);
        }
    }
}

#[test]
fn failsafe_labels_apply_only_to_the_verified_afhds_protocol() {
    for board in ["aw", "rs"] {
        for (mode, label) in ["Not set", "Hold", "Custom", "No pulses", "Receiver"]
            .iter()
            .enumerate()
        {
            let mut bytes = capture(board, "afhds");
            bytes[0xf1] = mode as u8;
            repair(&mut bytes);
            let m = Model::parse(&bytes).unwrap();
            assert_eq!(
                m.field("rf.modules[1].failsafe_mode").unwrap().value,
                *label
            );
        }
        let m = Model::parse(&capture(board, "multi")).unwrap();
        assert_eq!(m.field("rf.modules[1].failsafe_mode").unwrap().value, "0");
    }
}

#[test]
fn constructed_longer_racing_source_moves_the_following_records() {
    for board in ["aw", "rs"] {
        let mut bytes = capture(board, "multi");
        bytes.splice(0xf9..0xfa, [10, 0, 1, 0]);
        repair(&mut bytes);
        let m = Model::parse(&bytes).unwrap();
        assert_eq!(
            m.field("rf.modules[1].racing_mode_condition")
                .unwrap()
                .range,
            0xf9..0xfd
        );
        aligned(&m, 3);
        assert_eq!(m.to_bytes(), bytes);
    }
}

#[test]
fn unknown_layouts_stop_before_flight_modes_and_truncations_fail() {
    for board in ["aw", "rs"] {
        let bytes = capture(board, "multi");
        let internal = Model::parse(&bytes)
            .unwrap()
            .field("rf.modules[0].type")
            .unwrap()
            .range
            .start;
        for (offset, value, reason) in [
            (internal, 15, "internal RF module type 15"),
            (0xdf, 254, "RF module type 254"),
            (0xe0, 254, "Multimodule protocol 254"),
            (0xf2, 6, "Multimodule subprotocol 6"),
            (0xf9, 254, "source encoding FE"),
        ] {
            let mut changed = bytes.clone();
            changed[offset] = value;
            repair(&mut changed);
            let m = Model::parse(&changed).unwrap();
            assert!(
                m.warnings().iter().any(|w| w.contains(reason)),
                "{:?}",
                m.warnings()
            );
            assert!(m.field("flight_modes.count").is_none());
            assert!(!m.supports_sensor_edits());
            assert_eq!(m.to_bytes(), changed);
        }
        for cut in 0xdd..0xfa {
            let mut truncated = bytes[..cut].to_vec();
            truncated.extend([0; 4]); // Runtime counter is outside the module.
            repair(&mut truncated);
            let error = Model::parse(&truncated).unwrap_err().to_string();
            assert!(error.contains("rf.modules[1]: truncated"), "{error}");
        }
    }
}

#[test]
fn only_aw_can_save_a_copy_and_never_overwrite() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("copy.bin");
    let rs = Model::parse(&capture("rs", "multi")).unwrap();
    assert!(!rs.supports_edits());
    assert!(rs.fields().iter().all(|f| !f.editable));
    assert!(rs.save_decoded_copy(&path).is_err());
    assert!(rs.save_copy(&path, &[]).is_err());
    assert!(!path.exists());
    let bytes = capture("aw", "multi");
    let aw = Model::parse(&bytes).unwrap();
    assert!(aw.supports_sensor_edits());
    assert_eq!(aw.serialize(&[]).unwrap(), bytes);
    aw.save_decoded_copy(&path).unwrap();
    let other = Model::parse(&capture("aw", "flags")).unwrap();
    assert!(other.save_decoded_copy(&path).is_err());
    assert_eq!(fs::read(path).unwrap(), bytes);
}
