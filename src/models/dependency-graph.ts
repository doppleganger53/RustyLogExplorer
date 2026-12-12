import { icon } from "../ui";
import { branches, type DependencyIndex, type Direction, type Link, type ModelObject } from "./dependency-model";

export interface GraphView {
  path: string;
  link?: Link;
  expanded: Set<string>;
  collapsed: Set<Direction>;
  mode: "graph" | "list";
  scope: "selected" | "all" | "unresolved";
}

export interface GraphActions {
  select: (node: ModelObject) => void;
  reference: (link: Link) => void;
  inspect: (path: string) => void;
  toggle: (key: string) => void;
  collapse: (direction: Direction) => void;
  scope: (scope: GraphView["scope"]) => void;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function button(className: string, label: string, onClick: () => void) {
  const result = element("button", className, label);
  result.type = "button";
  result.onclick = onClick;
  return result;
}

export function objectButton(node: ModelObject, select: GraphActions["select"]) {
  const item = button("dep-object", "", () => select(node));
  item.title = node.path;
  item.dataset.status = node.status;
  item.dataset.kind = node.group;
  const mark = element("span", "dep-icon");
  const glyphs = { Timers: "stopwatch", Widgets: "layers", Sensors: "signal", "Logic switches": "activity",
    Outputs: "radio", "Flight modes": "plane", Variables: "adjust" } as const;
  mark.innerHTML = icon(glyphs[node.group as keyof typeof glyphs] ?? "file");
  const label = element("span", "dep-label");
  label.append(element("strong", "", node.name), element("span", "", node.context));
  item.append(mark, label);
  return item;
}

function linkButton(link: Link, view: GraphView, actions: GraphActions) {
  const field = button("dep-link", link.caption, () => actions.reference(link));
  field.dataset.depField = link.field;
  field.dataset.depLink = String(link.id);
  field.dataset.status = link.status;
  field.title = link.field;
  field.setAttribute("aria-pressed", String(view.link === link));
  return field;
}

export function listReferences(host: HTMLElement, model: DependencyIndex, view: GraphView, actions: GraphActions) {
  const scope = element("select", "dep-scope");
  scope.dataset.depScope = "";
  scope.setAttribute("aria-label", "References to show");
  scope.append(new Option("Selected object", "selected"), new Option("All model references", "all"),
    new Option("Unresolved references", "unresolved"));
  scope.value = view.scope;
  scope.onchange = () => actions.scope(scope.value as GraphView["scope"]);
  const edges = view.scope === "unresolved" ? model.unresolved : view.scope === "all" ? model.edges
    : model.edges.filter(edge => edge.from === view.path || edge.to === view.path);
  const tools = element("div", "dep-list-tools");
  tools.append(scope, element("span", "models-muted", `${edges.length} ${edges.length === 1 ? "reference" : "references"}`));
  const scroll = element("div", "dep-table");
  scroll.dataset.depScroll = view.scope;
  if (!edges.length) scroll.append(element("p", "dep-empty", "No decoded references"));
  else {
    const table = element("table", "");
    table.setAttribute("aria-label", "Stored references");
    table.innerHTML = "<thead><tr><th>From</th><th>Setting →</th><th>Refers to</th><th>Status</th></tr></thead>";
    const body = table.createTBody();
    for (const link of edges) {
      const row = body.insertRow();
      row.classList.toggle("dep-current", view.link === link);
      row.insertCell().append(objectButton(model.objects.get(link.from)!, actions.select));
      row.insertCell().append(linkButton(link, view, actions));
      row.insertCell().append(objectButton(model.objects.get(link.to)!, actions.select));
      const status = row.insertCell();
      status.dataset.status = link.status;
      status.textContent = link.status === "missing" ? "Confirmed missing" : link.status === "resolved" ? "Resolved" : "Unresolved";
    }
    scroll.append(table);
  }
  host.append(tools, scroll);
}

interface Connector {
  from: HTMLElement;
  to: HTMLElement;
  field: HTMLElement;
}

// The labels and cards participate in normal layout. Re-measure after panel
// changes, text wrapping, DPI changes and scrolling instead of scaling text.
function connect(canvas: HTMLElement, connectors: Connector[]) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("dep-lines");
  canvas.prepend(svg);
  const draw = () => {
    const area = canvas.getBoundingClientRect();
    if (!area.width) return;
    const viewport = canvas.querySelector(".dep-branch")?.getBoundingClientRect() ?? area;
    svg.style.clipPath = `inset(${viewport.top - area.top}px 0 0)`;
    const paths = document.createDocumentFragment();
    for (const { from, to, field } of connectors) {
      const left = from.getBoundingClientRect();
      const right = to.getBoundingClientRect();
      const label = field.getBoundingClientRect();
      // Compact nested rows use inline arrows. Only draw horizontal branches
      // when the reference label actually lies between both cards.
      if (label.left < left.right || label.right > right.left || label.bottom < viewport.top || label.top > viewport.bottom) continue;
      const x1 = left.right - area.left;
      const x2 = right.left - area.left;
      const y1 = left.top + left.height / 2 - area.top;
      const y2 = right.top + right.height / 2 - area.top;
      const x = label.left + label.width / 2 - area.left;
      const y = label.top + label.height / 2 - area.top;
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", `M${x1} ${y1} C${(x1 + x) / 2} ${y1} ${(x1 + x) / 2} ${y} ${x} ${y} ` +
        `C${(x + x2) / 2} ${y} ${(x + x2) / 2} ${y2} ${x2} ${y2}`);
      const arrow = document.createElementNS(ns, "path");
      arrow.setAttribute("d", `M${x2 - 7} ${y2 - 3.5} l7 3.5 -7 3.5 Z`);
      const group = document.createElementNS(ns, "g");
      group.dataset.status = field.dataset.status;
      if (field.getAttribute("aria-pressed") === "true") group.classList.add("dep-active");
      group.append(path, arrow);
      paths.append(group);
    }
    svg.replaceChildren(paths);
  };
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);
  for (const side of canvas.querySelectorAll(".dep-level")) observer.observe(side);
  canvas.addEventListener("scroll", draw, true);
  return { draw, disconnect: () => observer.disconnect() };
}

export function drawGraph(host: HTMLElement, model: DependencyIndex, view: GraphView, actions: GraphActions) {
  const selected = model.objects.get(view.path)!;
  const canvas = element("div", "dep-canvas");
  const connectors: Connector[] = [];

  function card(node: ModelObject, current: boolean, cycle: boolean) {
    const box = element("div", current ? "dep-card dep-center" : "dep-card");
    box.dataset.status = node.status;
    const item = objectButton(node, actions.select);
    item.dataset.depNode = node.path;
    if (cycle) {
      item.prepend(element("span", "dep-cycle", "↩ Back to"));
      item.dataset.depCycle = "";
    }
    if (current) item.setAttribute("aria-current", "true");
    box.append(item);
    return box;
  }

  function level(parent: HTMLElement, direction: Direction, ancestors: string[], key: string): HTMLElement {
    const node = model.objects.get(ancestors.at(-1)!)!;
    const rows = element("div", "dep-level");
    const adjacent = branches(node, direction);
    if (!adjacent.length) rows.append(element("p", "dep-empty", "No decoded references"));
    const more = key + "/more";
    const limit = 3;
    const all = view.expanded.has(more);
    for (const [path, links] of all ? adjacent : adjacent.slice(0, limit)) {
      const target = model.objects.get(path)!;
      const cycle = ancestors.includes(path);
      const relation = element("div", "dep-relation");
      const box = card(target, false, cycle);
      const fields = element("div", "dep-fields");
      for (const link of links) {
        const field = linkButton(link, view, actions);
        fields.append(field);
        connectors.push(direction === "outgoing" ? { from: parent, to: box, field } : { from: box, to: parent, field });
      }
      relation.append(fields, box);
      const count = target[direction].length;
      if (!cycle && count) {
        const childKey = key + "/" + path;
        const expanded = view.expanded.has(childKey);
        const toggle = button("dep-toggle", expanded ? "−" : "+" + count, () => actions.toggle(childKey));
        toggle.dataset.depToggle = childKey;
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.title = `${expanded ? "Collapse" : "Expand"} ${count} ${direction === "incoming" ? "uses of" : "references from"} ${target.name}`;
        toggle.setAttribute("aria-label", toggle.title);
        box.append(toggle);
        if (expanded) relation.append(level(box, direction, [...ancestors, path], childKey));
      }
      rows.append(relation);
    }
    if (adjacent.length > limit) {
      const toggle = button("dep-more", all ? "Show fewer" : `Show ${adjacent.length - limit} more objects`, () => actions.toggle(more));
      toggle.dataset.depToggle = more;
      toggle.setAttribute("aria-expanded", String(all));
      rows.append(toggle);
    }
    return rows;
  }

  const center = card(selected, true, false);
  if (selected.setting) {
    const inspect = button("dep-settings", "View settings ↗", () => actions.inspect(selected.setting!));
    inspect.dataset.depSettings = "";
    center.append(inspect);
  }
  const directions = ["incoming", "outgoing"] as const;
  for (const direction of directions) {
    const side = element("div", "dep-side dep-" + direction);
    const collapsed = view.collapsed.has(direction);
    const label = direction === "incoming" ? "Used by" : "Uses";
    const toggle = button("dep-direction", label, () => actions.collapse(direction));
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.dataset.depDirection = direction;
    toggle.append(element("span", "dep-count", String(selected[direction].length)));
    side.append(toggle);
    if (!collapsed) {
      const scroll = element("div", "dep-branch");
      scroll.dataset.depScroll = direction;
      scroll.append(level(center, direction, [selected.path], direction));
      side.append(scroll);
    }
    canvas.append(side);
  }
  const middle = element("div", "dep-middle");
  const dock = element("div", "dep-dock");
  dock.append(center);
  middle.append(element("h3", "", "Selected object"), dock);
  canvas.append(middle);
  host.append(canvas);
  return connect(canvas, connectors);
}
