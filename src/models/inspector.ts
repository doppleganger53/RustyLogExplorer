import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "../ui";
import type { Snapshot } from "./api";
import { filterRows, objectFor, rowsFor, type Row } from "./rows";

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
) {
  host.innerHTML = `
    <div class="models-tools">
      <select data-model-section aria-label="Model section"></select>
      <input type="search" data-model-filter aria-label="Filter fields or values" placeholder="Filter fields or values">
      <span data-model-count role="status" class="models-muted"></span>
      <button data-prev-page>Previous</button><button data-next-page>Next</button>
    </div>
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
  let rows: Row[] = [];
  let filtered: Row[] = [];
  let page = 0;
  const pageSize = 100;

  function select(index: number, focus: boolean) {
    const row = filtered[index];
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
    if (object) action(tools, "Dependencies", () => openGraph(object));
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

  return (snapshot: Snapshot, diff: boolean, includeRuntime?: boolean, path?: string) => {
    doc = snapshot;
    rows = rowsFor(doc, diff, includeRuntime);
    const sections = [...new Set(rows.map(row => row.section))];
    section.replaceChildren(new Option("All sections", ""), ...sections.map(name => new Option(name, name)));
    filter.value = "";
    required<HTMLElement>(host, "[data-before]").hidden = !diff;
    required(host, "[data-status]").textContent = diff ? "Change" : "Access";
    filtered = rows;
    render(path ? Math.max(0, rows.findIndex(row => row.path === path || row.path.startsWith(path + "."))) : 0);
  };
}

export function showHealth(host: HTMLElement, doc: Snapshot, inspect: (path: string) => void): void {
  host.replaceChildren();
  append(host, "h2", doc.defects.length ? `Confirmed defects (${doc.defects.length})` : "No confirmed defects");
  for (const defect of doc.defects) {
    const item = append(host, "p", defect.description);
    for (const path of defect.fields) action(item, `Show ${path}`, () => inspect(path));
  }
  notes(host, "Coverage limits", doc.graph.coverage);
  if (doc.unused.length) notes(host, "No known references · verify on the radio before removal", doc.unused);
}

export function showDependencies(host: HTMLElement, doc: Snapshot, inspect: (path: string) => void, start?: string) {
  host.innerHTML = `
    <div class="models-tools">
      <button data-back>Back</button>
      <select data-model-object aria-label="Dependency object"></select>
      <button data-export-object>Export this object</button>
      <button data-export-all>Export full graph</button>
    </div>
    <p role="status"></p>
    <div data-model-links></div>`;
  const select = required<HTMLSelectElement>(host, "select");
  const links = required<HTMLElement>(host, "[data-model-links]");
  const back = required<HTMLButtonElement>(host, "[data-back]");
  const status = required<HTMLElement>(host, "[role=status]");
  const graph = doc.graph;
  const labels = new Map(graph.nodes.map(n => [n.path, n.label]));
  const stack: string[] = [];
  const initial = graph.edges[0]?.from ?? graph.nodes[0]?.path;
  select.replaceChildren(...graph.nodes.map(n => new Option(n.label, n.path)));

  function navigate(path: string) {
    const seen = stack.indexOf(path);
    if (seen >= 0) stack.splice(seen);
    stack.push(path);
    select.value = path;
    back.disabled = stack.length < 2;
    links.replaceChildren();
    for (const outgoing of [true, false]) {
      append(links, "h3", outgoing ? "References" : "Referenced by");
      const edges = graph.edges.filter(edge => (outgoing ? edge.from : edge.to) === path);
      if (!edges.length) append(links, "p", "No decoded links in this direction.");
      for (const edge of edges) {
        const target = outgoing ? edge.to : edge.from;
        const row = append(links, "div", "");
        row.className = "models-tools";
        action(row, labels.get(target) ?? target, () => navigate(target));
        action(row, edge.field, () => inspect(edge.field));
        append(row, "span", edge.status);
      }
    }
    notes(links, "Coverage limits", graph.coverage);
  }

  async function exportGraph(target?: string) {
    try {
      const path = await save({ title: "Export dependency graph to a new file",
        filters: [{ name: "JSON", extensions: ["json"] }, { name: "Text", extensions: ["txt"] }] });
      if (!path) return;
      await invoke("models_graph", { revision: doc.revision, path, target });
      status.className = "models-muted";
      status.textContent = `Saved ${path}`;
    } catch (error) {
      status.className = "models-error";
      status.textContent = describeError(error);
    }
  }

  select.onchange = () => navigate(select.value);
  back.onclick = () => navigate(stack[stack.length - 2]);
  const single = required<HTMLButtonElement>(host, "[data-export-object]");
  single.onclick = () => void exportGraph(select.value);
  required<HTMLButtonElement>(host, "[data-export-all]").onclick = () => void exportGraph();
  if (initial) navigate(start && labels.has(start) ? start : initial);
  else {
    back.disabled = single.disabled = select.disabled = true;
    notes(links, "No decoded objects", graph.coverage);
  }
}
