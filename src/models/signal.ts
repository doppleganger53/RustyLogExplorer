import { icon, required } from "../ui";
import type { Snapshot } from "./api";
import {
  physicalLabel, physicalUncertainty, roleLabel, signalCoverage, signalIndex, signalTrace, switchCaption,
  type SignalLink, type SignalNode,
} from "./signal-model";
import "./signal.css";

interface View { selected?: string; branch?: string }

const columns = ["Inputs", "Processing", "Destinations"] as const;
const column = (node: SignalNode) => node.kind === "mix" ? 1 : node.kind === "output" ? 2 : 0;
const implicitStick = (link: SignalLink) => link.role === "value" && link.field.endsWith(".key");
const compare = new Intl.Collator(undefined, { numeric: true }).compare;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function shape<K extends keyof SVGElementTagNameMap>(tag: K) {
  return document.createElementNS("http://www.w3.org/2000/svg", tag);
}

function button(label: string, onClick: (control: HTMLButtonElement) => void, className = "") {
  const control = element("button", label, className);
  control.type = "button";
  control.onclick = () => onClick(control);
  return control;
}

export function mountSignal(host: HTMLElement, inspect: (path: string, restore: () => void) => void) {
  host.innerHTML = `
    <div class="signal-toolbar">
      <button type="button" data-signal-overview>Whole model</button>
      <p data-signal-status role="status"></p>
      <button type="button" data-signal-exit hidden>Exit branch focus</button>
    </div>
    <div class="signal-body">
      <div class="signal-scroll">
        <div class="signal-canvas">
          <svg class="signal-links" aria-hidden="true"></svg>
        </div>
      </div>
      <aside class="signal-detail" aria-label="Trace details"></aside>
    </div>
    <div class="signal-footer">
      <div class="signal-legend" aria-label="Link types">
        <span><i class="signal-key" aria-hidden="true"></i> Value path</span>
        <span><i class="signal-key activation" aria-hidden="true"></i> Activation condition</span>
      </div>
      <div data-signal-coverage></div>
      <p data-signal-static>Saved configuration · Static view</p>
    </div>`;
  const scroll = required<HTMLElement>(host, ".signal-scroll");
  const canvas = required<HTMLElement>(host, ".signal-canvas");
  const layer = required<SVGSVGElement>(canvas, "svg");
  const detail = required<HTMLElement>(host, ".signal-detail");
  const coverage = required<HTMLElement>(host, "[data-signal-coverage]");
  const status = required<HTMLElement>(host, "[data-signal-status]");
  const overview = required<HTMLButtonElement>(host, "[data-signal-overview]");
  const exit = required<HTMLButtonElement>(host, "[data-signal-exit]");
  let snapshot: Snapshot;
  let index: ReturnType<typeof signalIndex>;
  let fields: Map<string, Snapshot["settings"][number]>;
  let view: View = {};
  let origin: { id: string; left: number; top: number } | undefined;
  const nodes = new Map<string, HTMLButtonElement>();
  const connectors = new Map<SignalLink, { group: SVGGElement; path: SVGPathElement; terminal: SVGPathElement }>();

  function navigate(next: View, focus: string) {
    view = next;
    render();
    host.querySelector<HTMLElement>('[data-signal-focus="' + CSS.escape(focus) + '"]')?.focus();
  }

  // One same-page entry lets native Back leave the entire trace, regardless of depth.
  // The app keeps the diagram mounted across both page and model-tab changes.
  function ensureTraceEntry() {
    if (traceActive() && !history.state?.signalTrace) history.pushState({ signalTrace: true }, "");
  }

  function select(id: string) {
    if (!view.selected) origin = { id, left: scroll.scrollLeft, top: scroll.scrollTop };
    navigate({ selected: id }, id);
    ensureTraceEntry();
  }

  function leaveBranch() {
    if (view.branch) navigate({ selected: view.selected }, "branch:" + view.branch);
  }

  function restoreOverview() {
    view = {};
    render();
    if (origin) {
      scroll.scrollTo(origin.left, origin.top);
      nodes.get(origin.id)?.focus({ preventScroll: true });
      origin = undefined;
    }
  }

  function traceActive() {
    return location.hash === "#models" && view.selected && !host.closest("[hidden], [inert]") && !document.querySelector(":modal");
  }

  function wholeModel() {
    if (history.state?.signalTrace) history.back();
    else restoreOverview();
  }

  function draw() {
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const rects = new Map([...nodes].map(([id, node]) => [id, node.getBoundingClientRect()]));
    for (const [link, { path, terminal }] of connectors) {
      const from = rects.get(link.from);
      const to = rects.get(link.to);
      if (!from || !to) continue;
      const direction = from.left < to.left ? 1 : -1;
      const condition = link.role === "activation";
      const hasCondition = index.incoming.get(link.to)?.some(edge => edge.role === "activation");
      const fraction = condition ? .32 : hasCondition || direction === -1 ? .68 : .5;
      const startX = (direction === 1 ? from.right : from.left) - box.left;
      const endX = (direction === 1 ? to.left : to.right) - box.left - direction;
      const startY = from.top + from.height * (direction === 1 ? .5 : .68) - box.top;
      const endY = to.top + to.height * fraction - box.top;
      const bend = (endX - startX) * .45;
      path.setAttribute("d", `M ${startX} ${startY} C ${startX + bend} ${startY} ${endX - bend} ${endY} ${endX - 6 * direction} ${endY}`);
      terminal.setAttribute("d", condition
        ? `M ${endX - 8 * direction} ${endY} l ${4 * direction} -4 ${4 * direction} 4 ${-4 * direction} 4 z`
        : `M ${endX} ${endY} l ${-8 * direction} -4 v 8 z`);
    }
  }

  function caption(node: SignalNode) {
    if (node.kind === "mix") {
      if (snapshot.signalGraph.coverage.partialMixes.includes(node.id)) return "Some mix links unavailable";
      return [fields.get(node.id + ".key")?.value ?? "Mix", fields.get(node.id + ".operation")?.value]
        .filter(Boolean).join(" · ");
    }
    if (node.kind === "output") return fields.get(node.id + ".name")?.value.trim() ?? "";
    if (node.kind === "source") return "Saved source";
    const uses = index.outgoing.get(node.id) ?? [];
    if (uses.some(implicitStick)) return "Physical stick";
    const sources = uses.map(link => snapshot.physicalSources[link.field]);
    const kind = sources.find(source => source?.control)?.control?.kind;
    if (kind === "switch") return switchCaption(sources);
    return "Physical " + (kind ?? "control");
  }

  function build(trace?: ReturnType<typeof signalTrace>) {
    nodes.clear();
    connectors.clear();
    layer.replaceChildren();
    canvas.replaceChildren(layer);
    const lanes: SignalNode[][] = columns.map(() => []);
    for (const node of index.nodes.values()) {
      if (!trace || trace.nodes.has(node.id)) lanes[column(node)].push(node);
    }
    for (const lane of lanes) lane.sort((a, b) => compare(a.id, b.id));
    const mixOrder = new Map(lanes[1].map((node, i) => [node.id, i]));
    const firstUse = (node: SignalNode) => Math.min(...(index.outgoing.get(node.id) ?? [])
      .map(edge => 2 * (mixOrder.get(edge.to) ?? Infinity) + (edge.role === "activation" ? 0 : 1)));
    lanes[0].sort((a, b) => firstUse(a) - firstUse(b) || compare(a.id, b.id));
    const rows = Math.max(1, ...lanes.map(lane => lane.length));
    canvas.style.gridTemplateRows = "28px repeat(" + rows + ", minmax(75px, 1fr))";
    canvas.classList.toggle("signal-dense", rows > 6);
    const glyphs = { control: "adjust", mix: "layers", output: "signal", source: "file" } as const;
    for (const [laneIndex, lane] of lanes.entries()) {
      const heading = element("h3", columns[laneIndex], "signal-column");
      heading.style.gridColumn = String(laneIndex + 1);
      canvas.append(heading);
      for (const [rowIndex, node] of lane.entries()) {
        const control = button("", () => select(node.id), "signal-node");
        control.dataset.signalNode = node.id;
        control.dataset.signalFocus = node.id;
        control.dataset.tone = trace ? "path" : "overview";
        control.setAttribute("aria-pressed", String(node.id === view.selected));
        control.style.gridColumn = String(laneIndex + 1);
        control.style.gridRow = String(rowIndex + 2);
        control.title = labelOf(node.id);
        const mark = element("span", "", "signal-icon");
        mark.innerHTML = icon(glyphs[node.kind]);
        const label = element("span", "", "signal-node-text");
        label.append(element("strong", labelOf(node.id)));
        const subtitle = caption(node);
        if (subtitle) label.append(element("small", subtitle));
        const count = (index.incoming.get(node.id)?.length ?? 0) + (index.outgoing.get(node.id)?.length ?? 0);
        control.setAttribute("aria-description", count + (count === 1 ? " saved link. " : " saved links. ") +
          "Select to review relationships.");
        control.append(mark, label);
        canvas.append(control);
        nodes.set(node.id, control);
      }
    }
    for (const link of trace?.links ?? snapshot.signalGraph.links) {
      const group = shape("g");
      group.dataset.signalLink = link.field;
      group.dataset.tone = trace ? "path" : "overview";
      group.dataset.role = link.role;
      group.dataset.status = link.status;
      const path = shape("path");
      path.dataset.line = "";
      const terminal = shape("path");
      terminal.dataset.terminal = link.role === "activation" ? "diamond" : "arrow";
      group.append(path, terminal);
      layer.append(group);
      connectors.set(link, { group, path, terminal });
    }
    canvas.classList.toggle("signal-empty", !nodes.size);
    scroll.scrollTo(0, 0);
  }

  const labelOf = (id: string) => index.labels.get(id) ?? id;

  function nodeAction(id: string, label = labelOf(id)) {
    return button(label, () => select(id), "signal-detail-node");
  }

  function setting(parent: HTMLElement, path: string, label: string) {
    if (!fields.has(path)) return;
    const control = button("Setting ↗", current => {
      const position = [scroll.scrollLeft, scroll.scrollTop, detail.scrollTop] as const;
      inspect(path, () => {
        scroll.scrollTo(position[0], position[1]);
        detail.scrollTop = position[2];
        current.focus({ preventScroll: true });
      });
    });
    control.dataset.signalSetting = path;
    control.setAttribute("aria-label", "Open saved setting for " + label);
    control.title = path;
    parent.append(control);
  }

  function linksList(edges: SignalLink[], anchor: string) {
    const list = element("ul", "", "signal-relations");
    const order = { value: 0, activation: 1, destination: 2 };
    for (const edge of [...edges].sort((a, b) => order[a.role] - order[b.role])) {
      const item = element("li");
      const outgoing = edge.from === anchor;
      const id = outgoing ? edge.to : edge.from;
      const physical = snapshot.physicalSources[edge.field];
      const assignment = physical && physicalLabel(physical);
      const switchAssignment = outgoing && physical?.control?.kind === "switch" ? assignment : undefined;
      const label = outgoing ? labelOf(id) : assignment ?? labelOf(id);
      const role = implicitStick(edge) ? "Value input · From mix type" : roleLabel[edge.role];
      item.append(element("span", role, "signal-role"));
      const row = element("div", "", "signal-detail-row");
      const target = nodeAction(id, label);
      if (switchAssignment) target.append(element("small", switchAssignment));
      row.append(target);
      const settingLabel = switchAssignment ? switchAssignment + " → " + label : label;
      setting(row, edge.field, role.toLowerCase() + " · " + settingLabel);
      item.append(row);
      if (edge.status !== "resolved") {
        const message = (physical && physicalUncertainty(physical)) ??
          (edge.status === "missing" ? "Missing target" : "Unresolved target");
        const savedValue = !physical && fields.get(edge.field)?.value;
        item.append(element("p", savedValue ? message + " · Saved value " + savedValue : message, "signal-limit"));
      }
      list.append(item);
    }
    detail.append(list);
  }

  function renderDetails(view: View, links: Set<SignalLink>) {
    detail.replaceChildren();
    detail.scrollTop = 0;
    if (!view.selected) {
      detail.append(element("h2", nodes.size ? "Trace a connection" : "Signal flow"));
      detail.append(element("p", nodes.size
        ? "Select a control to follow its destinations, or select an output to see its contributors."
        : snapshot.signalGraph.coverage.declaredMixes === 0 ? "This model has no saved mixes." : "No decoded signal links are available."));
      return;
    }
    const node = index.nodes.get(view.branch ?? view.selected)!;
    detail.append(element("h2", labelOf(node.id)));
    const subtitle = caption(node);
    if (subtitle) detail.append(element("p", subtitle));
    if (node.kind === "output") {
      const writers = [...links].filter(edge => edge.to === node.id && edge.role === "destination");
      if (!writers.length) detail.append(element("p", "No decoded mixes write to this channel."));
      for (const writer of writers) {
        const heading = element("h3");
        heading.append(nodeAction(writer.from));
        detail.append(heading);
        linksList([writer], writer.from);
        linksList((index.incoming.get(writer.from) ?? []).filter(link => links.has(link)), writer.from);
      }
      return;
    }
    const uses = index.outgoing.get(node.id) ?? [];
    if (node.kind === "mix") {
      const incoming = index.incoming.get(node.id) ?? [];
      if (incoming.length) {
        detail.append(element("h3", "Inputs to this mix"));
        linksList(incoming, node.id);
      }
    } else {
      const branches = new Map<string, Set<string>>();
      for (const edge of links) {
        if (edge.role !== "destination") continue;
        const writers = branches.get(edge.to) ?? new Set();
        writers.add(labelOf(edge.from));
        branches.set(edge.to, writers);
      }
      if (branches.size) {
        detail.append(element("h3", "Destinations"));
        const list = element("ul", "", "signal-relations");
        for (const [id, writers] of branches) {
          const item = element("li");
          const row = element("div", "", "signal-detail-row");
          const route = nodeAction(id);
          route.append(element("small", [...writers].join(", ")));
          const branch = button("Focus branch", () =>
            navigate({ selected: view.selected, branch: id }, "exit"));
          branch.dataset.signalBranch = id;
          branch.dataset.signalFocus = "branch:" + id;
          branch.setAttribute("aria-label", "Focus branch to " + labelOf(id));
          row.append(route, branch);
          item.append(row);
          list.append(item);
        }
        detail.append(list);
      }
    }
    if (uses.length) {
      detail.append(element("h3", node.kind === "mix" ? "Destinations" : "Uses of " + node.label));
      linksList(uses, node.id);
    }
    if (!links.size) detail.append(element("p", "No decoded links to trace."));
    if (node.setting) {
      const row = element("div", "", "signal-record-setting");
      setting(row, node.setting, node.label);
      detail.append(row);
    }
  }

  function render() {
    const traced = view.selected ? signalTrace(index, view.selected, view.branch) : undefined;
    const links = traced?.links ?? new Set<SignalLink>();
    build(traced);
    host.dataset.view = view.branch ? "branch" : view.selected ? "trace" : "overview";
    overview.disabled = !view.selected;
    exit.hidden = !view.branch;
    if (view.selected && view.branch) status.textContent = "Focused branch · " + labelOf(view.selected) + " → " + labelOf(view.branch);
    else if (view.selected && index.nodes.get(view.selected)?.kind === "output") status.textContent = "Contributors to " + labelOf(view.selected);
    else if (view.selected && index.nodes.get(view.selected)?.kind !== "mix") {
      const count = new Set([...links].filter(link => link.role === "destination").map(link => link.to)).size;
      status.textContent = "From " + labelOf(view.selected) + " · " + count + (count === 1 ? " destination" : " destinations");
    } else status.textContent = view.selected ? "Trace · " + labelOf(view.selected) : "Decoded model";
    renderDetails(view, links);
    draw();
  }

  exit.dataset.signalFocus = "exit";
  exit.onclick = leaveBranch;
  overview.onclick = wholeModel;
  window.addEventListener("hashchange", ensureTraceEntry);
  window.addEventListener("popstate", () => {
    if (!history.state?.signalTrace && traceActive()) restoreOverview();
  });
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || !traceActive()) return;
    if (event.key === "BrowserBack" || (event.altKey && event.key === "ArrowLeft")) {
      event.preventDefault();
      if (!event.repeat) wholeModel();
    } else if (event.key === "Escape" && view.branch) {
      event.preventDefault();
      leaveBranch();
    }
  });
  document.addEventListener("mouseup", event => {
    if (event.button !== 3 || event.defaultPrevented || !traceActive()) return;
    event.preventDefault();
    wholeModel();
  });
  new ResizeObserver(draw).observe(canvas);

  return (doc: Snapshot) => {
    if (snapshot !== doc) {
      snapshot = doc;
      index = signalIndex(doc.signalGraph);
      fields = new Map(doc.settings.map(field => [field.path, field]));
      view = {};
      origin = undefined;
      render();
      const info = signalCoverage(doc.signalGraph);
      coverage.classList.toggle("signal-limit", info.incomplete);
      coverage.replaceChildren();
      if (info.details.length) {
        const details = element("details");
        details.append(element("summary", info.label), element("p", info.details.join(" ")));
        coverage.append(details);
      } else coverage.textContent = info.label;
    } else {
      draw();
      ensureTraceEntry();
    }
  };
}
