use ethos_model::{crc16, Model};

const RS: &[u8] = include_bytes!("../../../../fixtures/models/m4/rf21/rs.bin");

fn repair(bytes: &mut [u8]) {
    let size = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&size.to_le_bytes());
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
}

#[test]
fn sfhss_preserves_external_settings_and_following_records() {
    let mut racing = RS.to_vec();
    racing.splice(249..250, [10, 0, 1, 0]);
    repair(&mut racing);
    for (bytes, end) in [(RS, 250), (racing.as_slice(), 253)] {
        let m = Model::parse(bytes).unwrap();
        assert!(m.warnings().is_empty(), "{:?}", m.warnings());
        assert!(!m.supports_edits());
        assert!(!m.supports_sensor_edits());
        assert_eq!(m.to_bytes(), bytes);
        for (path, range, value) in [
            ("rf.modules[1].protocol", 224..225, "Futaba/SFHSS"),
            ("rf.modules[1].channels_count", 231..232, "16"),
            ("rf.modules[1].subprotocol", 242..243, "0"),
            ("rf.modules[1].options", 243..247, "0"),
            ("rf.modules[1].bands[0].power", 248..249, "10"),
            ("flight_modes.count", end..end + 2, "2"),
            ("mixes.count", end + 14..end + 16, "1"),
            ("mixes[0].name", end + 21..end + 30, "Free mix"),
        ] {
            let field = m.field(path).unwrap();
            assert_eq!(field.range, range, "{path}");
            assert_eq!(field.value, value, "{path}");
        }
        assert_eq!(
            m.field("rf.modules[1].racing_mode_condition")
                .unwrap()
                .range,
            249..end
        );
    }
}

#[test]
fn unverified_sfhss_variants_still_stop_before_modes() {
    for (offset, value, reason) in [
        (13, 0x13, "Multimodule protocol 21"),
        (13, 0x05, "Multimodule protocol 21"),
        (242, 1, "Multimodule subprotocol 1"),
    ] {
        let mut bytes = RS.to_vec();
        bytes[offset] = value;
        repair(&mut bytes);
        let m = Model::parse(&bytes).unwrap();
        assert!(
            m.warnings().iter().any(|w| w.contains(reason)),
            "{:?}",
            m.warnings()
        );
        assert!(m.field("flight_modes.count").is_none());
        assert!(!m.supports_sensor_edits());
        assert_eq!(m.to_bytes(), bytes);
    }
}
