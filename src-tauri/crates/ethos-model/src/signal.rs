use super::{Dependencies, Field, Model, PhysicalSource, ReferenceStatus, Value};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalNodeKind {
    Control,
    Mix,
    Output,
    Source,
    Logic,
    Function,
    Curve,
    Variable,
    Trim,
    Mode,
    Sensor,
    Timer,
    Widget,
    Rf,
    Trainer,
    Lua,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SignalNode {
    pub id: String,
    pub kind: SignalNodeKind,
    pub label: String,
    pub setting: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalRole {
    Value,
    Activation,
    Modifier,
    Destination,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalStatus {
    Resolved,
    Missing,
    Unresolved,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SignalLink {
    pub from: String,
    pub to: String,
    pub role: SignalRole,
    /// The exact saved setting that establishes the link. A channel range has several endpoints.
    pub field: String,
    pub status: SignalStatus,
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SignalDecodeStop {
    pub path: String,
    pub reason: String,
    pub offset: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalCoverage {
    /// None when the decoder did not reach the stored mix count.
    pub declared_mixes: Option<usize>,
    /// Records decoded through their end, including mixes with unmodeled relationships.
    pub decoded_mixes: usize,
    /// Only gaps in signal flow, in saved order. Opaque parameter spans
    /// can overlap decoded links and do not alone make a mix partial.
    pub partial_mixes: Vec<String>,
    pub partial_mix_reasons: BTreeMap<String, Vec<String>>,
    pub stop: Option<SignalDecodeStop>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SignalGraph {
    pub nodes: Vec<SignalNode>,
    pub links: Vec<SignalLink>,
    pub coverage: SignalCoverage,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignalDirection {
    Forward,
    Backward,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SignalTrace<'a> {
    pub nodes: BTreeSet<&'a str>,
    pub fields: BTreeSet<&'a str>,
}

impl SignalGraph {
    /// Follow the saved links in a single direction, retaining branch and cycle edges.
    pub fn trace(&self, start: &str, direction: SignalDirection) -> Option<SignalTrace<'_>> {
        let start = self.nodes.iter().find(|node| node.id == start)?.id.as_str();
        let mut adjacent = BTreeMap::<&str, Vec<(&str, &str)>>::new();
        for link in &self.links {
            let (from, to) = match direction {
                SignalDirection::Forward => (&link.from, &link.to),
                SignalDirection::Backward => (&link.to, &link.from),
            };
            adjacent.entry(from).or_default().push((to, &link.field));
        }
        let mut trace = SignalTrace {
            nodes: BTreeSet::from([start]),
            fields: BTreeSet::new(),
        };
        let mut pending = vec![start];
        while let Some(node) = pending.pop() {
            if let Some(edges) = adjacent.get(node) {
                for &(target, field) in edges {
                    trace.fields.insert(field);
                    if trace.nodes.insert(target) {
                        pending.push(target);
                    }
                }
            }
        }
        Some(trace)
    }
}

pub(crate) fn completed_sensor_fields(
    fields: &[Field],
    coverage: super::TelemetryCoverage,
) -> Vec<Field> {
    let super::TelemetryCoverage::Partial {
        decoded_records, ..
    } = coverage
    else {
        return Vec::new();
    };
    // The failing record can have a decoded name and sources too.
    fields
        .iter()
        .filter(|field| {
            field
                .path
                .strip_prefix("telemetry.sensors[")
                .and_then(|path| path.split_once(']'))
                .and_then(|(slot, _)| slot.parse::<u16>().ok())
                .is_some_and(|slot| slot < decoded_records)
        })
        .cloned()
        .map(|mut field| {
            field.editable = false;
            field
        })
        .collect()
}

impl Model {
    /// Preserve file order and individual uses. The dependency graph instead
    /// points from each referring owner to its stored target, even for inputs.
    pub fn signal_graph(&self) -> SignalGraph {
        let fields = self.fields.iter().chain(&self.signal_sensor_fields);
        let dependencies = self.dependencies_with_fields(fields.clone());
        let mut stored = BTreeMap::<_, Vec<_>>::new();
        for link in &dependencies.links {
            stored.entry(link.field.as_str()).or_default().push(link);
        }
        let complete_mixes: BTreeSet<_> = self
            .records
            .iter()
            .filter(|record| record.path.starts_with("mixes["))
            .map(|record| record.path.as_str())
            .collect();
        // Key 17 was driven on the AW with a saved Flaps mix. A standalone
        // substitution in the airplane wizard did not produce that response.
        let aw_flap_coupling = self.board == 0x1381
            && self.bytes[5..8] == [0, 1, 37]
            && self.fields.iter().any(|f| {
                matches!(f.typed, Value::Enum { raw: 7, .. })
                    && f.path
                        .strip_suffix(".key")
                        .is_some_and(|id| complete_mixes.contains(id))
            });
        let unverified_writes: BTreeSet<_> = self
            .fields
            .iter()
            .filter_map(|field| {
                if !field.path.starts_with("mixes[") {
                    return None;
                }
                // Keep the recorded targets inspectable, even when firmware
                // rejects the entire write or the operation is unknown.
                if let Some((id, _)) = super::modern::unverified_destinations(self, field) {
                    return Some(id);
                }
                field
                    .path
                    .strip_suffix(".operation")
                    .filter(|_| field.is_unresolved_enum())
            })
            .collect();
        let modes: Vec<_> = self
            .records
            .iter()
            .filter(|r| r.path.starts_with("flight_modes["))
            .collect();
        let uncertain_trainers: BTreeSet<_> = self
            .fields
            .iter()
            .filter_map(|field| {
                let id = field.path.strip_suffix(".mode")?;
                (id.starts_with("trainer.") && field.is_unresolved_enum()).then_some(id)
            })
            .collect();
        let mut nodes = BTreeMap::new();
        let mut first_fields = BTreeMap::new();
        let mut stick = None;
        let mut paired_flaps = BTreeSet::new();
        let rs_flaps = self.board == 0x1581 && self.bytes[5..8] == [0, 1, 34];
        let mut stock_trim_key = None;
        // Reversing cross-trim assignments left the four functional trim
        // values consumed by the mixes unchanged on these profiles.
        let functional_trims = matches!(
            (self.board, &self.bytes[5..8]),
            (0x0581 | 0x1581, [0, 1, 35])
                | (0x0581 | 0x1381 | 0x1581, [0, 1, 37])
                | (0x1581, [0, 2, 20 | 22])
        );
        // Earlier native controls measured the four stock airplane mixes.
        let stock_trim_profile = matches!(
            (self.board, &self.bytes[5..8]),
            (0x0581, [0, 1, 23 | 28 | 31 | 33]) | (0x0581 | 0x1381 | 0x1581, [0, 1, 34])
        );
        // Additional 1.6.3 controls used only Flybarless and Multirotor on X20S.
        let fixed_trim_keys = if self.board == 0x0581 && self.bytes[5..8] == [0, 1, 34] {
            let raw = |path| match self.field(path)?.typed {
                Value::Enum { raw, .. } => Some(raw),
                _ => None,
            };
            match (raw("model.type"), raw("model.swash_type")) {
                (Some(2), Some(0)) => Some(8..=10),
                (Some(3), _) => Some(12..=14),
                _ => None,
            }
        } else {
            None
        };
        let mut links = Vec::new();
        let mut partial_mixes = Vec::new();
        let mut partial_mix_reasons = BTreeMap::<String, Vec<String>>::new();
        let mut gap = |id: &str, reason: &str| {
            let reasons = partial_mix_reasons.entry(id.to_owned()).or_insert_with(|| {
                partial_mixes.push(id.to_owned());
                Vec::new()
            });
            if !reasons.iter().any(|r| r == reason) {
                reasons.push(reason.to_owned());
            }
        };

        for field in fields {
            if field.path.starts_with("cross_trims[") {
                continue;
            }
            // A modern model has distinct cable and Bluetooth configurations.
            let id = match field.path.rsplit_once('.') {
                Some((parent @ ("trainer.cable" | "trainer.bluetooth"), _)) => parent.to_owned(),
                _ if field.path == "trims.instant_trim"
                    && matches!(field.typed, Value::Source { .. }) =>
                {
                    field.path.clone()
                }
                _ => self.dependency_object(&field.path),
            };
            let leaf = &field.path[id.len()..];
            let Some(kind) = object_kind(&id) else {
                continue;
            };
            first_fields.entry(id.clone()).or_insert(&field.path);
            let mut verified_flap_coupling = aw_flap_coupling;
            if kind == SignalNodeKind::Mix {
                let complete = complete_mixes.contains(id.as_str());
                if !complete {
                    // A known header is discoverable even when the body stopped
                    // early. Do not infer routes across that incomplete record.
                    if leaf == ".key" {
                        gap(&id, "Mix record incomplete");
                        nodes.insert(id.clone(), object_node(&id, kind, &dependencies));
                    }
                    continue;
                }
                // An unset operand or channel zero is a decoded choice. Test
                // the stored selector, not the number of incoming edges.
                match (leaf, &field.typed) {
                    (".key", Value::Enum { raw: 7, .. }) if rs_flaps => {
                        paired_flaps.extend(flap_pair(self, &id));
                    }
                    (".key", Value::Enum { raw: 17, .. }) => {
                        // The matching native control had an earlier Flaps write to both destinations.
                        verified_flap_coupling |= rs_flaps
                            && flap_pair(self, &id).is_some_and(|p| paired_flaps.contains(&p))
                            && plane_flap_coupling(self, &id);
                        if !verified_flap_coupling {
                            gap(&id, "Implicit input unverified");
                        }
                    }
                    // A newer radio supplies a default selector on conversion.
                    // It does not prove which trim the original profile used.
                    (".key", Value::Enum { raw: 16, .. }) if self.bytes[5..8] == [0, 0, 51] => {
                        gap(&id, "Throttle input trim unverified in 0.0.51")
                    }
                    (".low_position_trim", _) if field.is_unresolved_enum() => {
                        gap(&id, "Unknown low-position trim setting")
                    }
                    (".operation", _) if field.is_unresolved_enum() => {
                        gap(&id, "Unknown mix operation")
                    }
                    (".channels.count", Value::Integer(n))
                        if super::modern::unverified_destinations(self, field).is_some() =>
                    {
                        gap(
                            &id,
                            &format!("{n} destinations unverified on this firmware"),
                        )
                    }
                    (".trim", Value::Integer(0 | 1)) => {}
                    (".trim", Value::Integer(_)) => gap(&id, "Unknown trim setting"),
                    (".trim", _) if field.is_unresolved_enum() => gap(&id, "Unknown trim setting"),
                    _ => {}
                }
            }
            if kind == SignalNodeKind::Output {
                // Default output projections do not configure an isolated channel.
                // Fixed early output arrays have no Custom / Default flag.
                let adjusted = match (leaf, &field.typed) {
                    (".invert", Value::Enum { raw: 1, .. }) => true,
                    (".center", Value::FixedPoint { raw, .. }) => *raw != 0,
                    (".limit_min", Value::FixedPoint { raw, scale }) => {
                        *raw != -100 * i64::from(*scale)
                    }
                    (".limit_max", Value::FixedPoint { raw, scale }) => {
                        *raw != 100 * i64::from(*scale)
                    }
                    _ => false,
                };
                let configured = adjusted
                    || (leaf == ".default" && matches!(field.typed, Value::Enum { raw: 0, .. }))
                    || (leaf == ".name" && !field.value.is_empty())
                    || matches!(field.typed, Value::Source { .. } | Value::Reference { .. });
                if !configured && !stored.contains_key(field.path.as_str()) {
                    continue;
                }
            }
            nodes
                .entry(id.clone())
                .or_insert_with(|| object_node(&id, kind, &dependencies));
            let uses = stored.get(field.path.as_str());
            let role = if id == "trims.instant_trim" {
                SignalRole::Activation
            } else {
                role(kind, leaf)
            };
            let mut connect = |node: SignalNode, status, role, field: &Field| {
                let (from, to) = if role == SignalRole::Destination {
                    (id.clone(), node.id.clone())
                } else {
                    (node.id.clone(), id.clone())
                };
                // An unknown row mode or link State must not make a usable
                // endpoint route, even when the destination itself is known.
                let status = if status == SignalStatus::Resolved
                    && kind == SignalNodeKind::Trainer
                    && [&from, &to].iter().any(|id| {
                        let parent = id
                            .split_once(".channels[")
                            .map_or(id.as_str(), |(root, _)| root);
                        uncertain_trainers.contains(id.as_str())
                            || uncertain_trainers.contains(parent)
                    }) {
                    SignalStatus::Unresolved
                } else {
                    status
                };
                if kind == SignalNodeKind::Mix
                    && status != SignalStatus::Resolved
                    && !(role == SignalRole::Destination
                        && status == SignalStatus::Unresolved
                        && unverified_writes.contains(id.as_str()))
                {
                    let relationship = match role {
                        SignalRole::Value => "Input",
                        SignalRole::Activation => "Condition",
                        SignalRole::Modifier => "Modifier",
                        SignalRole::Destination => "Destination",
                    };
                    let detail = if status == SignalStatus::Missing {
                        "missing"
                    } else {
                        "unresolved"
                    };
                    gap(&id, &format!("{relationship} {detail} ({})", field.path));
                }
                nodes.entry(node.id.clone()).or_insert(node);
                links.push(SignalLink {
                    from,
                    to,
                    role,
                    field: field.path.clone(),
                    status,
                    value: field.typed.clone(),
                });
            };
            if kind == SignalNodeKind::Mix {
                match (leaf, &field.typed) {
                    // One mask encodes alternatives. Uniform masks (all or
                    // none) have no mode dependency; retain the exact setting.
                    (".flight_mode_mask", Value::Integer(bits)) => {
                        let enabled = |i: usize| bits & (1 << i) != 0;
                        if (0..modes.len()).any(|i| !enabled(i)) {
                            for (i, mode) in modes.iter().enumerate() {
                                if enabled(i) {
                                    connect(
                                        object_node(
                                            &mode.path,
                                            SignalNodeKind::Mode,
                                            &dependencies,
                                        ),
                                        SignalStatus::Resolved,
                                        SignalRole::Activation,
                                        field,
                                    );
                                }
                            }
                        }
                    }
                    (".key", Value::Enum { raw, .. }) => {
                        stock_trim_key = stock_trim_profile.then_some(*raw);
                        stick = super::controls::mix_stick_index(*raw, verified_flap_coupling);
                    }
                    (
                        ".input",
                        Value::Source {
                            category: 8,
                            member: member @ 0..=3,
                            options,
                            ..
                        },
                    ) => {
                        stick = Some(*member);
                        // The stock Throttle control only measured the unmodified throttle stick.
                        if (*member, *options) != (2, 0) {
                            stock_trim_key = None;
                        }
                    }
                    // The selected trim modifies this mix, not every consumer of its stick.
                    // Heli cyclic mixes retained trim with both measured flag values.
                    (".trim", Value::Integer(0 | 1))
                    | (".trim", Value::Enum { raw: 0, .. })
                    | (".input_trim", Value::Enum { raw: -1, .. }) => {
                        if let Some(index) = stick {
                            let trim = format!("trims[{index}]");
                            let stock_trim = matches!(
                                (stock_trim_key, leaf, &field.typed),
                                (Some(4..=6), ".trim", Value::Enum { raw: 0, .. })
                                    | (Some(17), ".trim", Value::Enum { raw: 0, .. })
                                    | (Some(16), ".input_trim", Value::Enum { raw: -1, .. })
                            ) || matches!(
                                (stock_trim_key, leaf, &field.typed),
                                (Some(key), ".trim", Value::Integer(0) | Value::Enum { raw: 0, .. })
                                    if fixed_trim_keys.as_ref().is_some_and(|keys| keys.contains(&key))
                            );
                            // For unmeasured cases both interpretations must agree.
                            if !functional_trims
                                && !stock_trim
                                && !stored
                                    .get(format!("cross_trims[{index}]").as_str())
                                    .is_some_and(|uses| {
                                        uses.iter().any(|link| {
                                            link.target == trim
                                                && link.status == ReferenceStatus::Resolved
                                        })
                                    })
                            {
                                gap(&id, "Stick trim mapping unverified");
                                continue;
                            }
                            if first_fields.contains_key(&trim) {
                                connect(
                                    object_node(&trim, SignalNodeKind::Trim, &dependencies),
                                    SignalStatus::Resolved,
                                    SignalRole::Modifier,
                                    field,
                                );
                            } else {
                                gap(&id, "Stick trim value unavailable");
                                continue;
                            }
                        }
                    }
                    _ => {}
                }
            }
            // Only Write logs has these flags. Each selects a class, without
            // storing an operand for any individual member. Function switches
            // are unverified and channel logging depends on RF routing.
            if kind == SignalNodeKind::Function
                && matches!(
                    leaf,
                    ".write_sticks_and_pots" | ".write_switches" | ".write_logic_switches"
                )
                && matches!(field.typed, Value::Enum { raw: 1, .. })
                && self
                    .field(&format!("{id}.enabled"))
                    .is_some_and(|enabled| matches!(enabled.typed, Value::Enum { raw: 1, .. }))
            {
                if leaf == ".write_logic_switches" {
                    for record in &self.records {
                        if record.path.starts_with("logic_switches[") {
                            connect(
                                object_node(&record.path, SignalNodeKind::Logic, &dependencies),
                                SignalStatus::Resolved,
                                SignalRole::Value,
                                field,
                            );
                        }
                    }
                } else {
                    use super::ControlKind::{Pot, Slider, Stick, Switch};
                    for control in self.control_inventory() {
                        if matches!(
                            (leaf, &control.kind),
                            (".write_switches", Switch)
                                | (".write_sticks_and_pots", Stick | Pot | Slider)
                        ) {
                            connect(
                                control_node(control),
                                SignalStatus::Resolved,
                                SignalRole::Value,
                                field,
                            );
                        }
                    }
                }
            }
            if kind == SignalNodeKind::Trainer && leaf == ".mode" {
                if let Some((parent, _)) = id.split_once(".channels[") {
                    // The global master condition gates each slave channel.
                    // Keep the saved mode (including Off) on the connection.
                    connect(
                        object_node(parent, kind, &dependencies),
                        if matches!(field.typed, Value::Enum { label: Some(_), .. }) {
                            SignalStatus::Resolved
                        } else {
                            SignalStatus::Unresolved
                        },
                        SignalRole::Activation,
                        field,
                    );
                }
            }
            if field.path == "trainer.links[0]"
                && matches!(field.typed, Value::Enum { raw: 0 | 1, .. })
            {
                let selected = if matches!(field.typed, Value::Enum { raw: 0, .. }) {
                    "trainer.cable"
                } else {
                    "trainer.bluetooth"
                };
                connect(
                    object_node(selected, kind, &dependencies),
                    SignalStatus::Resolved,
                    SignalRole::Destination,
                    field,
                );
            }
            if let Some(uses) = uses {
                for saved in uses {
                    let target_kind = object_kind(&saved.target).unwrap_or(SignalNodeKind::Source);
                    let status = if role == SignalRole::Destination
                        && unverified_writes.contains(id.as_str())
                        && saved.status == ReferenceStatus::Resolved
                    {
                        SignalStatus::Unresolved
                    } else {
                        operand_status(self, field, saved.status)
                    };
                    let node = object_node(&saved.target, target_kind, &dependencies);
                    connect(node, status, role, field);
                }
            } else if kind == SignalNodeKind::Mix && leaf == ".key" {
                if let Some(index) = stick {
                    if let Some(stick) = super::controls::mix_stick(self.board, index) {
                        connect(
                            control_node(stick),
                            SignalStatus::Resolved,
                            SignalRole::Value,
                            field,
                        );
                    } else {
                        gap(&id, "Stick input unavailable");
                    }
                }
            } else if matches!(field.typed, Value::Source { .. })
                || kind == SignalNodeKind::Mix && leaf == ".input"
            {
                if let Some((node, status)) = signal_endpoint(self, field, role) {
                    connect(node, status, role, field);
                }
            }
        }
        // The first use can precede the definition (e.g. a mix's curve).
        for node in nodes.values_mut() {
            node.setting = first_fields.get(&node.id).map(|path| (*path).clone());
        }
        let declared_mixes = self
            .field("mixes.count")
            .and_then(|field| match field.typed {
                Value::Integer(count) => usize::try_from(count).ok(),
                _ => None,
            });
        SignalGraph {
            nodes: nodes.into_values().collect(),
            links,
            coverage: SignalCoverage {
                declared_mixes,
                decoded_mixes: complete_mixes.len(),
                partial_mixes,
                partial_mix_reasons,
                stop: self.unverified.as_ref().map(|stop| SignalDecodeStop {
                    path: stop.path.clone(),
                    reason: stop.reason.clone(),
                    offset: stop.offset,
                }),
            },
        }
    }
}

fn flap_pair(model: &Model, id: &str) -> Option<(i64, i64)> {
    let number = |suffix: &str| match model.field(&format!("{id}.{suffix}"))?.typed {
        Value::Integer(n) => Some(n),
        _ => None,
    };
    if number("channels.count")? != 2 {
        return None;
    }
    let a = number("channels[0].index")?;
    let b = number("channels[1].index")?;
    (a != b && (1..=64).contains(&a) && (1..=64).contains(&b)).then_some((a, b))
}

fn plane_flap_coupling(model: &Model, id: &str) -> bool {
    let setting = |name: &str| model.field(&format!("{id}.{name}")).map(|f| &f.typed);
    matches!(
        model.field("model.type").map(|f| &f.typed),
        Some(Value::Enum { raw: 0, .. })
    ) && model
        .field("model.airframe_options")
        .is_some_and(|f| f.range.len() == 9 && model.bytes[f.range.start + 4] == 2)
        && matches!(
            setting("active_condition"),
            Some(
                Value::Absent
                    | Value::Source {
                        category: 1,
                        member: 0,
                        options: 0
                    }
            )
        )
        && matches!(
            setting("flight_mode_mask"),
            Some(Value::Integer(0xffff_ffff))
        )
        && matches!(setting("curve.default"), Some(Value::Absent))
        && matches!(setting("weight"), Some(Value::Integer(39 | 100)))
        && matches!(setting("trim"), Some(Value::Enum { raw: 0 | 1, .. }))
        && ["differential", "rates.count", "curve.rates.count"]
            .iter()
            .all(|s| matches!(setting(s), Some(Value::Integer(0))))
}

fn object_kind(id: &str) -> Option<SignalNodeKind> {
    use SignalNodeKind::*;
    if id == "trims.instant_trim" {
        return Some(Trim);
    }
    if id.contains(".widgets[") {
        return Some(Widget);
    }
    if id == "trainer" || id.starts_with("trainer.") {
        return Some(Trainer);
    }
    if id == "sport_connector" {
        return Some(Rf);
    }
    Some(match id.split_once('[')?.0 {
        "channels" => Output,
        "mixes" => Mix,
        "logic_switches" => Logic,
        "functions" => Function,
        "curves" => Curve,
        "variables" => Variable,
        "trims" | "extra_trims" => Trim,
        "flight_modes" => Mode,
        "telemetry.sensors" => Sensor,
        "timers" => Timer,
        "rf.modules" => Rf,
        "lua.sources" | "lua.tasks" => Lua,
        _ => return None,
    })
}

fn object_node(id: &str, kind: SignalNodeKind, dependencies: &Dependencies) -> SignalNode {
    let name = dependencies.names.get(id).filter(|s| !s.is_empty());
    let mut label = name.cloned().unwrap_or_else(|| id.to_owned());
    if kind == SignalNodeKind::Trim && name.is_none() {
        label = match id {
            "trims[0]" => "Rudder trim".into(),
            "trims[1]" => "Elevator trim".into(),
            "trims[2]" => "Throttle trim".into(),
            "trims[3]" => "Aileron trim".into(),
            "trims[4]" => "T5".into(),
            "trims[5]" => "T6".into(),
            _ => label,
        };
    }

    if kind == SignalNodeKind::Output {
        if let Some(slot) = id
            .strip_prefix("channels[")
            .and_then(|s| s.strip_suffix(']'))
            .and_then(|s| s.parse::<usize>().ok())
        {
            label = format!("CH{}", slot + 1);
            if let Some(name) = name {
                label.push(' ');
                label.push_str(name);
            }
        }
    }
    SignalNode {
        id: id.to_owned(),
        kind,
        label,
        setting: None,
    }
}

fn role(kind: SignalNodeKind, leaf: &str) -> SignalRole {
    use SignalNodeKind::*;
    if leaf.ends_with("_condition")
        || leaf.ends_with(".condition")
        || matches!(leaf, ".trigger_up" | ".trigger_down" | ".reset_source")
        || kind == Trim && leaf.ends_with("].value")
    {
        return SignalRole::Activation;
    }
    match kind {
        Mix if leaf.starts_with(".channels[") && leaf.ends_with("].index") => {
            SignalRole::Destination
        }
        Function if matches!(leaf, ".target" | ".module") => SignalRole::Destination,
        Trainer if leaf == ".destination" => SignalRole::Destination,
        Mix if !matches!(leaf, ".input" | ".offset" | ".key") => SignalRole::Modifier,
        Output | Mode => SignalRole::Modifier,
        Variable if matches!(leaf, ".minimum" | ".maximum") || leaf.ends_with(".step") => {
            SignalRole::Modifier
        }
        _ => SignalRole::Value,
    }
}

// ETHOS reads the Boolean state for AND. The numeric value of the same
// source did not change with option 1 in a Greater comparison.
fn and_operand(model: &Model, path: &str) -> bool {
    let Some((root, _)) = path.split_once(".values[") else {
        return false;
    };
    root.starts_with("logic_switches[")
        && model
            .field(&format!("{root}.key"))
            .is_some_and(|key| matches!(key.typed, Value::Enum { raw: 10, .. }))
}

fn inverted_event_operand(model: &Model, path: &str, member: u16) -> bool {
    let measured = match (model.board, &model.bytes[5..8]) {
        (0x1381, [0, 1, 37]) | (0x1581, [0, 1, 35 | 37] | [0, 2, 20]) => true,
        (0x1581, [0, 1, 34]) if path.ends_with(".values[1]") => true,
        (0x0581 | 0x1581, [0, 1, 34]) => member == 2 && path.ends_with(".values[3]"),
        _ => false,
    };
    measured && and_operand(model, path)
}

fn chart_pause(model: &Model, path: &str) -> bool {
    let Some(root) = path.strip_suffix(".pause_condition") else {
        return false;
    };
    root.contains(".widgets[")
        && model
            .field(&format!("{root}.key"))
            .is_some_and(|key| matches!(key.typed, Value::Enum { raw: 7, .. }))
}

fn signal_endpoint(
    model: &Model,
    field: &Field,
    role: SignalRole,
) -> Option<(SignalNode, SignalStatus)> {
    let board = model.board;
    if let Some(source) = PhysicalSource::resolve(model, field) {
        // A saved SG middle trigger is identifiable even though it needs a
        // three-position radio configuration. Keep that caveat on PhysicalSource.
        let configured_sg = board == 0x1381
            && model.bytes[5..8] == [0, 1, 37]
            && role == SignalRole::Activation
            && (source.category, source.member, source.options) == (10, 19, 0);
        let status =
            if (source.uncertainty.is_some() && !configured_sg) || source.unknown_options != 0 {
                SignalStatus::Unresolved
            } else {
                SignalStatus::Resolved
            };
        let node = if let Some(control) = source.control {
            control_node(control)
        } else {
            source_node(source.id, field.value.clone())
        };
        return Some((node, status));
    }

    match field.typed {
        Value::Absent => None,
        Value::Source {
            category: 1,
            member: 0,
            options: 0,
        } if role == SignalRole::Activation => {
            None // An unconditional setting has no controlling switch.
        }
        Value::Source {
            category,
            member,
            options,
        } => {
            let label = match (category, member, options) {
                (1, 0, 0) => Some("Always on"),
                (1, 0, 1) => Some("Always off"),
                (2, 0, 0) => Some("Right signal direction"),
                (2, 1, 0) => Some("Left signal direction"),
                (3, 0, 0)
                    if model.bytes[5..8] == [0, 0, 51]
                        && field.path.ends_with(".start_condition")
                        && field.path.starts_with("timers[") =>
                {
                    Some("Throttle active")
                }
                (5, 0, 0) if role == SignalRole::Destination => Some("Flight data"),
                (6, 0, 0) if role == SignalRole::Destination => Some("All timers"),
                (7, 0, 0) if role == SignalRole::Destination => Some("Whole telemetry"),
                (26, 0, 0) => Some("Main voltage"),
                (26, 1, 0) => Some("RTC voltage"),
                (27, _, 0) | (27, 1 | 2, 1)
                    if options == 0
                        || role == SignalRole::Activation
                        || inverted_event_operand(model, &field.path, member) =>
                {
                    [
                        "Throttle hold",
                        "Throttle cut",
                        "Throttle active",
                        "Telemetry active",
                        "RSSI low",
                        "Trainer active",
                        "Flight reset",
                    ]
                    .get(usize::from(member))
                    .copied()
                }
                (28, 0, 0 | 1) => Some("Maximum"),
                (28, 1, 0) => Some("Zero"),
                (28, 2, 0) => Some("Minimum"),
                _ => None,
            };
            let id = format!("source:{board:04x}:{category:02x}:{member:04x}");
            if let Some(label) = label {
                // Direction is local to the current mix, not a shared physical switch.
                let id = if category == 2 {
                    format!("{id}:{}", model.dependency_object(&field.path))
                } else if category == 1 {
                    format!("{id}:{options:02x}")
                } else {
                    id
                };
                Some((source_node(id, label.into()), SignalStatus::Resolved))
            } else {
                Some((
                    source_node(format!("{id}:{options:02x}"), field.value.clone()),
                    SignalStatus::Unresolved,
                ))
            }
        }
        Value::Integer(value) => Some((
            source_node(format!("constant:{value}"), field.value.clone()),
            SignalStatus::Resolved,
        )),
        _ => None,
    }
}

// Options describe how a reference is read. A known option can never make
// a missing or unread slot into a verified endpoint.
fn operand_status(model: &Model, field: &Field, status: ReferenceStatus) -> SignalStatus {
    if status != ReferenceStatus::Resolved {
        return link_status(status);
    }
    match &field.typed {
        Value::Source { options: 0, .. } => SignalStatus::Resolved,
        Value::Source {
            category: 13 | 16 | 17 | 24,
            options: 1,
            ..
        }
        | Value::Source {
            category: 13,
            options: 8 | 9,
            ..
        } if model.bytes[6] != 0 => SignalStatus::Resolved,
        Value::Source {
            category: 23,
            options: 1,
            ..
        } if model.board == 0x1381
            && model.bytes[5..8] == [0, 1, 37]
            && (and_operand(model, &field.path) || chart_pause(model, &field.path)) =>
        {
            SignalStatus::Resolved
        }
        Value::Source {
            category: 22,
            options: 2 | 4 | 8 | 10,
            ..
        } => SignalStatus::Resolved,
        Value::Source { .. } | Value::Opaque => SignalStatus::Unresolved,
        _ => SignalStatus::Resolved,
    }
}

fn link_status(status: ReferenceStatus) -> SignalStatus {
    match status {
        ReferenceStatus::Resolved => SignalStatus::Resolved,
        ReferenceStatus::Missing => SignalStatus::Missing,
        ReferenceStatus::Unknown => SignalStatus::Unresolved,
    }
}

fn control_node(control: super::PhysicalControl) -> SignalNode {
    SignalNode {
        id: control.id,
        kind: if control.kind == super::ControlKind::Trainer {
            SignalNodeKind::Trainer
        } else {
            SignalNodeKind::Control
        },
        label: control.name.into(),
        setting: None,
    }
}

fn source_node(id: String, label: String) -> SignalNode {
    SignalNode {
        id,
        kind: SignalNodeKind::Source,
        label,
        setting: None,
    }
}
