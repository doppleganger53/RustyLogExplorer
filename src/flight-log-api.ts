import { Channel, invoke } from "@tauri-apps/api/core";
import type { FlightInterval } from "./flight-api";

export type Decision = "pending" | "accept" | "reject";
export interface CandidateSource extends Omit<FlightInterval, "label"> {
  id: string;
  path: string;
  aircraft: string;
  start: string;
  end: string;
  displayStart: string;
  duration: string;
  confidence: "confirmed" | "uncertain";
  evidence: string;
  notes: string;
  metrics: Record<string, number | null>;
}

export interface Candidate extends CandidateSource {
  relativePath: string;
  decision: Decision;
}

export interface LogEntry { aircraft: string; path: string }

export interface Logbook extends LogEntry {
  headers: string[];
  rows: string[][];
  digest: string;
}

export interface Catalog {
  outputDir: string;
  aircraft: string[];
  logs: LogEntry[];
}

export interface SourceReport {
  aircraft?: string | null;
  path: string;
  status: string;
  detail: string;
  rejectedSegments: { start: string; duration: string; classification: string; evidence: string }[];
}

interface RemovedFlight { datetime: string; duration: string; notes: string }

export interface LogPlan extends LogEntry {
  created: boolean;
  rebuilt: boolean;
  added: number;
  retained: number;
  protectedHistory: number;
  duplicates: number;
  late: { datetime: string; source: string }[];
  removed: RemovedFlight[];
  unmatchedNotes: RemovedFlight[];
  headers: string[];
  rows: string[][];
  schemaChanges: { before: string[]; after: string[]; added: string[]; removed: string[] };
}

export interface Review {
  readyAircraft: string[];
  revision: number;
  rebuild: boolean;
  candidates: Candidate[];
  sources: SourceReport[];
  plans: LogPlan[];
  blockers: string[];
  archive: { path: string; relativePath: string }[];
  archiveExclusions: { relativePath: string }[];
  pending: number;
  canSave: boolean;
}

export function isStaleReviewError(error: unknown): error is { kind: "staleReview"; message: string } {
  return !!error && typeof error === "object" && "kind" in error && error.kind === "staleReview" &&
    "message" in error && typeof error.message === "string";
}

type ReviewProgress =
  | { phase: "scanning" }
  | { phase: "analyzing"; completed: number; total: number; aircraft: string; path: string }
  | { phase: "preparing" };

export interface MetricOverrides {
  maxSensors?: string[] | null;
  excludeSensors?: string[] | null;
  autoVfr?: boolean | null;
  autoTemperatures?: boolean | null;
  autoServoCurrents?: boolean | null;
}

export interface Settings {
  policy: {
    max_sensors: string[];
    exclude_sensors: string[];
    auto_vfr: boolean;
    auto_temperatures: boolean;
    auto_servo_currents: boolean;
  };
  overrides: MetricOverrides;
  digest: string | null;
}

export const flightLogs = {
  catalog: (root: string | null, output: string | null) =>
    invoke<Catalog>("flight_log_catalog", { root, output }),
  review: (root: string, output: string, aircraft: string[], rebuild: boolean, request: number,
    onProgress: (progress: ReviewProgress) => void) =>
    invoke<Review | null>("flight_log_review", {
      root, output, aircraft, rebuild, request, progress: new Channel(onProgress),
    }),
  cancelReview: (request: number) => invoke<boolean>("flight_log_cancel_review", { request }),
  decide: (revision: number, candidateId: string, decision: Decision) =>
    invoke<Review>("flight_log_decide", { revision, candidateId, decision }),
  save: (revision: number, approveRebuild: boolean) =>
    invoke<{ changed: string[]; errors: string[] }>("flight_log_save", { revision, approveRebuild }),
  saveSelected: (revision: number, aircraft: string[]) =>
    invoke<{ changed: string[]; errors: string[] }>("flight_log_save_selected", { revision, aircraft }),
  archive: (revision: number, selection: string[]) =>
    invoke<{ moved: { source: string; destination: string }[]; errors: string[] }>(
      "flight_log_archive", { revision, selection },
    ),
  read: (output: string, aircraft: string) =>
    invoke<Logbook>("flight_log_read", { output, aircraft }),
  notes: (output: string, aircraft: string, rowNumber: number, notes: string, digest: string) =>
    invoke<Logbook>("flight_log_notes", { output, aircraft, rowNumber, notes, digest }),
  export: (output: string, aircraft: string, destination: string) =>
    invoke<void>("flight_log_export", { output, aircraft, destination }),
  settings: (output: string, aircraft: string) =>
    invoke<Settings>("flight_log_settings", { output, aircraft }),
  saveSettings: (output: string, aircraft: string, overrides: MetricOverrides, digest: string | null) =>
    invoke<Settings>("flight_log_save_settings", { output, aircraft, overrides, digest }),
  sources: (root: string, aircraft: string, start: string, duration: string) =>
    invoke<CandidateSource[]>("flight_log_sources", { root, aircraft, start, duration }),
};
