import { lowerBound } from "./chart-extrema.js";
import type { Channel, PlotData } from "./flight-api";

export type Alignment = "absolute" | "relative";
export type HorizontalAxis = "clockSeconds" | "elapsedSeconds" | "sampleIndex";

type Values = PlotData["series"][number]["values"];

interface AxisWindow {
  min: number;
  max: number;
}

export interface Comparison {
  axis: HorizontalAxis;
  primaryX: number[];
  primaryOrder: number[];
  compareRows: (number | null)[];
  compareX: number[];
  compareSourceRows: number[];
  primaryTimes: PlotData["clockSeconds"];
  compareTimes: PlotData["clockSeconds"];
  overlap: AxisWindow | null;
  pairedX: number[];
  values: ReadonlyMap<number, Values>;
  plotX: number[];
  primarySlots: number[];
  comparisonSlots: number[];
}

export function matchChannels(primary: readonly Channel[], compare: readonly Channel[]): Map<number, number> {
  const byLabel = new Map<string, number[]>();
  for (const { label, id } of compare) {
    const matches = byLabel.get(label);
    if (matches) matches.push(id);
    else byLabel.set(label, [id]);
  }

  const offsets = new Map<string, number>();
  const matches = new Map<number, number>();
  for (const { label, id } of primary) {
    const offset = offsets.get(label) ?? 0;
    offsets.set(label, offset + 1);
    const compareId = byLabel.get(label)?.[offset];
    if (compareId !== undefined) matches.set(id, compareId);
  }
  return matches;
}

export function fillTimeline(values: readonly (number | null)[] | undefined): number[] | null {
  const first = values?.find((value): value is number => value !== null && Number.isFinite(value));
  if (first === undefined || !values) return null;
  let previous = first;
  return values.map((value) => {
    if (value !== null && Number.isFinite(value)) previous = value;
    return previous;
  });
}

function sortedRows(x: readonly number[]): number[] {
  const rows = x.map((_, index) => index);
  if (x.some((value, index) => index > 0 && value < x[index - 1])) {
    rows.sort((left, right) => x[left] - x[right]);
  }
  return rows;
}

function nearestRow(x: number[], rows: number[], target: number): number | null {
  if (target < x[rows[0]] || target > x[rows[rows.length - 1]]) return null;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (x[rows[middle]] < target) low = middle + 1;
    else high = middle;
  }
  const later = rows[low];
  if (!low || x[later] === target) return later;
  const earlier = rows[low - 1];
  const before = target - x[earlier];
  const after = x[later] - target;
  if (before === after) return Math.min(earlier, later);
  return before < after ? earlier : later;
}

function mergeAxes(primaryX: number[], primaryOrder: number[], compareX: number[], compareOrder: number[]) {
  const plotX: number[] = [];
  const primarySlots: number[] = [];
  const comparisonSlots: number[] = [];
  let i = 0;
  let j = 0;
  while (i < primaryOrder.length || j < compareOrder.length) {
    const primary = primaryX[primaryOrder[i]] ?? Infinity;
    const compare = compareX[compareOrder[j]] ?? Infinity;
    const slot = plotX.length;
    plotX.push(Math.min(primary, compare));
    if (primary <= compare) primarySlots[primaryOrder[i++]] = slot;
    if (compare <= primary) comparisonSlots[compareOrder[j++]] = slot;
  }
  return { plotX, primarySlots, comparisonSlots };
}

export function alignValues(values: Values, slots: number[], length: number): (number | null | undefined)[] {
  // Empty buckets come from the other log's timeline. Only recorded nulls break the trace.
  const aligned = new Array<number | null | undefined>(length).fill(undefined);
  for (let row = 0; row < slots.length; row += 1) aligned[slots[row]] = values[row];
  return aligned;
}

export function createComparison(
  primary: PlotData,
  compare: PlotData,
  channelMatches: ReadonlyMap<number, number>,
  alignment: Alignment,
): Comparison | null {
  const compareSeries = new Map(compare.series.map(({ channelId, values }) => [channelId, values]));
  const values = new Map<number, Values>();
  for (const [primaryId, compareId] of channelMatches) {
    const series = compareSeries.get(compareId);
    if (series?.some((value) => value !== null)) values.set(primaryId, series);
  }
  if (!values.size || !primary.sourceRows.length || !compare.sourceRows.length) return null;

  const timeKey = alignment === "absolute" ? "clockSeconds" : "elapsedSeconds";
  const primaryTime = fillTimeline(primary[timeKey]);
  const compareTime = fillTimeline(compare[timeKey]);
  const timed = primaryTime !== null && compareTime !== null;
  const axis = timed ? timeKey : "sampleIndex";
  const primaryX = timed ? primaryTime : primary.sourceRows.map((_, index) => index);
  const compareX = timed ? compareTime : compare.sourceRows.map((_, index) => index);
  const primaryOrder = sortedRows(primaryX);
  const compareOrder = sortedRows(compareX);
  const cursorX = alignment === "relative" && timed ? compareX.map((value) => Math.max(0, value)) : compareX;
  let cursorOrder = compareOrder;
  if (compareOrder.some((row, i) => row !== i)) {
    // Sloppy searches unordered recordings in source order. At equal distances
    // it keeps the first original row, including duplicate or clipped times.
    const firstAtTime = new Map<number, number>();
    cursorX.forEach((time, row) => { if (!firstAtTime.has(time)) firstAtTime.set(time, row); });
    cursorOrder = [...firstAtTime.values()].sort((left, right) => cursorX[left] - cursorX[right]);
  }
  const compareRows = primaryX.map((value, index) => {
    if (!timed) return Math.min(index, compareX.length - 1);
    const target = alignment === "relative" ? Math.max(0, value) : value;
    return nearestRow(cursorX, cursorOrder, target);
  });
  const pairedX: number[] = [];
  for (const row of primaryOrder) if (compareRows[row] !== null) pairedX.push(primaryX[row]);
  const min = Math.max(primaryX[primaryOrder[0]], compareX[compareOrder[0]]);
  const max = Math.min(primaryX[primaryOrder.at(-1)!], compareX[compareOrder.at(-1)!]);
  const merged = mergeAxes(primaryX, primaryOrder, compareX, compareOrder);
  return {
    axis, primaryX, primaryOrder, compareRows, compareX, compareSourceRows: compare.sourceRows,
    primaryTimes: timed ? primary[timeKey] : undefined, compareTimes: timed ? compare[timeKey] : undefined,
    overlap: min <= max ? { min, max } : null,
    pairedX,
    values, ...merged,
  };
}

export function comparisonSample(comparison: Comparison, index: number) {
  const row = comparison.compareRows[index];
  if (row == null) return null;
  const sourceRow = comparison.compareSourceRows[row];
  const position = comparison.compareX[row];
  const offset = position - comparison.primaryX[index];
  const estimatedTime = comparison.axis !== "sampleIndex"
    && (comparison.primaryTimes?.[index] == null || comparison.compareTimes?.[row] == null);
  return { sourceRow, position, offset, estimatedTime, distant: Math.abs(offset) > 1 };
}

export function comparisonNotice(comparison: Comparison, visible?: AxisWindow): string {
  const { overlap, pairedX } = comparison;
  if (!overlap || !pairedX.length) return "No overlapping samples";
  if (visible) {
    if (visible.max < overlap.min || visible.min > overlap.max) return "No overlap in visible range";
    const next = lowerBound(pairedX, visible.min);
    if (next === pairedX.length || pairedX[next] > visible.max) return "No paired samples in visible range";
  }
  return comparison.axis === "sampleIndex" ? "Dashed · sample index" : "Dashed";
}

function primaryClockOrigin(data: PlotData): number | null {
  const row = data.clockSeconds?.findIndex((clock, index) => clock !== null && data.elapsedSeconds?.[index] != null) ?? -1;
  return row < 0 ? null : data.clockSeconds![row]! - data.elapsedSeconds![row]!;
}

function indexAtTime(times: number[], value: number, upper = false): number {
  const next = lowerBound(times, value, upper);
  if (next === 0) return 0;
  if (next === times.length) return next - 1;
  const before = times[next - 1];
  return next - 1 + (value - before) / (times[next] - before);
}

function timeAtIndex(times: number[], value: number): number {
  const index = Math.max(0, Math.min(value, times.length - 1));
  const before = Math.floor(index);
  const start = times[before];
  return start + (index - before) * (times[Math.ceil(index)] - start);
}

export function rebasePrimaryWindow(
  data: PlotData, window: AxisWindow, from: HorizontalAxis, to: HorizontalAxis,
): AxisWindow | null {
  if (from === to) return window;
  if (from !== "sampleIndex" && to !== "sampleIndex") {
    const origin = primaryClockOrigin(data);
    if (origin === null) return null;
    const offset = to === "clockSeconds" ? origin : -origin;
    return { min: window.min + offset, max: window.max + offset };
  }

  const fromIndex = from === "sampleIndex";
  const timeKey = from === "sampleIndex" ? to : from;
  if (timeKey === "sampleIndex") return null;
  const times = fillTimeline(data[timeKey]);
  if (!times?.length) return null;
  if (!times.some((time, row) => row > 0 && time < times[row - 1])) {
    // Interpolate fractional window edges so irregular but ordered logs
    // keep the same samples when toggling a timestamp-less comparison.
    return fromIndex
      ? { min: timeAtIndex(times, window.min), max: timeAtIndex(times, window.max) }
      : { min: indexAtTime(times, window.min), max: indexAtTime(times, window.max, true) };
  }

  // Source rows may be disjoint when shown in clock order. Use the smallest
  // continuous interval containing the selected rows, or the closest row.
  let min = Infinity;
  let max = -Infinity;
  let closest = Infinity;
  for (let row = 0; row < times.length; row += 1) {
    const position = fromIndex ? row : times[row];
    const target = fromIndex ? times[row] : row;
    const distance = Math.max(window.min - position, position - window.max, 0);
    if (distance > closest) continue;
    if (distance < closest) {
      min = max = target;
      closest = distance;
    } else {
      min = Math.min(min, target);
      max = Math.max(max, target);
    }
  }
  return { min, max };
}

export function readingDelta(primary: number | null | undefined, compare: number | null | undefined): number | null {
  if (primary == null || compare == null) return null;
  const delta = primary - compare;
  return Number.isFinite(delta) ? delta : null;
}

