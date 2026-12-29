import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "../ui";
import type { ModelSource } from "./api";
import type { IndexedModelEntry } from "./library-model";
import {
  ALL_STANDARD_ROLES,
  formatEthosChecklistMarkdown,
  formatStandardsMarkdown,
  roleTitle,
  statusLabel,
  validateStandardDraft,
  type StandardDefinition,
  type StandardRole,
  type StandardsComparisonReport,
} from "./standards-model";
import "./standards.css";

export interface StandardsCallbacks {
  getModels: () => IndexedModelEntry[];
  openModel: (source: ModelSource) => Promise<void>;
}

export function mountModelStandards(host: HTMLElement, callbacks: StandardsCallbacks) {
  host.innerHTML = `
    <div class="ms-top">
      <h2>Model standards</h2>
      <span class="ml-badge muted">Read-only · Model files are never modified</span>
      <div class="models-tools" style="margin-left:auto">
        <button type="button" data-standards-manage>Manage standards</button>
        <button type="button" data-standards-export-report>Export report</button>
        <button type="button" class="primary-button" data-standards-export-checklist>ETHOS checklist</button>
      </div>
    </div>
    <p class="models-muted" data-standards-status role="status"></p>
    <div class="ms-setup">
      <label>Reference <select data-standards-ref aria-label="Reference model"></select></label>
      <label>Standard <select data-standards-def aria-label="Standard checklist"></select></label>
      <button type="button" data-standards-targets-toggle aria-expanded="false">Target models (0)</button>
      <button type="button" class="primary-button" data-standards-run>Compare</button>
      <div class="ms-counts" data-standards-counts></div>
    </div>
    <div class="ms-targets-pop" data-standards-targets hidden></div>
    <div class="ms-split">
      <div class="ms-matrix" data-standards-matrix></div>
      <aside class="ms-diff-pane" data-standards-diff></aside>
    </div>
    <dialog data-standards-dialog>
      <form method="dialog">
        <h2>Manage standards</h2>
        <label>Saved standards <select data-standards-edit-select></select></label>
        <label>Name <input type="text" data-standards-name placeholder="e.g. Electric Fixed-Wing Core"></label>
        <label>Description <input type="text" data-standards-desc placeholder="Optional summary"></label>
        <fieldset>
          <legend>Functions to compare</legend>
          <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px" data-standards-roles></div>
        </fieldset>
        <p class="models-error" data-standards-form-error hidden></p>
        <div class="models-tools">
          <button type="button" class="primary-button" data-standards-save>Save standard</button>
          <button type="button" data-standards-delete hidden>Delete</button>
          <button type="submit" value="close">Close</button>
        </div>
      </form>
    </dialog>`;

  const statusEl = required<HTMLElement>(host, "[data-standards-status]");
  const refSelect = required<HTMLSelectElement>(host, "[data-standards-ref]");
  const defSelect = required<HTMLSelectElement>(host, "[data-standards-def]");
  const targetsToggle = required<HTMLButtonElement>(host, "[data-standards-targets-toggle]");
  const targetsPop = required<HTMLElement>(host, "[data-standards-targets]");
  const countsEl = required<HTMLElement>(host, "[data-standards-counts]");
  const matrixEl = required<HTMLElement>(host, "[data-standards-matrix]");
  const diffEl = required<HTMLElement>(host, "[data-standards-diff]");
  const dialog = required<HTMLDialogElement>(host, "[data-standards-dialog]");
  const editSelect = required<HTMLSelectElement>(dialog, "[data-standards-edit-select]");
  const nameInput = required<HTMLInputElement>(dialog, "[data-standards-name]");
  const descInput = required<HTMLInputElement>(dialog, "[data-standards-desc]");
  const rolesEl = required<HTMLElement>(dialog, "[data-standards-roles]");
  const formError = required<HTMLElement>(dialog, "[data-standards-form-error]");
  const deleteBtn = required<HTMLButtonElement>(dialog, "[data-standards-delete]");

  let standards: StandardDefinition[] = [];
  let selectedTargetKeys = new Set<string>();
  let report: StandardsComparisonReport | null = null;
  let selRole: StandardRole | null = null;
  let selTargetKey: string | null = null;

  function renderSelectors() {
    const models = callbacks.getModels();
    const prevRef = refSelect.value;
    refSelect.replaceChildren();
    for (const m of models) refSelect.add(new Option(`${m.name} (${m.board})`, m.sourceKey));
    if (models.some(m => m.sourceKey === prevRef)) refSelect.value = prevRef;

    const prevDef = defSelect.value;
    defSelect.replaceChildren();
    for (const s of standards) defSelect.add(new Option(s.name + (s.builtin ? "" : " · Custom"), s.id));
    if (standards.some(s => s.id === prevDef)) defSelect.value = prevDef;

    if (!selectedTargetKeys.size && models.length > 1) {
      for (const m of models) {
        if (m.sourceKey !== refSelect.value) selectedTargetKeys.add(m.sourceKey);
      }
    }

    targetsPop.replaceChildren();
    for (const m of models) {
      if (m.sourceKey === refSelect.value) continue;
      const label = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selectedTargetKeys.has(m.sourceKey);
      cb.onchange = () => {
        if (cb.checked) selectedTargetKeys.add(m.sourceKey);
        else selectedTargetKeys.delete(m.sourceKey);
        targetsToggle.textContent = `Target models (${selectedTargetKeys.size})`;
      };
      label.append(cb, `${m.name} (${m.board})`);
      targetsPop.append(label);
    }
    targetsToggle.textContent = `Target models (${selectedTargetKeys.size})`;
  }

  async function runCompare() {
    if (!isTauri()) return;
    const refKey = refSelect.value;
    const defId = defSelect.value;
    const targets = [...selectedTargetKeys].filter(k => k !== refKey);
    if (!refKey || !defId || !targets.length) {
      statusEl.textContent = "Choose a reference model, a standard, and at least one target model.";
      return;
    }
    statusEl.textContent = "Comparing models against reference…";
    try {
      report = await invoke<StandardsComparisonReport>("models_standards_compare", {
        referenceKey: refKey,
        targetKeys: targets,
        standardId: defId,
      });
      statusEl.textContent = "";
      selRole = report.standard.roles[0] ?? null;
      selTargetKey = report.targets[0]?.sourceKey ?? null;
      renderReport();
    } catch (err) {
      statusEl.textContent = describeError(err);
    }
  }

  function badgeClass(status: string): string {
    switch (status) {
      case "same": return "ml-badge ok";
      case "different": return "ml-badge warn";
      case "missing": return "ml-badge err";
      default: return "ml-badge ms-badge-uncertain";
    }
  }

  function renderReport() {
    if (!report) {
      countsEl.replaceChildren();
      matrixEl.innerHTML = `<p class="models-muted" style="padding:16px">Select a reference model and targets above, then click Compare.</p>`;
      diffEl.replaceChildren();
      return;
    }
    countsEl.innerHTML = `
      <span class="ml-badge ok">${report.sameCount} Same</span>
      <span class="ml-badge warn">${report.differentCount} Different</span>
      <span class="ml-badge err">${report.missingCount} Missing</span>
      <span class="ml-badge ms-badge-uncertain">${report.cannotDetermineCount} Cannot determine</span>`;

    const table = document.createElement("table");
    const thead = table.createTHead().insertRow();
    for (const h of ["Function", `Reference · ${report.referenceName}`, ...report.targets.map(t => t.name)]) {
      const th = document.createElement("th");
      th.textContent = h;
      thead.append(th);
    }
    const tbody = table.createTBody();
    for (const role of report.standard.roles) {
      const tr = tbody.insertRow();
      const fnCell = tr.insertCell();
      fnCell.textContent = roleTitle(role);
      const refCell = tr.insertCell();
      refCell.className = "mono";
      refCell.textContent = report.referenceSummaries[role] ?? "—";

      for (const target of report.targets) {
        const td = tr.insertCell();
        const cell = target.cells[role];
        if (!cell) continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ms-cell-btn";
        btn.dataset.stdCell = `${target.sourceKey}:${role}`;
        btn.setAttribute("aria-pressed", String(role === selRole && target.sourceKey === selTargetKey));
        btn.innerHTML = `<span class="${badgeClass(cell.status)}">${statusLabel(cell.status)}</span><span class="models-muted mono" style="font-size:11px">${cell.targetSummary}</span>`;
        btn.onclick = () => {
          selRole = role;
          selTargetKey = target.sourceKey;
          renderReport();
        };
        td.append(btn);
      }
    }
    matrixEl.replaceChildren(table);
    renderDiff();
  }

  function renderDiff() {
    if (!report || !selRole || !selTargetKey) {
      diffEl.replaceChildren();
      return;
    }
    const target = report.targets.find(t => t.sourceKey === selTargetKey);
    const cell = target?.cells[selRole];
    if (!target || !cell) return;

    diffEl.replaceChildren();
    const head = document.createElement("div");
    head.style.display = "flex";
    head.style.justifyContent = "space-between";
    head.style.alignItems = "flex-start";
    head.innerHTML = `<div><div class="models-muted">${target.name} vs. ${report.referenceName}</div><h2>${roleTitle(selRole)}</h2></div>
      <span class="${badgeClass(cell.status)}">${statusLabel(cell.status)}</span>`;
    diffEl.append(head);

    const note = document.createElement("div");
    note.className = `ms-note ${cell.status === "cannot_determine" ? "uncertain" : ""}`;
    note.textContent = cell.matchNote;
    diffEl.append(note);

    if (cell.diffs.length) {
      const tbl = document.createElement("table");
      tbl.innerHTML = `<thead><tr><th>Setting</th><th>${report.referenceName}</th><th>${target.name}</th></tr></thead>`;
      const tb = tbl.createTBody();
      for (const d of cell.diffs) {
        const r = tb.insertRow();
        if (d.differs) r.style.background = "#221c15";
        r.insertCell().textContent = d.setting;
        r.insertCell().textContent = d.reference;
        r.insertCell().textContent = d.target;
      }
      diffEl.append(tbl);
    }

    const stepsHead = document.createElement("h3");
    stepsHead.textContent = "Steps to standardize in ETHOS";
    const list = document.createElement("ol");
    list.className = "ms-steps";
    for (const s of cell.ethosSteps) {
      const li = document.createElement("li");
      li.textContent = s;
      list.append(li);
    }
    diffEl.append(stepsHead, list);

    const modelEntry = callbacks.getModels().find(m => m.sourceKey === target.sourceKey);
    if (modelEntry) {
      const actions = document.createElement("div");
      actions.className = "models-tools";
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "primary-button";
      openBtn.textContent = `Open ${modelEntry.name} in Model Explorer`;
      openBtn.onclick = () => void callbacks.openModel({ path: modelEntry.path, member: modelEntry.archiveMember });
      actions.append(openBtn);
      diffEl.append(actions);
    }
  }

  function openManageDialog() {
    editSelect.replaceChildren(new Option("+ New custom standard", ""));
    for (const s of standards.filter(x => !x.builtin)) editSelect.add(new Option(s.name, s.id));
    loadForm("");
    dialog.showModal();
  }

  function loadForm(id: string) {
    const existing = standards.find(s => s.id === id);
    nameInput.value = existing?.name ?? "";
    descInput.value = existing?.description ?? "";
    deleteBtn.hidden = !existing;
    formError.hidden = true;
    rolesEl.replaceChildren();
    const chosen = new Set<StandardRole>(existing?.roles ?? ["throttle_cut", "failsafe", "flight_timer"]);
    for (const item of ALL_STANDARD_ROLES) {
      const lbl = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = item.role;
      cb.checked = chosen.has(item.role);
      lbl.append(cb, item.label);
      rolesEl.append(lbl);
    }
  }

  editSelect.onchange = () => loadForm(editSelect.value);
  required<HTMLButtonElement>(dialog, "[data-standards-save]").onclick = async () => {
    const roles = [...rolesEl.querySelectorAll<HTMLInputElement>("input:checked")].map(i => i.value as StandardRole);
    const err = validateStandardDraft(nameInput.value, roles);
    if (err) {
      formError.textContent = err;
      formError.hidden = false;
      return;
    }
    const saved = await invoke<StandardDefinition>("models_standards_save", {
      standard: {
        id: editSelect.value,
        name: nameInput.value.trim(),
        description: descInput.value.trim(),
        builtin: false,
        roles,
      },
    });
    standards = await invoke<StandardDefinition[]>("models_standards_list");
    renderSelectors();
    defSelect.value = saved.id;
    dialog.close("saved");
  };
  deleteBtn.onclick = async () => {
    if (!editSelect.value) return;
    await invoke("models_standards_delete", { id: editSelect.value });
    standards = await invoke<StandardDefinition[]>("models_standards_list");
    renderSelectors();
    dialog.close("deleted");
  };

  required<HTMLButtonElement>(host, "[data-standards-manage]").onclick = openManageDialog;
  targetsToggle.onclick = () => {
    targetsPop.hidden = !targetsPop.hidden;
    targetsToggle.setAttribute("aria-expanded", String(!targetsPop.hidden));
  };
  refSelect.onchange = () => renderSelectors();
  required<HTMLButtonElement>(host, "[data-standards-run]").onclick = () => void runCompare();
  required<HTMLButtonElement>(host, "[data-standards-export-report]").onclick = async () => {
    if (!report) return;
    const path = await save({ defaultPath: "model-standards-report.md", filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (path) await invoke("models_export_text", { path, content: formatStandardsMarkdown(report) });
  };
  required<HTMLButtonElement>(host, "[data-standards-export-checklist]").onclick = async () => {
    if (!report) return;
    const path = await save({ defaultPath: "ethos-checklist.md", filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (path) await invoke("models_export_text", { path, content: formatEthosChecklistMarkdown(report) });
  };

  async function show() {
    if (!isTauri()) return;
    if (!standards.length) {
      standards = await invoke<StandardDefinition[]>("models_standards_list");
    }
    renderSelectors();
    if (!report && callbacks.getModels().length >= 2) {
      await runCompare();
    } else {
      renderReport();
    }
  }

  return { show };
}
