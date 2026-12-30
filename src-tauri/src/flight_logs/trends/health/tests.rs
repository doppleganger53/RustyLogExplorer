use super::*;
use crate::telemetry::{IntervalTiming, RecordingInterval};

fn fleet(role: Role, values: &[f64]) -> Fleet {
    let mut fleet = Fleet::default();
    for (i, &value) in values.iter().enumerate() {
        let window = Window {
            value,
            ..Window::default()
        };
        let observation = Observation {
            id: sensor_id("Plane", "A", "%", role),
            label: "A".into(),
            unit: "%".into(),
            original_unit: "%".into(),
            role,
            group: role.group(),
            raw: Some(window.clone()),
            sustained: Some(window),
            row_coverage: 0.75,
            time_coverage: 0.75,
            resolution: 0.01,
            ..Observation::default()
        };
        fleet.flights.push(Flight {
            id: format!("F{i}"),
            display_start: format!("2026-01-01 09:{i:02}:00"),
            aircraft: "Plane".into(),
            interval: Some(RecordingInterval {
                timing: IntervalTiming {
                    start_source_row: 1,
                    end_source_row: 10,
                    start_seconds: Some(0.),
                    end_seconds: Some(120.),
                    duration_seconds: Some(120.),
                    start_timestamp: None,
                    end_timestamp: None,
                },
                has_gps: false,
                excluded_rows: 0,
                metrics: Vec::new(),
            }),
            summary: Summary {
                bench: false,
                observations: vec![observation],
            },
            ..Flight::default()
        });
    }
    fleet
}

fn run(start: f64, end: f64) -> Run {
    Run {
        rule: "Receiver VFR low".into(),
        start,
        end,
        severity: Severity::Investigate,
        threshold: 80.,
        device_group: "Receiver".into(),
        ..Run::default()
    }
}

fn obs(f: &mut Fleet, i: usize) -> &mut Observation {
    &mut f.flights[i].summary.observations[0]
}

fn replay_at(f: &Fleet, settings: &Settings) -> Health {
    evaluate(f, settings, "library")
}

fn finding(health: &Health, kind: Kind) -> &Finding {
    health.findings.iter().find(|f| f.kind == kind).unwrap()
}

fn scored(role: Role, seed: f64, follow: &[f64]) -> Fleet {
    fleet(role, &[&[seed; 7][..], follow].concat())
}

fn explain(f: &Fleet, settings: &mut Settings, index: usize) {
    let flight = &f.flights[index];
    settings.quality.insert(
        point_id(&flight.summary.observations[0].id, &flight.id),
        Choice {
            decision: Decision::Explainable,
            ..Default::default()
        },
    );
}

#[test]
fn explained_readings_do_not_seed_advance_admission_or_vote_for_setup_and_recovery() {
    let f = fleet(Role::ReceiverVfr, &[99.; 16]);
    let mut settings = Settings::default();
    explain(&f, &mut settings, 1);
    explain(&f, &mut settings, 10);
    let h = replay_at(&f, &settings);
    let p = &h.sensors[0].points;
    assert_eq!(p[14].reference, [0, 2, 3, 4, 5, 6, 7]);
    assert_eq!(p[15].reference, [0, 2, 3, 4, 5, 6, 7, 8]);

    let f = scored(Role::ReceiverVfr, 99., &[75., 76., 75., 99., 99., 99., 99.]);
    let mut settings = Settings::default();
    settings.qualified.insert(
        "F8".into(),
        Choice {
            decision: Decision::Include,
            ..Default::default()
        },
    );
    explain(&f, &mut settings, 8);
    explain(&f, &mut settings, 10);
    let h = replay_at(&f, &settings);
    let p = &h.sensors[0].points;
    assert!(p[8].explained && !p[8].qualified && !p[8].hit);
    assert_eq!((p[8].hits, p[8].denominator), (1, 1));
    assert!(h.findings.iter().all(|f| f.kind != Kind::Setup));
    let trend = finding(&h, Kind::Trend);
    assert_eq!(trend.opened, "F9");
    assert_eq!(trend.recovered.as_deref(), Some("F13"));
}

#[test]
fn eighth_votes_then_escalates_and_requires_clean_latest_and_median() {
    let mut f = scored(
        Role::ReceiverVfr,
        99.,
        &[89., 89., 89., 90., 90., 90., 90., 90.],
    );
    obs(&mut f, 10).row_coverage = 0.7499;
    let h = replay_at(&f, &Settings::default());
    let p = &h.sensors[0].points;
    assert!(p[..7]
        .iter()
        .all(|p| p.qualified && !p.hit && p.threshold.is_none()));
    assert_eq!(p[7].reference, (0..7).collect::<Vec<_>>());
    assert_eq!(
        (p[7].threshold, p[7].hits, p[7].denominator),
        (Some(89.), 1, 1)
    );
    assert_eq!((p[8].hits, p[8].denominator), (2, 2));
    assert!(!p[10].qualified);
    let trend = finding(&h, Kind::Trend);
    assert_eq!(trend.opened, "F8");
    assert_eq!(trend.severity, Severity::Investigate);
    assert_eq!(trend.recovered.as_deref(), Some("F13"));
    assert_eq!(trend.queue, Queue::History);
    assert_eq!(
        h.findings.iter().filter(|f| f.kind == Kind::Trend).count(),
        1
    );
    assert_eq!(h.unread, 0);
}

#[test]
fn delayed_admission_is_capped_and_freezes_during_incident() {
    let f = fleet(Role::ReceiverVfr, &[99.; 30]);
    let h = replay_at(&f, &Settings::default());
    let p = &h.sensors[0].points;
    assert_eq!(p[12].reference.len(), 7);
    assert_eq!(p[13].reference.len(), 8);
    assert_eq!(p[29].reference, (9..24).collect::<Vec<_>>());
    let f = scored(
        Role::ReceiverVfr,
        99.,
        &[99., 89., 89., 89., 89., 89., 89., 99., 99., 99., 99.],
    );
    let h = replay_at(&f, &Settings::default());
    let p = &h.sensors[0].points;
    assert_eq!(p[14].reference.len(), 7);
    assert_eq!(p[17].reference, (0..8).collect::<Vec<_>>());
}

#[test]
fn combined_margins_and_nonpositive_values() {
    for (role, seed, value, margin) in [
        (Role::PackVoltage, 20., 19., 1.),
        (Role::PackVoltage, 8., 7.5, 0.5),
        (Role::ServoCurrent, 0.25, 0.75, 0.5),
        (Role::ReceiverCurrent, 4., 6., 2.),
        (Role::Rail, 6., 5.7, 0.30),
        (Role::Rail, 4.02, 3.72, 0.30),
        (Role::Rpm, 1500., 1300., 200.),
    ] {
        let f = scored(role, seed, &[value]);
        let h = replay_at(&f, &Settings::default());
        let p = &h.sensors[0].points[7];
        assert_eq!(p.margin, Some(margin));
        assert!(p.hit);
    }
    let mut f = fleet(
        Role::PackVoltage,
        &[0., 10., 11., 12., 13., 14., 15., 16., 7., 6.],
    );
    obs(&mut f, 9).resolution = 8.;
    let h = replay_at(&f, &Settings::default());
    let points = &h.sensors[0].points;
    assert!(!points[0].qualified && points[0].raw.is_some());
    assert_eq!(points[8].margin, Some(6.));
    assert_eq!(points[9].margin, Some(8.));
}

#[test]
fn path_exposure_streak_starts_in_learning_and_recovers_on_durations() {
    let mut f = fleet(Role::PathVfr, &[50.; 4]);
    for (i, seconds) in [10., 12., 8., 8.].into_iter().enumerate() {
        obs(&mut f, i).runs.push(Run {
            rule: "Path VFR low".into(),
            ..run(0., seconds)
        });
    }
    let h = replay_at(&f, &Settings::default());
    assert_eq!(h.findings.len(), 1);
    let streak = finding(&h, Kind::Streak);
    assert_eq!(streak.opened, "F1");
    assert_eq!(streak.evidence.len(), 2);
    assert_eq!(streak.evidence[0].flight_id, "F0");
    assert_eq!(streak.recovered.as_deref(), Some("F3"));
    assert_eq!(streak.severity, Severity::Watch);
    assert!(h.sensors[0].points.iter().all(|p| !p.hit));
    assert!(h.sensors[0].points[..3]
        .iter()
        .all(|p| p.reference.is_empty()));
}

#[test]
fn consecutive_miss_breaks_but_skip_and_other_context_do_not() {
    let mut f = scored(Role::PathVfr, 98., &[83., 84., 83., 98., 98., 83.]);
    obs(&mut f, 10).context_key = "other power".into();
    obs(&mut f, 11).time_coverage = 0.74;
    let h = replay_at(&f, &Settings::default());
    assert_eq!(finding(&h, Kind::Trend).opened, "F12");
    assert_eq!(h.sensors[0].points[10].reference, vec![10]);
}

#[test]
fn drift_requires_two_comparable_evaluations_and_clears_independently() {
    let mut values: Vec<_> = (0..13).map(|i| 100. - i as f64).collect();
    values.extend([88.; 12]);
    let mut f = fleet(Role::ReceiverVfr, &values);
    let h = replay_at(&f, &Settings::default());
    let drift = finding(&h, Kind::Drift);
    assert_eq!(drift.opened, "F12");
    assert_eq!(drift.queue, Queue::History);
    assert_eq!(drift.severity, Severity::Watch);
    let last_hit = f.flights.iter().position(|f| f.id == drift.latest).unwrap();
    for n in [last_hit + 2, last_hit + 1] {
        f.flights.truncate(n);
        let active = replay_at(&f, &Settings::default());
        let prior = finding(&active, Kind::Drift);
        assert_eq!(prior.queue, Queue::Active);
        assert_eq!(prior.drift, drift.drift);
        assert_eq!(prior.explanation, drift.explanation);
    }
}

#[test]
fn drift_fit_uses_qualified_ordinals_and_the_latest_adverse_window_in_one_context() {
    let mut values: Vec<_> = (0..14).map(|i| 100. - i as f64).collect();
    values[2] = 77.; // Outlying first point on the final line.
    for i in [4, 6, 10, 12] {
        values.insert(i, 50.);
    }
    let mut f = fleet(Role::ReceiverVfr, &values);
    f.flights[6].summary.observations.clear();
    obs(&mut f, 10).context_key = "different power".into();
    obs(&mut f, 12).time_coverage = 0.74;
    let mut settings = Settings::default();
    explain(&f, &mut settings, 4);
    let h = replay_at(&f, &settings);
    let drift = finding(&h, Kind::Drift);
    assert_eq!(drift.opened, "F16");
    assert_eq!(drift.latest, "F17");
    let line = drift.drift.as_ref().unwrap();
    assert_eq!(line.indices, [2, 3, 5, 7, 8, 9, 11, 13, 14, 15, 16, 17]);
    assert_eq!((line.slope, line.intercept), (-1., 98.));
    assert!(h
        .findings
        .iter()
        .all(|f| f.kind == Kind::Drift || f.drift.is_none()));
}

#[test]
fn setup_does_not_reset_until_confirmed_and_applies_inclusively() {
    let f = scored(Role::ReceiverVfr, 99., &[75., 76., 75.]);
    let mut settings = Settings::default();
    let h = replay_at(&f, &settings);
    assert_eq!(finding(&h, Kind::Setup).opened, "F7");
    assert_eq!(
        finding(&h, Kind::Trend).incident_id,
        finding(&h, Kind::Setup).incident_id
    );
    assert_eq!(h.unread, 1);
    settings.equipment.push(Boundary {
        scope_id: "Plane".into(),
        first_flight_id: "F7".into(),
        start: f.flights[7].display_start.clone(),
        note: "Changed".into(),
    });
    let h = replay_at(&f, &settings);
    assert_eq!(h.sensors[0].markers, vec!["F7"]);
    assert_eq!(h.sensors[0].points[9].reference, vec![7, 8, 9]);
    assert!(h.findings.is_empty());
}

#[test]
fn duration_floor_prior_population_and_override_precedence() {
    let mut f = fleet(Role::ReceiverVfr, &[99.; 12]);
    for (flight, duration) in f.flights.iter_mut().zip([
        600., 600., 600., 600., 600., 180., 179., 44., 44., 44., 44., 45.,
    ]) {
        flight.interval.as_mut().unwrap().timing.duration_seconds = Some(duration);
    }
    let h = replay_at(&f, &Settings::default());
    let p = &h.sensors[0].points;
    assert!(p[5].qualified && !p[6].qualified);
    let mut settings = Settings::default();
    let include = Choice {
        decision: Decision::Include,
        reason: "Verified".into(),
    };
    settings.qualified.insert("F6".into(), include.clone());
    settings.quality.insert(
        p[6].id.clone(),
        Choice {
            decision: Decision::Exclude,
            reason: "Bad sample".into(),
        },
    );
    settings.quality.insert(p[7].id.clone(), include.clone());
    settings.qualified.insert("F8".into(), include.clone());
    settings.qualified.insert("F9".into(), include);
    f.flights[7].summary.bench = true;
    obs(&mut f, 8).row_coverage = 0.74;
    f.flights[9]
        .interval
        .as_mut()
        .unwrap()
        .timing
        .duration_seconds = None;
    let h = replay_at(&f, &settings);
    let p = &h.sensors[0].points;
    assert!(!p[6].qualified && p[7].qualified && !p[8].qualified && !p[9].qualified);
}

#[test]
fn events_ignore_trend_gates_and_review_only_seen_runs() {
    let mut f = fleet(Role::ReceiverVfr, &[99.; 3]);
    obs(&mut f, 0).time_coverage = 0.1;
    f.flights[0].summary.bench = true;
    obs(&mut f, 0).runs.push(run(0., 4.));
    let mut settings = Settings::default();
    let h = replay_at(&f, &settings);
    let event = finding(&h, Kind::Event);
    assert_eq!(h.unread, 1);
    settings.reviewed.insert(event.evidence[0].id.clone());
    settings
        .review_batches
        .insert(event.evidence[0].id.clone(), event.id.clone());
    settings.historical_exclusions.push(HistoricalExclusion {
        sensor_id: event.sensor_id.clone(),
        start: f.flights[0].display_start.clone(),
        end: None,
    });
    assert_eq!(replay_at(&f, &settings).unread, 0);
    obs(&mut f, 1).runs.push(run(2., 6.));
    let h = replay_at(&f, &settings);
    assert_eq!(h.findings.len(), 2);
    assert_eq!(h.unread, 1);
    assert!(h.sensors[0].points[1].qualified);
    settings.historical_exclusions[0].end = Some(f.flights[1].display_start.clone());
    f.flights.push(f.flights[1].clone());
    f.flights.reverse();
    let h = replay_at(&f, &settings);
    assert_eq!(h.findings.len(), 2);
    assert_eq!(h.unread, 1);
    assert!(!h.sensors[0].points[1].qualified && h.sensors[0].points[2].qualified);
    let mut other = f.clone();
    other.flights.reverse();
    assert_eq!(h, replay_at(&other, &settings));
}

#[test]
fn only_common_overlap_groups_and_device_review_survives() {
    let mut f = fleet(Role::ReceiverVfr, &[99.]);
    let template = obs(&mut f, 0).clone();
    let observations = &mut f.flights[0].summary.observations;
    observations.clear();
    for (i, (start, end)) in [(0., 4.), (3., 7.), (6., 10.), (10., 14.)]
        .into_iter()
        .enumerate()
    {
        observations.push(Observation {
            id: format!("S{i}"),
            runs: vec![run(start, end)],
            ..template.clone()
        });
    }
    let mut settings = Settings::default();
    let h = replay_at(&f, &settings);
    assert_eq!(h.findings.len(), 4);
    assert_eq!(h.unread, 3);
    let one = h.findings.iter().find(|f| f.sensor_id == "S0").unwrap();
    settings.reviewed.insert(one.evidence[0].id.clone());
    let h = replay_at(&f, &settings);
    assert_eq!(h.unread, 2);
    assert_eq!(
        h.findings
            .iter()
            .filter(|f| f.queue == Queue::History)
            .count(),
        1
    );
}

#[test]
fn read_and_mute_leave_scoring_active_and_escalation_reopens_unread() {
    let f = scored(Role::ReceiverVfr, 99., &[89.; 7]);
    let original = replay_at(&f, &Settings::default());
    let trend = finding(&original, Kind::Trend);
    let mut settings: Settings = serde_json::from_value(serde_json::json!({
        "attention": { (trend.id.clone()): {"acknowledged":"investigate","flights":5,"until":1000} }
    }))
    .unwrap();
    let h = replay_at(&f, &settings);
    assert_eq!(h.unread, 0);
    assert!(finding(&h, Kind::Trend).read);
    assert_eq!(finding(&h, Kind::Trend).queue, Queue::Active);
    settings.attention.get_mut(&trend.id).unwrap().read_through = Some(Severity::Watch);
    let h = replay_at(&f, &settings);
    assert_eq!(h.unread, 1);
    assert!(!finding(&h, Kind::Trend).read);
    settings.attention.insert(
        trend.sensor_id.clone(),
        Attention {
            muted: true,
            ..Attention::default()
        },
    );
    let h = replay_at(&f, &settings);
    assert_eq!(h.unread, 0);
    let muted = finding(&h, Kind::Trend);
    assert!(muted.muted && !muted.read);
    assert_eq!(muted.queue, Queue::Active);
    assert_eq!(h.sensors, original.sensors);
}

#[test]
fn critical_requires_period_binding_and_new_evidence_resets_read() {
    let mut f = fleet(Role::ReceiverVfr, &[90.; 3]);
    let critical = Run {
        rule: "Critical".into(),
        severity: Severity::Critical,
        ..run(0., 4.)
    };
    obs(&mut f, 0).runs.push(critical.clone());
    let mut settings = Settings::default();
    assert!(replay_at(&f, &settings).findings.is_empty());
    let id = obs(&mut f, 0).id.clone();
    settings.overrides.insert(
        id.clone(),
        Patch {
            critical: Some(Critical {
                enabled: true,
                threshold: 80.,
                unit: "%".into(),
                direction: Direction::Below,
                seconds: 4.,
                hardware: "Receiver".into(),
                period: "initial".into(),
                provenance: "pilot".into(),
                ..Critical::default()
            }),
            ..Patch::default()
        },
    );
    let h = replay_at(&f, &settings);
    let event = finding(&h, Kind::Event);
    explain(&f, &mut settings, 0);
    let explained = replay_at(&f, &settings);
    assert_eq!(finding(&explained, Kind::Event), event);
    let p = &explained.sensors[0].points[0];
    assert!(p.explained && !p.qualified);
    assert_eq!(p.runs, [critical.clone()]);
    assert_eq!(p.row_coverage, 0.75);
    assert_eq!(p.time_coverage, 0.75);
    settings.quality.get_mut(&p.id).unwrap().decision = Decision::Exclude;
    assert!(replay_at(&f, &settings).findings.is_empty());
    settings.quality.clear();
    settings.attention.insert(
        event.id.clone(),
        Attention {
            read_through: Some(Severity::Critical),
            ..Attention::default()
        },
    );
    // Older acknowledgements did not record which critical runs were seen.
    assert_eq!(replay_at(&f, &settings).unread, 1);
    settings
        .attention
        .get_mut(&event.id)
        .unwrap()
        .observed
        .insert(event.evidence[0].id.clone());
    assert_eq!(replay_at(&f, &settings).unread, 0);
    obs(&mut f, 1).runs.push(critical.clone());
    assert_eq!(replay_at(&f, &settings).unread, 1);
    settings.equipment.push(Boundary {
        scope_id: id,
        first_flight_id: "F2".into(),
        start: f.flights[2].display_start.clone(),
        note: "Replaced".into(),
    });
    obs(&mut f, 2).runs.push(critical);
    let h = replay_at(&f, &settings);
    assert_eq!(h.unread, 0);
    assert_eq!(h.findings.len(), 1);
    assert_eq!(h.findings[0].queue, Queue::History);
}
#[test]
fn partial_event_review_keeps_unseen_evidence_and_never_admits_incident() {
    let mut f = fleet(Role::ReceiverVfr, &[90.; 22]);
    let later = f.flights.split_off(15);
    obs(&mut f, 7).runs.extend([run(0., 4.), run(10., 14.)]);
    let mut settings = Settings::default();
    let before = replay_at(&f, &settings);
    let event = finding(&before, Kind::Event);
    let second = &event.evidence[1].id;
    settings.reviewed.insert(second.clone());
    settings
        .reviewed_through
        .insert(second.clone(), f.flights[14].display_start.clone());
    settings
        .review_batches
        .insert(second.clone(), event.id.clone());
    let after = replay_at(&f, &settings);
    assert_eq!(after.unread, 1);
    assert_eq!(after.findings.len(), 2);
    assert_ne!(after.findings[0].id, after.findings[1].id);
    assert_eq!(before.sensors, after.sensors);
    assert_eq!(
        after.sensors[0].points[14].reference,
        (0..7).collect::<Vec<_>>()
    );
    f.flights.extend(later);
    let partial = replay_at(&f, &settings);
    assert_eq!(
        partial.sensors[0].points[21].reference,
        (0..7).collect::<Vec<_>>()
    );

    let first = &event.evidence[0].id;
    settings.reviewed.insert(first.clone());
    settings
        .reviewed_through
        .insert(first.clone(), f.flights[14].display_start.clone());
    let complete = replay_at(&f, &settings);
    assert_eq!(&complete.sensors[0].points[..15], &before.sensors[0].points);
    assert_eq!(
        complete.sensors[0].points[21].reference,
        vec![0, 1, 2, 3, 4, 5, 6, 15]
    );
}

#[test]
fn canonical_replay_interleaves_aliases_and_preserves_gaps_and_source_ids() {
    let mut f = fleet(Role::ReceiverVfr, &[98.; 11]);
    let mut settings = Settings::default();
    let id = obs(&mut f, 0).id.clone();
    for flight in f.flights.iter_mut().step_by(2) {
        flight.aircraft = "Old name".into();
        flight.summary.observations[0].id = sensor_id("Old name", "A", "%", Role::ReceiverVfr);
    }
    f.flights[2].summary.observations.clear();
    f.flights[3].reason = Some("Missing recording".into());
    f.flights[3].summary.observations.clear();
    f.flights.reverse();
    assert_eq!(replay_at(&f, &settings).sensors.len(), 2);
    settings.aliases.insert("Old name".into(), "Plane".into());
    let h = replay_at(&f, &settings);
    assert_eq!(h.sensors.len(), 1);
    assert_eq!(h.sensors[0].id, id);
    let p = &h.sensors[0].points;
    assert_eq!(p.len(), 11);
    assert!(!p[2].qualified && !p[3].qualified);
    assert_eq!(p[3].reason.as_deref(), Some("Missing recording"));
    assert_eq!(p[9].reference, vec![0, 1, 4, 5, 6, 7, 8]);
    assert_eq!(f.flights[0].aircraft, "Old name");
    assert_eq!(
        evaluate_filtered(&f, &settings, "library", &BTreeSet::from(["Plane".into()])),
        h
    );
    f.incomplete.insert("Old name".into());
    assert_eq!(
        replay_at(&f, &settings).sensors[0].condition,
        Condition::Incomplete
    );
}

#[test]
fn only_an_explicit_bound_turbine_period_can_emit_egt() {
    let mut f = fleet(Role::TurbineEgt, &[810.; 2]);
    let mut settings = Settings::default();
    let id = obs(&mut f, 0).id.clone();
    for i in 0..2 {
        obs(&mut f, i).runs.push(Run {
            rule: "Turbine EGT".into(),
            threshold: 800.,
            ..run(0., 0.5)
        });
    }
    settings.overrides.insert(
        id.clone(),
        Patch {
            confirmed: Some(true),
            installation: Some("Turbine".into()),
            event_enabled: Some(true),
            event_threshold: Some(800.),
            event_seconds: Some(0.5),
            event_period: Some("initial".into()),
            ..Patch::default()
        },
    );
    settings.equipment.push(Boundary {
        scope_id: id,
        first_flight_id: "F1".into(),
        start: f.flights[1].display_start.clone(),
        note: "Replacement".into(),
    });
    let h = replay_at(&f, &settings);
    assert_eq!(h.findings.len(), 1);
    assert_eq!(h.findings[0].queue, Queue::History);
    assert!(h.sensors[0].points[1].runs.is_empty());
}

#[test]
fn setup_floors_and_earlier_jumps_are_strict() {
    for values in [
        [99., 99., 99., 99., 99., 99., 99., 89., 89., 89.],
        [98., 77., 98., 98., 98., 98., 98., 77., 77., 77.],
        [98., 98., 98., 98., 98., 98., 98., 77., 55., 77.],
    ] {
        let h = replay_at(&fleet(Role::ReceiverVfr, &values), &Settings::default());
        assert!(!h.findings.iter().any(|f| f.kind == Kind::Setup));
    }
}
#[test]
fn aliases_do_not_erase_source_quality_exclusions() {
    let f = fleet(Role::ReceiverVfr, &[99.; 2]);
    let mut settings = Settings::default();
    let before = replay_at(&f, &settings);
    let point = &before.sensors[0].points[1];
    settings.quality.insert(
        point.id.clone(),
        Choice {
            decision: Decision::Exclude,
            reason: "Bad reading".into(),
        },
    );
    settings.aliases.insert("Plane".into(), "Renamed".into());
    let h = replay_at(&f, &settings);
    assert_eq!(h.sensors[0].aircraft, "Renamed");
    assert_eq!(h.sensors[0].points[1].id, point.id);
    assert!(!h.sensors[0].points[1].qualified);
}

#[test]
fn generic_path_confirmation_expires_at_equipment_change() {
    let mut f = fleet(Role::PathVfr, &[50.; 4]);
    let mut settings = Settings::default();
    let id = obs(&mut f, 0).id.clone();
    settings.overrides.insert(
        id.clone(),
        Patch {
            confirmed: Some(true),
            installation: Some("Single path".into()),
            event_period: Some("initial".into()),
            ..Patch::default()
        },
    );
    for i in 0..4 {
        obs(&mut f, i).device = "Unspecified path".into();
        obs(&mut f, i).runs.push(Run {
            rule: "Path VFR low".into(),
            ..run(0., 10.)
        });
    }
    settings.equipment.push(Boundary {
        scope_id: id.clone(),
        first_flight_id: "F2".into(),
        start: f.flights[2].display_start.clone(),
        note: "New receiver".into(),
    });
    let h = replay_at(&f, &settings);
    assert_eq!(h.findings.len(), 1);
    assert_eq!(h.findings[0].queue, Queue::History);
    assert!(!h.sensors[0].points[2].qualified);

    settings
        .archived_limits
        .insert(period_key(&id, "initial"), settings.overrides[&id].clone());
    let replacement = settings.overrides.get_mut(&id).unwrap();
    replacement.event_period = Some("F2".into());
    replacement.installation = Some("Replacement receiver".into());
    let reconfigured = replay_at(&f, &settings);
    assert!(reconfigured.findings.contains(&h.findings[0]));
    assert!(reconfigured
        .findings
        .iter()
        .any(|finding| finding.opened == "F3" && finding.queue == Queue::Active));
}

#[test]
fn backfilled_noncritical_runs_preserve_the_read_target() {
    let mut f = fleet(Role::ReceiverVfr, &[90.; 4]);
    obs(&mut f, 2).runs.push(run(0., 5.));
    let mut settings = Settings::default();
    let h = replay_at(&f, &settings);
    let event = finding(&h, Kind::Event);
    settings.attention.insert(
        event.id.clone(),
        Attention {
            read_through: Some(event.severity),
            observed: BTreeSet::from([event.evidence[0].id.clone()]),
            ..Attention::default()
        },
    );
    obs(&mut f, 0).runs.push(run(5., 15.));
    let updated = replay_at(&f, &settings);
    assert_eq!(updated.unread, 0);
    assert_eq!(updated.findings[0].id, event.id);
    assert!(updated.findings[0].read);
}

#[test]
fn replacing_turbine_and_critical_limits_retains_original_breaches() {
    let mut f = fleet(Role::TurbineEgt, &[900., 920.]);
    let mut settings = Settings::default();
    let id = sensor_id("Plane", "EGT", "°C", Role::TurbineEgt);
    let limits = |hardware: &str, period: &str, threshold: f64| Patch {
        installation: Some(hardware.to_owned()),
        confirmed: Some(true),
        event_period: Some(period.to_owned()),
        event_enabled: Some(true),
        event_threshold: Some(threshold),
        event_seconds: Some(0.5),
        critical: Some(Critical {
            enabled: true,
            threshold: threshold + 20.,
            unit: "°C".into(),
            direction: Direction::Above,
            seconds: 0.5,
            hardware: hardware.to_owned(),
            period: period.to_owned(),
            provenance: "pilot".into(),
            ..Critical::default()
        }),
        ..Patch::default()
    };
    for (index, threshold) in [800., 850.].into_iter().enumerate() {
        let o = obs(&mut f, index);
        o.id.clone_from(&id);
        o.label = "EGT".into();
        o.unit = "°C".into();
        o.original_unit = "°C".into();
        o.runs = vec![
            Run {
                rule: "Turbine EGT".into(),
                threshold,
                value: 900.,
                ..run(1., 1.5)
            },
            Run {
                rule: "Critical".into(),
                threshold: threshold + 20.,
                value: 900.,
                severity: Severity::Critical,
                ..run(1., 1.5)
            },
        ];
    }
    let prior = limits("Original turbine", "initial", 800.);
    settings.overrides.insert(id.clone(), prior.clone());
    settings.equipment.push(Boundary {
        scope_id: "Plane".into(),
        first_flight_id: "F1".into(),
        start: f.flights[1].display_start.clone(),
        note: "Replaced turbine".into(),
    });
    let before = replay_at(&f, &settings);
    assert_eq!(before.findings.len(), 2);
    assert!(before.findings.iter().all(|f| f.queue == Queue::History));
    assert_eq!(before.unread, 0);

    settings
        .archived_limits
        .insert(period_key(&id, "initial"), prior);
    settings
        .overrides
        .insert(id.clone(), limits("New turbine", "F1", 850.));
    let after = replay_at(&f, &settings);
    assert_eq!(after.findings.len(), 4);
    assert_eq!(after.unread, 1); // Simultaneous independent limits, one incident.
    for old in &before.findings {
        assert!(after.findings.contains(old));
    }
    assert_eq!(after.sensors[0].rule.installation, "New turbine");
    assert_eq!(
        after.sensors[0].period_rules["initial"].installation,
        "Original turbine"
    );
    assert_eq!(after.sensors[0].points[0].runs[0].threshold, 800.);
    assert_eq!(after.sensors[0].points[1].runs[0].threshold, 850.);
    assert_eq!(after.sensors[0].points[0].runs[1].threshold, 820.);
    assert_eq!(after.sensors[0].points[1].runs[1].threshold, 870.);
    assert_eq!(
        settings
            .effective_at(
                "Plane",
                &id,
                Role::TurbineEgt,
                Group::Propulsion,
                &f.flights[0].display_start
            )
            .installation,
        "Original turbine"
    );
    assert_eq!(
        settings.effective_at(
            "Plane",
            &id,
            Role::TurbineEgt,
            Group::Propulsion,
            &f.flights[1].display_start
        ),
        after.sensors[0].rule
    );
}

#[test]
fn learning_needs_seven_clean_flights_after_the_reviewed_interval() {
    let mut f = scored(
        Role::ReceiverVfr,
        70.,
        &[99., 99., 99., 99., 99., 99., 99., 99., 99., 89.],
    );
    for i in 0..7 {
        obs(&mut f, i).runs.push(run(0., 4.));
    }
    let later = f.flights.split_off(9);
    let mut settings = Settings::default();
    let before = replay_at(&f, &settings);
    assert!(before.sensors[0]
        .points
        .iter()
        .all(|p| p.qualified && p.reference.is_empty()));
    let event = finding(&before, Kind::Event);
    for e in &event.evidence {
        settings.reviewed.insert(e.id.clone());
        settings
            .reviewed_through
            .insert(e.id.clone(), f.flights[8].display_start.clone());
    }
    f.flights.extend(later);
    let after = replay_at(&f, &settings);
    let points = &after.sensors[0].points;
    assert_eq!(&points[..9], &before.sensors[0].points);
    assert!(points[15].threshold.is_none());
    assert_eq!(points[16].reference, (9..16).collect::<Vec<_>>());
    assert_eq!(points[16].median, Some(99.));
    assert!(points[16].hit);
}

#[test]
fn event_freeze_holds_pending_members_but_comparisons_continue() {
    let mut f = scored(
        Role::ReceiverVfr,
        99.,
        &[99., 88., 88., 99., 99., 99., 99., 99., 99.],
    );
    obs(&mut f, 8).runs.push(run(0., 4.));
    let h = replay_at(&f, &Settings::default());
    let p = &h.sensors[0].points;
    assert!(p[8].hit && p[9].hit);
    assert_eq!(finding(&h, Kind::Trend).queue, Queue::History);
    assert_eq!(finding(&h, Kind::Event).queue, Queue::Active);
    assert_eq!(p[15].reference, (0..7).collect::<Vec<_>>());
}

#[test]
fn decimal_drift_at_the_margin_counts_without_rounding_near_misses() {
    let values: Vec<_> = (0..13).map(|i| 4.02 - 0.30 * i as f64 / 11.).collect();
    let h = replay_at(&fleet(Role::Rail, &values), &Settings::default());
    assert_eq!(finding(&h, Kind::Drift).opened, "F12");
    let h = replay_at(
        &scored(Role::Rail, 4.02, &[3.720000001]),
        &Settings::default(),
    );
    assert!(!h.sensors[0].points[7].hit);
}

#[test]
fn context_channels_require_an_applicable_monitor_for_in_range() {
    for role in [Role::Rssi, Role::ServoVoltage, Role::CellVoltage] {
        let mut f = fleet(role, &[5.]);
        let o = obs(&mut f, 0);
        o.raw_context.push(ContextValue {
            label: "Power".into(),
            value: Some(25.),
            unit: "mW".into(),
        });
        let id = o.id.clone();
        let mut settings = Settings::default();
        let h = replay_at(&f, &settings);
        assert_eq!(h.sensors[0].condition, Condition::ContextOnly);
        assert_eq!(h.sensors[0].points[0].raw_context[0].value, Some(25.));
        settings.overrides.insert(
            id.clone(),
            Patch {
                critical: Some(Critical {
                    enabled: true,
                    threshold: 2.,
                    unit: "%".into(),
                    direction: Direction::Below,
                    seconds: 1.,
                    hardware: "Test hardware".into(),
                    period: "initial".into(),
                    provenance: "pilot".into(),
                    ..Critical::default()
                }),
                ..Patch::default()
            },
        );
        assert_eq!(
            replay_at(&f, &settings).sensors[0].condition,
            Condition::InRange
        );
        settings
            .overrides
            .get_mut(&id)
            .unwrap()
            .critical
            .as_mut()
            .unwrap()
            .enabled = false;
        assert_eq!(
            replay_at(&f, &settings).sensors[0].condition,
            Condition::ContextOnly
        );
    }
}

#[test]
fn linked_calculations_keep_their_own_meanings_and_reference_members() {
    let mut f = fleet(Role::ReceiverVfr, &[98., 76.]);
    let mut settings = Settings::default();
    settings.aliases.insert("Old".into(), "Plane".into());
    for (i, (aircraft, meaning)) in [("Plane", "Link quality"), ("Old", "Path quality")]
        .into_iter()
        .enumerate()
    {
        f.flights[i].aircraft = aircraft.into();
        let o = obs(&mut f, i);
        o.id = sensor_id(aircraft, "A", "%", Role::Calculated);
        o.calculation = Some(meaning.into());
        settings.assignments.insert(
            o.id.clone(),
            Assignment {
                role: Role::ReceiverVfr,
                confirmed_meaning: meaning.into(),
                ..Assignment::default()
            },
        );
    }
    let h = replay_at(&f, &settings);
    assert_eq!(h.sensors.len(), 2);
    for (i, flight) in f.flights.iter().enumerate() {
        let o = &flight.summary.observations[0];
        let s = h.sensors.iter().find(|s| s.id == o.id).unwrap();
        assert_eq!(s.aircraft, "Plane");
        assert_eq!(s.calculation, o.calculation);
        assert_eq!(s.points[i].reference, vec![i]);
        assert!(!s.points[1 - i].qualified);
    }
}

#[test]
fn unverified_runs_neither_open_events_nor_break_or_recover_streaks() {
    let mut f = fleet(Role::PathVfr, &[50.; 5]);
    for i in 0..5 {
        let rule = if i == 0 || i == 2 {
            "Path VFR low"
        } else {
            "Path VFR low (unverified)"
        };
        obs(&mut f, i).runs.push(Run {
            rule: rule.into(),
            ..run(0., 10.)
        });
    }
    let h = replay_at(&f, &Settings::default());
    assert_eq!(h.findings.len(), 1);
    let item = finding(&h, Kind::Streak);
    assert_eq!(item.opened, "F2");
    assert_eq!(item.queue, Queue::Active);
    assert_eq!(item.evidence.len(), 2);
    assert_eq!(h.sensors[0].points[1].runs.len(), 1);
}

#[test]
fn verified_path_exposure_can_vote_when_sustained_extreme_is_unverified() {
    let mut f = fleet(Role::PathVfr, &[0.; 3]);
    for i in 0..3 {
        let o = obs(&mut f, i);
        o.reason = Some(UNVERIFIED_RF_WINDOW.into());
        o.runs.push(Run {
            rule: "Path VFR low".into(),
            ..run(50., 60.)
        });
    }
    obs(&mut f, 1).row_coverage = 0.7;
    let h = replay_at(&f, &Settings::default());
    assert_eq!(finding(&h, Kind::Streak).opened, "F2");
    assert!(h.sensors[0]
        .points
        .iter()
        .all(|p| !p.qualified && p.reference.is_empty()));
    let mut settings = Settings::default();
    explain(&f, &mut settings, 0);
    let explained = replay_at(&f, &settings);
    assert!(explained.findings.is_empty());
    assert_eq!(explained.sensors[0].points[0].runs.len(), 1);
}
