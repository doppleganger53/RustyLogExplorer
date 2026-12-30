//! Resolve every edit against the current native membership before replay.
//! The webview identifies a target, never a replacement history or rule set.
use super::*;

pub(super) fn prepare(
    db: &Connection,
    live: &Live,
    edit: Edit,
    preview: bool,
) -> Result<(Audit, Option<Change>, Vec<String>), String> {
    let snapshot = &live.snapshot;
    let mut draft = Draft {
        prior: snapshot,
        settings: snapshot.settings.clone(),
        affected: BTreeSet::new(),
        warnings: vec![],
    };
    let previous = snapshot.undo.clone();
    let (label, inverse) = if let Edit::Undo { change_id } = &edit {
        if previous.as_ref().map(|u| &u.id) != Some(change_id) {
            return Err(STALE.into());
        }
        let prior = cached::inverse(db, &live.scope, change_id)?;
        if prior.change.id != *change_id || prior.after != snapshot.settings {
            return Err(STALE.into());
        }
        draft.settings = prior.before;
        draft.affected = prior.affected;
        // A fleet override may have reached additional aircraft since the
        // original edit. Recompute those histories on its inverse as well.
        for sensor in &snapshot.health.sensors {
            if draft.settings.overrides.get(&sensor.fleet_scope)
                != snapshot.settings.overrides.get(&sensor.fleet_scope)
            {
                if !snapshot.fleet.incomplete.is_empty() {
                    return Err("Finish scanning the fleet before reverting a fleet rule.".into());
                }
                draft.affected.insert(sensor.aircraft.clone());
            }
        }
        ("Undo", Some(prior.previous))
    } else {
        (draft.apply(&edit)?, None)
    };
    if !preview && draft.settings == snapshot.settings {
        return Err("There are no changes to apply.".into());
    }
    if draft.affected.is_empty() {
        return Err(STALE.into());
    }
    for name in &snapshot.fleet.incomplete {
        if draft.affected.contains(name)
            || draft.affected.contains(canonical(&draft.settings, name))
            || draft.affected.contains(canonical(&snapshot.settings, name))
        {
            return Err("Wait for the affected aircraft to finish scanning before editing.".into());
        }
    }
    let change = Change {
        id: key((&live.scope, live.version, &edit)),
        label: label.into(),
    };
    let undo = inverse.unwrap_or_else(|| Some(change.clone()));
    let audit = Audit {
        change,
        edit,
        affected: draft.affected,
        before: snapshot.settings.clone(),
        after: draft.settings,
        previous,
    };
    Ok((audit, undo, draft.warnings))
}

struct Draft<'a> {
    prior: &'a Snapshot,
    settings: Settings,
    affected: BTreeSet<String>,
    warnings: Vec<String>,
}

fn canonical<'a>(settings: &'a Settings, aircraft: &'a str) -> &'a str {
    settings
        .aliases
        .get(aircraft)
        .map_or(aircraft, String::as_str)
}

fn choice(map: &mut BTreeMap<String, Choice>, id: &str, decision: Decision, reason: &str) {
    if decision == Decision::Inherit {
        map.remove(id);
    } else {
        map.insert(
            id.to_owned(),
            Choice {
                decision,
                reason: reason.trim().into(),
            },
        );
    }
}

fn unique(ids: &[String]) -> Result<(), String> {
    if ids.is_empty() || ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
        return Err("Choose one or more distinct items.".into());
    }
    Ok(())
}

impl<'a> Draft<'a> {
    fn sensor(&mut self, id: &str) -> Result<&'a Sensor, String> {
        let s = self
            .prior
            .health
            .sensors
            .iter()
            .find(|s| s.id == id)
            .ok_or(STALE)?;
        self.affected.insert(s.aircraft.clone());
        Ok(s)
    }

    fn flight(&self, id: &str) -> Result<&'a Flight, String> {
        self.prior
            .fleet
            .flights
            .iter()
            .find(|f| f.id == id && f.reason.is_none())
            .ok_or_else(|| STALE.into())
    }

    fn latest(&self, aircraft: &str) -> Result<&'a str, String> {
        self.prior
            .fleet
            .flights
            .iter()
            .filter(|f| {
                f.reason.is_none() && canonical(&self.prior.settings, &f.aircraft) == aircraft
            })
            .map(|f| f.display_start.as_str())
            .max()
            .ok_or_else(|| STALE.into())
    }

    fn apply(&mut self, edit: &Edit) -> Result<&'static str, String> {
        match edit {
            Edit::Quality {
                sensor_id,
                flight_id,
                decision,
                reason,
            } => {
                let sensor = self.sensor(sensor_id)?;
                let flight = self.flight(flight_id)?;
                let point = sensor
                    .points
                    .iter()
                    .find(|p| p.flight_id == flight.id)
                    .ok_or(STALE)?;
                if point.raw.is_none()
                    && point.sustained.is_none()
                    && *decision != Decision::Inherit
                {
                    return Err("Select a flight with a recorded reading.".into());
                }
                choice(&mut self.settings.quality, &point.id, *decision, reason);
                Ok(if *decision == Decision::Explainable {
                    "Mark explained"
                } else {
                    "Reading quality"
                })
            }
            Edit::Qualify {
                aircraft_id,
                flight_id,
                decision,
                reason,
            } => {
                let flight = self.flight(flight_id)?;
                let name = canonical(&self.settings, &flight.aircraft);
                if (aircraft_id != &flight.aircraft && aircraft_id != name)
                    || !matches!(decision, Decision::Inherit | Decision::Include)
                {
                    return Err(
                        "Select the flight's aircraft and choose Include or Inherit.".into(),
                    );
                }
                self.affected.insert(name.to_owned());
                choice(&mut self.settings.qualified, flight_id, *decision, reason);
                Ok("Flight qualification")
            }
            Edit::Configure { scope_id, patch } => {
                self.configure(scope_id, patch)?;
                Ok("Rule settings")
            }
            Edit::ConfigureMany { updates } => {
                unique(
                    &updates
                        .iter()
                        .map(|u| u.scope_id.clone())
                        .collect::<Vec<_>>(),
                )?;
                for update in updates {
                    self.configure(&update.scope_id, &update.patch)?;
                }
                Ok("Rule settings")
            }
            Edit::Equipment {
                scope_id,
                first_flight_id,
                note,
                proposal_id,
            } => {
                self.equipment(scope_id, first_flight_id, note, proposal_id.as_deref())?;
                Ok("Equipment change")
            }
            Edit::Attention {
                finding_id,
                action,
                expiry,
            } => {
                self.attention(finding_id, *action, *expiry)?;
                Ok("Attention settings")
            }
            Edit::ReviewEvent {
                event_id,
                observed_evidence_ids,
            } => {
                let event = self
                    .prior
                    .health
                    .findings
                    .iter()
                    .find(|f| {
                        f.id == *event_id && f.kind == Kind::Event && f.queue != Queue::History
                    })
                    .ok_or(STALE)?;
                unique(observed_evidence_ids)?;
                let available: BTreeSet<_> = event.evidence.iter().map(|e| &e.id).collect();
                if observed_evidence_ids
                    .iter()
                    .any(|id| !available.contains(id) || self.settings.reviewed.contains(id))
                {
                    return Err(STALE.into());
                }
                self.affected.insert(event.aircraft.clone());
                let through = self.latest(&event.aircraft)?;
                for id in observed_evidence_ids {
                    self.settings.reviewed.insert(id.clone());
                    self.settings
                        .reviewed_through
                        .insert(id.clone(), through.to_owned());
                    self.settings
                        .review_batches
                        .insert(id.clone(), event_id.clone());
                }
                Ok("Event review")
            }
            Edit::Assign {
                calculation_ids,
                group,
                confirmed_meaning,
                role,
                defaults,
            } => {
                unique(calculation_ids)?;
                let meaning = confirmed_meaning.trim();
                let mut formulas = BTreeSet::new();
                for id in calculation_ids {
                    let sensor = self.sensor(id)?;
                    if sensor.calculation.is_none()
                        || !signals::assignable(&sensor.unit, *role)
                        || (*role != Role::Calculated && *group != role.group())
                    {
                        return Err(
                            "Choose a compatible calculated channel, group and unit.".into()
                        );
                    }
                    formulas.insert((&sensor.unit, &sensor.calculation));
                    if meaning.is_empty() {
                        if defaults.is_some() || self.settings.assignments.remove(id).is_none() {
                            return Err("Confirm the meaning of the calculation.".into());
                        }
                        continue;
                    }
                    if let Some(patch) = defaults {
                        validate(patch, None)?;
                        if !patch.reset.is_empty() {
                            return Err("Choose explicit defaults for the calculation.".into());
                        }
                    }
                    self.settings.assignments.insert(
                        id.clone(),
                        Assignment {
                            group: *group,
                            confirmed_meaning: meaning.into(),
                            role: *role,
                            defaults: defaults.clone(),
                        },
                    );
                }
                if formulas.len() != 1 {
                    return Err(
                        "Keep calculations with different formulas or units separate.".into(),
                    );
                }
                Ok("Calculated sensor assignment")
            }
            Edit::LinkHistory {
                source_ids,
                canonical_id,
                resolution,
            } => {
                self.link(source_ids, canonical_id, resolution)?;
                Ok("Linked aircraft histories")
            }
            Edit::ResolveSource {
                conflict_id,
                flight_id,
            } => {
                let conflict = self
                    .prior
                    .fleet
                    .conflicts
                    .iter()
                    .find(|c| c.id == *conflict_id)
                    .ok_or(STALE)?;
                let target = canonical(&self.settings, &conflict.aircraft);
                self.affected.insert(target.to_owned());
                if let Some(id) = flight_id {
                    if !conflict.options.iter().any(|f| f.id == *id) {
                        return Err(STALE.into());
                    }
                    self.settings
                        .sources
                        .insert(conflict_id.clone(), id.clone());
                } else {
                    self.settings.sources.remove(conflict_id);
                }
                Ok("Source selection")
            }
            Edit::Undo { .. } => unreachable!(),
        }
    }

    fn configure(&mut self, scope: &str, patch: &Patch) -> Result<(), String> {
        let mut found = false;
        for sensor in &self.prior.health.sensors {
            if scope != sensor.id && scope != sensor.fleet_scope && scope != sensor.aircraft_scope {
                continue;
            }
            found = true;
            self.affected.insert(sensor.aircraft.clone());
            if scope == sensor.fleet_scope && !self.prior.fleet.incomplete.is_empty() {
                return Err("Finish scanning the fleet before changing a fleet rule.".into());
            }
            validate(patch, (scope == sensor.id).then_some(sensor))?;
            if sensor.role == Role::TurbineEgt
                && scope != sensor.id
                && (patch.event_enabled.is_some()
                    || patch.event_threshold.is_some()
                    || patch.event_seconds.is_some())
            {
                return Err("Configure turbine limits for one sensor and equipment period.".into());
            }
        }
        if !found {
            return Err(STALE.into());
        }
        let entry = self.settings.overrides.entry(scope.to_owned()).or_default();
        entry.merge(patch)?;
        if *entry == Patch::default() {
            self.settings.overrides.remove(scope);
        }
        if let Some(sensor) = self
            .prior
            .health
            .sensors
            .iter()
            .find(|s| s.id == scope && period_bound(s))
        {
            let rule = self
                .settings
                .effective(&sensor.aircraft, scope, sensor.role);
            let current = sensor.points.last().map(|p| &p.period);
            if rule.confirmed
                && (rule.installation.trim().is_empty() || current != Some(&rule.event_period))
            {
                return Err(
                    "Describe and confirm the installation for this equipment period.".into(),
                );
            }
            if sensor.role == Role::TurbineEgt
                && rule.event_enabled
                && (patch.event_enabled.is_some()
                    || patch.event_threshold.is_some()
                    || patch.event_seconds.is_some()
                    || current == Some(&rule.event_period))
                && (!rule.confirmed
                    || rule.event_threshold.is_none()
                    || rule.event_seconds.is_none())
            {
                return Err(
                    "Confirm the turbine, current equipment period, temperature and exposure."
                        .into(),
                );
            }
        }
        Ok(())
    }

    fn equipment(
        &mut self,
        scope: &str,
        first: &str,
        note: &str,
        proposal: Option<&str>,
    ) -> Result<(), String> {
        let flight = self.flight(first)?;
        let aircraft = canonical(&self.settings, &flight.aircraft);
        let matches = |s: &Sensor, id: &str| id == s.id || id == s.group_scope || id == s.aircraft;
        let sensors: Vec<_> = self
            .prior
            .health
            .sensors
            .iter()
            .filter(|s| s.aircraft == aircraft && matches(s, scope))
            .collect();
        if sensors.is_empty() {
            return Err(STALE.into());
        }
        if let Some(id) = proposal {
            if !self.prior.health.findings.iter().any(|f| {
                f.kind == Kind::Setup
                    && f.id == id
                    && f.queue != Queue::History
                    && f.opened == first
                    && sensors.iter().any(|s| s.id == f.sensor_id)
            }) {
                return Err(STALE.into());
            }
        }
        for boundary in &self.settings.equipment {
            if !sensors.iter().any(|s| matches(s, &boundary.scope_id)) {
                continue;
            }
            let previous = self.flight(&boundary.first_flight_id).map_err(|_| {
                "The previous equipment change flight is unavailable. Restore it or undo the change."
            })?;
            if previous.display_start >= flight.display_start {
                return Err("Choose a flight after the last equipment change.".into());
            }
        }
        self.affected.insert(aircraft.to_owned());
        // Keep the prior absence of a limit too. Configuring a replacement
        // must not create a historical breach on the previous installation.
        for sensor in sensors {
            let period = &sensor.points.last().ok_or(STALE)?.period;
            let rule = &sensor.rule;
            let mut archived = Patch {
                critical: rule.critical.clone(),
                confirmed: Some(rule.confirmed),
                installation: Some(rule.installation.clone()),
                ..Default::default()
            };
            if period_bound(sensor) {
                archived.event_period = Some(rule.event_period.clone());
                if sensor.role == Role::TurbineEgt {
                    archived.event_enabled = Some(rule.event_enabled);
                    archived.event_threshold = rule.event_threshold;
                    archived.event_seconds = rule.event_seconds;
                }
                if let Some(local) = self.settings.overrides.get_mut(&sensor.id) {
                    local.confirmed = None;
                    local.installation = None;
                    if *local == Patch::default() {
                        self.settings.overrides.remove(&sensor.id);
                    }
                }
            }
            self.settings
                .archived_limits
                .insert(period_key(&sensor.id, period), archived);
        }
        self.settings.equipment.push(Boundary {
            scope_id: scope.into(),
            first_flight_id: first.into(),
            start: flight.display_start.clone(),
            note: note.trim().into(),
        });
        Ok(())
    }

    fn attention(&mut self, id: &str, action: Action, expiry: Option<i64>) -> Result<(), String> {
        let finding = self
            .prior
            .health
            .findings
            .iter()
            .find(|f| f.id == id && f.queue != Queue::History);
        let sensor = self.sensor(finding.map_or(id, |f| &f.sensor_id))?;
        let latest = self.latest(&sensor.aircraft)?;
        if expiry.is_some() && action != Action::Snooze {
            return Err("Only a snooze has an expiry.".into());
        }
        match action {
            Action::Pause | Action::Resume => {
                let active = self
                    .settings
                    .pauses
                    .iter_mut()
                    .find(|p| p.sensor_id == sensor.id && p.end.is_none());
                match (action, active) {
                    (Action::Pause, None) => self.settings.pauses.push(Pause {
                        sensor_id: sensor.id.clone(),
                        start: latest.to_owned(),
                        end: None,
                    }),
                    (Action::Resume, Some(p)) => {
                        p.end = Some(latest.max(p.start.as_str()).to_owned())
                    }
                    _ => return Err(STALE.into()),
                }
            }
            Action::Mute | Action::Unmute => {
                let entry = self
                    .settings
                    .attention
                    .entry(sensor.id.clone())
                    .or_default();
                entry.muted = action == Action::Mute;
                if *entry == Attention::default() {
                    self.settings.attention.remove(&sensor.id);
                }
            }
            _ => {
                let item = finding.ok_or(STALE)?;
                let state = self.settings.attention.entry(item.id.clone()).or_default();
                match action {
                    Action::Acknowledge => state.acknowledged = Some(item.severity),
                    Action::Unacknowledge => state.acknowledged = None,
                    Action::Snooze => {
                        if expiry.is_some_and(|time| time <= chrono::Utc::now().timestamp_millis())
                        {
                            return Err("Choose a future snooze date.".into());
                        }
                        state.until = expiry;
                        state.flights = expiry.is_none().then_some(5);
                        state.since = latest.to_owned();
                        state.observed = item.evidence.iter().map(|e| e.id.clone()).collect();
                    }
                    Action::Wake => {
                        state.until = None;
                        state.flights = None;
                        state.since.clear();
                        state.observed.clear();
                    }
                    _ => unreachable!(),
                }
                if *state == Attention::default() {
                    self.settings.attention.remove(&item.id);
                }
            }
        }
        Ok(())
    }

    fn link(&mut self, ids: &[String], target: &str, resolution: &str) -> Result<(), String> {
        unique(ids)?;
        self.affected.insert(target.to_owned());
        if resolution == "unlink" {
            // Recorded links remain reversible after either profile is no
            // longer in the library. Only the persisted pair may be removed.
            for id in ids {
                if self.settings.aliases.get(id).map(String::as_str) != Some(target) {
                    return Err(STALE.into());
                }
                self.affected.insert(id.clone());
                self.settings.aliases.remove(id);
            }
            return Ok(());
        }
        let fleet = &self.prior.fleet;
        let known = |name: &str| fleet.aircraft.iter().any(|a| a == name);
        if resolution != "link" || !known(target) || self.settings.aliases.contains_key(target) {
            return Err(STALE.into());
        }
        for id in ids {
            if id == target
                || !known(id)
                || self.settings.aliases.contains_key(id)
                || self.settings.aliases.values().any(|name| name == id)
            {
                return Err("Choose distinct aircraft without a circular link.".into());
            }
            self.affected.insert(id.clone());
            self.settings.aliases.insert(id.clone(), target.to_owned());
        }
        self.warnings.push(format!("Linked sensors use the rules and installation details for {target}. Source settings remain available when unlinked."));
        let mut labels = BTreeSet::new();
        let mut shared = BTreeSet::new();
        for sensor in &self.prior.health.sensors {
            if sensor.calculation.is_some()
                && self.affected.contains(&sensor.aircraft)
                && !labels.insert(&sensor.label)
            {
                shared.insert(sensor.label.as_str());
            }
        }
        if !shared.is_empty() {
            self.warnings.push(format!("Calculated channels with matching names keep separate histories and assignments, including {}.", shared.into_iter().collect::<Vec<_>>().join(", ")));
        }
        let boundaries = self
            .settings
            .equipment
            .iter()
            .filter(|b| {
                self.prior.health.sensors.iter().any(|s| {
                    self.affected.contains(&s.aircraft)
                        && (s.aircraft == b.scope_id
                            || s.group_scope == b.scope_id
                            || s.id == b.scope_id)
                })
            })
            .count();
        if boundaries > 0 {
            self.warnings.push(format!("{boundaries} equipment changes belong to these histories. Linked sensors use the destination periods. Source periods are preserved separately."));
        }
        Ok(())
    }
}

fn period_bound(sensor: &Sensor) -> bool {
    sensor.role == Role::TurbineEgt
        || (sensor.role == Role::PathVfr && sensor.device.starts_with("Unspecified path"))
}

fn validate(patch: &Patch, sensor: Option<&Sensor>) -> Result<(), String> {
    if [patch.absolute, patch.minimum_scale, patch.fraction]
        .into_iter()
        .flatten()
        .any(|x| !x.is_finite() || x < 0.)
        || patch
            .minimum_duration
            .is_some_and(|x| !(0.0..=86400.0).contains(&x))
        || patch.event_seconds.is_some_and(|x| !duration(x))
        || patch.event_threshold.is_some_and(|x| !x.is_finite())
    {
        return Err("Use nonnegative margins and a positive exposure no longer than a day.".into());
    }
    if (patch.confirmed.is_some() || patch.installation.is_some()) && sensor.is_none() {
        return Err("Confirm the installation for a specific sensor.".into());
    }
    if patch.event_period.is_some() && !sensor.is_some_and(period_bound) {
        return Err("Bind an equipment period to one turbine or confirmed VFR path.".into());
    }
    if let Some(c) = &patch.critical {
        let s = sensor.ok_or("A Critical limit must be bound to one sensor.")?;
        if c.hardware.trim().is_empty()
            || c.unit.trim().is_empty()
            || c.unit != s.unit
            || !duration(c.seconds)
            || !c.threshold.is_finite()
            || s.points.last().map(|p| &p.period) != Some(&c.period)
            || !matches!(c.provenance.as_str(), "pilot" | "manufacturer")
            || (c.provenance == "manufacturer" && c.note.trim().is_empty())
        {
            return Err("Specify hardware, current period, sensor units, exposure and a source for the Critical limit.".into());
        }
    }
    Ok(())
}

fn duration(x: f64) -> bool {
    x > 0. && x <= 86400.
}
