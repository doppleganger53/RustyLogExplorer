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
    /// The exact saved setting that establishes the link, also its stable identity.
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
    pub partial_mixes: Vec<String>,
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

impl Model {
    /// Static mix relations established by a saved operand or the mix type.
    pub fn signal_graph(&self) -> SignalGraph {
        let dependencies = self.dependencies();
        let stored_links: BTreeMap<_, _> = dependencies
            .links
            .iter()
            .map(|link| (link.field.as_str(), link))
            .collect();
        let mixes: Vec<_> = self
            .records
            .iter()
            .filter(|record| record.path.starts_with("mixes["))
            .collect();
        let mut complete_mixes = BTreeSet::new();
        let mut nodes = BTreeMap::new();
        let mut links = Vec::new();
        for record in &mixes {
            let id = &record.path;
            complete_mixes.insert(id.as_str());
            nodes.insert(
                id.clone(),
                SignalNode {
                    id: id.clone(),
                    kind: SignalNodeKind::Mix,
                    label: dependencies
                        .names
                        .get(id)
                        .filter(|name| !name.is_empty())
                        .cloned()
                        .unwrap_or_else(|| id.clone()),
                    setting: Some(format!("{id}.name")),
                },
            );
        }

        let mut partial_mixes = Vec::new();
        for field in self.fields.iter().filter(|field| field.section == "Mixes") {
            let Some(end) = field.path.find(']') else {
                continue;
            };
            let (mix, leaf) = field.path.split_at(end + 1);
            if !complete_mixes.contains(mix) {
                continue;
            }
            if leaf == ".key" && !matches!(field.typed, Value::Enum { raw: 1, .. }) {
                partial_mixes.push(mix.to_owned());
            }
            let role = match leaf {
                // Retain the real mix key as the setting for an implicit stick.
                ".key" | ".input" => SignalRole::Value,
                // Offset mixes store their value operand here. Test mix uses
                // the same leaf for a numeric percentage, never a source.
                ".offset" if matches!(field.typed, Value::Source { .. }) => SignalRole::Value,
                ".active_condition" => SignalRole::Activation,
                _ if leaf.starts_with(".channels[") && leaf.ends_with("].index") => {
                    SignalRole::Destination
                }
                _ => continue,
            };
            let Some((node, status)) = signal_endpoint(
                self.board,
                field,
                role,
                &dependencies,
                stored_links.get(field.path.as_str()).copied(),
            ) else {
                continue;
            };
            let (from, to) = if role == SignalRole::Destination {
                (mix.to_owned(), node.id.clone())
            } else {
                (node.id.clone(), mix.to_owned())
            };
            nodes.entry(node.id.clone()).or_insert(node);
            links.push(SignalLink {
                from,
                to,
                role,
                field: field.path.clone(),
                status,
                value: field.typed.clone(),
            });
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
                stop: self.unverified.as_ref().map(|stop| SignalDecodeStop {
                    path: stop.path.clone(),
                    reason: stop.reason.clone(),
                    offset: stop.offset,
                }),
            },
        }
    }
}

fn signal_endpoint(
    board: u16,
    field: &Field,
    role: SignalRole,
    dependencies: &Dependencies,
    stored: Option<&super::DependencyLink>,
) -> Option<(SignalNode, SignalStatus)> {
    if role == SignalRole::Destination {
        let stored = stored?;
        let Value::Integer(channel) = field.typed else {
            return None;
        };
        return Some((
            output_node(&stored.target, channel),
            link_status(stored.status),
        ));
    }

    if field.path.ends_with(".key") {
        let Value::Enum { raw, .. } = field.typed else {
            return None;
        };
        let stick = super::controls::mix_stick(board, raw)?;
        return Some((control_node(stick), SignalStatus::Resolved));
    }

    if let Some(source) = PhysicalSource::resolve(board, &field.typed) {
        let status = if source.uncertainty.is_some() || source.unknown_options != 0 {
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
            if let Some(stored) = stored {
                let status = match stored.status {
                    ReferenceStatus::Resolved if options != 0 => SignalStatus::Unresolved,
                    status => link_status(status),
                };
                let node = if category == 16 {
                    output_node(&stored.target, i64::from(member) + 1)
                } else {
                    source_node(stored.target.clone(), dependencies.label(&stored.target))
                };
                return Some((node, status));
            }
            let status = if (category, member, options) == (1, 0, 0) {
                SignalStatus::Resolved
            } else {
                SignalStatus::Unresolved
            };
            let id = format!("source:{board:04x}:{category:02x}:{member:04x}:{options:02x}");
            Some((source_node(id, field.value.clone()), status))
        }
        Value::Integer(value) => Some((
            source_node(format!("constant:{value}"), field.value.clone()),
            SignalStatus::Resolved,
        )),
        _ => None,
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
        kind: SignalNodeKind::Control,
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

fn output_node(id: &str, channel: i64) -> SignalNode {
    SignalNode {
        id: id.to_owned(),
        kind: SignalNodeKind::Output,
        label: format!("CH{channel}"),
        setting: (1..=64).contains(&channel).then(|| format!("{id}.default")),
    }
}
