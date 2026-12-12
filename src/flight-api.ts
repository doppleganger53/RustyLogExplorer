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

export async function openLogPath(path: string, role: RecordingRole = "primary"): Promise<FlightLog> {
  const log = await invoke<Omit<FlightLog, "sourcePath">>("open_log", { path, role });
  return { ...log, sourcePath: path };
}

export async function pickLog(role: RecordingRole = "primary"): Promise<FlightLog | null> {
  const path = await open({
    title: role === "primary" ? "Open telemetry log" : "Load comparison recording",
    multiple: false,
    directory: false,
    filters: [{ name: "Telemetry logs", extensions: ["csv", "log"] }],
  });

  return typeof path === "string" ? openLogPath(path, role) : null;
}

export function plotChannels(logId: string, channelIds: number[]): Promise<PlotData> {
  return invoke<PlotData>("plot_channels", { logId, channelIds });
}

export function inspectSample(logId: string, sourceRow: number, channelIds: number[]): Promise<Sample> {
  return invoke<Sample>("inspect_sample", { logId, sourceRow, channelIds });
}
