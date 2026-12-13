import { icon, required } from "../ui";
import type { Snapshot } from "./api";
import { button, drawGraph, element, listReferences, objectButton, type GraphActions, type GraphView } from "./dependency-graph";
import { dependencyIndex, type DependencyIndex, type Link, type ModelObject } from "./dependency-model";
import "./dependencies.css";

interface View extends GraphView {
  browser: boolean;
  panel: "details" | "coverage" | null;
  query: string;
  expandedWorkspace: boolean;
  scroll: Map<string, number>;
}

export function mountDependencies(host: HTMLElement, inspect: (path: string) => void) {
  host.innerHTML = `
    <div class="dep-tools">
      <button data-dep-browser aria-controls="dep-objects">${icon("layers")} Objects</button>
      <label>${icon("search")}<input type="search" placeholder="Find an object…" aria-label="Find an object by name, slot or path" aria-keyshortcuts="/" data-dep-search><kbd>/</kbd></label>
      <button data-dep-back aria-label="Back" title="Back">${icon("chevronLeft")}</button>
      <button data-dep-forward aria-label="Forward" title="Forward">${icon("chevronRight")}</button>
      <strong data-dep-current aria-live="polite"></strong>
      <div class="dep-switch" role="group" aria-label="Dependency view">
        <button data-dep-graph>Graph</button><button data-dep-list>List</button>
      </div>
      <button data-dep-panel aria-controls="dep-details">${icon("adjust")} Details</button>
      <button data-dep-expand>${icon("open")} <span>Expand</span></button>
    </div>
    <div class="dep-body">
      <aside id="dep-objects" aria-label="Object browser" hidden>
        <div class="dep-heading"><h3>All objects</h3><span role="status" class="dep-count"></span>
          <button data-dep-close-objects aria-label="Close object browser">${icon("close")}</button></div>
        <div class="dep-results"></div>
      </aside>
      <div data-dep-content></div>
      <aside id="dep-details" data-dep-details aria-label="Dependency details" hidden>
        <div class="dep-heading"><h3 tabindex="-1"></h3>
          <button data-dep-close-details aria-label="Close details">${icon("close")}</button></div>
        <div data-dep-info></div>
      </aside>
    </div>
    <div class="dep-foot">
      <span>→ Stored references only. Settings can be disabled and do not establish live behavior.</span>
      <button data-dep-unresolved></button>
      <button data-dep-coverage>Coverage limits</button>
    </div>`;

  for (const item of host.querySelectorAll("button")) item.className = "dep-tool";
  const get = (selector: string) => required<HTMLElement>(host, selector);
  const control = (key: string) => required<HTMLButtonElement>(host, `[data-dep-${key}]`);
  const search = required<HTMLInputElement>(host, "[data-dep-search]");
  const browser = get("#dep-objects");
  const results = get(".dep-results");
  const content = get("[data-dep-content]");
  const details = get("[data-dep-details]");
  const info = get("[data-dep-info]");
  const wide = window.matchMedia("(min-width: 1580px)");
  let revision: number | undefined;
  let model: DependencyIndex;
  let view: View;
  let rendered: View | undefined;
  let connections: ReturnType<typeof drawGraph> | undefined;
  const past: View[] = [];
  const future: View[] = [];

  function renderObjects() {
    if (!view.browser) return;
    const query = view.query.trim().toLowerCase();
    const exact = model.objects.get(query);
    const groups = document.createDocumentFragment();
    let matches = 0;
    for (const [name, nodes] of model.groups) {
      const found = nodes.filter(node => node.search.includes(query)
        || (query.includes(".") && node.settingPaths.some(path => path.includes(query))));
      if (!found.length) continue;
      matches += found.length;
      const group = element("details", "dep-group");
      group.open = !!query || ["Timers", "Logic switches", "Sensors", "Widgets"].includes(name)
        || found.some(node => node.path === view.path);
      const heading = element("summary", "", name);
      heading.append(element("span", "dep-count", String(found.length)));
      group.append(heading);
      for (const node of found) {
        const item = objectButton(node, select);
        item.dataset.depObject = node.path;
        if (node.path === view.path) item.setAttribute("aria-current", "true");
        // Enter and ArrowDown use the first result. A screen's path also matches its widgets.
        if (node === exact) heading.after(item);
        else group.append(item);
      }
      if (name === exact?.group) groups.prepend(group);
      else groups.append(group);
    }
    required(browser, "h3").textContent = query ? "Matching objects" : "All objects";
    required(browser, "[role=status]").textContent = String(matches);
    if (!matches) groups.append(element("p", "dep-empty", "No matching objects"));
    results.replaceChildren(groups);
    if (query) results.scrollTop = 0;
    else results.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
  }

  function showDetails(node: ModelObject) {
    info.scrollTop = 0;
    info.replaceChildren();
    const link = view.link;
    const heading = required(details, "h3");
    if (view.panel === "coverage") {
      heading.textContent = "Coverage limits";
      info.append(element("p", "", "Slots use the file’s numbering from 0. Output channels, screens and widget positions start at 1."));
      for (const message of model.coverage) info.append(element("p", "models-muted", message));
      return;
    }
    heading.textContent = link ? "Reference details" : "Object details";
    let setting = node.setting;
    if (link) {
      const source = objectButton(model.objects.get(link.from)!, select);
      const target = objectButton(model.objects.get(link.to)!, select);
      source.dataset.depFrom = link.from;
      target.dataset.depTo = link.to;
      info.append(element("span", "models-muted", "From"), source, element("span", "models-muted", "Setting"),
        element("strong", "dep-caption", link.caption), element("span", "models-muted", "Refers to"), target);
      setting = link.field;
    } else {
      info.append(element("strong", "dep-caption", node.name), element("span", "models-muted", node.context),
        element("p", "", `Used by · ${node.incoming.length}    Uses · ${node.outgoing.length}`));
      if (node.path.startsWith("logic_switches[")) {
        const operator = model.fields.get(node.path + ".key");
        if (operator) info.append(element("p", "", operator.value));
        // A literal comparison threshold has no object at the other end.
        for (let i = 0; ; i++) {
          const operand = model.fields.get(`${node.path}.values[${i}]`);
          if (!operand) break;
          if (!node.outgoing.some(link => link.field === operand.path)) {
            info.append(button("dep-settings", `Input ${i + 1} · ${operand.value}`, () => inspect(operand.path)));
          }
        }
      }
    }
    const status = link?.status ?? node.status;
    const description = status === "missing" ? "Confirmed missing · The target slot is outside the decoded collection."
      : status === "unresolved" ? "Unresolved · The decoder could not confirm the target. It may be supplied externally."
      : link ? "Resolved" : "";
    if (description) {
      const message = element("p", "dep-status", description);
      message.dataset.status = status;
      info.append(message);
    }
    if (setting) {
      const jump = button("dep-inspect", "Show in Model settings", () => inspect(setting));
      jump.dataset.depInspect = "";
      info.append(jump);
    }
    const technical = element("details", "dep-technical");
    technical.append(element("summary", "", "Technical details"));
    const paths = link ? [link.field, link.to] : [node.path];
    for (const path of paths) technical.append(element("code", "", path));
    info.append(technical);
  }

  function currentFocus() {
    return content.querySelector<HTMLElement>(`[data-dep-link="${view.link?.id}"]`)
      ?? content.querySelector<HTMLElement>("[data-dep-node][aria-current=true], [data-dep-scope]")
      ?? control("graph");
  }

  function renderContent() {
    // Save the old panes before replacing them. A fast click can navigate
    // away before the WebView delivers its next scroll event.
    for (const pane of content.querySelectorAll<HTMLElement>("[data-dep-scroll]")) {
      if (pane.clientHeight) rendered?.scroll.set(pane.dataset.depScroll!, pane.scrollTop);
    }
    rendered = view;
    connections?.disconnect();
    connections = undefined;
    content.replaceChildren();
    if (!model.objects.size) content.append(element("p", "dep-empty", "No decoded objects"));
    else if (view.mode === "list") listReferences(content, model, view, actions);
    else connections = drawGraph(content, model, view, actions);
    for (const pane of content.querySelectorAll<HTMLElement>("[data-dep-scroll]")) {
      pane.scrollTop = view.scroll.get(pane.dataset.depScroll!) ?? 0;
    }
    if (view.link && !content.querySelector(`[data-dep-link="${view.link.id}"]`)) {
      view.link = undefined;
      if (view.panel === "details") showDetails(model.objects.get(view.path)!);
    }
  }

  function syncPanels() {
    browser.hidden = !view.browser;
    details.hidden = !view.panel;
    control("browser").setAttribute("aria-expanded", String(view.browser));
    control("panel").setAttribute("aria-expanded", String(!!view.panel));
  }

  function syncWorkspace() {
    const expanded = view.expandedWorkspace;
    host.classList.toggle("dep-expanded", expanded);
    control("expand").setAttribute("aria-pressed", String(expanded));
    required(control("expand"), "span").textContent = expanded ? "Restore" : "Expand";
    control("expand").title = expanded ? "Restore workspace (Esc)" : "Expand workspace";
  }

  function render() {
    const node = model.objects.get(view.path);
    syncWorkspace();
    syncPanels();
    control("back").disabled = !past.length;
    control("forward").disabled = !future.length;
    get("[data-dep-current]").textContent = node?.name ?? "No decoded objects";
    get("[data-dep-current]").title = node ? `${node.name} · ${node.context}` : "";
    search.value = view.query;
    control("graph").setAttribute("aria-pressed", String(view.mode === "graph"));
    control("list").setAttribute("aria-pressed", String(view.mode === "list"));
    const unresolved = control("unresolved");
    unresolved.textContent = `${model.unresolved.length} unresolved in model`;
    unresolved.disabled = !model.unresolved.length;
    renderObjects();
    if (!details.hidden && node) showDetails(node);
    renderContent();
  }

  function select(node: ModelObject) {
    if (view.path !== node.path || view.mode === "list") {
      past.push(view);
      future.length = 0;
      view = { ...view, path: node.path, expanded: new Set(), collapsed: new Set(), scroll: new Map(), mode: "graph", scope: "selected",
        link: undefined, browser: wide.matches && view.browser, panel: view.panel ? "details" : null, query: "" };
    } else {
      view.panel = "details";
      view.link = undefined;
      if (!wide.matches) view.browser = false;
    }
    render();
    currentFocus().focus();
  }

  function travel(from: View[], to: View[]) {
    const next = from.pop();
    if (!next) return;
    to.push(view);
    view = next;
    if (!wide.matches && view.panel) view.browser = false;
    render();
    currentFocus().focus();
  }

  function openDetails(panel: View["panel"], link?: Link) {
    view.panel = panel;
    view.link = link;
    if (panel && !wide.matches) view.browser = false;
    syncPanels();
    for (const field of content.querySelectorAll<HTMLElement>("[data-dep-link]")) {
      const selected = Number(field.dataset.depLink) === link?.id;
      field.setAttribute("aria-pressed", String(selected));
      field.closest("tr")?.classList.toggle("dep-current", selected);
    }
    if (panel) {
      showDetails(model.objects.get(view.path)!);
      required<HTMLElement>(details, "h3").focus();
    }
    connections?.draw();
  }

  function toggleBrowser(open: boolean) {
    view.browser = open;
    if (open && !wide.matches) view.panel = null;
    syncPanels();
    if (open) renderObjects();
  }

  const actions: GraphActions = {
    select,
    inspect,
    reference: link => openDetails("details", link),
    toggle(key) {
      if (!view.expanded.delete(key)) view.expanded.add(key);
      renderContent();
      required<HTMLElement>(host, `[data-dep-toggle="${key}"]`).focus();
    },
    collapse(direction) {
      if (!view.collapsed.delete(direction)) view.collapsed.add(direction);
      renderContent();
      required<HTMLElement>(host, `[data-dep-direction="${direction}"]`).focus();
    },
    scope(scope) {
      view.scope = scope;
      renderContent();
      required<HTMLElement>(host, "[data-dep-scope]").focus();
    },
  };

  function switchView(mode: View["mode"], scope: View["scope"] = "selected") {
    view.mode = mode;
    view.scope = scope;
    control("graph").setAttribute("aria-pressed", String(mode === "graph"));
    control("list").setAttribute("aria-pressed", String(mode === "list"));
    renderContent();
    control(mode).focus();
  }

  control("browser").onclick = () => {
    toggleBrowser(!view.browser);
    if (view.browser) search.focus();
  };
  control("close-objects").onclick = () => { toggleBrowser(false); control("browser").focus(); };
  control("panel").onclick = () => openDetails(view.panel ? null : "details", view.link);
  control("close-details").onclick = () => {
    const previous = currentFocus();
    openDetails(null);
    previous.focus();
  };
  control("expand").onclick = () => {
    view.expandedWorkspace = !view.expandedWorkspace;
    syncWorkspace();
    control("expand").focus();
  };
  control("back").onclick = () => travel(past, future);
  control("forward").onclick = () => travel(future, past);
  control("coverage").onclick = () => openDetails("coverage");
  control("unresolved").onclick = () => switchView("list", "unresolved");
  control("graph").onclick = () => switchView("graph");
  control("list").onclick = () => switchView("list");
  get(".dep-switch").onkeydown = event => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      switchView(event.key === "ArrowLeft" ? "graph" : "list");
    }
  };
  search.oninput = () => {
    view.query = search.value;
    toggleBrowser(true);
  };
  search.onkeydown = event => {
    if (event.key === "Enter" || event.key === "ArrowDown") {
      event.preventDefault();
      toggleBrowser(true);
      const first = results.querySelector<HTMLButtonElement>("details[open] button");
      if (event.key === "Enter") first?.click();
      else first?.focus();
    }
  };
  document.addEventListener("keydown", event => {
    if (host.closest("[hidden]") || document.querySelector(":modal") || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return;
    if (event.key === "/" && document.activeElement !== search) {
      event.preventDefault();
      toggleBrowser(true);
      search.select();
    } else if (event.key === "Escape") {
      if (view.browser && document.activeElement === search && search.value) return;
      if (view.expandedWorkspace) control("expand").click();
      else if (view.panel) control("close-details").click();
      else if (view.browser) control("close-objects").click();
    }
  });
  wide.onchange = () => {
    if (!view) return;
    view.browser = wide.matches;
    if (wide.matches && !view.panel) view.panel = "details";
    if (!wide.matches && !view.link) view.panel = null;
    if (!host.hidden) render();
  };

  return (doc: Snapshot, start?: string) => {
    if (doc.revision !== revision) {
      revision = doc.revision;
      model = dependencyIndex(doc);
      past.length = future.length = 0;
      view = { path: model.initial ?? "", expanded: new Set(), collapsed: new Set(), scroll: new Map(), mode: "graph", scope: "selected",
        browser: wide.matches, query: "", panel: wide.matches ? "details" : null, expandedWorkspace: false };
    }
    if (start && model.objects.has(start) && (start !== view.path || view.mode !== "graph")) {
      select(model.objects.get(start)!);
      return;
    }
    render();
    if (start) currentFocus().focus();
  };
}
