import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { describeError, icon, required } from "./ui";
import "./library.css";

interface LibraryFile {
  path: string;
  name: string;
  modifiedMs: number | null;
  sizeBytes: number;
}

interface LibraryGroup {
  model: string;
  files: LibraryFile[];
  latestMs: number | null;
  totalBytes: number;
}

const storageKey = "rusty-log-explorer.library-root";
const headings = [
  ["name", "Model / Log"],
  ["count", "Logs"],
  ["latest", "Latest"],
  ["size", "Size"],
] as const;
type SortColumn = typeof headings[number][0];
type LogRole = "primary" | "compare";
const filenames = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const dates = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function mountLibrary(
  host: HTMLElement,
  onOpen: (path: string, role: LogRole) => Promise<void>,
  onError: (message: string) => void,
  onScanned: (path: string, refresh: boolean) => void,
) {
  host.innerHTML = `
    <div class="library-heading">
      <h1>Log library</h1>
      <div class="library-actions">
        <button type="button" class="open-button" data-library-pick>${icon("folder")} Open library</button>
        <button type="button" class="group-action" data-library-refresh disabled>Refresh</button>
      </div>
    </div>
    <div class="library-summary">
      <p data-library-path hidden></p>
      <div class="library-status">
        <p id="library-status" role="status" data-library-status>Choose a folder to browse its recordings.</p>
        <progress aria-labelledby="library-status" data-library-progress hidden></progress>
      </div>
    </div>
    <div class="library-table" hidden>
      <table aria-label="Library recordings">
        <thead><tr>${headings.map(([column, label]) =>
          `<th scope="col" data-sort="${column}"><button type="button" aria-label="${label}">${label}<span aria-hidden="true"></span></button></th>`,
        ).join("")}</tr></thead>
        <tbody></tbody>
      </table>
    </div>`;

  const pick = required<HTMLButtonElement>(host, "[data-library-pick]");
  const refresh = required<HTMLButtonElement>(host, "[data-library-refresh]");
  const status = required<HTMLElement>(host, "[data-library-status]");
  const progress = required<HTMLProgressElement>(host, "[data-library-progress]");
  const pathLabel = required<HTMLElement>(host, "[data-library-path]");
  const table = required<HTMLElement>(host, ".library-table");
  const body = required<HTMLTableSectionElement>(table, "tbody");
  const headers = table.querySelectorAll<HTMLTableCellElement>("[data-sort]");
  const expandedModels = new Set<string>();
  let root: string | null = null;
  let groups: LibraryGroup[] = [];
  let sort: SortColumn = "latest";
  let descending = true;
  let browsing = false;
  let scanning = false;
  let opening: string | null = null;

  function renderRows(focusModel?: string): void {
    for (const header of headers) {
      const active = header.dataset.sort === sort;
      if (active) header.setAttribute("aria-sort", descending ? "descending" : "ascending");
      else header.removeAttribute("aria-sort");
      required(header, "span").textContent = active ? (descending ? "↓" : "↑") : "";
    }

    const fragment = document.createDocumentFragment();
    let focusButton: HTMLButtonElement | undefined;
    const direction = descending ? -1 : 1;
    const orderedGroups = groups.slice().sort((a, b) =>
      direction * (compareGroups(a, b, sort) || filenames.compare(a.model, b.model)),
    );
    for (const group of orderedGroups) {
      const expanded = expandedModels.has(group.model);
      const row = appendRow(fragment, "library-model-row");
      const modelButton = addRowButton(row, group.model, expanded ? "chevronLeft" : "chevronRight");
      modelButton.setAttribute("aria-expanded", String(expanded));
      if (group.model === focusModel) focusButton = modelButton;
      modelButton.addEventListener("click", () => {
        if (expanded) expandedModels.delete(group.model);
        else expandedModels.add(group.model);
        renderRows(group.model);
      });
      appendCell(row, String(group.files.length));
      appendCell(row, formatDate(group.latestMs));
      appendSize(row, group.totalBytes);
      if (!expanded) continue;

      const duplicates = new Set<string>();
      const seen = new Set<string>();
      for (const { name } of group.files) {
        if (seen.has(name)) duplicates.add(name);
        seen.add(name);
      }
      const orderedFiles = group.files.slice().sort((a, b) =>
        direction * (compareFiles(a, b, sort) || filenames.compare(a.name, b.name)
          || filenames.compare(a.path, b.path)),
      );
      for (const file of orderedFiles) {
        const fileRow = appendRow(fragment, "library-file-row");
        const fileButton = addRowButton(fileRow, file.name, "file");
        const compareButton = document.createElement("button");
        compareButton.type = "button";
        compareButton.className = "library-compare";
        compareButton.textContent = "Compare";
        compareButton.setAttribute("aria-label", `Compare ${file.name}`);
        fileButton.parentElement?.append(compareButton);
        fileButton.title = file.path;
        if (duplicates.has(file.name) && root) {
          const parent = file.path.slice(root.length).replace(/^[/\\]+/, "").split(/[/\\]/).slice(0, -1);
          const label = document.createElement("span");
          label.className = "library-relative-path";
          label.textContent = parent.join(" / ") || "Library folder";
          fileButton.setAttribute("aria-description", label.textContent);
          compareButton.setAttribute("aria-description", label.textContent);
          fileButton.parentElement?.append(label);
        }
        fileButton.addEventListener("click", () => void openRecording(file, "primary", fileButton));
        compareButton.addEventListener("click", () => void openRecording(file, "compare", compareButton));
        appendCell(fileRow, "");
        appendCell(fileRow, formatDate(file.modifiedMs));
        appendSize(fileRow, file.sizeBytes);
      }
    }
    body.replaceChildren(fragment);
    focusButton?.focus({ preventScroll: true });
  }

  async function openRecording(file: LibraryFile, role: LogRole, button: HTMLButtonElement): Promise<void> {
    if (opening) return;
    opening = role === "compare" ? `Opening ${file.name} for comparison…` : `Opening ${file.name}…`;
    updateStatus();
    button.disabled = true;
    try {
      await onOpen(file.path, role);
    } catch (error) {
      onError(`Could not open ${file.name}. ${describeError(error)}`);
    } finally {
      opening = null;
      button.disabled = false;
      updateStatus();
    }
  }

  function updateStatus(): void {
    const activity = [scanning ? "Scanning library…" : null, opening].filter(Boolean).join(" ");
    progress.hidden = !activity;
    if (activity) {
      status.textContent = activity;
      return;
    }
    const count = groups.reduce((total, group) => total + group.files.length, 0);
    status.textContent = !root ? "Choose a folder to browse its recordings."
      : count === 0 ? "This folder contains no CSV or text LOG recordings."
      : `${count} ${count === 1 ? "log" : "logs"} · ${groups.length} ${groups.length === 1 ? "model" : "models"}`;
  }

  async function browseLibrary(getFolder: () => Promise<string | null>, restore = false, refreshIndex = false): Promise<void> {
    if (browsing) return;
    browsing = true;
    pick.disabled = true;
    refresh.disabled = true;
    try {
      const path = await getFolder();
      if (!path) return;
      scanning = true;
      updateStatus();
      const scanned = await invoke<LibraryGroup[]>("scan_library", { path });
      if (root !== path) expandedModels.clear();
      root = path;
      groups = scanned;
      pathLabel.textContent = path;
      pathLabel.title = path;
      pathLabel.hidden = false;
      table.hidden = groups.length === 0;
      renderRows();
      try { localStorage.setItem(storageKey, path); } catch { /* The folder stays open for this session. */ }
      onScanned(path, refreshIndex);
    } catch (error) {
      if (!restore) onError(`Could not open the library. ${describeError(error)}`);
    } finally {
      browsing = false;
      scanning = false;
      pick.disabled = false;
      refresh.disabled = root === null;
      updateStatus();
    }
  }

  for (const header of headers) {
    required(header, "button").addEventListener("click", () => {
      const column = header.dataset.sort as SortColumn;
      descending = sort === column ? !descending : column !== "name";
      sort = column;
      renderRows();
    });
  }
  pick.addEventListener("click", () => {
    if (!isTauri()) {
      onError("Open the desktop app to choose a local library folder.");
      return;
    }
    void browseLibrary(async () => {
      const folder = await open({ directory: true, title: "Open library", defaultPath: root ?? undefined });
      return typeof folder === "string" ? folder : null;
    });
  });
  const refreshLibrary = () => void browseLibrary(async () => root, false, true);
  refresh.addEventListener("click", refreshLibrary);

  if (isTauri()) {
    try {
      const previous = localStorage.getItem(storageKey);
      if (previous) void browseLibrary(async () => previous, true);
    } catch { /* The folder picker is available without WebView storage. */ }
  }
  return { refresh: refreshLibrary };
}

function compareGroups(a: LibraryGroup, b: LibraryGroup, sort: SortColumn): number {
  switch (sort) {
    case "count": return a.files.length - b.files.length;
    case "latest": return (a.latestMs ?? 0) - (b.latestMs ?? 0);
    case "size": return a.totalBytes - b.totalBytes;
    case "name": return 0;
  }
}

function compareFiles(a: LibraryFile, b: LibraryFile, sort: SortColumn): number {
  if (sort === "latest") return (a.modifiedMs ?? 0) - (b.modifiedMs ?? 0);
  if (sort === "size") return a.sizeBytes - b.sizeBytes;
  return 0;
}

function formatDate(ms: number | null): string {
  return ms === null ? "" : dates.format(ms);
}

function appendRow(parent: DocumentFragment, className: string): HTMLTableRowElement {
  const row = document.createElement("tr");
  row.className = className;
  parent.append(row);
  return row;
}

function appendCell(row: HTMLTableRowElement, value: string): HTMLTableCellElement {
  const cell = row.insertCell();
  cell.textContent = value;
  return cell;
}

function appendSize(row: HTMLTableRowElement, bytes: number): void {
  const cell = appendCell(row, `${(bytes / 1048576).toFixed(1)} MB`);
  cell.title = `${bytes.toLocaleString()} bytes`;
}

function addRowButton(row: HTMLTableRowElement, label: string, glyph: "chevronLeft" | "chevronRight" | "file"): HTMLButtonElement {
  const cell = row.insertCell();
  const button = document.createElement("button");
  button.type = "button";
  button.innerHTML = icon(glyph);
  button.append(label);
  cell.append(button);
  return button;
}
