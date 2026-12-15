import type { Setting, Snapshot } from "./api";

export type SignalKind = "control" | "mix" | "output" | "source" | "logic" | "function" | "curve"
  | "variable" | "trim" | "mode" | "sensor" | "timer" | "widget" | "rf" | "trainer" | "lua";
export type SignalRole = "value" | "activation" | "modifier" | "destination";
export type SignalStatus = "resolved" | "missing" | "unresolved";

export interface SignalNode {
  id: string;
  kind: SignalKind;
  label: string;
  setting: string | null;
}

export interface SignalLink {
  from: string;
  to: string;
  role: SignalRole;
  field: string;
  status: SignalStatus;
  disabled?: boolean;
}

export interface SignalGraph {
  nodes: SignalNode[];
  links: SignalLink[];
  coverage: {
    declaredMixes: number | null;
    decodedMixes: number;
    partialMixes: string[];
    partialMixReasons?: Record<string, string[]>;
    stop: { path: string; reason: string; offset: number } | null;
  };
}

export interface PhysicalControl {
  id: string;
  kind: "stick" | "pot" | "slider" | "switch" | "function_switch" | "gyro" | "trainer" | "trim";
  name: string;
  positions: ("up" | "middle" | "down" | "left" | "right")[];
}

export interface PhysicalSource {
  id: string;
  category: number;
  member: number;
  options: number;
  control: PhysicalControl | null;
  position: "up" | "middle" | "down" | "left" | "right" | null;
  inverted: boolean | null;
  unknownOptions: number;
  uncertainty: "unsupported_board" | "radio_configuration" | "unknown_member" | null;
}

export const roleLabel: Record<SignalRole, string> = {
  value: "Value input", activation: "Activation condition", destination: "Destination", modifier: "Modifier",
};

export function assignmentRole(link: SignalLink) {
  if (link.role === "value" && link.field.endsWith(".key")) return "Value input from mix type";
  if (link.role !== "activation") return roleLabel[link.role];
  if (link.field.endsWith(".cut.active_condition")) return "Throttle cut";
  if (link.field.endsWith(".hold.active_condition")) return "Throttle hold";
  const rate = /^(mixes\[\d+\](?:\.actions\[\d+\])?)(\.curve)?\.rates\[(\d+)\]\.condition$/.exec(link.field);
  if (rate) return (rate[2] ? "Curve" : "Weight") + " rate " + (Number(rate[3]) + 1);
  if (link.field.endsWith(".reset_condition")) return "Reset condition";
  if (link.field.endsWith(".start_condition")) return "Start condition";
  return roleLabel.activation;
}

const uncertaintyLabel: Record<NonNullable<PhysicalSource["uncertainty"]>, string> = {
  unsupported_board: "Physical controls are unverified on this radio",
  radio_configuration: "Requires the radio configuration",
  unknown_member: "Unknown physical control",
};

export function isEdge(source?: PhysicalSource) {
  return !!source && [10, 12, 15].includes(source.category) &&
    (source.options & 8) !== 0 && (source.unknownOptions & 8) === 0;
}

export function physicalLabel(source: PhysicalSource): string | undefined {
  if (!source.control) return;
  return [source.control.name, source.position].filter(Boolean).join(" ") +
    (source.inverted ? " · inverted" : "") +
    (isEdge(source) ? " · Edge" : "");
}

export function switchCaption(sources: readonly (PhysicalSource | undefined)[]): string {
  const first = sources[0];
  if (!first || first.inverted === null || sources.some(source => source?.inverted !== first.inverted)) {
    return "Physical switch";
  }
  const position = sources.every(source => source?.position === first.position) ? first.position : null;
  const label = position ? "Switch · " + position : "Physical switch";
  return first.inverted ? label + " · inverted" : label;
}

const hex = (value: number, length: number) => "0x" + value.toString(16).toUpperCase().padStart(length, "0");

export function physicalUncertainty(source: PhysicalSource): string | undefined {
  const details: string[] = [];
  if (source.uncertainty) {
    const sg = source.uncertainty === "radio_configuration" && source.position === "middle" &&
      source.control?.id === "control:1381:switch:6";
    details.push(sg ? "Verify SG is set to 3-POS on the radio" : uncertaintyLabel[source.uncertainty]);
  }
  if (source.unknownOptions) details.push("Unknown options " + hex(source.unknownOptions, 2));
  if (!details.length) return;
  details.push("Raw source " + hex(source.category, 2) + " / " + hex(source.member, 4) +
    " / " + hex(source.options, 2));
  return details.join(" · ");
}

// Polarity belongs to an individual use. Keep shared object identities stable
// even when two assignments read opposite values or reverse one destination.
export function inversion(link: SignalLink, fields: ReadonlyMap<string, Setting>): string | undefined {
  const operand = fields.get(link.field)?.typed;
  if (operand?.type === "source") {
    const { category, options } = operand.stored;
    if (link.status === "resolved" && category === 23 && options === 0) return "Telemetry active";
    if (link.status === "resolved" && options === 1) {
      if (category === 23) return "Telemetry active · Inverted";
      if ([13, 16, 17, 24, 27, 28].includes(category)) return "Inverted";
    }
    if (category === 13 && options === 8) return "Edge";
    if (category === 13 && options === 9) return "Inverted · Edge";
    if (category === 22) {
      if (options === 2) return "Minimum";
      if (options === 4) return "Maximum";
      if (options === 8) return "Saved option 0x08";
      if (options === 10) return "Minimum · saved option 0x08";
    }
  }
  if (link.role !== "destination") return;
  const match = /^(mixes\[\d+\])\.channels\[(\d+)\]\.index$/.exec(link.field);
  if (!match) return;
  const slot = Number(match[2]);
  const prefix = match[1] + ".inverted_outputs";
  const flags = fields.get(slot < 8 && fields.has(prefix) ? prefix : prefix + "[" + Math.floor(slot / 8) + "]")?.typed;
  return flags?.type === "integer" && flags.stored & (1 << (slot % 8)) ? "Reversed assignment" : undefined;
}

export function signalLabel(node: SignalNode) {
  const action = node.kind === "function" && /^functions\[(\d+)\]$/.exec(node.id);
  return action ? "#" + (Number(action[1]) + 1) + " · " + node.label : node.label;
}

export function signalIndex(graph: SignalGraph) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const mixNames = new Map<string, number>();
  for (const node of graph.nodes) {
    if (node.kind === "mix") mixNames.set(node.label, (mixNames.get(node.label) ?? 0) + 1);
  }
  const labels = new Map(graph.nodes.map(node => {
    const slot = node.kind === "mix" && (mixNames.get(node.label) ?? 0) > 1
      ? /^mixes\[(\d+)\]$/.exec(node.id) : null;
    return [node.id, slot ? node.label + " · Mix " + (Number(slot[1]) + 1) : signalLabel(node)];
  }));
  const incoming = new Map(graph.nodes.map(node => [node.id, [] as SignalLink[]]));
  const outgoing = new Map(graph.nodes.map(node => [node.id, [] as SignalLink[]]));
  for (const link of graph.links) {
    incoming.get(link.to)?.push(link);
    outgoing.get(link.from)?.push(link);
  }
  return { nodes, labels, incoming, outgoing };
}

export type SignalIndex = ReturnType<typeof signalIndex>;

function follow(index: SignalIndex, start: string, direction: "forward" | "backward", verified = false) {
  const adjacent = direction === "forward" ? index.outgoing : index.incoming;
  const links = new Set<SignalLink>();
  const visited = new Set([start]);
  for (const current of visited) {
    for (const link of adjacent.get(current) ?? []) {
      if (verified && (link.status !== "resolved" || link.disabled)) continue;
      links.add(link);
      visited.add(direction === "forward" ? link.to : link.from);
    }
  }
  return links;
}

function touched(links: Iterable<SignalLink>, start: string) {
  const nodes = new Set([start]);
  for (const { from, to } of links) { nodes.add(from); nodes.add(to); }
  return nodes;
}

// Include entire prerequisites of an activation or modifier, but never follow
// a side input forward into its other consumers.
function prerequisites(index: SignalIndex, nodes: Set<string>, core: Set<SignalLink>) {
  const extra = new Set<SignalLink>();
  const pending = new Set<string>();
  for (const id of nodes) {
    for (const link of index.incoming.get(id) ?? []) {
      const operand = link.role === "value" && index.nodes.get(id)?.kind === "logic";
      if (core.has(link) || !operand && link.role !== "activation" && link.role !== "modifier") continue;
      extra.add(link);
      if (!nodes.has(link.from)) pending.add(link.from);
    }
  }
  for (const id of pending) {
    for (const link of index.incoming.get(id) ?? []) {
      if (core.has(link)) continue;
      extra.add(link);
      if (!nodes.has(link.from)) pending.add(link.from);
    }
  }
  return extra;
}

export function between(index: SignalIndex, a: string, b: string) {
  const links = new Set<SignalLink>();
  // Intersect edges, not nodes. Shared endpoints can represent multiple saved
  // assignments. Both orders allow selecting the receiving channel first.
  for (const [from, to] of [[a, b], [b, a]]) {
    const before = follow(index, to, "backward", true);
    for (const link of follow(index, from, "forward", true)) {
      if (before.has(link)) links.add(link);
    }
  }
  const nodes = touched(links, a);
  nodes.add(b);
  return { nodes, links, context: links.size ? prerequisites(index, nodes, links) : new Set<SignalLink>() };
}

export function signalTrace(index: SignalIndex, start: string, branch?: string) {
  if (branch) {
    const { nodes, links, context } = between(index, start, branch);
    for (const link of context) { links.add(link); nodes.add(link.from); }
    return { nodes, links };
  }
  const links = follow(index, start, "backward");
  for (const link of follow(index, start, "forward")) links.add(link);
  const nodes = touched(links, start);
  for (const link of prerequisites(index, nodes, links)) {
    links.add(link);
    nodes.add(link.from);
  }
  return { nodes, links };
}

export function alwaysOff(typed?: Setting["typed"]) {
  return typed?.type === "source" && typed.stored.category === 1 &&
    typed.stored.member === 0 && typed.stored.options === 1;
}

// Return object paths and exact action / rate prefixes. A false action must
// not suppress its entire owner or another use of the same curve.
export function inactiveInMode(doc: Snapshot, mode?: string) {
  const slot = mode && /^flight_modes\[(\d+)\]$/.exec(mode);
  const number = slot ? Number(slot[1]) : undefined;
  // Point each exclusion to the exact field that established it.
  const inactive = new Map<string, string>();
  const firstMatch = new Map<string, string>();
  const verified = new Map(doc.signalGraph.links.filter(e => e.status === "resolved" && e.role === "activation")
    .map(e => [e.field, e]));
  // Only the verified Ailerons to flaps profile was driven with an unset
  // activation. An unread field or another stock mix is not evidence of Off.
  const implicit = new Set(doc.signalGraph.links.filter(l => l.role === "value" && l.status === "resolved" &&
    l.field === l.to + ".key").map(l => l.to));
  const couplings = new Set(doc.settings.filter(f => f.typed?.type === "enum" && f.typed.stored.raw === 17 &&
    implicit.has(f.path.slice(0, -4)) && f.path.endsWith(".key")).map(f => f.path.slice(0, -4)));
  const count = doc.settings.find(f => f.path === "flight_modes.count")?.typed;
  const savedMask = count?.type === "integer" && count.stored > 0 && count.stored <= 20
    ? (1 << count.stored) - 1 : undefined;
  const masks = new Map<string, number>();
  // Activation may precede the mask in the saved record.
  if (number === undefined && savedMask !== undefined) {
    for (const { path, typed } of doc.settings) {
      if (path.endsWith(".flight_mode_mask") && typed?.type === "integer") masks.set(path, typed.stored & savedMask);
    }
  }
  for (const { path, typed } of doc.settings) {
    const profile = /^(trainer(?:\.(?:bluetooth|cable))?)\.mode$/.exec(path)?.[1];
    if (profile && typed?.type === "enum" && typed.stored.raw === 0) inactive.set(profile, path);
    const flag = /^(functions\[\d+\])\.enabled$/.exec(path) ??
      /^(trainer(?:\.\w+)?\.channels\[\d+\])\.mode$/.exec(path);
    if (flag && (typed?.type === "enum" && typed.stored.raw === 0 ||
      typed?.type === "integer" && typed.stored === 0 && flag[1].startsWith("functions"))) {
      inactive.set(flag[1], path);
    }
    const mix = /^(mixes\[\d+\])\.flight_mode_mask$/.exec(path)?.[1];
    if (mix && typed?.type === "integer" && (
        number !== undefined && number < 32 && (typed.stored & (1 << number)) === 0 ||
        savedMask !== undefined && (typed.stored & savedMask) === 0)) inactive.set(mix, path);

    const gate = /^((?:mixes|functions)\[\d+\](?:\.actions\[\d+\])?(?:(?:\.curve)?\.rates\[\d+\])?)\.(?:active_condition|condition)$/.exec(path);
    if (!gate) continue;
    const owner = gate[1];
    if (couplings.has(owner) && typed?.type === "absent" && path.endsWith(".active_condition")) inactive.set(owner, path);
    const rateStart = owner.indexOf(".rates[");
    const base = rateStart < 0 ? undefined : owner.slice(0, rateStart);
    // Conditions are decoded in file order. Once a rate is known to match,
    // later alternatives cannot win, even if earlier conditions are unknown.
    if (base && firstMatch.has(base)) {
      inactive.set(owner, firstMatch.get(base)!);
      continue;
    }
    // A saved None condition on a curve rate never selects that rate.
    // A missing condition field remains unread, so it cannot exclude it.
    if (base?.endsWith(".curve") && typed?.type === "absent") inactive.set(owner, path);
    if (typed?.type !== "source") continue;
    const { category, options, member } = typed.stored;
    if (options > 1) continue;
    let active: boolean;
    if (category === 1 && member === 0) active = options === 0;
    else if (category === 24 && member < 32 && verified.get(path)?.from === "flight_modes[" + member + "]") {
      if (number === undefined) {
        // A direct mix gate and its mask must overlap in at least one saved mode.
        const mask = masks.get(owner + ".flight_mode_mask");
        const bit = 1 << member;
        if (mask && savedMask && (savedMask & bit) && verified.get(path)?.to === owner &&
            /^mixes\[\d+\]\.active_condition$/.test(path) && !(mask & (options === 1 ? ~bit : bit))) {
          inactive.set(owner, path);
        }
        continue;
      }
      active = (member === number) !== (options === 1);
    } else continue;

    if (!active) {
      inactive.set(owner, path);
    } else if (base) {
      // A proven match rules out the fallback even if another rate is unresolved.
      firstMatch.set(base, path);
      inactive.set(base + (base.endsWith(".curve") ? ".default" : ".weight"), path);
    } else if (owner.includes(".actions[")) {
      inactive.set(owner + ".offset_inactive", path);
    }
  }
  // A stored trainer table can outlive the link selection or be disabled.
  const links = doc.settings.find(f => f.path === "trainer.links")?.typed;
  const link = doc.settings.find(f => f.path === "trainer.links[0]")?.typed;
  if (links?.type === "integer" && links.stored === 0) {
    inactive.set("trainer.cable", "trainer.links");
    inactive.set("trainer.bluetooth", "trainer.links");
  } else if (link?.type === "enum" && (link.stored.raw === 0 || link.stored.raw === 1)) {
    inactive.set(link.stored.raw === 0 ? "trainer.bluetooth" : "trainer.cable", "trainer.links[0]");
  }
  for (const { id } of doc.signalGraph.nodes) {
    const parent = /^(trainer(?:\.\w+)?)\.channels\[/.exec(id)?.[1];
    if (parent && inactive.has(parent)) inactive.set(id, inactive.get(parent)!);
  }
  return inactive;
}

export function inactiveField(path: string, exclusions: ReadonlyMap<string, string>) {
  // The inactive offset still applies when only the action is disabled.
  const action = /^(mixes\[\d+\]\.actions\[\d+\])\./.exec(path)?.[1];
  if (action && exclusions.has(action) && !path.endsWith(".offset_inactive")) return exclusions.get(action);
  const rate = /^(.+\.rates\[\d+\])\./.exec(path)?.[1];
  return (rate && exclusions.get(rate)) || exclusions.get(path.replace(/\.exponent$/, ""));
}

export function modeGraph(doc: Snapshot, mode?: string): SignalGraph {
  const graph = doc.signalGraph;
  const selected = mode && graph.nodes.some(n => n.kind === "mode" && n.id === mode) ? mode : undefined;
  const inactive = inactiveInMode(doc, selected);
  const disabled = (l: SignalLink) => inactive.has(l.from) || inactive.has(l.to) || inactiveField(l.field, inactive);
  if (!selected) {
    // All modes retains saved, disabled relationships for inspection. Endpoint
    // searches must not promote those relationships to effective routes.
    if (!inactive.size) return graph;
    return { ...graph, links: graph.links.map(l => disabled(l) ? { ...l, disabled: true } : l) };
  }
  // A mask's mode links are alternatives. Negative operands can still satisfy
  // a comparison and must remain visible.
  const links = graph.links.filter(l => !disabled(l) &&
    (!l.field.endsWith(".flight_mode_mask") || l.from === selected));
  const visible = new Set<string>([selected]);
  const index = signalIndex({ ...graph, links });
  for (const node of graph.nodes) {
    if (inactive.has(node.id)) continue;
    // A direct output modifier applies even when this mode excludes every mix writing the channel.
    if (node.kind === "output" && index.incoming.get(node.id)?.some(link => link.role === "modifier")) {
      visible.add(node.id);
    }
    if (node.kind === "mix" || node.kind === "function" || node.kind === "widget" ||
        node.kind === "timer" || node.kind === "sensor" || node.kind === "rf" || node.kind === "trainer") {
      visible.add(node.id);
    }
  }
  for (const id of visible) {
    for (const link of index.incoming.get(id) ?? []) visible.add(link.from);
    for (const link of index.outgoing.get(id) ?? []) {
      if (link.role === "destination") visible.add(link.to);
    }
  }
  return {
    ...graph, nodes: graph.nodes.filter(node => visible.has(node.id)),
    links: links.filter(l => visible.has(l.from) && visible.has(l.to)),
  };
}

export function mixIssue(graph: SignalGraph, id: string) {
  if (!graph.coverage.partialMixes.includes(id)) return;
  return graph.coverage.partialMixReasons?.[id]?.join(" · ") || "Mix relationships incomplete";
}

export function signalCoverage(graph: SignalGraph, view?: { nodes: Set<string>; links: Set<SignalLink> }) {
  const { declaredMixes, decodedMixes, stop } = graph.coverage;
  const partialMixes = graph.coverage.partialMixes.filter(id => !view || view.nodes.has(id));
  const links = view ? [...view.links] : graph.links;
  const unresolved = links.filter(link => link.status === "unresolved").length;
  const missing = links.filter(link => link.status === "missing").length;
  const count = declaredMixes === null ? "Mix records unread"
    : decodedMixes !== declaredMixes ? decodedMixes + " of " + declaredMixes + " mix records decoded"
    : decodedMixes === 0 ? "No saved mixes"
    : decodedMixes + (decodedMixes === 1 ? " mix record decoded" : " mix records decoded");
  const limits = [
    ...(partialMixes.length ? [partialMixes.length + (partialMixes.length === 1 ? " mix needs review" : " mixes need review")] : []),
    ...(unresolved ? [unresolved + (unresolved === 1 ? " unresolved link" : " unresolved links")] : []),
    ...(missing ? [missing + (missing === 1 ? " missing target" : " missing targets")] : []),
  ];
  return {
    label: [count, ...limits].join(" · "),
    incomplete: declaredMixes === null || decodedMixes !== declaredMixes || limits.length > 0,
    details: [
      ...partialMixes.map(id => {
        const name = graph.nodes.find(node => node.id === id)?.label;
        return [name, id, mixIssue(graph, id)].filter(Boolean).join(" · ");
      }),
      ...links.filter(link => link.status !== "resolved" && !partialMixes.includes(link.from) &&
        !partialMixes.includes(link.to)).map(link => link.field + " · " + link.status),
      ...(stop ? ["Decoder stopped at " + stop.path + " · " + stop.reason + " · byte " + stop.offset] : []),
    ],
  };
}
