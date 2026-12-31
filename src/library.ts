import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  activeFilterCount, canMove, libraryComparison, libraryScanPlan, matchesRecording, noFilters, summarizeGroup,
} from "./library-model";
import type {
  LibraryFilters, LibraryFlyingSite, LibraryGroup, LibraryOpenRequest, LibraryPreviewSelection, LibraryRecordingMetadata, SortColumn,
} from "./library-model";
import {
  actionLabels, confirmLibraryMoves, mountLibraryMenu, runLibraryAction, showActionResults,
} from "./library-actions";
import type { LibraryAction, MenuItem } from "./library-actions";
import { highlightLibraryRows, renderLibraryHeadings, renderLibraryRows } from "./library-table";
import type { LibraryLayout } from "./library-table";
import { libraryMarkup } from "./library-markup";
import { libraryMonitor } from "./trends/watch";
import { describeError, required } from "./ui";
import "./library.css";

const storageKey = "rusty-log-explorer.library-root";
// Keep progress and preview prioritization between requests. Native code
// schedules the actual reads and decodes using live resource availability.
const metadataBatchSize = Math.max(16, navigator.hardwareConcurrency || 1);

type LibraryView = "active" | "archive";

interface LibraryOptions {
  opening: (path: string) => () => void;
  mountPreview: (host: HTMLElement, onSummary: (file: LibraryPreviewSelection, summary: LibraryRecordingMetadata) => void) =>
    { select: (selection: LibraryPreviewSelection | null, explicit: boolean) => void; refreshUnits: () => void };
  invalidateMembership: () => void;
  onPassiveChange: (path: string, probe: boolean) => void;
  getFlyingSites: () => readonly LibraryFlyingSite[];
  matchSite: (metadata: LibraryRecordingMetadata, file: LibraryPreviewSelection) => string | number | null;
}

export function mountLibrary(
  host: HTMLElement,
  onOpen: (request: LibraryOpenRequest) => Promise<void>,
  onError: (message: string) => void,
  onScanned: (path: string, trigger: "library" | "refresh" | "archive") => void,
  options: LibraryOptions,
) {
  host.innerHTML = libraryMarkup;
  const find = <T extends Element>(selector: string) => required<T>(host, selector);
  const pick = find<HTMLButtonElement>("[data-library-pick]");
  const refresh = find<HTMLButtonElement>("[data-library-refresh]");
  const status = find<HTMLElement>("[data-library-status]");
  const monitor = libraryMonitor(options.onPassiveChange, find("[data-library-monitor]"));
  const passiveError = find<HTMLElement>("[data-library-passive-error]");
  const progress = find<HTMLProgressElement>("[data-library-progress]");
  const pathLabel = find<HTMLElement>("[data-library-path]");
  const analysisLabel = find<HTMLElement>("[data-library-analysis]");
  const workspace = find<HTMLElement>("[data-library-workspace]");
  const navigation = find<HTMLElement>("[data-library-navigation]");
  const sortField = find<HTMLSelectElement>("[data-library-sort]");
  const direction = find<HTMLButtonElement>("[data-library-direction]");
  const clearSelection = find<HTMLButtonElement>("[data-clear-selection]");
  const header = find<HTMLTableRowElement>("thead tr");
  const table = find<HTMLElement>(".library-table");
  const body = find<HTMLTableSectionElement>("tbody");
  const empty = find<HTMLElement>("[data-library-empty]");
  const previewHost = find<HTMLElement>("[data-library-preview]");
  const resultHost = find<HTMLElement>("[data-library-result]");
  const menu = mountLibraryMenu(find("[data-library-menu]"), () => {
    if (rowsDirty) scheduleRows();
  });
  const dialog = find<HTMLDialogElement>("[data-library-move-dialog]");
  const preview = options.mountPreview(previewHost, (file, summary) => {
    const current = matchingFiles.get(file.path);
    if (file.settings !== current?.settings) return;
    const source = file.settings.files.find(entry => entry.path === file.path);
    if (!source || !source.archived || source.metadata) return;
    current.metadata = source.metadata = summary;
    scheduleRows();
  });
  const search = find<HTMLInputElement>("[data-library-search]");
  const filterPanel = find<HTMLDetailsElement>("[data-library-filters]");
  const gpsFilter = find<HTMLInputElement>("[data-library-gps]");
  const formatFilter = find<HTMLInputElement>("[data-library-hide-other]");
  const siteFilter = find<HTMLSelectElement>("[data-library-site]");
  const fromFilter = find<HTMLInputElement>("[data-library-from]");
  const toFilter = find<HTMLInputElement>("[data-library-to]");
  const filterChips = find<HTMLElement>("[data-library-filter-chips]");
  const dateLabel = find<HTMLElement>("[data-library-date-label]");
  const dateError = find<HTMLElement>("[data-library-date-error]");
  const filterCount = find<HTMLElement>("[data-library-filter-count]");
  const batch = find<HTMLButtonElement>("[data-library-batch]");
  const viewButtons = host.querySelectorAll<HTMLButtonElement>("[data-library-view]");
  const layoutButtons = host.querySelectorAll<HTMLButtonElement>("[data-library-layout]");

  const expanded = { active: new Set<string>(), archive: new Set<string>() };
  const expansion = { active: new Map<string, boolean>(), archive: new Map<string, boolean>() };
  const selected = new Set<string>();
  let root: string | null = null;
  let groups: LibraryGroup[] = [];
  let matchingFiles = new Map<string, LibraryPreviewSelection>();
  let displayedPaths: string[] = [];
  let preferredPath: string | null = null;
  let selectionAnchor: string | null = null;
  let previewSelection: LibraryPreviewSelection | null = null;
  let view: LibraryView = "active";
  let layout: LibraryLayout = "grouped";
  let sort: SortColumn = "recorded";
  let descending = true;
  let filters: LibraryFilters = { ...noFilters };
  let recordingCount = 0;
  let modelCount = 0;
  let browsing = false;
  let scanning = false;
  let opening: string | null = null;
  let managing: LibraryAction | null = null;
  let analysisRevision = 0;
  let analysisActive = false;
  let renderTimer: number | undefined;
  let rowsDirty = false;
  let lastPreviewClick = -Infinity;
  let passiveRevision = 0;
  let passiveTimer: number | undefined;
  let restoreTimer: number | undefined;

  function updateControls(): void {
    pick.disabled = browsing || managing !== null || opening !== null;
    refresh.disabled = root === null || pick.disabled;
    batch.disabled = scanning || managing !== null || !!batch.hidden;
    sortField.value = sort;
    direction.title = descending ? "Sort ascending" : "Sort descending";
    direction.setAttribute("aria-label", direction.title);
    direction.classList.toggle("ascending", !descending);
    for (const button of viewButtons) button.setAttribute("aria-pressed", String(button.dataset.libraryView === view));
    for (const button of layoutButtons) button.setAttribute("aria-pressed", String(button.dataset.libraryLayout === layout));
    const activity = [scanning ? "Scanning library…" : null, opening,
      managing ? (managing === "planMove" ? "Checking proposed moves…" : "Updating library…") : null]
      .filter(Boolean).join(" ");
    if (progress.hidden !== !activity) progress.hidden = !activity;
    const message = activity || (!root ? "Choose a folder to browse its recordings."
      : `${recordingCount} ${recordingCount === 1 ? "log" : "logs"} · ${modelCount} ${modelCount === 1 ? "model" : "models"}`);
    if (status.textContent !== message) status.textContent = message;
  }

  function visibleSelection(): LibraryPreviewSelection[] {
    // Each collapsed group keeps its selected children. Filtered-out children are excluded from actions.
    return [...selected].flatMap(path => {
      const file = matchingFiles.get(path);
      return file ? [file] : [];
    });
  }

  function refreshSelection(explicit = false): void {
    const count = visibleSelection().length;
    highlightLibraryRows(body, selected, preferredPath, count);
    table.classList.toggle("has-selection", selected.size > 0);
    batch.hidden = count === 0;
    clearSelection.hidden = selected.size === 0;
    clearSelection.textContent = count === selected.size ? "Clear" : `Clear all (${selected.size})`;
    batch.disabled = scanning || managing !== null || !!batch.hidden;
    batch.textContent = `${count} selected · Actions ▾`;
    batch.title = view === "archive" ? "Compare, restore or classify checked logs" : "Compare, archive or classify checked logs";
    const next = preferredPath ? matchingFiles.get(preferredPath) ?? null : null;
    if (!explicit && (next === previewSelection || (next && previewSelection && next.path === previewSelection.path
      && next.root === previewSelection.root && next.metadata === previewSelection.metadata
      && next.settings === previewSelection.settings && next.modifiedMs === previewSelection.modifiedMs
      && next.sizeBytes === previewSelection.sizeBytes && next.classificationOverride === previewSelection.classificationOverride
      && next.archived === previewSelection.archived))) return;
    previewSelection = next;
    preview.select(next, explicit);
  }

  function selectPath(path: string, mode: "single" | "toggle" | "range"): void {
    if (mode === "single") {
      preferredPath = path;
    } else {
      if (mode === "toggle") {
        if (!selected.delete(path)) selected.add(path);
        selectionAnchor = path;
      } else {
        const first = displayedPaths.indexOf(selectionAnchor ?? "");
        const last = displayedPaths.indexOf(path);
        selected.clear();
        if (first >= 0 && last >= 0) {
          for (const entry of displayedPaths.slice(Math.min(first, last), Math.max(first, last) + 1)) selected.add(entry);
        } else selected.add(path);
      }
      if (selected.has(path)) preferredPath = path;
    }
    refreshSelection(mode === "single");
  }

  function resetSelection(): void {
    selected.clear();
    preferredPath = null;
    selectionAnchor = null;
  }

  function replaceGroups(scanned: LibraryGroup[]): void {
    groups = scanned;
    analysisActive = groups.some(group => group.files.some(file => !file.archived && !file.metadata));
    // Only a scan can retire checks. Filtering or collapsing a branch must
    // leave its checked paths available when the user returns to them.
    const remaining = new Set(groups.flatMap(group => group.files.filter(file => !!file.archived === (view === "archive"))
      .map(file => file.path)));
    for (const path of selected) if (!remaining.has(path)) selected.delete(path);
    if (selectionAnchor && !remaining.has(selectionAnchor)) selectionAnchor = null;
    if (preferredPath && !remaining.has(preferredPath)) preferredPath = visibleSelection().at(-1)?.path ?? null;
  }

  function isFiltering(): boolean {
    return !!search.value.trim() || activeFilterCount(filters) > 0;
  }

  function renderRows(): void {
    rowsDirty = true;
    if (renderTimer !== undefined) window.clearTimeout(renderTimer);
    renderTimer = undefined;
    if (menu.isOpen()) return;
    rowsDirty = false;
    const terms = search.value.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean);
    const revealing = isFiltering();
    const archive = view === "archive";
    const visible = [];
    let total = 0;
    let models = 0;
    matchingFiles = new Map();
    if (root) {
      for (const group of groups) {
        const files = [];
        let modelTotal = 0;
        for (const file of group.files) {
          if (!!file.archived !== archive) continue;
          modelTotal++;
          const entry: LibraryPreviewSelection = {
            ...file, root, model: group.model, settings: group,
          };
          if (dateError.hidden && matchesRecording(entry, terms, filters, options.matchSite)) {
            files.push(entry);
            matchingFiles.set(file.path, entry);
          }
        }
        if (modelTotal || (archive && group.aircraftArchived)) models++;
        total += modelTotal;
        if (files.length || (archive && group.aircraftArchived && !revealing)) visible.push(summarizeGroup(group, files));
      }
    }
    recordingCount = revealing ? matchingFiles.size : total;
    modelCount = revealing ? visible.length : models;
    table.dataset.layout = layout;
    table.hidden = !visible.length;
    workspace.dataset.layout = layout;
    navigation.hidden = previewHost.hidden = !root;
    const scrollTop = table.scrollTop;
    displayedPaths = renderLibraryRows(body, visible, {
      layout, sort, descending, archive, revealing, expanded: expanded[view],
      expansion: expansion[view],
    });
    table.scrollTop = scrollTop;
    empty.hidden = !!visible.length && !(layout === "list" && !displayedPaths.length);
    empty.textContent = revealing
      ? analysisActive ? "Checking recordings for matches…" : "No recordings match the current search and filters."
      : archive ? "No archived recordings." : "No active CSV or text LOG recordings.";
    refreshSelection();
    updateControls();
  }

  function scheduleRows(): void {
    rowsDirty = true;
    if (renderTimer !== undefined || menu.isOpen()) return;
    renderTimer = window.setTimeout(() => {
      renderTimer = undefined;
      // Keep the second click on the same row while summaries arrive.
      if (performance.now() - lastPreviewClick < 500) scheduleRows();
      else renderRows();
    }, 220);
  }

  function updateFilters(): void {
    filters = { gps: gpsFilter.checked, hideOther: formatFilter.checked, site: siteFilter.value,
      from: fromFilter.value, to: toFilter.value };
    const count = activeFilterCount(filters);
    filterCount.textContent = String(count);
    filterCount.hidden = count === 0;
    dateError.hidden = !filters.from || !filters.to || filters.to >= filters.from;
    dateLabel.hidden = !!(filters.from || filters.to);
    const chips: string[] = [];
    if (filters.gps) chips.push("GPS only");
    if (filters.hideOther) chips.push("Hide generic and unreadable");
    if (filters.site) chips.push(siteFilter.selectedOptions[0]?.text ?? "Flying site");
    if (filters.from && filters.to) chips.push(`${filters.from} to ${filters.to}`);
    else if (filters.from) chips.push(`From ${filters.from}`);
    else if (filters.to) chips.push(`Through ${filters.to}`);
    filterChips.replaceChildren(...chips.map(text => {
      const chip = document.createElement("span");
      chip.textContent = text;
      return chip;
    }));
    renderRows();
  }

  function clearFilters(): void {
    gpsFilter.checked = false;
    formatFilter.checked = false;
    siteFilter.value = "";
    fromFilter.value = "";
    toFilter.value = "";
    updateFilters();
  }

  function refreshSites(): void {
    const previous = siteFilter.value;
    siteFilter.replaceChildren(new Option("All flying sites", ""),
      ...options.getFlyingSites().map(site => new Option(site.name.trim() || `Flying site ${site.id}`, String(site.id))));
    if (Array.from(siteFilter.options).some(option => option.value === previous)) siteFilter.value = previous;
    if (previous) updateFilters();
  }

  function watchFolder(path: string): void {
    ++passiveRevision;
    window.clearTimeout(restoreTimer);
    window.clearTimeout(passiveTimer);
    passiveError.hidden = true;
    monitor.start(path);
  }

  // Called only after fleet reconciliation. Do not invoke onScanned: that
  // would trigger another fleet scan and replace active Flight Logs reviews.
  function refreshPassive(path: string): void {
    if (path !== root) return;
    const revision = ++passiveRevision;
    window.clearTimeout(passiveTimer);
    const current = () => path === root && revision === passiveRevision;
    const busy = () => browsing || managing || opening || menu.isOpen()
      || previewHost.querySelector("[data-preview-settings]:not([hidden])")
      || performance.now() - lastPreviewClick < 500;
    async function update() {
      if (!current()) return;
      if (busy()) {
        passiveTimer = window.setTimeout(update, 500);
        return;
      }
      try {
        const scanned = await invoke<LibraryGroup[]>("scan_library", { path, passive: true });
        if (!current()) return;
        if (busy()) {
          passiveTimer = window.setTimeout(update, 500);
          return;
        }
        passiveError.hidden = true;
        // A digest mismatch invalidates the cached summary even for a copy
        // that preserved both size and timestamp. Retire its old chart too.
        if (previewSelection?.metadata && !previewSelection.archived && scanned.some(group =>
          group.files.some(file => file.path === previewSelection?.path && !file.metadata))) {
          preview.select(null, false);
          previewSelection = null;
        }
        replaceGroups(scanned);
        renderRows();
        void analyzeRecordings();
      } catch (error) {
        if (!current()) return;
        passiveError.textContent = `Library update failed. Retrying… ${describeError(error)}`;
        passiveError.hidden = false;
        passiveTimer = window.setTimeout(update, 15000);
      }
    }
    void update();
  }

  async function browseLibrary(getFolder: () => Promise<string | null>, mode: "library" | "restore" | "refresh" | "archive" = "library"): Promise<void> {
    if (browsing || managing !== null || opening) return;
    const refreshIndex = mode === "refresh" || mode === "archive";
    let rollback: (() => void) | undefined;
    browsing = true;
    updateControls();
    try {
      const path = await getFolder();
      if (!path) return;
      if (!refreshIndex) rollback = options.opening(path);
      scanning = true;
      ++analysisRevision;
      menu.close(false);
      updateControls();
      const scanned = await invoke<LibraryGroup[]>("scan_library", { path });
      if (root !== path) {
        for (const sets of [expanded, expansion]) {
          sets.active.clear();
          sets.archive.clear();
        }
        view = "active";
        layout = "grouped";
        sort = "recorded";
        descending = true;
        resetSelection();
      }
      root = path;
      watchFolder(path);
      replaceGroups(scanned);
      pathLabel.textContent = path;
      pathLabel.title = path;
      pathLabel.hidden = false;
      resultHost.hidden = true;
      try { localStorage.setItem(storageKey, path); } catch { /* The folder stays open for this session. */ }
      renderLibraryHeadings(header, layout, sort, descending);
      if (!refreshIndex) {
        search.value = "";
        clearFilters();
      } else renderRows();
      onScanned(path, mode === "restore" ? "library" : mode);
      rollback = undefined;
      void analyzeRecordings();
    } catch (error) {
      rollback?.();
      if (scanning && analysisActive) void analyzeRecordings();
      if (mode === "restore" && !root) {
        passiveError.textContent = `Saved library unavailable. Retrying… ${describeError(error)}`;
        passiveError.hidden = false;
        restoreTimer = window.setTimeout(() => {
          if (!root) void browseLibrary(getFolder, "restore");
        }, 30000);
      } else onError(`Could not open the library. ${describeError(error)}`);
    } finally {
      browsing = false;
      scanning = false;
      updateControls();
    }
  }

  async function analyzeRecordings(): Promise<void> {
    if (!root) return;
    const revision = ++analysisRevision;
    const { cached, archived, pending } = libraryScanPlan(groups);
    const total = pending.size;
    let inspected = 0;
    let failed = 0;
    Object.assign(analysisLabel.dataset, { cached, archived, inspected, pending: total });
    analysisActive = total > 0;
    analysisLabel.hidden = !analysisActive;
    while (revision === analysisRevision && pending.size) {
      analysisLabel.textContent = `Checking recordings · ${total - pending.size} of ${total}`;
      const batchPaths = new Set<string>();
      if (preferredPath && pending.has(preferredPath)) batchPaths.add(preferredPath);
      for (const path of pending.keys()) {
        batchPaths.add(path);
        if (batchPaths.size >= metadataBatchSize) break;
      }
      try {
        const results = await invoke<LibraryRecordingMetadata[]>("library_recording_summaries", { root, paths: [...batchPaths] });
        if (revision !== analysisRevision) return;
        for (const result of results) {
          const file = pending.get(result.path);
          if (file) {
            file.metadata = result;
            inspected++;
          }
        }
      } catch {
        if (revision !== analysisRevision) return;
      }
      for (const path of batchPaths) {
        const file = pending.get(path)!;
        pending.delete(path);
        if (!file.metadata) {
          failed++;
          file.metadata = { path, classification: "unknown", detail: "Analysis unavailable.", recordedStart: null,
            displayInterval: null, recordedDate: null, recordedSortMs: null, hasGps: false, flightCount: 0, canMoveNonFlight: false };
        }
      }
      Object.assign(analysisLabel.dataset, { inspected, pending: pending.size });
      scheduleRows();
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));
    }
    if (revision !== analysisRevision) return;
    analysisActive = false;
    analysisLabel.hidden = failed === 0;
    if (failed) analysisLabel.textContent = `Could not check ${failed} recording${failed === 1 ? "" : "s"}. Refresh to retry.`;
    status.title = `${cached} cached · ${inspected} checked · ${archived} archived`;
    if (!total) return;
    if (performance.now() - lastPreviewClick < 500) scheduleRows();
    else renderRows();
  }

  async function openRecording(file: LibraryPreviewSelection, role: "primary" | "compare" | "solo"): Promise<void> {
    if (opening || browsing || managing !== null) return;
    const request: LibraryOpenRequest | null = role === "compare" ? libraryComparison(file.path, visibleSelection().map(entry => entry.path))
      : { role, path: file.path };
    if (!request) {
      onError("Check another recording or click Compare on a different row. The clicked recording is primary.");
      return;
    }
    preferredPath = file.path;
    refreshSelection();
    opening = request.role === "set" ? `Comparing ${request.paths.length} logs…`
      : role === "compare" ? `Opening ${file.name} for comparison…` : `Opening ${file.name}…`;
    updateControls();
    try {
      await onOpen(request);
    } catch (error) {
      const detail = file.metadata?.classification === "unreadable" ? file.metadata.detail : null;
      onError(request.role === "set" ? `Could not compare logs. ${describeError(error)}`
        : `Could not open ${file.name}. ${detail || describeError(error)}`);
    } finally {
      opening = null;
      updateControls();
    }
  }

  async function manage(action: LibraryAction, paths?: string[], model?: string): Promise<void> {
    if (!root || managing || scanning || opening) return;
    const path = root;
    managing = action;
    let membershipChange = false;
    function changingMembership() {
      membershipChange = true;
      ++analysisRevision;
      options.invalidateMembership();
    }
    updateControls();
    resultHost.hidden = true;
    try {
      if (["archive", "restore", "archiveAircraft", "restoreAircraft"].includes(action)) changingMembership();
      let response = await runLibraryAction(path, action, { files: paths, model });
      if (action === "planMove") {
        if (!response.moves.length) {
          showActionResults(resultHost, path, action, response.results);
          return;
        }
        if (!await confirmLibraryMoves(dialog, path, response)) return;
        managing = "move";
        changingMembership();
        updateControls();
        const excluded = response.results.filter(result => result.status !== "ready");
        response = await runLibraryAction(path, "move", { moves: response.moves });
        response.results.push(...excluded);
      }
      showActionResults(resultHost, path, managing, response.results);
      ++analysisRevision;
      for (const result of response.results) {
        if ((result.status === "moved" || result.status === "restored") && result.destination) {
          if (selected.delete(result.path)) selected.add(result.destination);
          if (preferredPath === result.path) preferredPath = result.destination;
          if (selectionAnchor === result.path) selectionAnchor = result.destination;
        }
      }
      replaceGroups(await invoke<LibraryGroup[]>("scan_library", { path, passive: !membershipChange }));
      if (membershipChange) watchFolder(path);
      renderRows();
    } catch (error) {
      onError(`Could not update the library. ${describeError(error)}`);
    } finally {
      if (membershipChange) onScanned(path, "archive");
      if (action !== "planMove" || membershipChange) void analyzeRecordings();
      managing = null;
      updateControls();
    }
  }

  function openFileMenu(
    files: LibraryPreviewSelection[], anchor: HTMLElement, position?: { x: number; y: number },
    primary = files[0],
  ): void {
    if (!files.length || scanning || managing || opening) return;
    const count = files.length;
    const paths = files.map(file => file.path);
    const items: MenuItem[] = [];
    if (count === 1) {
      items.push({ label: "Open recording", run: () => void openRecording(files[0], "primary") },
        { label: "Compare", run: () => void openRecording(files[0], "compare") });
    } else {
      items.push({ label: "Compare selected logs", title: `Use ${primary.name} as primary`,
        run: () => void openRecording(primary, "compare") });
    }
    if (view === "archive") {
      items.push({ label: count === 1 ? "Restore recording" : `Restore ${count} recordings`, run: () => void manage("restore", paths) });
      const eligible = files.some(canMove);
      const checking = files.some(file => file.metadata === null);
      items.push({ label: actionLabels.planMove, run: () => void manage("planMove", paths), disabled: !eligible,
        title: eligible ? undefined : checking ? "Preview an unindexed archived log to check its ground activity."
          : "Requires an archived, unmoved recording with evidence of ground activity." });
    } else {
      items.push({ label: count === 1 ? actionLabels.archive : `Archive ${count} recordings`, run: () => void manage("archive", paths) });
    }
    for (const action of ["markFlight", "markNonFlight", "useAutomatic"] as const) {
      items.push({ label: actionLabels[action], run: () => void manage(action, paths) });
    }
    menu.open(count === 1 ? files[0].name : `${count} recordings selected`, items, anchor, position);
  }

  function openRowMenu(row: HTMLElement, anchor: HTMLElement, position?: { x: number; y: number }): void {
    if (menu.isOpen() && !position && anchor.getAttribute("aria-expanded") === "true") {
      menu.close();
      return;
    }
    if (row.dataset.libraryFile) {
      const path = row.dataset.libraryFile;
      const file = matchingFiles.get(path);
      if (file) openFileMenu(selected.has(path) ? visibleSelection() : [file], anchor, position, file);
      return;
    }
    if (scanning || managing || opening) return;
    const group = groups.find(entry => entry.model === row.dataset.libraryModel);
    if (!group || (view === "archive" && !group.aircraftArchived)) return;
    const action = view === "archive" ? "restoreAircraft" : "archiveAircraft";
    menu.open(group.model, [{ label: actionLabels[action], run: () => void manage(action, undefined, group.model) }], anchor, position);
  }

  function changeSort(column: SortColumn): void {
    descending = sort === column ? !descending : column !== "name";
    sort = column;
    renderLibraryHeadings(header, layout, sort, descending);
    renderRows();
  }

  sortField.addEventListener("change", () => changeSort(sortField.value as SortColumn));
  direction.addEventListener("click", () => changeSort(sort));
  header.addEventListener("click", event => {
    const column = (event.target as HTMLElement).closest<HTMLElement>("[data-sort]")?.dataset.sort as SortColumn | undefined;
    if (column) changeSort(column);
  });
  clearSelection.addEventListener("click", () => {
    selected.clear();
    selectionAnchor = null;
    refreshSelection();
  });

  body.addEventListener("click", event => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("tr");
    if (!row) return;
    const more = target.closest<HTMLElement>("[data-library-more]");
    if (more) {
      openRowMenu(row, more);
      return;
    }
    const path = row.dataset.libraryFile;
    if (path) {
      const file = matchingFiles.get(path);
      if (!file) return;
      if (target.closest("[data-library-open]")) void openRecording(file, "primary");
      else if (target.closest("[data-library-compare]")) void openRecording(file, "compare");
      else if (target.matches("[data-library-select]") || event.shiftKey || event.ctrlKey || event.metaKey) {
        selectPath(path, event.shiftKey ? "range" : "toggle");
      } else if (event.detail < 2) {
        lastPreviewClick = performance.now();
        selectPath(path, "single");
      }
      return;
    }
    if (isFiltering()) return;
    const toggle = row.querySelector<HTMLButtonElement>(".library-tree-toggle");
    if (!toggle || toggle.disabled) return;
    const { libraryModelToggle: model, libraryBranch, libraryDay } = toggle.dataset;
    if (model !== undefined) {
      if (!expanded[view].delete(model)) expanded[view].add(model);
    } else {
      expansion[view].set((libraryBranch ?? libraryDay)!, toggle.getAttribute("aria-expanded") !== "true");
    }
    renderRows();
  });
  body.addEventListener("dblclick", event => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target as Element;
    if (target.closest("input, .library-file-mark, button:not([data-library-preview-file])")) return;
    const path = target.closest<HTMLElement>("[data-library-file]")?.dataset.libraryFile;
    const file = path && matchingFiles.get(path);
    if (file) void openRecording(file, "solo");
  });
  previewHost.addEventListener("dblclick", event => {
    if (event.button || !(event.target as Element).closest("[data-preview-name]")) return;
    if (previewSelection) void openRecording(previewSelection, "solo");
  });
  body.addEventListener("contextmenu", event => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".library-file-row, .library-model-row");
    if (!row) return;
    const anchor = row.querySelector<HTMLElement>("[data-library-more]");
    if (!anchor) return;
    event.preventDefault();
    const position = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined;
    openRowMenu(row, anchor, position);
  });

  batch.addEventListener("click", () => {
    if (menu.isOpen() && batch.getAttribute("aria-expanded") === "true") menu.close();
    else openFileMenu(visibleSelection(), batch);
  });
  search.addEventListener("input", renderRows);
  for (const control of [gpsFilter, formatFilter, siteFilter, fromFilter, toFilter]) {
    control.addEventListener("change", updateFilters);
  }
  find("[data-library-clear]").addEventListener("click", () => clearFilters());
  document.addEventListener("pointerdown", event => {
    if (filterPanel.open && event.target instanceof Node && !filterPanel.contains(event.target)) filterPanel.open = false;
  });
  document.addEventListener("keydown", event => {
    if (navigation.getClientRects().length === 0 || dialog.open) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      menu.close(false);
      search.focus();
      search.select();
    }
    if (event.key === "Escape" && filterPanel.open) {
      filterPanel.open = false;
      filterPanel.querySelector<HTMLElement>("summary")?.focus();
    }
  });
  for (const button of viewButtons) button.addEventListener("click", () => {
    const next = button.dataset.libraryView === "archive" ? "archive" : "active";
    if (view === next) return;
    view = next;
    resetSelection();
    renderRows();
  });
  for (const button of layoutButtons) button.addEventListener("click", () => {
    const next = button.dataset.libraryLayout === "list" ? "list" : "grouped";
    if (layout === next) return;
    layout = next;
    if (sort === "count" && next === "list") sort = "recorded";
    renderLibraryHeadings(header, layout, sort, descending);
    renderRows();
  });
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
  const refreshAfterMove = () => void browseLibrary(async () => root, "archive");
  refresh.addEventListener("click", () => void browseLibrary(async () => root, "refresh"));

  renderLibraryHeadings(header, layout, sort, descending);
  if (isTauri()) {
    try {
      const previous = localStorage.getItem(storageKey);
      if (previous) void browseLibrary(async () => previous, "restore");
    } catch { /* The folder picker is available without WebView storage. */ }
  }
  return { refreshAfterMove, refreshPassive, whenSettled: monitor.whenSettled, refreshSites, refreshUnits: preview.refreshUnits };
}
