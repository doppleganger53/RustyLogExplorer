use super::*;
use std::fmt::Write;

fn fixture(times: &[Option<i64>], f: impl FnOnce(&Input<'_>)) {
    let mut text = "Time,Load(A)\n".to_owned();
    for i in 0..times.len() + 2 {
        writeln!(text, "{i},1").unwrap();
    }
    with_input(&text, "Example", 2, times, f);
}

#[test]
fn detector_bounds_and_control_exclusion_match_flight_history() {
    let bytes = crate::flight_logs::history::tests::synthetic();
    let digest = flight_detection::sha256(bytes.as_bytes());
    let run = |digest| {
        recording(
            Path::new("Example.csv"),
            "Example",
            &MetricPolicy::default(),
            bytes.as_bytes(),
            digest,
            &Settings::default(),
        )
    };
    assert!(run("changed").is_err());
    let results = run(&digest).unwrap();
    assert_eq!(results.len(), 1);
    let (flight, interval, _) = &results[0];
    assert_eq!(flight.start_source_row, 30);
    assert_eq!(flight.end_source_row, 170);
    assert_eq!(interval.timing.duration_seconds, Some(140.0));
    assert!(interval.metrics.iter().all(|metric| metric.channel_id >= 5));
    let load = interval
        .metrics
        .iter()
        .find(|metric| metric.channel_id == 7)
        .unwrap();
    assert_eq!((load.max.source_row, load.max.value), (65, 123.0));
    assert!(interval.excluded_rows >= 3);
}

#[test]
fn gap_limit_and_exposure_are_inclusive_and_do_not_bridge_breaks() {
    assert_eq!(max_gap(&[Some(0), None, Some(1)]), 0);
    assert_eq!(max_gap(&[Some(0), Some(100_000), Some(300_000)]), 450_000);
    assert_eq!(max_gap(&[Some(0), Some(600_000)]), SECOND);
    let times = [0, 100_000, 200_000, 500_000, 800_001, 900_001, 1_000_001].map(Some);
    fixture(&times, |input| {
        let runs = input.runs(|_| true);
        assert_eq!(runs.len(), 2);
        assert_eq!(
            (runs[0].first, runs[0].last, runs[0].duration()),
            (2, 4, 0.5)
        );
        assert_eq!(runs[1].duration(), 0.2);
        assert!(input.window(&[2.; 7], 0.500_001, true).is_none());
        let exact = input.window(&[2.; 7], 0.5, true).unwrap();
        assert_eq!(exact.end, 0.5);
    });
    let times = [
        Some(0),
        Some(SECOND),
        Some(SECOND),
        Some(2 * SECOND),
        Some(SECOND),
        Some(2 * SECOND),
        None,
        Some(4 * SECOND),
        Some(5 * SECOND),
    ];
    fixture(&times, |input| {
        let runs = input.runs(|_| true);
        assert_eq!(runs.len(), 3);
        assert_eq!(input.coverage(&[2.; 9]).observed, 3.0);
        assert!(input.window(&[2.; 9], 1.1, false).is_none());
    });
}

#[test]
fn endpoint_ends_support_and_both_coverage_gates_are_inclusive() {
    let times = [0, 300_000, 750_000, SECOND].map(Some);
    fixture(&times, |input| {
        let values = [7., 4., f64::NAN, 99.];
        let coverage = input.coverage(&values);
        assert_eq!((coverage.valid, coverage.rows), (3, 4));
        assert_eq!(coverage.observed, 0.75);
        assert!(coverage.qualified());
        assert_eq!(input.runs(|i| values[i] <= 7.)[0].duration(), 0.75);
        assert_eq!(input.window(&values, 0.75, true).unwrap().value, 4.);
        assert!(input.window(&values, 0.750_001, true).is_none());
        assert!(!input.coverage(&[7., 4., f64::NAN, f64::NAN]).qualified());
        assert!(!input.coverage(&[7., f64::NAN, 3., 9.]).qualified());
    });
}

#[test]
fn trailing_weight_is_trimmed_and_adverse_ties_keep_first_supported_rows() {
    let times = [0, 800_000, 1_300_000, 1_800_000, 2_300_000].map(Some);
    fixture(&times, |input| {
        let values = [1., 9., 1., 9., 99.];
        let high = input.window(&values, 1., true).unwrap();
        assert_eq!((high.value, high.start, high.end), (9., 0.3, 1.3));
        assert_eq!((high.start_row, high.row, high.end_row), (2, 3, 3));
        let low = input.window(&values, 1., false).unwrap();
        assert_eq!((low.value, low.row), (1., 2));
        assert_eq!(input.range(&values, 0.3, 1.3, true), Some(high));
        assert_eq!(input.range(&values, 0.3, 1.3, false), Some(low));
        assert_eq!(
            input.range(&values, 0.3, 1.299_999, true).unwrap().value,
            1.
        );
        assert!(input.range(&values, 0., 2.300_001, false).is_none());
        assert_eq!(input.median(&values, true), Some(1.));
    });
}

#[test]
fn no_later_substitute_for_a_missing_start_or_joint_support() {
    let times: Vec<_> = (0..=12).map(|i| Some(i * SECOND)).collect();
    fixture(&times, |input| {
        let mut rail = [5.; 13];
        rail[0] = f64::NAN;
        assert!(input.range(&rail, 0., 10., false).is_none());
        assert_eq!(input.window(&rail, 10., false).unwrap().start, 1.);
        let runs = input.runs(|i| rail[i].is_finite() && i != 7);
        assert_eq!(runs.iter().map(Run::duration).collect::<Vec<_>>(), [6., 4.]);
        assert_eq!(input.median(&[f64::NAN; 13], false), None);
    });
}

#[test]
fn prearm_and_preflight_reference_require_their_own_contiguous_prefix() {
    let mut text = "Time,Temp(C),Armed\n".to_owned();
    for i in 0..12 {
        let temperature = match i {
            0..=3 => 20,
            4..=6 => 22,
            _ => 24,
        };
        writeln!(text, "{i},{temperature},{}", u8::from(i >= 5)).unwrap();
    }
    let times = [Some(0), Some(SECOND), Some(2 * SECOND)];
    with_input(&text, "Example", 9, &times, |input| {
        assert_eq!(input.prearm(1, 2, 2.), Some(20.));
        assert_eq!(input.preflight(1, 2.), Some(22.));
        assert_eq!(input.preflight(1, 1.99), None);
        let clipped = Input::new(
            input.aircraft,
            input.display_start,
            input.recording,
            input.interval,
            &times,
            &input.prefix[1..],
        );
        assert_eq!(clipped.prearm(1, 2, 2.), None);
    });
    with_input(&text, "Example", 4, &times, |input| {
        assert_eq!(input.preflight(1, 2.), None);
        assert_eq!(input.prearm(1, 2, 2.), None);
    });
}

#[test]
fn rolling_median_matches_resorting_each_irregular_window() {
    let mut time = 0;
    let times: Vec<_> = (0..350)
        .map(|i| {
            if i != 0 {
                time += [100_000, 180_000, 210_000, 73_001, 200_000][i % 5];
            }
            (i % 103 != 70).then_some(time)
        })
        .collect();
    let values: Vec<_> = (0..times.len())
        .map(|i| {
            if i % 71 == 20 {
                f64::NAN
            } else {
                ((i * 71) % 29) as f64
            }
        })
        .collect();
    fixture(&times, |input| {
        for duration in [0.05, 0.45, 3., 5.] {
            for high in [false, true] {
                let mut expected: Option<Window> = None;
                for &end in times.iter().flatten() {
                    let end = seconds(end);
                    let Some(window) = input.range(&values, end - duration, end, high) else {
                        continue;
                    };
                    if expected.as_ref().is_none_or(|old| {
                        if high {
                            window.value > old.value
                        } else {
                            window.value < old.value
                        }
                    }) {
                        expected = Some(window);
                    }
                }
                assert_eq!(input.window(&values, duration, high), expected);
            }
        }
    });
}
