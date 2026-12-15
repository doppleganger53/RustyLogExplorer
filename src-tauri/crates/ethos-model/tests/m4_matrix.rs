use ethos_model::{crc16, Model};

const X20S: &[u8] = include_bytes!("../../../../fixtures/models/m4/matrix/X20S.bin");
const RS: &[u8] = include_bytes!("../../../../fixtures/models/m4/matrix/X20RS.bin");
const AW: &[u8] = include_bytes!("../../../../fixtures/models/m4/matrix/X20PROAW.bin");

#[test]
fn native_saves_have_board_specific_framing_and_matching_settings() {
    for (bytes, board, module, modes, editable) in [
        (X20S, "X20S (0581)", 151, 255, false),
        (RS, "X20RS (1581)", 167, 274, false),
        (AW, "X20 Pro AW (1381)", 167, 274, true),
    ] {
        let m = Model::parse(bytes).unwrap();
        assert_eq!(m.to_bytes(), bytes);
        assert!(m.warnings().is_empty(), "{board}: {:?}", m.warnings());
        assert!(m.telemetry_coverage().is_complete());
        assert_eq!(m.supports_edits(), editable);
        assert_eq!(
            m.field("rf.modules[0].type").unwrap().range,
            module..module + 1
        );
        for (path, range, value) in [
            ("header.board", 12..14, board),
            ("header.format", 5..8, "0.1.37"),
            ("flight_modes.count", modes..modes + 2, "2"),
            ("mixes.count", modes + 14..modes + 16, "1"),
            ("mixes[0].key", modes + 16..modes + 20, "Free"),
            ("mixes[0].name", modes + 21..modes + 30, "Free mix"),
            ("mixes[0].input", modes + 40..modes + 41, "None"),
            ("mixes[0].operation", modes + 41..modes + 42, "Add"),
            ("mixes[0].actions[0].weight", modes + 50..modes + 52, "100"),
        ] {
            let field = m.field(path).unwrap();
            assert_eq!(field.value, value, "{board} {path}");
            assert_eq!(field.range, range, "{board} {path}");
        }
        if !editable {
            assert!(m.fields().iter().all(|f| !f.editable));
            let dir = tempfile::tempdir().unwrap();
            let copy = dir.path().join("copy.bin");
            for error in [
                m.preview(&[]).unwrap_err(),
                m.save_decoded_copy(&copy).unwrap_err(),
                m.save_copy(&copy, &[]).unwrap_err(),
            ] {
                assert!(error.to_string().contains("read-only"));
            }
            assert!(!copy.exists());
        }
    }
}

#[test]
fn x20s_internal_module_stores_two_bands_and_stops_on_unknown_type() {
    let m = Model::parse(X20S).unwrap();
    for (suffix, offset) in [
        ("bands[0].power", 196),
        ("bands[1].enabled", 197),
        ("bands[1].power", 199),
        ("extra_options", 200),
        ("racing_mode_condition", 201),
    ] {
        assert_eq!(
            m.field(&format!("rf.modules[0].{suffix}")).unwrap().range,
            offset..offset + 1
        );
    }
    assert!(m.field("rf.modules[0].bands[2].enabled").is_none());
    let mut unknown = X20S.to_vec();
    unknown[151] = 254;
    let crc = crc16(&unknown[16..]);
    unknown[14..16].copy_from_slice(&crc.to_le_bytes());
    let partial = Model::parse(&unknown).unwrap();
    assert_eq!(partial.to_bytes(), unknown);
    assert_eq!(partial.decode_stop().unwrap().offset, 152);
    assert!(partial.field("mixes.count").is_none());
    assert!(!partial.supports_edits());
}

#[test]
fn unknown_pairs_truncation_and_crc_fail_closed() {
    for (board, format, reason) in [
        (0xffffu16, [0, 1, 37], "header.board"),
        (0x0581, [0, 2, 22], "header.format"),
        (0x1381, [0, 1, 35], "header.format"),
        (0x1581, [0, 1, 31], "header.format"),
        (0x1581, [0, 2, 21], "header.format"),
    ] {
        let mut invalid = X20S.to_vec();
        invalid[12..14].copy_from_slice(&board.to_le_bytes());
        invalid[5..8].copy_from_slice(&format);
        assert!(Model::parse(&invalid)
            .unwrap_err()
            .to_string()
            .contains(reason));
    }
    for n in 0..X20S.len() {
        assert!(Model::parse(&X20S[..n]).is_err());
    }
    let mut corrupt = X20S.to_vec();
    corrupt[151] ^= 1;
    assert!(Model::parse(&corrupt)
        .unwrap_err()
        .to_string()
        .contains("header.crc"));
}
