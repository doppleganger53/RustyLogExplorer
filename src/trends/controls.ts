import type { ControlContext, ControlKind, Edit, Metric, Rule, Series, TrendFlight as Flight, TrendSnapshot } from "./api";
import { flightLabel, formatReading, formatDelta } from "./chart-model";
import { active, metricLabel, statusLabel } from "./list-model";
import { coverageChange, qualitySummary, ruleDirection, ruleScale, limitText, readLimit, setupPoints } from "./forms";
import "./controls.css";

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, text = "", className = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, action: () => void, style = "tc-link") {
  const control = element("button", label, style);
  control.type = "button";
  control.onclick = action;
  return control;
}

function field(label: string, control: HTMLElement) {
  const node = element("label", label, "tc-field");
  node.append(control);
  return node;
}

function check(label: string, value: boolean) {
  const input = element("input");
  input.type = "checkbox";
  input.checked = value;
  const node = element("label", "", "tc-field");
  node.append(input, label);
  return { node, input };
}

function repeatSelect(value: number) {
  const select = element("select");
  select.name = "repeat";
  for (const hits of [3, 4, 5]) select.add(new Option(hits + " of last 5", String(hits)));
  select.value = String(value);
  return select;
}

function ruleRow(metric: Metric, rule: Rule, unit?: string) {
  const name = metricLabel(metric);
  const enabled = check(name, rule.enabled);
  const scale = ruleScale(metric, unit);
  const limit = element("input");
  limit.type = "number";
  limit.step = "any";
  limit.name = metric;
  limit.required = true;
  limit.setAttribute("aria-label", [name, ruleDirection(metric), scale.unit].join(" "));
  const amount = element("label", "", "tc-field");
  amount.append(limit, scale.unit);
  const row = element("div", "", "tc-rule");
  row.append(enabled.node, element("span", ruleDirection(metric), "tc-direction"), amount);
  function fill(value: Rule) {
    rule = value;
    enabled.input.checked = value.enabled;
    limit.value = limitText(value.limit, scale.factor);
  }
  fill(rule);
  function read(): Rule {
    const value = readLimit(limit.valueAsNumber, rule.limit, scale.factor);
    if (!Number.isFinite(value) || value <= 0) throw new Error(name + " needs a limit above zero.");
    return { enabled: enabled.input.checked, limit: value };
  }
  return { row, read, fill };
}

function sensorName(series: Series) {
  return [series.aircraft, series.label].join(" · ");
}

function referenceInputs(series: Series, flights: Map<string, Flight>) {
  const readings = element("div", "", "tc-readings");
  for (const id of series.reference) {
    const item = element("div");
    const flight = flights.get(id);
    const value = series.points.find(p => p.flightId === id)?.value ?? null;
    item.append(element("small", flight ? flightLabel(flight) : "Missing flight"),
      element("strong", value === null ? "Unavailable" : formatReading(series, value)));
    if (flight) item.title = flight.displayStart;
    readings.append(item);
  }
  return readings;
}

function setupChooser(body: HTMLElement, series: Series, flights: Map<string, Flight>, selected?: string | null) {
  const start = element("select");
  start.name = "start";
  start.add(new Option("Choose first flight…", ""));
  const latest = series.markers.at(-1);
  for (const point of series.points.slice(series.points.findIndex(p => p.flightId === latest) + 1)) {
    const flight = flights.get(point.flightId);
    if (!flight) continue;
    const label = datedFlight(flight) + (point.value === null ? " · gap" : "");
    start.add(new Option(label, point.flightId));
  }
  if (selected) start.value = selected;
  body.append(
    element("p", "The first five valid flights fix the median for this setup. Missing readings contribute no value."),
    referenceInputs(series, flights),
    element("h3", "Current reference · " + formatReading(series, series.fixed)),
    element("p", "Recent median " + formatReading(series, series.current) +
      " · Change from fixed " + formatDelta(series, series.change) +
      " · Change from previous five " + formatDelta(series, series.previousChange)),
    element("h3", "After an equipment change"),
    element("p", "Include the selected flight in the new setup for this sensor. Earlier history stays visible. A new setup does not count as recovery."),
    field("Start at", start),
  );
  return start;
}

function qualityChecks(body: HTMLElement, series: Series, flights: Map<string, Flight>, omitted: string[]) {
  const choices = new Map<string, HTMLInputElement>();
  const list = element("div", "", "tc-candidates");
  const gaps = element("details");
  const known = new Set(omitted);
  const stats = qualitySummary(series.points, flights, known);
  gaps.append(element("summary", stats.missing + " flights with no usable reading"));
  for (const point of series.points) {
    const id = point.flightId;
    const flight = flights.get(id);
    if (!point.suspect && !known.has(id) && point.value !== null) continue;
    const label = flight ? datedFlight(flight) + " · Duration " + (flight.duration || "unknown") : "Unavailable flight";
    const heading = element("strong", label, "tc-flight");
    if (point.value === null && !known.has(id)) {
      const gap = element("div", "", "tc-gap");
      gap.append(heading, element("p", point.reason || "No usable reading"));
      gaps.append(gap);
      continue;
    }
    const choice = check("", known.has(id));
    choice.node.classList.add("tc-candidate");
    const detail = element("span");
    const state = element("strong", "", "tc-inclusion");
    const update = () => { state.textContent = choice.input.checked ? "Omitted" : "Included"; };
    update();
    choice.input.oninput = update;
    detail.append(heading, element("span", point.suspect || point.reason || "Previously omitted", "tc-reason"));
    choice.node.append(detail, state);
    choices.set(id, choice.input);
    list.append(choice.node);
  }
  body.append(
    element("h3", "Before changes · Lifetime · " + stats.valid + "/" + series.points.length + " valid flights · " +
      stats.includedSuspects + " suspect included · " + stats.omitted + " omitted · " + stats.missing + " missing"),
    element("p", stats.excluded + " of " + stats.rows.toLocaleString() + " sample rows had exclusions across " + stats.affected +
      (stats.affected === 1 ? " flight." : " flights.") + " These can affect any channel. A flight can still have a valid reading for this sensor.", "tc-rows"),
  );
  for (const message of series.warnings) body.append(element("p", message));
  if (choices.size) {
    const actions = element("div", "", "tc-options");
    function setAll(value: boolean) {
      for (const input of choices.values()) {
        input.checked = value;
        input.dispatchEvent(new Event("input"));
      }
      body.dispatchEvent(new Event("input"));
    }
    actions.append(button("Omit all listed", () => setAll(true)), button("Include all listed", () => setAll(false)));
    body.append(element("p", "Unchecked flights are included. Check a flight to omit it from this sensor. Apply saves the selection without changing recordings or logbooks."), actions, list);
  }
  if (stats.missing) body.append(gaps);
  return () => {
    const result = new Set(known);
    for (const [id, input] of choices) {
      if (input.checked) result.add(id);
      else result.delete(id);
    }
    return [...result];
  };
}

function previewChanges(host: HTMLElement, before: Series[], after: Series[]) {
  const prior = new Map(before.map(s => [s.id, s]));
  const list = element("ul");
  let recalculated = 0;
  for (const next of after) {
    const old = prior.get(next.id);
    if (!old) continue;
    const statusChanged = old.status !== next.status || old.opened !== next.opened;
    if (statusChanged || old.hits !== next.hits || old.fixed !== next.fixed ||
        old.points.some((p, i) => p.value !== next.points[i]?.value) ||
        old.threshold !== next.threshold || old.rule.enabled !== next.rule.enabled ||
        old.rule.limit !== next.rule.limit) recalculated++;
    if (statusChanged) {
      const change = old.status !== next.status ? statusLabel(old.status) + " → " + statusLabel(next.status)
        : statusLabel(next.status) + " · opening flight changed";
      list.append(element("li", sensorName(next) + " — " + change));
    }
  }
  host.append(element("p", "Sensors changed · " + recalculated + " · Status changes · " + list.childElementCount));
  if (list.childElementCount) {
    const details = element("details");
    details.open = list.childElementCount <= 5;
    details.append(element("summary", "Changed flags and statuses"), list);
    host.append(details);
  }
  return "Active alerts " + before.filter(active).length + " → " + after.filter(active).length;
}

function datedFlight(flight: Flight) {
  return flightLabel(flight) + (flight.number === null ? "" : " · " + flight.displayStart);
}

function fleetForm(body: HTMLElement, { rules, factory }: TrendSnapshot): () => Edit {
  const repeat = repeatSelect(rules.repeat);
  const options = element("div", "", "tc-options");
  options.append(element("strong", "Fixed · First 5 valid flights"), field("Require change in", repeat));
  const table = element("div");
  const rows = (Object.keys(rules.defaults) as Metric[]).map(metric => {
    const row = ruleRow(metric, rules.defaults[metric]);
    table.append(row.row);
    return { metric, ...row };
  });
  const reset = button("Reset fleet defaults", () => {
    repeat.value = String(factory.repeat);
    for (const row of rows) row.fill(factory.defaults[row.metric]);
    body.dispatchEvent(new Event("input"));
  });
  body.append(
    element("p", "Applies to all aircraft, including new sensors. Individual sensor overrides take precedence."),
    options, table,
    element("p", "Uncheck to pause. pp = percentage points. Sensor overrides retained · " + Object.keys(rules.overrides).length),
    reset,
  );
  return () => {
    const defaults = { ...rules.defaults };
    for (const row of rows) defaults[row.metric] = row.read();
    return { kind: "rules", rules: { ...rules, defaults, repeat: Number(repeat.value) } };
  };
}

function sensorForm(body: HTMLElement, series: Series, { rules }: TrendSnapshot): () => Edit {
  const inherited = rules.defaults[series.metric];
  const scale = ruleScale(series.metric, series.unit);
  const row = ruleRow(series.metric, series.rule, series.unit);
  const state = element("strong");
  let custom = Object.hasOwn(rules.overrides, series.id);
  function mode(value: boolean) {
    custom = value;
    state.textContent = custom ? "Sensor override" : "Using fleet default";
  }
  mode(custom);
  row.row.oninput = () => mode(true);
  const restore = button("Restore default", () => {
    row.fill(inherited);
    mode(false);
    body.dispatchEvent(new Event("input"));
  });
  const options = element("div", "", "tc-options");
  options.append(state, restore);
  body.append(
    element("p", ["Fleet default", inherited.enabled ? "Enabled" : "Paused",
      ruleDirection(series.metric) + " " + limitText(inherited.limit, scale.factor) + " " + scale.unit,
      rules.repeat + " of last 5"].join(" · ")),
    options, row.row,
    element("p", "Uncheck to pause this sensor. Check to resume. Restore default follows future fleet changes."),
  );
  return () => {
    const overrides = { ...rules.overrides };
    if (custom) overrides[series.id] = row.read();
    else delete overrides[series.id];
    return { kind: "rules", rules: { ...rules, overrides } };
  };
}

function editForm(kind: ControlKind, ctx: ControlContext, body: HTMLElement, flights: Map<string, Flight>): () => Edit | null {
  const { snapshot, series } = ctx;
  if (kind === "customize") return fleetForm(body, snapshot);
  if (!series) return () => null;
  body.append(element("strong", sensorName(series)));
  if (kind === "rule") return sensorForm(body, series, snapshot);
  const id = series.id;
  if (kind === "quality") {
    const omitted = qualityChecks(body, series, flights, snapshot.omitted[id] ?? []);
    return () => ({ kind: "quality", id, omitted: omitted() });
  }
  const start = setupChooser(body, series, flights, ctx.selectedId);
  if (kind === "reference") {
    start.add(new Option("Rebuild reference for current setup", "reset"), 1);
    const warning = element("p", "Applying this rebuild permanently replaces the current reference with the first five valid flights in this setup. This cannot be undone.");
    warning.hidden = true;
    start.oninput = () => { warning.hidden = start.value !== "reset"; };
    body.append(warning);
  }
  return () => {
    if (start.value === "reset") return { kind: "resetReference", id };
    return start.value ? { kind: "equipment", id, flightId: start.value } : null;
  };
}

function showPreview(host: HTMLElement, ctx: ControlContext, result: TrendSnapshot, flights: Map<string, Flight>, kind: ControlKind) {
  const { series, snapshot } = ctx;
  const summary = previewChanges(host, snapshot.series, result.series);
  if (!series || kind === "customize") return summary;
  const next = result.series.find(s => s.id === series.id);
  if (!next) throw new Error("Sensor unavailable. Close and reopen to refresh.");
  const coverage = element("div", "", "tc-coverage");
  if (kind === "quality") {
    const stats = qualitySummary(next.points, flights, new Set(result.omitted[next.id]));
    coverage.append(element("div", "Lifetime · " + coverageChange(series.points, next.points)),
      element("div", stats.includedSuspects + " suspect included · " + stats.omitted + " omitted · " + stats.missing + " missing"));
  }
  if (kind !== "quality" || next.markers.length) {
    coverage.append(element("div", "Current setup · " + coverageChange(setupPoints(series), setupPoints(next))));
  }
  host.prepend(
    element("strong", "Proposed · " + statusLabel(next.status)), coverage,
    element("p", "Fixed " + formatReading(series, series.fixed) + " → " + formatReading(next, next.fixed) +
      " · " + next.reference.length + "/5 reference · " + next.recent.length + " recent follow-ups · " +
      next.hits + "/" + result.rules.repeat + " required hits"),
  );
  if (kind !== "rule") host.append(referenceInputs(next, flights));
  const status = statusLabel(series.status) + " → " + statusLabel(next.status);
  return kind === "quality" ? status + " · " + coverageChange(series.points, next.points) : status;
}

const titles: Record<ControlKind, string> = {
  customize: "Monitoring rules", rule: "Edit rule", reference: "Fixed reference",
  equipment: "Mark Equip. Change", quality: "Data quality",
};

export function openControl(kind: ControlKind, ctx: ControlContext): void {
  const { snapshot, actions } = ctx;
  const flights = new Map(snapshot.fleet.flights.map(f => [f.id, f]));
  const dialog = element("dialog", "", "trend-control");
  if (kind === "quality") dialog.classList.add("tc-quality");
  dialog.setAttribute("aria-label", titles[kind]);
  const header = element("header");
  const close = button("×", () => dialog.close());
  close.setAttribute("aria-label", "Close");
  header.append(element("h2", titles[kind]), close);
  const body = element("div", "", "tc-body");
  const read = editForm(kind, ctx, body, flights);
  const preview = element("div", "", "tc-preview");
  body.append(preview);
  const footer = element("footer");
  const status = element("span", "", "tc-status");
  const cancel = button("Cancel", () => dialog.close(), "open-button");
  cancel.dataset.cancel = "";
  let ready: Edit | null = null;
  const apply = button("Apply", () => {
    const edit = ready;
    if (!edit) return;
    dialog.close();
    void actions.edit(snapshot, edit, false).then(result => ctx.applied(edit, result))
      .catch(error => actions.error(String(error)));
  }, "primary-button");
  apply.dataset.apply = "";
  footer.append(status, cancel, apply);
  dialog.append(header, body, footer);
  document.body.append(dialog);

  let version = 0;
  let timer: number | undefined;
  function requestPreview() {
    const request = ++version;
    window.clearTimeout(timer);
    ready = null;
    apply.disabled = true;
    // Removing the old proposal can clamp scrollTop and move the checkbox
    // under the pointer. Keep its space, but never show stale results.
    if (kind === "quality" && preview.childElementCount) {
      preview.style.minHeight = preview.getBoundingClientRect().height + "px";
    }
    preview.hidden = kind !== "quality";
    preview.replaceChildren();
    status.setAttribute("role", "status");
    status.textContent = "Calculating preview…";
    timer = window.setTimeout(async () => {
      try {
        const edit = read();
        if (!edit) {
          status.textContent = "Choose the first affected flight.";
          return;
        }
        const result = await actions.edit(snapshot, edit, true);
        if (request !== version || !dialog.open) return;
        status.textContent = showPreview(preview, ctx, result, flights, kind);
        preview.hidden = false;
        ready = edit;
        apply.disabled = false;
      } catch (error) {
        if (request !== version || !dialog.open) return;
        status.setAttribute("role", "alert");
        status.textContent = error instanceof Error ? error.message : String(error);
      }
    }, 150);
  }
  body.oninput = requestPreview;
  dialog.onclose = () => {
    window.clearTimeout(timer);
    dialog.remove();
  };
  dialog.showModal();
  requestPreview();
}
