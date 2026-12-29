import { invoke, isTauri } from "@tauri-apps/api/core";
import { describeError, icon, required } from "../ui";
import { renderSignal } from "./signal";
import { signalLabel } from "./signal-model";
import { mountNavigation, tabs, type Page, type Visit } from "./navigation";
import { newTrace, type ExplorerNav } from "./explorer";
import { renderSummary, renderList, renderSearch } from "./overview";
import { renderDetails } from "./details";
import { renderAvailability } from "./availability";
import { renderDiagnostics } from "./diagnostics";
import { pickModel, sourceName, type ModelSource, type Snapshot } from "./api";
import { mountDiscovery } from "./discovery";
import { mountModelLibrary } from "./library";
import { mountFleetDiagnostics } from "./fleet-diagnostics";
import { mountModelStandards } from "./standards";
import { mountInspector, showHealth } from "./inspector";
import { mountDependencies } from "./dependencies";
import { mountSensors } from "./sensors";
import { decoderStopSummary, telemetrySummary } from "./rows";
import "./models.css";

export interface ModelsBridge {
  telemetryAircraft?: () => string[];
  openFlightLogs?: (aircraft: string) => void;
  openTrends?: (aircraft: string) => void;
}

export function mountModels(host: HTMLElement, bridge: ModelsBridge = {}): void {
  host.innerHTML = `
    <div class="models-heading models-tools">
      <h1>Model Explorer</h1>
      <input data-model-search type="search" placeholder="Search model…" aria-label="Search model" hidden>
      <select data-model-mode aria-label="Flight mode" hidden></select>
      <button class="primary-button" data-model-open>${icon("folder")} Open model</button>
      <button data-model-compare disabled>Compare backup</button>
      <button data-model-clear hidden>Clear comparison</button>
    </div>
    <div data-model-summary></div>
    <details data-model-warnings hidden><summary></summary><div></div></details>
    <p data-model-error role="alert" class="models-error"></p>
    <p role="status" data-model-progress class="models-muted"></p>
    <div class="models-tools models-tabs" aria-label="Model tools">
      ${Object.entries(tabs).map(([id, title]) => `<button data-model-tab="${id}">${title}</button>`).join("")}
    </div>
    <div data-model-navigation hidden>
      <button data-model-back type="button">← Back</button>
      <nav data-model-crumbs aria-label="Model investigation"></nav>
      <button data-model-return-fleet type="button" hidden style="margin-left:auto"></button>
    </div>
    <div class="model-work">
      <section data-model-library hidden></section>
      <section data-model-fleet-diag hidden></section>
      <section data-model-standards hidden></section>
      <section data-model-browser hidden></section>
      <section data-model-intro>
        <h2>Inspect an ETHOS model</h2>
        <p>Open a .bin file or choose a model inside a ZIP. Compare two versions, follow references and review telemetry sensors.</p>
        <p>Choose <strong>Find models</strong> to search for an S.Port ID or trace a model through dated backups.</p>
        <p class="models-muted">X20 Pro AW, X20RS and X20S · Coverage varies by format. Sensor edits are limited to eligible X20 Pro AW 0.1.37 files and always save to a new copy.</p>
      </section>
      <section data-model-inspector hidden></section>
      <section data-model-health hidden></section>
      <section data-model-dependencies hidden></section>
      <section data-model-signal aria-label="Signal flow" hidden></section>
      <section data-model-sensors hidden></section>
      <section data-model-find-panel hidden></section>
    </div>
    <dialog data-archive>
      <form method="dialog">
        <h2>Choose a model from the archive</h2>
        <p></p>
        <select data-member aria-label="Model in ZIP"></select>
        <div class="models-tools"><button value="open" data-member-open class="primary-button">Open selected</button>
          <button value="cancel">Cancel</button></div>
      </form>
    </dialog>
    <dialog data-replace>
      <form method="dialog">
        <h2>Discard staged changes and open another model?</h2>
        <p>Changes in memory will be lost. Existing files and saved copies stay untouched.</p>
        <div class="models-tools"><button value="cancel" autofocus>Keep current model</button>
          <button value="discard">Discard and open</button></div>
      </form>
    </dialog>`;

  const get = (selector: string) => required<HTMLElement>(host, selector);
  const button = (selector: string) => required<HTMLButtonElement>(host, selector);
  const open = button("[data-model-open]");
  const compare = button("[data-model-compare]");
  const clear = button("[data-model-clear]");
  const summary = get("[data-model-summary]");
  const warnings = get("[data-model-warnings]");
  const error = get("[data-model-error]");
  const progress = get("[data-model-progress]");
  const archive = required<HTMLDialogElement>(host, "[data-archive]");
  const replace = required<HTMLDialogElement>(host, "[data-replace]");
  // Keep Escape and the global Open log shortcut inside the active dialog.
  for (const dialog of [archive, replace]) {
    dialog.addEventListener("keydown", event => {
      if (event.key === "Escape") event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
        event.stopPropagation();
        event.preventDefault();
      }
    });
  }
  const nav = [...host.querySelectorAll<HTMLButtonElement>("[data-model-tab]")];
  const intro = get("[data-model-intro]");
  const inspector = get("[data-model-inspector]");
  const health = get("[data-model-health]");
  const dependencies = get("[data-model-dependencies]");
  const signalPanel = get("[data-model-signal]");
  const sensors = get("[data-model-sensors]");
  const find = get("[data-model-find-panel]");
  const libraryPanel = get("[data-model-library]");
  const fleetDiagPanel = get("[data-model-fleet-diag]");
  const standardsPanel = get("[data-model-standards]");
  const returnFleetBtn = button("[data-model-return-fleet]");
  let doc: Snapshot | undefined;
  let fleetOrigin: "library" | "fleet-diagnostics" | "standards" | null = null;
  const browser = get("[data-model-browser]");
  const search = required<HTMLInputElement>(host, "[data-model-search]");
  const mode = required<HTMLSelectElement>(host, "[data-model-mode]");
  let active: Page = "summary";
  let includeRuntime: boolean | undefined;
  let busy = false;

  const navigation = mountNavigation(host, show);
  const visit = navigation.open;
  const inspect = (path: string) => visit("settings", { path, title: path });
  const name = (path: string) => {
    const node = doc?.signalGraph.nodes.find(node => node.id === path);
    return node ? signalLabel(node) : path;
  };
  const actions: ExplorerNav = {
    get mode() { return navigation.current()?.mode; },
    changeMode(next) {
      const { page, path, title, trace } = navigation.current();
      visit(page, { path, title, mode: next, trace: { ...newTrace(), selected: trace.selected,
        area: trace.area, target: trace.target } });
    },
    whole: () => navigation.overview(),
    summary: () => visit("summary"),
    list: section => visit("list", { path: section, title: section ?? tabs.list }),
    functions: () => navigation.overview("functions"),
    sensorGraph: () => navigation.overview("sensors"),
    trace: id => visit("signal", { title: name(id), trace: { ...newTrace(), area: navigation.current().trace.area, selected: id } }),
    connect: (id, target) => visit("signal", {
      title: name(id) + " ↔ " + name(target), trace: { ...newTrace(), area: navigation.current().trace.area, selected: id, target },
    }),
    details: path => visit("details", { path, title: name(path) + " · Details" }),
    health: () => visit("health"),
    diagnostics: () => visit("diagnostics"),
    availability: () => visit("availability"),
    setting: inspect,
    back: navigation.back,
  };
  const display = mountInspector(inspector, inspect, slot => visit("sensors", { slot }),
    path => visit("dependencies", { path }), actions.trace);
  const backSignal = button("[data-back-signal]");
  backSignal.onclick = navigation.back;
  const back = button("[data-back-dependencies]");
  const graph = mountDependencies(dependencies, inspect);
  back.onclick = navigation.back;

  search.oninput = () => {
    if (!doc) return;
    if (active !== "search") visit("search", { path: search.value });
    else {
      navigation.current().path = search.value;
      renderSearch(browser, doc, actions, search.value);
    }
  };
  search.onkeydown = event => {
    if (event.key === "Escape" && active === "search") {
      event.preventDefault();
      navigation.back();
    } else if (event.key === "ArrowDown" || event.key === "Enter") {
      const first = browser.querySelector<HTMLButtonElement>("button");
      if (active !== "search" || !first) return;
      event.preventDefault();
      if (event.key === "Enter") first.click();
      else first.focus();
    }
  };
  mode.onchange = () => actions.changeMode(mode.value || undefined);
  const editor = mountSensors(sensors, (next, renumbered) => {
    if (!doc || next.revision <= doc.revision) return;
    // A removal can renumber every following sensor, including referenced
    // slots in other sections. Never reinterpret an old path as a new object.
    const stable = !renumbered && doc.sensors.length === next.sensors.length &&
      doc.signalGraph.nodes.length === next.signalGraph.nodes.length &&
      doc.signalGraph.nodes.every((node, i) => node.id === next.signalGraph.nodes[i].id);
    update(next, active, undefined, stable);
  }, inspect);
  mountDiscovery(find, (source, earlier, slot, readOnly, runtime) =>
    run(() => load(source, earlier, slot, readOnly, runtime)));
  const modelLibrary = mountModelLibrary(libraryPanel, {
    telemetryAircraft: bridge.telemetryAircraft,
    openFlightLogs: bridge.openFlightLogs,
    openTrends: bridge.openTrends,
    openModel: async (source, earlier) => {
      fleetOrigin = "library";
      await run(() => load(source, earlier, undefined, !!earlier));
    },
  });
  const fleetDiagnostics = mountFleetDiagnostics(fleetDiagPanel, {
    jumpToObject: async (source, objectId, settingPath) => {
      fleetOrigin = "fleet-diagnostics";
      await run(async () => {
        await load(source, undefined, undefined, true);
        if (settingPath) actions.setting(settingPath);
        else if (objectId) actions.trace(objectId);
      });
    },
  });
  const modelStandards = mountModelStandards(standardsPanel, {
    getModels: () => modelLibrary.snapshot()?.models ?? [],
    openModel: async (source) => {
      fleetOrigin = "standards";
      await run(() => load(source, undefined, undefined, true));
    },
  });

  returnFleetBtn.onclick = () => {
    const dest = fleetOrigin;
    fleetOrigin = null;
    if (dest) visit(dest);
  };

  const fleetTabs = new Set<string>(["find", "library", "fleet-diagnostics", "standards"]);

  function controls() {
    mode.disabled = search.disabled = open.disabled = busy;
    mode.hidden = search.hidden = !doc || fleetTabs.has(active);
    if (doc && mode.options.length <= 1) mode.hidden = true;
    compare.disabled = busy || !doc;
    clear.hidden = !doc?.earlier;
    clear.disabled = busy;
    for (const tab of nav) {
      const id = tab.dataset.modelTab;
      tab.disabled = busy || (!fleetTabs.has(id ?? "") && !doc) || (id === "differences" && !doc?.earlier);
      tab.setAttribute("aria-pressed", String(id === active && !tab.disabled));
    }
  }

  function show(view: Visit) {
    const { page, path, slot, trace } = view;
    const prior = navigation.previous()?.page;
    backSignal.hidden = page !== "settings" || prior !== "signal";
    back.hidden = page !== "settings" || prior !== "dependencies";
    active = page;
    mode.value = view.mode ?? "";
    search.value = page === "search" ? path ?? "" : "";
    error.textContent = "";
    controls();
    const isFleetPage = fleetTabs.has(page);
    returnFleetBtn.hidden = !fleetOrigin || isFleetPage;
    if (!returnFleetBtn.hidden) {
      returnFleetBtn.textContent = `← Back to ${tabs[fleetOrigin!]}`;
      get("[data-model-navigation]").hidden = false;
    }
    intro.hidden = !!doc || isFleetPage;
    inspector.hidden = !doc || (page !== "settings" && page !== "differences");
    sensors.hidden = page !== "sensors";
    health.hidden = page !== "health";
    dependencies.hidden = page !== "dependencies";
    signalPanel.hidden = page !== "signal";
    find.hidden = page !== "find";
    libraryPanel.hidden = page !== "library";
    fleetDiagPanel.hidden = page !== "fleet-diagnostics";
    standardsPanel.hidden = page !== "standards";
    browser.hidden = !doc || !["summary", "list", "search", "availability", "diagnostics", "details"].includes(page);
    if (page === "library") { void modelLibrary.show(); return; }
    if (page === "fleet-diagnostics") { void fleetDiagnostics.show(); return; }
    if (page === "standards") { void modelLibrary.ensureLoaded().then(() => modelStandards.show()); return; }
    if (!doc) return;
    // Only signal inspection can see verified slots preceding a sensor stop.
    // Keep the incomplete collection out of ordinary search and comparison.
    const prefix = doc.signalSensorFields;
    const signalDoc = prefix?.length && (page === "signal" || page === "details" ||
      page === "settings" && path && prefix.some(field => field.path === path))
      ? { ...doc, settings: doc.settings.concat(prefix) } : doc;
    if (!inspector.hidden) display(signalDoc, page === "differences", includeRuntime, path, view.inspector ??= {});
    if (!sensors.hidden) editor.show(doc, slot);
    if (!health.hidden) showHealth(health, doc, inspect);
    if (!dependencies.hidden) graph(doc, path);
    if (!signalPanel.hidden) renderSignal(signalPanel, signalDoc, actions, trace);
    if (!browser.hidden) {
      browser.replaceChildren();
      switch (page) {
        case "summary": renderSummary(browser, doc, actions); break;
        case "list": renderList(browser, doc, actions, path); break;
        case "search": renderSearch(browser, doc, actions, path ?? ""); break;
        case "availability": renderAvailability(browser, doc, actions); break;
        case "diagnostics": renderDiagnostics(browser, doc, actions); break;
        case "details": if (path) renderDetails(browser, signalDoc, actions, path, true); break;
      }
    }
  }

  function update(next: Snapshot, tab: Page, slot?: number, refresh = false) {
    mode.replaceChildren(new Option("All modes", ""));
    for (const field of next.settings) {
      const match = /^flight_modes\[(\d+)\]\.name$/.exec(field.path);
      if (match) mode.add(new Option("FM" + Number(match[1]) + (field.value ? " · " + field.value : ""),
        "flight_modes[" + match[1] + "]"));
    }
    doc = next;
    const value = (path: string) => next.settings.find(s => s.path === path)?.value;
    const current = document.createElement("strong");
    current.textContent = `${value("model.name") || "Unnamed model"} · ${sourceName(doc.source)}`;
    current.title = doc.source.path;
    summary.dataset.telemetryCoverage = doc.telemetryCoverage.state;
    const info = [value("header.board"), value("header.format"), telemetrySummary(doc.telemetryCoverage, doc.decodeStop),
      !doc.editable ? "Read only" : doc.staged.length ? "Staged changes" : "Original"];
    summary.replaceChildren(current, document.createTextNode(info.join(" · ")));
    if (doc.earlier) {
      const earlier = document.createElement("span");
      earlier.title = doc.earlier.path;
      earlier.textContent = `Earlier backup · ${sourceName(doc.earlier)}`;
      summary.append(earlier);
    }
    warnings.hidden = !next.warnings.length;
    required(warnings, "summary").textContent = next.decodeStop
      ? decoderStopSummary(next.decodeStop) : `Decoder warnings (${next.warnings.length})`;
    required(warnings, "div").textContent = next.warnings.join("\n");
    if (refresh) navigation.refresh();
    else visit(tab, { slot }, true);
  }

  async function run(task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error.textContent = "";
    progress.textContent = "Reading model selection…";
    controls();
    try {
      if (!isTauri()) throw new Error("Open the desktop app to inspect local models.");
      await task();
    } catch (e) {
      error.textContent = describeError(e);
      if (!host.hidden) error.scrollIntoView({ block: "nearest" });
    } finally {
      busy = false;
      progress.textContent = "";
      controls();
    }
  }

  async function load(source: ModelSource, earlier?: ModelSource, slot?: number, readOnly = false, runtime?: boolean) {
    if (host.hidden) return;
    const revision = doc?.revision ?? 0;
    if (doc?.staged.length) {
      replace.returnValue = "";
      replace.showModal();
      await new Promise<void>(resolve => replace.addEventListener("close", () => resolve(), { once: true }));
      if (replace.returnValue !== "discard") return;
    }
    const next = await invoke<Snapshot>("models_open", { source, earlier, readOnly, revision });
    includeRuntime = runtime;
    update(next, earlier ? "differences" : slot === undefined ? "summary" : "sensors", slot);
  }

  async function compareWith(earlier: ModelSource | null) {
    const next = await invoke<Snapshot>("models_compare", { earlier, revision: doc!.revision });
    includeRuntime = undefined;
    update(next, earlier ? "differences" : "settings");
  }

  open.onclick = () => void run(async () => {
    const source = await pickModel(archive, "Open current model");
    if (source) await load(source);
  });
  compare.onclick = () => void run(async () => {
    const earlier = await pickModel(archive, "Compare earlier backup");
    if (earlier) await compareWith(earlier);
  });
  clear.onclick = () => void run(() => compareWith(null));
  for (const tab of nav) tab.onclick = () => {
    const page = tab.dataset.modelTab as Page;
    if (page === "signal") actions.whole();
    else if (page !== active || navigation.current()?.path) visit(page);
  };
  controls();
  if (isTauri()) void run(async () => {
    const current = await invoke<Snapshot | null>("models_resume");
    if (current) update(current, "summary");
  });
}
