import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "../ui";
import type { ModelSource } from "./api";
import {
  categoryLabel,
  defaultFleetDiagnosticsViewState,
  filterFleetFindings,
  flattenFleetFindings,
  formatFleetDiagnosticsCsv,
  formatFleetDiagnosticsMarkdown,
  type FleetCategoryFilter,
  type FleetDiagnosticsSnapshot,
  type FleetDiagnosticsViewState,
} from "./fleet-diagnostics-model";
import "./fleet-diagnostics.css";

export interface FleetDiagnosticsCallbacks {
  jumpToObject: (source: ModelSource, objectId: string, settingPath?: string) => Promise<void>;
}

export function mountFleetDiagnostics(host: HTMLElement, callbacks: FleetDiagnosticsCallbacks) {
  host.innerHTML = `
    <div class="fd-top">
      <h2>Fleet diagnostics</h2>
      <button type="button" data-fleet-diag-rescan>Rescan changed</button>
      <button type="button" data-fleet-diag-csv>Export CSV</button>
      <button type="button" data-fleet-diag-md>Export Markdown</button>
    </div>
    <p class="models-muted" data-fleet-diag-status role="status"></p>
    <div class="fd-kpis" data-fleet-diag-kpis></div>
    <div class="fd-filters">
      <input type="search" data-fleet-diag-search placeholder="Filter findings…" aria-label="Filter fleet diagnostics">
      <div class="models-tools" data-fleet-diag-cats></div>
      <select data-fleet-diag-certainty aria-label="Filter by certainty" style="margin-left:auto">
        <option value="all">Certainty: All</option>
        <option value="confirmed">Confirmed only</option>
        <option value="unverified">Unverified only</option>
      </select>
    </div>
    <div class="fd-split">
      <aside class="fd-models" data-fleet-diag-models></aside>
      <section class="fd-findings" data-fleet-diag-findings></section>
    </div>`;

  const statusEl = required<HTMLElement>(host, "[data-fleet-diag-status]");
  const kpisEl = required<HTMLElement>(host, "[data-fleet-diag-kpis]");
  const searchInput = required<HTMLInputElement>(host, "[data-fleet-diag-search]");
  const catsEl = required<HTMLElement>(host, "[data-fleet-diag-cats]");
  const certSelect = required<HTMLSelectElement>(host, "[data-fleet-diag-certainty]");
  const modelsEl = required<HTMLElement>(host, "[data-fleet-diag-models]");
  const findingsEl = required<HTMLElement>(host, "[data-fleet-diag-findings]");

  let snapshot: FleetDiagnosticsSnapshot | null = null;
  let state: FleetDiagnosticsViewState = defaultFleetDiagnosticsViewState();

  async function load(rescan = false) {
    if (!isTauri()) return;
    statusEl.textContent = rescan ? "Rescanning changed models…" : "Loading fleet diagnostics…";
    try {
      snapshot = await invoke<FleetDiagnosticsSnapshot>("models_fleet_diagnostics", { rescan });
      statusEl.textContent = "";
      render();
    } catch (err) {
      statusEl.textContent = describeError(err);
    }
  }

  function render() {
    if (!snapshot) return;
    kpisEl.innerHTML = `
      <div class="fd-kpi"><span>Broken references</span><strong style="color:#ff8f7d">${snapshot.brokenCount}</strong></div>
      <div class="fd-kpi"><span>Unused / ineffective (#137)</span><strong style="color:#f3c488">${snapshot.unusedCount}</strong></div>
      <div class="fd-kpi uncertain"><span>Unverified (decoder limits)</span><strong style="color:#d6c29f">${snapshot.unverifiedCount}</strong></div>
      <div class="fd-kpi"><span>Clean models</span><strong style="color:#76e1ca">${snapshot.cleanCount} / ${snapshot.totalModels}</strong></div>`;

    const allFlat = flattenFleetFindings(snapshot);
    const cats: [FleetCategoryFilter, string][] = [
      ["all", `All ${allFlat.length}`],
      ["missing_sensor", "Missing sensor"],
      ["missing_reference", "Missing object"],
      ["absent_control", "Absent control"],
      ["unassigned_output", "Unmapped output"],
      ["unused_ineffective", "Unused / ineffective"],
      ["unverified", "Unverified"],
    ];
    catsEl.replaceChildren();
    for (const [key, label] of cats) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "fd-chip";
      btn.dataset.diagCat = key;
      btn.textContent = label;
      btn.setAttribute("aria-pressed", String(state.category === key));
      btn.onclick = () => {
        state.category = key;
        render();
      };
      catsEl.append(btn);
    }

    modelsEl.replaceChildren();
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "fd-model-btn";
    allBtn.setAttribute("aria-current", String(state.modelKey === "all"));
    allBtn.innerHTML = `<strong>All models (${snapshot.models.length})</strong><span class="models-muted">Fleet-wide findings</span>`;
    allBtn.onclick = () => { state.modelKey = "all"; render(); };
    modelsEl.append(allBtn);

    for (const m of snapshot.models) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "fd-model-btn";
      btn.dataset.diagModel = m.sourceKey;
      btn.setAttribute("aria-current", String(state.modelKey === m.sourceKey));
      btn.innerHTML = `<strong>${m.name}</strong><span class="models-muted">${m.board} · ${m.report.brokenCount} broken · ${m.report.unusedCount} unused · ${m.report.unverifiedCount} unverified</span>`;
      btn.onclick = () => { state.modelKey = m.sourceKey; render(); };
      modelsEl.append(btn);
    }

    const filtered = filterFleetFindings(allFlat, state);
    const confirmed = filtered.filter(f => f.confirmed);
    const unverified = filtered.filter(f => !f.confirmed);

    findingsEl.replaceChildren();
    if (!snapshot.models.length) {
      findingsEl.innerHTML = `<p class="models-muted">No indexed models yet. Add a models folder in Model library first.</p>`;
      return;
    }

    const appendGroup = (title: string, items: typeof filtered, uncertainGroup: boolean) => {
      const heading = document.createElement("h3");
      heading.textContent = `${title} · ${items.length}`;
      if (uncertainGroup) heading.style.color = "#d6c29f";
      findingsEl.append(heading);
      if (!items.length) {
        const empty = document.createElement("p");
        empty.className = "models-muted";
        empty.textContent = "No findings match the current filters.";
        findingsEl.append(empty);
        return;
      }
      for (const f of items) {
        const card = document.createElement("article");
        card.className = `fd-card ${uncertainGroup ? "uncertain" : ""}`;
        card.dataset.findingCategory = f.category;

        const head = document.createElement("div");
        head.className = "fd-card-head";
        const badgeCls = f.confirmed ? (f.severity === "broken" ? "err" : "warn") : "muted";
        head.innerHTML = `<div><span class="ml-badge ${badgeCls}">${categoryLabel(f.category)}</span> <strong style="margin-left:6px">${f.title}</strong></div><span class="ml-badge muted">${f.modelName} · ${f.modelBoard}</span>`;
        const reason = document.createElement("p");
        reason.className = "models-muted";
        reason.textContent = f.reason;

        const foot = document.createElement("div");
        foot.className = "fd-card-foot";
        const path = document.createElement("span");
        path.className = "fd-path";
        path.textContent = f.signalPath;

        const actions = document.createElement("div");
        actions.className = "models-tools";
        if (f.objectIds[0]) {
          const jump = document.createElement("button");
          jump.type = "button";
          jump.dataset.fleetDiagJump = f.objectIds[0];
          jump.textContent = "Open in Diagrams →";
          jump.onclick = () => {
            state.scrollTop = findingsEl.scrollTop;
            void callbacks.jumpToObject(
              { path: f.modelPath, member: f.modelMember },
              f.objectIds[0],
            );
          };
          actions.append(jump);
        }
        if (f.fields[0]) {
          const setBtn = document.createElement("button");
          setBtn.type = "button";
          setBtn.textContent = "Inspect setting";
          setBtn.onclick = () => {
            state.scrollTop = findingsEl.scrollTop;
            void callbacks.jumpToObject(
              { path: f.modelPath, member: f.modelMember },
              f.objectIds[0] ?? "",
              f.fields[0],
            );
          };
          actions.append(setBtn);
        }
        foot.append(path, actions);
        card.append(head, reason, foot);
        findingsEl.append(card);
      }
    };

    appendGroup("Confirmed findings", confirmed, false);
    appendGroup("Unverified · Needs investigation (decoder limits)", unverified, true);
    findingsEl.scrollTop = state.scrollTop;
  }

  async function exportFile(ext: "csv" | "md") {
    if (!snapshot) return;
    const flat = filterFleetFindings(flattenFleetFindings(snapshot), state);
    const content = ext === "csv" ? formatFleetDiagnosticsCsv(flat) : formatFleetDiagnosticsMarkdown(snapshot, flat);
    const path = await save({
      defaultPath: `fleet-diagnostics.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (!path) return;
    await invoke("models_export_text", { path, content });
    statusEl.textContent = `Exported ${flat.length} finding(s) to ${path}.`;
  }

  required<HTMLButtonElement>(host, "[data-fleet-diag-rescan]").onclick = () => void load(true);
  required<HTMLButtonElement>(host, "[data-fleet-diag-csv]").onclick = () => void exportFile("csv");
  required<HTMLButtonElement>(host, "[data-fleet-diag-md]").onclick = () => void exportFile("md");
  searchInput.oninput = () => { state.search = searchInput.value; render(); };
  certSelect.onchange = () => {
    state.certainty = certSelect.value as FleetDiagnosticsViewState["certainty"];
    render();
  };
  findingsEl.addEventListener("scroll", () => { state.scrollTop = findingsEl.scrollTop; });

  return { show: () => void load(false) };
}
