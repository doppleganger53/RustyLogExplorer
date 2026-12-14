use ethos_model::{
    compare, crc16, open_zip_model, zip_model_members, DiffKind, Edit, Model, SensorDraft,
    TelemetryCoverage,
};
use std::{fs, io::Write};
use zip::{write::SimpleFileOptions, ZipWriter};

fn patch(input: &[u8], field: &str, replacement: &[u8]) -> Vec<u8> {
    let model = Model::parse(input).unwrap();
    let start = model.field(field).unwrap().range.start;
    let mut bytes = model.to_bytes();
    bytes[start..start + replacement.len()].copy_from_slice(replacement);
    let crc = crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    bytes
}

const EMPTY: &[u8] = include_bytes!("../../../../fixtures/models/default.bin");
const THROTTLE: &[u8] = include_bytes!("../../../../fixtures/models/throttle-before.bin");
const MIX: &[u8] = include_bytes!("../../../../fixtures/models/free-mix.bin");

fn cases() -> [(&'static str, Vec<u8>, TelemetryCoverage); 5] {
    [
        (
            "empty.bin",
            EMPTY.to_vec(),
            TelemetryCoverage::Complete { records: 0 },
        ),
        (
            "unread.bin",
            patch(MIX, "mixes[0].key", &254u32.to_le_bytes()),
            TelemetryCoverage::Unread,
        ),
        (
            "partial-first.bin",
            patch(
                THROTTLE,
                "telemetry.sensors[0].application_id",
                &0xfeeeu16.to_le_bytes(),
            ),
            TelemetryCoverage::Partial {
                decoded_records: 0,
                declared_records: 4,
            },
        ),
        (
            "partial.bin",
            patch(
                THROTTLE,
                "telemetry.sensors[1].application_id",
                &0xfeeeu16.to_le_bytes(),
            ),
            TelemetryCoverage::Partial {
                decoded_records: 1,
                declared_records: 4,
            },
        ),
        (
            "later.bin",
            patch(THROTTLE, "screens[0].widgets[1].key", &[254]),
            TelemetryCoverage::Complete { records: 4 },
        ),
    ]
}

#[test]
fn coverage_is_independent_of_sensor_rows_and_decoder_warnings() {
    for (filename, bytes, coverage) in cases() {
        let model = Model::parse(&bytes).unwrap();
        assert_eq!(model.telemetry_coverage(), coverage, "{filename}");
        let health = model.health();
        assert_eq!(health.telemetry_coverage, coverage);
        assert_eq!(health.decode_stop.as_ref(), model.decode_stop());
        assert_eq!(model.to_bytes(), bytes);
        if filename == "empty.bin" {
            assert!(model.telemetry_paths().is_empty());
            assert!(model.decode_stop().is_none());
            assert!(model.warnings().is_empty());
            assert!(model.supports_sensor_edits());
            continue;
        }
        let stop = model.decode_stop().unwrap();
        let (path, offset, name, kind, reason) = match filename {
            "unread.bin" => (
                "mixes[0]",
                0x132,
                Some("Free mix"),
                Some("key 254"),
                "mix key 254",
            ),
            "partial-first.bin" => (
                "telemetry.sensors[0]",
                0x18a,
                Some("Throttle amps"),
                Some("S.Port"),
                "S.Port Application ID FEEE, sub-ID 0",
            ),
            "partial.bin" => (
                "telemetry.sensors[1]",
                0x1af,
                Some("Throttle volts"),
                Some("S.Port"),
                "S.Port Application ID FEEE, sub-ID 1",
            ),
            "later.bin" => (
                "screens[0].widgets[1].key",
                0x21d,
                None,
                Some("Widget"),
                "widget type 254",
            ),
            _ => unreachable!(),
        };
        assert_eq!(stop.path, path, "{filename}");
        assert_eq!(stop.offset, offset, "{filename}");
        assert_eq!(stop.record_name.as_deref(), name, "{filename}");
        assert_eq!(stop.record_type.as_deref(), kind, "{filename}");
        assert_eq!(stop.reason, reason, "{filename}");
        let warning = format!("unsupported {path} at 0x{:X}: {reason}", stop.offset);
        assert_eq!(
            model.warnings(),
            std::slice::from_ref(&warning),
            "{filename}"
        );
        assert!(health.coverage.contains(&warning));
        assert!(health.unused.is_empty());

        let edit = Edit {
            slot: 0,
            physical_id: None,
            application_id: Some(0x6802),
        };
        if filename == "later.bin" {
            assert_eq!(model.telemetry_paths().len(), 4);
            assert!(model.supports_sensor_edits());
            assert!(model.serialize(&[edit]).is_ok());
            assert!(model.delete_sensors(&[0], false).is_err());
            assert!(model
                .delete_sensors_with_override(&[0], false, true)
                .is_ok());
        } else {
            assert!(model.telemetry_paths().is_empty());
            assert!(model.sensors().is_empty());
            assert!(!model.supports_sensor_edits());
            assert!(model.fields().iter().all(|field| !field.editable));
            assert!(health.defects.is_empty());
            assert!(model.serialize(&[edit]).is_err());
            assert_eq!(model.serialize(&[]).unwrap(), bytes);
            assert!(model.copy_sensor(0).is_err());
            assert!(model
                .delete_sensors_with_override(&[0], false, true)
                .is_err());
        }
        let draft = SensorDraft {
            values: ["Synthetic", "0", "1", "0", "1", "03", "6802"].map(str::to_owned),
        };
        assert!(model.append_sensor(&draft).is_err());
    }
}

#[test]
fn complete_count_includes_calculated_and_diy_records() {
    for bytes in [
        include_bytes!("../../../../fixtures/models/calculated-consumption.bin").as_slice(),
        include_bytes!("../../../../fixtures/models/diy.bin").as_slice(),
    ] {
        let model = Model::parse(bytes).unwrap();
        assert!(model.sensors().is_empty());
        assert_eq!(model.telemetry_paths(), ["telemetry.sensors[0]"]);
        assert_eq!(
            model.telemetry_coverage(),
            TelemetryCoverage::Complete { records: 1 }
        );
    }
}

#[test]
fn comparison_only_reports_sensor_changes_with_coverage_on_both_sides() {
    let full = Model::parse(THROTTLE).unwrap();
    for (_, bytes, coverage) in cases() {
        if !coverage.is_complete() {
            let incomplete = Model::parse(&bytes).unwrap();
            for differences in [compare(&full, &incomplete), compare(&incomplete, &full)] {
                assert!(differences.iter().all(|diff| diff.section != "Telemetry"));
            }
        }
    }
    let empty = Model::parse(EMPTY).unwrap();
    assert!(compare(&empty, &full)
        .iter()
        .any(|diff| diff.section == "Telemetry"
            && diff.path == "Throttle volts"
            && diff.kind == DiffKind::Added));
}

#[test]
fn zip_members_report_the_same_coverage_and_preserve_the_archive() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("models.zip");
    let cases = cases();
    let mut archive = ZipWriter::new(fs::File::create(&path).unwrap());
    for (name, bytes, _) in &cases {
        archive
            .start_file(format!("radio/models/{name}"), SimpleFileOptions::default())
            .unwrap();
        archive.write_all(bytes).unwrap();
    }
    archive.finish().unwrap();
    let original = fs::read(&path).unwrap();
    assert_eq!(zip_model_members(&path).unwrap().len(), cases.len());
    for (name, bytes, coverage) in cases {
        let model = open_zip_model(&path, &format!("radio/models/{name}")).unwrap();
        let loose = Model::parse(&bytes).unwrap();
        assert_eq!(model.telemetry_coverage(), coverage);
        assert_eq!(model.decode_stop(), loose.decode_stop());
        assert_eq!(model.to_bytes(), bytes);
    }
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(dir.path().read_dir().unwrap().count(), 1);
}
