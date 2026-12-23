import type { ChannelExtrema } from "../recording-metrics";
import type { HistoryTrace, Statistic } from "./api";

type Sensor = Pick<ChannelExtrema, "label" | "unit">;

export function sameSensor(a: Sensor, b: Sensor): boolean {
  return a.label === b.label && a.unit === b.unit;
}

// Channel numbers only identify columns within one recording.
export function sharedChannels(first: ChannelExtrema[], second?: ChannelExtrema[]): ChannelExtrema[][] {
  if (!second) return first.map(metric => [metric]);
  return first.flatMap(metric => {
    if (metric.duplicateHeader) return [];
    const matches = second.filter(other => !other.duplicateHeader && sameSensor(metric, other));
    return matches.length === 1 && first.filter(other => sameSensor(metric, other)).length === 1
      ? [[metric, matches[0]]] : [];
  });
}

export function sampleIndex(trace: HistoryTrace, metric: ChannelExtrema, statistic: Statistic): number {
  if (statistic === "average") return nearest(trace.x, trace.x.at(-1)! / 2);
  const extreme = metric[statistic];
  const index = trace.sourceRows.indexOf(extreme.sourceRow);
  if (index < 0 || trace.values[index] !== extreme.value) throw new Error("The source sample no longer matches.");
  return index;
}

export function nearest(xs: number[], target: number): number {
  let low = 0, high = xs.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (xs[mid] < target) low = mid + 1;
    else high = mid;
  }
  return low && target - xs[low - 1] < xs[low] - target ? low - 1 : low;
}

export function progress(seconds: number[], comparing: boolean): number[] {
  const duration = seconds.at(-1);
  if (duration === undefined) throw new Error("There are no samples for this flight.");
  if (duration === 0 && comparing) throw new Error("Both flights need elapsed time for a comparison.");
  return seconds.map(x => duration ? x / duration : 0);
}

export function viewport(cursor: number, zoom: number, previousStart?: number): number {
  const width = 1 / zoom;
  if (previousStart !== undefined && cursor >= previousStart && cursor <= previousStart + width) return previousStart;
  return Math.max(0, Math.min(1 - width, cursor - width / 2));
}
