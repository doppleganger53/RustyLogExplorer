import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { RecordingInterval } from "./recording-metrics";

export interface Channel {
  id: number;
  label: string;
  unit?: string | null;
}

export interface FlightLog {
  logId: string;
  sourcePath: string;
  fileName: string;
  sampleCount: number;
  axisKind: "elapsedSeconds" | "sampleIndex";
  channels: Channel[];
  recording: RecordingInterval;
}

export interface SourceInterval {
  startSourceRow: number;
  endSourceRow: number;
}

export interface FlightInterval extends SourceInterval {
  label: string;
  startSeconds: number;
  endSeconds: number;
}

export interface PlotData {
  x: number[];
  clockSeconds?: (number | null)[];
  elapsedSeconds?: (number | null)[];
  sourceRows: number[];
  series: { channelId: number; values: (number | null)[] }[];
}

export interface Sample {
  sourceRow: number;
  hasExclusions: boolean;
  x: number;
  timestamp: string | null;
  values: (number | null)[];
}

type RecordingRole = "primary" | "compare";

export function sameLogPath(left: string, right: string): boolean {
  // A Library row and the Windows file picker can represent the same path differently.
  const key = (path: string) => path.replaceAll("\\", "/").toLowerCase()
    .replace(/^\/\/\?\/unc\//, "//").replace(/^\/\/\?\//, "");
  return key(left) === key(right);
}

interface SourceCheck {
  root: string;
  aircraft: string;
  digest: string;
  previousLogId: string | null;
}

export async function openLogPath(path: string, role: RecordingRole = "primary", sourceCheck?: SourceCheck): Promise<FlightLog> {
  const log = await invoke<Omit<FlightLog, "sourcePath">>("open_log", { path, role, sourceCheck });
  return { ...log, sourcePath: path };
}

export function releaseLog(logId: string): Promise<void> {
  return invoke("release_log", { logId });
}

export async function openLogSet(paths: string[]): Promise<FlightLog[]> {
  const logs = await invoke<Omit<FlightLog, "sourcePath">[]>("open_log_set", { paths });
  return logs.map((log, i) => ({ ...log, sourcePath: paths[i] }));
}

export async function pickLog(role: RecordingRole = "primary", primaryPath?: string): Promise<FlightLog | null> {
  const path = await open({
    title: role === "primary" ? "Open telemetry log" : "Load comparison recording",
    multiple: false,
    directory: false,
    filters: [{ name: "Telemetry logs", extensions: ["csv", "log"] }],
  });

  if (typeof path !== "string") return null;
  if (primaryPath && sameLogPath(path, primaryPath)) throw new Error("Choose a different recording from the primary.");
  return openLogPath(path, role);
}

export function plotChannels(logId: string, channelIds: number[]): Promise<PlotData> {
  return invoke<PlotData>("plot_channels", { logId, channelIds });
}

export function inspectSample(logId: string, sourceRow: number, channelIds: number[]): Promise<Sample> {
  return invoke<Sample>("inspect_sample", { logId, sourceRow, channelIds });
}
