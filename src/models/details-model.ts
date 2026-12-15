import type { Setting, Snapshot } from "./api";
import { inversion, physicalLabel, physicalUncertainty, signalIndex } from "./signal-model.js";

export function detailIndex(doc: Snapshot) {
  const fields = new Map(doc.settings.map(field => [field.path, field]));
  const graph = signalIndex(doc.signalGraph);
  const links = new Map(doc.signalGraph.links.map(link => [link.field, link]));
  function display(field?: Setting): string {
    if (!field) return "Unread";
    if (field.typed.type === "absent") return "Unset";
    if (field.typed.type === "opaque" || field.access === "Unresolved enum") return "Unresolved · " + field.value;
    if (field.typed.type === "enum" && field.typed.stored.label === "Expo") {
      const exponent = fields.get(field.path + ".exponent");
      if (exponent) return "Expo " + display(exponent);
    }
    const source = doc.physicalSources[field.path];
    const link = links.get(field.path);
    if (field.typed.type === "reference" && field.typed.stored.collection === "curves") {
      const slot = field.typed.stored.slot;
      return ["CV" + (slot + 1), fields.get("curves[" + slot + "].name")?.value,
        link && link.status !== "resolved" && link.status].filter(Boolean).join(" · ");
    }
    if (link?.status === "resolved" && field.typed.type === "source" && field.typed.stored.category === 16 &&
        field.typed.stored.options <= 1 && graph.labels.has(link.from)) {
      return [graph.labels.get(link.from), inversion(link, fields)].filter(Boolean).join(" · ");
    }
    const label = source ? physicalLabel(source) : link && field.typed.type === "source" && graph.labels.get(link.from);
    const status = link && link.status !== "resolved" ? link.status : undefined;
    // A source name alone can hide saved options or duplicate slots.
    const name = label && label !== field.value && link?.role !== "destination" ? label : undefined;
    return [name, name && source ? undefined : field.value || "—",
      source && physicalUncertainty(source), link && inversion(link, fields), status].filter(Boolean).join(" · ");
  }
  return { fields, display, ...graph };
}

export type DetailIndex = ReturnType<typeof detailIndex>;

// Iterate the saved settings, not the graph's curve nodes. Two rates can select
// the same object and an unset selector can still have a saved condition.
export function assignments(index: DetailIndex, ids: string[]) {
  const selected = new Set(ids);
  const rows = [];
  for (const field of index.fields.values()) {
    const output = /^(channels\[\d+\])\.curve$/.exec(field.path);
    const mix = /^(mixes\[\d+\])(?:\.actions\[(\d+)\])?\.curve\.(?:default|rates\[(\d+)\]\.curve)$/.exec(field.path);
    const owner = output?.[1] ?? mix?.[1];
    if (!owner || !selected.has(owner)) continue;
    const action = mix?.[2];
    const rate = mix?.[3];
    if (field.typed.type === "absent" && !rate) {
      const count = index.fields.get(field.path.replace(/\.default$/, ".rates.count"))?.typed;
      if (output || (count?.type === "integer" && count.stored === 0)) continue;
    }
    const conditionPath = rate ? field.path.replace(/\.curve$/, ".condition") : undefined;
    const slot = field.typed.type === "reference" && field.typed.stored.collection === "curves"
      ? field.typed.stored.slot : undefined;
    const curve = slot === undefined ? undefined : "curves[" + slot + "]";
    const label = output ? "Output" : rate ? "Rate " + (Number(rate) + 1) : "Default";
    rows.push({ owner, field, conditionPath, curve, slot, label: action ? "Action " + (Number(action) + 1) + " · " + label : label,
      activation: action ? owner + ".actions[" + action + "].active_condition" : undefined });
  }
  return rows;
}

// Easy mode saves only Y coordinates. Space these by point index. Never
// substitute zero for a source or draw a segment across an unknown operand.
export function previewPoints(field?: Setting) {
  if (field?.typed.type !== "array") return;
  const points = field.typed.stored;
  if (points.length < 2) return;
  const result = [];
  for (const [i, point] of points.entries()) {
    if (typeof point !== "number" && (!point || typeof point !== "object" || !("x" in point && "y" in point))) return;
    const { x, y } = typeof point === "number" ? { x: 200 * i / (points.length - 1) - 100, y: point } : point;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    result.push({ x, y });
  }
  return result;
}
