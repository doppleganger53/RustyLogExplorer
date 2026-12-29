//! Model-level and fleet-wide signal-flow diagnostics (#137 + #173 broken references).
use ethos_model::{
    ControlUncertainty, GraphFormat, HealthDefect, Model, PhysicalSource, SignalLink, SignalNode,
    SignalNodeKind, SignalRole, SignalStatus, TelemetryCoverage, Value,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiagnosticSeverity {
    Broken,
    Warning,
    Unverified,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiagnosticCategory {
    MissingSensor,
    MissingReference,
    AbsentControl,
    UnassignedOutput,
    DuplicateSportKey,
    Disabled,
    Mode,
    Conflict,
    Override,
    Chain,
    Cycle,
    Unused,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiagnosticFinding {
    pub id: String,
    pub category: DiagnosticCategory,
    pub severity: DiagnosticSeverity,
    pub confirmed: bool,
    pub title: String,
    pub reason: String,
    pub object_ids: Vec<String>,
    pub fields: Vec<String>,
    pub signal_path: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelDiagnosticsReport {
    pub findings: Vec<DiagnosticFinding>,
    pub gaps: Vec<String>,
    pub broken_count: usize,
    pub unused_count: usize,
    pub unverified_count: usize,
}

fn node_display(node: &SignalNode) -> String {
    if node.label.is_empty() || node.label == node.id {
        node.id.clone()
    } else {
        format!("{} ({})", node.label, node.id)
    }
}

fn is_always_off(value: Option<&Value>) -> bool {
    matches!(
        value,
        Some(Value::Source {
            category: 1,
            member: 0,
            options: 1,
        })
    )
}

fn is_always_on(value: Option<&Value>) -> bool {
    matches!(
        value,
        Some(Value::Source {
            category: 1,
            member: 0,
            options: 0,
        })
    )
}

fn number_value(values: &BTreeMap<&str, &Value>, path: &str) -> Option<i64> {
    match values.get(path)? {
        Value::Integer(n) => Some(*n),
        Value::Enum { raw, .. } => Some(*raw),
        _ => None,
    }
}

fn cyclic(ids: &BTreeSet<String>, links: &[&SignalLink]) -> bool {
    let mut parents: BTreeMap<&str, usize> = ids.iter().map(|id| (id.as_str(), 0)).collect();
    let mut next: BTreeMap<&str, Vec<&str>> =
        ids.iter().map(|id| (id.as_str(), Vec::new())).collect();
    for link in links {
        if let (Some(p), Some(children)) = (
            parents.get_mut(link.to.as_str()),
            next.get_mut(link.from.as_str()),
        ) {
            *p += 1;
            children.push(link.to.as_str());
        }
    }
    let mut queue: Vec<&str> = parents
        .iter()
        .filter_map(|(&id, &deg)| (deg == 0).then_some(id))
        .collect();
    let mut visited = 0usize;
    while let Some(id) = queue.pop() {
        visited += 1;
        if let Some(children) = next.get(id) {
            for &child in children {
                if let Some(deg) = parents.get_mut(child) {
                    *deg -= 1;
                    if *deg == 0 {
                        queue.push(child);
                    }
                }
            }
        }
    }
    visited < ids.len()
}

fn rf_output_channels(values: &BTreeMap<&str, &Value>) -> Option<BTreeSet<u8>> {
    let mut has_rf = false;
    let mut active_channels = BTreeSet::new();
    for slot in 0..=1 {
        let root = format!("rf.modules[{slot}]");
        let Some(enabled) = number_value(values, &format!("{root}.enabled")) else {
            continue;
        };
        has_rf = true;
        if enabled != 1 {
            continue;
        }
        let Some(start) = number_value(values, &format!("{root}.channels_start")) else {
            return None;
        };
        let Some(count) = number_value(values, &format!("{root}.channels_count")) else {
            return None;
        };
        if start < 0 || count <= 0 || start + count > 64 {
            return None;
        }
        for offset in 0..count {
            active_channels.insert((start + offset) as u8);
        }
    }
    (has_rf && !active_channels.is_empty()).then_some(active_channels)
}

fn format_path_chain(
    ids: &[String],
    nodes: &BTreeMap<&str, &SignalNode>,
    suffix: Option<&str>,
) -> String {
    let mut parts: Vec<String> = ids
        .iter()
        .map(|id| {
            nodes
                .get(id.as_str())
                .map(|n| node_display(n))
                .unwrap_or_else(|| id.clone())
        })
        .collect();
    if let Some(extra) = suffix {
        parts.push(extra.to_owned());
    }
    parts.join(" → ")
}

pub(crate) fn analyze_model(model: &Model) -> ModelDiagnosticsReport {
    let fields = model.fields();
    let values: BTreeMap<&str, &Value> =
        fields.iter().map(|f| (f.path.as_str(), &f.typed)).collect();
    let signal_graph = model.signal_graph();
    let health = model.health();
    let physical_sources = model.physical_sources();

    let mut graph_bytes = Vec::new();
    model
        .dependencies()
        .write_graph(None, GraphFormat::Json, &mut graph_bytes)
        .expect("graph serializes to JSON");
    let graph_json: serde_json::Value =
        serde_json::from_slice(&graph_bytes).unwrap_or_else(|_| serde_json::json!({}));
    let graph_edges: Vec<(String, String, String, String)> = graph_json["edges"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    Some((
                        e["from"].as_str()?.to_owned(),
                        e["to"].as_str()?.to_owned(),
                        e["field"].as_str()?.to_owned(),
                        e["status"].as_str()?.to_owned(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();

    let nodes_by_id: BTreeMap<&str, &SignalNode> = signal_graph
        .nodes
        .iter()
        .map(|n| (n.id.as_str(), n))
        .collect();
    let mut incoming: BTreeMap<&str, Vec<&SignalLink>> = BTreeMap::new();
    let mut outgoing: BTreeMap<&str, Vec<&SignalLink>> = BTreeMap::new();
    for node in &signal_graph.nodes {
        incoming.insert(node.id.as_str(), Vec::new());
        outgoing.insert(node.id.as_str(), Vec::new());
    }
    for link in &signal_graph.links {
        incoming.entry(link.to.as_str()).or_default().push(link);
        outgoing.entry(link.from.as_str()).or_default().push(link);
    }

    // Coverage gaps (identical criteria to src/models/diagnostics-model.ts).
    let mut gaps = Vec::new();
    if let Some(stop) = &signal_graph.coverage.stop {
        gaps.push(format!(
            "Signal decoding stopped at {}: {}",
            stop.path, stop.reason
        ));
    }
    if signal_graph.coverage.declared_mixes != Some(signal_graph.coverage.decoded_mixes) {
        gaps.push("Mix decoding is incomplete.".to_owned());
    }
    if !signal_graph.coverage.partial_mixes.is_empty() {
        gaps.push(format!(
            "{} mix(es) have partial coverage.",
            signal_graph.coverage.partial_mixes.len()
        ));
    }
    gaps.extend(health.coverage.iter().cloned());
    if !matches!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { .. }
    ) {
        gaps.push("Telemetry coverage is incomplete.".to_owned());
    }
    if graph_edges
        .iter()
        .any(|(_, _, _, status)| status != "resolved")
    {
        gaps.push("Some stored references are uncertain.".to_owned());
    }
    if signal_graph
        .nodes
        .iter()
        .any(|n| n.kind == SignalNodeKind::Lua)
    {
        gaps.push("External Lua code can have additional uses.".to_owned());
    }
    if let Some(stop) = &health.decode_stop {
        if signal_graph.coverage.stop.is_none() {
            gaps.push(format!("Decoding stopped at {}", stop.path));
        }
    }
    let gaps: Vec<String> = gaps
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let mut findings: Vec<DiagnosticFinding> = Vec::new();
    let mut push_finding = |category: DiagnosticCategory,
                            confirmed: bool,
                            title: String,
                            reason: String,
                            object_ids: Vec<String>,
                            fields: Vec<String>,
                            signal_path: String| {
        let severity = if !confirmed {
            DiagnosticSeverity::Unverified
        } else if matches!(
            category,
            DiagnosticCategory::MissingSensor
                | DiagnosticCategory::MissingReference
                | DiagnosticCategory::AbsentControl
                | DiagnosticCategory::UnassignedOutput
                | DiagnosticCategory::DuplicateSportKey
        ) {
            DiagnosticSeverity::Broken
        } else {
            DiagnosticSeverity::Warning
        };
        let id = format!(
            "{:?}:{}:{}",
            category,
            object_ids.first().map(String::as_str).unwrap_or("model"),
            findings.len()
        );
        let dedup_fields = fields
            .into_iter()
            .filter(|f| values.contains_key(f.as_str()))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        findings.push(DiagnosticFinding {
            id,
            category,
            severity,
            confirmed,
            title,
            reason,
            object_ids,
            fields: dedup_fields,
            signal_path,
        });
    };

    // 1. Broken-reference findings from health defects.
    let telemetry_complete = matches!(
        model.telemetry_coverage(),
        TelemetryCoverage::Complete { .. }
    );
    let model_stop = model.decode_stop().is_some();
    for defect in &health.defects {
        match defect {
            HealthDefect::DuplicateSportKey {
                slots,
                physical_id,
                application_id,
                ..
            } => {
                let ids: Vec<String> = slots
                    .iter()
                    .map(|s| format!("telemetry.sensors[{s}]"))
                    .collect();
                push_finding(
                    DiagnosticCategory::DuplicateSportKey,
                    true,
                    format!(
                        "Duplicate S.Port key ({physical_id:02X}/{application_id:04X}) in {} sensor slots",
                        slots.len()
                    ),
                    defect.description(),
                    ids.clone(),
                    defect.fields(),
                    ids.join(" ↔ "),
                );
            }
            HealthDefect::MissingReference {
                owner,
                field,
                target,
            } => {
                let owner_label = nodes_by_id
                    .get(owner.as_str())
                    .map(|n| node_display(n))
                    .unwrap_or_else(|| owner.clone());
                if target.starts_with("telemetry.sensors[") {
                    let is_callout = owner.starts_with("functions[");
                    let confirmed = telemetry_complete;
                    let title = if is_callout {
                        format!("{owner_label} references missing sensor {target}")
                    } else {
                        format!("{owner_label} reads missing sensor {target}")
                    };
                    let reason = if confirmed {
                        format!("{field} points to {target}, which is not in the model's decoded sensor list.")
                    } else {
                        format!("{field} points to {target}, but telemetry sensor decoding is incomplete.")
                    };
                    push_finding(
                        DiagnosticCategory::MissingSensor,
                        confirmed,
                        title,
                        reason,
                        vec![owner.clone(), target.clone()],
                        vec![field.clone()],
                        format!("{owner_label} → {target} [missing]"),
                    );
                } else {
                    let confirmed = !model_stop;
                    let reason = if confirmed {
                        format!("{field} refers to {target}, which does not exist in the decoded collection.")
                    } else {
                        format!("{field} refers to {target}, but model decoding stopped early.")
                    };
                    push_finding(
                        DiagnosticCategory::MissingReference,
                        confirmed,
                        format!("{owner_label} references missing {target}"),
                        reason,
                        vec![owner.clone(), target.clone()],
                        vec![field.clone()],
                        format!("{owner_label} → {target} [missing]"),
                    );
                }
            }
        }
    }

    // 2. Absent radio controls (board mismatch / unknown member / radio config uncertainty).
    let board_name = fields
        .iter()
        .find(|f| f.path == "header.board")
        .map(|f| f.value.as_str())
        .unwrap_or("this radio");
    for (field_path, source) in &physical_sources {
        let owner = field_path
            .split('.')
            .next()
            .filter(|s| s.contains('['))
            .unwrap_or(field_path.as_str())
            .to_owned();
        let owner_label = nodes_by_id
            .get(owner.as_str())
            .map(|n| node_display(n))
            .unwrap_or_else(|| owner.clone());
        match source.uncertainty {
            Some(ControlUncertainty::UnknownMember) if source.control.is_none() => {
                push_finding(
                    DiagnosticCategory::AbsentControl,
                    true,
                    format!("{owner_label} uses control absent on {board_name}"),
                    format!(
                        "{field_path} encodes physical source category {} member {}, which does not exist on {board_name}.",
                        source.category, source.member
                    ),
                    vec![owner],
                    vec![field_path.clone()],
                    format!("Control [{}:{}] [absent on {board_name}] → {owner_label}", source.category, source.member),
                );
            }
            Some(ControlUncertainty::RadioConfiguration) => {
                let control_name = source
                    .control
                    .as_ref()
                    .map(|c| c.name)
                    .unwrap_or("Expansion control");
                push_finding(
                    DiagnosticCategory::AbsentControl,
                    false,
                    format!("{owner_label} uses {control_name} (requires radio configuration check)"),
                    format!(
                        "{field_path} uses {control_name}, whose availability depends on the radio's physical switch/pot configuration."
                    ),
                    vec![owner],
                    vec![field_path.clone()],
                    format!("{control_name} [verify radio config] → {owner_label}"),
                );
            }
            Some(ControlUncertainty::UnsupportedBoard) => {
                push_finding(
                    DiagnosticCategory::AbsentControl,
                    false,
                    format!("{owner_label} control cannot be verified on {board_name}"),
                    format!(
                        "{field_path} references a physical control on {board_name}, whose stock control layout is outside verified coverage."
                    ),
                    vec![owner],
                    vec![field_path.clone()],
                    format!("Control [unverified board] → {owner_label}"),
                );
            }
            _ => {}
        }
    }

    // 3. #137 Signal-flow & mix diagnostics.
    let mode_count = number_value(&values, "flight_modes.count");
    let saved_mask = mode_count
        .filter(|&n| n > 0 && n <= 20)
        .map(|n| (1i64 << n) - 1);
    let mix_mask = |id: &str| -> Option<i64> {
        let bits = number_value(&values, &format!("{id}.flight_mode_mask"))?;
        Some(match saved_mask {
            Some(mask) => bits & mask,
            None => bits,
        })
    };

    let mut blocked: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut candidates: BTreeSet<String> = BTreeSet::new();
    let partial_mixes: BTreeSet<&str> = signal_graph
        .coverage
        .partial_mixes
        .iter()
        .map(String::as_str)
        .collect();
    let mix_coverage_complete = signal_graph.coverage.declared_mixes
        == Some(signal_graph.coverage.decoded_mixes)
        && !model_stop;
    let active_rf_channels = rf_output_channels(&values);

    for node in &signal_graph.nodes {
        let id = &node.id;
        if node.kind == SignalNodeKind::Function {
            let enabled_path = format!("{id}.enabled");
            match number_value(&values, &enabled_path) {
                Some(0) => {
                    blocked.insert(id.clone(), vec![enabled_path.clone()]);
                    push_finding(
                        DiagnosticCategory::Disabled,
                        true,
                        format!("{} is switched off", node_display(node)),
                        "This special function is disabled.".to_owned(),
                        vec![id.clone()],
                        vec![enabled_path],
                        format!("{} [disabled]", node_display(node)),
                    );
                }
                Some(1) => {}
                _ => {
                    push_finding(
                        DiagnosticCategory::Unknown,
                        false,
                        format!("{} enabled state is unavailable", node_display(node)),
                        "The special function's enabled flag could not be decoded.".to_owned(),
                        vec![id.clone()],
                        vec![enabled_path],
                        format!("{} [unverified]", node_display(node)),
                    );
                }
            }
        }

        let gate = format!("{id}.active_condition");
        if (node.kind == SignalNodeKind::Mix || node.kind == SignalNodeKind::Function)
            && !blocked.contains_key(id)
            && is_always_off(values.get(gate.as_str()).copied())
        {
            blocked.insert(id.clone(), vec![gate.clone()]);
            push_finding(
                DiagnosticCategory::Disabled,
                true,
                format!("{} activation is Always off", node_display(node)),
                "The saved activation condition is Always off.".to_owned(),
                vec![id.clone()],
                vec![gate.clone()],
                format!("Always off → {}", node_display(node)),
            );
        }

        if node.kind == SignalNodeKind::Mix && mix_mask(id) == Some(0) {
            let mask_field = format!("{id}.flight_mode_mask");
            blocked.insert(
                id.clone(),
                vec![mask_field.clone(), "flight_modes.count".to_owned()],
            );
            push_finding(
                DiagnosticCategory::Mode,
                true,
                format!("{} has no active flight mode", node_display(node)),
                "The mix is excluded from every saved flight mode.".to_owned(),
                vec![id.clone()],
                vec![mask_field, "flight_modes.count".to_owned()],
                format!("{} [excluded from all modes]", node_display(node)),
            );
        }

        // Unassigned or unmapped output channel on an active mix.
        if node.kind == SignalNodeKind::Mix
            && !blocked.contains_key(id)
            && !partial_mixes.contains(id.as_str())
        {
            let out_links = outgoing.get(id.as_str()).map(Vec::as_slice).unwrap_or(&[]);
            if out_links.is_empty() {
                if let Some(n) = number_value(&values, &format!("{id}.channels.count")) {
                    if (1..=255).contains(&n) {
                        let slots: Vec<String> = (0..n)
                            .map(|j| format!("{id}.channels[{j}].index"))
                            .collect();
                        if slots
                            .iter()
                            .all(|p| number_value(&values, p.as_str()) == Some(0))
                        {
                            let confirmed = mix_coverage_complete;
                            let mut ev = vec![format!("{id}.channels.count")];
                            ev.extend(slots);
                            blocked.insert(id.clone(), ev.clone());
                            push_finding(
                                DiagnosticCategory::UnassignedOutput,
                                confirmed,
                                format!("{} has no assigned output channel", node_display(node)),
                                if confirmed {
                                    "All output channel slots on this mix are unassigned (None)."
                                        .to_owned()
                                } else {
                                    "All decoded output channel slots are unassigned, but mix coverage is incomplete.".to_owned()
                                },
                                vec![id.clone()],
                                ev,
                                format!("{} → [no output]", node_display(node)),
                            );
                        }
                    }
                }
            } else if let Some(rf_channels) = &active_rf_channels {
                // Check if every destination channel is outside all enabled RF modules AND unused as a virtual channel.
                let dest_channels: Vec<&SignalLink> = out_links
                    .iter()
                    .copied()
                    .filter(|l| l.role == SignalRole::Destination && l.to.starts_with("channels["))
                    .collect();
                if !dest_channels.is_empty()
                    && dest_channels.iter().all(|l| {
                        let ch_idx =
                            l.to.strip_prefix("channels[")
                                .and_then(|s| s.strip_suffix(']'))
                                .and_then(|s| s.parse::<u8>().ok());
                        let outside_rf = ch_idx.is_some_and(|idx| !rf_channels.contains(&idx));
                        let has_signal_readers =
                            outgoing.get(l.to.as_str()).is_some_and(|v| !v.is_empty());
                        let dest_fields: BTreeSet<&str> = incoming
                            .get(l.to.as_str())
                            .map(|v| {
                                v.iter()
                                    .filter(|link| link.role == SignalRole::Destination)
                                    .map(|link| link.field.as_str())
                                    .collect()
                            })
                            .unwrap_or_default();
                        let has_hidden_readers = graph_edges.iter().any(|(_, to, field, _)| {
                            to == &l.to && !dest_fields.contains(field.as_str())
                        });
                        outside_rf && !has_signal_readers && !has_hidden_readers
                    })
                {
                    let confirmed = !model_stop && mix_coverage_complete;
                    let target_list: Vec<String> =
                        dest_channels.iter().map(|l| l.to.clone()).collect();
                    let fields: Vec<String> =
                        dest_channels.iter().map(|l| l.field.clone()).collect();
                    let mut ids = vec![id.clone()];
                    ids.extend(target_list.clone());
                    push_finding(
                        DiagnosticCategory::UnassignedOutput,
                        confirmed,
                        format!(
                            "{} writes outside active RF channel range",
                            node_display(node)
                        ),
                        format!(
                            "Destination {} is outside every enabled RF module's channel range and has no downstream readers.",
                            target_list.join(", ")
                        ),
                        ids,
                        fields,
                        format!("{} → {} [outside RF range]", node_display(node), target_list.join(", ")),
                    );
                }
            }
        }

        if matches!(
            node.kind,
            SignalNodeKind::Logic | SignalNodeKind::Variable | SignalNodeKind::Curve
        ) && node
            .setting
            .as_deref()
            .is_some_and(|s| values.contains_key(s))
        {
            candidates.insert(id.clone());
        }

        // Conflicting AND switch positions on a logic switch.
        if node.kind == SignalNodeKind::Logic
            && number_value(&values, &format!("{id}.key")) == Some(10)
        {
            let mut tests: BTreeMap<String, Vec<(&SignalLink, &PhysicalSource)>> = BTreeMap::new();
            for link in incoming.get(id.as_str()).map(Vec::as_slice).unwrap_or(&[]) {
                if !link.field.starts_with(&format!("{id}.values["))
                    || link.status != SignalStatus::Resolved
                {
                    continue;
                }
                let Some(s) = physical_sources.get(&link.field) else {
                    continue;
                };
                let Some(ctrl) = &s.control else {
                    continue;
                };
                if ctrl.kind != ethos_model::ControlKind::Switch
                    || s.position.is_none()
                    || s.unknown_options != 0
                    || (s.options & 8) != 0
                    || s.uncertainty.is_some()
                    || s.inverted.is_none()
                {
                    continue;
                }
                tests.entry(ctrl.id.clone()).or_default().push((link, s));
            }
            for list in tests.values() {
                let ctrl = list[0].1.control.as_ref().unwrap();
                let satisfiable = ctrl.positions.iter().any(|pos| {
                    list.iter().all(|(_, s)| {
                        (s.position.as_ref() == Some(pos)) != s.inverted.unwrap_or(false)
                    })
                });
                if !satisfiable {
                    let mut ev = vec![format!("{id}.key"), format!("{id}.negative")];
                    ev.extend(list.iter().map(|(l, _)| l.field.clone()));
                    push_finding(
                        DiagnosticCategory::Conflict,
                        true,
                        format!(
                            "{} has conflicting {} positions",
                            node_display(node),
                            ctrl.name
                        ),
                        format!(
                            "No position of {} satisfies these AND inputs together.",
                            ctrl.name
                        ),
                        vec![id.clone()],
                        ev,
                        format!("{} [conflicting {}]", node_display(node), ctrl.name),
                    );
                }
            }
        }
    }

    // 4. Superseded Replace mixes (Override).
    let mut stacks: BTreeMap<&str, Vec<&SignalLink>> = BTreeMap::new();
    for link in &signal_graph.links {
        if link.role == SignalRole::Destination {
            stacks.entry(link.to.as_str()).or_default().push(link);
        }
    }
    let mut ignored_links: BTreeSet<(String, String, String)> = BTreeSet::new();
    for (output, writes) in stacks {
        let readers = outgoing.get(output).map(Vec::as_slice).unwrap_or(&[]);
        let dest_fields: BTreeSet<&str> = incoming
            .get(output)
            .map(|v| {
                v.iter()
                    .filter(|l| l.role == SignalRole::Destination)
                    .map(|l| l.field.as_str())
                    .collect()
            })
            .unwrap_or_default();
        let hidden_readers: Vec<&str> = graph_edges
            .iter()
            .filter(|(_, to, field, _)| to == output && !dest_fields.contains(field.as_str()))
            .map(|(_, _, field, _)| field.as_str())
            .collect();

        for (i, write) in writes.iter().enumerate() {
            if blocked.contains_key(&write.from) {
                continue;
            }
            let before = mix_mask(&write.from);
            for later in &writes[i + 1..] {
                let id = &later.from;
                if &write.from == id
                    || blocked.contains_key(id)
                    || number_value(&values, &format!("{id}.operation")) != Some(2)
                {
                    continue;
                }
                if !is_always_on(
                    values
                        .get(format!("{id}.active_condition").as_str())
                        .copied(),
                ) {
                    continue;
                }
                let after = mix_mask(id);
                if let (Some(b), Some(a)) = (before, after) {
                    if (b & !a) != 0 {
                        continue;
                    }
                }
                let has_resolved_input = incoming.get(id.as_str()).is_some_and(|v| {
                    v.iter().any(|l| {
                        l.field == format!("{id}.input") && l.status == SignalStatus::Resolved
                    })
                });
                let uncertainty = if !readers.is_empty() || !hidden_readers.is_empty() {
                    Some("Other reads or feedback may preserve the earlier value.")
                } else if before.is_none() || after.is_none() {
                    Some("Flight mode coverage is unknown.")
                } else if !gaps.is_empty()
                    || write.status != SignalStatus::Resolved
                    || later.status != SignalStatus::Resolved
                {
                    Some("Incomplete links may hide other uses.")
                } else if !has_resolved_input {
                    Some("The replacement input is unverified.")
                } else {
                    None
                };

                let confirmed = uncertainty.is_none();
                let reason = format!(
                    "A later Always on Replace mix ({id}) targets {output}. {}",
                    uncertainty.unwrap_or("It covers every mode of the earlier write.")
                );
                let mut ev = vec![
                    format!("{}.operation", write.from),
                    format!("{}.flight_mode_mask", write.from),
                    format!("{id}.operation"),
                    format!("{id}.active_condition"),
                    format!("{id}.flight_mode_mask"),
                    format!("{id}.input"),
                ];
                ev.extend(hidden_readers.iter().map(|s| (*s).to_owned()));
                let path = format_path_chain(
                    &[write.from.clone(), output.to_owned()],
                    &nodes_by_id,
                    Some(&format!("superseded by {id}")),
                );
                push_finding(
                    DiagnosticCategory::Override,
                    confirmed,
                    format!("{} is superseded on {output}", write.from),
                    reason,
                    vec![write.from.clone(), id.clone(), output.to_owned()],
                    ev,
                    path,
                );
                if confirmed {
                    ignored_links.insert((
                        write.from.clone(),
                        write.to.clone(),
                        write.field.clone(),
                    ));
                }
                break;
            }
        }
    }

    // 5. Reverse reachability for unused logic / variables / curves.
    let logs_logic = signal_graph.nodes.iter().any(|n| {
        n.kind == SignalNodeKind::Function
            && !blocked.contains_key(&n.id)
            && number_value(&values, &format!("{}.key", n.id)) == Some(6)
            && number_value(&values, &format!("{}.write_logic_switches", n.id)) != Some(0)
    });
    let mut live: BTreeSet<String> = BTreeSet::new();
    let mut queue: Vec<String> = Vec::new();
    for node in &signal_graph.nodes {
        let id = &node.id;
        if logs_logic && node.kind == SignalNodeKind::Logic && live.insert(id.clone()) {
            queue.push(id.clone());
        }
        if candidates.contains(id) || blocked.contains_key(id) {
            continue;
        }
        let uses = outgoing.get(id.as_str()).map(Vec::as_slice).unwrap_or(&[]);
        if (uses.is_empty()
            || uses
                .iter()
                .any(|l| !ignored_links.contains(&(l.from.clone(), l.to.clone(), l.field.clone()))))
            && live.insert(id.clone())
        {
            queue.push(id.clone());
        }
    }
    while let Some(id) = queue.pop() {
        for edge in incoming.get(id.as_str()).map(Vec::as_slice).unwrap_or(&[]) {
            let key = (edge.from.clone(), edge.to.clone(), edge.field.clone());
            if !ignored_links.contains(&key)
                && !blocked.contains_key(&edge.from)
                && live.insert(edge.from.clone())
            {
                queue.push(edge.from.clone());
            }
        }
    }

    let mut dead: BTreeSet<String> = candidates
        .iter()
        .filter(|id| !live.contains(*id))
        .cloned()
        .collect();
    while let Some(root) = dead.iter().next().cloned() {
        let mut component = BTreeSet::from([root.clone()]);
        let mut comp_links: Vec<&SignalLink> = Vec::new();
        let mut ev: Vec<String> = Vec::new();
        let mut work = vec![root];
        dead.remove(work.last().unwrap());
        while let Some(id) = work.pop() {
            for l in incoming.get(id.as_str()).map(Vec::as_slice).unwrap_or(&[]) {
                if dead.remove(&l.from) {
                    component.insert(l.from.clone());
                    work.push(l.from.clone());
                }
            }
            for l in outgoing.get(id.as_str()).map(Vec::as_slice).unwrap_or(&[]) {
                comp_links.push(l);
                if dead.remove(&l.to) {
                    component.insert(l.to.clone());
                    work.push(l.to.clone());
                }
                if let Some(b) = blocked.get(&l.to) {
                    ev.extend(b.iter().cloned());
                }
            }
        }

        let extra: Vec<&str> = graph_edges
            .iter()
            .filter(|(_, to, field, _)| {
                component.contains(to)
                    && !comp_links
                        .iter()
                        .any(|l| &l.field == field && &l.from == to)
            })
            .map(|(_, _, field, _)| field.as_str())
            .collect();
        let internal_links: Vec<&SignalLink> = comp_links
            .iter()
            .copied()
            .filter(|l| component.contains(&l.to))
            .collect();
        let is_loop = cyclic(&component, &internal_links);
        let category = if is_loop {
            DiagnosticCategory::Cycle
        } else if !comp_links.is_empty() {
            DiagnosticCategory::Chain
        } else {
            DiagnosticCategory::Unused
        };
        let uncertain = if !extra.is_empty() {
            Some("A stored reference lacks a verified signal path.")
        } else if !gaps.is_empty() {
            Some("Incomplete coverage may hide other uses.")
        } else if comp_links.is_empty() && !component.iter().any(|id| health.unused.contains(id)) {
            Some("Absence of stored references is unverified.")
        } else {
            None
        };
        let base_reason = match category {
            DiagnosticCategory::Cycle => "This cycle has no decoded route to an effect.",
            DiagnosticCategory::Chain => {
                "This chain reaches no effective destination in the decoded model."
            }
            _ => "No outgoing signal path was found.",
        };
        let reason = match uncertain {
            Some(u) => format!("{base_reason} {u}"),
            None => base_reason.to_owned(),
        };
        let ids: Vec<String> = component.into_iter().collect();
        let title = match category {
            DiagnosticCategory::Cycle => format!("Disconnected cycle ({})", ids.join(", ")),
            DiagnosticCategory::Chain => format!("Ineffective chain ({})", ids.join(", ")),
            _ => format!("No visible use for {}", ids.join(", ")),
        };
        ev.extend(extra.into_iter().map(str::to_owned));
        let path = format_path_chain(&ids, &nodes_by_id, None);
        push_finding(category, uncertain.is_none(), title, reason, ids, ev, path);
    }

    let broken_count = findings
        .iter()
        .filter(|f| f.confirmed && f.severity == DiagnosticSeverity::Broken)
        .count();
    let unused_count = findings
        .iter()
        .filter(|f| f.confirmed && f.severity == DiagnosticSeverity::Warning)
        .count();
    let unverified_count = findings.iter().filter(|f| !f.confirmed).count();

    ModelDiagnosticsReport {
        findings,
        gaps,
        broken_count,
        unused_count,
        unverified_count,
    }
}
