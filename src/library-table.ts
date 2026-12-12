import { branches, classificationLabel, compareGroups, compareRecordings, isOtherFormat, recordingBranch, recordingDays } from "./library-model";
import type { LibraryPreviewSelection, LibraryRecordingMetadata, SortColumn, VisibleGroup } from "./library-model";
import { durationLabel, fileSize, timestampLabel } from "./library-format";
import { icon } from "./ui";

export type LibraryLayout = "grouped" | "list";
const dates = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const listHeadings = [
  ["name", "Filename"], [null, "Aircraft"], [null, "Type"], ["recorded", "Recorded"], ["modified", "Modified"], ["size", "Size"],
] as const;

export function renderLibraryHeadings(header: HTMLTableRowElement, layout: LibraryLayout, sort: SortColumn, descending: boolean): void {
  header.hidden = layout === "grouped";
  if (header.hidden) {
    header.replaceChildren();
    return;
  }
  const columnFocused = header.querySelector("[data-sort] button:focus")?.parentElement?.dataset.sort;
  header.replaceChildren(...listHeadings.map(([column, label]) => {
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
  expansion: Map<string, boolean>;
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
      let firstBranch = true;
      for (const branch of branches) {
        const files = ordered.filter(file => recordingBranch(file) === branch.id);
        if (!files.length) continue;
        const key = JSON.stringify([entry.group.model, branch.id]);
        const branchExpanded = state.revealing || (state.expansion.get(key) ?? firstBranch);
        firstBranch = false;
        fragment.append(makeBranchRow(key, branch.name, branchExpanded, files.length, false));
        if (!branchExpanded) continue;
        for (const day of recordingDays(files, state.sort, state.descending)) {
          const dayKey = JSON.stringify([entry.group.model, branch.id, day.date]);
          const dayExpanded = state.revealing || (state.expansion.get(dayKey) ?? day.latest);
          fragment.append(makeBranchRow(dayKey, day.date || "Unknown date", dayExpanded, day.files.length, true));
          if (!dayExpanded) continue;
          for (const file of day.files) {
            fragment.append(makeFileRow(file, entry.duplicates.has(file.name), state));
            paths.push(file.path);
          }
        }
      }
    }
  }
  body.replaceChildren(fragment);
  if (focused) body.querySelector<HTMLElement>(`[data-library-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  return paths;
}

export function highlightLibraryRows(body: HTMLElement, selected: Set<string>, preferredPath: string | null, count: number): void {
  for (const row of body.querySelectorAll<HTMLTableRowElement>("[data-library-file]")) {
    const path = row.dataset.libraryFile!;
    const checked = selected.has(path);
    row.classList.toggle("is-selected", checked);
    row.classList.toggle("is-previewing", path === preferredPath);
    row.querySelector("[data-library-preview-file]")?.setAttribute("aria-current", String(path === preferredPath));
    const check = row.querySelector<HTMLInputElement>("[data-library-select]");
    if (check) check.checked = checked;
    const compare = row.querySelector<HTMLButtonElement>("[data-library-compare]")!;
    const others = count - Number(checked);
    const name = row.querySelector("[data-library-filename]")!.textContent;
    compare.title = !count ? "Compare with the recording open in Telemetry"
      : !others ? "Check another recording or click Compare on a different row"
      : `Use ${name} as primary and compare with ${others} checked ${others === 1 ? "log" : "logs"}`;
  }
}

function makeGroupRow(entry: VisibleGroup, expanded: boolean, archive: boolean): HTMLTableRowElement {
  const { group } = entry;
  const row = document.createElement("tr");
  row.className = "library-model-row";
  row.dataset.libraryModel = group.model;
  const cell = row.insertCell();
  const button = makeTreeButton(group.model, expanded, "plane");
  if (!entry.files.length) button.disabled = true;
  button.dataset.libraryModelToggle = group.model;
  button.dataset.libraryFocus = `model:${group.model}`;
  const main = document.createElement("div");
  main.className = "library-row-main";
  main.append(button);
  if (!archive || group.aircraftArchived) main.append(moreButton(group.model, `group-menu:${group.model}`));
  cell.append(main);
  appendCount(row, entry.files.length);
  return row;
}

function appendCount(row: HTMLTableRowElement, count: number) {
  appendCell(row, count + (count === 1 ? " log" : " logs")).className = "library-count";
}

function makeBranchRow(key: string, label: string, expanded: boolean, count: number, day: boolean): HTMLTableRowElement {
  const row = document.createElement("tr");
  row.className = day ? "library-day-row" : "library-branch-row";
  const button = makeTreeButton(label, expanded, day ? "calendar" : "folder");
  if (day) button.dataset.libraryDay = key;
  else button.dataset.libraryBranch = key;
  button.dataset.libraryFocus = `branch:${key}`;
  row.insertCell().append(button);
  appendCount(row, count);
  return row;
}

function previewButton(file: LibraryPreviewSelection, grouped: boolean): HTMLButtonElement {
  const button = makeButton("", "library-file-preview");
  button.dataset.libraryPreviewFile = "";
  button.dataset.libraryFocus = `preview:${file.path}`;
  button.title = file.path;
  const meta = file.metadata;
  if (grouped && meta?.displayInterval) {
    const timing = meta.displayInterval;
    const summary = document.createElement("span");
    summary.className = "library-file-summary";
    const range = document.createElement("span");
    range.textContent = timing.startTimestamp ? timestampLabel(timing.startTimestamp, false) : "Time unavailable";
    const badge = document.createElement("span");
    const count = meta.flightCount;
    badge.textContent = count > 1 ? count + " flights" : durationLabel(timing.durationSeconds);
    badge.className = count > 1 ? "library-flight-count" : "library-duration";
    if (count === 0 && recordingBranch(file) === "flights") badge.textContent = "Log · " + badge.textContent;
    summary.append(range);
    if (count > 1 || timing.durationSeconds !== null) summary.append(badge);
    button.append(summary);
  }
  const name = document.createElement("span");
  name.dataset.libraryFilename = "";
  name.textContent = file.name;
  button.append(name);
  return button;
}

function makeFileRow(file: LibraryPreviewSelection, duplicate: boolean, state: RowsState): HTMLTableRowElement {
  const row = document.createElement("tr");
  row.className = "library-file-row";
  row.dataset.libraryFile = file.path;
  const grouped = state.layout === "grouped";
  const first = row.insertCell();
  if (grouped) first.colSpan = 2;
  const main = document.createElement("div");
  main.className = "library-row-main";
  const select = document.createElement("input");
  select.type = "checkbox";
  select.dataset.librarySelect = "";
  select.setAttribute("aria-label", `Select ${file.name}`);
  select.title = state.archive ? "Check to compare, restore or classify logs" : "Check to compare, archive or classify logs";
  select.dataset.libraryFocus = `select:${file.path}`;
  const preview = previewButton(file, grouped);
  const open = makeButton("", "library-open-file");
  open.innerHTML = icon("open");
  open.setAttribute("aria-label", `Open recording ${file.name}`);
  open.dataset.libraryOpen = "";
  open.dataset.libraryFocus = `open:${file.path}`;
  open.title = "Open recording";
  const compare = makeButton("", "library-compare");
  compare.innerHTML = icon("compare");
  compare.dataset.libraryCompare = "";
  compare.dataset.libraryFocus = `compare:${file.path}`;
  compare.setAttribute("aria-label", `Compare ${file.name}`);
  const more = moreButton(file.name, `file-menu:${file.path}`);
  const mark = document.createElement("span");
  mark.className = "library-file-mark";
  mark.innerHTML = icon("file");
  mark.append(select);
  main.append(mark, preview, open, compare, more);
  first.append(main);
  const notes = [];
  if (duplicate) {
    const parent = (file.originalRelativePath ?? "").split(/[/\\]/u).slice(0, -1);
    const label = parent.join(" / ") || "Library folder";
    notes.push(label);
    for (const control of [preview, open, compare, more, select]) control.setAttribute("aria-description", label);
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
    preview.append(detail);
  }
  if (state.layout === "list") {
    appendCell(row, file.model);
    appendCell(row, classificationLabel(file), file.metadata?.detail ?? undefined);
    appendRecorded(row, file.metadata);
    appendCell(row, file.modifiedMs === null ? "—" : timestampLabel(dates.format(file.modifiedMs)));
    appendCell(row, fileSize(file.sizeBytes), `${file.sizeBytes.toLocaleString()} bytes`);
  }
  return row;
}

function makeButton(label: string, className: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  return button;
}

function makeTreeButton(label: string, expanded: boolean, kind: "plane" | "folder" | "calendar"): HTMLButtonElement {
  const button = makeButton("", "library-tree-toggle");
  button.innerHTML = icon("chevronRight") + icon(kind);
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
  const date = meta?.recordedStart;
  const cell = appendCell(row, date ? timestampLabel(date) : meta ? "Unknown" : "—");
  if (!date) cell.classList.add("library-time-missing");
}
