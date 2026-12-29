export type RootKind = "models" | "backups";

export interface ModelRootEntry {
  rootKey: string;
  path: string;
  kind: RootKind;
  modelCount: number;
  backupCount: number;
}

export interface ModelBackupSnapshot {
  date: string;
  path: string;
  member: string | null;
  label: string;
  ambiguous: boolean;
}

export interface IndexedModelEntry {
  sourceKey: string;
  modelKey: string;
  rootKey: string;
  rootPath: string;
  path: string;
  archiveMember: string | null;
  modifiedMs: number | null;
  name: string;
  board: string;
  ethosVersion: string;
  format: string;
  coveragePercent: number;
  coverageLabel: string;
  editable: boolean;
  duplicateName: boolean;
  pinned: boolean;
  lastOpenedMs: number | null;
  linkedAircraft: string | null;
  suggestedAircraft: string | null;
  backupCount: number;
  backups: ModelBackupSnapshot[];
  brokenCount: number;
  unusedCount: number;
  unverifiedCount: number;
}

export interface UnreadableModelEntry {
  sourceKey: string;
  rootPath: string;
  path: string;
  archiveMember: string | null;
  kind: string;
  reason: string;
}

export interface IndexStats {
  totalModels: number;
  cachedCount: number;
  redecodedCount: number;
  removedCount: number;
  unreadableCount: number;
  backupSnapshotCount: number;
}

export interface ModelLibrarySnapshot {
  roots: ModelRootEntry[];
  models: IndexedModelEntry[];
  unreadable: UnreadableModelEntry[];
  stats: IndexStats;
  telemetryAircraft: string[];
}

export type LibraryQuickFilter = "all" | "pinned" | "recent" | "linked" | "unreadable";
export type LibraryGroupBy = "radio" | "folder" | "none";
export type LibrarySortBy = "modified" | "name" | "backups" | "coverage";

export interface LibraryViewState {
  search: string;
  quickFilter: LibraryQuickFilter;
  radio: string;
  coverage: "all" | "full" | "partial";
  groupBy: LibraryGroupBy;
  sortBy: LibrarySortBy;
  selectedKey: string | null;
  scrollTop: number;
}

export function defaultLibraryViewState(): LibraryViewState {
  return {
    search: "",
    quickFilter: "all",
    radio: "all",
    coverage: "all",
    groupBy: "radio",
    sortBy: "modified",
    selectedKey: null,
    scrollTop: 0,
  };
}

export function sortModels(models: readonly IndexedModelEntry[], sortBy: LibrarySortBy): IndexedModelEntry[] {
  const copy = [...models];
  copy.sort((a, b) => {
    if (a.pinned !== b.pinned && sortBy === "modified") return a.pinned ? -1 : 1;
    switch (sortBy) {
      case "name":
        return a.name.localeCompare(b.name) || a.board.localeCompare(b.board);
      case "backups":
        return b.backupCount - a.backupCount || a.name.localeCompare(b.name);
      case "coverage":
        return b.coveragePercent - a.coveragePercent || a.name.localeCompare(b.name);
      case "modified":
      default:
        return (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0) || a.name.localeCompare(b.name);
    }
  });
  return copy;
}

export function filterModels(
  models: readonly IndexedModelEntry[],
  state: Pick<LibraryViewState, "search" | "quickFilter" | "radio" | "coverage">,
): IndexedModelEntry[] {
  const q = state.search.trim().toLowerCase();
  return models.filter(m => {
    if (state.quickFilter === "unreadable") return false;
    if (state.quickFilter === "pinned" && !m.pinned) return false;
    if (state.quickFilter === "recent" && m.lastOpenedMs === null) return false;
    if (state.quickFilter === "linked" && !m.linkedAircraft) return false;
    if (state.radio !== "all" && m.board !== state.radio) return false;
    if (state.coverage === "full" && m.coveragePercent < 100) return false;
    if (state.coverage === "partial" && m.coveragePercent >= 100) return false;
    if (q) {
      const hay = `${m.name} ${m.board} ${m.ethosVersion} ${m.format} ${m.path} ${m.archiveMember ?? ""} ${m.linkedAircraft ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function groupModels(
  models: readonly IndexedModelEntry[],
  groupBy: LibraryGroupBy,
): { label: string; items: IndexedModelEntry[] }[] {
  if (groupBy === "none") {
    return models.length ? [{ label: "All models", items: [...models] }] : [];
  }
  const groups = new Map<string, IndexedModelEntry[]>();
  for (const m of models) {
    const key = groupBy === "radio" ? (m.board || "Unknown radio") : (m.rootPath || "Unknown folder");
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }
  return [...groups.entries()].map(([label, items]) => ({ label, items }));
}

export function modelDisambiguator(model: IndexedModelEntry): string {
  const file = model.path.split(/[\\/]/).pop() ?? model.path;
  const source = model.archiveMember ? `${file} › ${model.archiveMember}` : file;
  return model.duplicateName ? `${model.board} · ${source}` : source;
}
