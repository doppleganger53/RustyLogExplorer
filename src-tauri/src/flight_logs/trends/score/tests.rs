use super::*;
use crate::telemetry::Recording;

#[test]
fn identifies_motor_rpm_and_voltage_sources_without_treating_switches_as_rpm() {
    for header in ["AES RPM 1(r/m)", "ESC RPM(r/m)", "RPM Adv.(r/m)"] {
        assert_eq!(classify(header).unwrap().metric, Metric::Rpm);
    }
    for header in ["LiPo 12(V)", "1 cell(V)", "bat2-1cell(V)"] {
        assert_eq!(classify(header).unwrap().metric, Metric::CellVoltage);
    }
    assert_eq!(
        classify("ESC voltage(V)").unwrap().metric,
        Metric::PackVoltage
    );
    for header in ["S.P current(A)", "RPM VOICE", "RPM SHORT(r/m)"] {
        assert!(classify(header).is_none());
    }
}

fn flight(id: usize, headers: &str, values: &str) -> Flight {
    let text = format!("Time;{headers}\n00:00:00;{values}\n00:02:00;{values}\n");
    let interval = Recording::parse_sensors(&text).unwrap().whole_interval();
    Flight {
        id: id.to_string(),
        aircraft: "Trainer".into(),
        start_source_row: interval.timing.start_source_row,
        end_source_row: interval.timing.end_source_row,
        interval: Some(interval),
        ..Flight::default()
    }
}

fn servo(values: &[f64]) -> Fleet {
    Fleet {
        aircraft: vec!["Trainer".into()],
        flights: values
            .iter()
            .enumerate()
            .map(|(i, v)| flight(i + 1, "ELE L curr(A)", &v.to_string()))
            .collect(),
        ..Fleet::default()
    }
}

fn only(fleet: &Fleet, prefs: &mut Preferences) -> Series {
    let mut result = evaluate(fleet, prefs);
    assert_eq!(result.len(), 1);
    result.pop().unwrap()
}

fn twenty() -> Preferences {
    let mut prefs = Preferences::default();
    prefs
        .rules
        .defaults
        .get_mut(&Metric::ServoCurrent)
        .unwrap()
        .limit = 20.0;
    prefs
}

#[test]
fn drift_compares_individual_readings_to_fixed_not_rolling_reference() {
    let fleet = servo(&[
        1., 1., 1., 1., 1., 1.18, 1.19, 1.19, 1.19, 1.19, 1.19, 1.19, 1.22, 1.23, 1.24,
    ]);
    let s = only(&fleet, &mut twenty());
    assert_eq!(s.fixed, Some(1.0));
    assert_eq!(s.current, Some(1.22));
    assert_eq!(s.previous, ["6", "7", "8", "9", "10"]);
    assert!((s.previous_change.unwrap() - 100.0 * 0.03 / 1.19).abs() < 1e-10);
    assert_eq!(s.status, Status::New);
    assert_eq!(s.hits, 3);
    assert_eq!(s.opened.as_deref(), Some("15"));
    let single = only(&servo(&[1., 1., 1., 1., 1., 2., 1., 1., 1.]), &mut twenty());
    assert_eq!(single.status, Status::InRange);
}

#[test]
fn inclusive_limits_and_repeat_counts_use_unrounded_inputs() {
    let mut prefs = twenty();
    let mut fleet = servo(&[1.12, 1.12, 1.12, 1.12, 1.12, 1.34]);
    for count in 3..=5 {
        prefs.rules.repeat = count;
        fleet.flights.truncate(6);
        for i in 1..=count {
            fleet.flights.push(flight(i + 6, "ELE L curr(A)", "1.344"));
            let s = only(&fleet, &mut prefs);
            assert_eq!(s.hits, i);
            assert_eq!(s.status == Status::New, i == count);
            assert!(!s.points[5].hit);
        }
    }
}

#[test]
fn gaps_do_not_advance_recovery_and_review_is_per_episode() {
    let mut prefs = twenty();
    let mut fleet = servo(&[1., 1., 1., 1., 1., 1.2, 1.2, 1.2]);
    let first = only(&fleet, &mut prefs);
    assert!(first.unread);
    prefs.periods.get_mut(&first.id).unwrap()[0].reviewed = first.episode.clone();
    fleet.flights.push(flight(9, "ELE L curr(A)", "0"));
    let mut gap = Flight {
        id: "10".into(),
        aircraft: "Trainer".into(),
        reason: Some("Archived".into()),
        ..Flight::default()
    };
    fleet.flights.push(gap.clone());
    let ongoing = only(&fleet, &mut prefs);
    assert_eq!(ongoing.status, Status::Ongoing);
    assert!(!ongoing.unread);
    assert_eq!(ongoing.recovery, 1);
    assert_eq!(ongoing.points[8].value, Some(0.));
    assert_eq!(ongoing.points[9].value, None);
    for id in 11..=12 {
        fleet.flights.push(flight(id, "ELE L curr(A)", "1"));
    }
    gap.id = "13".into();
    fleet.flights.push(gap);
    let back = only(&fleet, &mut prefs);
    assert_eq!(back.status, Status::Recovered);
    assert!(back.unread);
    assert_eq!(back.recovery, 3);
    assert_ne!(back.episode, first.episode);
    fleet.flights.push(flight(14, "ELE L curr(A)", "1"));
    assert_eq!(only(&fleet, &mut prefs).status, Status::InRange);
    for id in 15..=17 {
        fleet.flights.push(flight(id, "ELE L curr(A)", "1.25"));
    }
    let reopened = only(&fleet, &mut prefs);
    assert_ne!(first.episode, reopened.episode);
    assert_eq!(reopened.status, Status::New);
    assert_eq!(
        reopened
            .transitions
            .iter()
            .map(|t| (&*t.flight_id, t.status))
            .collect::<Vec<_>>(),
        [
            ("8", Status::New),
            ("12", Status::Recovered),
            ("17", Status::New)
        ]
    );
}

#[test]
fn locked_members_survive_late_arrivals_and_missing_members_block_scoring() {
    let mut prefs = twenty();
    let mut fleet = servo(&[1., 1., 1., 1., 1., 1.2, 1.2, 1.2]);
    let first = only(&fleet, &mut prefs);
    fleet.flights.insert(0, flight(0, "ELE L curr(A)", "9"));
    fleet.flights[7].number = Some(999);
    let after = only(&fleet, &mut prefs);
    assert_eq!(first.reference, after.reference);
    assert_eq!(first.episode, after.episode);
    fleet.flights.remove(1);
    let invalid = only(&fleet, &mut prefs);
    assert_eq!(first.reference, invalid.reference);
    assert_eq!(invalid.status, Status::Unavailable);
    assert!(invalid.threshold.is_none());
    fleet.flights.clear();
    assert_eq!(only(&fleet, &mut prefs).status, Status::Unavailable);
    let zero = only(&servo(&[0., 0., 0., 0., 0., 1., 1., 1.]), &mut twenty());
    assert_eq!(zero.status, Status::Unavailable);
    assert_eq!(zero.change, None);
}

#[test]
fn equipment_period_starts_inclusively_without_recovering_previous_alert() {
    let mut prefs = twenty();
    let fleet = servo(&[
        1., 1., 1., 1., 1., 1.2, 1.2, 1.2, 2., 2., 2., 2., 2., 2., 2.,
    ]);
    let s = only(&fleet, &mut prefs);
    let periods = prefs.periods.get_mut(&s.id).unwrap();
    periods[0].reviewed = s.episode.clone();
    periods.push(Period {
        start: Some("9".into()),
        ..Period::default()
    });
    let changed = only(&fleet, &mut prefs);
    assert_eq!(changed.fixed, Some(2.0));
    assert_eq!(changed.reference, ["9", "10", "11", "12", "13"]);
    assert_eq!(changed.status, Status::Learning);
    assert!(changed.transitions.is_empty());
    assert!(changed.points[7].hit);
    prefs.periods.get_mut(&s.id).unwrap().pop();
    let restored = only(&fleet, &mut prefs);
    assert_eq!(s.episode, restored.episode);
    assert!(!restored.unread);
}

#[test]
fn nine_rules_require_compatible_units_and_keep_distinct_channels() {
    let mut prefs = Preferences::default();
    let fleet = Fleet {
        flights: vec![
            flight(
                1,
                concat!(
                    "ELE L curr(A);ELE L temp(°F);Rx VFR(%);VFR 900M(%);Motor RPM(rpm);",
                    "RxBatt Left(V);ESC Temp(°C);VFAS(V);Cell 1(V);RSSI 2.4G(dB)"
                ),
                "1;90;92;88;8000;6;40;12;4;75",
            ),
            flight(
                2,
                concat!(
                    "ELE L curr(A);ELE L temp(°C);Rx VFR(%);Rx VFR(%);Switch RPM(rpm);",
                    "ESC curr(A);PowerBox Temp(°F);PowerBox curr(A);Voltage(V);Cell 1(A)"
                ),
                "1;35;99;12;100;3;120;10;4;3",
            ),
        ],
        ..Fleet::default()
    };
    let series = evaluate(&fleet, &mut prefs);
    assert_eq!(series.len(), 11);
    for (&metric, rule) in &prefs.rules.defaults {
        let s = series.iter().find(|s| s.metric == metric).unwrap();
        assert_eq!(&s.rule, rule);
    }
    let current = series
        .iter()
        .find(|s| s.metric == Metric::ServoCurrent)
        .unwrap();
    for temp in series
        .iter()
        .filter(|s| s.metric == Metric::ServoTemperature)
    {
        assert_eq!(current.component, temp.component);
        assert_eq!(temp.points.iter().filter(|p| p.value.is_some()).count(), 1);
    }
    let rx = series.iter().find(|s| s.label == "Rx VFR(%)").unwrap();
    assert!(rx.points[1].reason.as_ref().unwrap().contains("Duplicate"));
    assert_eq!(
        Metric::ServoTemperature.threshold("°C", 30., 18.),
        Some(40.)
    );
    assert_eq!(
        Metric::ReceiverVoltage.threshold("mV", 6000., 0.30),
        Some(5700.)
    );
    assert_eq!(Metric::Rpm.threshold("rpm", 8000., 10.), Some(7200.));
    assert_eq!(Metric::Vfr.threshold("%", 96., 8.), Some(88.));
}

#[test]
fn quality_reasons_explain_strict_duration_and_scale_boundaries() {
    let mut f = flight(1, "ELE L curr(A)", "1");
    f.interval.as_mut().unwrap().timing.duration_seconds = Some(30.0);
    assert!(suspect(&f, Some(60.0), 5.0, Some(1.0), "A").is_none());
    let reason = suspect(&f, Some(120.0), 9.0, Some(1.5), "A").unwrap();
    assert!(reason.contains("30 s is below 60 s (half the aircraft median of 120 s)"));
    assert!(reason.contains("1.5 A → 9 A"));
    f.interval.as_mut().unwrap().timing.duration_seconds = Some(29.0);
    let reason = suspect(&f, Some(40.0), 1.5, Some(9.0), "A").unwrap();
    assert!(reason.contains("29 s is below 30 s"));
    assert!(reason.contains("9 A → 1.5 A"));
}

#[test]
fn quality_exclusions_and_pause_are_reversible() {
    let mut prefs = twenty();
    let mut fleet = servo(&[1., 1., 1., 1., 1., 1.2, 1.2, 1.2]);
    fleet.flights[7].excluded_rows = 2;
    let s = only(&fleet, &mut prefs);
    assert!(s.points[7]
        .suspect
        .as_ref()
        .unwrap()
        .contains("2 of 2 sample rows"));
    prefs.omitted.insert(s.id.clone(), ["8".to_string()].into());
    let omitted = only(&fleet, &mut prefs);
    assert_eq!(omitted.status, Status::Learning);
    assert_eq!(omitted.hits, 2);
    assert_eq!(omitted.reference, s.reference);
    prefs.omitted.clear();
    prefs.rules.overrides.insert(
        s.id.clone(),
        Rule {
            enabled: false,
            limit: 20.0,
        },
    );
    let paused = only(&fleet, &mut prefs);
    assert_eq!(paused.status, Status::Paused);
    assert!(!paused.unread);
    assert!(paused.transitions.is_empty());
    prefs.rules.overrides.clear();
    assert_eq!(only(&fleet, &mut prefs).episode, s.episode);
}

#[test]
fn custom_pair_requires_shared_identity_and_preserves_recorded_units() {
    let mut prefs = Preferences::default();
    let fleet = Fleet {
        flights: vec![
            flight(
                1,
                "Wing L curr(mA);Wing L temp(°C);Wing R curr(mA)",
                "1500;43;2000",
            ),
            flight(2, "Wing L curr(mA);Wing L temp(°F)", "1600;105"),
        ],
        ..Fleet::default()
    };
    let series = evaluate(&fleet, &mut prefs);
    assert_eq!(series.len(), 3);
    let s = series.iter().find(|s| s.unit == "°C").unwrap();
    assert!(s.points[1].reason.as_ref().unwrap().contains("°F"));
    assert!(series.iter().all(|other| other.component == s.component));
}

#[test]
fn uses_only_interval_peaks_and_minima() {
    let recording = Recording::parse_sensors(concat!(
        "Time;Servo 1 current(A);RxBatt(V)\n",
        "00:00:00;99;0\n",
        "00:00:01;1;5.8\n",
        "00:00:02;2;6.1\n",
        "00:00:03;9;2\n"
    ))
    .unwrap();
    let mut f = flight(1, "RxBatt(V)", "7");
    f.interval = recording.interval(1, 2);
    let fleet = Fleet {
        flights: vec![f],
        ..Fleet::default()
    };
    let s = evaluate(&fleet, &mut Preferences::default());
    assert_eq!(s.len(), 2);
    assert_eq!(s[0].points[0].value, Some(5.8));
    assert_eq!(s[1].points[0].value, Some(2.0));
}

#[test]
fn relative_delta_rejects_non_positive_base_while_absolute_allows_it() {
    for metric in [Metric::ServoCurrent, Metric::Rpm, Metric::PackVoltage] {
        assert_eq!(metric.delta(1.0, -2.0), None);
        assert_eq!(metric.delta(-1.0, -2.0), None);
        assert_eq!(metric.delta(1.0, 0.0), None);
        assert_eq!(metric.delta(1.0, -0.0), None);
        assert!((metric.delta(1.5, 1.0).unwrap() - 50.0).abs() < 1e-10);
        assert!((metric.delta(-1.0, 1.0).unwrap() - (-200.0)).abs() < 1e-10);
    }

    for metric in [
        Metric::ServoTemperature,
        Metric::Vfr,
        Metric::ReceiverVoltage,
        Metric::EscTemperature,
        Metric::CellVoltage,
        Metric::Rssi,
    ] {
        assert_eq!(metric.delta(5.0, -5.0), Some(10.0));
        assert_eq!(metric.delta(10.0, 0.0), Some(10.0));
        assert_eq!(metric.delta(8.0, 10.0), Some(-2.0));
    }

    // End-to-end replay: positive fixed reference, negative or zero previous
    // follow-up window on a relative metric must yield None for previous_change
    // instead of an inverted-sign percentage.
    for previous_value in [-1.0, 0.0] {
        let fleet = servo(&[
            1.0,
            1.0,
            1.0,
            1.0,
            1.0,
            previous_value,
            previous_value,
            previous_value,
            previous_value,
            previous_value,
            1.5,
            1.5,
            1.5,
            1.5,
            1.5,
        ]);
        let s = only(&fleet, &mut twenty());
        assert_eq!(s.fixed, Some(1.0));
        assert_eq!(s.current, Some(1.5));
        assert!((s.change.unwrap() - 50.0).abs() < 1e-10);
        assert_eq!(s.previous_change, None);
    }

    // Non-relative metrics still compute signed absolute deltas across negative/zero bases.
    let temps = Fleet {
        aircraft: vec!["Trainer".into()],
        flights: [
            10.0, 10.0, 10.0, 10.0, 10.0, -5.0, -5.0, -5.0, -5.0, -5.0, 5.0, 5.0, 5.0, 5.0, 5.0,
        ]
        .iter()
        .enumerate()
        .map(|(i, v)| flight(i + 1, "ESC Temp(°C)", &v.to_string()))
        .collect(),
        ..Fleet::default()
    };
    let s = only(&temps, &mut Preferences::default());
    assert_eq!(s.fixed, Some(10.0));
    assert_eq!(s.current, Some(5.0));
    assert_eq!(s.change, Some(-5.0));
    assert_eq!(s.previous_change, Some(10.0));
}
