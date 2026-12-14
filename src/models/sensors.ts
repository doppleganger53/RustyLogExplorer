import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "../ui";
import type { Snapshot } from "./api";
import { sensorCoverageNote, telemetrySummary } from "./rows";
import "./sensors.css";

export interface SensorRow {
  slot: number;
  name: string;
  physical: string;
  application: string;
  applicationRange: string | null;
  route: string;
}

interface Impact {
  removed: string[];
  blockers: string[];
}

const columns = { name: "Sensor", physical: "Physical ID", application: "Application ID", route: "Route / sub-ID" };
type Column = keyof typeof columns;
const keys = Object.keys(columns) as Column[];
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function mountSensors(host: HTMLElement, update: (snapshot: Snapshot, renumbered: boolean) => void, inspect: (path: string) => void) {
  host.innerHTML = `
    <p data-sensor-coverage class="models-muted"></p>
    <p data-sensor-coverage-note class="models-muted"></p>
    <p role="status" data-sensor-status></p>
    <div class="models-tools" data-sensor-tools>
      <button data-sensor-preview class="group-action primary">Preview edits</button>
      <button data-sensor-discard class="group-action">Discard all edits…</button>
      <button data-sensor-add class="group-action">Add sensor…</button>
      <button data-sensor-copy class="group-action">Duplicate selected</button>
      <button data-sensor-delete class="group-action">Delete selected…</button>
    </div>
    <div class="sensor-panel" data-sensor-panel hidden></div>
    <div data-sensor-work>
      <form class="models-tools" data-sensor-ids>
        <button type="button" class="group-action" data-sensor-select>Select filtered</button>
        <button type="button" class="group-action" data-sensor-clear>Clear selection</button>
        <span class="models-muted" data-sensor-count></span>
        <label>Physical ID <input data-sensor-physical size="6" maxlength="4" spellcheck="false"></label>
        <label>Application ID <input data-sensor-application size="9" maxlength="6" spellcheck="false"></label>
        <button class="group-action primary" data-sensor-stage>Stage IDs</button>
      </form>
      <p class="models-muted" data-sensor-help></p>
      <table aria-label="Telemetry sensors" class="sensor-list">
        <thead><tr>
          <th scope="col">Slot</th>
          ${keys.map(key => `<th scope="col">
            <button class="text-button" data-sensor-sort="${key}">${columns[key]}</button>
            <input type="search" data-sensor-filter="${key}" aria-label="Filter by ${columns[key]}" placeholder="Filter">
          </th>`).join("")}
          <th scope="col">Settings</th>
        </tr></thead><tbody></tbody>
      </table>
      <p class="models-muted" data-sensor-empty></p>
    </div>`;

  const el = (selector: string) => required<HTMLElement>(host, selector);
  const button = (selector: string) => required<HTMLButtonElement>(host, selector);
  const status = el("[data-sensor-status]");
  const tools = el("[data-sensor-tools]");
  const panel = el("[data-sensor-panel]");
  const work = el("[data-sensor-work]");
  const edit = required<HTMLFormElement>(host, "[data-sensor-ids]");
  const physical = required<HTMLInputElement>(host, "[data-sensor-physical]");
  const application = required<HTMLInputElement>(host, "[data-sensor-application]");
  const table = required<HTMLTableElement>(host, ".sensor-list");
  const body = table.tBodies[0];
  const filters = keys.map(key => ({ key, input: required<HTMLInputElement>(host, `[data-sensor-filter="${key}"]`) }));
  const selected = new Set<number>();
  let model: Snapshot;
  let deletedSlots = false;
  let visible: SensorRow[] = [];
  let sort: { key: Column; direction: 1 | -1 } | undefined;

  function message(text: string, error = false) {
    status.textContent = text;
    status.className = error ? "models-error" : "models-muted";
  }

  async function run(action: () => Promise<void>) {
    if (host.inert) return;
    const revision = model.revision;
    host.inert = true;
    message("");
    try {
      await action();
    } catch (e) {
      if (model.revision === revision) message(describeError(e), true);
    } finally {
      host.inert = false;
    }
  }

  function closePanel() {
    panel.replaceChildren();
    panel.hidden = true;
    tools.hidden = !model.editable;
    work.hidden = false;
  }

  function openPanel(title: string, markup: string) {
    panel.innerHTML = `<div class="models-tools"><h3>${title}</h3>
      <button class="group-action" data-sensor-close>Back to sensors</button></div>${markup}`;
    button("[data-sensor-close]").onclick = closePanel;
    tools.hidden = work.hidden = true;
    panel.hidden = false;
    message("");
  }

  function syncSelection(reset = true) {
    const checked = model.sensors.filter(row => selected.has(row.slot));
    const first = checked[0];
    const hidden = selected.size - visible.filter(row => selected.has(row.slot)).length;
    const sameIds = !!first?.physical && checked.every(row => row.physical === first.physical && row.application === first.application);
    el("[data-sensor-count]").textContent = `${selected.size} selected${hidden ? ` (${hidden} hidden)` : ""}`;
    button("[data-sensor-clear]").disabled = button("[data-sensor-copy]").disabled =
      button("[data-sensor-delete]").disabled = !selected.size;
    button("[data-sensor-select]").disabled = !visible.length;
    physical.disabled = button("[data-sensor-stage]").disabled = !sameIds;
    application.disabled = !sameIds || checked.some(row => !row.applicationRange);
    physical.placeholder = sameIds ? first.physical : "";
    application.placeholder = sameIds ? first.application : "";
    if (reset) edit.reset();
    el("[data-sensor-help]").textContent = !model.sensors.length ? ""
      : !model.editable ? "Read only. Inspect a sensor for its decoded settings."
      : sameIds ? `Physical ID 00–1B. Application ID ${application.disabled ? "is read only" : first.applicationRange}. Blank fields keep their values.`
      : selected.size ? "Choose S.Port sensors with matching IDs to change their IDs together."
      : "Check a slot to edit it, or select an S.Port sensor name to select every slot with matching IDs.";
  }

  function render(reset = true) {
    visible = model.sensors.filter(row => filters.every(({ key, input }) =>
      row[key].toLowerCase().includes(input.value.trim().toLowerCase())));
    if (sort) {
      const { key, direction } = sort;
      visible.sort((a, b) => {
        if (!a[key] || !b[key]) return Number(!a[key]) - Number(!b[key]);
        return direction * (key === "physical" || key === "application"
          ? parseInt(a[key], 16) - parseInt(b[key], 16) : collator.compare(a[key], b[key]));
      });
    }
    for (const key of keys) {
      const heading = button(`[data-sensor-sort="${key}"]`);
      const direction = sort?.key === key ? sort.direction : 0;
      heading.textContent = columns[key] + (direction === 1 ? " ↑" : direction === -1 ? " ↓" : "");
      heading.parentElement!.setAttribute("aria-sort", direction === 1 ? "ascending" : direction === -1 ? "descending" : "none");
    }
    body.replaceChildren();
    for (const sensor of visible) {
      const row = body.insertRow();
      row.dataset.sensorSlot = String(sensor.slot);
      const slot = row.insertCell();
      if (model.editable) {
        const label = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = selected.has(sensor.slot);
        check.onchange = () => {
          if (check.checked) selected.add(sensor.slot);
          else selected.delete(sensor.slot);
          syncSelection();
        };
        label.append(check, ` ${sensor.slot}`);
        slot.append(label);
      } else slot.textContent = String(sensor.slot);
      const name = sensor.name || "(unnamed)";
      const cell = row.insertCell();
      if (model.editable && sensor.physical) {
        const match = document.createElement("button");
        match.className = "text-button";
        match.dataset.matchIds = "";
        match.textContent = name;
        match.title = "Select every slot with these IDs";
        match.onclick = () => {
          selected.clear();
          for (const s of model.sensors) {
            if (s.physical === sensor.physical && s.application === sensor.application) selected.add(s.slot);
          }
          render();
          physical.focus();
        };
        cell.append(match);
      } else cell.textContent = name;
      row.insertCell().textContent = sensor.physical || "—";
      row.insertCell().textContent = sensor.application || "—";
      row.insertCell().textContent = sensor.route;
      const show = document.createElement("button");
      show.className = "group-action";
      show.textContent = "Inspect";
      show.onclick = () => inspect(`telemetry.sensors[${sensor.slot}]${sensor.name ? ".name" : ""}`);
      row.insertCell().append(show);
    }
    el("[data-sensor-empty]").textContent = model.sensors.length && !visible.length
      ? "No sensors match the filters." : "";
    syncSelection(reset);
  }

  function show(snapshot: Snapshot, slot?: number) {
    if (slot !== undefined || model?.revision !== snapshot.revision) {
      selected.clear();
      filters.forEach(({ input }) => { input.value = ""; });
      sort = undefined;
    }
    if (!snapshot.staged.length) deletedSlots = false;
    else if (!model || model.source.path !== snapshot.source.path) deletedSlots = true;
    model = snapshot;
    closePanel();
    edit.hidden = !model.editable || !model.sensors.length;
    table.hidden = !model.sensors.length;
    const coverage = el("[data-sensor-coverage]");
    coverage.dataset.sensorCoverage = model.telemetryCoverage.state;
    coverage.textContent = telemetrySummary(model.telemetryCoverage, model.decodeStop);
    el("[data-sensor-coverage-note]").textContent = sensorCoverageNote(model.telemetryCoverage, model.settings);
    button("[data-sensor-preview]").disabled = button("[data-sensor-discard]").disabled = !model.staged.length;
    if (slot !== undefined && model.sensors.some(s => s.slot === slot)) selected.add(slot);
    message(model.duplicateWarnings.join(" "), !!model.duplicateWarnings.length);
    render();
    if (slot !== undefined) {
      const row = body.querySelector<HTMLElement>(`[data-sensor-slot="${slot}"]`);
      row?.scrollIntoView({ block: "nearest" });
      row?.querySelector<HTMLElement>("input, button")?.focus();
    }
  }

  async function stage(action: { type: string; [key: string]: unknown }) {
    const current = model;
    const next = await invoke<Snapshot>("models_stage", { revision: current.revision, action });
    if (model !== current) return;
    if (action.type !== "ids") {
      selected.clear();
      filters.forEach(({ input }) => { input.value = ""; });
      if (action.type === "copy" || action.type === "add") {
        next.sensors.slice(current.sensors.length).forEach(s => selected.add(s.slot));
      }
    }
    model = next;
    // Deleting and then appending can restore the original count without
    // restoring the meaning of a slot. Discard must invalidate those visits.
    if (action.type === "delete") deletedSlots = true;
    const renumbered = action.type === "delete" || (action.type === "discard" && deletedSlots);
    if (!next.staged.length) deletedSlots = false;
    update(next, renumbered);
    if (!next.duplicateWarnings.length) message(next.staged.length
      ? "Changes staged in memory. Preview edits before saving a new copy." : "Original settings restored.");
  }

  for (const { key, input } of filters) {
    input.oninput = () => render(false);
    button(`[data-sensor-sort="${key}"]`).onclick = () => {
      sort = sort?.key !== key ? { key, direction: 1 } : sort.direction === 1 ? { key, direction: -1 } : undefined;
      render(false);
    };
  }
  button("[data-sensor-select]").onclick = () => { visible.forEach(s => selected.add(s.slot)); render(); };
  button("[data-sensor-clear]").onclick = () => { selected.clear(); render(); };
  edit.onsubmit = event => {
    event.preventDefault();
    if (!physical.disabled) void run(() => stage({
      type: "ids", slots: [...selected], physical: physical.value, application: application.value,
    }));
  };
  button("[data-sensor-copy]").onclick = () => void run(() => stage({ type: "copy", slots: [...selected].sort((a, b) => a - b) }));
  button("[data-sensor-discard]").onclick = () => {
    openPanel("Discard all staged edits?", `<p>Restore the opened model in memory. Saved copies stay on disk.</p>
      <button class="group-action" data-sensor-discard-confirm>Discard all edits</button>`);
    button("[data-sensor-discard-confirm]").onclick = () => void run(() => stage({ type: "discard" }));
  };
  button("[data-sensor-add]").onclick = () => {
    const fields = ["Name", "Module", "Band", "Routing", "Sub-ID", "Physical ID (hex)", "Application ID (hex)"];
    openPanel("Add S.Port sensor", `<form class="models-tools">
      ${fields.map((field, i) => `<label>${field} <input size="${i ? 6 : 16}" required spellcheck="false"></label>`).join("")}
      <button class="group-action primary">Stage sensor</button></form>
      <p class="models-muted">Name up to 15 UTF-8 bytes. Module and band 0 or 1. Routing 0. Sub-ID 0–255. Physical ID 00–1B.</p>`);
    const form = required<HTMLFormElement>(panel, "form");
    form.onsubmit = event => {
      event.preventDefault();
      void run(() => stage({ type: "add", values: Array.from(form.querySelectorAll("input"), input => input.value.trim()) }));
    };
  };

  function deletePreview(cascade: boolean) {
    const current = model;
    const slots = [...selected];
    void run(async () => {
      const plan = await invoke<Impact>("models_delete_preview", { revision: current.revision, slots, cascade });
      if (model !== current) return;
      openPanel("Review deletion", `<label><input type="checkbox" data-sensor-cascade> Cascade delete dependent objects</label>
        <p>Remove these objects and clear any listed widget slots</p><ul></ul>
        <p class="models-error" data-sensor-blockers></p>
        <label ${plan.blockers.length ? "" : "hidden"}><input type="checkbox" data-sensor-override> Allow dependency warnings.
          Known references may be cleared and unresolved references may break.</label>
        <button class="group-action primary" data-sensor-remove>Stage deletion</button>`);
      for (const path of plan.removed) {
        const item = document.createElement("li");
        item.textContent = path;
        el("[data-sensor-panel] ul").append(item);
      }
      const cascadeInput = required<HTMLInputElement>(panel, "[data-sensor-cascade]");
      const override = required<HTMLInputElement>(panel, "[data-sensor-override]");
      const remove = button("[data-sensor-remove]");
      cascadeInput.checked = cascade;
      cascadeInput.onchange = () => {
        cascadeInput.checked = cascade;
        deletePreview(!cascade);
      };
      el("[data-sensor-blockers]").textContent = plan.blockers.join("\n");
      remove.disabled = !!plan.blockers.length;
      override.onchange = () => { remove.disabled = !override.checked; };
      remove.onclick = () => void run(() => stage({ type: "delete", slots, cascade, allowWarnings: override.checked }));
    });
  }
  button("[data-sensor-delete]").onclick = () => deletePreview(false);

  button("[data-sensor-preview]").onclick = () => {
    openPanel("Preview edits", `<p>Choose a new .bin filename. The original and existing files stay untouched.</p>
      <p class="models-error" data-sensor-conflicts></p>
      <label ${model.duplicateWarnings.length ? "" : "hidden"}><input type="checkbox" data-sensor-allow>
        Save with the listed duplicate S.Port keys</label>
      <button class="group-action primary" data-sensor-save>Save copy…</button>
      <table aria-label="Staged changes"><thead><tr><th>Field</th><th>Original</th><th>Proposed</th></tr></thead><tbody></tbody></table>`);
    el("[data-sensor-conflicts]").textContent = model.duplicateWarnings.join("\n");
    const confirm = required<HTMLInputElement>(panel, "[data-sensor-allow]");
    const saveButton = button("[data-sensor-save]");
    saveButton.disabled = !!model.duplicateWarnings.length;
    confirm.onchange = () => { saveButton.disabled = !confirm.checked; };
    const rows = required<HTMLTableSectionElement>(panel, "tbody");
    for (const change of model.staged) {
      const row = rows.insertRow();
      row.insertCell().textContent = change.path;
      row.insertCell().textContent = change.before ?? "—";
      row.insertCell().textContent = change.after ?? "—";
    }
    saveButton.onclick = () => void run(async () => {
      const current = model;
      const path = await save({ title: "Save model copy", filters: [{ name: "ETHOS model", extensions: ["bin"] }] });
      if (!path || current !== model) return;
      await invoke("models_save_copy", { revision: current.revision, path, allowDuplicates: confirm.checked });
      if (current === model) message("Saved and verified a new copy. Keep staging changes or discard edits to return to the original.");
    });
  };

  return { show };
}
