import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "../ui";
import type { ModelSource } from "./api";
import "./discovery.css";

interface FileRef {
  path: string;
  archive_member?: string;
}

interface ModelEntry extends FileRef {
  name: string;
}

interface FleetEntry extends ModelEntry {
  editable: boolean;
  board: string;
  warnings: string[];
}

interface Sensor {
  slot: number;
  name: string;
  module: number;
  band: number;
  routing: number;
  sub_id: number;
  physical_id: number;
  application_id: number;
  unit?: string;
  editable_physical_id: boolean;
  editable_application_id: boolean;
}

interface FleetReport {
  root: string;
  matched: (FleetEntry & { matches: Sensor[] })[];
  unaffected: FleetEntry[];
  unreadable: (FileRef & { kind: string; reason: string })[];
}

interface BackupIndex {
  revision: number;
  backups: { label: string; models: string[] }[];
  warnings: string[];
}

interface Trace {
  snapshots: {
    snapshot_index: number;
    status: "matched" | "ambiguous" | "missing";
    candidates: { model_index: number; model: ModelEntry; evidence: string[] }[];
  }[];
  changes: {
    earlier_date: string;
    later_date: string;
    earlier: ModelEntry;
    later: ModelEntry;
    count: number;
    hidden_runtime: number;
  }[];
  warnings: string[];
}

function source(entry: FileRef): ModelSource {
  return { path: entry.path, member: entry.archive_member };
}

function label(root: string, entry: FileRef): string {
  const path = entry.path.startsWith(root) ? entry.path.slice(root.length).replace(/^[\\/]/, "") : entry.path;
  return entry.archive_member ? `${path} · ${entry.archive_member}` : path;
}

function append(host: HTMLElement, tag: string, text: string, className = ""): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  host.append(element);
  return element;
}

function notes(host: HTMLElement, title: string, messages: string[]): void {
  if (!messages.length) return;
  const details = append(host, "details", "");
  append(details, "summary", `${title} (${messages.length})`);
  for (const message of messages) append(details, "p", message, "models-muted");
}

function table(host: HTMLElement, description: string, ...titles: string[]): HTMLTableSectionElement {
  const grid = document.createElement("table");
  grid.setAttribute("aria-label", description);
  const header = grid.createTHead().insertRow();
  for (const title of titles) append(header, "th", title);
  host.append(grid);
  return grid.createTBody();
}

function hex(value: number, width = 2): string {
  return value.toString(16).toUpperCase().padStart(width, "0");
}

export function mountDiscovery(
  host: HTMLElement,
  openModel: (source: ModelSource, earlier?: ModelSource, slot?: number,
    readOnly?: boolean, includeRuntime?: boolean) => Promise<void>,
): void {
  host.innerHTML = `
    <p data-discovery-status class="models-muted" role="status"></p>
    <div class="models-discovery">
      <section>
        <div class="models-tools">
          <h2>Find S.Port ID</h2>
          <button type="button" class="group-action" data-model-fleet-folder>Choose models folder</button>
          <span class="models-muted" data-fleet-path>Search loose .bin files and backup ZIPs.</span>
        </div>
        <form class="models-tools" data-fleet-query>
          <label>Physical ID (hex)<input name="physical_id" placeholder="00–1B"></label>
          <label>Application ID (hex)<input name="application_id" placeholder="6803"></label>
          <label>Module<input name="module" inputmode="numeric"></label>
          <label>Band<input name="band" inputmode="numeric"></label>
          <label>Routing (hex)<input name="routing"></label>
          <label>Sub-ID<input name="sub_id" inputmode="numeric"></label>
          <button class="group-action primary" data-model-find disabled>Find S.Port ID</button>
        </form>
        <div data-model-fleet-results></div>
      </section>
      <section>
        <div class="models-tools">
          <h2>Backup history</h2>
          <button type="button" class="group-action" data-model-backups>Choose backups folder</button>
          <span class="models-muted" data-backup-path>Look for dated ZIPs or dated folders containing radio/models.</span>
        </div>
        <div class="models-tools" data-trace-tools hidden>
          <label>Starting backup<select data-snapshot></select></label>
          <label>Starting model<select data-anchor></select></label>
          <label><input type="checkbox" data-runtime> Show runtime changes</label>
          <button type="button" class="group-action primary" data-model-trace>Trace model</button>
        </div>
        <div data-model-history-results></div>
      </section>
    </div>`;

  const controls = required<HTMLElement>(host, ".models-discovery");
  const status = required<HTMLElement>(host, "[data-discovery-status]");
  const form = required<HTMLFormElement>(host, "[data-fleet-query]");
  const fleet = required<HTMLElement>(host, "[data-model-fleet-results]");
  const results = required<HTMLElement>(host, "[data-model-history-results]");
  const snapshot = required<HTMLSelectElement>(host, "[data-snapshot]");
  const anchor = required<HTMLSelectElement>(host, "[data-anchor]");
  const runtime = required<HTMLInputElement>(host, "[data-runtime]");
  const selections = new Map<number, number>();
  let folder = "";
  let backupFolder = "";
  let index: BackupIndex;

  async function run(message: string, task: () => Promise<void>): Promise<void> {
    if (controls.inert) return;
    const focused = document.activeElement;
    controls.inert = true;
    status.className = "models-muted";
    status.textContent = message;
    try {
      if (!isTauri()) throw new Error("Open the desktop app to browse local models.");
      await task();
      status.textContent = "";
    } catch (error) {
      status.className = "models-error";
      status.textContent = describeError(error);
      status.scrollIntoView({ block: "nearest" });
    } finally {
      controls.inert = false;
      if (!host.hidden && document.activeElement === document.body && focused instanceof HTMLElement
        && controls.contains(focused)) focused.focus({ preventScroll: true });
    }
  }

  function action(parent: HTMLElement, text: string, task: () => Promise<void>, message = "Opening model…"): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "group-action";
    button.textContent = text;
    button.addEventListener("click", () => void run(message, task));
    parent.append(button);
    return button;
  }

  required(host, "[data-model-fleet-folder]").addEventListener("click", () => void run("", async () => {
    const path = await open({ directory: true, title: "Choose models folder" });
    if (!path) return;
    folder = path;
    fleet.replaceChildren();
    required(host, "[data-fleet-path]").textContent = path;
    required<HTMLButtonElement>(form, "[data-model-find]").disabled = false;
  }));
  form.addEventListener("input", () => fleet.replaceChildren());
  form.addEventListener("submit", event => {
    event.preventDefault();
    void run("Searching models…", async () => {
      const query = Object.fromEntries(new FormData(form));
      const report = await invoke<FleetReport>("models_find", { path: folder, query });
      fleet.replaceChildren();
      append(fleet, "h3", `Matched models (${report.matched.length})`);
      for (const entry of report.matched) {
        const group = append(fleet, "div", "", "models-tools");
        append(group, "strong", entry.name);
        append(group, "span", `${entry.board} · ${label(report.root, entry)}`, "models-muted");
        action(group, "Open model", () => openModel(source(entry), undefined, undefined, !entry.editable));
        notes(fleet, "Coverage limits", entry.warnings);
        const rows = table(fleet, `Matching sensors for ${label(report.root, entry)}`,
          "Sensor", "Physical", "Application", "Module / Band", "Route / Sub-ID", "Edit access", "Slot");
        for (const sensor of entry.matches) {
          const row = rows.insertRow();
          row.insertCell().textContent = sensor.unit ? `${sensor.name} (${sensor.unit})` : sensor.name;
          row.insertCell().textContent = hex(sensor.physical_id);
          row.insertCell().textContent = hex(sensor.application_id, 4);
          row.insertCell().textContent = `${sensor.module} / ${sensor.band}`;
          row.insertCell().textContent = `${hex(sensor.routing)} / ${sensor.sub_id}`;
          row.insertCell().textContent = [
            sensor.editable_physical_id && "Physical", sensor.editable_application_id && "Application",
          ].filter(Boolean).join(", ") || "Read only";
          action(row.insertCell(), `Open slot ${sensor.slot}`,
            () => openModel(source(entry), undefined, sensor.slot, !entry.editable));
        }
      }
      notes(fleet, "Unaffected models", report.unaffected.map(entry =>
        [entry.name, label(report.root, entry), ...entry.warnings].join(" · ")));
      notes(fleet, "Unreadable or unsupported files", report.unreadable.map(entry =>
        `${label(report.root, entry)} · ${entry.kind} · ${entry.reason}`));
    });
  });

  function reset(): void {
    selections.clear();
    results.replaceChildren();
    notes(results, "Backup warnings", index.warnings);
  }

  function updateAnchor(): void {
    anchor.replaceChildren(...index.backups[Number(snapshot.value)].models.map((name, i) => new Option(name, String(i))));
    reset();
  }

  required(host, "[data-model-backups]").addEventListener("click", () => void run("", async () => {
    const path = await open({ directory: true, title: "Choose backups folder" });
    if (!path) return;
    status.textContent = "Scanning dated backups…";
    index = await invoke<BackupIndex>("models_history", { path });
    backupFolder = path;
    required(host, "[data-backup-path]").textContent = path;
    required<HTMLElement>(host, "[data-trace-tools]").hidden = false;
    snapshot.replaceChildren();
    index.backups.forEach((backup, i) => {
      if (backup.models.length) snapshot.add(new Option(backup.label, String(i)));
    });
    snapshot.selectedIndex = snapshot.length - 1;
    updateAnchor();
  }));
  snapshot.addEventListener("change", updateAnchor);
  anchor.addEventListener("change", reset);
  runtime.addEventListener("change", () => void run("Comparing backups…", trace));
  required(host, "[data-model-trace]").addEventListener("click", () => {
    reset();
    void run("Comparing backups…", trace);
  });

  async function trace(): Promise<void> {
    const includeRuntime = runtime.checked;
    const report = await invoke<Trace>("models_trace", {
      revision: index.revision, snapshot: Number(snapshot.value), model: Number(anchor.value),
      selections: Array.from(selections), includeRuntime,
    });
    results.replaceChildren();
    notes(results, "Backup warnings", report.warnings);
    const rows = table(results, "Backup history", "Backup", "Model", "Match evidence");
    for (const item of report.snapshots) {
      const row = rows.insertRow();
      const i = item.snapshot_index;
      row.insertCell().textContent = index.backups[i].label;
      const name = row.insertCell();
      const evidence = row.insertCell();
      if (item.status === "ambiguous") {
        name.textContent = "Confirm model match";
        for (const candidate of item.candidates) {
          const text = `${candidate.model.name} · ${label(backupFolder, candidate.model)} · ${candidate.evidence.join(", ")}`;
          action(evidence, text, async () => {
            selections.set(i, candidate.model_index);
            await trace();
          }, "Comparing backups…");
        }
      } else if (item.status === "matched") {
        const { model, evidence: reasons } = item.candidates[0];
        name.textContent = `${model.name} · ${label(backupFolder, model)}`;
        evidence.textContent = reasons.join(", ");
      } else name.textContent = "Missing";
    }
    append(results, "h3", "Adjacent backups · Read only");
    if (!report.changes.length) append(results, "p", "Two adjacent confirmed backups are required.", "models-muted");
    for (const pair of report.changes) {
      const group = append(results, "div", "", "models-tools");
      append(group, "strong", `${pair.earlier_date} → ${pair.later_date}`);
      append(group, "span", `${label(backupFolder, pair.earlier)} → ${label(backupFolder, pair.later)}`, "models-muted");
      const hidden = pair.hidden_runtime ? " · Runtime hidden" : "";
      append(group, "span", `${pair.count} decoded difference${pair.count === 1 ? "" : "s"}${hidden}`, "models-muted");
      action(group, "Compare", () => openModel(source(pair.later), source(pair.earlier), undefined, true, includeRuntime))
        .dataset.modelComparePair = "";
    }
  }
}
