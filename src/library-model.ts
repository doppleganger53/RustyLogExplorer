export type RecordingClassification = "flight" | "tentative" | "nonFlight" | "generic" | "unreadable" | "unknown";
export type LibraryBranch = "flights" | "nonFlights" | "other";

export interface LibraryInterval {
  startTimestamp: string | null;
  endTimestamp: string | null;
  durationSeconds: number | null;
}

export interface LibraryRecordingMetadata {
  path: string;
  classification: RecordingClassification;
  detail: string | null;
  displayInterval: LibraryInterval | null;
  recordedStart: string | null;
  recordedDate: string | null;
  recordedSortMs: number | null;
  hasGps: boolean;
  flightCount: number;
  canMoveNonFlight: boolean;
}

export interface LibraryFile {
  path: string;
  name: string;
  metadata: LibraryRecordingMetadata | null;
  modifiedMs: number | null;
  sizeBytes: number;
  originalRelativePath: string;
  archived: boolean;
  individuallyArchived: boolean;
  moved: boolean;
  classificationOverride: "flight" | "nonFlight" | null;
}

export interface LibraryGroup {
  model: string;
  files: LibraryFile[];
  aircraftArchived: boolean;
  previewMetrics: string[] | null;
}

export interface LibraryPreviewSelection extends LibraryFile {
  root: string;
  model: string;
  settings: LibraryGroup;
}

export interface LibraryFlyingSite {
  id: string | number;
  name: string;
}

export interface LibraryFilters {
  gps: boolean;
  site: string;
  from: string;
  to: string;
  hideOther: boolean;
}

export const noFilters: LibraryFilters = { gps: false, site: "", from: "", to: "", hideOther: false };

export type SortColumn = "name" | "count" | "recorded" | "modified" | "size";
export const filenames = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export type LibraryOpenRequest =
  | { role: "primary" | "compare" | "solo"; path: string }
  | { role: "set"; paths: string[] };

// With no checks, Compare adds a single log to the current Telemetry chart.
// With checks, the clicked row leads the set, even if it wasn't checked.
export function libraryComparison(path: string, checked: readonly string[]): LibraryOpenRequest | null {
  if (!checked.length) return { role: "compare", path };
  const others = checked.filter(other => other !== path);
  return others.length ? { role: "set", paths: [path, ...others] } : null;
}

export const branches: { id: LibraryBranch; name: string }[] = [
  { id: "flights", name: "Flights" },
  { id: "nonFlights", name: "Non-flights" },
  { id: "other", name: "Other recordings" },
];

export function libraryScanPlan(groups: readonly LibraryGroup[]) {
  const misses: LibraryFile[] = [];
  let cached = 0;
  let archived = 0;
  for (const group of groups) {
    for (const file of group.files) {
      if (file.archived) archived++;
      if (file.metadata) cached++;
      else if (!file.archived) misses.push(file);
    }
  }
  // Group similar decode costs so one long recording stalls fewer workers.
  // Only schedule the misses. Display order and preview priority stay separate.
  misses.sort((a, b) => a.sizeBytes - b.sizeBytes);
  const pending = new Map(misses.map(file => [file.path, file] as const));
  return { cached, archived, pending };
}

export function recordingBranch(file: LibraryPreviewSelection): LibraryBranch {
  const classification = file.classificationOverride ?? file.metadata?.classification;
  if (classification === "flight" || classification === "tentative") return "flights";
  if (classification === "nonFlight" || classification === "generic") return "nonFlights";
  return "other";
}

export function classificationLabel(file: LibraryPreviewSelection): string {
  if (file.classificationOverride) {
    return file.classificationOverride === "flight" ? "Flight (manual)" : "Non-flight (manual)";
  }
  switch (file.metadata?.classification) {
    case "flight": return "Flight";
    case "tentative": return "Tentative flight";
    case "nonFlight": return "Non-flight";
    case "generic": return "Generic numeric";
    case "unreadable": return "Unreadable / unsupported";
    case "unknown": return "Unknown type";
    default: return file.archived ? "Not indexed" : "Checking…";
  }
}

export function isOtherFormat(file: LibraryPreviewSelection): boolean {
  return file.metadata?.classification === "generic" || file.metadata?.classification === "unreadable";
}

export function canMove(file: LibraryPreviewSelection): boolean {
  return file.archived && !file.moved && recordingBranch(file) === "nonFlights"
    && file.metadata?.canMoveNonFlight === true;
}

export function activeFilterCount(filters: LibraryFilters): number {
  return Number(filters.gps) + Number(!!filters.site) + Number(!!(filters.from || filters.to))
    + Number(filters.hideOther);
}

export function matchesRecording(
  file: LibraryPreviewSelection,
  terms: string[],
  filters: LibraryFilters,
  matchSite: (metadata: LibraryRecordingMetadata, file: LibraryPreviewSelection) => number | string | null,
): boolean {
  const { metadata } = file;
  if (filters.gps && !metadata?.hasGps) return false;
  if (filters.hideOther && isOtherFormat(file)) return false;
  if (filters.from || filters.to) {
    const date = metadata?.recordedDate;
    if (!date || (filters.from && date < filters.from) || (filters.to && date > filters.to)) return false;
  }
  if (filters.site && (!metadata || String(matchSite(metadata, file)) !== filters.site)) return false;
  if (!terms.length) return true;
  const text = [file.model, file.name, metadata?.recordedDate, metadata?.recordedStart]
    .join(" ").toLocaleLowerCase();
  return terms.every((term) => text.includes(term));
}

// Input is already ordered by the selected file sort. Always use the source
// calendar date for grouping, even if the flight started after midnight.
export function recordingDays(files: LibraryPreviewSelection[], sort: SortColumn, descending: boolean) {
  const days = new Map<string, LibraryPreviewSelection[]>();
  for (const file of files) {
    const day = file.metadata?.recordedDate ?? "";
    const entries = days.get(day);
    if (entries) entries.push(file);
    else days.set(day, [file]);
  }
  const dates = [...days.keys()].filter(Boolean);
  const newest = dates.reduce((a, b) => a > b ? a : b, "");
  if (sort === "recorded") {
    dates.sort();
    if (descending) dates.reverse();
  }
  if (days.has("")) dates.push("");
  return dates.map(date => ({ date, files: days.get(date)!, latest: date === newest }));
}

export interface VisibleGroup {
  group: LibraryGroup;
  files: LibraryPreviewSelection[];
  latestRecorded: LibraryRecordingMetadata | null;
  latestModified: number | null;
  totalBytes: number;
  duplicates: Set<string>;
}

export function summarizeGroup(group: LibraryGroup, files: LibraryPreviewSelection[]): VisibleGroup {
  let latestRecorded: LibraryRecordingMetadata | null = null;
  let latestModified: number | null = null;
  let totalBytes = 0;
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const file of files) {
    if (file.metadata?.recordedSortMs != null
      && (latestRecorded?.recordedSortMs == null || file.metadata.recordedSortMs > latestRecorded.recordedSortMs)) {
      latestRecorded = file.metadata;
    }
    if (file.modifiedMs !== null && (latestModified === null || file.modifiedMs > latestModified)) {
      latestModified = file.modifiedMs;
    }
    totalBytes += file.sizeBytes;
    if (seen.has(file.name)) duplicates.add(file.name);
    seen.add(file.name);
  }
  return { group, files, latestRecorded, latestModified, totalBytes, duplicates };
}

function compareTime(left: number | null, right: number | null, direction: number): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return direction * (left - right);
}

export function compareRecordings(a: LibraryPreviewSelection, b: LibraryPreviewSelection, column: SortColumn, direction: number): number {
  if (column === "recorded") {
    const at = a.metadata?.recordedSortMs ?? null;
    const bt = b.metadata?.recordedSortMs ?? null;
    const order = compareTime(at, bt, direction);
    if (order) return order;
    if (at === null && bt === null) {
      const modified = compareTime(a.modifiedMs, b.modifiedMs, direction);
      if (modified) return modified;
    }
  }
  if (column === "modified") {
    const order = compareTime(a.modifiedMs, b.modifiedMs, direction);
    if (order) return order;
  }
  if (column === "size" && a.sizeBytes !== b.sizeBytes) return direction * (a.sizeBytes - b.sizeBytes);
  return direction * (filenames.compare(a.name, b.name) || filenames.compare(a.path, b.path));
}

export function compareGroups(a: VisibleGroup, b: VisibleGroup, column: SortColumn, direction: number): number {
  if (column === "recorded") {
    const at = a.latestRecorded?.recordedSortMs ?? null;
    const bt = b.latestRecorded?.recordedSortMs ?? null;
    const order = compareTime(at, bt, direction);
    if (order) return order;
    if (at === null && bt === null) {
      const modified = compareTime(a.latestModified, b.latestModified, direction);
      if (modified) return modified;
    }
  }
  if (column === "modified") {
    const order = compareTime(a.latestModified, b.latestModified, direction);
    if (order) return order;
  }
  if (column === "size" && a.totalBytes !== b.totalBytes) return direction * (a.totalBytes - b.totalBytes);
  if (column === "count" && a.files.length !== b.files.length) return direction * (a.files.length - b.files.length);
  return direction * filenames.compare(a.group.model, b.group.model);
}
