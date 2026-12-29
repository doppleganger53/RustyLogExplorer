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

fn write_bin_with_board(
    dir: &std::path::Path,
    name: &str,
    base_fixture: &str,
    board: Option<u16>,
) -> PathBuf {
    let mut bytes = fixture(base_fixture).load().unwrap().to_bytes();
    if let Some(b) = board {
        bytes[12..14].copy_from_slice(&b.to_le_bytes());
        let crc = ethos_model::crc16(&bytes[16..]);
        bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    }
    let path = dir.join(name);
    std::fs::write(&path, bytes).unwrap();
    path
}

#[test]
fn model_library_indexes_incrementally_persists_across_reopen_and_tracks_duplicates_and_links() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("state.sqlite3");
    let models_a = dir.path().join("models-a");
    let models_b = dir.path().join("models-b");
    let backups = dir.path().join("backups");
    let b1 = backups.join("2026-08-01/radio/models");
    let b2 = backups.join("2026-09-01/radio/models");
    std::fs::create_dir_all(&models_a).unwrap();
    std::fs::create_dir_all(&models_b).unwrap();
    std::fs::create_dir_all(&b1).unwrap();
    std::fs::create_dir_all(&b2).unwrap();

    let p_aw = write_bin_with_board(&models_a, "bench-aw.bin", "throttle-after", None);
    let _p_rs = write_bin_with_board(&models_b, "bench-rs.bin", "throttle-after", Some(0x1581));
    std::fs::write(models_b.join("corrupt.bin"), b"not-an-ethos-model").unwrap();
    write_bin_with_board(&b1, "bench.bin", "throttle-before", None);
    write_bin_with_board(&b2, "bench.bin", "throttle-after", None);

    let before_bytes = std::fs::read(&p_aw).unwrap();
    let store = library::ModelStore::open(&db).unwrap();
    store
        .add_root(&models_a, library::RootKind::Models)
        .unwrap();
    store
        .add_root(&models_b, library::RootKind::Models)
        .unwrap();
    store
        .add_root(&backups, library::RootKind::Backups)
        .unwrap();

    let snap = store.scan_and_sync(&["Bench".into()]).unwrap();
    assert_eq!(snap.models.len(), 2);
    assert_eq!(snap.unreadable.len(), 1);
    assert_eq!(snap.stats.redecoded_count, 3);
    assert!(snap.models.iter().all(|m| m.duplicate_name));
    assert!(snap.models.iter().all(|m| m.backup_count == 2));
    assert!(snap
        .models
        .iter()
        .all(|m| m.suggested_aircraft.as_deref() == Some("Bench")));

    // Incremental rescan without file changes decodes zero files.
    let rescan = store.scan_and_sync(&["Bench".into()]).unwrap();
    assert_eq!(rescan.stats.redecoded_count, 0);
    assert_eq!(rescan.stats.cached_count, 3);

    // Pin & confirm telemetry link, then reopen store to verify persistence.
    let key = snap.models[0].model_key.clone();
    store.set_pin(&key, true).unwrap();
    store.set_aircraft_link(&key, Some("Bench"), None).unwrap();
    drop(store);

    let reopened = library::ModelStore::open(&db).unwrap();
    let cached = reopened.load_cached(&["Bench".into()]).unwrap();
    assert_eq!(cached.models.len(), 2);
    assert_eq!(cached.stats.backup_snapshot_count, 2);
    let pinned = cached.models.iter().find(|m| m.model_key == key).unwrap();
    assert!(pinned.pinned);
    assert_eq!(pinned.backup_count, 2);
    assert_eq!(pinned.backups.len(), 2);
    assert_eq!(pinned.linked_aircraft.as_deref(), Some("Bench"));
    assert_eq!(std::fs::read(&p_aw).unwrap(), before_bytes);
}

#[test]
fn fleet_diagnostics_detects_broken_references_and_keeps_partial_models_unverified() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("state.sqlite3");
    let models = dir.path().join("models");
    std::fs::create_dir_all(&models).unwrap();

    // 1. Complete model with duplicate S.Port key defect.
    let original = fixture("layout-references").load().unwrap();
    let dup_model = original
        .paste_sensor(&original.copy_sensor(1).unwrap())
        .unwrap();
    let dup_path = models.join("dup.bin");
    std::fs::write(&dup_path, dup_model.to_bytes()).unwrap();

    // 2. Partially decoded model (unknown S.Port ID): must produce zero confirmed findings.
    let complete = fixture("throttle-before").load().unwrap();
    let field = complete
        .field("telemetry.sensors[1].application_id")
        .unwrap();
    let mut partial_bytes = complete.to_bytes();
    partial_bytes[field.range.clone()].copy_from_slice(&0xfeeeu16.to_le_bytes());
    let crc = ethos_model::crc16(&partial_bytes[16..]);
    partial_bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    std::fs::write(models.join("partial.bin"), &partial_bytes).unwrap();

    let store = library::ModelStore::open(&db).unwrap();
    store.add_root(&models, library::RootKind::Models).unwrap();
    store.scan_and_sync(&[]).unwrap();

    let fleet = store.fleet_diagnostics().unwrap();
    assert_eq!(fleet.total_models, 2);
    let dup_entry = fleet
        .models
        .iter()
        .find(|m| m.path.ends_with("dup.bin"))
        .unwrap();
    assert!(dup_entry.report.broken_count >= 1);
    assert!(dup_entry
        .report
        .findings
        .iter()
        .any(|f| f.confirmed && f.category == diagnostics::DiagnosticCategory::DuplicateSportKey));

    let partial_entry = fleet
        .models
        .iter()
        .find(|m| m.path.ends_with("partial.bin"))
        .unwrap();
    assert_eq!(partial_entry.report.broken_count, 0);
    assert_eq!(partial_entry.report.unused_count, 0);
    assert!(partial_entry.report.findings.iter().all(|f| !f.confirmed));
}

#[test]
fn standards_compare_matches_by_role_detects_diffs_and_never_matches_uncertain() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("state.sqlite3");
    let models = dir.path().join("models");
    std::fs::create_dir_all(&models).unwrap();

    let p_ref = write_bin_with_board(&models, "ref.bin", "throttle-after", None);
    let p_reordered = write_bin_with_board(&models, "reordered.bin", "throttle-reordered", None);

    // Partial model triggers CannotDetermine on TelemetryAlarms.
    let complete = fixture("throttle-before").load().unwrap();
    let field = complete
        .field("telemetry.sensors[1].application_id")
        .unwrap();
    let mut partial_bytes = complete.to_bytes();
    partial_bytes[field.range.clone()].copy_from_slice(&0xfeeeu16.to_le_bytes());
    let crc = ethos_model::crc16(&partial_bytes[16..]);
    partial_bytes[14..16].copy_from_slice(&crc.to_le_bytes());
    let p_partial = models.join("partial.bin");
    std::fs::write(&p_partial, &partial_bytes).unwrap();

    let store = library::ModelStore::open(&db).unwrap();
    store.add_root(&models, library::RootKind::Models).unwrap();
    let snap = store.scan_and_sync(&[]).unwrap();

    let key_for = |p: &PathBuf| {
        let s = p.to_string_lossy().into_owned();
        snap.models
            .iter()
            .find(|m| m.path == s)
            .unwrap()
            .source_key
            .clone()
    };
    let ref_key = key_for(&p_ref);
    let reordered_key = key_for(&p_reordered);
    let partial_key = key_for(&p_partial);

    let report = store
        .compare_standards(
            &ref_key,
            &[reordered_key.clone(), partial_key.clone()],
            "core-safety-controls",
        )
        .unwrap();
    assert_eq!(report.targets.len(), 2);
    assert!(report.cannot_determine_count >= 1);

    let partial_col = report
        .targets
        .iter()
        .find(|t| t.source_key == partial_key)
        .unwrap();
    assert_eq!(
        partial_col.cells[&standards::StandardRole::TelemetryAlarms].status,
        standards::CompareStatus::CannotDetermine
    );

    // Custom standard persistence.
    let saved = store
        .save_standard(&standards::StandardDefinition {
            id: String::new(),
            name: "Custom Safety".into(),
            description: "Quick check".into(),
            builtin: false,
            roles: vec![
                standards::StandardRole::ThrottleCut,
                standards::StandardRole::Failsafe,
            ],
        })
        .unwrap();
    assert!(store
        .list_standards()
        .unwrap()
        .iter()
        .any(|s| s.id == saved.id));
    store.delete_standard(&saved.id).unwrap();
    assert!(!store
        .list_standards()
        .unwrap()
        .iter()
        .any(|s| s.id == saved.id));
}

#[test]
fn standards_compare_checks_all_items_for_multi_item_roles() {
    use standards::{
        compare_standards, ModelForStandards, ModelStandardsProfile, RoleExtraction, RoleItem,
        StandardDefinition, StandardRole,
    };
    use std::collections::BTreeMap;

    let item = |slot: &str, name: &str, cond: &str| {
        let mut settings = BTreeMap::new();
        settings.insert("Action".into(), "Play text".into());
        settings.insert("Condition".into(), cond.into());
        settings.insert("Callout".into(), name.into());
        RoleItem {
            slot_label: slot.into(),
            summary: format!("{slot} · {name}"),
            settings,
            signature: format!("Play text|{cond}|{name}"),
        }
    };

    let make_model = |key: &str, items: Vec<RoleItem>| {
        let mut roles = BTreeMap::new();
        roles.insert(
            StandardRole::TelemetryAlarms,
            RoleExtraction::Present { items },
        );
        ModelForStandards {
            source_key: key.into(),
            name: key.into(),
            board: "X20 Pro AW".into(),
            profile: ModelStandardsProfile { roles },
        }
    };

    let std_def = StandardDefinition {
        id: "alarms".into(),
        name: "Alarms".into(),
        description: String::new(),
        builtin: false,
        roles: vec![StandardRole::TelemetryAlarms],
    };

    let a = item("SF1", "Low Rx", "L1");
    let b = item("SF2", "High Temp", "L2");
    let b_reordered = item("SF5", "High Temp", "L2");
    let a_reordered = item("SF9", "Low Rx", "L1");

    let reference = make_model("ref", vec![a.clone(), b.clone()]);
    let missing_second = make_model("missing-second", vec![a.clone()]);
    let swapped_both = make_model("swapped", vec![b_reordered, a_reordered]);
    let ref_single = make_model("ref-single", vec![a.clone()]);
    let extra_target = make_model("extra", vec![a, b]);

    let report = compare_standards(&reference, &[missing_second, swapped_both], &std_def);
    assert_eq!(
        report.targets[0].cells[&StandardRole::TelemetryAlarms].status,
        standards::CompareStatus::Different
    );
    assert_eq!(
        report.targets[1].cells[&StandardRole::TelemetryAlarms].status,
        standards::CompareStatus::Same
    );

    let report_extra = compare_standards(&ref_single, &[extra_target], &std_def);
    assert_eq!(
        report_extra.targets[0].cells[&StandardRole::TelemetryAlarms].status,
        standards::CompareStatus::Different
    );
}

#[test]
fn diagnostics_flags_mix_writing_outside_active_rf_channel_range() {
    let model = fixture("free-mix").load().unwrap();
    let mut bytes = model.to_bytes();
    // Shrink enabled RF module 0 channel range to CH1..CH2 (channels_count = 2)
    // and move mixes[0] destination channel to CH10 (index = 10), outside RF range.
    let rf_enabled = model.field("rf.modules[0].enabled").unwrap();
    bytes[rf_enabled.range.clone()].copy_from_slice(&[1]);
    let rf_count = model.field("rf.modules[0].channels_count").unwrap();
    bytes[rf_count.range.clone()].copy_from_slice(&[2]);
    let mix_ch = model
        .fields()
        .into_iter()
        .find(|f| f.path.starts_with("mixes[") && f.path.ends_with(".channels[0].index"))
        .unwrap();
    bytes[mix_ch.range.clone()].copy_from_slice(&[10]);
    let crc = ethos_model::crc16(&bytes[16..]);
    bytes[14..16].copy_from_slice(&crc.to_le_bytes());

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("outside-rf.bin");
    std::fs::write(&path, bytes).unwrap();
    let modified = ethos_model::Model::open(&path).unwrap();
    let report = diagnostics::analyze_model(&modified);
    assert!(report.findings.iter().any(|f| {
        f.confirmed
            && f.category == diagnostics::DiagnosticCategory::UnassignedOutput
            && f.title.contains("outside active RF channel range")
    }));
}
