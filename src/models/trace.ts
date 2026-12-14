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

function overview(index: SignalIndex, functions?: boolean) {
  if (functions) {
    const actions = [...index.nodes.values()].filter(n => n.kind === "function");
    return upstream(index, actions.map(n => n.id));
  }
  const nodes = new Set<string>();
  for (const { id, kind } of index.nodes.values()) {
    // Special functions belong to their dedicated overview. Do not remove
    // their consumers from the shared index used by traces and diagnostics.
    if (kind === "function") continue;
    const uses = index.outgoing.get(id) ?? [];
    if (kind === "source") {
      const edges = [...uses, ...(index.incoming.get(id) ?? [])];
      if (edges.length && edges.every(l => index.nodes.get(l.from === id ? l.to : l.from)?.kind === "function")) continue;
    }
    if (kind === "curve" && uses.length && uses.every(e => index.nodes.get(e.to)?.kind === "mix")) continue;
    nodes.add(id);
  }
  const links = new Set<SignalLink>();
  for (const id of nodes) {
    for (const edge of index.outgoing.get(id) ?? []) {
      if (nodes.has(edge.to)) links.add(edge);
    }
  }
  return { nodes, links };
}

export const contextKey = (edge: SignalLink) => JSON.stringify([edge.from, edge.to, edge.role, edge.field]);

export function traceView(index: SignalIndex, state: TraceState) {
  const { selected, target, expanded } = state;
  const context: SignalLink[] = [];
  const more = new Set<string>();
  if ((selected && !index.nodes.has(selected)) || (target && !index.nodes.has(target))) {
    return { nodes: new Set<string>(), links: new Set<SignalLink>(), context, more };
  }
  if (!selected) return { ...overview(index, state.functions), context, more };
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
