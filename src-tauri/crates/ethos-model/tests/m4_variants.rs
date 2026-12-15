use ethos_model::{
    crc16,
    fleet::{FleetIndex, SportFilter},
    Model, TelemetryCoverage,
};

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
        b.extend([0; 4]);
    } else {
        b.extend(&base[count.range.end..]);
    }
    let len = (b.len() - 16) as u32;
    b[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc16(&b[16..]);
    b[14..16].copy_from_slice(&crc.to_le_bytes());
    b
}

fn sentry() -> Vec<u8> {
    record([0, 0, 0, 0, 0, 1, 0x10, 1], "SENTRY", 2)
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
