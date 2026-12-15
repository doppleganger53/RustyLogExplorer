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

function mixIndex(box: Box) {
  return Number(/^mixes\[(\d+)\]$/.exec(box.id)?.[1] ?? Infinity);
}

export function diagramLayout(view: DiagramView) {
  const groups = logicGroups(view);
  const byId = new Map<string, Box>();
  const columns: Box[][] = [[], [], [], [], [], []];
  const calculated = new Set(view.links.filter(l => l.role === "value" && l.status === "resolved").map(l => l.to));
  const destinations = new Set(view.links.map(link => link.to));
  const suppliers = new Set(view.links.map(link => link.from));
  // Reset conditions do not turn a raw sensor into a processing step.
  // Place direct inputs beside their earliest consumer to avoid routing
  // every stick around the logic column. Feedback uses the return lanes.
  const ranks = new Map(view.nodes.map(({ id, kind }) => {
    const rank = kind === "mix" ? 3 : kind === "output" ? 4 : kind === "function" ? 5
      : kind === "sensor" ? (calculated.has(id) ? 1 : 0)
      : kind === "logic" ? 2 : !destinations.has(id) ? 0 : suppliers.has(id) ? 2 : 5;
    return [id, rank] as [string, number];
  }));
  const inputs = new Map<string, number>();
  for (const { from, to } of view.links) {
    if (!destinations.has(from)) inputs.set(from, Math.min(inputs.get(from) ?? 3, ranks.get(to) ?? 0));
  }
  for (const node of view.nodes) {
    const { id, kind } = node;
    const group = groups.get(id);
    const folded = group && (view.overview ? !view.state.expanded.has(group) : view.state.collapsed.has(group));
    const representative = folded ? group : id;
    let box = byId.get(representative);
    if (!box) {
      box = { id: representative, members: [], group, x: 0, y: 0 };
      const column = kind !== "sensor" && ranks.get(id) === 0 && inputs.has(id)
        ? Math.max(0, inputs.get(id)! - 1) : ranks.get(id)!;
      columns[column].push(box);
    }
    box.members.push(node);
    byId.set(id, box);
  }

  // Keep one globally ordered mix column, even across disconnected components.
  // Align other columns with their neighbors, leaving isolated objects last.
  columns[3].sort((a, b) => mixIndex(a) - mixIndex(b));
  const neighbors = new Map(columns.flat().map(box => [box, new Set<Box>()]));
  const edges = view.links.flatMap(link => {
    const from = byId.get(link.from), to = byId.get(link.to);
    if (!from || !to || (from === to && from.members.length > 1)) return [];
    neighbors.get(from)!.add(to);
    neighbors.get(to)!.add(from);
    return [{ from, to, link }];
  });
  const heights = columns.map(column => column.length);
  const rows = Math.max(1, ...heights);
  const populated = columns.filter(column => column.length);
  for (const [i, column] of populated.entries()) {
    column.forEach((box, j) => {
      box.x = margin + i * (boxWidth + gap);
      box.y = margin + j * row;
    });
  }
  for (const column of [columns[4], columns[5], columns[2], columns[1], columns[0]]) {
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
  const counts = new Map<Box, number>();
  const totals = new Map<Box, number>();
  for (const edge of edges) totals.set(edge.to, (totals.get(edge.to) ?? 0) + 1);
  const routes = edges.map(({ from, to, link }) => {
    const port = (counts.get(to) ?? 0) + 1;
    counts.set(to, port);
    const offset = port / (totals.get(to)! + 1) - .5;
    const x = from.x + boxWidth, y = from.y + boxHeight / 2 + offset * (boxHeight - 16);
    const end = to.x - 3, bottom = to.y + boxHeight / 2 + offset * (boxHeight - 10);
    const lane = 22 + offset * 26;
    // Use the spaces between rows for long spans, return links and self-loops.
    const path = end - x === gap - 3
      ? `M${x} ${y} C${x + gap * .55} ${y} ${end - gap * .55} ${bottom} ${end} ${bottom}`
      : `M${x} ${y} H${x + lane} V${to.y - rowGap / 2 + offset * (rowGap - 10)} H${end - lane} V${bottom} H${end}`;
    return { link, path };
  });
  return {
    boxes: populated.flat(), routes,
    width: 2 * margin + populated.length * (boxWidth + gap) - gap,
    height: 2 * margin + (rows - 1) * row + boxHeight,
  };
}
