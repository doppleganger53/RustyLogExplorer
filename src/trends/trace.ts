import type { Channel, FlightLog, PlotData } from "../flight-api";
import type { ComparisonInput } from "../log-comparison";
import type { Assessment, Sensor } from "./api";

// Mirror the native check. The reference indexes point into this sensor's
// chronological history, including gaps, not the filtered chart.
export function baselineFor(sensor: Sensor, point: Assessment): Assessment | null {
  if (point.median === null) return null;
  let best: Assessment | null = null;
  let distance = Infinity, newest = -1;
  for (const i of point.reference) {
    const p = sensor.points[i];
    if (!p?.qualified || p.flightId === point.flightId || p.period !== point.period || !p.raw || !p.sustained) continue;
    const delta = Math.abs(p.sustained.value - point.median);
    if (delta < distance || (delta === distance && i > newest)) {
      best = p;
      distance = delta;
      newest = i;
    }
  }
  return best;
}

interface Side {
  path: string;
  aircraft: string;
  digest: string;
  flightId: string;
  interval: FlightLog["recording"];
  startSeconds: number;
  endSeconds: number;
  startSourceRow: number;
  endSourceRow: number;
  anchorRow: number;
  anchorSeconds: number;
  window: [number, number] | null;
  target: number;
  contributors: number[];
  channels: Channel[];
  missing: string[];
  x: number[];
  timestamps: (string | null)[];
  sourceRows: number[];
  gaps: [number, number][];
  series: PlotData["series"];
}

export interface TrendTrace {
  primary: Side;
  baseline: Side | null;
}

export interface TraceView {
  log: FlightLog;
  reference: FlightLog | null;
  selected: number[];
  related: number[];
  missing: string[];
  primary: PlotData;
  baseline: ComparisonInput | null;
  timestamps: Side["timestamps"];
  baselineTimes: Side["timestamps"];
  window: [number, number] | null;
  gaps: [number, number][];
  origin: number;
}

// Detector clocks have microsecond resolution. Subtract in those units so
// equal event offsets from different origins occupy the same chart slot.
function offsetSeconds(time: number, origin: number) {
  return (Math.round(time * 1e6) - Math.round(origin * 1e6)) / 1e6;
}

function shift([from, to]: [number, number], origin: number): [number, number] {
  return [offsetSeconds(from, origin), offsetSeconds(to, origin)];
}

function plot(side: Side, offset: number): PlotData {
  const x = side.x.map(t => offsetSeconds(t, offset));
  return { x, elapsedSeconds: x, sourceRows: side.sourceRows, series: [...side.series] };
}

export function traceView(
  log: FlightLog, { primary, baseline }: TrendTrace, referenceLabel: string, contributor?: string,
): TraceView {
  const matches = new Map<number, number>();
  const channels = [...log.channels];
  const primaryMissing = new Set(primary.missing), baselineMissing = new Set(baseline?.missing);
  const offset = baseline ? primary.anchorSeconds : 0;
  const data = plot(primary, offset);
  const related = primary.channels.map(c => c.id);
  const same = (a: Channel, b: Channel) => a.label === b.label && a.unit === b.unit;
  if (!primary.channels.every(c => channels.some(other => other.id === c.id && same(c, other)))) {
    throw new Error("The selected channels changed. Refresh Trends and try again.");
  }
  if (baseline) {
    for (const channel of primary.channels) {
      const peer = baseline.channels.find(other => same(channel, other));
      if (peer) matches.set(channel.id, peer.id);
      else baselineMissing.add(channel.label);
    }
    for (const peer of baseline.channels) {
      if (primary.channels.some(channel => same(channel, peer))) continue;
      // A baseline-only peer has no source column on the primary side. A
      // negative local ID cannot collide with a native channel ID.
      primaryMissing.add(peer.label);
      const id = -1 - peer.id;
      channels.push({ ...peer, id });
      related.push(id);
      matches.set(id, peer.id);
      data.series.push({ channelId: id, values: new Array(primary.x.length).fill(null) });
    }
  }
  const target = contributor && contributor !== "all"
    ? primary.channels.find(c => primary.contributors.includes(c.id) && c.label === contributor)?.id
    : primary.target;
  if (target === undefined || !related.includes(target)) throw new Error("The selected reading is no longer available.");
  const selected = contributor === "all" && primary.contributors.length ? primary.contributors : [target];
  const missing = [];
  if (primaryMissing.size) missing.push("Flight missing · " + [...primaryMissing].join(", "));
  if (baselineMissing.size) missing.push("Baseline missing · " + [...baselineMissing].join(", "));
  return {
    log: { ...log, channels, axisKind: "elapsedSeconds", recording: primary.interval, sampleCount: data.x.length },
    reference: baseline && {
      logId: "", fileName: "Baseline · " + referenceLabel, sourcePath: baseline.path,
      channels: baseline.channels, axisKind: "elapsedSeconds", recording: baseline.interval, sampleCount: baseline.x.length,
    },
    selected: baseline ? related : selected, related, missing, primary: data, timestamps: primary.timestamps,
    baseline: baseline && {
      data: plot(baseline, baseline.anchorSeconds), matches, anchorRow: baseline.anchorRow,
      gaps: baseline.gaps.map(g => shift(g, baseline.anchorSeconds)),
    },
    baselineTimes: baseline?.timestamps ?? [],
    window: primary.window && shift(primary.window, offset),
    gaps: primary.gaps.map(g => shift(g, offset)),
    origin: primary.startSeconds + offset,
  };
}

// The primary handle still supports manually choosing any numeric channel.
// Project extra series onto the checked detector clock, preserving holes.
export async function tracePlot(
  view: TraceView, selected: number[], load: (id: string, channels: number[]) => Promise<PlotData>,
): Promise<PlotData> {
  const { primary } = view;
  const allowed = new Set(selected);
  const series = primary.series.filter(line => allowed.has(line.channelId));
  const extra = selected.filter(id => !series.some(line => line.channelId === id));
  if (extra.length) {
    const whole = await load(view.log.logId, extra);
    for (const line of whole.series) series.push({
      channelId: line.channelId,
      values: primary.sourceRows.map((row, i) => view.timestamps[i] === null ? null : line.values[row] ?? null),
    });
  }
  return { ...primary, series };
}
