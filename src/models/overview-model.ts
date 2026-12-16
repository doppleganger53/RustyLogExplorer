import type { Setting, Snapshot } from "./api";
import { inversion, physicalLabel, signalIndex, type SignalKind } from "./signal-model.js";

export const collections = [
  { section: "Outputs", root: "channels", title: "Outputs", prefix: "CH", columns: ["Saved name", "Limits", "Direction", "Subtrim / center"] },
  { section: "Mixes", root: "mixes", title: "Mixes", prefix: "M", columns: ["Input", "Destination", "Operation", "Weight / rates", "Activation"] },
  { section: "Flight modes", root: "flight_modes", title: "Flight modes", prefix: "FM", columns: ["Activation", "Fade in", "Fade out"] },
  { section: "Logic switches", root: "logic_switches", title: "Logical switches", prefix: "L", columns: ["Operator", "Operands", "Activation"] },
  { section: "Special functions", root: "functions", title: "Special functions", prefix: "#", columns: ["Action", "Enabled", "Activation"] },
  { section: "Telemetry", root: "telemetry.sensors", title: "Sensors", prefix: "Slot ", columns: ["Physical ID", "Application ID", "Variant"] },
];

export type Collection = typeof collections[number];
export type Overview = ReturnType<typeof overview>;

export function overview(doc: Snapshot) {
  const values = new Map(doc.settings.map(f => [f.path, f.value]));
  const records = new Map<string, Map<string, Setting[]>>();
  for (const f of doc.settings) {
    const match = /^([^[]+)\[\d+\]/.exec(f.path);
    if (!match) continue;
    const [id, root] = match;
    const objects = records.get(root) ?? new Map<string, Setting[]>();
    const fields = objects.get(id) ?? [];
    fields.push(f);
    objects.set(id, fields);
    records.set(root, objects);
  }
  const graph = signalIndex(doc.signalGraph);
  for (const node of graph.nodes.values()) {
    const name = values.get(node.id + ".name");
    if (node.kind === "output" && name && !node.label.includes(name)) graph.labels.set(node.id, node.label + " · " + name);
  }
  const settings = new Map(doc.settings.map(f => [f.path, f]));
  return { doc, values, records, settings, ...graph };
}

export function countCaption(view: Overview, root: string): string {
  const { doc, records, values } = view;
  if (root === "telemetry.sensors") {
    const t = doc.telemetryCoverage;
    if (t.state === "unread") return "Unread";
    if (t.state === "partial") return t.decodedRecords + " of " + t.declaredRecords + " · partial";
    return String(t.records);
  }
  const objects = records.get(root);
  const count = objects?.size ?? 0;
  if (root === "channels") {
    if (!objects || !count) return "Unread";
    const used = [...objects.keys()].filter(id => values.get(id + ".default") === "Custom" || view.nodes.has(id));
    return used.length + (count < 64 ? " · partial" : " configured or linked");
  }
  const declared = values.get(root + ".count");
  if (declared === undefined) return count ? count + " · partial" : "Unread";
  const read = root === "mixes" ? doc.signalGraph.coverage.decodedMixes : count;
  const stopped = doc.decodeStop?.path.split(/[.\[]/)[0] === root;
  if (read !== Number(declared) || stopped) return read + " of " + declared + " · partial";
  return declared;
}

export function recordCells(view: Overview, collection: Collection, id: string, fields: Setting[]) {
  const get = (leaf: string) => view.values.get(id + "." + leaf) ?? "";
  const all = (pattern: RegExp) => fields.filter(f => pattern.test(f.path)).map(f => f.value).join(" · ");
  const slot = Number(id.slice(id.indexOf("[") + 1, -1));
  const title = collection.prefix + (["telemetry.sensors", "flight_modes"].includes(collection.root) ? slot : slot + 1);
  const name = get("name") || (collection.root === "mixes" ? get("key") : "");
  const label = [title, name].filter(Boolean).join(" · ");
  function operand(path: string) {
    const source = view.doc.physicalSources[path];
    const assignment = source && physicalLabel(source);
    if (assignment) return assignment + (source.uncertainty || source.unknownOptions ? " (verify)" : "");
    const link = view.incoming.get(id)?.find(l => l.field === path && l.status === "resolved");
    const typed = view.settings.get(path)?.typed;
    if (link && typed?.type === "source" && view.labels.has(link.from)) {
      const option = inversion(link, view.settings);
      if (!typed.stored.options || option) return [view.labels.get(link.from), option].filter(Boolean).join(" · ");
    }
    return view.values.get(path) || "";
  }
  const condition = operand(id + ".active_condition");
  const mask = get("flight_mode_mask");
  const active = mask.startsWith("Excluded from ") ? [condition, mask.split(" · ")[0]].filter(Boolean).join(" · ") : condition;
  switch (collection.root) {
    case "channels": {
      const direction = get("invert");
      return [title, name, [get("limit_min") || "?", get("limit_max") || "?"].join(" … "),
        direction === "On" ? "Reversed" : direction === "Off" ? "Normal" : direction, get("subtrim") || get("center")];
    }
    case "mixes": {
      const inputs = view.incoming.get(id)?.filter(l => l.role === "value") ?? [];
      const outputs = view.outgoing.get(id)?.filter(l => l.role === "destination") ?? [];
      const caption = (key: string, status: string) => (view.labels.get(key) ?? key) + (status === "resolved" ? "" : " · " + status);
      // Free mixes store each weight and its rate selectors under a separate action.
      const groups = new Map<string, Set<string>>();
      for (const field of fields) {
        const match = /^(mixes\[\d+\](?:\.actions\[\d+\])?)\.(?:weight|(rates\[\d+\])\.(?:condition|value))$/.exec(field.path);
        if (!match) continue;
        const [, owner, rate] = match;
        const rates = groups.get(owner) ?? new Set<string>();
        if (rate) rates.add(owner + "." + rate);
        groups.set(owner, rates);
      }
      const saved = (path: string) => view.settings.get(path)?.typed?.type === "absent" ? "Unset" : operand(path) || "Unread";
      const percent = (s: string) => /^-?\d+$/.test(s) ? s + "%" : s;
      const weights = fields.filter(f => /\.weights\[\d+\]$/.test(f.path)).map(f => operand(f.path));
      const activations = [active];
      const detailed = [...groups].some(([owner, rates]) => rates.size || (owner !== id && view.settings.has(owner + ".active_condition")));
      for (const [owner, rates] of groups) {
        const base = saved(owner + ".weight");
        if (!detailed) {
          weights.push(base);
          continue;
        }
        const action = /\.actions\[(\d+)\]$/.exec(owner);
        const prefix = action ? "Action " + (Number(action[1]) + 1) + " · " : "";
        if (action) activations.push(prefix + saved(owner + ".active_condition"));
        weights.push(prefix + "Default " + percent(base));
        for (const rate of rates) weights.push(saved(rate + ".condition") + " → " + percent(saved(rate + ".value")));
      }
      return [label, inputs.map(l => caption(l.from, l.status)).join(", ") || get("input"),
        outputs.map(l => caption(l.to, l.status)).join(", "), get("operation"), weights.join(detailed ? "\n" : " · "),
        activations.filter(Boolean).join("\n")];
    }
    case "flight_modes": return [label, active, get("fade_in"), get("fade_out")];
    case "logic_switches": return [label, get("key"), all(/\.values\[\d+\]$/), active];
    case "functions": return [label, get("key"), get("enabled"), active];
    default: return [label, get("physical_id"), get("application_id"), get("variant")];
  }
}

const categories: Record<SignalKind, string> = {
  mix: "Mixes", output: "Outputs", control: "Controls", source: "Sources", logic: "Logical switches",
  function: "Special functions", curve: "Curves", variable: "Variables", trim: "Trims", mode: "Flight modes",
  sensor: "Sensors", timer: "Timers", widget: "Widgets", rf: "RF", trainer: "Trainer", lua: "Lua",
};

export interface Result { label: string; id?: string; field?: string }

export function searchGroups(view: Overview, query: string) {
  const groups = new Map<string, Result[]>();
  const needle = query.trim().toLowerCase();
  if (!needle) return groups;
  function add(group: string, result: Result) {
    const entries = groups.get(group) ?? [];
    entries.push(result);
    groups.set(group, entries);
  }
  for (const node of view.nodes.values()) {
    const label = view.labels.get(node.id)!;
    const group = categories[node.kind];
    if ([label, node.id, group, view.values.get(node.id + ".name")].some(s => s?.toLowerCase().includes(needle))) {
      add(group, { id: node.id, label });
    }
  }
  for (const f of view.doc.settings) {
    const source = view.doc.physicalSources[f.path];
    const assignment = source && physicalLabel(source);
    if ([f.section, f.path, f.value, assignment].some(s => s?.toLowerCase().includes(needle))) {
      const label = assignment ? assignment + (source.uncertainty || source.unknownOptions ? " (verify)" : "") : f.value;
      add("Settings · " + f.section, { field: f.path, label: label || "—" });
    }
  }
  return groups;
}

export function stagedSettingCount(doc: Pick<Snapshot, "staged">): number {
  // Saving a changed model updates these header fields automatically.
  return doc.staged.filter(({ path }) => path !== "header.crc" && path !== "header.payload_length").length;
}
