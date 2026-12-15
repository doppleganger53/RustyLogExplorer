import { objectType, tile, iconKey } from "./object-icons";
import type { Snapshot } from "./api";
import { renderCurves, renderDetails } from "./details";
import { renderDiagram } from "./diagram";
import type { ExplorerNav, TraceState } from "./explorer";
import {
  assignmentRole, inactiveInMode, inversion, mixIssue, modeGraph, physicalLabel, physicalUncertainty, signalCoverage, signalIndex, signalTrace,
  switchCaption, type SignalIndex, type SignalLink, type SignalNode,
} from "./signal-model";
import { contextKey, mixStacks, resetOnlySensors, traceView } from "./trace";
import "./signal.css";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label: string, action: () => void) {
  const control = element("button", label);
  control.type = "button";
  control.onclick = action;
  return control;
}

function findEndpoint(host: HTMLElement, index: SignalIndex, start: string, nav: ExplorerNav) {
  const picker = element("dialog", "", "trace-picker");
  const title = "Trace from " + index.labels.get(start);
  picker.setAttribute("aria-label", title);
  const query = element("input");
  query.type = "search";
  query.placeholder = "Search by name, type or path";
  query.setAttribute("aria-label", "Search destinations");
  const choices = element("select");
  choices.size = 9;
  choices.setAttribute("aria-label", "Trace destinations");
  const go = button("Show connections", () => {
    if (!choices.value) return;
    picker.close();
    nav.connect(start, choices.value);
  });
  function filter() {
    const term = query.value.trim().toLowerCase();
    choices.replaceChildren();
    for (const [id, node] of index.nodes) {
      const text = index.labels.get(id) + " · " + node.kind + " · " + id;
      if (id !== start && text.toLowerCase().includes(term)) choices.add(new Option(text, id));
    }
    go.disabled = !choices.length;
    choices.selectedIndex = choices.length ? 0 : -1;
    go.textContent = choices.length ? "Show connections" : "No matching objects";
  }
  query.oninput = filter;
  query.onkeydown = event => {
    if (event.key === "ArrowDown") { event.preventDefault(); choices.focus(); }
    if (event.key === "Enter") { event.preventDefault(); go.click(); }
  };
  choices.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); go.click(); } };
  choices.ondblclick = () => go.click();
  picker.onclose = () => picker.remove();
  picker.append(element("h3", title), query, choices, go, button("Cancel", () => picker.close()));
  host.append(picker);
  filter();
  picker.showModal();
  query.focus();
}

export function renderSignal(host: HTMLElement, doc: Snapshot, nav: ExplorerNav, state: TraceState) {
  const graph = modeGraph(doc, nav.mode);
  const inactive = inactiveInMode(doc, nav.mode);
  const index = signalIndex(graph);
  const fields = new Map(doc.settings.map(field => [field.path, field]));
  const value = (path: string) => fields.get(path)?.value;
  const label = (id: string) => index.labels.get(id) ?? id;
  const { selected, target, paired } = state;
  const stale = (selected && !index.nodes.has(selected)) || (target && !index.nodes.has(target));
  const view = traceView(index, state, doc);
  const visible = graph.nodes.filter(node => view.nodes.has(node.id));
  if (paired.some(id => !view.nodes.has(id))) paired.length = 0;
  for (const node of graph.nodes) {
    if (node.kind === "function") {
      const message = value(node.id + ".text") || value(node.id + ".elements[0].audio");
      if (message) index.labels.set(node.id, label(node.id) + " · " + message);
    }
    if (node.kind !== "output") continue;
    const name = value(node.id + ".name")?.trim();
    if (name && !node.label.includes(name)) index.labels.set(node.id, node.label + " · " + name);
  }

  function cardLabel(node: SignalNode) {
    const name = label(node.id);
    if (inactive.has(node.id) && (node.kind === "function" || node.kind === "mix")) return "Off · " + name;
    if (!selected || node.kind !== "control") return name;
    // One switch may be used in several positions. Show the position on the
    // same line only when every visible assignment agrees.
    const uses = (index.outgoing.get(node.id) ?? []).filter(edge => view.links.has(edge));
    const assignments = uses.map(edge => doc.physicalSources[edge.field]);
    const first = assignments[0];
    if (!first?.position || assignments.some(source => !source ||
      source.position !== first.position || source.options !== first.options)) return name;
    return physicalLabel(first) ?? name;
  }

  function caption(node: SignalNode) {
    const { id, kind } = node;
    const issue = kind === "mix" && mixIssue(graph, id);
    if (issue) return issue;
    if (kind === "control") {
      const uses = index.outgoing.get(id) ?? [];
      if (uses.some(edge => edge.field.endsWith(".key"))) return "Physical stick";
      const sources = uses.map(edge => doc.physicalSources[edge.field]);
      const control = sources.find(source => source?.control)?.control;
      if (control?.kind === "switch") return switchCaption(sources);
      return "Physical " + (control?.kind ?? "control");
    }
    const info = [value(id + ".key"), value(id + ".operation")].filter(Boolean);
    if (kind === "function" && value(id + ".enabled")) info.push("Enabled " + value(id + ".enabled"));
    return info.join(" · ") || (kind === "source" ? "Saved source" : kind);
  }

  function description(edge: SignalLink) {
    const physical = doc.physicalSources[edge.field];
    const from = physical && physicalLabel(physical) || label(edge.from);
    const role = assignmentRole(edge);
    const limit = physical && physicalUncertainty(physical);
    return [role, from + " → " + label(edge.to), inversion(edge, fields), edge.disabled && "Inactive", edge.status !== "resolved" && edge.status, limit].filter(Boolean).join(" · ");
  }

  const bar = element("div", "", "signal-toolbar");
  const body = element("div", "", "signal-body");
  const canvas = element("div", "", "trace-canvas");
  const panel = element("aside", "", "signal-detail");
  panel.setAttribute("aria-label", "Trace details");
  const footer = element("div", "", "signal-footer");
  const status = element("strong");
  status.dataset.signalStatus = "";
  status.setAttribute("role", "status");
  const whole = button("Control", nav.whole);
  whole.dataset.signalOverview = "";
  const sensors = button("Sensors", nav.sensorGraph);
  sensors.dataset.sensorGraph = "";
  const functions = button("Special functions", nav.functions);
  for (const [tab, area] of [[whole, undefined], [sensors, "sensors"], [functions, "functions"]] as const) {
    tab.setAttribute("aria-pressed", String(state.area === area));
    tab.disabled = state.area === area && !selected && (area !== undefined || !nav.mode);
  }
  const key = iconKey();
  key.hidden = !state.keyOpen;
  const toggleKey = button("Icon key", () => {
    state.keyOpen = !!key.hidden;
    key.hidden = !state.keyOpen;
    toggleKey.setAttribute("aria-expanded", String(state.keyOpen));
  });
  toggleKey.setAttribute("aria-expanded", String(!key.hidden));
  const show = button("Show connections", () => nav.connect(paired[0], paired[1]));
  const clear = button("Clear pair", () => {
    paired.length = 0;
    updatePair();
    canvas.querySelector<HTMLElement>(".diagram-card[tabindex='0']")?.focus();
  });
  function updatePair() {
    for (const card of canvas.querySelectorAll<HTMLElement>("[data-signal-node]")) {
      card.setAttribute("aria-pressed", String(paired.includes(card.dataset.signalNode!)));
    }
    show.disabled = paired.length !== 2;
    show.hidden = clear.hidden = !paired.length;
    status.textContent = paired.length ? "Selected " + paired.map(label).join(" ↔ ")
      : stale ? "Selection unavailable in this view"
      : selected ? label(selected) + (target ? " ↔ " + label(target) : "")
      : state.area === "functions" ? "Actions ← triggers" : state.area === "sensors"
        ? visible.filter(n => n.kind === "sensor" && n.setting).length + " sensors · Decoded uses"
        : "Inputs → channels";
    status.title = status.textContent;
  }
  function select(id: string, pair: boolean) {
    if (!pair) { nav.trace(id); return; }
    if (paired.includes(id)) paired.splice(paired.indexOf(id), 1);
    else {
      if (paired.length === 2) paired.shift();
      paired.push(id);
    }
    updatePair();
  }
  function redraw(focus: string) {
    const scroll = panel.scrollTop;
    state.diagram.zoom = state.diagram.left = state.diagram.top = undefined;
    paired.length = 0;
    renderSignal(host, doc, nav, state);
    const next = host.querySelector<HTMLElement>(".signal-detail");
    if (next) next.scrollTop = scroll;
    const key = host.querySelector<HTMLElement>('[data-expand="' + CSS.escape(focus) + '"], [data-context="' + CSS.escape(focus) + '"]');
    (key ?? host.querySelector<HTMLElement>(".diagram-card[tabindex='0']"))?.focus();
  }
  bar.append(whole, sensors, functions, status, show, clear, toggleKey);
  if (selected && !stale) {
    if (!target) {
      const toggle = button(state.direct ? "Full trace" : "Direct connections", () => {
        state.direct = !state.direct;
        state.expanded.clear();
        redraw("direct");
      });
      toggle.dataset.expand = "direct";
      bar.append(toggle);
    }
    bar.append(button("Trace to…", () => findEndpoint(host, index, selected, nav)));
    body.append(canvas, panel);
  } else {
    bar.append(button("Availability", nav.availability), button("Diagnostics", nav.diagnostics));
    body.append(canvas);
  }

  const info = signalCoverage(graph, view);
  const coverage = element(info.details.length ? "details" : "span");
  coverage.dataset.signalCoverage = "";
  if (info.details.length) coverage.append(element("summary", info.label), element("p", info.details.join(" ")));
  else coverage.textContent = info.label;
  if (info.incomplete || doc.decodeStop) coverage.className = "signal-limit";
  const saved = element("span", state.area === "functions" || visible.some(n => n.kind === "function")
    ? "Model order · Global functions excluded" : "Saved configuration · Static view");
  saved.dataset.signalStatic = "";
  footer.append(coverage, saved);
  host.dataset.view = selected && !stale ? target ? "connections" : "trace" : state.area ?? "overview";
  const header = element("div");
  header.style.minWidth = "0";
  header.append(bar, key);
  host.replaceChildren(header, body, footer);
  updatePair();

  function setting(parent: HTMLElement, edge: SignalLink) {
    if (!fields.has(edge.field)) return;
    const jump = button("Setting ↗", () => nav.setting(edge.field));
    jump.dataset.signalSetting = edge.field;
    jump.setAttribute("aria-label", "Open setting for " + description(edge) + " · " + edge.field);
    jump.title = edge.field;
    parent.append(jump);
  }
  if (selected && !stale) {
    if (!view.links.size) panel.append(element("p", target ? "No verified path between these objects." : "No decoded connections."));
    for (const id of view.more) {
      const expand = button("Expand " + label(id), () => { state.expanded.add(id); redraw(id); });
      expand.dataset.expand = id;
      panel.append(expand);
    }
    if (view.context.length) panel.append(element("h3", "Outside the path"));
    for (const edge of view.context) {
      const key = contextKey(edge);
      const open = state.expanded.has(key);
      const expand = button((open ? "− " : "+ ") + description(edge), () => {
        if (open) state.expanded.delete(key);
        else state.expanded.add(key);
        redraw(key);
      });
      expand.dataset.expand = edge.field;
      expand.title = edge.field;
      expand.dataset.context = key;
      expand.setAttribute("aria-expanded", String(open));
      panel.append(expand);
    }

    const allStacks = mixStacks(index, new Set(graph.links));
    for (const output of mixStacks(index, view.links).keys()) {
      const stack = allStacks.get(output)!;
      const section = element("section", "", "trace-stack");
      section.dataset.stack = output;
      section.append(element("h3", label(output) + " · Mix stack"));
      const chain = element("details");
      chain.append(element("summary", "Operation chain"));
      const list = element("ol");
      for (const edge of stack) {
        const id = edge.from;
        const op = fields.get(id + ".operation")?.typed;
        const key = fields.get(id + ".key")?.typed;
        const stock = !op && key?.type === "enum" && key.stored.label && key.stored.raw !== 1;
        const operation = stock ? "Stock mix" : op?.type === "enum" && op.stored.label || "Operation unverified";
        const mix = button(label(id), () => nav.trace(id));
        mix.dataset.mix = id;
        if (edge.disabled) mix.append(document.createTextNode(" · inactive"));
        if (!view.links.has(edge)) {
          mix.title = "Other write to " + label(output);
          mix.append(document.createTextNode(" · other write"));
        }
        section.append(mix);
        const step = element("li");
        step.append(button(operation + " · " + label(id) + (edge.disabled ? " · inactive" : ""), () => nav.trace(id)));
        if (operation === "Replace") step.append(element("p", "Overrides the preceding result when active."));
        if (edge.status !== "resolved") step.append(element("p", edge.status, "signal-limit"));
        for (const input of index.incoming.get(id) ?? []) {
          step.append(element("p", description(input)));
        }
        list.append(step);
      }
      chain.append(list, element("strong", "→ " + label(output)));
      section.append(chain);
      panel.append(section);
    }

    const settings = element("div");
    const curves = element("div");
    if (!target) renderDetails(settings, doc, nav, selected, false);
    const ids = visible.filter(n => n.kind === "mix" || n.kind === "output").map(n => n.id);
    if (!target && !state.direct) renderCurves(curves, doc, nav, ids);
    panel.append(settings, curves);
    if (view.links.size) panel.append(element("h3", "Saved connections"));
    for (const edge of view.links) {
      const row = element("div", "", "trace-use");
      row.append(element("span", description(edge), edge.status === "resolved" ? "" : "signal-limit"));
      setting(row, edge);
      panel.append(row);
    }
  }
  if (stale) {
    canvas.append(element("p", "This selection is unavailable in the current model or mode.", "models-muted"));
    if (nav.mode) canvas.append(button("Show all modes", () => nav.changeMode()));
    return;
  }
  if (!visible.length) {
    canvas.append(element("p", state.area === "sensors" ? "No sensor uses or reset assignments detected." :
      state.area === "functions" ? "No special functions in this view." : "No decoded control paths.", "models-muted"));
    return;
  }
  renderDiagram(canvas, {
    area: state.area, controls: doc.controlInventory,
    resetGroup: state.area === "sensors" && !selected ? resetOnlySensors(index) : undefined,
    icon: node => tile(objectType(doc, node)),
    nodes: visible.map(node => ({ ...node, label: cardLabel(node) })),
    links: [...view.links], selected, paired, overview: !selected,
    state: state.diagram, select, caption, describe: edge => description(edge) + " · " + edge.field,
    preview: id => signalTrace(index, id),
  });
}
