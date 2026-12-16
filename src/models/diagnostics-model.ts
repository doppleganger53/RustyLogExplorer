import type { Snapshot } from "./api";
import { alwaysOff, inactiveField, inactiveInMode, signalCoverage, signalIndex, type SignalLink } from "./signal-model.js";
import { mixStacks } from "./trace.js";

export interface Finding {
  kind: "disabled" | "unused" | "chain" | "cycle" | "conflict" | "override" | "mode" | "unknown";
  confirmed: boolean;
  reason: string;
  ids: string[];
  fields: string[];
  links: SignalLink[];
}

// Topological elimination leaves a residue exactly when the component contains a cycle.
function cyclic(ids: Set<string>, links: SignalLink[]) {
  const parents = new Map([...ids].map(id => [id, 0]));
  const next = new Map([...ids].map(id => [id, [] as string[]]));
  for (const { from, to } of links) {
    parents.set(to, parents.get(to)! + 1);
    next.get(from)!.push(to);
  }
  const queue = [...ids].filter(id => !parents.get(id));
  for (const id of queue) {
    for (const child of next.get(id)!) {
      parents.set(child, parents.get(child)! - 1);
      if (!parents.get(child)) queue.push(child);
    }
  }
  return queue.length < ids.size;
}

export function diagnostics(doc: Snapshot) {
  // Always start from the full snapshot, even when entered from a filtered trace.
  const graph = doc.signalGraph;
  const index = signalIndex(graph);
  const values = new Map(doc.settings.map(f => [f.path, f.typed]));
  const number = (path: string) => {
    const value = values.get(path);
    return value?.type === "integer" ? value.stored : value?.type === "enum" ? value.stored.raw : undefined;
  };
  const findings: Finding[] = [];
  const add = (kind: Finding["kind"], confirmed: boolean, reason: string, ids: string[],
    fields: string[], links: SignalLink[] = []) => {
    const evidence = [...fields, ...links.map(l => l.field), ...ids.map(id => index.nodes.get(id)?.setting)];
    const finding = { kind, confirmed, reason, ids, links,
      fields: [...new Set(evidence.filter((f): f is string => !!f && values.has(f)))] };
    findings.push(finding);
    return finding;
  };
  const coverage = signalCoverage(graph);
  const gaps = [
    ...(coverage.incomplete ? [coverage.label] : []), ...coverage.details,
    ...doc.coverageNotes,
  ];
  if (doc.telemetryCoverage.state !== "complete") gaps.push("Telemetry coverage is incomplete.");
  if (doc.graph.edges.some(e => e.status !== "resolved")) gaps.push("Some stored references are uncertain.");
  if (graph.nodes.some(n => n.kind === "lua")) gaps.push("External Lua code can have additional uses.");
  if (doc.decodeStop && !graph.coverage.stop) gaps.push("Decoding stopped at " + doc.decodeStop.path);
  const modeCount = number("flight_modes.count");
  const saved = modeCount && modeCount > 0 && modeCount <= 20 ? (1 << modeCount) - 1 : undefined;
  const mask = (id: string) => {
    const v = values.get(id + ".flight_mode_mask");
    return v?.type === "integer" ? v.stored & (saved ?? -1) : undefined;
  };
  const candidates = new Set<string>();
  const blocked = new Map<string, string[]>();
  const unassigned = new Set<string>();
  const exclusions = inactiveInMode(doc);
  for (const { id, kind, setting } of graph.nodes) {
    if (kind === "function") {
      const enabled = id + ".enabled";
      if (number(enabled) === 0) {
        blocked.set(id, [enabled]);
        add("disabled", true, "This special function is switched off.", [id], [enabled]);
      } else if (number(enabled) !== 1) {
        add("unknown", false, "The action’s enabled state is unavailable.", [id], [enabled]);
      }
    }
    const gate = id + ".active_condition";
    if (kind === "mix" && exclusions.get(id) === gate && values.get(gate)?.type === "absent") {
      blocked.set(id, [gate]);
      add("disabled", true, "This mix has no activation condition selected. Its saved destinations remain visible in All modes.", [id], [gate]);
    }
    if ((kind === "mix" || kind === "function") && !blocked.has(id) && alwaysOff(values.get(gate))) {
      blocked.set(id, [gate]);
      add("disabled", true, "The saved activation condition is Always off.", [id], [gate]);
    }
    if (kind === "mix" && mask(id) === 0) {
      const field = id + ".flight_mode_mask";
      blocked.set(id, [field, "flight_modes.count"]);
      add("mode", true, "The mix is excluded from every saved flight mode.", [id], [field, "flight_modes.count"]);
    } else if (kind === "mix" && !blocked.has(id) && exclusions.get(id) === gate) {
      const fields = [gate, id + ".flight_mode_mask", "flight_modes.count"];
      blocked.set(id, fields);
      add("mode", true, "The activation condition is false in every flight mode allowed by this mix.",
        [id], fields, index.incoming.get(id)!.filter(l => l.field === gate));
    }
    // Missing destination links alone never prove that a mix has no effect.
    if (kind === "mix" && !blocked.has(id) && !index.outgoing.get(id)!.length &&
        !graph.coverage.partialMixes.includes(id)) {
      const count = id + ".channels.count";
      const n = values.get(count);
      if (n?.type === "integer" && n.stored > 0 && n.stored <= 255) {
        const slots = Array.from({ length: n.stored }, (_, i) => id + ".channels[" + i + "].index");
        if (slots.every(path => {
          const slot = values.get(path);
          return slot?.type === "integer" && slot.stored === 0;
        })) {
          blocked.set(id, [count, ...slots]);
          unassigned.add(id);
        }
      }
    }
    if (["logic", "variable", "curve"].includes(kind) && setting && values.has(setting)) candidates.add(id);
    if (kind !== "logic" || number(id + ".key") !== 10) continue;
    // Only the AND inputs have to be simultaneous. A delayed result, inverted
    // output or separate activation gate need not share their truth value.
    const tests = new Map<string, SignalLink[]>();
    for (const link of index.incoming.get(id)!) {
      const s = doc.physicalSources[link.field];
      if (!link.field.startsWith(id + ".values[") || link.status !== "resolved" ||
          s?.control?.kind !== "switch" || !s.position || s.unknownOptions || (s.options & 8) || s.uncertainty ||
          s.inverted === null || !s.control.positions.includes(s.position)) continue;
      const list = tests.get(s.control.id) ?? [];
      list.push(link);
      tests.set(s.control.id, list);
    }
    for (const list of tests.values()) {
      const control = doc.physicalSources[list[0].field].control!;
      if (control.positions.some(pos => list.every(l => {
        const s = doc.physicalSources[l.field];
        return (pos === s.position) !== s.inverted;
      }))) continue;
      add("conflict", true, "No position of " + control.name +
        " satisfies these AND inputs together. This checks the operands before output inversion.",
        [id], [id + ".key", id + ".negative"], list);
    }
  }

  const ignored = new Map<SignalLink, Finding>();
  for (const [output, writes] of mixStacks(index, new Set(graph.links))) {
    const readers = index.outgoing.get(output)!;
    const destinations = new Set(index.incoming.get(output)!.filter(l => l.role === "destination").map(l => l.field));
    const hiddenReaders = doc.graph.edges.filter(e => e.to === output && !destinations.has(e.field));
    for (const [i, write] of writes.entries()) {
      if (blocked.has(write.from)) continue;
      const before = mask(write.from);
      for (const later of writes.slice(i + 1)) {
        const id = later.from;
        if (write.from === id || blocked.has(id) || number(id + ".operation") !== 2) continue;
        const when = values.get(id + ".active_condition");
        if (when?.type !== "source" || when.stored.category !== 1 ||
            when.stored.member !== 0 || when.stored.options !== 0) continue;
        const after = mask(id);
        if (before !== undefined && after !== undefined && (before & ~after) !== 0) continue;
        const reason = readers.length || hiddenReaders.length ? "Other reads or feedback may preserve the earlier value."
          : before === undefined || after === undefined ? "Flight mode coverage is unknown."
          : gaps.length || write.status !== "resolved" || later.status !== "resolved"
            ? "Incomplete links may hide other uses."
          : !index.incoming.get(id)!.some(l => l.field === id + ".input" && l.status === "resolved")
            ? "The replacement input is unverified." : "";

        const finding = add("override", !reason, "A later Always on Replace targets this output. " +
          (reason || "It covers every mode of the earlier write. Other destinations are unaffected."),
          [write.from, id, output], [write.from + ".operation", write.from + ".flight_mode_mask",
            id + ".operation", id + ".active_condition", id + ".flight_mode_mask", id + ".input",
            ...hiddenReaders.map(e => e.field)],
          [write, later, ...readers]);
        if (!reason) ignored.set(write, finding);
        break;
      }
    }
  }

  // Reverse reachability protects shared branches, including conditional
  // effects, telemetry, timers and actions with no output channel.
  // "Write logs" selects a whole class without individual references.
  const logsLogic = graph.nodes.some(n => n.kind === "function" && !blocked.has(n.id) &&
    number(n.id + ".key") === 6 && number(n.id + ".write_logic_switches") !== 0);
  const excluded = (link: SignalLink) => exclusions.get(link.to) ?? inactiveField(link.field, exclusions);
  const live = new Set<string>();
  for (const { id, kind } of graph.nodes) {
    if (logsLogic && kind === "logic") live.add(id);
    if (candidates.has(id) || blocked.has(id) || exclusions.has(id)) continue;
    const uses = index.outgoing.get(id)!;
    if (!uses.length || uses.some(l => !ignored.has(l))) live.add(id);
  }
  for (const id of live) {
    for (const edge of index.incoming.get(id) ?? []) {
      if (!ignored.has(edge) && !blocked.has(edge.from) && !exclusions.has(edge.from) && !excluded(edge)) live.add(edge.from);
    }
  }
  const dead = new Set([...candidates].filter(id => !live.has(id)));
  // Join abandoned branches, retaining individual directed edges for display.
  for (const root of dead) {
    const ids = new Set([root]);
    const links: SignalLink[] = [];
    const evidence: string[] = [];
    for (const id of ids) {
      dead.delete(id);
      for (const l of index.incoming.get(id)!) if (dead.has(l.from)) ids.add(l.from);
      for (const l of index.outgoing.get(id)!) {
        links.push(l);
        if (dead.has(l.to)) ids.add(l.to);
        const gate = excluded(l);
        if (gate) evidence.push(gate);
        evidence.push(...blocked.get(l.to) ?? []);
        for (const use of index.outgoing.get(l.to) ?? []) {
          const override = ignored.get(use);
          if (override) evidence.push(...override.fields);
        }
      }
    }
    const extra = doc.graph.edges.filter(e => ids.has(e.to) && !links.some(l => l.field === e.field && l.from === e.to));
    const loop = cyclic(ids, links.filter(l => ids.has(l.to)));
    const kind = loop ? "cycle" : links.length ? "chain" : "unused";
    const uncertain = extra.length ? "A stored reference lacks a verified signal path."
      : gaps.length ? "Incomplete coverage may hide other uses."
      : !links.length && !doc.unused.includes(root) ? "Absence of stored references is unverified." : "";
    const reason = loop ? "This cycle has no decoded route to an effect."
      : links.length ? "This chain reaches no effective destination in the decoded model."
      : "No outgoing signal path was found.";
    const destination = links.some(l => unassigned.has(l.to)) ? " A mix in this chain has no assigned output channel." : "";
    add(kind, !uncertain, reason + destination + (uncertain ? " " + uncertain : ""), [...ids],
      [...evidence, ...extra.map(e => e.field)], links);
  }
  return { findings, gaps: [...new Set(gaps)] };
}
