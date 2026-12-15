import { boxHeight, boxWidth, diagramLayout, type Box } from "./diagram-layout";
import type { DiagramView } from "./explorer";
import { roleLabel, type SignalLink, type SignalRole } from "./signal-model";
import "./diagram.css";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, name: string, text?: string) {
  const node = document.createElement(tag);
  if (name) node.className = name;
  if (text) node.textContent = text;
  return node;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

function control(label: string, title: string, action: () => void) {
  const button = element("button", "", label);
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.onclick = action;
  return button;
}

function adjacent(box: Box, boxes: Box[], key: string) {
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const direction = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
  const candidates = boxes.filter(n => horizontal ? direction * (n.x - box.x) > 0
    : n.x === box.x && direction * (n.y - box.y) > 0);
  const priority = (n: Box) => Math.abs(n.x - box.x) * 10000 + Math.abs(n.y - box.y);
  return candidates.sort((a, b) => priority(a) - priority(b))[0];
}

let nextMarker = 0;

export function renderDiagram(host: HTMLElement, view: DiagramView) {
  if (!view.nodes.length) {
    host.replaceChildren(element("p", "models-muted", "No decoded objects in this view."));
    return;
  }
  const { state } = view;
  const { boxes, routes, width, height } = diagramLayout(view);
  const root = element("div", "signal-diagram");
  const toolbar = element("div", "diagram-bar");
  const scale = element("span", "diagram-scale");
  const pane = element("div", "diagram-pane");
  pane.tabIndex = 0;
  pane.setAttribute("role", "region");
  pane.setAttribute("aria-label", "Signal diagram. Arrow keys move between objects. Ctrl or Shift selects endpoints.");
  const frame = element("div", "diagram-frame");
  const scene = element("div", "diagram-scene");
  scene.style.width = width + "px";
  scene.style.height = height + "px";
  const lines = svg("svg", { width, height, "aria-hidden": "true" });
  const map = svg("svg", { viewBox: `0 0 ${width || 1} ${height || 1}`, preserveAspectRatio: "none",
    class: "diagram-map", role: "img", "aria-label": "Diagram minimap" });
  const windowRect = svg("rect", { class: "diagram-window" });
  scene.append(lines);
  frame.append(scene);
  pane.append(frame);
  root.append(toolbar, pane);
  host.replaceChildren(root);

  const marker = svg("marker", { id: "diagram-arrow-" + nextMarker++, markerWidth: 7, markerHeight: 8,
    refX: 6, refY: 4, markerUnits: "userSpaceOnUse", orient: "auto" });
  marker.append(svg("polygon", { points: "0 0,7 4,0 8", fill: "#cedfe6" }));
  lines.append(marker);
  const descriptions = new Map(view.nodes.map(node => [node.id, [] as string[]]));
  const wires = routes.map(({ path, link }) => {
    const route = svg("path", { d: path, "marker-end": "url(#" + marker.id + ")", "data-signal-link": link.field, "data-role": link.role,
      "data-status": link.status });
    const title = svg("title", {});
    title.textContent = view.describe(link);
    descriptions.get(link.from)?.push(title.textContent);
    if (link.from !== link.to) descriptions.get(link.to)?.push(title.textContent);
    route.append(title);
    lines.append(route);
    return { route, link };
  });
  const cards = new Map<Box, HTMLButtonElement>();
  const marks = new Map<Box, SVGRectElement>();
  const status = element("span", "diagram-status");
  const instructions = "Ctrl or Shift + click or Enter to pair";
  function highlight(box?: Box) {
    const nodes = new Set<string>(), links = new Set<SignalLink>();
    if (box) for (const node of box.members) {
      const trace = view.preview(node.id);
      nodes.add(node.id);
      trace.nodes.forEach(id => nodes.add(id));
      trace.links.forEach(link => links.add(link));
    }
    root.classList.toggle("is-previewing", !!box);
    for (const [item, card] of cards) {
      const active = item.members.some(node => nodes.has(node.id));
      card.classList.toggle("on-path", active);
      marks.get(item)!.classList.toggle("on-path", active);
    }
    for (const { route, link } of wires) route.classList.toggle("on-path", links.has(link));
    status.textContent = box ? cards.get(box)!.title : instructions;
    status.title = status.textContent;
  }

  function toggleGroup(id: string) {
    const changed = view.overview ? state.expanded : state.collapsed;
    if (!changed.delete(id)) changed.add(id);
    state.focus = id;
    renderDiagram(host, view);
    host.querySelector<HTMLButtonElement>(".diagram-card[tabindex='0']")?.focus();
  }

  const current = boxes.find(box => box.members.some(n => n.id === state.focus))
    ?? boxes.find(box => box.members.some(n => n.id === view.selected)) ?? boxes[0];
  for (const box of boxes) {
    const { id, members, group, x, y } = box;
    const node = members[0];
    const folded = members.length > 1;
    const reset = node.kind === "sensor" && group;
    const title = folded ? members.length + (reset ? " reset-only sensors" : " logical switches") : node.label;
    const caption = folded ? "Expand group · " + members.map(n => n.label).join(" · ") : view.caption(node);
    const card = element("button", "diagram-card");
    card.type = "button";
    card.style.cssText = `left:${x}px;top:${y}px;width:${boxWidth}px;height:${boxHeight}px`;
    card.dataset.signalNode = id;
    card.dataset.kind = node.kind;
    const icon = view.icon(node);
    card.style.setProperty("--tone", icon.style.getPropertyValue("--tone"));
    card.title = [title, icon.title, caption].filter(Boolean).join(" · ");
    card.setAttribute("aria-label", card.title);
    const uses = members.flatMap(n => descriptions.get(n.id) ?? []);
    if (uses.length) card.setAttribute("aria-description", uses.join(". "));
    card.tabIndex = current === box ? 0 : -1;
    card.append(icon, element("strong", "", title));
    if (folded) card.setAttribute("aria-expanded", "false");
    if (members.some(n => view.selected === n.id)) card.setAttribute("aria-current", "true");
    const paired = members.some(n => view.paired.includes(n.id));
    if (paired) card.setAttribute("aria-pressed", "true");
    card.onmouseenter = () => highlight(box);
    card.onmouseleave = () => highlight(boxes.find(item => cards.get(item) === document.activeElement));
    card.onfocus = () => {
      for (const button of cards.values()) button.tabIndex = button === card ? 0 : -1;
      state.focus = id;
      highlight(box);
    };
    card.onblur = () => highlight();
    card.onclick = event => folded ? toggleGroup(id) : view.select(id, event.ctrlKey || event.shiftKey);
    card.onkeydown = event => {
      if (event.altKey || event.metaKey) return;
      if (event.key.startsWith("Arrow")) {
        event.preventDefault();
        const next = adjacent(box, boxes, event.key);
        if (next) cards.get(next)!.focus();
      } else if ((event.ctrlKey || event.shiftKey) && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        if (!event.repeat && !folded) view.select(id, true);
      }
    };
    cards.set(box, card);
    scene.append(card);
    if (!folded && group === id) {
      const close = control("−", reset ? "Collapse reset-only sensors" : "Collapse logical chain at " + title, () => toggleGroup(id));
      close.className = "diagram-fold";
      close.style.cssText = `left:${x + boxWidth - 28}px;top:${y + (boxHeight - 24) / 2}px;width:24px;height:24px`;
      card.classList.add("has-fold");
      scene.append(close);
    }
    const mark = svg("rect", { x, y, width: boxWidth, height: boxHeight });
    marks.set(box, mark);
    map.append(mark);
  }
  map.append(windowRect);

  let zoom = 1;
  function remember() {
    if (!root.isConnected) return;
    state.left = pane.scrollLeft;
    state.top = pane.scrollTop;
    windowRect.setAttribute("x", String(state.left / zoom));
    windowRect.setAttribute("y", String(state.top / zoom));
    windowRect.setAttribute("width", String(Math.min(width, pane.clientWidth / zoom)));
    windowRect.setAttribute("height", String(Math.min(height, pane.clientHeight / zoom)));
  }
  function resize(value: number, reset = false) {
    const ratio = value / zoom;
    const x = (pane.scrollLeft + pane.clientWidth / 2) * ratio - pane.clientWidth / 2;
    const y = (pane.scrollTop + pane.clientHeight / 2) * ratio - pane.clientHeight / 2;
    state.zoom = zoom = value;
    scale.textContent = Math.round(zoom * 100) + "%";
    scene.style.transform = `scale(${zoom})`;
    frame.style.width = width * zoom + "px";
    frame.style.height = height * zoom + "px";
    pane.scrollTo(reset ? 0 : x, reset ? 0 : y);
    remember();
  }
  const fitWidth = () => (pane.clientWidth - 2) / width;
  const fitAll = () => Math.min(fitWidth(), (pane.clientHeight - 2) / height, 2);
  toolbar.append(control("−", "Zoom out", () => resize(Math.max(Math.min(fitAll(), zoom), zoom / 1.25))), scale,
    control("+", "Zoom in", () => resize(Math.min(2.5, zoom * 1.25))),
    control("Fit width", "Fit width", () => resize(Math.min(2, fitWidth()), true)),
    control("Fit all", "Fit all", () => resize(fitAll(), true)), map, status);
  status.textContent = instructions;
  if (view.overview && !view.area) {
    const label = element("label", "diagram-order", "Order by");
    const select = element("select", "");
    const choices = ["mixes", "inputs", "channels"] as const;
    for (const key of choices) select.add(new Option(key[0].toUpperCase() + key.slice(1), key));
    select.value = state.order ?? "mixes";
    select.onchange = () => {
      state.order = choices[select.selectedIndex];
      state.left = state.top = 0;
      renderDiagram(host, view);
      host.querySelector<HTMLSelectElement>(".diagram-order select")?.focus();
    };
    label.append(select);
    toolbar.append(label);
  }

  const hidden = state.hiddenLines ??= new Set();
  function reflow(focusRole?: string) {
    // Keep a surviving object near the viewport center in the same place.
    const bounds = pane.getBoundingClientRect();
    const anchors = [...cards.values()].map(card => {
      const r = card.getBoundingClientRect();
      const x = r.left + r.width / 2 - bounds.left, y = r.top + r.height / 2 - bounds.top;
      return { id: card.dataset.signalNode!, x, y, distance: Math.hypot(x - bounds.width / 2, y - bounds.height / 2) };
    }).filter(a => a.x >= 0 && a.x <= bounds.width && a.y >= 0 && a.y <= bounds.height)
      .sort((a, b) => a.distance - b.distance);
    renderDiagram(host, view);
    const next = host.querySelector<HTMLElement>(".diagram-pane")!;
    for (const anchor of anchors) {
      const card = next.querySelector<HTMLElement>('[data-signal-node="' + CSS.escape(anchor.id) + '"]');
      if (!card) continue;
      const r = card.getBoundingClientRect(), p = next.getBoundingClientRect();
      next.scrollBy(r.left + r.width / 2 - p.left - anchor.x, r.top + r.height / 2 - p.top - anchor.y);
      break;
    }
    host.querySelector<HTMLButtonElement>('.diagram-legend [data-role="' + (focusRole ?? "value") + '"]')
      ?.focus({ preventScroll: true });
  }
  const legend = element("div", "diagram-legend");
  function lineToggle(role: SignalRole | "unknown", title: string) {
    const item = control(title, title, () => {
      if (!hidden.delete(role)) hidden.add(role);
      reflow(role);
    });
    item.dataset.role = role;
    if (role === "unknown") item.className = "diagram-unknown";
    item.setAttribute("aria-pressed", String(!hidden.has(role)));
    legend.append(item);
  }
  for (const role of Object.keys(roleLabel) as SignalRole[]) lineToggle(role, roleLabel[role]);
  if (view.links.some(link => link.status !== "resolved")) lineToggle("unknown", "Missing or unresolved");
  const showAll = control("Show all", "Show all connectors", () => {
    hidden.clear();
    reflow();
  });
  showAll.disabled = !hidden.size;
  legend.append(showAll);
  root.append(legend);

  if (!boxes.length) {
    // Leave the inspector, filters and saved viewport intact for recovery.
    pane.replaceChildren(element("p", "models-muted", "No visible connections"));
    pane.classList.add("diagram-empty");
    toolbar.replaceChildren();
    return;
  }

  pane.onscroll = remember;
  pane.onpointerdown = event => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    const x = event.clientX + pane.scrollLeft, y = event.clientY + pane.scrollTop;
    pane.setPointerCapture(event.pointerId);
    pane.onpointermove = move => pane.scrollTo(x - move.clientX, y - move.clientY);
    pane.onlostpointercapture = () => { pane.onpointermove = null; };
  };
  map.onpointerdown = event => {
    const rect = map.getBoundingClientRect();
    function center(move: PointerEvent) {
      pane.scrollTo((move.clientX - rect.left) / rect.width * width * zoom - pane.clientWidth / 2,
        (move.clientY - rect.top) / rect.height * height * zoom - pane.clientHeight / 2);
    }
    center(event);
    map.setPointerCapture(event.pointerId);
    map.onpointermove = center;
    map.onlostpointercapture = () => { map.onpointermove = null; };
  };
  function initialize() {
    if (!root.isConnected || !pane.clientWidth || !pane.clientHeight) return;
    const { left, top } = state;
    resize(state.zoom ?? Math.min(1, Math.max(view.selected ? .75 : .8, fitAll())), true);
    if (left !== undefined || top !== undefined) pane.scrollTo(left ?? 0, top ?? 0);
    else if (view.selected) pane.scrollTo((current.x + boxWidth / 2) * zoom - pane.clientWidth / 2,
      (current.y + boxHeight / 2) * zoom - pane.clientHeight / 2);
    remember();
  }
  if (pane.clientWidth && pane.clientHeight) initialize();
  else requestAnimationFrame(initialize);
}
