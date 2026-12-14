use super::*;

fn fixture(name: &str) -> ModelSource {
    ModelSource {
        path: PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures/models")
            .join(format!("{name}.bin")),
        member: None,
    }
}

#[test]
fn compares_decoded_sensors_and_keeps_current_document_after_failed_or_stale_opens() {
    let session = ModelSession::default();
    let opened = session
        .open(fixture("throttle-after"), None, false, 0)
        .unwrap();
    assert!(opened.editable);
    let snapshot = session
        .compare_with(Some(fixture("throttle-before")), opened.revision)
        .unwrap();
    let ids: Vec<_> = snapshot
        .differences
        .iter()
        .filter(|row| row.change.before.as_deref() == Some("6803"))
        .collect();
    assert_eq!(ids.len(), 4);
    for row in ids {
        assert_eq!(row.change.after.as_deref(), Some("6802"));
        let field = snapshot
            .settings
            .iter()
            .find(|s| Some(&s.path) == row.current_field.as_ref())
            .unwrap();
        assert_eq!(field.access, "Edit in Sensors");
        assert_eq!(field.length, 2);
    }
    assert!(session
        .open(fixture("layout-references"), None, false, opened.revision)
        .is_err());
    assert!(session
        .compare_with(Some(fixture("missing")), snapshot.revision)
        .is_err());
    let guard = session.get(snapshot.revision).unwrap();
    let doc = guard.as_ref().unwrap();
    assert_eq!(
        doc.current.to_bytes(),
        fixture("throttle-after").load().unwrap().to_bytes()
    );
    assert_eq!(
        doc.earlier.as_ref().unwrap().0.path,
        fixture("throttle-before").path
    );
}

#[test]
fn timeline_cannot_edit_and_graph_separates_defects_from_coverage() {
    let session = ModelSession::default();
    let doc = session
        .open(fixture("layout-references"), None, true, 0)
        .unwrap();
    assert!(!doc.editable);
    assert!(doc.settings.iter().all(|f| f.access != "Edit in Sensors"));
    assert!(doc.defects.is_empty());
    assert!(doc.graph["edges"].as_array().unwrap().iter().any(|edge| {
        edge["from"] == "timers[0]"
            && edge["to"] == "telemetry.sensors[1]"
            && edge["field"] == "timers[0].start_condition"
    }));
    assert!(!doc.graph["coverage"].as_array().unwrap().is_empty());
    let original = fixture("layout-references").load().unwrap();
    let mut guard = session.get(doc.revision).unwrap();
    let doc = guard.as_mut().unwrap();
    doc.current = original
        .paste_sensor(&original.copy_sensor(1).unwrap())
        .unwrap();
    let preview = doc.snapshot();
    assert_eq!(preview.defects[0].fields.len(), 2);
    assert!(!preview.staged.is_empty());
    assert!(!preview.duplicate_warnings.is_empty());
}

#[test]
fn x20rs_board_is_read_only_even_for_a_loose_file() {
    let dir = tempfile::tempdir().unwrap();
    let source = ModelSource {
        path: dir.path().join("rs.bin"),
        member: None,
    };
    let mut bytes = fixture("throttle-after").load().unwrap().to_bytes();
    bytes[12..14].copy_from_slice(&0x1581u16.to_le_bytes());
    std::fs::write(&source.path, &bytes).unwrap();
    let doc = ModelSession::default()
        .open(source, None, false, 0)
        .unwrap();
    assert!(!doc.editable);
    assert!(doc.settings.iter().all(|f| f.access != "Edit in Sensors"));
}

#[test]
fn sensor_coverage_in_snapshot_is_for_the_current_model() {
    let dir = tempfile::tempdir().unwrap();
    let partial = ModelSource {
        path: dir.path().join("partial.bin"),
        member: None,
    };
    let complete = fixture("throttle-before");
    let original = complete.load().unwrap();
    let field = original
        .field("telemetry.sensors[1].application_id")
        .unwrap();
    let mut bytes = original.to_bytes();
    bytes[field.range.clone()].copy_from_slice(&0xfeeeu16.to_le_bytes());
    let crc = ethos_model::crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    std::fs::write(&partial.path, &bytes).unwrap();

    let session = ModelSession::default();
    let current = session
        .open(partial.clone(), Some(complete.clone()), false, 0)
        .unwrap();
    assert!(!current.editable);
    assert!(current.sensors.is_empty());
    assert!(current.defects.is_empty());
    assert!(current.comparison_limited);
    assert!(current
        .settings
        .iter()
        .all(|f| f.access != "Edit in Sensors"));
    assert!(current
        .differences
        .iter()
        .all(|row| row.change.section != "Telemetry"));
    let revision = current.revision;
    let snapshot = serde_json::to_value(current).unwrap();
    assert_eq!(
        snapshot["telemetryCoverage"],
        serde_json::json!({
            "state": "partial", "decodedRecords": 1, "declaredRecords": 4
        })
    );
    assert_eq!(
        snapshot["earlierTelemetryCoverage"],
        serde_json::json!({ "state": "complete", "records": 4 })
    );
    assert_eq!(snapshot["decodeStop"]["recordName"], "Throttle volts");
    assert_eq!(snapshot["decodeStop"]["recordType"], "S.Port");
    assert_eq!(snapshot["decodeStop"]["path"], "telemetry.sensors[1]");
    assert_eq!(snapshot["decodeStop"]["offset"], 0x1af);
    assert_eq!(
        snapshot["decodeStop"]["reason"],
        "S.Port Application ID FEEE, sub-ID 1"
    );

    let current = session
        .open(complete, Some(partial.clone()), false, revision)
        .unwrap();
    assert!(current.editable);
    assert!(current.comparison_limited);
    assert_eq!(
        current.telemetry_coverage,
        ethos_model::TelemetryCoverage::Complete { records: 4 }
    );
    assert_eq!(
        current.earlier_telemetry_coverage,
        Some(ethos_model::TelemetryCoverage::Partial {
            decoded_records: 1,
            declared_records: 4
        })
    );
    assert!(current.decode_stop.is_none());
    assert!(current.warnings[0].starts_with("Earlier backup"));
    assert_eq!(std::fs::read(&partial.path).unwrap(), bytes);
}

#[test]
fn rejects_unsupported_or_corrupt_models_without_changing_the_open_model() {
    let dir = tempfile::tempdir().unwrap();
    let bad = ModelSource {
        path: dir.path().join("bad.bin"),
        member: None,
    };
    let session = ModelSession::default();
    let opened = session
        .open(fixture("id-conflict"), None, false, 0)
        .unwrap();
    assert!(opened.defects.is_empty());
    for offset in [7, 14] {
        let mut bytes = fixture("sensor-variants").load().unwrap().to_bytes();
        bytes[offset] ^= 1;
        std::fs::write(&bad.path, &bytes).unwrap();
        assert!(session
            .open(bad.clone(), None, false, opened.revision)
            .is_err());
        assert_eq!(std::fs::read(&bad.path).unwrap(), bytes);
        assert!(session.get(opened.revision).is_ok());
    }
}
