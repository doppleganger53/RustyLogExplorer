import type { DiagramView } from "./explorer";
import type { SignalNode } from "./signal-model";

export const boxWidth = 212, boxHeight = 32;
const gap = 88, rowGap = 18, row = boxHeight + rowGap, margin = 40;

export interface Box {
  id: string;
  members: SignalNode[];
  group?: string;
  x: number;
  y: number;
}

// Only connected, resolved logic operands establish a chain. Traversing both
// directions keeps shared branches in the same group even in a cycle.
function logicGroups({ nodes, links }: DiagramView) {
  const neighbors = new Map(nodes.filter(n => n.kind === "logic").map(n => [n.id, [] as string[]]));
  for (const { from, to, status } of links) {
    if (status !== "resolved" || !neighbors.has(from) || !neighbors.has(to)) continue;
    neighbors.get(from)!.push(to);
    neighbors.get(to)!.push(from);
  }
  const groups = new Map<string, string>();
  for (const [id, adjacent] of neighbors) {
    if (!adjacent.length || groups.has(id)) continue;
    const queue = new Set([id]);
    for (const member of queue) for (const next of neighbors.get(member)!) queue.add(next);
    if (queue.size > 1) for (const member of queue) groups.set(member, id);
  }
  return groups;
}

const natural = new Intl.Collator("en", { numeric: true }).compare;

function inputOrder(view: DiagramView) {
  const controls = new Map(view.controls?.map(c => [c.id, c]));
  const sticks = ["Aileron", "Elevator", "Throttle", "Rudder"];
  const kinds = ["stick", "switch", "function_switch", "pot", "slider", "trim", "gyro", "trainer"];
  return (a: Box, b: Box) => {
    const left = controls.get(a.id), right = controls.get(b.id);
    if (!left || !right) return Number(!!right) - Number(!!left) || natural(a.id, b.id);
    return kinds.indexOf(left.kind) - kinds.indexOf(right.kind)
      || (left.kind === "stick" ? sticks.indexOf(left.name) - sticks.indexOf(right.name) : 0)
      || natural(left.name, right.name);
  };
}

export function diagramLayout(view: DiagramView) {
  // Filter before grouping and ranking so hidden links cannot reserve a
  // column, join two logic chains or influence the ordering of a neighbor.
  const hidden = view.state.hiddenLines;
  const links = view.links.filter(link => !hidden?.has(link.role) &&
    (link.status === "resolved" || !hidden?.has("unknown")));
  const connected = new Set(links.flatMap(link => [link.from, link.to]));
  const groups = logicGroups({ ...view, links });
  const byId = new Map<string, Box>();
  const resets = view.resetGroup && new Set([...view.resetGroup].filter(id => connected.has(id)));
  if (resets && resets.size > 1) {
    const first = [...resets][0];
    for (const id of resets) groups.set(id, first);
  }
  const reverse = view.area === "functions";
  const candidates: Box[] = [];
  for (const node of view.nodes) {
    const { id } = node;
    if (!connected.has(id)) continue;
    const group = groups.get(id);
    const folded = group && (view.overview ? !view.state.expanded.has(group) : view.state.collapsed.has(group));
    const representative = folded ? group : id;
    let box = byId.get(representative);
    if (!box) {
      box = { id: representative, members: [], group, x: 0, y: 0 };
      byId.set(representative, box);
      candidates.push(box);
    }
    box.members.push(node);
    byId.set(id, box);
  }

  const neighbors = new Map(candidates.map(box => [box, new Set<Box>()]));
  const edges = links.flatMap(link => {
    const from = byId.get(link.from), to = byId.get(link.to);
    if (!from || !to || (from === to && from.members.length > 1)) return [];
    neighbors.get(from)!.add(to);
    neighbors.get(to)!.add(from);
    return [{ from, to, link }];
  });
  // Internal edges of a folded chain are not visible connectors.
  const boxes = candidates.filter(box => neighbors.get(box)!.size);
  const selected = view.selected && byId.get(view.selected);
  if (!boxes.length || (view.selected && (!selected || !boxes.includes(selected)))) {
    return { boxes: [], routes: [], width: 0, height: 0 };
  }
  // Keep physical inputs together. Reserve distinct columns for configured
  // modes and mixes, using only the remaining middle lanes for processing.
  const incoming = new Set(edges.map(e => e.to));
  const outgoing = new Set(edges.map(e => e.from));
  const calculated = new Set(edges.filter(e => e.link.role === "value" && e.link.status === "resolved").map(e => e.to));
  const control = !view.area && view.overview;
  const modes = boxes.filter(b => b.members[0].kind === "mode");
  const inputs: Box[] = [], mixes: Box[] = [], outputs: Box[] = [];
  const processors = new Set<Box>();
  for (const box of boxes) {
    const kind = box.members[0].kind;
    if (kind === "mode") continue;
    if (kind === "mix" && !reverse) mixes.push(box);
    else if (kind === "function" || (kind === "output" && control) || resets?.has(box.id)) outputs.push(box);
    else if (kind === "control" || (kind === "sensor" && !calculated.has(box)) ||
        (!incoming.has(box) && kind !== "logic" && kind !== "output")) inputs.push(box);
    else if (outgoing.has(box)) processors.add(box);
    else outputs.push(box);
  }

  const depth = 3 - Number(!!mixes.length) - Number(!!modes.length);
  const layers: Box[][] = Array.from({ length: depth }, () => []);
  const rank = new Map([...processors].map(b => [b, 0]));
  // Bounded relaxation keeps feedback and unusually long chains local.
  for (let step = 1; step < depth; ++step) {
    for (const { from, to } of edges) {
      if (processors.has(from) && processors.has(to) && rank.get(from)! >= step - 1) rank.set(to, step);
    }
  }
  for (const box of processors) layers[rank.get(box)!].push(box);
  const beforeMode = edges.some(e => modes.includes(e.to) && processors.has(e.from));
  layers.splice(beforeMode ? 1 : 0, 0, modes);
  const columns = [inputs, ...layers, mixes, outputs];
  const order = view.state.order ?? "mixes";
  const anchor = reverse ? outputs : control && order === "inputs" ? inputs
    : control && order === "channels" ? outputs : mixes;
  anchor.sort(anchor === inputs ? inputOrder(view) : (a, b) => natural(a.id, b.id));
  const heights = columns.map(column => column.length);
  const rows = Math.max(1, ...heights);
  const populated = columns.filter(column => column.length);
  if (reverse) populated.reverse();
  for (const [i, column] of populated.entries()) {
    column.forEach((box, j) => {
      box.x = margin + i * (boxWidth + gap);
      box.y = margin + j * row;
    });
  }
  const pivot = columns.indexOf(anchor);
  const sweep = [...columns.slice(0, pivot).reverse(), ...columns.slice(pivot + 1)];
  for (const column of sweep) {
    const target = new Map(column.map(box => {
      const linked = [...neighbors.get(box)!];
      return [box, linked.length ? linked.reduce((sum, n) => sum + n.y, 0) / linked.length : Infinity];
    }));
    column.sort((a, b) => target.get(a)! - target.get(b)!);
    let next = margin;
    column.forEach((box, i) => {
      const desired = target.get(box)!;
      const last = margin + (rows - column.length + i) * row;
      box.y = Math.min(last, Math.max(next, isFinite(desired) ? Math.round((desired - margin) / row) * row + margin : next));
      next = box.y + row;
    });
  }
  const occupied = new Map(populated.map(column => [column[0].x, new Set(column.map(b => b.y))]));
  const direction = reverse ? -1 : 1;
  const stride = direction * (boxWidth + gap);
  const counts = new Map<Box, number>();
  const totals = new Map<Box, number>();
  for (const edge of edges) totals.set(edge.to, (totals.get(edge.to) ?? 0) + 1);
  const resetPorts = new Map<Box, number>();
  for (const { from, to } of edges) {
    if (to.members.length > 1 && resets?.has(to.id) && !resetPorts.has(from))
      resetPorts.set(from, resetPorts.size + 1);
  }
  const routes = edges.map(({ from, to, link }) => {
    const port = (counts.get(to) ?? 0) + 1;
    counts.set(to, port);
    // One shared port per trigger while collapsed. Keep every field for inspection.
    const offset = to.members.length > 1 && resets?.has(to.id)
      ? resetPorts.get(from)! / (resetPorts.size + 1) - .5 : port / (totals.get(to)! + 1) - .5;
    const x = from.x + (reverse ? 0 : boxWidth), y = from.y + boxHeight / 2 + offset * (boxHeight - 16);
    const end = to.x + (reverse ? boxWidth + 3 : -3), bottom = to.y + boxHeight / 2 + offset * (boxHeight - 10);
    const lane = direction * (22 + offset * 26);
    // Carry a wire straight through empty rows before bending into its target.
    // Otherwise use the gutters, including return links and self-loops.
    let bend = x;
    while (direction * (end - bend) > gap && !occupied.get(bend + stride - (reverse ? 0 : boxWidth))?.has(from.y)) {
      bend += stride;
    }
    const path = direction * (end - bend) === gap - 3
      ? `M${x} ${y}${bend === x ? "" : " H" + bend} C${bend + direction * gap * .55} ${y} ${end - direction * gap * .55} ${bottom} ${end} ${bottom}`
      : `M${x} ${y} H${x + lane} V${to.y - rowGap / 2 + offset * (rowGap - 10)} H${end - lane} V${bottom} H${end}`;
    return { link, path };
  });
  return {
    boxes: populated.flat(), routes,
    width: 2 * margin + populated.length * (boxWidth + gap) - gap,
    height: 2 * margin + (rows - 1) * row + boxHeight,
  };
}
