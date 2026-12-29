use super::super::measure::with_input;
use super::*;
use std::fmt::Write;
use Role::*;

fn sample(headers: &str, rows: &[&str], settings: &Settings) -> Summary {
    let mut text = format!("Time,{headers}\n");
    let mut times = vec![];
    for (i, row) in rows.iter().enumerate() {
        writeln!(text, "00:00:{i:02},{row}").unwrap();
        times.push(Some(i as i64 * 1_000_000));
    }
    with_input(&text, "Test", 0, &times, |input| summarize(input, settings))
}

fn get(summary: &Summary, role: Role) -> &Observation {
    summary
        .observations
        .iter()
        .find(|o| o.role == role)
        .unwrap()
}

fn confirmed(roles: &[Role]) -> Settings {
    let mut settings = Settings::default();
    for &role in roles {
        settings.overrides.insert(
            scope_id(Some("Test"), role),
            Patch {
                confirmed: Some(true),
                installation: Some("Fixture".into()),
                ..Default::default()
            },
        );
    }
    settings
}

#[test]
fn default_rules_keep_adverse_direction_independent_from_window_statistic() {
    for role in [
        ReceiverVfr,
        PathVfr,
        Rssi,
        CellSpread,
        WeakestCell,
        PackVoltage,
        Fuel,
        Rail,
        RailDifference,
        ReceiverCurrent,
        ServoCurrent,
        ServoTemperature,
        SmokeCurrent,
        SmokeTemperature,
        ElectricCurrent,
        Rpm,
        EscTemperature,
        CylinderTemperature,
        ExhaustTemperature,
        TurbineEgt,
    ] {
        let rule = defaults(role);
        assert!(rule.critical.is_none());
        assert_eq!(rule.minimum_duration, 45.);
    }
    assert_eq!(defaults(ServoCurrent).minimum_scale, 0.50);
    assert_eq!(defaults(Rpm).direction, Direction::Below);
    assert_eq!(defaults(ElectricCurrent).fraction, 0.15);
    assert!(defaults(ReceiverCurrent).consecutive);
    assert!(!defaults(TurbineEgt).event_enabled);
}

#[test]
fn strict_rf_thresholds_common_runs_and_unknown_topology() {
    let rows = [
        "80,55,55,10",
        "79,54,54,10",
        "79,54,54,10",
        "79,54,54,10",
        "79,54,54,10",
        "80,55,55,11",
    ];
    let s = sample(
        "Rx VFR(%),VFR 2.4G(%),VFR 900M(%),VFR(%)",
        &rows,
        &Settings::default(),
    );
    let rx = get(&s, ReceiverVfr);
    assert_eq!(rx.runs.len(), 1);
    assert_eq!((rx.runs[0].start, rx.runs[0].end), (1., 5.));
    let path = get(&s, PathVfr);
    assert!(path
        .runs
        .iter()
        .any(|r| r.rule == "Both paths low (support)"));
    assert!(path
        .runs
        .iter()
        .any(|r| r.rule == "Path VFR low" && r.end - r.start == 4.));
    assert!(s.observations.last().unwrap().runs.is_empty());
    let none = sample(
        "VFR 2.4G(%),VFR LoRa(%)",
        &["45,54", "46,54", "47,54", "48,54", "55,55"],
        &Settings::default(),
    );
    assert!(get(&none, PathVfr)
        .runs
        .iter()
        .any(|r| r.rule == "Both paths low"));
    assert!(!none.observations.iter().any(|o| o.role == ReceiverVfr));
}

#[test]
fn preserve_low_coverage_event_but_reject_gaps_and_duplicates() {
    let low = sample(
        "Rx VFR(%)",
        &["79", "78", "79", "78", "", "", "", "", ""],
        &Settings::default(),
    );
    let o = get(&low, ReceiverVfr);
    assert_eq!(o.runs.len(), 1);
    assert!(o.reason.is_some());
    let gap = sample(
        "Rx VFR(%)",
        &["79", "78", "", "78", "79", "80"],
        &Settings::default(),
    );
    assert!(get(&gap, ReceiverVfr).runs.is_empty());
    let dup = sample(
        "Rx VFR(%),Rx VFR(%)",
        &["79,77", "78,78", "79,79", "78,78", "80,80"],
        &Settings::default(),
    );
    assert!(dup
        .observations
        .iter()
        .all(|o| o.runs.is_empty() && o.reason.is_some()));
}

#[test]
fn rail_requires_first_ten_seconds_and_difference_uses_common_rows() {
    let mut rows = vec!["5,5.2"; 10];
    rows.extend(["4,4", "4,4", "5,5"]);
    let s = sample("RxBatt1(V),RxBatt2(V)", &rows, &Settings::default());
    let rail = get(&s, Rail);
    assert_eq!(rail.runs.len(), 1);
    assert_eq!(rail.runs[0].threshold, 4.);
    assert_eq!(rail.runs[0].start, 10.);
    let pair = get(&s, RailDifference);
    assert_eq!(pair.runs[0].end, 10.);
    assert_eq!(pair.contributors.len(), 2);
    rows[0] = ",5";
    let missing = sample("RxBatt1(V),RxBatt2(V)", &rows, &Settings::default());
    assert!(get(&missing, Rail).runs.is_empty());
}

#[test]
fn cell_chemistry_and_configuration_separate_from_aligned_derivation() {
    let rows = [
        "3.5,3.7,10,1",
        "3.4,3.6,10,1",
        "3.4,3.7,10,1",
        "3.4,3.7,10,1",
        "3.5,3.8,10,2",
    ];
    let headers = "LiPo1(V),LiPo2(V),Current(A),1 cell(V)";
    let unknown = sample(headers, &rows, &Settings::default());
    assert!(get(&unknown, WeakestCell).runs.is_empty());
    assert!(get(&unknown, Calculated).calculation.is_some());
    assert!(!assignable("V", CellVoltage));
    let s = sample(headers, &rows, &confirmed(&[WeakestCell, CellSpread]));
    let weakest = get(&s, WeakestCell);
    assert_eq!(weakest.runs.len(), 1);
    assert_eq!(weakest.runs[0].row, 1);
    assert_eq!(weakest.contributors, ["LiPo1(V)", "LiPo2(V)"]);
    assert!((get(&s, CellSpread).raw.as_ref().unwrap().value - 0.3).abs() < 1e-10);
}

#[test]
fn servo_drop_must_overlap_same_device_current_for_one_second() {
    let s = sample(
        "ELE L curr(mA),ELE L volt(V),ELE R volt(V)",
        &[
            "1000,6,6",
            "1000,6,6",
            "4000,6,5",
            "4000,5.5,6",
            "1000,6,6",
            "1000,6,6",
        ],
        &Settings::default(),
    );
    let o = get(&s, ServoCurrent);
    assert_eq!(o.unit, "A");
    assert_eq!(o.runs.len(), 1);
    assert_eq!((o.runs[0].start, o.runs[0].end), (3., 4.));
    assert_eq!(o.related, ["ELE L volt(V)"]);
    assert_eq!(o.sustained.as_ref().unwrap().value, 1.);
}

#[test]
fn running_pump_and_drive_windows_require_observed_conditions() {
    let rows = [
        "0,100,89,10000",
        "0.1,60,90,5000",
        "0.1,60,90,5000",
        "0.1,60,90,5000",
        "0,100,90,5000",
        "0,100,90,5000",
        "0,100,89,10000",
    ];
    let s = sample(
        "S.P current(A),S.P temp(°C),Demand(%),ESC RPM(r/m)",
        &rows,
        &confirmed(&[Rpm]),
    );
    let temp = get(&s, SmokeTemperature);
    assert_eq!(temp.sustained.as_ref().unwrap().value, 60.);
    assert_eq!(temp.raw.as_ref().unwrap().value, 100.);
    assert_eq!(get(&s, Rpm).sustained.as_ref().unwrap().value, 5000.);
    let idle = sample(
        "S.P current(A)",
        &["0.1", "0.1", "0", "0.1", "0.1", "0"],
        &Settings::default(),
    );
    assert!(get(&idle, SmokeCurrent).sustained.is_none());
}

#[test]
fn calibrated_fuel_and_turbine_exposure_use_exact_raw_boundaries() {
    let mut settings = confirmed(&[Fuel, TurbineEgt]);
    let turbine = settings
        .overrides
        .get_mut(&scope_id(Some("Test"), TurbineEgt))
        .unwrap();
    turbine.event_threshold = Some(800.);
    turbine.event_seconds = Some(0.5);
    turbine.event_enabled = Some(true);
    let s = with_input(
        "Time,EGT(°C)\n0,799\n1,800\n2,799\n",
        "Test",
        0,
        &[Some(0), Some(500_000), Some(1_000_000)],
        |input| summarize(input, &settings),
    );
    let run = &get(&s, TurbineEgt).runs[0];
    assert_eq!((run.start, run.end, run.value), (0.5, 1., 800.));
    let fuel = sample("Fuel(%)", &["15", "14", "14", "14", "13"], &settings);
    assert_eq!(get(&fuel, Fuel).runs[0].start, 1.);
    let reset = sample("Fuel(%)", &["14", "14", "14", "14", "100"], &settings);
    assert!(get(&reset, Fuel).runs.is_empty());
}

#[test]
fn prearming_fahrenheit_and_absolute_evidence_are_distinct() {
    let mut text = "Time,SRV1 temp(°F),Armed\n".to_owned();
    for i in 0..12 {
        let reading = if i < 5 {
            "68,0"
        } else if i == 11 {
            "104,1"
        } else {
            "86,1"
        };
        writeln!(text, "00:00:{i:02},{reading}").unwrap();
    }
    let times: Vec<_> = (0..7).map(|i| Some(i * 1_000_000)).collect();
    let s = with_input(&text, "Test", 5, &times, |input| {
        summarize(input, &Settings::default())
    });
    let temp = get(&s, ServoTemperature);
    assert_eq!(temp.absolute_raw, Some(40.));
    assert_eq!(temp.absolute_sustained, Some(30.));
    assert_eq!(temp.raw.as_ref().unwrap().value, 20.);
    assert_eq!(temp.sustained.as_ref().unwrap().value, 10.);
    assert!(temp.context.iter().any(|c| c.label == "Before arming"));
}

#[test]
fn bench_proof_requires_ground_height_activity_and_inactive_propulsion() {
    let settings = Settings::default();
    let headers = "Relative height(m),On ground,Armed,Aileron,Motor RPM(rpm)";
    let mut rows = ["1,1,0,0,0", "2,1,0,1,0", "4.99,1,0,0,0", "2,1,0,0,0"];
    assert!(sample(headers, &rows, &settings).bench);
    for contrary in [
        "5,1,0,0,0",
        "2,0,0,0,0",
        "2,1,1,0,0",
        "2,1,0,0,100",
        ",1,0,0,0",
    ] {
        rows[2] = contrary;
        assert!(!sample(headers, &rows, &settings).bench);
    }
}

#[test]
fn load_step_and_counter_require_complete_verified_edges() {
    let settings = confirmed(&[PackVoltage]);
    let headers = "VFAS(V),Current(A),Consumption(mAh)";
    let mut rows = [
        "10,1,0", "10,1,1", "10,1,2", "9,10,3", "9,10,4", "9,10,5", "9,10,6",
    ];
    let s = sample(headers, &rows, &settings);
    let pack = get(&s, PackVoltage);
    let value = |key: &str| {
        pack.context
            .iter()
            .find(|p| p.label == key)
            .and_then(|p| p.value)
    };
    assert_eq!(value("Sag"), Some(10.));
    assert_eq!(value("Consumption"), Some(6.));
    assert_eq!(value("Consumption rate"), Some(60.));
    rows[1] = "10,,3";
    let s = sample(headers, &rows, &settings);
    assert!(!get(&s, PackVoltage)
        .context
        .iter()
        .any(|p| matches!(p.label.as_str(), "Sag" | "Consumption rate")));
}

#[test]
fn no_static_vfr_vote_or_borrowed_servo_voltage() {
    let s = sample(
        "Rx VFR(%),SRV1 curr(A),SRV1 volt(V).1",
        &["55,1,6", "55,1,6", "55,4,5", "55,4,5", "55,1,6", "55,1,6"],
        &Settings::default(),
    );
    assert!(get(&s, ReceiverVfr).reason.is_some());
    assert!(get(&s, ReceiverVfr).runs.is_empty());
    assert!(get(&s, ServoCurrent).runs.is_empty());
    assert!(get(&s, ServoCurrent).related.is_empty());
}

#[test]
fn rail_exposure_can_straddle_the_ten_second_baseline_edge() {
    let mut times: Vec<_> = (0..=9).map(|i| Some(i * 1_000_000)).collect();
    times.extend([
        Some(9_500_000),
        Some(10_500_000),
        Some(11_500_000),
        Some(12_000_000),
    ]);
    let mut text = "Time,RxBatt(V)\n".to_owned();
    for i in 0..times.len() {
        writeln!(text, "{i},{}", if (10..=12).contains(&i) { 4 } else { 5 }).unwrap();
    }
    let s = with_input(&text, "Test", 0, &times, |input| {
        summarize(input, &Settings::default())
    });
    let run = &get(&s, Rail).runs[0];
    assert_eq!((run.start, run.end, run.row), (10., 12., 10));
}

#[test]
fn equal_decimal_spreads_keep_earliest_raw_and_sustained_rows() {
    let early = "5.10,5.05,3.80,3.75";
    let later = "5.15,5.10,3.70,3.65";
    let s = sample(
        "RxBatt1(V),RxBatt2(V),Cell1(V),Cell2(V)",
        &[early, early, early, later, later, later, later],
        &Settings::default(),
    );
    for role in [RailDifference, CellSpread] {
        let o = get(&s, role);
        let raw = o.raw.as_ref().unwrap();
        let sustained = o.sustained.as_ref().unwrap();
        assert_eq!((raw.value, raw.row), (0.05, 0));
        assert_eq!(
            (sustained.value, sustained.start_row, sustained.end_row),
            (0.05, 0, 2)
        );
    }
    assert!(voltage_difference(5.150001, 5.10) > 0.05);
    assert_eq!(voltage_difference(5., 4.8), 0.20);
    let s = sample(
        "RxBatt1(V),RxBatt2(V)",
        &["5,4.800001", "5,4.8", "5,4.8", "5,4.8", "5,4.9"],
        &Settings::default(),
    );
    let r = &get(&s, RailDifference).runs[0];
    assert_eq!((r.start, r.end, r.value), (1., 4., 0.20));
}

#[test]
fn hardware_predicates_follow_each_interval_in_one_recording() {
    use crate::flight_detection::{sha256, MetricPolicy};
    use std::path::Path;
    let csv = crate::flight_logs::history::tests::synthetic().replace("Load(A)", "EGT(°C)");
    let mut text = csv.clone();
    for line in csv.lines().skip(1) {
        writeln!(text, "{}", line.replace("T09:", "T10:")).unwrap();
    }
    let digest = sha256(text.as_bytes());
    let measure = |settings: &Settings| {
        super::super::measure::recording(
            Path::new("Test.csv"),
            "Test",
            &MetricPolicy::default(),
            text.as_bytes(),
            &digest,
            settings,
        )
        .unwrap()
    };
    let mut settings = Settings::default();
    let flights = measure(&settings);
    assert_eq!(flights.len(), 2);
    let (second, _, _) = &flights[1];
    settings.equipment.push(Boundary {
        scope_id: "Test".into(),
        start: second.display_start.clone(),
        first_flight_id: "replacement".into(),
        ..Default::default()
    });
    let egt_id = get(&flights[0].2, TurbineEgt).id.clone();
    let rx_id = get(&flights[0].2, ReceiverVfr).id.clone();
    let limits = |period: &str, threshold: f64| Patch {
        critical: Some(Critical {
            enabled: true,
            threshold,
            unit: "%".into(),
            direction: Direction::Below,
            seconds: 1.,
            hardware: period.into(),
            period: period.into(),
            provenance: "Pilot override".into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    settings
        .archived_limits
        .insert(period_key(&rx_id, "initial"), limits("initial", 80.));
    settings.overrides.insert(rx_id, limits("replacement", 79.));
    let turbine = |period: &str, threshold: f64| Patch {
        confirmed: Some(true),
        installation: Some(period.into()),
        event_period: Some(period.into()),
        event_enabled: Some(true),
        event_threshold: Some(threshold),
        event_seconds: Some(1.),
        ..Default::default()
    };
    settings
        .archived_limits
        .insert(period_key(&egt_id, "initial"), turbine("initial", 10.));
    settings
        .overrides
        .insert(egt_id, turbine("replacement", 200.));
    let replay = measure(&settings);
    for (role, rule) in [(TurbineEgt, "Turbine EGT"), (ReceiverVfr, "Critical")] {
        assert!(get(&replay[0].2, role).runs.iter().any(|r| r.rule == rule));
        assert!(get(&replay[1].2, role).runs.is_empty());
    }
}
