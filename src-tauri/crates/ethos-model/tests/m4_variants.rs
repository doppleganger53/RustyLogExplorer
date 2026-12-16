use ethos_model::{
    crc16,
    fleet::{FleetIndex, SportFilter},
    Model, TelemetryCoverage,
};
use std::io::Write;

const RS: &[u8] = include_bytes!("../../../../fixtures/models/m4/matrix/X20RS.bin");
const AW: &[u8] = include_bytes!("../../../../fixtures/models/m4/matrix/X20PROAW.bin");

fn record(key: [u8; 8], name: &str, suffix: usize) -> Vec<u8> {
    let mut b = key.to_vec();
    b.push(name.len() as u8);
    b.extend(name.as_bytes());
    b.extend([0, 0, 1, 0, 0, 0, 0, 100, 0, 0, 0, 0]);
    b.extend(vec![1; suffix - 2]);
    if suffix == 7 {
        let i = b.len() - 5;
        b[i] = 0;
    }
    b.extend([0x10, 0x27]);
    b
}

fn model(base: &[u8], records: &[&[u8]], cut: bool) -> Vec<u8> {
    let m = Model::parse(base).unwrap();
    let count = m.field("telemetry.sensors.count").unwrap();
    assert_eq!(count.value, "0");
    let mut b = base[..count.range.start].to_vec();
    b.extend((records.len() as u16).to_le_bytes());
    for r in records {
        b.extend_from_slice(r);
    }
    if cut {
        b.pop();
        if base[7] >= 23 {
            b.extend([0; 4]);
        }
    } else {
        b.extend(&base[count.range.end..]);
    }
    seal(b)
}

fn seal(mut b: Vec<u8>) -> Vec<u8> {
    let len = (b.len() - 16) as u32;
    b[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&b[16..]);
    b[14..16].copy_from_slice(&crc.to_le_bytes());
    b
}

fn sentry() -> Vec<u8> {
    record([0, 0, 0, 0, 0, 1, 0x10, 1], "SENTRY", 2)
}

fn frsky_d(id: u8) -> [u8; 8] {
    [5, 1, id, 0, 0, 0, 0, 0]
}

// Synthetic streams only. The early prefixes end at an empty sensor count.
// The later cases reuse the shared sections of the 0.1.35 saves.
fn historical(board: u16, version: u8) -> Vec<u8> {
    let mut b = if version < 23 {
        let mut prefix = std::fs::read(format!(
            "{}/../../../fixtures/models/m4/tail/{board:04x}-{version}.prefix",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        prefix.extend([1, 0, 0, 0, 0]);
        prefix.extend([
            0, 86, 85, 85, 85, 0, 3, 0, 0, 0, 5, 5, 0, 0, 0, 0, 176, 5, 1,
        ]);
        prefix.extend([0xaa, 0xbb, 0xcc, 0xdd]);
        prefix
    } else {
        let radio = if board == 0x0581 { "X20S" } else { "X20RS" };
        std::fs::read(format!(
            "{}/../../../fixtures/models/m4/later/{radio}.bin",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap()
    };
    b[7] = version;
    seal(b)
}

#[test]
fn xact_33_preserves_original_slots_and_two_byte_suffixes() {
    let mut records: Vec<_> = (0..16)
        .map(|id| {
            let mut r = record([0, 0, 0, 0, 2, 3, id, 0x68], &format!("X{id:02x}2"), 2);
            let at = r.len() - 2;
            r[at..].copy_from_slice(&((102 + u16::from(id)) * 100).to_le_bytes());
            r
        })
        .collect();
    records.push(sentry());
    for board in [0x0581, 0x1581] {
        let base = historical(board, 33);
        let forward: Vec<_> = records.iter().map(Vec::as_slice).collect();
        let reverse = forward.iter().rev().copied().collect();
        for rows in [vec![forward[10]], forward, reverse] {
            let bytes = model(&base, &rows, false);
            let m = Model::parse(&bytes).unwrap();
            assert_eq!(m.to_bytes(), bytes);
            assert!(m.telemetry_coverage().is_complete());
            assert_eq!(m.sensors().len(), rows.len());
            let mut start = m.field("telemetry.sensors.count").unwrap().range.end;
            for (slot, row) in rows.iter().enumerate() {
                let end = start + row.len();
                let sensor = &m.sensors()[slot];
                assert_eq!(sensor.slot, slot);
                assert_eq!(sensor.range, start..end);
                assert_eq!(sensor.name.as_bytes(), &row[9..9 + row[8] as usize]);
                let params = m
                    .field(&format!("telemetry.sensors[{slot}].parameters"))
                    .unwrap();
                assert!(params.is_opaque());
                assert_eq!(params.range, end - 2..end);
                assert_eq!(&bytes[params.range.clone()], &row[row.len() - 2..]);
                assert!(m.copy_sensor(slot).is_err());
                start = end;
            }
            assert_eq!(m.field("telemetry.competition").unwrap().range.start, start);
        }
        assert!(Model::parse(&model(&base, &[&records[10]], true)).is_err());
    }
}

#[test]
fn xact_33_stops_on_unverified_sub_id_before_sentry() {
    let x = record([0, 0, 0, 0, 2, 3, 10, 0x68], "Known", 2);
    let unknown = record([0, 0, 0, 0, 3, 3, 10, 0x68], "Unknown", 2);
    for board in [0x0581, 0x1581] {
        let base = historical(board, 33);
        let bytes = model(&base, &[&x, &unknown, &sentry()], false);
        let m = Model::parse(&bytes).unwrap();
        assert_eq!(m.to_bytes(), bytes);
        let stop = m.decode_stop().unwrap();
        assert_eq!(stop.path, "telemetry.sensors[1]");
        assert!(stop.reason.contains("680A, sub-ID 3"));
        assert!(!m.telemetry_coverage().is_complete());
        assert!(m.field("model.unverified").unwrap().is_opaque());
        assert!(m.field("telemetry.sensors[2].name").is_none());
    }
}

#[test]
fn frsky_d_only_frames_the_measured_profiles() {
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("models.zip");
    let s = sentry();
    for (board, v, ids) in [
        (0x0581, 11, 0xf0..=0xf2),
        (0x0581, 15, 0xf0..=0xf2),
        (0x0581, 16, 0xf0..=0xf2),
        (0x0581, 19, 0xf0..=0xf2),
        (0x0581, 34, 0xf1..=0xf1),
        (0x1581, 33, 0xf0..=0xf2),
    ] {
        let base = historical(board, v);
        for id in ids {
            let mut x = record(frsky_d(id), "Probe", 10);
            if v < 23 || id == 0xf0 {
                // F0 retains the leading delay even on X20RS 0.1.33.
                let at = x.len() - 10;
                x[at..].rotate_right(2);
            }
            for (rs, slot) in [
                (vec![x.as_slice()], 0),
                (vec![&x, &s], 0),
                (vec![&s, &x], 1),
            ] {
                let bytes = model(&base, &rs, false);
                let m = Model::parse(&bytes).unwrap();
                assert_eq!(m.to_bytes(), bytes);
                assert!(m.telemetry_coverage().is_complete(), "{:?}", m.warnings());
                let start = m.field("telemetry.sensors.count").unwrap().range.end;
                let path = format!("telemetry.sensors[{slot}]");
                let key = m.field(&format!("{path}.key")).unwrap();
                let params = m.field(&format!("{path}.parameters")).unwrap();
                assert!(key.is_opaque() && params.is_opaque());
                assert_eq!(&bytes[key.range.clone()], &frsky_d(id)[1..]);
                assert_eq!(&bytes[params.range.clone()], &x[x.len() - 10..]);
                assert_eq!(
                    m.field("telemetry.competition").unwrap().range.start,
                    start + rs.iter().map(|r| r.len()).sum::<usize>()
                );
                assert_eq!(m.sensors().len(), rs.len() - 1);
                if rs.len() == 2 {
                    assert_eq!(m.sensors()[0].slot, 1 - slot);
                    assert_eq!(m.sensors()[0].name, "SENTRY");
                    assert!(m.copy_sensor(1 - slot).is_err());
                }
                assert!(!m.supports_edits() && !m.supports_sensor_edits());
                assert!(m.fields().iter().all(|f| !f.editable));
                assert!(m.copy_sensor(slot).is_err());
                if rs.len() == 1 {
                    let mut zip = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
                    zip.start_file("models/test.bin", zip::write::SimpleFileOptions::default())
                        .unwrap();
                    zip.write_all(&bytes).unwrap();
                    drop(zip.finish().unwrap());
                    let archived =
                        ethos_model::open_zip_model(&archive, "models/test.bin").unwrap();
                    assert_eq!(archived.to_bytes(), bytes);
                    assert!(archived.telemetry_coverage().is_complete());
                    assert!(archived.copy_sensor(slot).is_err());
                }
            }
            assert!(Model::parse(&model(&base, &[&x], true)).is_err());
        }
    }
}

#[test]
fn unmeasured_frsky_d_keys_and_profiles_stop_at_the_key() {
    let dir = tempfile::tempdir().unwrap();
    let s = sentry();
    let base = historical(0x0581, 34);
    let x = record(frsky_d(0xf1), "Probe", 10);
    std::fs::write(dir.path().join("ok.bin"), model(&base, &[&x, &s], false)).unwrap();
    let mut cases = vec![
        (historical(0x0581, 17), frsky_d(0xf1)),
        (historical(0x1581, 34), frsky_d(0xf1)),
        (historical(0x0581, 33), frsky_d(0xf1)),
        (base.clone(), frsky_d(0xf2)),
        (historical(0x1581, 33), frsky_d(0xf3)),
        (historical(0x0581, 19), frsky_d(0xef)),
        (AW.to_vec(), frsky_d(0xf0)),
        (AW.to_vec(), frsky_d(0xf2)),
    ];
    for i in 1..8 {
        let mut key = frsky_d(0xf1);
        key[i] ^= 1;
        cases.push((base.clone(), key));
    }
    for (i, (base, key)) in cases.iter().enumerate() {
        let bytes = model(base, &[&s, &record(*key, "Unknown", 10), &s], false);
        let m = Model::parse(&bytes).unwrap();
        assert_eq!(m.to_bytes(), bytes);
        let stop = m.decode_stop().unwrap();
        assert_eq!(stop.path, "telemetry.sensors[1]");
        let original = Model::parse(base).unwrap();
        let start = original.field("telemetry.sensors.count").unwrap().range.end;
        assert_eq!(stop.offset, start + s.len() + 8);
        assert!(stop.reason.contains("unknown sensor variant 5"));
        assert!(m.field("telemetry.sensors.count").is_none());
        assert!(m.field("model.unverified").unwrap().is_opaque());
        assert!(matches!(
            m.telemetry_coverage(),
            TelemetryCoverage::Partial {
                decoded_records: 1,
                declared_records: 3
            }
        ));
        assert!(m.sensors().is_empty() && m.copy_sensor(0).is_err());
        std::fs::write(dir.path().join(format!("bad{i}.bin")), bytes).unwrap();
    }
    let report = FleetIndex::scan(dir.path())
        .unwrap()
        .find(&SportFilter {
            application_id: Some(0x0110),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(report.matched_slot_count(), 1);
    assert_eq!(report.unreadable.len(), cases.len());
    assert!(report.unaffected.is_empty());
}

#[test]
fn isolated_both_orders_and_truncation() {
    let s = sentry();
    for base in [RS, AW] {
        for (tag, id, width) in [
            (7, 0x60, 10),
            (7, 0x20, 7),
            (7, 0x73, 2),
            (6, 0xa0, 2),
            (6, 0xfc, 10),
        ] {
            let x = record([tag, 1, id, 0, 0, 0, 0, 0], "Probe", width);
            for (rs, slot) in [
                (vec![x.as_slice()], 0),
                (vec![&x, &s], 0),
                (vec![&s, &x], 1),
            ] {
                let b = model(base, &rs, false);
                let m = Model::parse(&b).unwrap();
                assert_eq!(m.to_bytes(), b);
                assert!(m.warnings().is_empty(), "{:?}", m.warnings());
                assert!(m.telemetry_coverage().is_complete());
                let path = format!("telemetry.sensors[{slot}]");
                assert_eq!(m.field(&format!("{path}.name")).unwrap().value, "Probe");
                assert_eq!(
                    m.field(&format!("{path}.parameters")).unwrap().range.len(),
                    width
                );
                assert_eq!(m.sensors().len(), rs.len() - 1);
                if rs.len() == 2 {
                    assert_eq!(m.sensors()[0].slot, 1 - slot);
                    assert_eq!(m.sensors()[0].name, "SENTRY");
                    assert!(m.copy_sensor(1 - slot).is_err());
                    assert!(m.preview_sensor_delete(&[1 - slot], false).is_err());
                }
                assert_eq!(m.supports_edits(), base == AW);
                assert!(!m.supports_sensor_edits());
                assert!(m.fields().iter().all(|f| !f.editable));
            }
            assert!(Model::parse(&model(base, &[&x], true)).is_err());
        }
    }
}

#[test]
fn unknown_keys_never_complete_a_search() {
    let dir = tempfile::tempdir().unwrap();
    let s = sentry();
    let x = record([7, 1, 0x60, 0, 0, 0, 0, 0], "Probe", 10);
    std::fs::write(dir.path().join("ok.bin"), model(AW, &[&x, &s], false)).unwrap();
    for (i, key) in [
        [8, 1, 0x60, 0, 0, 0, 0, 0],
        [7, 1, 0x60, 1, 0, 0, 0, 0],
        [6, 1, 0xfc, 0, 0, 1, 0, 0],
        [7, 2, 0x60, 0, 0, 0, 0, 0],
    ]
    .into_iter()
    .enumerate()
    {
        let b = model(AW, &[&s, &record(key, "Unknown", 10), &s], false);
        let m = Model::parse(&b).unwrap();
        assert_eq!(m.to_bytes(), b);
        assert!(matches!(
            m.telemetry_coverage(),
            TelemetryCoverage::Partial {
                decoded_records: 1,
                ..
            }
        ));
        assert!(m.sensors().is_empty());
        assert!(!m.supports_sensor_edits());
        std::fs::write(dir.path().join(format!("bad{i}.bin")), b).unwrap();
    }
    let found = FleetIndex::scan(dir.path())
        .unwrap()
        .find(&SportFilter {
            application_id: Some(0x0110),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(found.matched.len(), 1);
    assert_eq!(found.matched[0].matches.len(), 1);
    assert!(found.unaffected.is_empty());
}
