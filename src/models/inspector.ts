import { invoke } from "@tauri-apps/api/core";
import { describeError, required } from "../ui";
import type { Snapshot } from "./api";
import type { Visit } from "./navigation";
import { dependencyIndex } from "./dependency-model";
import { filterRows, objectFor, rowsFor, telemetrySummary, type Row } from "./rows";

function append(parent: HTMLElement, tag: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function action(parent: HTMLElement, label: string, onClick: () => void): void {
  append(parent, "button", label).onclick = onClick;
}

function notes(host: HTMLElement, title: string, messages: string[]): void {
  append(host, "h3", title);
  for (const message of messages) append(host, "p", message);
}

export function mountInspector(
  host: HTMLElement,
  inspect: (path: string) => void,
  openSensor: (slot: number) => void,
  openGraph: (path: string) => void,
  trace: (id: string) => void,
) {
  host.innerHTML = `
    <div class="models-tools">
      <button data-back-dependencies hidden>Back to dependencies</button>
      <button data-back-signal hidden>Back to signal flow</button>
      <select data-model-section aria-label="Model section"></select>
      <input type="search" data-model-filter aria-label="Filter fields or values" placeholder="Filter fields or values">
      <span data-model-count role="status" class="models-muted"></span>
      <button data-prev-page>Previous</button><button data-next-page>Next</button>
    </div>
    <p data-model-comparison-coverage class="models-muted"></p>
    <div class="model-grid">
      <div class="model-scroll">
        <table aria-label="Decoded model fields">
          <thead><tr><th>Section</th><th>Field</th><th data-before>Earlier backup</th><th>Current model</th><th data-status>Access</th></tr></thead>
          <tbody data-model-rows></tbody>
        </table>
        <p data-no-fields></p>
      </div>
      <aside data-model-detail aria-label="Field details"></aside>
    </div>`;
  const section = required<HTMLSelectElement>(host, "[data-model-section]");
  const filter = required<HTMLInputElement>(host, "[data-model-filter]");
  const tbody = required<HTMLTableSectionElement>(host, "tbody");
  const prev = required<HTMLButtonElement>(host, "[data-prev-page]");
  const next = required<HTMLButtonElement>(host, "[data-next-page]");
  const detail = required<HTMLElement>(host, "[data-model-detail]");
  const scroll = required<HTMLElement>(host, ".model-scroll");
  let doc: Snapshot;
  let saved: NonNullable<Visit["inspector"]>;
  let rows: Row[] = [];
  let filtered: Row[] = [];
  let page = 0;
  const pageSize = 100;

  function select(index: number, focus: boolean) {
    const row = filtered[index];
    saved.selected = row?.path;
    saved.section = section.value;
    saved.filter = filter.value;
    const selected = tbody.rows[index % pageSize];
    for (const node of tbody.rows) {
      node.tabIndex = node === selected ? 0 : -1;
      node.classList.toggle("is-selected", node === selected);
    }
    if (focus) selected.focus();
    detail.replaceChildren();
    if (!row) return;
    const { field } = row;
    append(detail, "h3", field?.path ?? row.path);
    if (row.before !== undefined) {
      append(detail, "p", `Earlier backup · ${row.before}`);
      append(detail, "p", `Current model · ${row.current}`);
    } else append(detail, "p", row.current);
    if (!field) {
      append(detail, "p", "No unique current field for this difference.");
      return;
    }
    const tools = append(detail, "div", "");
    tools.className = "models-tools";
    if (row.before !== undefined) action(tools, "Show setting", () => inspect(field.path));
    const object = objectFor(doc, field.path);
    if (object) {
      const link = append(tools, "button", "Dependencies");
      link.dataset.openDependencies = object;
      link.onclick = () => openGraph(object);
    }
    if (object && doc.signalGraph.nodes.some(node => node.id === object)) {
      action(tools, "Trace", () => trace(object));
    }
    const sensor = /^telemetry\.sensors\[(\d+)\]/.exec(field.path);
    if (sensor) action(tools, `Sensor slot ${sensor[1]}`, () => openSensor(Number(sensor[1])));
    append(detail, "p", `${field.access} · 0x${field.offset.toString(16).toUpperCase()} · ${field.length} bytes`);
    const hex = append(detail, "pre", "");
    void invoke<number[]>("models_bytes", { revision: doc.revision, path: field.path }).then(bytes => {
      hex.textContent = bytes.map(b => b.toString(16).padStart(2, "0")).join(" ").toUpperCase();
    }).catch(error => { hex.textContent = describeError(error); });
  }

  function render(index: number, focus = false) {
    page = Math.floor(index / pageSize);
    const start = page * pageSize;
    const end = Math.min(start + pageSize, filtered.length);
    const none = !filtered.length;
    required(host, "[data-model-count]").textContent = none ? "0 results" : `${start + 1}–${end} of ${filtered.length}`;
    prev.hidden = next.hidden = filtered.length <= pageSize;
    prev.disabled = page === 0;
    next.disabled = end === filtered.length;
    const empty = required<HTMLElement>(host, "[data-no-fields]");
    empty.hidden = !none;
    empty.textContent = rows.length ? "No matching fields. Try another filter or section." : "No differences to show.";
    tbody.replaceChildren();
    for (let i = start; i < end; i++) {
      const row = filtered[i];
      const tr = tbody.insertRow();
      tr.insertCell().textContent = row.section;
      tr.insertCell().textContent = row.path;
      if (row.before !== undefined) tr.insertCell().textContent = row.before;
      tr.insertCell().textContent = row.current;
      tr.insertCell().textContent = row.status;
      tr.onclick = () => select(i, true);
      tr.onkeydown = event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const to = i + (event.key === "ArrowDown" ? 1 : -1);
        if (to < 0 || to >= filtered.length) return;
        if (to < start || to >= end) render(to, true);
        else select(to, true);
      };
    }
    scroll.scrollTop = 0;
    select(index, focus);
    if (!focus && !none && index !== start) tbody.rows[index - start].scrollIntoView({ block: "nearest" });
  }

  function applyFilter() {
    filtered = filterRows(rows, section.value, filter.value);
    render(0);
  }

  filter.oninput = section.onchange = applyFilter;
  prev.onclick = () => render((page - 1) * pageSize);
  next.onclick = () => render((page + 1) * pageSize);

  return (snapshot: Snapshot, diff: boolean, includeRuntime: boolean | undefined, path: string | undefined,
          state: NonNullable<Visit["inspector"]>) => {
    doc = snapshot;
    saved = state;
    rows = rowsFor(doc, diff, includeRuntime);
    const sections = [...new Set(rows.map(row => row.section))];
    section.replaceChildren(new Option("All sections", ""), ...sections.map(name => new Option(name, name)));
    section.value = saved.section && sections.includes(saved.section) ? saved.section : "";
    filter.value = saved.filter ?? "";
    const limits = [];
    if (diff && doc.comparisonLimited) limits.push("Some settings could not be compared because a decoder stopped.");
    if (diff && (doc.telemetryCoverage.state !== "complete" || doc.earlierTelemetryCoverage?.state !== "complete")) {
      limits.push("Telemetry comparison unavailable because one or both sensor sections are unread or incomplete.");
    }
    required(host, "[data-model-comparison-coverage]").textContent = limits.join(" ");
    required<HTMLElement>(host, "[data-before]").hidden = !diff;
    required(host, "[data-status]").textContent = diff ? "Change" : "Access";
    filtered = filterRows(rows, section.value, filter.value);
    const focus = saved.selected ?? path;
    const exact = focus ? filtered.findIndex(row => row.path === focus) : -1;
    const index = focus && exact < 0 ? filtered.findIndex(row => row.path.startsWith(focus + ".")) : exact;
    render(Math.max(0, index), index >= 0 && !host.closest("[hidden]"));
  };
}

export function showHealth(host: HTMLElement, doc: Snapshot, inspect: (path: string) => void): void {
  host.replaceChildren();
  const noDefects = "No confirmed defects in decoded settings";
  append(host, "h2", doc.defects.length ? `Confirmed defects (${doc.defects.length})`
    : doc.decodeStop ? "Health check has coverage limits" : noDefects);
  const telemetry = append(host, "p", telemetrySummary(doc.telemetryCoverage, doc.decodeStop));
  telemetry.dataset.healthCoverage = doc.telemetryCoverage.state;
  if (doc.decodeStop && !doc.defects.length) append(host, "p", `${noDefects}.`);
  for (const defect of doc.defects) {
    const item = append(host, "p", defect.description);
    for (const path of defect.fields) action(item, `Show ${path}`, () => inspect(path));
  }
  const { unresolved, objects } = dependencyIndex(doc);
  if (unresolved.length) {
    append(host, "h3", `Unresolved references (${unresolved.length})`);
    append(host, "p", "A target could not be verified. These references are separate from confirmed missing targets.");
    for (const link of unresolved) {
      const source = objects.get(link.from)!;
      const target = objects.get(link.to)!;
      const item = append(host, "p", `${source.name} (${source.context}) · ${link.caption} → ${target.name} (${target.context})`);
      action(item, "Show setting", () => inspect(link.field));
    }
  }
  if (doc.graph.coverage.length) notes(host, "Coverage limits", doc.graph.coverage);
  if (doc.unused.length) notes(host, "No known references · verify on the radio before removal", doc.unused);
}
