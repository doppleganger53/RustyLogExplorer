import { invoke, isTauri } from "@tauri-apps/api/core";
import { describeError, icon, required } from "../ui";
import { mountSignal } from "./signal";
import { pickModel, sourceName, type ModelSource, type Snapshot } from "./api";
import { mountDiscovery } from "./discovery";
import { mountInspector, showHealth } from "./inspector";
import { mountDependencies } from "./dependencies";
import { mountSensors } from "./sensors";
import { decoderStopSummary, telemetrySummary } from "./rows";
import "./models.css";

const tabs = {
  settings: "Model settings", differences: "Differences", sensors: "Sensors",
  dependencies: "Dependencies", signal: "Signal flow", health: "Health check", find: "Find models",
};
type Tab = keyof typeof tabs;

export function mountModels(host: HTMLElement): void {
  host.innerHTML = `
    <div class="models-heading models-tools">
      <h1>Model Explorer</h1>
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
    <div class="model-work">
      <section data-model-intro>
        <h2>Inspect an ETHOS model</h2>
        <p>Open a .bin file or choose a model inside a ZIP. Compare two versions, follow references and review telemetry sensors.</p>
        <p>Choose <strong>Find models</strong> to search for an S.Port ID or trace a model through dated backups.</p>
        <p class="models-muted">Format 0.1.37 · X20 Pro AW and X20RS. Sensor edits on supported loose files save to a new copy.</p>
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
  let doc: Snapshot | undefined;
  let active: Tab = "settings";
  let includeRuntime: boolean | undefined;
  let returnToSignal: (() => void) | undefined;
  let busy = false;

  const inspect = (path: string) => show("settings", path);
  const display = mountInspector(inspector, inspect, slot => show("sensors", undefined, slot), path => show("dependencies", path));
  const backSignal = button("[data-back-signal]");
  const signal = mountSignal(signalPanel, (path, restore) => {
    returnToSignal = restore;
    show("settings", path);
  });
  backSignal.onclick = () => show("signal");
  const back = button("[data-back-dependencies]");
  const graph = mountDependencies(dependencies, inspect);
  back.onclick = () => {
    show("dependencies");
    const target = dependencies.querySelector<HTMLElement>("[data-dep-link][aria-pressed=true]")
      ?? dependencies.querySelector<HTMLElement>("[data-dep-node][aria-current=true], [data-dep-scope]");
    target?.focus();
  };
  const editor = mountSensors(sensors, next => {
    if (doc && next.revision > doc.revision) update(next, active);
  }, inspect);
  mountDiscovery(find, (source, earlier, slot, readOnly, runtime) =>
    run(() => load(source, earlier, slot, readOnly, runtime)));

  function controls() {
    open.disabled = busy;
    compare.disabled = busy || !doc;
    clear.hidden = !doc?.earlier;
    clear.disabled = busy;
    for (const tab of nav) {
      const id = tab.dataset.modelTab;
      tab.disabled = busy || (id !== "find" && !doc) || (id === "differences" && !doc?.earlier);
      tab.setAttribute("aria-pressed", String(id === active && !tab.disabled));
    }
  }

  function show(tab: Tab, path?: string, slot?: number) {
    const restore = tab === "signal" ? returnToSignal : undefined;
    if (tab !== "settings" || active !== "signal" || !path) returnToSignal = undefined;
    backSignal.hidden = !returnToSignal;
    back.hidden = active !== "dependencies" || tab !== "settings" || !path;
    active = tab;
    error.textContent = "";
    controls();
    intro.hidden = !!doc || tab === "find";
    inspector.hidden = !doc || (tab !== "settings" && tab !== "differences");
    sensors.hidden = tab !== "sensors";
    health.hidden = tab !== "health";
    dependencies.hidden = tab !== "dependencies";
    signalPanel.hidden = tab !== "signal";
    find.hidden = tab !== "find";
    if (!doc) return;
    if (!inspector.hidden) display(doc, tab === "differences", includeRuntime, path);
    if (!sensors.hidden) editor.show(doc, slot);
    if (!health.hidden) showHealth(health, doc, inspect);
    if (!dependencies.hidden) graph(doc, path);
    if (!signalPanel.hidden) {
      signal(doc);
      restore?.();
    }
  }

  function update(next: Snapshot, tab: Tab, slot?: number) {
    returnToSignal = undefined;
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
    show(tab, undefined, slot);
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
    update(next, earlier ? "differences" : slot === undefined ? "settings" : "sensors", slot);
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
  for (const tab of nav) tab.onclick = () => show(tab.dataset.modelTab as Tab);
  controls();
  if (isTauri()) void run(async () => {
    const current = await invoke<Snapshot | null>("models_resume");
    if (current) update(current, "settings");
  });
}
