import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "../ui";
import type { ModelSource } from "./api";
import {
  defaultLibraryViewState,
  filterModels,
  groupModels,
  modelDisambiguator,
  sortModels,
  type IndexedModelEntry,
  type LibraryGroupBy,
  type LibraryQuickFilter,
  type LibrarySortBy,
  type LibraryViewState,
  type ModelLibrarySnapshot,
  type RootKind,
} from "./library-model";
import "./library.css";

export interface ModelLibraryCallbacks {
  telemetryAircraft?: () => string[];
  openModel: (source: ModelSource, earlier?: ModelSource, modelKey?: string) => Promise<void>;
  openFlightLogs?: (aircraft: string) => void;
  openTrends?: (aircraft: string) => void;
}

export function mountModelLibrary(host: HTMLElement, callbacks: ModelLibraryCallbacks) {
  host.innerHTML = `
    <div class="ml-roots" data-model-library-roots></div>
    <p class="models-muted" data-model-library-status role="status"></p>
    <div class="ml-filters">
      <input type="search" data-model-library-search placeholder="Search model name, radio, ETHOS…" aria-label="Search model library">
      <div class="ml-pills" role="group" aria-label="Quick filters" data-model-library-quick></div>
      <select data-model-library-radio aria-label="Filter by radio"><option value="all">Radio: All</option></select>
      <select data-model-library-coverage aria-label="Filter by coverage">
        <option value="all">Coverage: All</option>
        <option value="full">Full (100%)</option>
        <option value="partial">Partial</option>
      </select>
      <select data-model-library-group aria-label="Group by">
        <option value="radio">Group: Radio</option>
        <option value="folder">Group: Folder</option>
        <option value="none">Group: None</option>
      </select>
      <select data-model-library-sort aria-label="Sort by">
        <option value="modified">Sort: Modified</option>
        <option value="name">Sort: Name</option>
        <option value="backups">Sort: Backups</option>
        <option value="coverage">Sort: Coverage</option>
      </select>
    </div>
    <div class="ml-split">
      <div class="ml-table-pane" data-model-library-list></div>
      <aside class="ml-inspector" data-model-library-inspector></aside>
    </div>`;

  const rootsBar = required<HTMLElement>(host, "[data-model-library-roots]");
  const statusEl = required<HTMLElement>(host, "[data-model-library-status]");
  const searchInput = required<HTMLInputElement>(host, "[data-model-library-search]");
  const quickBar = required<HTMLElement>(host, "[data-model-library-quick]");
  const radioSelect = required<HTMLSelectElement>(host, "[data-model-library-radio]");
  const covSelect = required<HTMLSelectElement>(host, "[data-model-library-coverage]");
  const groupSelect = required<HTMLSelectElement>(host, "[data-model-library-group]");
  const sortSelect = required<HTMLSelectElement>(host, "[data-model-library-sort]");
  const listPane = required<HTMLElement>(host, "[data-model-library-list]");
  const inspector = required<HTMLElement>(host, "[data-model-library-inspector]");

  let snapshot: ModelLibrarySnapshot | null = null;
  let state: LibraryViewState = defaultLibraryViewState();
  let earlierIndex = 1;
  let laterIndex = 0;
  let busy = false;

  const aircraftList = () => callbacks.telemetryAircraft?.() ?? [];

  async function runAction(label: string, fn: () => Promise<ModelLibrarySnapshot | void>): Promise<ModelLibrarySnapshot | null> {
    if (busy || !isTauri()) return null;
    busy = true;
    rootsBar.inert = true;
    statusEl.textContent = label;
    try {
      const next = await fn();
      if (next) {
        snapshot = next;
        renderAll();
        return next;
      }
      return snapshot;
    } catch (err) {
      statusEl.textContent = describeError(err);
      return null;
    } finally {
      busy = false;
      rootsBar.inert = false;
    }
  }

  async function addFolder(kind: RootKind) {
    const title = kind === "models" ? "Add models folder" : "Add backups folder";
    const path = await open({ directory: true, title });
    if (!path || typeof path !== "string") return;
    await runAction("Indexing folder…", () =>
      invoke<ModelLibrarySnapshot>("models_library_add_root", {
        path,
        kind,
        telemetryAircraft: aircraftList(),
      }),
    );
  }

  function renderRoots() {
    rootsBar.replaceChildren();
    const label = document.createElement("span");
    label.className = "models-muted";
    label.textContent = "Folders:";
    rootsBar.append(label);

    for (const root of snapshot?.roots ?? []) {
      const chip = document.createElement("span");
      chip.className = "ml-root-chip";
      const name = root.path.split(/[\\/]/).filter(Boolean).pop() ?? root.path;
      const text = document.createElement("span");
      text.textContent = `${name} (${root.kind === "models" ? root.modelCount + " models" : root.backupCount + " snapshots"})`;
      text.title = root.path;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = `Remove ${root.path}`;
      remove.onclick = () =>
        void runAction("Removing folder…", () =>
          invoke<ModelLibrarySnapshot>("models_library_remove_root", {
            rootKey: root.rootKey,
            telemetryAircraft: aircraftList(),
          }),
        );
      chip.append(text, remove);
      rootsBar.append(chip);
    }

    const addModels = document.createElement("button");
    addModels.type = "button";
    addModels.dataset.modelLibraryAddModels = "";
    addModels.textContent = "+ Add models folder";
    addModels.onclick = () => void addFolder("models");

    const addBackups = document.createElement("button");
    addBackups.type = "button";
    addBackups.dataset.modelLibraryAddBackups = "";
    addBackups.textContent = "+ Add backups folder";
    addBackups.onclick = () => void addFolder("backups");

    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.dataset.modelLibraryRefresh = "";
    refresh.textContent = "Refresh";
    refresh.onclick = () =>
      void runAction("Scanning model folders…", () =>
        invoke<ModelLibrarySnapshot>("models_library_scan", { telemetryAircraft: aircraftList() }),
      );

    rootsBar.append(addModels, addBackups, refresh);

    if (snapshot) {
      const stat = document.createElement("span");
      stat.className = "ml-index-status";
      const { stats } = snapshot;
      stat.textContent = `${stats.totalModels} models · ${stats.backupSnapshotCount} backup snapshots · ${stats.unreadableCount} unreadable`;
      rootsBar.append(stat);
    }
  }

  function renderControls() {
    const models = snapshot?.models ?? [];
    const unreadable = snapshot?.unreadable ?? [];
    const pinnedCount = models.filter(m => m.pinned).length;
    const recentCount = models.filter(m => m.lastOpenedMs !== null).length;
    const linkedCount = models.filter(m => !!m.linkedAircraft).length;

    const pills: [LibraryQuickFilter, string][] = [
      ["all", `All ${models.length}`],
      ["pinned", `Pinned ${pinnedCount}`],
      ["recent", `Recent ${recentCount}`],
      ["linked", `Linked ${linkedCount}`],
      ["unreadable", `Unreadable ${unreadable.length}`],
    ];
    quickBar.replaceChildren();
    for (const [key, title] of pills) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ml-pill";
      btn.dataset.quickFilter = key;
      btn.textContent = title;
      btn.setAttribute("aria-pressed", String(state.quickFilter === key));
      btn.onclick = () => {
        state.quickFilter = key;
        renderControls();
        renderList();
      };
      quickBar.append(btn);
    }

    const prevRadio = state.radio;
    const radios = [...new Set(models.map(m => m.board).filter(Boolean))].sort();
    radioSelect.replaceChildren(new Option("Radio: All", "all"));
    for (const r of radios) radioSelect.add(new Option(r, r));
    radioSelect.value = radios.includes(prevRadio) ? prevRadio : "all";
    state.radio = radioSelect.value;

    searchInput.value = state.search;
    covSelect.value = state.coverage;
    groupSelect.value = state.groupBy;
    sortSelect.value = state.sortBy;
  }

  function renderList() {
    const models = snapshot?.models ?? [];
    const unreadable = snapshot?.unreadable ?? [];

    if (!snapshot?.roots.length) {
      listPane.innerHTML = `<div class="ml-inspector"><p>Add a models folder or backups folder to index your ETHOS fleet incrementally.</p></div>`;
      inspector.replaceChildren();
      return;
    }

    const filtered = sortModels(filterModels(models, state), state.sortBy);
    if (state.selectedKey && !filtered.some(m => m.sourceKey === state.selectedKey)) {
      state.selectedKey = filtered[0]?.sourceKey ?? null;
    } else if (!state.selectedKey && filtered.length) {
      state.selectedKey = filtered[0].sourceKey;
    }

    const groups = groupModels(filtered, state.groupBy);
    listPane.replaceChildren();

    for (const group of groups) {
      const section = document.createElement("section");
      section.className = "ml-group";
      const head = document.createElement("div");
      head.className = "ml-group-head";
      head.innerHTML = `<span>${group.label}</span><span class="models-muted">${group.items.length}</span>`;
      section.append(head);

      const table = document.createElement("table");
      table.innerHTML = `<thead><tr><th></th><th>Model</th><th>ETHOS · Format</th><th>Coverage</th><th>Backups</th><th>Modified</th></tr></thead>`;
      const tbody = table.createTBody();
      for (const m of group.items) {
        const tr = tbody.insertRow();
        tr.dataset.sourceKey = m.sourceKey;
        if (m.sourceKey === state.selectedKey) tr.className = "is-selected";

        const pinCell = tr.insertCell();
        const pinBtn = document.createElement("button");
        pinBtn.type = "button";
        pinBtn.textContent = m.pinned ? "★" : "☆";
        pinBtn.title = m.pinned ? "Unpin model" : "Pin model";
        pinBtn.onclick = e => {
          e.stopPropagation();
          m.pinned = !m.pinned;
          void invoke("models_library_set_pin", { modelKey: m.modelKey, pinned: m.pinned });
          renderControls();
          renderList();
        };
        pinCell.append(pinBtn);

        const nameCell = tr.insertCell();
        const title = document.createElement("strong");
        title.textContent = m.name;
        nameCell.append(title);
        if (m.linkedAircraft) {
          const badge = document.createElement("span");
          badge.className = "ml-badge ok";
          badge.style.marginLeft = "6px";
          badge.textContent = `Linked · ${m.linkedAircraft}`;
          nameCell.append(badge);
        } else if (m.suggestedAircraft) {
          const badge = document.createElement("span");
          badge.className = "ml-badge warn";
          badge.style.marginLeft = "6px";
          badge.textContent = "Suggested link";
          nameCell.append(badge);
        }
        if (m.duplicateName) {
          const sub = document.createElement("div");
          sub.className = "models-muted";
          sub.style.fontSize = "11px";
          sub.textContent = modelDisambiguator(m);
          nameCell.append(sub);
        }

        const fmtCell = tr.insertCell();
        fmtCell.textContent = `${m.ethosVersion} · ${m.format}`;

        const covCell = tr.insertCell();
        covCell.innerHTML = `<span class="ml-cov"><span class="ml-cov-track"><span class="ml-cov-fill ${m.coveragePercent < 100 ? "partial" : ""}" style="width:${m.coveragePercent}%"></span></span>${m.coveragePercent}% ${m.coverageLabel}</span>`;

        tr.insertCell().textContent = String(m.backupCount);
        tr.insertCell().textContent = m.modifiedMs ? new Date(m.modifiedMs).toISOString().slice(0, 10) : "—";

        tr.onclick = () => {
          state.selectedKey = m.sourceKey;
          earlierIndex = Math.min(1, Math.max(0, m.backups.length - 1));
          laterIndex = 0;
          renderList();
          renderInspector();
        };
      }
      section.append(table);
      listPane.append(section);
    }

    if (unreadable.length && (state.quickFilter === "all" || state.quickFilter === "unreadable")) {
      const details = document.createElement("details");
      details.className = "ml-unreadable";
      details.open = true;
      const summary = document.createElement("summary");
      summary.textContent = `Unreadable or unsupported files (${unreadable.length})`;
      details.append(summary);
      for (const u of unreadable) {
        const row = document.createElement("div");
        row.className = "ml-unreadable-row";
        const file = document.createElement("span");
        file.className = "mono";
        file.textContent = u.archiveMember ? `${u.path} · ${u.archiveMember}` : u.path;
        const reason = document.createElement("span");
        reason.className = `ml-badge ${u.kind === "unsupported" ? "warn" : "err"}`;
        reason.textContent = u.reason;
        row.append(file, reason);
        details.append(row);
      }
      listPane.append(details);
    }

    listPane.scrollTop = state.scrollTop;
    renderInspector();
  }

  function renderInspector() {
    const model = snapshot?.models.find(m => m.sourceKey === state.selectedKey);
    if (!model) {
      inspector.innerHTML = `<p class="models-muted">Select a model to inspect its details, telemetry link, and backup timeline.</p>`;
      return;
    }

    inspector.replaceChildren();
    const head = document.createElement("div");
    head.style.display = "flex";
    head.style.justifyContent = "space-between";
    head.style.alignItems = "flex-start";
    head.innerHTML = `<div><h2>${model.name}</h2><div class="models-muted mono">${model.board} · ETHOS ${model.ethosVersion} · ${model.format}</div></div>
      <span class="ml-badge ${model.coveragePercent === 100 ? "ok" : "warn"}">${model.coveragePercent}% ${model.coverageLabel}</span>`;
    inspector.append(head);

    const actions = document.createElement("div");
    actions.className = "models-tools";
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "primary-button";
    openBtn.dataset.modelLibraryOpen = "";
    openBtn.textContent = "Open in Model Explorer";
    openBtn.onclick = () => {
      state.scrollTop = listPane.scrollTop;
      void invoke("models_library_mark_opened", { modelKey: model.modelKey });
      void callbacks.openModel({ path: model.path, member: model.archiveMember }, undefined, model.modelKey);
    };
    actions.append(openBtn);

    if (model.linkedAircraft) {
      const logsBtn = document.createElement("button");
      logsBtn.type = "button";
      logsBtn.textContent = "Flight Logs →";
      logsBtn.onclick = () => callbacks.openFlightLogs?.(model.linkedAircraft!);
      const trendsBtn = document.createElement("button");
      trendsBtn.type = "button";
      trendsBtn.textContent = "Trends →";
      trendsBtn.onclick = () => callbacks.openTrends?.(model.linkedAircraft!);
      actions.append(logsBtn, trendsBtn);
    }
    inspector.append(actions);

    // Telemetry aircraft link card
    const linkCard = document.createElement("div");
    if (model.linkedAircraft) {
      linkCard.className = "ml-link-card";
      const text = document.createElement("div");
      text.innerHTML = `<strong>Linked to telemetry aircraft: ${model.linkedAircraft}</strong>`;
      const unlink = document.createElement("button");
      unlink.type = "button";
      unlink.textContent = "Unlink";
      unlink.onclick = () => void setLink(model, null, null);
      linkCard.append(text, unlink);
    } else if (model.suggestedAircraft) {
      linkCard.className = "ml-link-card suggested";
      const text = document.createElement("div");
      text.innerHTML = `<strong>Suggested telemetry link: ${model.suggestedAircraft}</strong><div class="models-muted">Matched by aircraft name</div>`;
      const btns = document.createElement("div");
      btns.className = "models-tools";
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "primary-button";
      confirm.dataset.modelLibraryConfirmLink = "";
      confirm.textContent = "Confirm link";
      confirm.onclick = () => void setLink(model, model.suggestedAircraft, null);
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.textContent = "Dismiss";
      dismiss.onclick = () => void setLink(model, null, model.suggestedAircraft);
      btns.append(confirm, dismiss);
      linkCard.append(text, btns);
    } else {
      linkCard.className = "ml-link-card none";
      const select = document.createElement("select");
      select.setAttribute("aria-label", "Link telemetry aircraft");
      select.add(new Option("Link telemetry aircraft…", ""));
      for (const a of snapshot?.telemetryAircraft ?? []) select.add(new Option(a, a));
      const linkBtn = document.createElement("button");
      linkBtn.type = "button";
      linkBtn.textContent = "Link";
      linkBtn.disabled = true;
      select.onchange = () => { linkBtn.disabled = !select.value; };
      linkBtn.onclick = () => { if (select.value) void setLink(model, select.value, null); };
      linkCard.append(select, linkBtn);
    }
    inspector.append(linkCard);

    // Backup timeline
    const tlHead = document.createElement("div");
    tlHead.style.display = "flex";
    tlHead.style.justifyContent = "space-between";
    tlHead.style.alignItems = "center";
    tlHead.innerHTML = `<h3>Backup timeline (${model.backups.length})</h3>`;
    if (model.backups.length >= 2) {
      const e = model.backups[earlierIndex] ?? model.backups[model.backups.length - 1];
      const l = model.backups[laterIndex] ?? model.backups[0];
      const cmp = document.createElement("button");
      cmp.type = "button";
      cmp.dataset.modelLibraryCompare = "";
      cmp.textContent = `Compare ${e.date} → ${l.date}`;
      cmp.onclick = () => {
        state.scrollTop = listPane.scrollTop;
        void callbacks.openModel(
          { path: l.path, member: l.member },
          { path: e.path, member: e.member },
          model.modelKey,
        );
      };
      tlHead.append(cmp);
    }
    inspector.append(tlHead);

    const tlList = document.createElement("div");
    tlList.className = "ml-timeline";
    if (!model.backups.length) {
      const empty = document.createElement("p");
      empty.className = "models-muted";
      empty.textContent = "No dated backups matched this model. Add a backups folder above to track history.";
      tlList.append(empty);
    } else {
      model.backups.forEach((snap, idx) => {
        const row = document.createElement("div");
        row.className = `ml-snap ${idx === earlierIndex ? "is-earlier" : idx === laterIndex ? "is-later" : ""}`;
        const info = document.createElement("div");
        info.innerHTML = `<strong>${snap.date}</strong> <span class="models-muted mono">${snap.label}</span>${snap.ambiguous ? ` <span class="ml-badge warn">Multiple</span>` : ""}`;
        const btns = document.createElement("div");
        btns.className = "models-tools";
        const eBtn = document.createElement("button");
        eBtn.type = "button";
        eBtn.textContent = "Earlier";
        eBtn.setAttribute("aria-pressed", String(idx === earlierIndex));
        eBtn.onclick = () => { earlierIndex = idx; renderInspector(); };
        const lBtn = document.createElement("button");
        lBtn.type = "button";
        lBtn.textContent = "Later";
        lBtn.setAttribute("aria-pressed", String(idx === laterIndex));
        lBtn.onclick = () => { laterIndex = idx; renderInspector(); };
        btns.append(eBtn, lBtn);
        row.append(info, btns);
        tlList.append(row);
      });
    }
    inspector.append(tlList);
  }

  async function setLink(model: IndexedModelEntry, aircraft: string | null, dismissed: string | null) {
    await runAction("Saving telemetry link…", async () => {
      await invoke("models_library_set_aircraft_link", {
        modelKey: model.modelKey,
        aircraft,
        dismissedSuggestion: dismissed,
      });
      return invoke<ModelLibrarySnapshot>("models_library_load", { telemetryAircraft: aircraftList() });
    });
  }

  function renderAll() {
    statusEl.textContent = "";
    renderRoots();
    renderControls();
    renderList();
  }

  searchInput.oninput = () => {
    state.search = searchInput.value;
    renderList();
  };
  radioSelect.onchange = () => {
    state.radio = radioSelect.value;
    renderList();
  };
  covSelect.onchange = () => {
    state.coverage = covSelect.value as LibraryViewState["coverage"];
    renderList();
  };
  groupSelect.onchange = () => {
    state.groupBy = groupSelect.value as LibraryGroupBy;
    renderList();
  };
  sortSelect.onchange = () => {
    state.sortBy = sortSelect.value as LibrarySortBy;
    renderList();
  };
  listPane.addEventListener("scroll", () => {
    state.scrollTop = listPane.scrollTop;
  });

  async function show() {
    if (!isTauri()) return;
    if (!snapshot) {
      const loaded = await runAction("Loading Model Library…", () =>
        invoke<ModelLibrarySnapshot>("models_library_load", { telemetryAircraft: aircraftList() }),
      );
      if (loaded?.roots.length) {
        void runAction("Checking for model updates…", () =>
          invoke<ModelLibrarySnapshot>("models_library_scan", { telemetryAircraft: aircraftList() }),
        );
      }
    } else {
      renderAll();
    }
  }

  async function ensureLoaded() {
    if (!snapshot && isTauri()) {
      await runAction("Loading Model Library…", () =>
        invoke<ModelLibrarySnapshot>("models_library_load", { telemetryAircraft: aircraftList() }),
      );
    }
    return snapshot;
  }

  return { show, ensureLoaded, snapshot: () => snapshot };
}
