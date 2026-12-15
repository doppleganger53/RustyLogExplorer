import { objectType, tile } from "./object-icons";
import type { Setting, Snapshot } from "./api";
import type { ExplorerNav } from "./explorer";
import { assignments, detailIndex, previewPoints, type DetailIndex } from "./details-model";
import { assignmentRole, inactiveField, inactiveInMode, mixIssue, physicalLabel } from "./signal-model";
import "./details.css";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style?: string) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (style) node.className = style;
  return node;
}

function button(text: string, run: () => void) {
  const b = el("button", text);
  b.type = "button";
  b.onclick = run;
  return b;
}

function jump(nav: ExplorerNav, field: Setting, label: string, value: string) {
  const b = button("", () => nav.setting(field.path));
  b.className = "detail-jump";
  b.dataset.setting = field.path;
  b.title = field.path;
  b.append(el("span", label), el("strong", value));
  return b;
}

function fieldList(index: DetailIndex, nav: ExplorerNav, id: string, fields: Setting[]) {
  const list = el("div", "", "detail-fields");
  for (const f of fields) {
    const key = f.path.startsWith(id + ".") ? f.path.slice(id.length + 1) : f.path;
    const label = key.replaceAll("_", " ").replace(/\[(\d+)\]/g, (_, n) => " " + (Number(n) + 1)).replaceAll(".", " › ");
    list.append(jump(nav, f, label, index.display(f)));
  }
  return list;
}

function preview(points: NonNullable<ReturnType<typeof previewPoints>>) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  const extent = Math.max(100, ...points.flatMap(p => [Math.abs(p.x), Math.abs(p.y)])) + 8;
  svg.setAttribute("viewBox", [-extent, -extent, 2 * extent, 2 * extent].join(" "));
  const axes = document.createElementNS(ns, "path");
  axes.setAttribute("d", `M-${extent} 0 H${extent} M0 -${extent} V${extent}`);
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", points.map(p => p.x + "," + -p.y).join(" "));
  svg.append(axes, line);
  for (const p of points) {
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", String(p.x));
    dot.setAttribute("cy", String(-p.y));
    dot.setAttribute("r", "6");
    svg.append(dot);
  }
  return svg;
}

export function renderCurves(host: HTMLElement, doc: Snapshot, nav: ExplorerNav, ids: string[]) {
  const index = detailIndex(doc);
  const excluded = nav.mode ? inactiveInMode(doc, nav.mode) : undefined;
  const rows = assignments(index, ids).filter(({ field }) => !excluded || !inactiveField(field.path, excluded));
  if (!rows.length) return;
  const section = el("div", "", "model-curves");
  section.append(el("h3", "Curve assignments · " + rows.length),
    el("p", "Saved points only. Lines do not simulate smoothing or flight behavior.", "models-muted"));
  const records = new Map<string, Setting[]>();
  for (const field of doc.settings) {
    const id = /^curves\[\d+\]/.exec(field.path)?.[0];
    if (!id) continue;
    if (!records.has(id)) records.set(id, []);
    records.get(id)!.push(field);
  }
  for (const { owner, field, label, curve, conditionPath, activation } of rows) {
    const row = el("details");
    row.dataset.assignment = field.path;
    const summary = el("summary");
    const info = el("span");
    const title = index.display(field);
    info.append(el("small", (index.labels.get(owner) ?? owner) + " · " + label), el("strong", title));
    const body = el("div", "", "curve-settings");
    body.append(jump(nav, field, label, title));
    const exponent = index.fields.get(field.path + ".exponent");
    if (exponent) body.append(jump(nav, exponent, "Exponent", index.display(exponent)));
    for (const path of [owner + ".active_condition", activation, conditionPath]) {
      if (!path) continue;
      const f = index.fields.get(path);
      if (!f && path !== conditionPath && path !== activation) continue;
      const role = path === conditionPath ? "Condition" : path === activation ? "Action active" : "Mix active";
      if (path === conditionPath || f?.typed.type !== "absent") info.append(el("span", role + " · " + index.display(f)));
      if (f) body.append(jump(nav, f, role, index.display(f)));
    }
    const points = curve ? index.fields.get(curve + ".points") : undefined;
    const plot = previewPoints(points);
    if (plot) summary.append(preview(plot));
    else if (points) info.append(el("span", "Variable or unread coordinates · preview unavailable"));
    summary.append(info);
    if (curve) {
      const fields = records.get(curve);
      if (!fields) info.append(el("span", "Curve settings unread or missing", "models-error"));
      else {
        if (index.nodes.has(curve)) body.append(button("Trace curve", () => nav.trace(curve)));
        if (plot) body.append(preview(plot));
        if (points && plot && points.typed.type === "array" && typeof points.typed.stored[0] === "number")
          body.append(el("p", "Easy mode · Y values shown in point order.", "models-muted"));
        body.append(fieldList(index, nav, curve, fields.filter(f => f !== points)));
      }
    }
    row.append(summary, body);
    section.append(row);
  }
  host.append(section);
}

export function renderDetails(host: HTMLElement, doc: Snapshot, nav: ExplorerNav, id: string, full: boolean) {
  const index = detailIndex(doc);
  const node = index.nodes.get(id);
  const panel = el("div", "", "model-details");
  if (full) host.replaceChildren(panel);
  else host.append(panel);
  if (!node) {
    panel.append(el("p", "This object is no longer available."), button("Control", nav.whole));
    return;
  }
  const toolbar = el("div", "", "models-tools");
  if (!full) toolbar.append(button("Full page", () => nav.details(id)));
  toolbar.append(button("Diagram", () => nav.trace(id)));
  const heading = el("h3", index.labels.get(id));
  heading.prepend(tile(objectType(doc, node)));
  panel.append(heading, el("small", id, "models-muted"), toolbar);
  const issue = mixIssue(doc.signalGraph, id);
  if (issue) {
    const checks = new Set<string>();
    for (const link of index.incoming.get(id) ?? []) {
      const source = doc.physicalSources[link.field];
      if (source?.control && source.uncertainty === "radio_configuration") checks.add(physicalLabel(source)!);
    }
    const note = checks.size ? "Check the radio configuration for " + [...checks].join(", ") + ". " : "";
    panel.append(el("p", note + issue, "models-error"));
  } else if (doc.decodeStop?.path === id || doc.decodeStop?.path.startsWith(id + "."))
    panel.append(el("p", "Decoder stopped at " + doc.decodeStop.path + " · " + doc.decodeStop.reason, "models-error"));
  const fields = doc.settings.filter(f => f.path === id || f.path.startsWith(id + ".") || f.path === node.setting);
  if (fields.length) {
    const slot = /^mixes\[(\d+)\]$/.exec(id);
    const title = slot ? "Mix " + (Number(slot[1]) + 1) + " in saved order" : "Saved settings";
    // A stock mix's raw record can overlap its decoded settings. Keep
    // access to the bytes without presenting the envelope as a lost link.
    const raw = fields.filter(f => slot && f.typed.type === "opaque" &&
      (f.path === id + ".parameters" || f.path.endsWith(".preceding_bytes")));
    const settings = fields.filter(f => !raw.includes(f));
    const list = fieldList(index, nav, id, settings);
    if (full) panel.append(el("h3", title), list);
    else {
      const group = el("details");
      group.open = node.kind !== "output";
      group.append(el("summary", title + " · " + settings.length), list);
      panel.append(group);
    }
    if (raw.length) {
      const bytes = el("details");
      bytes.append(el("summary", "Raw record bytes"));
      for (const field of raw) bytes.append(jump(nav, field, field.path, field.value));
      panel.append(bytes);
    }
  }
  if (!full) return;
  renderCurves(panel, doc, nav, [id]);
  for (const [title, links] of [["Receives from", index.incoming.get(id)], ["Used by", index.outgoing.get(id)]] as const) {
    if (!links?.length) continue;
    panel.append(el("h3", title + " · " + links.length));
    for (const link of links) {
      const target = link.from === id ? link.to : link.from;
      const line = el("div", "", "detail-link");
      const label = assignmentRole(link) + " · " + (index.labels.get(target) ?? target);
      line.append(index.nodes.has(target) ? button(label, () => nav.trace(target)) : el("span", label));
      const field = index.fields.get(link.field);
      if (field) line.append(jump(nav, field, field.path, index.display(field)));
      if (link.status !== "resolved") line.append(el("span", link.status, "models-error"));
      panel.append(line);
    }
  }
}
