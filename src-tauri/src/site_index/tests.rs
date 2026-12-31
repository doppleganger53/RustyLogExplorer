use super::*;
use std::{
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("rusty-site-index-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn flight(latitude: f64) -> String {
    format!("Date,Time,GPS Lat,GPS Lon,VFR(%)\n2026-04-01,12:00:01,{latitude},-75,90\n2026-04-01,12:00:02,{latitude},-75,80\n")
}

#[test]
fn site_sensors_match_between_sparse_index_and_full_recording() {
    use std::fmt::Write;
    let mut controls = "Rudder,Elevator,Throttle,Aileron,Pot1,Pot2,Ext1,Ext2,Pot3,Slider left,Slider right,SA,SB,SC,SD,SE,SF,SG,SH,SI,SJ,LS1".to_owned();
    for i in 1..=64 {
        write!(controls, ",CH{i}").unwrap();
    }
    let values = "1,".repeat(controls.split(',').count());
    let mut text = format!(
        "Date,Time,TxBat(V),GPS Lat,GPS Lon,GPS Alt(m),SA,VFR(%),{controls},Servo(A),Servo(A)\n"
    );
    for i in 0..50 {
        let sparse = if i == 7 { "9" } else { "" };
        writeln!(
            text,
            "2026-04-01,12:00:{i:02},8,39,-75,31,4,83,{values}7,{sparse}"
        )
        .unwrap();
    }
    let expected = [
        "TxBat(V)",
        "GPS Alt(m)",
        "SA",
        "VFR(%)",
        "Servo(A)",
        "Servo(A).1",
    ];
    let sample = sample::text(&mut text.as_bytes(), false, false, &|| false).unwrap();
    assert_eq!(sample.channels, expected);
    // Raw GPS axes stay available for geometry, but aren't picker choices.
    let mut raw = expected.to_vec();
    raw.splice(1..1, ["GPS Lat", "GPS Lon"]);
    assert!(sample
        .data
        .channels
        .iter()
        .all(|(name, _)| raw.contains(&name.as_str())));
    let full = SiteData::parse(&text).unwrap();
    assert_eq!(
        full.channels
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>(),
        raw
    );
    assert_eq!(full.gps[7], Some([39.0, -75.0]));
    assert_eq!(full.gps_alt_m[7], Some(31.0));
    assert_eq!(full.channels[4].1[7], 4.0);
    assert_eq!(full.channels[7].1[7], 9.0);
}

#[test]
fn output_and_logic_switch_banks_do_not_require_a_stick_bank() {
    let bank = (1..=64)
        .map(|i| format!("CH{i}"))
        .collect::<Vec<_>>()
        .join(",");
    for controls in [&bank[..], &format!("LS1,{bank}"), "LS1,LS2,LS3"] {
        let values = ",1".repeat(controls.split(',').count());
        let text = format!(
            "Date,Time,TxBat(V),GPS Lat,GPS Lon,CH1,VFR(%),{controls},\n\
             2026-04-01,12:00:00,8,39,-75,22,79{values},\n\
             2026-04-01,12:00:01,8,39,-75,21,80{values},\n"
        );
        let sample = sample::text(&mut text.as_bytes(), false, false, &|| false).unwrap();
        assert_eq!(sample.channels, ["TxBat(V)", "CH1", "VFR(%)"]);
        let data = SiteData::parse(&text).unwrap();
        assert_eq!(data.channels.len(), 5);
        assert_eq!(data.channels[3], ("CH1".to_owned(), vec![22.0, 21.0]));
    }
}

#[test]
fn a_sensor_before_the_sticks_is_not_a_logical_switch_tail() {
    let text = "Time,GPS Lat,GPS Lon,VFR(%),LS1,Rudder,Elevator,Throttle,Aileron,SA,LS1\n12:00:00,39,-75,90,7,0,0,0,0,1,0\n";
    let sample = sample::text(&mut text.as_bytes(), false, false, &|| false).unwrap();
    assert_eq!(sample.channels, ["VFR(%)", "LS1"]);
    let data = SiteData::parse(text).unwrap();
    assert_eq!(
        data.channels.last().unwrap(),
        &("LS1".to_owned(), vec![7.0])
    );
}

#[test]
fn old_site_channels_are_rebuilt_without_losing_archived_membership() {
    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir_all(root.join("Falcon")).unwrap();
    let radio = flight(39.0)
        .replace("VFR(%)", "VFR(%),Rudder,Elevator,Throttle,Aileron,Pot1,SA")
        .replace(",90\n", ",90,0,0,1,1,0,1\n")
        .replace(",80\n", ",80,0,0,1,1,0,1\n");
    fs::write(root.join("Falcon/flight.csv"), radio).unwrap();
    fs::write(root.join("active.csv"), flight(41.0)).unwrap();
    let initial = scan(&root, &db, false, &|| false).unwrap();
    let old = initial
        .sites
        .iter()
        .find(|s| s.records[0].source_name == "flight.csv")
        .unwrap();
    save(&db, &root, old.id, "Field", "Keep notes").unwrap();
    let key = root_key(&root);
    let conn = store::open(&db).unwrap();
    conn.execute_batch(
        "CREATE TABLE library_aircraft(library TEXT,model TEXT,archived INTEGER);
         CREATE TABLE library_recordings(library TEXT,relative TEXT,membership INTEGER);
         UPDATE site_sources SET version=3, summary=json_set(summary,'$.channels',json_array('VFR(%)','Rudder','SA'));"
    ).unwrap();
    conn.execute(
        "INSERT INTO library_aircraft VALUES (?1,'Falcon',1)",
        [&key],
    )
    .unwrap();
    let refreshed = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!(
        (refreshed.scanned, refreshed.cached, refreshed.removed),
        (1, 0, 0)
    );
    assert_eq!(refreshed.sites[0].records[0].channels, ["VFR(%)"]);
    let cached = store::cached(&conn, &key).unwrap();
    assert_eq!(cached.len(), 2);
    assert!(cached
        .values()
        .all(|r| r.summary.channels.iter().all(|name| name == "VFR(%)")));
    conn.execute("DELETE FROM library_aircraft", []).unwrap();
    let restored = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!((restored.scanned, restored.cached), (1, 1));
    let site = restored.sites.iter().find(|s| s.id == old.id).unwrap();
    assert_eq!(site.origin, old.origin);
    assert_eq!((&*site.name, &*site.notes), ("Field", "Keep notes"));
    assert_eq!(site.records[0].channels, ["VFR(%)"]);
    let warm = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!((warm.scanned, warm.cached), (0, 2));
}

#[test]
fn archived_models_skip_zip_members_and_cached_tlm_model_names() {
    use std::io::Write;
    let fixture = Fixture::new();
    let root = fixture.0.join("library");
    let db = fixture.0.join("state.sqlite3");
    fs::create_dir_all(root.join("Backups")).unwrap();
    let connection = store::open(&db).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE library_aircraft(library TEXT,model TEXT,archived INTEGER);
         CREATE TABLE library_recordings(library TEXT,relative TEXT,membership INTEGER);",
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO library_aircraft VALUES (?1,'Falcon',1)",
            [root_key(&root)],
        )
        .unwrap();
    let mut archive = rawzip::ZipArchiveWriter::new(Vec::new());
    for name in ["Falcon/hide.csv", "Other/show.csv"] {
        let (mut entry, config) = archive.new_file(name).start().unwrap();
        let mut writer = config.wrap(&mut entry);
        writer.write_all(flight(39.0).as_bytes()).unwrap();
        let (_, descriptor) = writer.finish().unwrap();
        entry.finish(descriptor).unwrap();
    }
    fs::write(root.join("Backups/mixed.zip"), archive.finish().unwrap()).unwrap();
    fs::write(root.join("Falcon-2026-04-01.tlm"), b"must be skipped").unwrap();
    let mut tlm = vec![0xff; 4];
    let mut header = [0; 32];
    header[0] = 0x12;
    header[6..12].copy_from_slice(b"Falcon");
    tlm.extend(header);
    let mut fix = [0; 16];
    fix[0] = 0x26;
    fix[4..8].copy_from_slice(&390_000_000i32.to_be_bytes());
    fix[8..12].copy_from_slice(&(-750_000_000i32).to_be_bytes());
    fix[15] = 8;
    let mut signal = [0; 16];
    signal[0] = 0x7e;
    signal[9] = 85;
    for (tick, frame) in [(0u32, fix), (1, signal), (2, fix), (3, signal)] {
        tlm.extend(tick.to_le_bytes());
        tlm.extend(frame);
    }
    let opaque = root.join("opaque.tlm");
    fs::write(&opaque, tlm).unwrap();
    let snapshot = scan(&root, &db, true, &|| false).unwrap();
    assert_eq!(
        snapshot.scanned, 2,
        "only the active ZIP member and unknown TLM were read"
    );
    assert_eq!(snapshot.sites.len(), 1);
    assert_eq!(snapshot.sites[0].records.len(), 1);
    assert_eq!(snapshot.sites[0].records[0].source_name, "show.csv");
    fs::write(&opaque, b"external change").unwrap();
    // A pre-filter cache still identifies this archived aircraft. Never
    // reopen its opaque payload to rebuild the active sensor lists.
    connection
        .execute(
            "UPDATE site_sources SET version=3 WHERE source_key='opaque.tlm'",
            [],
        )
        .unwrap();
    let warm = scan(&root, &db, true, &|| false).unwrap();
    assert_eq!((warm.scanned, warm.cached), (0, 1));
    assert_eq!(warm.status_counts, BTreeMap::from([("ok", 1)]));
}

#[test]
fn recording_site_matches_indexed_path_in_its_library() {
    let fixture = Fixture::new();
    let root = fixture.0.join("library");
    let db = fixture.0.join("state.sqlite3");
    let first = root.join("First").join("flight.csv");
    let second = root.join("Second").join("flight.csv");
    let outside = fixture
        .0
        .join("library-other")
        .join("First")
        .join("flight.csv");
    for (path, latitude) in [(&first, 39.0), (&second, 41.0), (&outside, 39.0)] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, flight(latitude)).unwrap();
    }
    let excluded = root.join("no-gps.csv");
    fs::write(&excluded, "Time,Voltage(V)\n12:00:01,12\n").unwrap();

    let snapshot = scan(&root, &db, false, &|| false).unwrap();
    let first_id = recording_site(&snapshot, &root, &first).unwrap();
    let second_id = recording_site(&snapshot, &root, &second).unwrap();
    assert_ne!(first_id, second_id);
    assert_eq!(recording_site(&snapshot, &root, &outside), None);
    assert_eq!(recording_site(&snapshot, &root, &excluded), None);
    assert_eq!(
        recording_site(
            &snapshot,
            &root,
            &root
                .join("Second")
                .join("..")
                .join("First")
                .join("flight.csv")
        ),
        Some(first_id)
    );
    #[cfg(windows)]
    assert_eq!(
        recording_site(&snapshot, &root, &root.join("FIRST").join("FLIGHT.CSV")),
        Some(first_id)
    );

    fs::remove_file(&first).unwrap();
    let refreshed = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!(recording_site(&refreshed, &root, &first), None);
    assert_eq!(recording_site(&refreshed, &root, &second), Some(second_id));
}

#[test]
fn combined_heatmap_groups_indexed_channels_across_recordings() {
    use crate::site_aggregate::{combined, CombinedQuery};

    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir(&root).unwrap();
    fs::write(
        root.join("overlap.csv"),
        "Date,Time,GPS Lat,GPS Lon,Servo Current(A),Servo Current(A).2,Aux.1\n\
         2026-04-01,12:00:01,39,-75,10,30,11\n\
         2026-04-01,12:00:02,39,-75,20,40,12\n",
    )
    .unwrap();
    fs::write(
        root.join("suffix-only.csv"),
        "Date,Time,GPS Lat,GPS Lon,Servo Current(A).12\n\
         2026-04-02,12:00:01,39,-75,60\n\
         2026-04-02,12:00:02,39,-75,80\n",
    )
    .unwrap();
    fs::write(root.join("unrelated.csv"), flight(39.0)).unwrap();

    let snapshot = scan(&root, &db, false, &|| false).unwrap();
    let site = &snapshot.sites[0];
    assert_eq!(
        site.combined_channel("Servo Current(A).2"),
        "Servo Current(A)"
    );
    assert_eq!(
        site.combined_channel("Servo Current(A).12"),
        "Servo Current(A)"
    );
    assert_eq!(site.combined_channel("Aux.1"), "Aux.1");
    let mut query = CombinedQuery {
        date_from: "2026-04-01".into(),
        date_to: "2026-04-02".into(),
        channel: "Servo Current(A)".into(),
        edge: 5,
        reference: None,
        mode: None,
        bounds: None,
        height_source: None,
    };
    let all = combined(site, &query, &|| false).unwrap();
    assert_eq!(all["logs_considered"], 3);
    assert_eq!(all["logs_used"], 2);
    assert_eq!(all["cells"][0]["flight_count"], 2);
    assert_eq!(all["cells"][0]["sample_count"], 4);
    assert_eq!(all["cells"][0]["value"], 47.5);
    query.date_from = "2026-04-02".into();
    let suffix_only = combined(site, &query, &|| false).unwrap();
    assert_eq!(suffix_only["logs_used"], 1);
    assert_eq!(suffix_only["cells"][0]["value"], 70.0);

    query.date_from.clear();
    query.reference = Some("Aux.1".into());
    query.mode = Some("difference".into());
    fs::remove_file(root.join("unrelated.csv")).unwrap();
    let referenced = combined(site, &query, &|| false).unwrap();
    assert_eq!(referenced["logs_used"], 1);
    assert_eq!(referenced["missing_channel_count"], 1);
    assert_eq!(referenced["missing_reference_count"], 1);
    assert_eq!(referenced["error_count"], 0);

    // An eligible source must still load before a missing reference is counted.
    fs::remove_file(root.join("suffix-only.csv")).unwrap();
    let changed = combined(site, &query, &|| false).unwrap();
    assert_eq!(changed["logs_used"], 1);
    assert_eq!(changed["missing_channel_count"], 1);
    assert_eq!(changed["missing_reference_count"], 0);
    assert_eq!(changed["error_count"], 1);
}

#[test]
fn undated_zip_member_uses_the_central_dos_calendar() {
    use std::io::Write;

    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir(&root).unwrap();
    let mut archive = rawzip::ZipArchiveWriter::new(Vec::new());
    let (mut entry, config) = archive
        .new_file("undated.log")
        .last_modified(rawzip::time::UtcDateTime::from_components(2025, 5, 13, 0, 1, 0, 0).unwrap())
        .start()
        .unwrap();
    let mut writer = config.wrap(&mut entry);
    writer
        .write_all(b"Time,GPS Lat,GPS Lon,VFR(%),SA,SB,SC,SD,SE,SF,SG,SH,LS1\n12:00:01,39,-75,90,0,0,0,0,0,0,0,0,1\n12:00:02,39,-75,80,1,0,0,0,0,0,0,0,0\n")
        .unwrap();
    let (_, descriptor) = writer.finish().unwrap();
    entry.finish(descriptor).unwrap();
    let mut bytes = archive.finish().unwrap();
    let central = bytes
        .windows(4)
        .position(|prefix| prefix == b"PK\x01\x02")
        .unwrap();
    let packed_date = |day: u16| (((2025 - 1980) << 9) | (5 << 5) | day).to_le_bytes();
    bytes[12..14].copy_from_slice(&packed_date(11));
    bytes[central + 14..central + 16].copy_from_slice(&packed_date(12));
    fs::write(root.join("archive.zip"), bytes).unwrap();

    let snapshot = scan(&root, &db, false, &|| false).unwrap();
    let record = &snapshot.sites[0].records[0];
    assert_eq!(record.date, "2025-05-12");
    assert!(record.inferred);
    assert_eq!(record.date_source, "mtime");
    assert_eq!(record.member_ordinal, Some(0));
    assert_eq!(record.channels, ["VFR(%)"]);
    let data = load_recording(record).unwrap();
    assert_eq!(data.gps.len(), 2);
    assert_eq!(data.channels.len(), 3);
    assert_eq!(data.channels[2], ("VFR(%)".to_owned(), vec![90.0, 80.0]));
}

#[test]
fn independent_logs_and_duplicates_keep_the_same_order_on_reopen() {
    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir(&root).unwrap();
    let log = flight(39.0);
    for (name, extra) in [("a.csv", 1), ("b.log", 0), ("c.csv", 2), ("d.csv", 0)] {
        fs::write(root.join(name), format!("{log}{}", "\n".repeat(extra))).unwrap();
    }
    let fresh = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!((fresh.scanned, fresh.cached), (4, 0));
    assert_eq!(fresh.status_counts["duplicate"], 1);
    assert_eq!(
        fresh.sites[0]
            .records
            .iter()
            .map(|r| r.key.as_str())
            .collect::<Vec<_>>(),
        ["a.csv", "b.log", "c.csv"]
    );
    let warm = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!((warm.scanned, warm.cached), (0, 4));
    assert_eq!(
        serde_json::to_value(fresh.sites).unwrap(),
        serde_json::to_value(warm.sites).unwrap()
    );
}

#[test]
fn refresh_promotes_duplicates_and_retains_the_saved_site() {
    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir(&root).unwrap();
    let archive = root.join("non-flight telemetry");
    fs::create_dir(&archive).unwrap();
    fs::write(archive.join("skip.csv"), flight(40.0)).unwrap();
    let primary = root.join("a.csv");
    let duplicate = root.join("b.log");
    let broken = root.join("broken.zip");
    fs::write(&primary, flight(39.0)).unwrap();
    fs::write(&duplicate, flight(39.0)).unwrap();
    fs::write(&broken, b"not a ZIP archive").unwrap();

    let first = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!((first.scanned, first.cached, first.removed), (3, 0, 0));
    assert_eq!(
        first.status_counts,
        BTreeMap::from([("duplicate", 1), ("io_error", 1), ("ok", 1)])
    );
    let site = &first.sites[0];
    assert_eq!(site.records[0].key, "a.csv");
    save(&db, &root, site.id, "Field", "First line\nSecond line").unwrap();

    let warm = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!((warm.scanned, warm.cached, warm.removed), (0, 3, 0));
    let retried = scan(&root, &db, true, &|| false).unwrap();
    assert_eq!((retried.scanned, retried.cached), (1, 2));
    fs::remove_file(&primary).unwrap();
    fs::write(root.join("new.csv"), flight(39.0005)).unwrap();
    let changed = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!(
        (changed.scanned, changed.cached, changed.removed),
        (2, 1, 1)
    );
    assert_eq!(changed.sites.len(), 1);
    let updated = &changed.sites[0];
    assert_eq!(updated.id, site.id);
    assert_eq!(updated.origin, site.origin);
    assert!((updated.center[0] - site.center[0]).abs() > 1e-4);
    assert_eq!(
        (&*updated.name, &*updated.notes),
        ("Field", "First line\nSecond line")
    );
    assert_eq!(updated.records[0].key, "b.log");
    assert_eq!(load_recording(&updated.records[0]).unwrap().gps.len(), 2);

    fs::write(&duplicate, flight(39.0007)).unwrap();
    assert_eq!(
        load_recording(&updated.records[0]).err().as_deref(),
        Some("changed_since_index")
    );
}

#[test]
fn archive_change_during_scan_prevents_stale_publication() {
    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir_all(root.join("Falcon")).unwrap();
    fs::write(root.join("Falcon/one.csv"), flight(39.0)).unwrap();
    let other = store::open(&db).unwrap();
    other
        .execute_batch(
            "CREATE TABLE library_aircraft(library TEXT,model TEXT,archived INTEGER);
         CREATE TABLE library_recordings(library TEXT,relative TEXT,membership INTEGER);",
        )
        .unwrap();
    // The cold scan must abort before reading the source. The warm scan
    // reads no payloads, so the final transaction must catch it instead.
    for cached in 0..=1 {
        if cached == 1 {
            other.execute("DELETE FROM library_aircraft", []).unwrap();
            assert_eq!(scan(&root, &db, false, &|| false).unwrap().scanned, 1);
        }
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let result = scan(&root, &db, false, &|| {
            if calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 1 {
                store::open(&db)
                    .unwrap()
                    .execute(
                        "INSERT INTO library_aircraft VALUES (?1,'Falcon',1)",
                        [root_key(&root)],
                    )
                    .unwrap();
            }
            false
        });
        assert_eq!(result.err().as_deref(), Some(STALE_ARCHIVE));
        assert_eq!(
            store::cached(&other, &root_key(&root)).unwrap().len(),
            cached
        );
        assert!(scan(&root, &db, false, &|| false).unwrap().sites.is_empty());
    }
}

#[test]
fn canceled_publication_rolls_back_buffers_memberships_and_sites() {
    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("a.csv"), flight(39.0)).unwrap();
    let initial = scan(&root, &db, false, &|| false).unwrap();
    let mut connection = store::open(&db).unwrap();
    let aborted = store::publish(
        &mut connection,
        &root_key(&root),
        &[],
        Vec::new(),
        &HashSet::new(),
        |_| Err(Failure::Cancelled.message()),
    );
    assert!(aborted.is_err());
    let current = scan(&root, &db, false, &|| false).unwrap();
    assert_eq!(
        (current.scanned, current.cached, current.removed),
        (0, 1, 0)
    );
    assert_eq!(initial.sites[0].id, current.sites[0].id);
}

#[test]
fn hinted_log_indexes_late_fixes_and_between_sample_channels() {
    use std::fmt::Write;
    let mut text = "Date,Time,GPS Lat,GPS Lon,VFR(%)\n".to_owned();
    for index in 0..500 {
        let (lat, lon) = if matches!(index, 401 | 421 | 441) {
            ("39", "-75")
        } else if index < 400 {
            ("0", "-75")
        } else {
            ("", "")
        };
        let reading = if index == 199 { "90" } else { "" };
        writeln!(
            text,
            "2026-04-01,12:{:02}:{:02},{lat},{lon},{reading}",
            index / 60,
            index % 60
        )
        .unwrap();
    }
    let sample = sample::text(&mut text.as_bytes(), false, false, &|| false).unwrap();
    assert_eq!(sample.channels, ["VFR(%)"]);
    assert_eq!(sample.data.date.as_deref(), Some("2026-04-01"));
    assert!((sample::center(&sample.data).unwrap()[0] - 39.0).abs() < 1e-9);
}

#[test]
fn unhinted_probe_that_finds_packed_gps_resamples_the_full_recording() {
    use std::fmt::Write;
    let fixture = Fixture::new();
    let db = fixture.0.join("state.sqlite3");
    let root = fixture.0.join("library");
    fs::create_dir(&root).unwrap();
    let mut text = "Date,Time,Track,VFR(%),Late sensor(V)\n".to_owned();
    for index in 0..400 {
        let lat = if index < 200 { 39.0 } else { 39.005 };
        let reading = if index == 299 { "16.7" } else { "" };
        writeln!(
            text,
            "2026-04-01,12:{:02}:{:02},\"{lat},-75\",90,{reading}",
            index / 60,
            index % 60
        )
        .unwrap();
    }
    fs::write(root.join("a.csv"), text).unwrap();
    let snapshot = scan(&root, &db, false, &|| false).unwrap();
    let site = &snapshot.sites[0];
    assert!((site.center[0] - 39.0025).abs() < 1e-7);
    assert_eq!(site.records[0].channels, ["VFR(%)", "Late sensor(V)"]);
}
