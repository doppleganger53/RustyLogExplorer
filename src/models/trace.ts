import type { Snapshot } from "./api";
import type { TraceState } from "./explorer";
import { between, signalTrace, type SignalIndex, type SignalLink } from "./signal-model.js";

function addLink(nodes: Set<string>, links: Set<SignalLink>, edge: SignalLink) {
  nodes.add(edge.from);
  nodes.add(edge.to);
  links.add(edge);
}

// Follow only contributors to the chosen destinations. Do not pull in sibling
// consumers of a shared operand or manufacture edges between visible objects.
function upstream(index: SignalIndex, roots: Iterable<string>, allowed?: Set<SignalLink>) {
  const nodes = new Set(roots);
  const links = new Set<SignalLink>();
  for (const id of nodes) {
    for (const edge of index.incoming.get(id) ?? []) {
      if (!allowed || allowed.has(edge)) addLink(nodes, links, edge);
    }
  }
  return { nodes, links };
}

// A reset is saved configuration even when no consumer reads the sensor.
// Keep ambiguous assignments individually inspectable in the overview.
export function resetOnlySensors(index: SignalIndex): Set<string> {
  const group = new Set<string>();
  for (const { id, kind } of index.nodes.values()) {
    if (kind !== "sensor" || index.outgoing.get(id)?.length) continue;
    const inputs = index.incoming.get(id);
    if (inputs?.length && inputs.every(e => e.role === "activation" &&
        e.status === "resolved" && e.field === id + ".reset_source")) group.add(id);
  }
  return group;
}

function overview(index: SignalIndex, area: TraceState["area"]) {
  const all = [...index.nodes.values()];
  if (area === "functions") return upstream(index, all.filter(n => n.kind === "function").map(n => n.id));

  if (area === "sensors") {
    // Finish downstream traversal before adding context. A shared switch
    // must not introduce its other actions, or a channel its other writes.
    // A terminal calculation can itself have inputs. Keep it in full traces,
    // but do not bring it back into this overview via its upstream sensor.
    const resets = resetOnlySensors(index);
    const nodes = new Set(all.filter(n => n.kind === "sensor" &&
      (index.outgoing.get(n.id)?.length || resets.has(n.id) ||
        index.incoming.get(n.id)?.some(e => e.status !== "resolved"))).map(n => n.id));
    const links = new Set<SignalLink>();
    const uncertain: SignalLink[] = [];
    for (const id of nodes) {
      for (const edge of index.outgoing.get(id) ?? []) {
        if (index.nodes.get(edge.to)?.kind === "sensor" && !nodes.has(edge.to)) continue;
        if (edge.status === "resolved") addLink(nodes, links, edge);
        else uncertain.push(edge);
      }
    }
    const consumers = new Set(nodes);
    for (const id of nodes) {
      for (const edge of index.incoming.get(id) ?? []) {
        if (consumers.has(id) && !consumers.has(edge.from) &&
            edge.role !== "activation" && edge.role !== "modifier" &&
            !(edge.role === "value" && index.nodes.get(id)?.kind === "logic")) continue;
        if (edge.status === "resolved") addLink(nodes, links, edge);
        else uncertain.push(edge);
      }
    }
    for (const edge of uncertain) addLink(nodes, links, edge);
    return { nodes, links };
  }

  // Keep saved mixes (including inactive or incomplete writes) and
  // configured outputs. Mix curve assignments remain in the full trace.
  const roots = all.filter(n => n.kind === "mix" || n.kind === "output").map(n => n.id);
  const allowed = new Set<SignalLink>();
  for (const edges of index.incoming.values()) {
    for (const edge of edges) {
      if (index.nodes.get(edge.from)?.kind === "curve" && index.nodes.get(edge.to)?.kind === "mix" &&
          !index.outgoing.get(edge.from)?.some(e => index.nodes.get(e.to)?.kind === "output")) continue;
      allowed.add(edge);
    }
  }
  return upstream(index, roots, allowed);
}

export const contextKey = (edge: SignalLink) => JSON.stringify([edge.from, edge.to, edge.role, edge.field]);

// Use the saved count, not the filtered graph, to identify a lone default.
function alwaysDefault(doc: Snapshot) {
  const count = doc.settings.find(f => f.path === "flight_modes.count")?.typed;
  if (count?.type !== "integer" || count.stored !== 1) return false;
  const gate = doc.settings.find(f => f.path === "flight_modes[0].active_condition")?.typed;
  return gate?.type === "absent" || (gate?.type === "source" && gate.stored.category === 1 &&
    gate.stored.member === 0 && gate.stored.options === 0);
}

export function traceView(index: SignalIndex, state: TraceState, doc?: Snapshot) {
  const { selected, target, expanded } = state;
  const context: SignalLink[] = [];
  const more = new Set<string>();
  if ((selected && !index.nodes.has(selected)) || (target && !index.nodes.has(target))) {
    return { nodes: new Set<string>(), links: new Set<SignalLink>(), context, more };
  }
  if (!selected) {
    const view = overview(index, state.area);
    const mode = "flight_modes[0]";
    if (view.nodes.has(mode) && doc && alwaysDefault(doc) && !index.incoming.get(mode)?.length &&
        index.outgoing.get(mode)?.every(e => e.status === "resolved")) {
      view.nodes.delete(mode);
      for (const edge of index.outgoing.get(mode)!) view.links.delete(edge);
    }
    return { ...view, context, more };
  }
  if (target) {
    const route = between(index, selected, target);
    const nodes = new Set(route.nodes);
    const links = new Set(route.links);
    for (const edge of route.context) {
      if (!route.nodes.has(edge.to)) continue;
      context.push(edge);
      if (!expanded.has(contextKey(edge))) continue;
      addLink(nodes, links, edge);
      for (const parent of upstream(index, [edge.from], route.context).links) addLink(nodes, links, parent);
    }
    return { nodes, links, context, more };
  }
  const full = signalTrace(index, selected);
  if (!state.direct) return { ...full, context, more };
  const nodes = new Set([selected]);
  const links = new Set<SignalLink>();
  for (const edge of full.links) {
    if (edge.from === selected || edge.to === selected || expanded.has(edge.from) || expanded.has(edge.to)) {
      addLink(nodes, links, edge);
    }
  }
  for (const edge of full.links) {
    if (links.has(edge)) continue;
    if (nodes.has(edge.from)) more.add(edge.from);
    if (nodes.has(edge.to)) more.add(edge.to);
  }
  return { nodes, links, context, more };
}

const bySlot = new Intl.Collator("en", { numeric: true }).compare;
export function mixStacks(index: SignalIndex, links: Set<SignalLink>) {
  const stacks = new Map<string, SignalLink[]>();
  for (const edge of links) {
    if (edge.role !== "destination" || index.nodes.get(edge.from)?.kind !== "mix"
      || index.nodes.get(edge.to)?.kind !== "output") continue;
    const stack = stacks.get(edge.to) ?? [];
    stack.push(edge);
    stacks.set(edge.to, stack);
  }
  for (const stack of stacks.values()) stack.sort((a, b) => bySlot(a.from, b.from) || bySlot(a.field, b.field));
  return stacks;
}
