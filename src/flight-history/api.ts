import { invoke } from "@tauri-apps/api/core";
import type { CandidateSource, Catalog, Decision, Logbook } from "../flight-log-api";
import type { RecordingInterval } from "../recording-metrics";
import type { TrendSnapshot } from "../trends/api";

export interface HistorySource {
  candidate: CandidateSource;
  relativePath: string;
  digest: string;
  interval: RecordingInterval;
  decision: Decision;
}

export interface HistorySnapshot {
  sources: HistorySource[];
  archived?: { displayStart: string; duration: string }[];
  errors: string[];
}

export interface HistoryTrace {
  x: number[];
  timestamps: (string | null)[];
  sourceRows: number[];
  values: (number | null)[];
  recording: RecordingInterval;
}

export interface HistoryActions {
  refreshBackups(aircraft: string): void;
  onBookSaved(book: Logbook): void;
}

export interface HistoryWorkspace {
  setContext(root: string | null, catalog: Catalog, initialFleet?: TrendSnapshot["fleet"]): void;
  updateFleet(fleet: TrendSnapshot["fleet"]): void;
  invalidate(): void;
  refreshUnits(): void;
  show(): void;
}

export interface HistoryFlight {
  // Stable across renumbering. Unmatched or ambiguous rows have no selected source.
  key: string;
  aircraft: string;
  displayStart: string;
  duration: string;
  number: number | null;
  notes: string;
  event: string;
  archived?: boolean;
  held?: string;
  sources: HistorySource[];
  source: HistorySource | null;
}

export type Statistic = "min" | "max" | "average";

export interface InspectorOptions {
  root: string | null;
  flight: HistoryFlight;
  compare?: HistoryFlight;
  // Exact recorded label and unit. Channel IDs are recording-specific.
  sensor?: { label: string; unit: string | null };
  statistic: Statistic;
  previous?: () => void;
  next?: () => void;
  isCurrent(): boolean;
  // Omit save for read-only trace inspection. Notes require a numbered row.
  save?(notes: string, event: string): Promise<void>;
  close(): void;
}

export const historyApi = {
  load: (root: string, output: string, aircraft: string) =>
    invoke<HistorySnapshot>("flight_log_history", { root, output, aircraft }),
  trace: (root: string, source: HistorySource, channelId: number) => {
    const { aircraft, path, startSourceRow, endSourceRow } = source.candidate;
    return invoke<HistoryTrace>("flight_log_trace", {
      root, aircraft, path, digest: source.digest, startSourceRow, endSourceRow, channelId,
    });
  },
  export: (destination: string, rows: string[][]) =>
    invoke<void>("flight_history_export", { destination, rows }),
};
