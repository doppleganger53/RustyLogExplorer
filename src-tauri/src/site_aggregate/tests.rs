use super::*;

#[test]
fn reception_units_survive_brackets_and_duplicate_suffixes() {
    assert_eq!(normalized_unit("RSSI[dB]", None, None), "dB");
    assert_eq!(
        normalized_unit(
            "RSSI(dB).1",
            Some("RSSI[dB]"),
            Some(Normalization::Difference)
        ),
        "dB"
    );
}

const ORIGIN: [f64; 2] = [41.0, -75.0];
fn north(meters: f64) -> [f64; 2] {
    [
        ORIGIN[0] + (meters / geometry::EARTH_RADIUS_M).to_degrees(),
        ORIGIN[1],
    ]
}

fn recording(samples: &[(f64, Option<f64>)]) -> SiteData {
    SiteData {
        channels: Vec::new(),
        gps: samples
            .iter()
            .map(|(meters, _)| Some(north(*meters)))
            .collect(),
        gps_alt_m: vec![None; samples.len()],
        baro_alt_m: vec![None; samples.len()],
        elapsed: samples.iter().map(|(_, time)| *time).collect(),
        timestamps: samples
            .iter()
            .map(|(_, time)| time.map(|time| time.to_string()))
            .collect(),
        date: None,
    }
}

fn retained(data: &SiteData) -> Vec<usize> {
    site_fixes(data, ORIGIN, &|| false)
        .unwrap()
        .0
        .iter()
        .map(|fix| fix.row)
        .collect()
}

#[test]
fn clock_resets_missing_times_and_the_inclusive_speed_limit() {
    let limit = 300.0 * 1609.344 / 3600.0;
    let mut data = recording(&[
        (3000.0, Some(0.0)),
        (0.0, Some(1.0)),
        (0.0, Some(2.0)),
        (1900.0, Some(3.0)),
        (1901.0, Some(4.0)),
        (0.0, Some(5.0)),
        (limit, Some(6.0)),
        (140.0, None),
        (2.0 * limit + 0.01, Some(7.0)),
        (4000.0, Some(80.0)),
        (-4000.0, Some(0.0)),
        (-4000.0, Some(1.0)),
        (2000.0, Some(2.0)),
        (0.0, None),
        (10_000.01, None),
    ]);
    data.gps[13] = Some([0.0, 0.0]);
    let (fixes, off_site) = site_fixes(&data, ORIGIN, &|| false).unwrap();
    assert_eq!(off_site, 1);
    assert_eq!(
        fixes.iter().map(|fix| fix.row).collect::<Vec<_>>(),
        [1, 2, 5, 6, 7, 9, 10, 11]
    );
}

#[test]
fn duplicated_timestamps_share_one_budget_and_keep_explicit_clock_precision() {
    let mut data = recording(&[
        (0.0, Some(0.0)),
        (0.0, Some(0.0)),
        (100.0, Some(0.0)),
        (200.0, Some(0.0)),
        (100.0, Some(0.0)),
    ]);
    assert_eq!(retained(&data), [0, 1, 2, 4]);
    data.timestamps.fill(Some("00:00:00.000".to_owned()));
    assert_eq!(retained(&data), [0, 1]);
    data.timestamps.fill(Some("2026-04-01".to_owned()));
    assert_eq!(retained(&data), [0, 1, 2, 3, 4]);
}

#[test]
fn rejects_stale_gps_holds_but_retains_reported_fixes_after_a_real_gap() {
    let runway = (0..100)
        .map(|i| (i as f64, Some(i as f64 / 4.0)))
        .collect::<Vec<_>>();
    let mut stale = runway;
    stale.extend((25..66).map(|time| (4000.0, Some(time as f64))));
    assert_eq!(retained(&recording(&stale)), (0..100).collect::<Vec<_>>());
    let backward = stale
        .iter()
        .rev()
        .map(|&(m, time)| (m, time.map(|t| 65.0 - t)))
        .collect::<Vec<_>>();
    assert_eq!(
        retained(&recording(&backward)),
        (41..141).collect::<Vec<_>>()
    );

    let mut returned = (0..16)
        .map(|i| (i as f64, Some(i as f64 / 4.0)))
        .collect::<Vec<_>>();
    returned.extend([4.0, 5.0, 100.0, 101.0].map(|time| (4000.0, Some(time))));
    assert_eq!(
        retained(&recording(&returned)),
        (0..16).chain([18, 19]).collect::<Vec<_>>()
    );
}

#[test]
fn retains_shifted_fresh_gps_with_all_paired_samples() {
    for tied_start in [false, true] {
        let mut samples = Vec::new();
        let shift = if tied_start {
            samples.extend([(-150.0, Some(0.0)), (-100.0, Some(0.0))]);
            10.0
        } else {
            0.0
        };
        for step in 0..9 {
            for delay in [0.0, 0.30, 0.49] {
                samples.push((step as f64 * 30.0, Some(step as f64 * 0.5 + delay + shift)));
            }
        }
        assert_eq!(
            retained(&recording(&samples)),
            (0..samples.len()).collect::<Vec<_>>()
        );
    }
}

#[test]
fn groups_duplicate_channels_and_normalizes_per_fix() {
    let mut data = recording(&[(0.0, Some(0.0)), (0.0, Some(1.0)), (0.0, Some(2.0))]);
    data.channels = vec![
        ("VFR(%)".into(), vec![70.0, 40.0, 20.0]),
        ("VFR(%).1".into(), vec![90.0, 40.0, 20.0]),
        ("Power(mW)".into(), vec![10.0, 10.0, 0.0]),
        ("Power(mW).1".into(), vec![30.0, 30.0, 0.0]),
        ("Lone.1".into(), vec![9.0; 3]),
    ];
    let groups = channel_groups(data.channels.iter().map(|(label, _)| label.as_str()));
    assert_eq!(groups["VFR(%)"], [0, 1]);
    assert_eq!(groups["Power(mW)"], [2, 3]);
    assert_eq!(groups["Lone.1"], [4]);
    assert!(!groups.contains_key("Lone"));
    let (fixes, _) = site_fixes(&data, ORIGIN, &|| false).unwrap();
    let paired = |mode| {
        let mut stats = NormalizationStats::default();
        let values = paired_values(
            &data,
            &fixes,
            &groups["VFR(%)"],
            &groups["Power(mW)"],
            Some(mode),
            &mut stats,
            &|| false,
        )
        .unwrap();
        (values, stats)
    };
    let (ratio, stats) = paired(Normalization::Ratio(None));
    assert_eq!(&ratio[..2], [4.0, 2.0]);
    assert!(!ratio[2].is_finite());
    assert_eq!(stats.observed, Some([0.0, 20.0]));
    assert_eq!(stats.invalid, 1);
    let (clamped, stats) = paired(Normalization::Ratio(Some([25.0, 40.0])));
    assert_eq!(clamped, [3.2, 1.6, 0.8]);
    assert_eq!(stats.clamped, 3);
    assert_eq!(paired(Normalization::Difference).0, [60.0, 20.0, 20.0]);
}

#[test]
fn db_power_correction_validates_units_at_the_query_boundary() {
    let site = Site {
        id: 1,
        name: String::new(),
        notes: String::new(),
        center: ORIGIN,
        origin: ORIGIN,
        records: Vec::new(),
        combined_channel_aliases: BTreeMap::new(),
    };
    let mut query = CombinedQuery {
        date_from: String::new(),
        date_to: String::new(),
        channel: String::new(),
        edge: 5,
        reference: Some("Tx Power(mW)".into()),
        mode: Some("db_power".into()),
        bounds: None,
        height_source: None,
    };
    for source in ["VFR(%)", "RSSI", "Noise(dBV)", "RSSI(dbm/Hz)"] {
        query.channel = source.into();
        assert!(combined(&site, &query, &|| false)
            .unwrap_err()
            .contains("source channel measured in dB or dBm"));
    }
    query.channel = "RSSI 2.4G(dB).2".into();
    query.height_source = Some("gps".into());
    for reference in ["Voltage(V)", "Power", "Power(dBm)", "Power(MW)"] {
        query.reference = Some(reference.into());
        assert!(combined(&site, &query, &|| false)
            .unwrap_err()
            .contains("power reference measured in mW or W"));
    }
    query.height_source = None;
    query.reference = Some("Tx Power [W].1".into());
    assert_eq!(
        combined(&site, &query, &|| false).unwrap()["telemetry_unit"],
        "dB"
    );
    query.channel = "RSSI (dBm)".into();
    let result = combined(&site, &query, &|| false).unwrap();
    assert_eq!(result["telemetry_unit"], "dB");
    for key in [
        "value_min",
        "value_max",
        "reference_range_min",
        "reference_range_max",
    ] {
        assert_eq!(result.get(key), Some(&Value::Null));
    }
    assert!(result["telemetry_label"]
        .as_str()
        .unwrap()
        .contains("gain in dB"));
}

#[test]
fn db_power_correction_converts_watts_and_uses_lowest_positive_for_zero() {
    let mut data = recording(&[
        (0.0, Some(0.0)),
        (0.0, Some(1.0)),
        (0.0, Some(2.0)),
        (0.0, Some(3.0)),
        (0.0, Some(4.0)),
    ]);
    data.channels = vec![
        ("RSSI(dB)".into(), vec![-70.0, -60.0, -70.0, -70.0, -70.0]),
        ("Power(mW)".into(), vec![10.0, 100.0, 0.0, -1.0, f64::NAN]),
        ("Power(W)".into(), vec![0.01, 0.1, 0.0, -0.001, f64::NAN]),
    ];
    let (fixes, _) = site_fixes(&data, ORIGIN, &|| false).unwrap();
    for (column, reference_db_offset) in [(1, 0.0), (2, 30.0)] {
        let mut stats = NormalizationStats::default();
        let values = paired_values(
            &data,
            &fixes,
            &[0],
            &[column],
            Some(Normalization::DbPower {
                reference_db_offset,
            }),
            &mut stats,
            &|| false,
        )
        .unwrap();
        assert_eq!(&values[..3], [-80.0; 3]);
        assert!(values[3..].iter().all(|value| !value.is_finite()));
        assert_eq!(stats.invalid, 2);
    }
}

#[test]
fn height_availability_is_measured_on_paired_rows_and_cubes_start_at_ground() {
    let mut data = recording(&[
        (0.0, Some(0.0)),
        (-2.8, Some(1.0)),
        (0.0, Some(2.0)),
        (0.0, Some(3.0)),
        (0.0, Some(4.0)),
    ]);
    data.gps_alt_m = vec![
        Some(-3.048),
        Some(30.48),
        Some(33.528),
        Some(f64::INFINITY),
        Some(10.0),
    ];
    data.baro_alt_m = vec![Some(15.0), None, Some(0.0), Some(5.0), Some(10.0)];
    let (fixes, _) = site_fixes(&data, ORIGIN, &|| false).unwrap();
    let values = [20.0, 30.0, 40.0, 50.0, f64::NAN];
    let (bins, coverage) = bin_cubes(
        &data,
        &fixes,
        &values,
        ORIGIN,
        2.0,
        HeightSource::Gps,
        &|| false,
    )
    .unwrap();
    assert_eq!(
        bins.keys().copied().collect::<Vec<_>>(),
        [[0, -1, 15], [0, 0, 0], [0, 0, 16]]
    );
    assert_eq!(
        json!(coverage),
        json!({
            "eligibleRecordings": 1, "eligibleReadings": 4,
            "gps": {"recordings": 1, "readings": 3},
            "altitude": {"recordings": 1, "readings": 3},
        })
    );
    let (bins, _) = bin_cubes(
        &data,
        &fixes,
        &values,
        ORIGIN,
        2.0,
        HeightSource::Altitude,
        &|| false,
    )
    .unwrap();
    assert_eq!(
        bins.keys().copied().collect::<Vec<_>>(),
        [[0, 0, 0], [0, 0, 2], [0, 0, 7]]
    );
    assert_eq!(
        bin_cubes(
            &data,
            &fixes,
            &values,
            ORIGIN,
            2.0,
            HeightSource::Gps,
            &|| true
        )
        .err()
        .as_deref(),
        Some("Site query was cancelled.")
    );
}

#[test]
fn aggregate_weights_flights_equally_and_reports_every_paired_reading() {
    let mut flights = FlightValues::default();
    flights.push(vec![80.0; 100]);
    flights.push(vec![20.0, 40.0]);
    assert_eq!(flights.aggregate(), (55.0, 102, 2));
}

#[test]
fn uses_signed_cells_and_wraps_longitude_at_the_antimeridian() {
    let [lat, lon] = [0.125, -179.99999];
    let key = ground_key([lat, 179.99997], [lat, lon], 5.0);
    assert_eq!(key, [-1, 0]);
    let [longitude, latitude] = lon_lat([-5.0, 0.0], [lat, lon]);
    assert!((latitude - lat).abs() < 1e-9);
    assert!(longitude < -180.0);
}

#[test]
fn camera_prefers_the_densest_cluster_without_dropping_sparse_grid_cells() {
    let point = |position, samples| ViewportPoint {
        position,
        samples,
        flights: 1,
    };
    let points = [
        point([0.0, 0.0], 100),
        point([20.0, 0.0], 2),
        point([35.0, 0.0], 2),
        point([6000.0, 3000.0], 1),
    ];
    let neighborhood = neighborhood(&points).unwrap();
    assert_eq!(neighborhood.points.len(), 3);
    assert_eq!(site_bounds(&points), Some([0.0, 35.0, 0.0, 0.0]));
    assert_eq!(color_range(&[10.0, 10.0]), [9.0, 11.0]);
}

#[test]
fn recognizes_reception_channels_without_including_unrelated_names() {
    for name in [
        "VFR 2.4G(%)",
        "RxRSSI2(dB)",
        "1RSS",
        "TQly (%)",
        "Signal strength",
        "Spektrum Frame Losses (/s)",
        "Spektrum A fades (/s)",
    ] {
        assert!(reception_channel(name), "{name}");
    }
    for name in [
        "VFR2",
        "RxRSSIX",
        "Tx Power(mW)",
        "Spektrum R fades_extra",
        "GPS alt(ft)",
    ] {
        assert!(!reception_channel(name), "{name}");
    }
}
