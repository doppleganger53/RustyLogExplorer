export type SignalKind = "control" | "mix" | "output" | "source";
export type SignalRole = "value" | "activation" | "destination";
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
}

export interface SignalGraph {
  nodes: SignalNode[];
  links: SignalLink[];
  coverage: {
    declaredMixes: number | null;
    decodedMixes: number;
    partialMixes: string[];
    stop: { path: string; reason: string; offset: number } | null;
  };
}

export interface PhysicalSource {
  id: string;
  category: number;
  member: number;
  options: number;
  control: { id: string; kind: "stick" | "pot" | "slider" | "switch"; name: string } | null;
  position: "up" | "middle" | "down" | null;
  inverted: boolean | null;
  unknownOptions: number;
  uncertainty: "unsupported_board" | "radio_configuration" | "unknown_member" | null;
}

export const roleLabel: Record<SignalRole, string> = {
  value: "Value input", activation: "Activation condition", destination: "Destination",
};

const uncertaintyLabel: Record<NonNullable<PhysicalSource["uncertainty"]>, string> = {
  unsupported_board: "Physical controls are unverified on this radio",
  radio_configuration: "Requires the radio configuration",
  unknown_member: "Unknown physical control",
};

export function physicalLabel(source: PhysicalSource): string | undefined {
  if (!source.control) return;
  return [source.control.name, source.position].filter(Boolean).join(" ") +
    (source.inverted ? " · inverted" : "");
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
  if (source.uncertainty) details.push(uncertaintyLabel[source.uncertainty]);
  if (source.unknownOptions) details.push("Unknown options " + hex(source.unknownOptions, 2));
  if (!details.length) return;
  details.push("Raw source " + hex(source.category, 2) + " / " + hex(source.member, 4) +
    " / " + hex(source.options, 2));
  return details.join(" · ");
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
    return [node.id, slot ? node.label + " · Mix " + (Number(slot[1]) + 1) : node.label];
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

function follow(index: SignalIndex, start: string, direction: "forward" | "backward") {
  const adjacent = direction === "forward" ? index.outgoing : index.incoming;
  const links = new Set<SignalLink>();
  const visited = new Set([start]);
  const queue = [start];
  for (const current of queue) {
    for (const link of adjacent.get(current) ?? []) {
      links.add(link);
      const next = direction === "forward" ? link.to : link.from;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return links;
}

export function signalTrace(index: SignalIndex, start: string, branch?: string) {
  const kind = index.nodes.get(start)?.kind;
  const links = new Set<SignalLink>();
  if (kind === "mix" || kind === "output") {
    for (const link of follow(index, start, "backward")) links.add(link);
  }
  if (kind && kind !== "output") {
    const forward = follow(index, start, "forward");
    const routeToBranch = branch && follow(index, branch, "backward");
    for (const link of forward) if (!routeToBranch || routeToBranch.has(link)) links.add(link);
  }
  // Show the conditions on the traversed route, without following other
  // destinations of those conditions or of the selected output's contributors.
  const nodes = new Set([start]);
  for (const { from, to } of links) { nodes.add(from); nodes.add(to); }
  for (const id of nodes) {
    if (index.nodes.get(id)?.kind !== "mix") continue;
    for (const link of index.incoming.get(id) ?? []) {
      if (link.role === "activation") {
        links.add(link);
        nodes.add(link.from);
      }
    }
  }
  return { nodes, links };
}

export function signalCoverage(graph: SignalGraph) {
  const { declaredMixes, decodedMixes, partialMixes, stop } = graph.coverage;
  const unresolved = graph.links.filter(link => link.status === "unresolved").length;
  const missing = graph.links.filter(link => link.status === "missing").length;
  const count = declaredMixes === null ? "Mix records unread"
    : decodedMixes !== declaredMixes ? decodedMixes + " of " + declaredMixes + " mix records decoded"
    : decodedMixes === 0 ? "No saved mixes"
    : decodedMixes + (decodedMixes === 1 ? " mix record decoded" : " mix records decoded");
  const limits = [
    ...(partialMixes.length ? ["Some mix links unavailable"] : []),
    ...(unresolved ? [unresolved + (unresolved === 1 ? " unresolved link" : " unresolved links")] : []),
    ...(missing ? [missing + (missing === 1 ? " missing target" : " missing targets")] : []),
  ];
  return {
    label: [count, ...limits].join(" · "),
    incomplete: declaredMixes === null || decodedMixes !== declaredMixes || limits.length > 0,
    details: [
      ...(partialMixes.length ? ["Only directly decoded links are shown for " +
        partialMixes.map(id => graph.nodes.find(node => node.id === id)?.label ?? id).join(", ") + "."] : []),
      ...(stop ? ["Decoder stopped at " + stop.path + " · " + stop.reason + " · byte " + stop.offset] : []),
    ],
  };
}
