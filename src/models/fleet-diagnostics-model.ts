export type DiagnosticSeverity = "broken" | "warning" | "unverified";

export type DiagnosticCategory =
  | "missing_sensor"
  | "missing_reference"
  | "absent_control"
  | "unassigned_output"
  | "duplicate_sport_key"
  | "disabled"
  | "mode"
  | "conflict"
  | "override"
  | "chain"
  | "cycle"
  | "unused"
  | "unknown";

export interface FleetDiagnosticFinding {
  id: string;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  confirmed: boolean;
  title: string;
  reason: string;
  objectIds: string[];
  fields: string[];
  signalPath: string;
}

export interface ModelDiagnosticsReport {
  findings: FleetDiagnosticFinding[];
  gaps: string[];
  brokenCount: number;
  unusedCount: number;
  unverifiedCount: number;
}

export interface FleetModelDiagnosticsEntry {
  sourceKey: string;
  path: string;
  archiveMember: string | null;
  name: string;
  board: string;
  format: string;
  coveragePercent: number;
  coverageLabel: string;
  report: ModelDiagnosticsReport;
}

export interface FleetDiagnosticsSnapshot {
  models: FleetModelDiagnosticsEntry[];
  totalModels: number;
  brokenCount: number;
  unusedCount: number;
  unverifiedCount: number;
  cleanCount: number;
}

export type FleetCategoryFilter =
  | "all"
  | "missing_sensor"
  | "missing_reference"
  | "absent_control"
  | "unassigned_output"
  | "unused_ineffective"
  | "unverified";

export interface FleetDiagnosticsViewState {
  modelKey: string;
  category: FleetCategoryFilter;
  certainty: "all" | "confirmed" | "unverified";
  search: string;
  scrollTop: number;
}

export function defaultFleetDiagnosticsViewState(): FleetDiagnosticsViewState {
  return {
    modelKey: "all",
    category: "all",
    certainty: "all",
    search: "",
    scrollTop: 0,
  };
}

export function categoryLabel(cat: DiagnosticCategory): string {
  switch (cat) {
    case "missing_sensor": return "Missing sensor";
    case "missing_reference": return "Missing reference";
    case "absent_control": return "Absent radio control";
    case "unassigned_output": return "Unmapped output";
    case "duplicate_sport_key": return "Duplicate S.Port key";
    case "disabled": return "Disabled";
    case "mode": return "No active mode";
    case "conflict": return "Conflicting positions";
    case "override": return "Superseded write";
    case "chain": return "Ineffective chain";
    case "cycle": return "Disconnected cycle";
    case "unused": return "No visible use";
    case "unknown": return "Unverified";
  }
}

export interface FlattenedFleetFinding extends FleetDiagnosticFinding {
  modelSourceKey: string;
  modelName: string;
  modelBoard: string;
  modelPath: string;
  modelMember: string | null;
}

export function flattenFleetFindings(snapshot: FleetDiagnosticsSnapshot): FlattenedFleetFinding[] {
  const out: FlattenedFleetFinding[] = [];
  for (const m of snapshot.models) {
    for (const f of m.report.findings) {
      out.push({
        ...f,
        modelSourceKey: m.sourceKey,
        modelName: m.name,
        modelBoard: m.board,
        modelPath: m.path,
        modelMember: m.archiveMember,
      });
    }
  }
  return out;
}

export function filterFleetFindings(
  findings: readonly FlattenedFleetFinding[],
  state: Pick<FleetDiagnosticsViewState, "modelKey" | "category" | "certainty" | "search">,
): FlattenedFleetFinding[] {
  const q = state.search.trim().toLowerCase();
  return findings.filter(f => {
    if (state.modelKey !== "all" && f.modelSourceKey !== state.modelKey) return false;
    if (state.certainty === "confirmed" && !f.confirmed) return false;
    if (state.certainty === "unverified" && f.confirmed) return false;
    if (state.category === "unverified" && f.confirmed) return false;
    if (state.category === "missing_sensor" && f.category !== "missing_sensor") return false;
    if (state.category === "missing_reference" && f.category !== "missing_reference" && f.category !== "duplicate_sport_key") return false;
    if (state.category === "absent_control" && f.category !== "absent_control") return false;
    if (state.category === "unassigned_output" && f.category !== "unassigned_output") return false;
    if (state.category === "unused_ineffective" && f.severity !== "warning") return false;
    if (q) {
      const hay = `${f.modelName} ${f.modelBoard} ${f.title} ${f.reason} ${f.signalPath} ${categoryLabel(f.category)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function csvCell(value: string): string {
  const escaped = value.replaceAll('"', '""');
  return /[",\n\r]/.test(escaped) ? `"${escaped}"` : escaped;
}

export function formatFleetDiagnosticsCsv(findings: readonly FlattenedFleetFinding[]): string {
  const rows = [["Model", "Radio", "Severity", "Confirmed", "Category", "Title", "Reason", "Signal Path"]];
  for (const f of findings) {
    rows.push([
      f.modelName,
      f.modelBoard,
      f.severity,
      f.confirmed ? "confirmed" : "unverified",
      categoryLabel(f.category),
      f.title,
      f.reason,
      f.signalPath,
    ]);
  }
  return rows.map(r => r.map(csvCell).join(",")).join("\r\n");
}

export function formatFleetDiagnosticsMarkdown(
  snapshot: FleetDiagnosticsSnapshot,
  findings: readonly FlattenedFleetFinding[],
): string {
  const lines = [
    "# Fleet Signal-Flow Diagnostics",
    "",
    `- Indexed models: ${snapshot.totalModels}`,
    `- Confirmed broken references: ${snapshot.brokenCount}`,
    `- Confirmed unused / ineffective (#137): ${snapshot.unusedCount}`,
    `- Unverified (decoder limits): ${snapshot.unverifiedCount}`,
    `- Clean models: ${snapshot.cleanCount}`,
    "",
    "| Model | Radio | Status | Category | Finding | Signal path |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const f of findings) {
    const status = f.confirmed ? f.severity : "unverified";
    lines.push(
      `| ${f.modelName} | ${f.modelBoard} | ${status} | ${categoryLabel(f.category)} | ${f.title.replaceAll("|", "\\|")} | \`${f.signalPath.replaceAll("|", "\\|")}\` |`,
    );
  }
  return lines.join("\n");
}
