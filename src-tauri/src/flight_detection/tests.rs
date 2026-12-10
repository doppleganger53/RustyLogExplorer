use std::fmt::Write;
use std::path::Path;

use chrono::{Duration, NaiveDate};

use super::{analyze_bytes, identity, infer_aircraft, MetricPolicy};

#[test]
fn decision_identity_matches_python_bytes_for_unicode_and_offsets() {
    let mut policy = MetricPolicy {
        auto_temperatures: false,
        exclude_sensors: vec!["ELE L temp(°F)".into()],
        ..MetricPolicy::default()
    };
    let get_id = |policy: &MetricPolicy| {
        identity::candidate_id(
            &"ab".repeat(32),
            "Straße Σ ☃ 🚁\u{7f}",
            "2026-08-01T14:01:00.250000+03:17",
            "2026-08-01T14:02:00.250000+03:17",
            policy,
            &["Current(A)", "Quote\"|Slash\\|Temp\u{b}"],
        )
        .unwrap()
    };
    // Pinned flight_logs.py uses hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).
    assert_eq!(
        get_id(&policy),
        "5b0d78cf0c9ef54ce80301ca7ad09cbcd53a05b01c75abcbf532cd3efb351c05"
    );
    policy.auto_servo_currents = false;
    assert_eq!(
        get_id(&policy),
        "5b0d78cf0c9ef54ce80301ca7ad09cbcd53a05b01c75abcbf532cd3efb351c05"
    );
}

#[test]
fn timestamped_stem_wins_over_first_folder_and_parent() {
    let root = Path::new("library");
    assert_eq!(
        infer_aircraft(&root.join("archive/Eagle_2026_07_04.log"), root),
        "Eagle"
    );
    assert_eq!(
        infer_aircraft(&root.join("Glider/Bench/radio.csv"), root),
        "Glider"
    );
    assert_eq!(infer_aircraft(&root.join("radio.csv"), root), "library");
}

fn fixture(
    active_windows: &[(i64, i64)],
    speed: Option<f64>,
    altitude_span: Option<f64>,
    incomplete: bool,
) -> String {
    let mut text = concat!(
        "Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);VFR 2.4G(%);Temp2(°C);",
        "ELE L curr(A);ELE L temp(°F);ESC curr(A);ESC temp(°F);Current(A);GPS speed(mph);GPS alt(m)\n"
    )
    .to_owned();
    let origin = NaiveDate::from_ymd_opt(2026, 8, 1)
        .unwrap()
        .and_hms_milli_opt(13, 0, 0, 250)
        .unwrap();
    for second in 0..400 {
        let stamp = origin + Duration::seconds(second);
        let active = active_windows
            .iter()
            .any(|&(first, last)| (first..=last).contains(&second));
        let phase = second % 20;
        let axis = if active { -500 + phase * 50 } else { 0 };
        let throttle = if active { 200 } else { -1024 };
        let rx = if active {
            if (40..=41).contains(&second) {
                4
            } else {
                80 + phase
            }
        } else {
            90
        };
        let link = if active { 70 + phase } else { 100 };
        let temperature = if active {
            if second == 55 {
                -1024
            } else {
                40 + phase
            }
        } else {
            500
        };
        let servo = if active { phase } else { 1000 };
        let current = if active { 10 + phase } else { 1000 };
        let speed = speed.map(|speed| speed.to_string()).unwrap_or_default();
        let altitude = altitude_span
            .map(|span| {
                (50.0
                    + if active {
                        phase as f64 * span / 19.0
                    } else {
                        0.0
                    })
                .to_string()
            })
            .unwrap_or_default();
        let time = stamp.format("%Y-%m-%dT%H:%M:%S%.3f+03:17");
        if incomplete && second == 25 {
            writeln!(text, "{time};broken").unwrap();
        } else {
            writeln!(
                text,
                "{time};{axis};{axis};{axis};{throttle};{rx};{link};{temperature};{servo};121;42;100;{current};{speed};{altitude}"
            )
            .unwrap();
        }
    }
    text
}

#[test]
fn text_log_uses_fractional_window_and_captures_only_in_flight_metrics() {
    let path = Path::new("Eagle-2026-08-01.log");
    let text = fixture(&[(30, 110)], None, Some(38.0), false);
    let policy = MetricPolicy {
        max_sensors: vec!["Current(A)".into(), "Current(A)".into(), "TEMP2(°C)".into()],
        exclude_sensors: vec!["Temp2(°C)".into()],
        ..MetricPolicy::default()
    };
    let analyzed = analyze_bytes(path, "Eagle", &policy, text.as_bytes()).unwrap();
    assert_eq!(analyzed.status, "flight");
    assert!(analyzed.archive_interval.is_none());
    assert_eq!(analyzed.candidates.len(), 1);
    let flight = &analyzed.candidates[0];
    assert_eq!(flight.confidence, "confirmed");
    assert_eq!(flight.start, "2026-08-01T13:00:30.250000+03:17");
    assert_eq!(flight.end, "2026-08-01T13:01:50.250000+03:17");
    assert_eq!((flight.start_seconds, flight.end_seconds), (30.0, 110.0));
    assert_eq!(flight.duration, "00:01:20");
    assert_eq!(flight.notes, "Rx VFR dropout");
    assert_eq!(flight.metrics["Minimum Rx VFR"], Some(4.0));
    assert_eq!(flight.metrics["Minimum 2.4GHz VFR"], Some(70.0));
    assert_eq!(flight.metrics["Maximum ELE L curr(A)"], Some(19.0));
    assert_eq!(flight.metrics["Maximum Current(A)"], Some(29.0));
    assert!(!flight.metrics.contains_key("Maximum Temp2(°C)"));
    assert!(!flight.metrics.contains_key("Maximum ESC curr(A)"));
    assert_eq!(
        flight.temperature_headers,
        ["Maximum ELE L temp(°F)", "Maximum ESC temp(°F)"]
    );
    assert_eq!(
        flight.maximum_headers,
        ["Maximum ELE L curr(A)", "Maximum Current(A)"]
    );

    let changed = MetricPolicy {
        max_sensors: vec!["Current(A)".into()],
        auto_servo_currents: false,
        ..policy
    };
    let second = analyze_bytes(Path::new("moved.log"), "EAGLE", &changed, text.as_bytes()).unwrap();
    let second = &second.candidates[0];
    assert_eq!(second.id, flight.id);
    assert_eq!(second.evidence, flight.evidence);
    assert!(!second.metrics.contains_key("Maximum ELE L curr(A)"));
}

#[test]
fn archive_requires_ground_evidence_and_complete_recording() {
    let analyze = |text: String| {
        analyze_bytes(
            Path::new("bench.csv"),
            "Eagle",
            &MetricPolicy::default(),
            text.as_bytes(),
        )
        .unwrap()
    };
    let ground = analyze(fixture(&[], Some(0.0), Some(0.0), false));
    assert_eq!(ground.status, "not-flight");
    assert!(ground.archive_interval.is_some());
    assert!(ground.rejected_segments.is_empty());

    let flat_segment = analyze(fixture(&[(30, 110)], Some(0.0), Some(0.0), false));
    assert_eq!(flat_segment.rejected_segments[0].classification, "ground");
    assert!(flat_segment.archive_interval.is_some());

    let missing = analyze(fixture(&[], None, None, false));
    assert!(missing.archive_interval.is_none());
    assert!(missing
        .detail
        .contains("does not establish ground activity"));
    let fast = analyze(fixture(&[], Some(30.0), None, false));
    assert!(fast.archive_interval.is_none());
    assert!(fast.detail.contains("sustained flight speed"));
    let incomplete = analyze(fixture(&[], Some(0.0), Some(0.0), true));
    assert!(incomplete.archive_interval.is_none());

    let ambiguous = analyze(fixture(&[(30, 110)], None, None, false));
    assert_eq!(ambiguous.rejected_segments[0].classification, "rejected");
    assert!(ambiguous.archive_interval.is_none());
}

#[test]
fn separate_activity_windows_keep_distinct_decisions() {
    let text = fixture(&[(20, 100), (230, 320)], None, Some(38.0), false);
    let analyzed = analyze_bytes(
        Path::new("eagle.csv"),
        "Eagle",
        &MetricPolicy::default(),
        text.as_bytes(),
    )
    .unwrap();
    assert_eq!(analyzed.candidates.len(), 2);
    assert_eq!(analyzed.candidates[0].start_seconds, 20.0);
    assert_eq!(analyzed.candidates[1].start_seconds, 230.0);
    assert_ne!(analyzed.candidates[0].id, analyzed.candidates[1].id);
}

#[test]
fn reopens_the_detected_source_rows_with_lossy_text_and_reserved_channel_names() {
    use crate::telemetry::{decode_text, AxisKind, Recording};

    let path = Path::new("Eagle-2026-08-01.log");
    let text = fixture(&[(30, 110)], Some(35.0), Some(38.0), false);
    let mut lines = text.lines();
    let mut bytes = format!(
        "\u{feff}Date;Time;{};RSSI;RSSI;RSSI.1;Bad",
        lines.next().unwrap()
    )
    .into_bytes();
    bytes.extend_from_slice(b"\xe9(V)\r\n");
    let origin = NaiveDate::from_ymd_opt(2026, 8, 1)
        .unwrap()
        .and_hms_milli_opt(13, 0, 0, 250)
        .unwrap();
    for (row, line) in lines.enumerate() {
        let split = if row == 0 {
            // The detector falls back to Timestamp. The viewer starts its split
            // timeline at the next row, one second after the detector's origin.
            ";;".to_owned()
        } else {
            let stamp = origin + Duration::seconds(row as i64);
            stamp.format("%Y%m%d;%H%M%S,250+0317;").to_string()
        };
        let duplicate = if row == 31 { "" } else { "51" };
        bytes.extend_from_slice(format!("{split}{line};81;{duplicate};21;10\r\n").as_bytes());
    }
    let policy = MetricPolicy {
        max_sensors: ["RSSI", "RSSI.1", "RSSI.2"].map(str::to_owned).to_vec(),
        ..MetricPolicy::default()
    };
    let analysis = analyze_bytes(path, "Eagle", &policy, &bytes).unwrap();
    let flight = &analysis.candidates[0];
    assert_eq!(
        &analysis.headers[17..],
        ["RSSI", "RSSI.2", "RSSI.1", "Bad�(V)"]
    );
    assert_eq!(flight.metrics["Maximum RSSI"], Some(81.0));
    assert_eq!(flight.metrics["Maximum RSSI.2"], Some(51.0));
    assert_eq!(flight.metrics["Maximum RSSI.1"], Some(21.0));
    assert_eq!((flight.start_seconds, flight.end_seconds), (30.0, 110.0));
    assert_eq!((flight.start_source_row, flight.end_source_row), (30, 110));
    assert_eq!(flight.start, "2026-08-01T13:00:30.250000+03:17");

    let log = Recording::parse(&decode_text(&bytes)).unwrap();
    let info = log.info("source", path.to_str().unwrap());
    assert_eq!(info.axis_kind, AxisKind::ElapsedSeconds);
    assert_eq!(info.sample_count, 400);
    let ids: Vec<_> = info
        .channels
        .iter()
        .filter(|channel| channel.label.starts_with("RSSI"))
        .map(|channel| (channel.id, channel.label.as_str()))
        .collect();
    assert_eq!(ids, [(17, "RSSI"), (18, "RSSI.2"), (19, "RSSI.1")]);
    let start = log.sample(flight.start_source_row, &[17, 18, 19]).unwrap();
    let next = log
        .sample(flight.start_source_row + 1, &[17, 18, 19])
        .unwrap();
    assert_eq!(start.source_row, 30);
    assert_eq!(start.x, 29.0);
    assert_eq!(start.timestamp.as_deref(), Some("20260801 130030,250+0317"));
    assert_eq!(start.values, [Some(81.0), Some(51.0), Some(21.0)]);
    assert_eq!(next.source_row, 31);
    assert_eq!(next.x, 30.0);
    assert_eq!(next.values, [Some(81.0), None, Some(21.0)]);
    assert_eq!(log.x[flight.end_source_row], 109.0);
}
