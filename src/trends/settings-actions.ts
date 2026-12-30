import { groups } from "./api";
import { coveragePercent, findingSummary, reading } from "./chart-model";
import type { Action, ControlContext, Decision, Group, Sensor, TrendFlight } from "./api";
import { emptyPatch, equipmentOptions, limitText, qualityEdit, readLimit, ruleScale } from "./forms";
import { box, check, field, flightName, input, node, numberValue, pair, row, select, sensorName } from "./settings-fields";
import type { ReadEdit } from "./settings-fields";

type Flights = Map<string, TrendFlight>;

const decisionLabels: Record<Decision, string> = {
  inherit: "Automatic", include: "Included", exclude: "Excluded", explainable: "Explained",
};
const decisionHelp: Record<Decision, string> = {
  inherit: "Automatic removes the exception and uses the usual qualification rules.",
  include: "Include a short or bench reading. Trends still skips invalid data.",
  exclude: "Skip this reading in both trends and event checks. Use Mark explained to keep independent event checks active.",
  explainable: "Keep this reading visible and skip it in trends. Independent event checks, including Critical limits, still apply. Choose Automatic to remove the explanation.",
};

export function quality(body: HTMLElement, ctx: ControlContext, sensor: Sensor, flights: Flights): ReadEdit {
  const { settings } = ctx.snapshot;
  const pinned = ctx.kind === "explain";
  const points = sensor.points.filter(p => flights.has(p.flightId) && (!pinned || p.flightId === ctx.selectedId)).reverse();
  if (!points.length) {
    body.append(node("p", "No recorded flights for this sensor."));
    return () => null;
  }
  const flight = select("flightId", points.map(p => {
    const choice = settings.quality[p.id];
    const flag = choice?.decision === "exclude" || choice?.decision === "explainable"
      ? decisionLabels[choice.decision] : p.reason || (p.qualified ? "Qualified" : "Evidence only");
    return [p.flightId, flightName(flights.get(p.flightId)) + " · " + flag];
  }), points.some(p => p.flightId === ctx.selectedId) ? ctx.selectedId! : points[0].flightId);
  const scope = select("scope", [["reading", "This sensor"], ["flight", "All sensors on this flight"]]);
  const decision = select("decision", []);
  const reason = input("reason");
  const summary = box("");
  const help = node("p");
  const current = () => points[flight.selectedIndex];
  const saved = () => scope.value === "flight" ? settings.qualified[flight.value] : settings.quality[current().id];
  function describeDecision() {
    reason.disabled = decision.disabled || decision.value === "inherit";
    help.textContent = scope.value === "flight" && decision.value === "include"
      ? "Include a short or bench flight across sensors. Individual explanations, exclusions and invalid data still apply."
      : decisionHelp[decision.value as Decision];
  }
  function fill() {
    const point = current();
    const whole = scope.value === "flight";
    const choice = saved();
    const selected = flights.get(flight.value)!;
    summary.replaceChildren(
      pair("Duration", selected.duration || "Unknown"),
      pair("Sustained", reading(sensor, point, "sustained")),
      pair("Raw extreme", reading(sensor, point, "raw")),
      pair("Coverage · rows / time", coveragePercent(point.rowCoverage) + " / " + coveragePercent(point.timeCoverage)),
      node("p", point.reason || (point.qualified ? "Qualified" : "Evidence only")),
    );
    if (choice) summary.append(pair("Current exception", decisionLabels[choice.decision] +
      (choice.reason ? " · " + choice.reason : "")));
    decision.replaceChildren(new Option("Automatic", "inherit"));
    if (!pinned) decision.add(new Option("Include", "include"));
    if (!whole) {
      decision.add(new Option("Mark explained", "explainable"));
      if (!pinned) decision.add(new Option("Exclude", "exclude"));
    }
    decision.disabled = !!selected.reason || (!whole && !point.raw && !point.sustained && !choice);
    decision.value = pinned ? "explainable" : choice?.decision ?? "inherit";
    reason.value = choice?.decision === decision.value ? choice.reason : "";
    describeDecision();
  }
  decision.oninput = describeDecision;
  flight.oninput = scope.oninput = fill;
  fill();
  if (pinned) {
    summary.prepend(node("h3", flightName(flights.get(flight.value))));
    // Keep the flight and sensor visible when a short drawer first opens.
    reason.autofocus = window.matchMedia("(min-height: 720px)").matches;
    body.append(summary, field("Decision", decision));
  } else {
    body.append(field("Flight", flight), summary, row(field("Apply to", scope), field("Decision", decision)));
  }
  body.append(help, field("Reason (optional)", reason));
  return () => {
    if (decision.disabled) return null;
    const previous = saved();
    if (decision.value === (previous?.decision ?? "inherit") &&
        (decision.value === "inherit" || reason.value.trim() === previous?.reason)) return null;
    return qualityEdit(sensor, current(), scope.value === "flight", decision.value as Decision, reason.value);
  };
}

export function equipment(body: HTMLElement, ctx: ControlContext, sensor: Sensor, flights: Flights): ReadEdit {
  const proposal = ctx.finding?.kind === "setup" && ctx.finding.queue !== "history" ? ctx.finding : null;
  const scope = select("scopeId", [[sensor.id, "Sensor · " + sensor.label],
    [sensor.groupScope, "Subsystem · " + groups[sensor.group]], [sensor.aircraft, "Aircraft · " + sensor.aircraft]]);
  const first = select("firstFlightId", [["", "Choose first affected flight…"]]);
  const options = equipmentOptions(sensor, flights, proposal?.opened ?? ctx.selectedId);
  for (const { flight, gap, selected } of options) {
    first.add(new Option(flightName(flight) + (gap ? " · sensor gap" : ""), flight.id, false, selected));
  }
  const note = input("note");
  note.placeholder = "What changed?";
  const log = box("Equipment history");
  for (const change of ctx.snapshot.settings.equipment) {
    const match = [...scope.options].find(option => option.value === change.scopeId);
    if (match) log.append(pair(flightName(flights.get(change.firstFlightId)), match.text + (change.note ? " · " + change.note : "")));
  }
  if (log.childElementCount === 1) log.append(node("p", "No confirmed changes for this sensor."));
  body.append(log);
  if (proposal) body.append(box("Suggested change", node("p", proposal.explanation)));
  body.append(field("Equipment changed for", scope), field("First flight with new equipment", first),
    field("Note", note), node("p", "Start a new reference with this flight. Earlier evidence stays visible. Aircraft and subsystem changes also apply to sensors added later."));
  if (!options.length) body.append(node("p", "No available flights after the latest confirmed change."));
  return () => first.value ? { kind: "equipment", firstFlightId: first.value, scopeId: scope.value,
    note: note.value.trim(), proposalId: proposal?.opened === first.value ? proposal.id : null } : null;
}

export function attention(body: HTMLElement, ctx: ControlContext, sensor: Sensor, flights: Flights): ReadEdit {
  const finding = ctx.finding;
  const { settings } = ctx.snapshot;
  const muted = settings.attention[sensor.id]?.muted || finding?.muted;
  const paused = settings.pauses.some(p => p.sensorId === sensor.id && !p.end);
  const choices: [string, string, string][] = [];
  if (finding && finding.queue !== "history") {
    body.append(box(finding.title, node("p", findingSummary(sensor, finding))));
    if (finding.kind === "event" && finding.evidence.length) {
      choices.push(["reviewEvent", "Mark reviewed", "Close only the runs listed below. Later evidence opens a new review."]);
    }
    choices.push(finding.acknowledged ?
      ["unacknowledge", "Mark unread", "Restore unread status for this finding."] :
      ["acknowledge", "Acknowledge", "Clear unread status. The finding stays open."]);
    choices.push(finding.snoozed ?
      ["wake", "End snooze", "Return this finding to the active queue."] :
      ["snooze", "Snooze", "New Critical breaches can still demand attention."]);
  }
  choices.push(muted ? ["unmute", "Unmute sensor", "Show attention for this sensor again."] :
    ["mute", "Mute sensor", "Hide attention for this sensor. Scoring continues."]);
  if (sensor.rule.trend || paused) choices.push(paused ?
    ["resume", "Resume trend", "Paused flights stay unscored."] :
    ["pause", "Pause trend", "Suspend trend scoring on this sensor. Event checks continue."]);
  const action = select("action", choices.map(([id, title]) => [id, title]));
  const expiryMode = select("expiryMode", [["flights", "5 future qualified flights"], ["date", "Until a date"]]);
  const expiry = input("expiry", "", "date");
  const dateField = field("Resume at local midnight", expiry);
  const snooze = box("", field("Snooze for", expiryMode), dateField);
  const description = node("p");
  const evidence = box("Runs covered by this review");
  for (const e of finding?.evidence ?? []) {
    evidence.append(pair(flightName(flights.get(e.flightId)), e.run.start.toFixed(2) + "–" + e.run.end.toFixed(2) + " s"));
  }
  function fill() {
    description.textContent = choices[action.selectedIndex][2];
    snooze.hidden = action.value !== "snooze";
    evidence.hidden = action.value !== "reviewEvent";
    dateField.hidden = expiryMode.value !== "date";
  }
  action.oninput = expiryMode.oninput = fill;
  fill();
  body.append(field("Action", action), description, snooze, evidence);
  return () => {
    if (action.value === "reviewEvent" && finding) return { kind: "reviewEvent", eventId: finding.id,
      observedEvidenceIds: finding.evidence.map(e => e.id) };
    let until = null;
    if (action.value === "snooze" && expiryMode.value === "date") {
      until = new Date(expiry.value + "T00:00:00").getTime();
      if (!(until > Date.now())) throw new Error("Choose a future date.");
    }
    const sensorAction = ["mute", "unmute", "pause", "resume"].includes(action.value);
    return { kind: "attention", findingId: sensorAction ? sensor.id : finding!.id, action: action.value as Action, expiry: until };
  };
}
export function assign(body: HTMLElement, { snapshot, sensor }: ControlContext): ReadEdit {
  const channels = snapshot.health.sensors.filter(s => s.calculation !== null);
  if (!channels.length) {
    body.append(node("p", "No calculated channels found in this library."));
    return () => null;
  }
  const source = select("calculationId", channels.map(s => [s.id, sensorName(s)]),
    channels.find(s => s.id === sensor?.id)?.id ?? channels[0].id);
  const form = node("div", "", "tc-stack");
  const assignments = snapshot.settings.assignments;
  let read: ReadEdit;
  function fill() {
    const selected = channels[source.selectedIndex];
    const saved = assignments[selected.id];
    const scale = ruleScale(selected, true);
    const group = select("group", [["", "Choose subsystem…"], ...Object.entries(groups)], saved?.group ?? "");
    const meaning = input("confirmedMeaning", saved?.confirmedMeaning);
    meaning.placeholder = "Formula, source channels and calibration";
    const previous = saved?.defaults?.absolute ?? null;
    const drop = input("absolute", previous === null ? "" : limitText(previous, scale), "number");
    drop.min = "0";
    drop.placeholder = "Evidence only";
    const matches = box("Share these settings");
    const peers = new Map<string, HTMLInputElement>();
    for (const candidate of channels) {
      if (candidate.id === selected.id || candidate.label !== selected.label) continue;
      const other = assignments[candidate.id];
      if (candidate.unit !== selected.unit || candidate.calculation !== selected.calculation ||
          JSON.stringify(other ?? null) !== JSON.stringify(saved ?? null)) {
        matches.append(node("p", sensorName(candidate) + " · Separate settings or formula · " + candidate.calculation));
        continue;
      }
      const option = check("calculationIds", sensorName(candidate));
      option.control.value = candidate.id;
      peers.set(candidate.id, option.control);
      matches.append(option.wrap);
    }
    matches.hidden = matches.childElementCount === 1;
    const confirmed = check("confirm", "I verified the formula, source chain and units for every selected channel.");
    const clear = check("clear", "Remove this assignment");
    clear.wrap.hidden = !saved;
    form.replaceChildren(box("Source and formula", node("p", selected.calculation ?? ""),
      node("p", "Calculated averages never count as direct cell readings.")),
      field("Subsystem", group), field("Confirmed meaning", meaning),
      field("Drop in 3 s minimum (" + scale.unit + ")", drop, "Optional pilot default. Leave empty to keep evidence only."),
      matches, confirmed.wrap, clear.wrap);
    read = () => {
      if (clear.control.checked) return { kind: "assign", calculationIds: [selected.id], group: selected.group,
        role: "calculated", confirmedMeaning: "", defaults: null };
      if (!confirmed.control.checked || !group.value || !meaning.value.trim()) return null;
      const value = numberValue(drop, "Drop");
      return { kind: "assign", calculationIds: [selected.id, ...[...peers].filter(([, v]) => v.checked).map(([id]) => id)],
        group: group.value as Group, role: "calculated", confirmedMeaning: meaning.value.trim(),
        defaults: value === null ? null : { ...emptyPatch(), absolute: readLimit(value, previous, scale) } };
    };
  }
  source.oninput = fill;
  fill();
  body.append(field("Calculated channel", source), form);
  return () => read();
}

export function sources(body: HTMLElement, { snapshot }: ControlContext): ReadEdit {
  const conflicts = snapshot.fleet.conflicts;
  if (!conflicts.length) {
    body.append(node("p", "No conflicting recordings."));
    return () => null;
  }
  const conflict = select("conflictId", conflicts.map(c => [c.id, c.aircraft + " · " + c.displayStart +
    (c.selected ? " · Resolved" : "")]));
  const options = node("div", "", "tc-stack");
  const choice = select("flightId", []);
  function fill() {
    const item = conflicts[conflict.selectedIndex];
    options.replaceChildren(node("p", item.reason));
    choice.replaceChildren(new Option("Keep unresolved", ""));
    for (const [i, flight] of item.options.entries()) {
      const label = (i + 1) + " · " + flight.sourceName;
      choice.add(new Option(label, flight.id, false, item.selected === flight.id));
      options.append(box(label, pair("Start", flight.displayStart), pair("Duration", flight.duration || "Unknown"),
        pair("Recording rows", flight.startSourceRow + "–" + flight.endSourceRow),
        pair("Excluded rows", String(flight.excludedRows))));
    }
  }
  conflict.oninput = fill;
  fill();
  body.append(field("Conflicting interval", conflict), options, field("Use in Trends", choice),
    node("p", "Choose a recording for this interval or restore the conflict. Flight Logs decisions stay unchanged."));
  return () => {
    const item = conflicts[conflict.selectedIndex];
    const flightId = choice.value || null;
    return flightId === item.selected ? null : { kind: "resolveSource", conflictId: item.id, flightId };
  };
}

export function link(body: HTMLElement, { snapshot, sensor }: ControlContext): ReadEdit {
  const aliases = snapshot.settings.aliases;
  const aircraft = [...new Set([...snapshot.fleet.aircraft, ...Object.keys(aliases), ...Object.values(aliases)])].sort();
  const originals = (snapshot.fleet.originalFlights ?? snapshot.fleet.flights).filter(f => !f.reason && f.digest);
  if (aircraft.length < 2) {
    body.append(node("p", "A second aircraft history is needed to link names."));
    return () => null;
  }
  const source = select("sourceId", aircraft.map(id => [id, id + (Object.hasOwn(aliases, id) ? " · Linked" : "")]));
  const target = select("canonicalId", []);
  const details = node("div", "", "tc-stack");
  const confirm = check("confirm", "I verified both histories belong to the same aircraft.");
  function describe() {
    confirm.control.checked = false;
    details.replaceChildren();
    for (const id of [source.value, target.value].filter(Boolean)) {
      const flights = originals.filter(f => f.aircraft === id);
      const sensors = snapshot.health.sensors.filter(s => s.aircraft === id);
      const conflicts = snapshot.fleet.conflicts.filter(c => c.aircraft === id && !c.selected);
      details.append(box(id, pair("Flights", String(flights.length)),
        pair("Recordings", String(new Set(flights.map(f => f.digest)).size)),
        pair("Unresolved sources", String(conflicts.length)),
        pair("Setup changes", String(new Set(sensors.flatMap(s => s.markers)).size))));
    }
    if (!target.value) return;
    const digests = new Set(originals.filter(f => f.aircraft === source.value).map(f => f.digest));
    const matches = originals.filter(f => f.aircraft === target.value && digests.has(f.digest));
    if (matches.length) details.append(node("p", "Shared recordings found. Review the overlapping intervals before linking."));
  }
  function fill() {
    const linked = Object.hasOwn(aliases, source.value);
    target.replaceChildren();
    if (linked) target.add(new Option(aliases[source.value], aliases[source.value]));
    else {
      target.add(new Option("Choose aircraft…", ""));
      for (const id of aircraft) {
        if (id !== source.value && !Object.hasOwn(aliases, id)) target.add(new Option(id, id, false, sensor?.aircraft === id));
      }
    }
    target.disabled = linked;
    confirm.wrap.hidden = linked;
    describe();
  }
  source.oninput = fill;
  target.oninput = describe;
  fill();
  body.append(row(field("Source name", source), field("Main aircraft", target)), details,
    node("p", "Linking combines history in Trends only. Original aircraft names are preserved. Choose a linked source to unlink it."),
    confirm.wrap);
  return () => {
    const linked = Object.hasOwn(aliases, source.value);
    if (!target.value || (!linked && !confirm.control.checked)) return null;
    return { kind: "linkHistory", sourceIds: [source.value], canonicalId: target.value, resolution: linked ? "unlink" : "link" };
  };
}
