import { icon } from "../ui";
import type { Setting, Snapshot } from "./api";
import type { ExplorerNav } from "./explorer";
import { collections, countCaption, overview, pickerGroups, recordCells, searchGroups, stagedSettingCount, type Overview } from "./overview-model";
import { rowsFor, sensorCoverageNote } from "./rows";
import { signalCoverage } from "./signal-model";
import "./overview.css";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = style;
  return el;
}

function action(text: string, run: () => void, route?: string) {
  const button = element("button", text);
  button.type = "button";
  button.onclick = () => run();
  if (route) button.dataset.route = route;
  return button;
}

function page(host: HTMLElement) {
  const body = element("div", "", "model-overview");
  host.replaceChildren(body);
  return body;
}

function coverage(view: Overview) {
  const { doc } = view;
  const signal = signalCoverage(doc.signalGraph);
  const unknown = doc.settings.find(f => f.access === "Unresolved enum");
  const note = doc.decodeStop ? doc.decodeStop.path + " · " + doc.decodeStop.reason
    : doc.warnings[0] || (signal.incomplete && signal.label) ||
      (unknown && "Unrecognized setting · " + unknown.path) || sensorCoverageNote(doc.telemetryCoverage, doc.settings);
  if (note) return element("p", "Partial coverage · " + note, "overview-limit");
  const opaque = doc.settings.some(f => f.access === "Opaque");
  return element("p", opaque ? "Some saved parameters are preserved as raw bytes." : "No decoder stops reported", "models-muted");
}

export function renderSummary(host: HTMLElement, doc: Snapshot, nav: ExplorerNav) {
  const body = page(host);
  const view = overview(doc);
  const identity = element("div", "", "overview-line");
  const name = element("div");
  const staged = stagedSettingCount(doc);
  const status = doc.editable ? "Sensor edits allowed" : "Read only";
  name.append(element("h2", view.values.get("model.name") || "Unnamed model"),
    element("p", [view.values.get("header.board") || "Radio unknown",
      "ETHOS format " + (view.values.get("header.format") || "unknown"), status,
      staged ? staged + " staged" : ""].filter(Boolean).join(" · "), "models-muted"));
  const health = action(doc.defects.length ? "Health findings · " + doc.defects.length : "No defects in checked settings", nav.health, "health");
  identity.append(name, health);
  const routes = element("div", "", "overview-routes");
  const entries = [
    ["whole", "Control", "Explore inputs, mixes and channels.", "layers"],
    ["sensorGraph", "Sensors", "Follow telemetry to its uses.", "layers"],
    ["functions", "Special functions", "Follow triggers to actions.", "layers"],
    ["outputs", "Outputs", "Start at a channel and trace its inputs.", "adjust"],
    ["controls", "Controls", "Follow a control to its destinations.", "radio"],
  ] as const;
  for (const [key, label, description, symbol] of entries) {
    const button = action("", nav[key], key === "functions" ? "actionGraph" : key);
    button.innerHTML = icon(symbol);
    button.append(element("strong", label), element("span", description));
    button.insertAdjacentHTML("beforeend", icon("arrow"));
    routes.append(button);
  }
  const counts = element("div", "", "overview-counts");
  for (const c of collections) {
    const button = action(c.title, c.root === "functions" ? nav.functions : () => nav.list(c.section), c.root);
    button.append(element("strong", countCaption(view, c.root)));
    counts.append(button);
  }
  const links = element("div", "", "overview-links");
  links.append(action("Control availability", nav.availability, "availability"),
    action("Diagnostics", nav.diagnostics, "diagnostics"), action("All settings", () => nav.list(), "list"));
  body.append(identity, coverage(view), routes, counts, links);
}

function table(headers: string[]) {
  const grid = element("table");
  const row = grid.createTHead().insertRow();
  for (const header of headers) row.append(element("th", header));
  return grid.createTBody();
}

function fieldTable(fields: Setting[], nav: ExplorerNav) {
  const rows = table(["Setting", "Saved value", "Access"]);
  for (const field of fields) {
    const row = rows.insertRow();
    const button = action(field.path, () => nav.setting(field.path));
    button.dataset.field = field.path;
    row.insertCell().append(button);
    row.insertCell().textContent = field.value || "—";
    row.insertCell().textContent = field.access;
  }
  return rows.parentElement!;
}

export function renderList(host: HTMLElement, doc: Snapshot, nav: ExplorerNav, section?: string) {
  const body = page(host);
  const view = overview(doc);
  body.append(coverage(view));
  const groups = new Map<string, Setting[]>();
  for (const row of rowsFor(doc, false, undefined)) {
    if (!groups.has(row.section)) groups.set(row.section, []);
    groups.get(row.section)!.push(row.field!);
  }
  // Keep shortcuts usable even if decoding stopped before that section.
  for (const c of collections) if (!groups.has(c.section)) groups.set(c.section, []);
  for (const [key, fields] of groups) {
    const c = collections.find(item => item.section === key);
    const block = element("details");
    block.dataset.section = key;
    block.open = key === section;
    const title = element("summary", key === "Logic switches" ? "Logical switches" : key);
    title.append(element("span", c ? countCaption(view, c.root) + (key === "Telemetry" ? " sensors" : "") : fields.length + " fields"));
    block.append(title);
    body.append(block);
    const objects = c && view.records.get(c.root);
    if (c?.root === "functions") block.append(element("p",
      "Numbered within this model. ETHOS may list global functions first.", "models-muted"));
    if (c && objects && !(key === "Telemetry" && doc.telemetryCoverage.state !== "complete")) {
      const rows = table([c.title, ...c.columns, "Inspect"]);
      for (const [id, record] of objects) {
        const row = rows.insertRow();
        const [label, ...cells] = recordCells(view, c, id, record);
        const link = view.nodes.has(id) ? action(label, () => nav.details(id)) : action(label, () => nav.setting(record[0].path));
        if (view.nodes.has(id)) link.dataset.object = id;
        else link.dataset.field = record[0].path;
        row.insertCell().append(link);
        for (const value of cells) row.insertCell().textContent = value || "—";
        if (view.nodes.has(id)) {
          const jump = action("Trace", () => nav.trace(id));
          jump.dataset.object = id;
          jump.setAttribute("aria-label", "Trace " + label);
          row.insertCell().append(jump);
        } else row.insertCell().textContent = "—";
      }
      block.append(rows.parentElement!);
    }
    if (fields.length && c) {
      const detail = element("details");
      detail.dataset.section = key + "-fields";
      detail.append(element("summary", "Individual settings · " + fields.length), fieldTable(fields, nav));
      block.append(detail);
    } else if (fields.length) block.append(fieldTable(fields, nav));
    else block.append(element("p", "No settings decoded for this section.", "models-muted"));
  }
  if (section) body.querySelector("details[open]")?.scrollIntoView({ block: "start" });
}

export function renderPicker(host: HTMLElement, doc: Snapshot, nav: ExplorerNav, kind: "outputs" | "controls") {
  const view = overview(doc);
  const body = page(host);
  const controls = kind === "controls";
  const heading = element("div", "", "overview-line");
  heading.append(element("h2", controls ? "Trace from an input" : "Trace back from an output"));
  heading.append(controls ? action("Control availability", nav.availability, "availability") :
    action("All output settings", () => nav.list("Outputs"), "channels"));
  body.append(heading, coverage(view));
  const groups = pickerGroups(view, kind);
  if (!groups.size) body.append(element("p", "No traceable " + kind + " decoded."));
  for (const [group, nodes] of groups) {
    const cards = element("div", "", "overview-cards");
    for (const n of nodes) {
      const links = (controls ? view.outgoing : view.incoming).get(n.id) ?? [];
      const button = action(view.labels.get(n.id)!, () => nav.trace(n.id));
      button.dataset.object = n.id;
      const label = links.length ? links.length + (controls ? " downstream" : " upstream") + (links.length === 1 ? " link" : " links") : "No decoded links";
      button.append(element("span", label + (links.some(l => l.status !== "resolved") ? " · uncertain" : "")));
      cards.append(button);
    }
    body.append(element("h3", group[0].toUpperCase() + group.slice(1)), cards);
  }
}

export function renderSearch(host: HTMLElement, doc: Snapshot, nav: ExplorerNav, query: string) {
  const body = page(host);
  const groups = searchGroups(overview(doc), query);
  if (!groups.size) body.append(element("p", query.trim() ? "No matching objects or settings." : "Enter a name or setting."));
  for (const [category, results] of groups) {
    const cards = element("div", "", "overview-cards");
    body.append(element("h3", category + " · " + results.length), cards);
    for (const result of results) {
      const button = action(result.label, () => result.id ? nav.trace(result.id) : nav.setting(result.field!));
      if (result.id) button.dataset.object = result.id;
      else button.dataset.field = result.field;
      button.append(element("span", result.id ?? result.field));
      cards.append(button);
    }
  }
}
