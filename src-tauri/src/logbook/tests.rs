use super::*;

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "rusty-logbook-test-{}-{}",
            std::process::id(),
            NEXT_TEMP_FILE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn book(&self) -> PathBuf {
        self.0.join("Falcon-flight-log.md")
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const PREFIX: &str = "\u{feff}# Falcon Flight Log\r\n\r\nPilot introduction.\r\n\r\n";
const HEADER: &str = "| Flight number | Date/time | Flight duration | Minimum RxVFR | Maximum Temp2(°C) | Notes |\r\n|---:|---|---:|---:|---:|---|\r\n";
const ROW: &str = "| 7 | 2026-07-03 09:01:00 | 00:02:00 | 80 | 59 | Original pilot \\| note |\r\n";
const SUFFIX_PROSE: &str = "\r\n## Pilot text\r\n\r\nBefore the next flight, check the wheel.\r\n";

fn initial() -> String {
    format!("{PREFIX}{HEADER}{ROW}{SUFFIX_PROSE}")
}

#[test]
fn filtered_export_preserves_numbers_and_cannot_replace_telemetry() {
    let workspace = Workspace::new();
    let target = workspace.0.join("history.csv");
    let records = vec![
        vec!["Temperature (°C)".into(), "Pilot notes".into()],
        vec!["-12.3456789123".into(), " =SUM(1,2)".into()],
    ];
    assert!(export_history(&workspace.book(), records.clone()).is_err());
    assert!(export_history(&target, vec![vec!["Sensor".into()], vec![]]).is_err());
    assert!(!target.exists());
    export_history(&target, records.clone()).unwrap();
    let before = fs::read(&target).unwrap();
    assert_eq!(
        String::from_utf8(before.clone()).unwrap(),
        "\u{feff}Temperature (°C),Pilot notes\r\n-12.3456789123,\"' =SUM(1,2)\"\r\n"
    );
    assert!(export_history(&target, records).is_err());
    assert_eq!(fs::read(&target).unwrap(), before);
}

fn candidate(day: u32, name: &str) -> Candidate {
    Candidate {
        id: name.into(),
        path: PathBuf::from(format!("{name}.csv")),
        aircraft: "fALCON".into(),
        start: format!("2026-07-{day:02}T09:01:00"),
        end: format!("2026-07-{day:02}T09:03:00"),
        start_seconds: 60.0,
        end_seconds: 180.0,
        start_source_row: 60,
        end_source_row: 180,
        display_start: format!("2026-07-{day:02} 09:01:00"),
        duration: "00:02:00".into(),
        confidence: "confirmed".into(),
        evidence: "synthetic".into(),
        notes: String::new(),
        metrics: [
            ("Minimum Rx VFR".into(), Some(79.0)),
            ("Maximum Temp2(°C)".into(), Some(59.0)),
        ]
        .into(),
        temperature_headers: vec!["Maximum Temp2(°C)".into()],
        maximum_headers: Vec::new(),
    }
}

#[test]
fn append_keeps_prose_crlf_alias_escapes_and_numbering() {
    let workspace = Workspace::new();
    let book = workspace.book();
    fs::write(&book, initial()).unwrap();
    let late = candidate(1, "late");
    let existing = candidate(3, "existing");
    let mut new = candidate(4, "new");
    new.notes = "New, pilot | note".into();
    let duplicate = candidate(4, "z-duplicate");

    let plan = plan(
        &workspace.0,
        "falcon",
        &[&duplicate, &late, &new, &existing],
        false,
    )
    .unwrap();
    assert_eq!(plan.summary.duplicates, 2);
    assert_eq!(plan.summary.added, 1);
    assert_eq!(plan.summary.late[0].source, late.path);
    assert_eq!(plan.summary.headers[3], "Minimum RxVFR");
    assert!(plan.summary.schema_changes.added.is_empty());
    assert_eq!(fs::read_to_string(&book).unwrap(), initial());
    assert!(apply(&plan, false).unwrap());

    let expected_appended =
        "| 8 | 2026-07-04 09:01:00 | 00:02:00 | 79 | 59 | New, pilot \\| note |\r\n";
    assert_eq!(
        fs::read_to_string(&book).unwrap(),
        format!("{PREFIX}{HEADER}{ROW}{expected_appended}{SUFFIX_PROSE}")
    );
    let document = read(&workspace.0, "FALCON").unwrap();
    assert_eq!(document.rows[0][5], "Original pilot | note");
    assert_eq!(
        document.intervals()[0].1.format(DATE_FORMAT).to_string(),
        "2026-07-03 09:03:00"
    );
    assert!(apply(&plan, false).unwrap_err().contains("changed"));
    let repeated = super::plan(&workspace.0, "Falcon", &[&new], false).unwrap();
    assert_eq!(repeated.summary.duplicates, 1);
    assert!(!apply(&repeated, false).unwrap());
}

#[test]
fn append_rebuild_and_csv_keep_precise_measurements_and_untouched_history() {
    let workspace = Workspace::new();
    let previous = initial().replace("| 59 |", "| 58.1234567800 |");
    fs::write(workspace.book(), &previous).unwrap();
    let mut next = candidate(4, "new");
    next.metrics
        .insert("Maximum Temp2(°C)".into(), Some(59.12345678901234));
    next.metrics
        .insert("Minimum Rx VFR".into(), Some(78.99999999998));

    for rebuild in [false, true] {
        let proposal = plan_with_history(
            &workspace.0,
            "Falcon",
            &[&next],
            rebuild,
            Some(&ArchivedFlights::new()),
        )
        .unwrap();
        assert!(apply(&proposal, rebuild).unwrap());
        let saved = fs::read_to_string(workspace.book()).unwrap();
        let book = read(&workspace.0, "Falcon").unwrap();
        // Rebuild can reorder the legacy RxVFR column.
        let temp = book
            .headers
            .iter()
            .position(|key| key == "Maximum Temp2(°C)")
            .unwrap();
        let vfr = book
            .headers
            .iter()
            .position(|key| key.ends_with("VFR"))
            .unwrap();
        assert_eq!(book.rows[1][vfr], "78.99999999998");
        assert_eq!(book.rows[1][temp], "59.12345678901234");
        assert_eq!(book.rows[0][temp], "58.1234567800");
        let csv = workspace.0.join(format!("{rebuild}.csv"));
        export_csv(&workspace.0, "Falcon", &csv).unwrap();
        let mut exported = csv::Reader::from_path(csv).unwrap();
        assert_eq!(
            exported.headers().unwrap().iter().collect::<Vec<_>>(),
            book.headers
        );
        let rows = exported
            .records()
            .map(|record| {
                record
                    .unwrap()
                    .iter()
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        assert_eq!(rows, book.rows);
        assert_eq!(fs::read_to_string(workspace.book()).unwrap(), saved);
    }
}

#[test]
fn mixed_history_survives_rebuild_in_order_with_old_columns_and_escaped_notes() {
    let workspace = Workspace::new();
    fs::write(workspace.book(), initial()).unwrap();
    let mut first = candidate(1, "earlier");
    first.metrics.remove("Maximum Temp2(°C)");
    first.temperature_headers.clear();
    let mut last = candidate(4, "later");
    last.metrics.remove("Maximum Temp2(°C)");
    last.temperature_headers.clear();
    last.metrics.insert("Maximum Current(A)".into(), Some(24.0));
    last.maximum_headers.push("Maximum Current(A)".into());
    let history = ArchivedFlights::new();
    let proposal = plan_with_history(
        &workspace.0,
        "Falcon",
        &[&last, &first],
        true,
        Some(&history),
    )
    .unwrap();
    assert_eq!(proposal.summary.protected_history, 1);
    assert_eq!(proposal.summary.retained, 1);
    assert_eq!(proposal.summary.added, 2);
    assert!(proposal.summary.removed.is_empty());
    assert!(proposal.summary.unmatched_notes.is_empty());
    assert!(apply(&proposal, false).is_err());
    assert_eq!(fs::read_to_string(workspace.book()).unwrap(), initial());
    assert!(apply(&proposal, true).unwrap());
    let book = read(&workspace.0, "Falcon").unwrap();
    let column = |name| book.headers.iter().position(|s| s == name).unwrap();
    let start = column("Date/time");
    assert_eq!(book.rows[0][start], first.display_start);
    assert_eq!(book.rows[1][start], "2026-07-03 09:01:00");
    assert_eq!(book.rows[2][start], last.display_start);
    assert_eq!(book.rows[1][column("Maximum Temp2(°C)")], "59");
    assert_eq!(book.rows[1][column("Minimum Rx VFR")], "80");
    assert_eq!(book.rows[1][column("Maximum Current(A)")], "");
    assert_eq!(book.rows[1][column("Notes")], "Original pilot | note");
    assert_eq!(book.rows[2][column("Maximum Current(A)")], "24");
    let saved = fs::read_to_string(workspace.book()).unwrap();
    assert!(saved.contains("Original pilot \\| note"));
    assert!(saved.starts_with(PREFIX) && saved.ends_with(SUFFIX_PROSE));
    let repeated = plan_with_history(
        &workspace.0,
        "Falcon",
        &[&first, &last],
        true,
        Some(&history),
    )
    .unwrap();
    assert!(!repeated.has_changes());
}

#[test]
fn archived_row_wins_over_an_active_duplicate_with_the_same_start_and_duration() {
    let workspace = Workspace::new();
    fs::write(workspace.book(), initial()).unwrap();
    let duplicate = candidate(3, "another file");
    let keys =
        ArchivedFlights::from([(duplicate.display_start.clone(), duplicate.duration.clone())]);
    let proposal =
        plan_with_history(&workspace.0, "Falcon", &[&duplicate], true, Some(&keys)).unwrap();
    assert_eq!(proposal.summary.protected_history, 1);
    assert_eq!(proposal.summary.rows.len(), 1);
    assert!(proposal.summary.rows[0].iter().any(|value| value == "80"));
}

#[test]
fn verified_note_edit_replaces_only_one_cell_and_exports_exact_csv() {
    let workspace = Workspace::new();
    let book = workspace.book();
    fs::write(&book, initial()).unwrap();
    let original = read(&workspace.0, "Falcon").unwrap();
    let note = "Pilot checked \"roll\", trim | smooth";
    let updated = save_notes(&workspace.0, "Falcon", 7, note, &original.digest).unwrap();
    assert_eq!(updated.rows[0][5], note);
    let expected = initial().replace(
        "Original pilot \\| note",
        "Pilot checked \"roll\", trim \\| smooth",
    );
    assert_eq!(fs::read_to_string(&book).unwrap(), expected);
    assert!(
        save_notes(&workspace.0, "Falcon", 7, "stale", &original.digest)
            .unwrap_err()
            .contains("changed")
    );
    assert!(save_notes(&workspace.0, "Falcon", 999, "missing", &updated.digest).is_err());
    assert!(export_csv(&workspace.0, "Falcon", &book).is_err());

    let csv = workspace.0.join("Falcon.csv");
    export_csv(&workspace.0, "Falcon", &csv).unwrap();
    let contents = fs::read(&csv).unwrap();
    assert!(contents.starts_with(&[0xef, 0xbb, 0xbf]));
    assert_eq!(
        std::str::from_utf8(&contents[3..]).unwrap(),
        concat!(
        "Flight number,Date/time,Flight duration,Minimum RxVFR,Maximum Temp2(°C),Notes\r\n",
        "7,2026-07-03 09:01:00,00:02:00,80,59,\"Pilot checked \"\"roll\"\", trim | smooth\"\r\n"
    )
    );
    assert_eq!(fs::read_to_string(&book).unwrap(), expected);
}

#[test]
fn schema_review_gates_rebuild_and_reports_unmatched_notes() {
    let workspace = Workspace::new();
    fs::write(workspace.book(), initial()).unwrap();

    let mut other = candidate(18, "extra");
    other
        .metrics
        .insert("Maximum ELE L curr(A)".into(), Some(2.25));
    other.maximum_headers.push("Maximum ELE L curr(A)".into());
    let err = plan(&workspace.0, "Falcon", &[&other], false).unwrap_err();
    assert!(err.ends_with(": ELE L curr(A)"), "{err}");
    assert!(plan(&workspace.0, "Falcon", &[], true).is_err());

    let only_new = plan(&workspace.0, "Falcon", &[&other], true).unwrap();
    assert_eq!(only_new.summary.removed[0].datetime, "2026-07-03 09:01:00");
    assert_eq!(
        only_new.summary.unmatched_notes[0].notes,
        "Original pilot | note"
    );
    assert!(apply(&only_new, false).is_err());
    assert_eq!(fs::read_to_string(workspace.book()).unwrap(), initial());

    let mut existing = candidate(3, "existing");
    existing.notes = "Original pilot | note; Rx VFR dropout".into();
    let reviewed = plan(&workspace.0, "Falcon", &[&other, &existing], true).unwrap();
    assert!(reviewed.summary.unmatched_notes.is_empty());
    assert!(reviewed
        .summary
        .schema_changes
        .added
        .contains(&"Maximum ELE L curr(A)".to_owned()));
    assert!(apply(&reviewed, true).unwrap());
    let changed = fs::read_to_string(workspace.book()).unwrap();
    assert!(changed.starts_with(PREFIX));
    assert!(changed.ends_with(SUFFIX_PROSE));
    assert!(changed.contains("Original pilot \\| note; Rx VFR dropout"));
}

#[test]
fn blocks_overwrites_of_stale_new_plans_malformed_tables_and_slug_collisions() {
    let workspace = Workspace::new();
    let flight = candidate(4, "flight");
    let create = plan(&workspace.0, "Falcon", &[&flight], false).unwrap();
    assert!(create.summary.created);
    fs::write(
        workspace.book(),
        b"# Another aircraft Flight Log\r\ninvalid",
    )
    .unwrap();
    assert!(apply(&create, false).unwrap_err().contains("changed"));
    assert!(plan(&workspace.0, "Falcon", &[&flight], true)
        .unwrap_err()
        .contains("already belongs"));
    fs::write(workspace.book(), initial().replace("00:02:00", "00:61:00")).unwrap();
    assert!(plan(&workspace.0, "Falcon", &[&flight], true)
        .unwrap_err()
        .contains("invalid flight duration"));
    assert!(read(&workspace.0, "Falcon").is_err());
    assert_eq!(fs::read_dir(&workspace.0).unwrap().count(), 1);
}

#[test]
fn saves_metric_overrides_with_inheritance_stale_guard_and_unknown_fields() {
    let workspace = Workspace::new();
    let path = workspace.0.join(".flight-log-settings.json");
    fs::write(
        &path,
        br#"{
        "defaults": {"auto_vfr": false, "max_sensors": ["Current(A)", "RPM"]},
        "planes": {"Falcon": {"exclude_sensors": ["  CURRENT(A) "], "unknown_aircraft_flag": true},
                   "Quill": {"auto_temperatures": false}},
        "column_orders": {"Falcon": ["Notes", "Flight number"]},
        "unknown_section": {"sample": 1}
    }"#,
    )
    .unwrap();
    let old = load_settings(&workspace.0, "FALCON").unwrap();
    assert_eq!(old.policy.max_sensors, ["RPM"]);
    assert!(!old.policy.auto_vfr);
    let changed = save_settings(
        &workspace.0,
        "falcon",
        &Overrides {
            auto_vfr: Some(true),
            ..Overrides::default()
        },
        old.digest.as_deref(),
    )
    .unwrap();
    assert!(changed.policy.auto_vfr);
    assert_eq!(changed.policy.max_sensors, ["Current(A)", "RPM"]);
    assert!(save_settings(
        &workspace.0,
        "Falcon",
        &old.overrides,
        old.digest.as_deref()
    )
    .is_err());
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(json["planes"]["Falcon"]["unknown_aircraft_flag"], true);
    assert_eq!(json["planes"]["Quill"]["auto_temperatures"], false);
    assert_eq!(json["unknown_section"]["sample"], 1);
    assert_eq!(json["column_orders"]["Falcon"][0], "Notes");
}

#[test]
fn reads_and_saves_default_telemetry_settings_without_an_aircraft() {
    let workspace = Workspace::new();
    let before = load_settings(&workspace.0, "").unwrap();
    assert!(before.policy.auto_vfr);
    let payload = serde_json::to_value(&before).unwrap();
    for key in [
        "maxSensors",
        "excludeSensors",
        "autoVfr",
        "autoTemperatures",
        "autoServoCurrents",
    ] {
        assert_eq!(
            payload["overrides"].get(key),
            Some(&serde_json::Value::Null)
        );
    }
    let after = save_settings(
        &workspace.0,
        "",
        &Overrides {
            auto_vfr: Some(false),
            max_sensors: Some(vec!["RPM".into()]),
            ..Overrides::default()
        },
        before.digest.as_deref(),
    )
    .unwrap();
    let inherited = load_settings(&workspace.0, "Falcon").unwrap();
    assert!(!after.policy.auto_vfr);
    assert_eq!(inherited.policy, after.policy);
    assert!(load_settings(&workspace.0, " ").is_err());
}
