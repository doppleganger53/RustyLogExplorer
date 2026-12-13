import type { Setting, Snapshot } from "./api";

type Edge = Snapshot["graph"]["edges"][number];
export type Direction = "incoming" | "outgoing";
export type Link = Edge & { id: number; caption: string };
export interface ModelObject {
  path: string;
  name: string;
  context: string;
  group: string;
  status: Edge["status"];
  setting?: string;
  incoming: Link[];
  outgoing: Link[];
  search: string;
  settingPaths: string[];
}

const types: Record<string, [string, string]> = {
  "telemetry.sensors": ["Sensor", "Sensors"],
  timers: ["Timer", "Timers"],
  logic_switches: ["Logic switch", "Logic switches"],
  channels: ["Output", "Outputs"],
  "trainer.channels": ["Trainer channel", "Trainer channels"],
  mixes: ["Mix", "Mixes"],
  curves: ["Curve", "Curves"],
  functions: ["Special function", "Special functions"],
  flight_modes: ["Flight mode", "Flight modes"],
  variables: ["Variable", "Variables"],
  screens: ["Screen", "Screens"],
  widgets: ["Widget", "Widgets"],
  "lua.sources": ["Lua source", "Lua sources"],
  "lua.tasks": ["Lua task", "Lua tasks"],
  "rf.modules": ["RF module", "RF modules"],
  "rf.model_ids": ["RF model ID", "RF model IDs"],
  "rf.module_types": ["RF module type", "RF module types"],
  "checklist.pot_values": ["Checklist potentiometer", "Checklist potentiometers"],
  trims: ["Trim", "Trims"],
  cross_trims: ["Cross trim", "Cross trims"],
  extra_trims: ["Extra trim", "Extra trims"],
};

function words(value: string): string {
  const phrase = value.replace(/_/g, " ").replace(/\[(\d+)\]/g, (_, n) => ` ${Number(n) + 1}`);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

export function fieldCaption({ from, field }: Pick<Edge, "from" | "field">): string {
  if (field === from) return from.startsWith("cross_trims[") ? "Trim assignment" : "Reference";
  const leaf = field.slice(from.length + 1);
  const input = /^values\[(\d+)\]$/.exec(leaf);
  if (input && from.startsWith("logic_switches[")) return `Input ${Number(input[1]) + 1}`;
  const output = /^channels\[(\d+)\](?:\.index)?$/.exec(leaf);
  if (output) return `${from.startsWith("mixes[") ? "Destination" : "Output"} ${Number(output[1]) + 1}`;
  return leaf.split(".").map(words).join(" · ");
}

function decodedCaption(field: Setting | undefined): string {
  return field && field.access !== "Opaque" && field.access !== "Unresolved enum" ? field.value.trim() : "";
}

// The object path is the identity in this revision. Never split the decoder's
// display labels: a user's name may itself contain parentheses or a slot path.
function describe(path: string, fields: Map<string, Setting>, status: Edge["status"]) {
  const slot = /^(.+)\[(\d+)\]$/.exec(path);
  const widget = /^screens\[(\d+)\]\.widgets\[/.exec(path);
  const collection = widget ? "widgets" : slot?.[1] ?? path;
  const [type, group] = types[collection] ?? [words(collection), words(collection)];
  const savedName = fields.get(path + ".name")?.value;
  const name = savedName?.trim() ? savedName : "";
  if (!slot) {
    const section = ({ header: "File", lua: "Lua", rf: "RF", model: "Model" } as Record<string, string>)[path] ?? group;
    return { name: name || section, context: name ? section : "Section", group: "Sections" };
  }

  const index = Number(slot[2]);
  const position = `Slot ${index}`;
  // The settings and Sensors tab use storage slots. Only radio channel and
  // visual layout positions have one-based labels here.
  const channel = collection === "channels" ? `CH${index + 1}` : "";
  let context = `${type} · ${channel || position}`;
  if (widget) context = `Screen ${Number(widget[1]) + 1} · Widget ${index + 1}`;
  if (status !== "resolved") {
    return { name: channel || type, context: `${words(status)} · ${position}`, group: words(status) };
  }
  const kind = fields.get(path + (collection === "rf.modules" ? ".type" : ".key"));
  const caption = decodedCaption(kind);
  if (name || caption) return { name: name || caption, context, group };
  if (channel) return { name: channel, context: `Output · ${position}`, group };
  if (widget) return { name: `Widget ${index + 1}`, context, group };
  if (collection === "screens") return { name: `Screen ${index + 1}`, context: decodedCaption(fields.get(path + ".layout")) || position, group };
  return { name: `${type} · ${position}`, context: `Unnamed ${type.toLowerCase()}`, group };
}

export function dependencyIndex(doc: Pick<Snapshot, "settings" | "graph">) {
  const fields = new Map(doc.settings.map(field => [field.path, field]));
  const objects = new Map<string, ModelObject>();
  const edges = doc.graph.edges.map((edge, id) => ({ ...edge, id, caption: fieldCaption(edge) }));
  const unresolved = edges.filter(link => link.status === "unresolved");
  const unavailable = new Map(edges.filter(link => link.status !== "resolved").map(link => [link.to, link.status]));
  for (const { path } of doc.graph.nodes) {
    const status = unavailable.get(path) ?? "resolved";
    const label = describe(path, fields, status);
    objects.set(path, {
      ...label, path, status, incoming: [], outgoing: [], settingPaths: [], setting: fields.get(path + ".name")?.path,
      search: [label.name, label.context, label.group, path, path.replace(/^.*\[(\d+)\]$/, "slot $1")].join(" ").toLowerCase(),
    });
  }
  for (const { path } of doc.settings) {
    // Match the most specific object, including a widget within a screen.
    let key = path;
    while (!objects.has(key) && key.includes(".")) key = key.slice(0, key.lastIndexOf("."));
    const node = objects.get(key);
    if (node) {
      node.setting ??= path;
      node.settingPaths.push(path.toLowerCase());
    }
  }
  for (const link of edges) {
    const source = objects.get(link.from)!;
    source.outgoing.push(link);
    source.search += " " + link.caption.toLowerCase();
    objects.get(link.to)!.incoming.push(link);
  }
  const groups = new Map<string, ModelObject[]>();
  const order = ["Timers", "Logic switches", "Sensors", "Widgets", "Outputs"];
  const rank = (key: string) => order.includes(key) ? order.indexOf(key) : order.length;
  const ordering = new Intl.Collator("en", { numeric: true });
  const sorted = [...objects.values()].sort((a, b) => rank(a.group) - rank(b.group)
    || ordering.compare(a.group, b.group) || ordering.compare(a.path, b.path));
  for (const node of sorted) {
    if (!groups.has(node.group)) groups.set(node.group, []);
    groups.get(node.group)!.push(node);
  }
  const initial = sorted.find(node => node.outgoing.length)?.path ?? sorted[0]?.path;
  return { objects, groups, fields, edges, unresolved, initial, coverage: doc.graph.coverage };
}
export type DependencyIndex = ReturnType<typeof dependencyIndex>;

export function branches(node: ModelObject, direction: Direction) {
  // Keep parallel links together while retaining every referring field.
  const result = new Map<string, Link[]>();
  for (const link of node[direction]) {
    const path = direction === "incoming" ? link.from : link.to;
    if (!result.has(path)) result.set(path, []);
    result.get(path)!.push(link);
  }
  return [...result];
}
