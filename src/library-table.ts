import { branches, classificationLabel, compareGroups, compareRecordings, isOtherFormat, recordingBranch } from "./library-model";
import type { LibraryPreviewSelection, LibraryRecordingMetadata, SortColumn, VisibleGroup } from "./library-model";
import { icon } from "./ui";

export type LibraryLayout = "grouped" | "list";
const dates = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const groupedHeadings = [
  ["name", "Model / Log"], ["count", "Logs"], ["recorded", "Recorded"], ["modified", "Modified"], ["size", "Size"],
] as const;
const listHeadings = [
  ["name", "Filename"], [null, "Aircraft"], [null, "Type"], ["recorded", "Recorded"], ["modified", "Modified"], ["size", "Size"],
] as const;

export function renderLibraryHeadings(header: HTMLTableRowElement, layout: LibraryLayout, sort: SortColumn, descending: boolean): void {
  const headings = layout === "grouped" ? groupedHeadings : listHeadings;
  const columnFocused = header.querySelector("[data-sort] button:focus")?.parentElement?.dataset.sort;
  header.replaceChildren(...headings.map(([column, label]) => {
    const cell = document.createElement("th");
    cell.scope = "col";
    if (!column) {
      cell.textContent = label;
      return cell;
    }
    cell.dataset.sort = column;
    if (column === sort) cell.setAttribute("aria-sort", descending ? "descending" : "ascending");
    const button = makeButton(label, "");
    button.setAttribute("aria-label", label);
    if (column === "modified") button.title = "Filesystem modification time";
    if (column === "recorded") button.title = "Time recorded in the log. Unknown dates appear last, ordered by Modified.";
    const arrow = document.createElement("span");
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = column === sort ? (descending ? "↓" : "↑") : "↕";
    button.append(arrow);
    cell.append(button);
    return cell;
  }));
  if (columnFocused) header.querySelector<HTMLElement>(`[data-sort="${columnFocused}"] button`)?.focus({ preventScroll: true });
}

interface RowsState {
  layout: LibraryLayout;
  sort: SortColumn;
  descending: boolean;
  archive: boolean;
  revealing: boolean;
  expanded: Set<string>;
  collapsedBranches: Set<string>;
  selected: Set<string>;
  preferredPath: string | null;
}

export function renderLibraryRows(body: HTMLTableSectionElement, groups: VisibleGroup[], state: RowsState): string[] {
  const focused = document.activeElement instanceof HTMLElement && body.contains(document.activeElement)
    ? document.activeElement.dataset.libraryFocus : undefined;
  const fragment = document.createDocumentFragment();
  const paths: string[] = [];
  const direction = state.descending ? -1 : 1;
  const sortFiles = (a: LibraryPreviewSelection, b: LibraryPreviewSelection) => compareRecordings(a, b, state.sort, direction);
  if (state.layout === "list") {
    const rows = groups.flatMap(group => group.files.map(file => ({ file, duplicate: group.duplicates.has(file.name) })));
    rows.sort((a, b) => sortFiles(a.file, b.file));
    for (const { file, duplicate } of rows) {
      fragment.append(makeFileRow(file, duplicate, state));
      paths.push(file.path);
    }
  } else {
    groups.sort((a, b) => compareGroups(a, b, state.sort, direction));
    for (const entry of groups) {
      const isExpanded = state.revealing || state.expanded.has(entry.group.model);
      fragment.append(makeGroupRow(entry, isExpanded, state.archive));
      if (!isExpanded) continue;
      const ordered = entry.files.slice().sort(sortFiles);
      for (const branch of branches) {
        const files = ordered.filter(file => recordingBranch(file) === branch.id);
        if (!files.length) continue;
        const key = JSON.stringify([entry.group.model, branch.id]);
        const branchExpanded = state.revealing || !state.collapsedBranches.has(key);
        fragment.append(makeBranchRow(key, branch.name, branchExpanded, files.length));
        if (!branchExpanded) continue;
        for (const file of files) {
          fragment.append(makeFileRow(file, entry.duplicates.has(file.name), state));
          paths.push(file.path);
        }
      }
    }
  }
  body.replaceChildren(fragment);
  if (focused) body.querySelector<HTMLElement>(`[data-library-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  return paths;
}

export function highlightLibraryRows(body: HTMLElement, selected: Set<string>, preferredPath: string | null): void {
  for (const row of body.querySelectorAll<HTMLTableRowElement>("[data-library-file]")) {
    const path = row.dataset.libraryFile!;
    const checked = selected.has(path);
    row.classList.toggle("is-selected", checked);
    row.classList.toggle("is-previewing", checked && path === preferredPath);
    const check = row.querySelector<HTMLInputElement>("[data-library-select]");
    if (check) check.checked = checked;
  }
}

function makeGroupRow(entry: VisibleGroup, expanded: boolean, archive: boolean): HTMLTableRowElement {
  const { group } = entry;
  const row = document.createElement("tr");
  row.className = "library-model-row";
  row.dataset.libraryModel = group.model;
  const cell = row.insertCell();
  const button = makeTreeButton(group.model, expanded);
  if (!entry.files.length) button.disabled = true;
  button.dataset.libraryModelToggle = group.model;
  button.dataset.libraryFocus = `model:${group.model}`;
  const main = document.createElement("div");
  main.className = "library-row-main";
  main.append(button);
  if (!archive || group.aircraftArchived) main.append(moreButton(group.model, `group-menu:${group.model}`));
  cell.append(main);
  appendCell(row, String(entry.files.length));
  appendRecorded(row, entry.latestRecorded);
  appendModified(row, entry.latestModified);
  appendSize(row, entry.totalBytes);
  return row;
}

function makeBranchRow(key: string, label: string, expanded: boolean, count: number): HTMLTableRowElement {
  const row = document.createElement("tr");
  row.className = "library-branch-row";
  const button = makeTreeButton(label, expanded);
  button.dataset.libraryBranch = key;
  button.dataset.libraryFocus = `branch:${key}`;
  row.insertCell().append(button);
  appendCell(row, String(count));
  row.insertCell().colSpan = 3;
  return row;
}

function makeFileRow(file: LibraryPreviewSelection, duplicate: boolean, state: RowsState): HTMLTableRowElement {
  const row = document.createElement("tr");
  row.className = "library-file-row";
  row.dataset.libraryFile = file.path;
  const selected = state.selected.has(file.path);
  row.classList.toggle("is-selected", selected);
  row.classList.toggle("is-previewing", selected && state.preferredPath === file.path);
  const first = row.insertCell();
  const main = document.createElement("div");
  main.className = "library-row-main";
  const select = document.createElement("input");
  select.type = "checkbox";
  select.dataset.librarySelect = "";
  select.checked = selected;
  select.setAttribute("aria-label", `Select ${file.name}`);
  select.title = "Select recording for preview or batch actions";
  select.dataset.libraryFocus = `select:${file.path}`;
  const open = makeButton(file.name, "library-open-file");
  open.dataset.libraryOpen = "";
  open.dataset.libraryFocus = `open:${file.path}`;
  open.title = file.path;
  const compare = makeButton("Compare", "library-compare");
  compare.dataset.libraryCompare = "";
  compare.dataset.libraryFocus = `compare:${file.path}`;
  compare.setAttribute("aria-label", `Compare ${file.name}`);
  const more = moreButton(file.name, `file-menu:${file.path}`);
  main.append(select, open, compare, more);
  first.append(main);
  const notes = [];
  if (duplicate) {
    const parent = (file.originalRelativePath ?? "").split(/[/\\]/u).slice(0, -1);
    const label = parent.join(" / ") || "Library folder";
    notes.push(label);
    for (const control of [open, compare, more, select]) control.setAttribute("aria-description", label);
  }
  if (state.layout === "grouped" && (recordingBranch(file) === "other" || file.classificationOverride
    || file.metadata?.classification === "tentative" || file.metadata?.classification === "generic")) {
    notes.push(classificationLabel(file));
  }
  if (file.classificationOverride && isOtherFormat(file)) {
    notes.push(file.metadata?.classification === "generic" ? "Generic numeric" : "Unreadable / unsupported");
  }
  if (file.moved) notes.push("Moved");
  if (notes.length) {
    const detail = document.createElement("span");
    detail.className = "library-file-note";
    detail.textContent = notes.join(" · ");
    detail.title = file.metadata?.detail || detail.textContent;
    first.append(detail);
  }
  if (state.layout === "list") {
    appendCell(row, file.model);
    appendCell(row, classificationLabel(file), file.metadata?.detail ?? undefined);
  } else appendCell(row, "");
  appendRecorded(row, file.metadata);
  appendModified(row, file.modifiedMs);
  appendSize(row, file.sizeBytes);
  return row;
}

function makeButton(label: string, className: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  return button;
}

function makeTreeButton(label: string, expanded: boolean): HTMLButtonElement {
  const button = makeButton("", "library-tree-toggle");
  button.innerHTML = icon("chevronRight");
  button.append(label);
  button.setAttribute("aria-expanded", String(expanded));
  return button;
}

function moreButton(label: string, key: string): HTMLButtonElement {
  const button = makeButton("⋯", "library-more");
  button.dataset.libraryMore = "";
  button.dataset.libraryFocus = key;
  button.setAttribute("aria-label", `Actions for ${label}`);
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  return button;
}

function appendCell(row: HTMLTableRowElement, value: string, title?: string): HTMLTableCellElement {
  const cell = row.insertCell();
  cell.textContent = value;
  if (title) cell.title = title;
  return cell;
}

function appendRecorded(row: HTMLTableRowElement, meta: LibraryRecordingMetadata | null): void {
  const date = meta?.recordedStart?.replace("T", " ");
  const text = date?.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?/u)?.[0] ?? date;
  const cell = appendCell(row, text || (meta ? "Unknown" : "—"), date ?? undefined);
  if (!date) cell.classList.add("library-time-missing");
}

function appendModified(row: HTMLTableRowElement, ms: number | null): void {
  appendCell(row, ms === null ? "—" : dates.format(ms));
}

function appendSize(row: HTMLTableRowElement, bytes: number): void {
  const text = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB`
    : bytes >= 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${bytes.toLocaleString()} B`;
  appendCell(row, text, `${bytes.toLocaleString()} bytes`);
}
