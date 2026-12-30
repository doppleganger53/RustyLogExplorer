export type StandardRole =
  | "throttle_cut"
  | "throttle_hold"
  | "flight_timer"
  | "sd_logging"
  | "failsafe"
  | "telemetry_alarms"
  | "flight_modes"
  | "trainer"
  | "switch_assignments"
  | "preflight_checklist";

export const ALL_STANDARD_ROLES: { role: StandardRole; label: string }[] = [
  { role: "throttle_cut", label: "Throttle Cut" },
  { role: "throttle_hold", label: "Throttle Hold" },
  { role: "flight_timer", label: "Flight Timer" },
  { role: "sd_logging", label: "SD Logging Switch" },
  { role: "failsafe", label: "Failsafe Policy" },
  { role: "telemetry_alarms", label: "Telemetry Alarms & Callouts" },
  { role: "flight_modes", label: "Flight Modes Switch" },
  { role: "trainer", label: "Trainer" },
  { role: "switch_assignments", label: "Standard Switch Assignments" },
  { role: "preflight_checklist", label: "Preflight Checklist" },
];

export function roleTitle(role: StandardRole): string {
  return ALL_STANDARD_ROLES.find(r => r.role === role)?.label ?? role;
}

export interface StandardDefinition {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  roles: StandardRole[];
}

export type CompareStatus = "same" | "different" | "missing" | "cannot_determine";

export interface SettingDiff {
  setting: string;
  reference: string;
  target: string;
  differs: boolean;
}

export interface StandardsCell {
  role: StandardRole;
  status: CompareStatus;
  targetSummary: string;
  matchNote: string;
  diffs: SettingDiff[];
  ethosSteps: string[];
  targetSettingPath: string | null;
}

export interface StandardsTargetColumn {
  sourceKey: string;
  name: string;
  board: string;
  referenceSummaries: Record<StandardRole, string>;
  cells: Record<StandardRole, StandardsCell>;
}

export interface StandardsComparisonReport {
  standard: StandardDefinition;
  referenceKey: string;
  referenceName: string;
  referenceBoard: string;
  referenceSummaries: Record<StandardRole, string>;
  targets: StandardsTargetColumn[];
  sameCount: number;
  differentCount: number;
  missingCount: number;
  cannotDetermineCount: number;
}

export function validateStandardDraft(name: string, roles: readonly StandardRole[]): string | null {
  if (!name.trim()) return "Enter a name for the standard.";
  if (!roles.length) return "Select at least one function to compare.";
  return null;
}

export function statusLabel(status: CompareStatus): string {
  switch (status) {
    case "same": return "Same";
    case "different": return "Different";
    case "missing": return "Missing";
    case "cannot_determine": return "Cannot determine";
  }
}

export function formatStandardsMarkdown(report: StandardsComparisonReport): string {
  const lines = [
    `# Model Standards Report · ${report.standard.name}`,
    "",
    `Reference: **${report.referenceName}** (${report.referenceBoard})`,
    `Summary: ${report.sameCount} Same · ${report.differentCount} Different · ${report.missingCount} Missing · ${report.cannotDetermineCount} Cannot determine`,
    "",
    `| Function | Reference (${report.referenceName}) | ${report.targets.map(t => t.name).join(" | ")} |`,
    `| --- | --- | ${report.targets.map(() => "---").join(" | ")} |`,
  ];
  for (const role of report.standard.roles) {
    const refText = (report.referenceSummaries[role] ?? "—").replaceAll("|", "\\|");
    const cells = report.targets.map(t => {
      const c = t.cells[role];
      return c ? `${statusLabel(c.status)} (${c.targetSummary.replaceAll("|", "\\|")})` : "—";
    });
    lines.push(`| ${roleTitle(role)} | ${refText} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

export function formatEthosChecklistMarkdown(report: StandardsComparisonReport): string {
  const lines = [
    `# ETHOS Standardization Checklist · ${report.standard.name}`,
    `Reference: ${report.referenceName} (${report.referenceBoard})`,
    "",
  ];
  for (const target of report.targets) {
    const actionable = report.standard.roles
      .map(role => target.cells[role])
      .filter((c): c is StandardsCell => !!c && c.status !== "same");
    if (!actionable.length) continue;
    lines.push(`## ${target.name} (${target.board})`, "");
    for (const cell of actionable) {
      lines.push(`### ${roleTitle(cell.role)} · ${statusLabel(cell.status)}`);
      cell.ethosSteps.forEach((step, idx) => lines.push(`${idx + 1}. ${step}`));
      lines.push("");
    }
  }
  if (lines.length === 3) lines.push("All target models match the reference standard.");
  return lines.join("\n");
}
