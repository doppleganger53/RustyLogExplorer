//! Import v1 choices only. Historical raw locks and review identities remain
//! in the original tables and the revision-stamped import archive.
use super::super::Rule;
use super::*;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Original {
    pub preferences: Preferences,
    pub seen: BTreeMap<String, String>,
    pub transitions: BTreeSet<Event>,
}

pub(super) fn read(db: &Connection, scope: &str, revision: i64) -> Result<Original, String> {
    let bytes: Vec<u8> = db.query_row(
        "SELECT contents FROM trend_preferences WHERE scope=?1 AND schema_version=1 AND revision=?2",
        params![scope,revision], |r| r.get(0)
    ).map_err(|_| "Cannot verify the previous Trends settings version.")?;
    let original: Original = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Cannot read previous Trends settings: {e}"))?;
    let rules = &original.preferences.rules;
    if !(3..=5).contains(&rules.repeat)
        || !rules.defaults.keys().eq(Rules::default().defaults.keys())
        || rules
            .defaults
            .values()
            .chain(rules.overrides.values())
            .any(|r| !r.limit.is_finite() || r.limit <= 0.0)
    {
        return Err("Invalid previous Trends rules. The original settings were preserved.".into());
    }
    Ok(original)
}

fn roles(metric: Metric) -> &'static [Role] {
    use Role::*;
    match metric {
        Metric::ServoCurrent => &[ServoCurrent],
        Metric::ServoTemperature => &[ServoTemperature],
        Metric::EscTemperature => &[EscTemperature],
        Metric::PackVoltage => &[PackVoltage],
        Metric::Rpm => &[Rpm],
        Metric::Vfr => &[ReceiverVfr, PathVfr],
        Metric::ReceiverVoltage => &[Rail],
        Metric::CellVoltage => &[CellVoltage],
        Metric::Rssi => &[Rssi],
    }
}

fn patch(metric: Metric, rule: &Rule) -> Patch {
    let mut result = Patch {
        enabled: Some(rule.enabled),
        ..Default::default()
    };
    match metric {
        Metric::ServoCurrent | Metric::Rpm | Metric::PackVoltage => {
            result.fraction = Some(rule.limit / 100.0)
        }
        Metric::ServoTemperature | Metric::EscTemperature => {
            result.absolute = Some(rule.limit * 5.0 / 9.0)
        }
        _ => result.absolute = Some(rule.limit),
    }
    result
}

impl Original {
    pub(super) fn translate(&self, fleet: &Fleet, data: &mut Stored) {
        let prefs = &self.preferences;
        let defaults = Rules::default();
        let settings = &mut data.settings;
        data.notices.push("Previous readings and reviews are archived. References now use sustained measurements.".into());
        if prefs.rules.repeat != defaults.repeat {
            data.notices.push("Your previous repeat count is archived. Rolling and consecutive rules now have separate opening criteria.".into());
        }
        for (&metric, rule) in &prefs.rules.defaults {
            if defaults.defaults.get(&metric) == Some(rule) {
                continue;
            }
            for &role in roles(metric) {
                settings
                    .overrides
                    .insert(scope_id(None, role), patch(metric, rule));
            }
        }
        let active: BTreeSet<_> = fleet
            .flights
            .iter()
            .flat_map(|f| f.summary.observations.iter().map(|o| &o.id))
            .collect();
        let mut ambiguous = 0;
        for (id, series) in &prefs.periods {
            let Some(info) = series.iter().rev().find(|p| p.metric.is_some()) else {
                ambiguous += 1;
                continue;
            };
            let metric = info.metric.unwrap();
            if !roles(metric)
                .iter()
                .any(|&role| sensor_id(&info.aircraft, &info.label, &info.unit, role) == *id)
            {
                ambiguous += 1;
                continue;
            }
            if let Some(rule) = prefs.rules.overrides.get(id) {
                settings.overrides.insert(id.clone(), patch(metric, rule));
            }
            let mut prior = "initial";
            for period in series {
                let Some(first) = period.start.as_ref() else {
                    continue;
                };
                let start = fleet
                    .flights
                    .iter()
                    .find(|f| &f.id == first)
                    .map(|f| f.display_start.clone())
                    .or_else(|| period.start_date.clone())
                    .unwrap_or_default();
                settings.archived_limits.insert(
                    period_key(id, prior),
                    Patch {
                        confirmed: Some(false),
                        installation: Some(String::new()),
                        ..Default::default()
                    },
                );
                settings.equipment.push(Boundary {
                    scope_id: id.clone(),
                    first_flight_id: first.clone(),
                    start,
                    note: "Imported equipment change".into(),
                });
                prior = first;
            }
            if (!active.contains(id) || matches!(metric, Metric::Rssi | Metric::CellVoltage))
                && (prefs.rules.overrides.contains_key(id)
                    || series.len() > 1
                    || prefs.omitted.contains_key(id))
            {
                ambiguous += 1;
            }
        }
        for (id, omitted) in &prefs.omitted {
            for flight in omitted {
                settings.quality.insert(
                    point_id(id, flight),
                    Choice {
                        decision: Decision::Exclude,
                        reason: "Imported exclusion".into(),
                    },
                );
            }
        }
        ambiguous += prefs
            .rules
            .overrides
            .keys()
            .filter(|id| !prefs.periods.contains_key(*id))
            .count();
        if ambiguous > 0 {
            data.notices.push(format!("{ambiguous} previous channel settings need review. Their original identities and evidence are preserved."));
        }
    }

    pub(super) fn suppress_duplicates(&self, health: &mut Health, data: &mut Stored) {
        // Reviewed raw extrema are not evidence that a new sustained event
        // was reviewed. Keep historical incidents visible without a new badge.
        for finding in &mut health.findings {
            if finding.queue != Queue::History
                && self.seen.contains_key(&finding.latest)
                && finding
                    .evidence
                    .iter()
                    .all(|e| self.seen.contains_key(&e.flight_id))
            {
                data.settings
                    .attention
                    .entry(finding.id.clone())
                    .or_default()
                    .acknowledged = Some(finding.severity);
                finding.acknowledged = true;
            }
        }
        health::sort(health);
    }
}
