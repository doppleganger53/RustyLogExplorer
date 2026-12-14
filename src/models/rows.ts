import type { DecodeStop, Setting, Snapshot, TelemetryCoverage } from "./api";

export function telemetrySummary(coverage: TelemetryCoverage, stop: DecodeStop | null): string {
  switch (coverage.state) {
    case "unread": return "Telemetry unread";
    case "partial": return `Telemetry incomplete · ${coverage.decodedRecords} of ${coverage.declaredRecords} sensor records read`;
    case "complete": {
      const count = `${coverage.records} ${coverage.records === 1 ? "sensor" : "sensors"}`;
      return stop ? `${count} · Decoder stopped after telemetry` : count;
    }
  }
}

export function sensorCoverageNote(coverage: TelemetryCoverage, settings: Setting[]): string {
  if (coverage.state === "partial") return "The decoder could not verify the full list, so no sensor rows are shown.";
  if (coverage.state === "complete" && settings.some(field =>
    field.access === "Opaque" && /^telemetry\.sensors\[\d+\]\.parameters$/.test(field.path))) {
    return "Sensor parameter coverage is partial. Undecoded bytes are preserved.";
  }
  return "";
}

export function decoderStopSummary(stop: DecodeStop): string {
  return ["Decoder stopped", stop.recordName, stop.recordType, stop.reason].filter(Boolean).join(" · ");
}

// Follow the radio's Model Setup order, with file metadata last.
const menu = [
  "Model", "Flight modes", "Mixes", "Outputs", "Timers", "Trims", "RF", "Telemetry",
  "Checklist", "Logic switches", "Special functions", "Curves", "Variables", "Trainer",
  "Lua", "Screens", "File", "Other settings",
];

export interface Row {
  section: string;
  path: string;
  before?: string;
  current: string;
  status: string;
  field?: Setting;
}

export function rowsFor(doc: Snapshot, differences: boolean, includeRuntime: boolean | undefined): Row[] {
  const fields = new Map(doc.settings.map(field => [field.path, field]));
  const rows: Row[] = differences
    ? doc.differences.filter(({ path }) => includeRuntime === undefined ||
        (path !== "header.crc" && path !== "header.payload_length" && (includeRuntime || path !== "model.runtime")))
      .map(diff => ({
        section: diff.section, path: diff.path, before: diff.before ?? "—", current: diff.after ?? "—",
        status: diff.kind, field: diff.currentField ? fields.get(diff.currentField) : undefined,
      }))
    : doc.settings.map(field => ({
        section: field.section, path: field.path, current: field.value, status: field.access, field,
      }));
  const rank = (s: string) => menu.includes(s) ? menu.indexOf(s) : menu.length;
  return rows.sort((a, b) => rank(a.section) - rank(b.section));
}

export function filterRows(rows: Row[], section: string, query: string): Row[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(row => (!section || row.section === section) &&
    (!needle || [row.section, row.path, row.before, row.current, row.status, row.field?.path]
      .some(value => value?.toLowerCase().includes(needle))));
}

export function objectFor(doc: Snapshot, field: string): string | undefined {
  const direct = doc.graph.edges.find(edge => edge.field === field);
  if (direct) return direct.from;
  return doc.graph.nodes.map(node => node.path)
    .filter(path => field === path || field.startsWith(path + "."))
    .sort((a, b) => b.length - a.length)[0];
}
