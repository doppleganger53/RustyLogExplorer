import type { ControlContext, ControlKind, Edit, Preview, TrendFlight } from "./api";
import { formatReading } from "./chart-model";
import { assign, equipment, link, quality, reviewEvent, sources } from "./settings-actions";
import { box, button, flightName, node, pair, sensorName } from "./settings-fields";
import type { ReadEdit } from "./settings-fields";
import { rules } from "./settings-rules";
import "./controls.css";

const titles: Record<ControlKind, string> = {
  settings: "Fleet defaults", rule: "Sensor rule", equipment: "Equipment change", quality: "Data quality",
  review: "Review event", assign: "Calculated sensors", link: "Link aircraft history",
  sources: "Review sources", flights: "Flight readings", explain: "Reading explanation",
};

function editForm(body: HTMLElement, ctx: ControlContext, flights: Map<string, TrendFlight>): ReadEdit {
  const { kind, sensor } = ctx;
  if (kind === "assign" || (kind === "rule" && sensor?.calculation != null)) return assign(body, ctx);
  if (kind === "rule" && sensor?.role === "unmapped") {
    body.append(node("p", "This channel has no verified role. Its recorded evidence is still available."));
    return () => null;
  }
  if (kind === "sources") return sources(body, ctx);
  if (kind === "link") return link(body, ctx);
  if (kind === "settings" || kind === "rule") return rules(body, ctx);
  if (sensor) {
    if (kind === "review") return reviewEvent(body, ctx, sensor, flights);
    if (kind === "equipment") return equipment(body, ctx, sensor, flights);
    return quality(body, ctx, sensor, flights);
  }
  body.append(node("p", "Select a sensor to continue."));
  return () => null;
}

function showPreview(host: HTMLElement, ctx: ControlContext, result: Preview, flights: Map<string, TrendFlight>) {
  const sensors = new Map(ctx.snapshot.health.sensors.map(s => [s.id, s]));
  const change = (a: number | string, b: number | string) => a === b ? String(a) : a + " → " + b;
  const summary = result.opened + " new · " + result.cleared + " cleared";
  host.append(node("h3", "Preview · " + summary));
  for (const warning of result.warnings) host.append(node("p", warning, "tc-warn"));
  if (result.impacts.length) host.append(node("p", "Sensors affected · " + result.impacts.length));
  for (const item of result.impacts) {
    const sensor = sensors.get(item.sensorId);
    const format = (value: number | null) => sensor
      ? formatReading(sensor, value, sensor.points.some(p => p.absoluteSustained !== null))
      : value === null ? "—" : String(Number(value.toPrecision(6)));
    const details = node("details");
    details.open = result.impacts.length === 1 || item.sensorId === ctx.sensor?.id;
    const members = (ids: string[]) => ids.map(id => {
      const flight = flights.get(id);
      return flight?.number == null ? flightName(flight) : "F" + flight.number;
    }).join(", ") || "None";
    details.append(node("summary", item.label),
      pair("Qualified", change(item.beforeQualified, item.afterQualified)),
      pair("Trigger", change(format(item.beforeThreshold), format(item.afterThreshold))),
      pair("Hits", change(item.beforeHits, item.afterHits)),
      pair("Reference flights", change(members(item.beforeReference), members(item.afterReference))));
    host.append(details);
  }
  return summary;
}

export function openControls(ctx: ControlContext): void {
  const { snapshot, sensor, actions, kind } = ctx;
  const flights = new Map(snapshot.fleet.flights.map(f => [f.id, f]));
  for (const conflict of snapshot.fleet.conflicts) {
    for (const flight of conflict.options) flights.set(flight.id, flight);
  }
  const dialog = node("dialog", "", "trend-controls");
  dialog.dataset.kind = kind;
  const title = sensor && kind === "settings" ? "Aircraft profile" :
    kind === "rule" && sensor?.calculation != null ? titles.assign : titles[kind];
  dialog.setAttribute("aria-label", title);
  const heading = node("div");
  const context = sensor && (kind === "settings" || kind === "rule") ? sensor.aircraft :
    sensor ? sensorName(sensor) : "Trends";
  heading.append(node("small", context), node("h2", title));
  const close = button("×", () => dialog.close());
  close.setAttribute("aria-label", "Close drawer");
  const header = node("header");
  header.append(heading, close);
  const body = node("div", "", "tc-body");
  const form = node("div", "", "tc-stack");
  const read = editForm(form, ctx, flights);
  const undoPrompt = box("Undo last change", node("p", snapshot.undo?.label ?? ""));
  undoPrompt.hidden = true;
  const preview = node("div", "", "tc-box tc-preview");
  preview.dataset.trendPreview = "";
  body.append(form, undoPrompt, preview);

  const footer = node("footer");
  const status = node("span", "", "tc-status");
  const cancel = button("Cancel", () => dialog.close(), "open-button");
  cancel.dataset.trendCancel = "";
  const applyLabel = kind === "review" ? "Mark reviewed" : "Apply";
  const undo = button("Undo", () => {
    form.hidden = !form.hidden;
    undoPrompt.hidden = !form.hidden;
    undo.textContent = form.hidden ? "Back" : "Undo";
    apply.textContent = form.hidden ? "Apply undo" : applyLabel;
    body.scrollTop = 0;
    update();
  });
  undo.dataset.trendUndo = "";
  undo.hidden = !snapshot.undo;
  if (snapshot.undo) undo.title = "Undo · " + snapshot.undo.label;
  const apply = button(applyLabel, () => void commit(), "primary-button");
  apply.dataset.trendApply = "";
  footer.append(status, cancel, undo, apply);
  dialog.append(header, body, footer);
  document.body.append(dialog);

  let sequence = 0;
  let timer: number | undefined;
  let ready: Edit | null = null;
  const stale = "The library changed. Reopen this drawer to use current readings.";
  function message(text: string, error = false) {
    status.setAttribute("role", error ? "alert" : "status");
    status.textContent = text;
  }
  function update() {
    const version = ++sequence;
    window.clearTimeout(timer);
    ready = null;
    apply.disabled = true;
    preview.replaceChildren();
    let edit: Edit | null;
    try {
      edit = form.hidden && snapshot.undo ? { kind: "undo", changeId: snapshot.undo.id } : read();
    } catch (error) {
      message(error instanceof Error ? error.message : String(error), true);
      return;
    }
    if (!snapshot.revision || !ctx.isCurrent()) {
      message(!snapshot.revision ? "Read only until the scan finishes." : stale, true);
      return;
    }
    if (!edit) {
      message("Change a setting to preview.");
      return;
    }
    const intent = edit;
    message("Calculating preview…");
    timer = window.setTimeout(async () => {
      try {
        if (!ctx.isCurrent()) throw new Error(stale);
        const result = await actions.preview(snapshot, intent);
        if (version !== sequence || !dialog.open) return;
        if (!ctx.isCurrent()) throw new Error(stale);
        message(showPreview(preview, ctx, result, flights));
        ready = intent;
        apply.disabled = false;
      } catch (error) {
        if (version === sequence && dialog.open) message(error instanceof Error ? error.message : String(error), true);
      }
    }, 100);
  }
  async function commit() {
    const edit = ready;
    if (!edit) return;
    if (!ctx.isCurrent()) { update(); return; }
    ready = null;
    body.inert = true;
    cancel.disabled = close.disabled = undo.disabled = apply.disabled = true;
    message("Applying…");
    try {
      const result = await actions.edit(snapshot, edit, false);
      dialog.close();
      ctx.applied(edit, result);
    } catch (error) {
      body.inert = false;
      cancel.disabled = close.disabled = undo.disabled = false;
      message(error instanceof Error ? error.message : String(error), true);
      if (!dialog.open) actions.error(String(error));
    }
  }
  form.oninput = update;
  dialog.oncancel = event => { if (body.inert) event.preventDefault(); };
  dialog.onclose = () => {
    window.clearTimeout(timer);
    dialog.remove();
  };
  dialog.showModal();
  update();
}
