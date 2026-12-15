import type { Snapshot } from "./api";
import {
  inactiveInMode, isEdge, mixIssue, physicalUncertainty, signalIndex, type PhysicalControl, type PhysicalSource, type SignalLink,
} from "./signal-model.js";

export const inputGroups = [
  ["switch", "Switches"], ["pot", "Pots"], ["function_switch", "Function switches"],
  ["stick", "Sticks"], ["slider", "Sliders"],
] as const;

interface Assignment {
  field: string;
  source?: PhysicalSource;
  link?: SignalLink;
  logging?: string;
  uncertainty?: string;
}

export interface InputRow {
  control: PhysicalControl;
  uses: Assignment[];
  potential: string[];
  otherModes: string[];
  reason?: string;
  related?: { field: string; label: string }[];
  throttleOverride?: boolean;
}

// Limit the claim to saved signal assignments. Reserved bytes, display settings,
// backup warnings and startup checklist expectations are not signal assignments.
function coverageLimits(doc: Snapshot) {
  const { declaredMixes, decodedMixes, partialMixes, stop } = doc.signalGraph.coverage;
  const limits = [];
  const stopped = doc.decodeStop ?? stop;
  if (!doc.controlInventory.length) limits.push("No verified stock control inventory.");
  if (stopped) limits.push("Decoding stopped at " + stopped.path + " · " + stopped.reason);
  if (declaredMixes === null || declaredMixes !== decodedMixes) limits.push("Mix list incomplete.");
  for (const id of partialMixes) limits.push(id + " · " + mixIssue(doc.signalGraph, id));
  if (doc.telemetryCoverage.state !== "complete") limits.push("Telemetry assignments are incomplete.");
  const unchecked = doc.settings.find(({ path, typed }) =>
    typed.type === "source" && typed.stored.category === 29 ||
    path === "model.after_telemetry" || path.endsWith(".configuration") ||
    /^lua\.(sources|tasks)\.count$/.test(path) && typed.type === "integer" && typed.stored > 0 ||
    path.includes(".widgets[") && path.endsWith(".key") && ["opaque", "text"].includes(typed.type) ||
    typed.type === "opaque" && /\.(input|source|trigger|condition|active_condition|operand|target)$/.test(path));
  if (unchecked) {
    const widget = /^screens\[(\d+)\]\.widgets\[(\d+)\]/.exec(unchecked.path);
    limits.push(widget ? "Screen " + (Number(widget[1]) + 1) + ", widget " + (Number(widget[2]) + 1) +
      " may read additional inputs." : "Unchecked assignments may be present in " + unchecked.path + ".");
  }
  const unknown = Object.entries(doc.physicalSources).find(([, source]) => !source.control);
  if (unknown) limits.push("Unidentified control at " + unknown[0] + ".");
  const unresolved = doc.signalGraph.links.find(l => l.status !== "resolved" && !doc.physicalSources[l.field]);
  if (unresolved) limits.push("Unverified connection at " + unresolved.field + ".");
  return limits;
}

export function availability(doc: Snapshot, mode?: string) {
  const index = signalIndex(doc.signalGraph);
  const limits = coverageLimits(doc);
  const global: PhysicalControl[] = [];
  const candidates: PhysicalControl[] = [];
  const partial: InputRow[] = [];
  const assigned: InputRow[] = [];
  const uncertain: InputRow[] = [];
  const inMode: InputRow[] = [];
  const modes = doc.signalGraph.nodes.filter(n => n.kind === "mode" && /^flight_modes\[\d+\]$/.test(n.id) && n.setting !== null)
    .map(n => {
      const slot = Number(n.id.match(/\d+/)![0]);
      const label = "FM" + slot + (n.label === n.id ? "" : " · " + n.label);
      return { id: n.id, slot, label, excluded: inactiveInMode(doc, n.id) };
    })
    .sort((a, b) => a.slot - b.slot);
  const selected = modes.find(m => m.id === mode && m.slot < 32);
  const masks = new Set(doc.settings.filter(f => f.typed.type === "integer" && f.path.endsWith(".flight_mode_mask"))
    .map(f => f.path.split(".")[0]));
  const uncheckedMasks = selected && doc.signalGraph.nodes.some(n => n.kind === "mix" && !masks.has(n.id));
  const fieldsByPath = new Map(doc.settings.map(f => [f.path, f.typed]));
  function raw(path: string) {
    const value = fieldsByPath.get(path);
    return value?.type === "enum" ? value.stored.raw : value?.type === "integer" ? value.stored : undefined;
  }
  // Write logs consumes whole control classes without a packed source per input.
  const logs = doc.settings.filter(f => /^functions\[\d+\]\.key$/.test(f.path) && raw(f.path) === 6)
    .map(f => f.path.slice(0, -4)).filter(id => raw(id + ".enabled") !== 0);
  const usesById = new Map<string, Map<string, Assignment>>();
  for (const control of doc.controlInventory) {
    if (!inputGroups.some(([kind]) => kind === control.kind)) continue;
    const uses = new Map<string, Assignment>();
    // Includes implicit stick links, whose key has no physical source operand.
    for (const link of index.outgoing.get(control.id) ?? []) uses.set(link.field, { field: link.field, link });
    for (const id of logs) {
      const switches = control.kind === "switch" || control.kind === "function_switch";
      const flag = id + (switches ? ".write_switches" : ".write_sticks_and_pots");
      if (raw(flag) === 0) continue;
      const field = fieldsByPath.has(flag) ? flag : id + ".key";
      const uncertainty = raw(id + ".enabled") !== 1 || raw(flag) !== 1
        ? "Write logs settings are incomplete."
        : control.kind === "function_switch" ? "Write logs coverage of function switches is unverified." : undefined;
      uses.set(field, { field, logging: id, uncertainty });
    }
    usesById.set(control.id, uses);
  }
  // A decoded operand remains an assignment even outside the diagram.
  for (const [field, source] of Object.entries(doc.physicalSources)) {
    if (!source.control) continue;
    const uses = usesById.get(source.control.id);
    uses?.set(field, { ...uses.get(field), field, source });
  }

  // ETHOS Edit model > Function switches. The two triples' membership
  // isn't verified. Only 6 x 2-Pos and Momentary guarantee independence.
  const configPath = "model.function_switches.config";
  const config = raw(configPath);
  const switchUses = config === 3 || config === 4 ? [] : doc.controlInventory
    .filter(c => c.kind === "function_switch")
    .flatMap(c => [...usesById.get(c.id)!.values()].filter(u => !u.logging)
      .map(u => ({ id: c.id, field: u.field, label: c.name })));

  for (const control of doc.controlInventory) {
    const fields = usesById.get(control.id);
    if (!fields) continue;
    const uses = [...fields.values()];
    const row: InputRow = { control, uses, potential: [], otherModes: [] };
    row.throttleOverride = control.kind === "switch" && uses.some(u => /\.(cut|hold)\.active_condition$/.test(u.field));
    for (const { source, link, uncertainty } of uses) {
      row.reason = uncertainty ?? (source && physicalUncertainty(source));
      if (row.reason) break;
      if (link && link.status !== "resolved" || source?.inverted === null ||
          source?.position && !control.positions.includes(source.position)) {
        row.reason = "Position or assignment is unverified.";
        break;
      }
    }
    if (control.kind === "function_switch") {
      const peers = switchUses.filter(u => u.id !== control.id);
      if (peers.length) {
        const warning = config === 0 || config === 1
          ? "Pressing this switch can clear another assigned function switch."
          : (config === 2 ? "The two groups of three have unverified membership." : "Function switch grouping is unknown.") +
            " Pressing this switch may clear an assigned switch.";
        row.reason = [row.reason, warning].filter(Boolean).join(" ");
        row.related = peers;
        if (fieldsByPath.has(configPath)) row.related.unshift({ field: configPath, label: "Function switch configuration" });
        uncertain.push(row);
        continue;
      }
    }
    if (!uses.length) {
      // Keep unused-looking controls together even on an incomplete read.
      // Only a complete usage inventory can confirm global availability.
      if (limits.length) candidates.push(control);
      else global.push(control);
      continue;
    }
    if (limits.length || row.reason) {
      uncertain.push(row);
      continue;
    }
    // Require verified exclusion at every direct consumer. An intermediate logical switch,
    // orphan or filtered-out branch is still a saved use in its own right.
    const owners = uses.flatMap(u => u.link ? [u.link.to] : u.logging ? [u.logging] : []);
    if (selected && owners.length === uses.length && owners.every(id => {
      const kind = index.nodes.get(id)?.kind;
      return selected.excluded.has(id) && (kind === "mix" && masks.has(id) ||
        kind === "function" && raw(id + ".enabled") === 1);
    })) {
      row.otherModes = modes.filter(m => m.slot < 32 && owners.some(id => !m.excluded.has(id)))
        .map(m => m.label);
      if (row.otherModes.length) inMode.push(row);
    }
    // A position that clears cut or hold is itself a consequential use.
    // Keep the whole switch assigned, including the inverse selector's detent.
    if (control.kind === "switch" && !row.throttleOverride) {
      row.potential = control.positions.filter(position => !uses.some(({ source }) =>
        !source?.position || isEdge(source) || (source.inverted ? source.position !== position : source.position === position)));
    }
    if (row.potential.length) partial.push(row);
    else assigned.push(row);
  }
  return { global, candidates, partial, assigned, uncertain, inMode, limits, selected, uncheckedMasks, labels: index.labels };
}
