import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

export interface Channel {
  id: number;
  label: string;
  unit?: string | null;
}

export interface FlightLog {
  logId: string;
  fileName: string;
  sampleCount: number;
  axisKind: "elapsedSeconds" | "sampleIndex";
  channels: Channel[];
}

export interface PlotData {
  x: number[];
  sourceRows: number[];
  series: { channelId: number; values: (number | null)[] }[];
}

export interface Sample {
  sourceRow: number;
  x: number;
  timestamp: string | null;
  values: (number | null)[];
}

export async function pickLog(): Promise<FlightLog | null> {
  const path = await open({
    title: "Open telemetry log",
    multiple: false,
    directory: false,
    filters: [{ name: "Telemetry logs", extensions: ["csv", "log"] }],
  });

  return typeof path === "string" ? invoke<FlightLog>("open_log", { path }) : null;
}

export function plotChannels(logId: string, channelIds: number[]): Promise<PlotData> {
  return invoke<PlotData>("plot_channels", { logId, channelIds });
}

export function inspectSample(logId: string, sourceRow: number, channelIds: number[]): Promise<Sample> {
  return invoke<Sample>("inspect_sample", { logId, sourceRow, channelIds });
}
