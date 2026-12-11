import type { Channel, PlotData } from "./flight-api";

export type Alignment = "absolute" | "relative";
export type HorizontalAxis = "clockSeconds" | "elapsedSeconds" | "sampleIndex";

type Values = PlotData["series"][number]["values"];

export interface Comparison {
  axis: HorizontalAxis;
  primaryX: number[];
  primaryOrder: number[];
  compareRows: (number | null)[];
  compareX: number[];
  compareSourceRows: number[];
  primaryTimes: PlotData["clockSeconds"];
  compareTimes: PlotData["clockSeconds"];
  overlap: { min: number; max: number } | null;
  hasPairedSamples: boolean;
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
  const min = Math.max(primaryX[primaryOrder[0]], compareX[compareOrder[0]]);
  const max = Math.min(primaryX[primaryOrder.at(-1)!], compareX[compareOrder.at(-1)!]);
  const merged = mergeAxes(primaryX, primaryOrder, compareX, compareOrder);
  return {
    axis, primaryX, primaryOrder, compareRows, compareX, compareSourceRows: compare.sourceRows,
    primaryTimes: timed ? primary[timeKey] : undefined, compareTimes: timed ? compare[timeKey] : undefined,
    overlap: min <= max ? { min, max } : null,
    hasPairedSamples: compareRows.some((row) => row !== null),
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

export function comparisonNotice(comparison: Comparison, visible?: { min: number; max: number }): string {
  const { overlap, hasPairedSamples } = comparison;
  if (!overlap || !hasPairedSamples) return "No overlapping samples";
  if (visible && (visible.max < overlap.min || visible.min > overlap.max)) {
    return "No overlap in visible range";
  }
  return comparison.axis === "sampleIndex" ? "Dashed · sample index" : "Dashed";
}

export function primaryClockOrigin(data: PlotData): number | null {
  const row = data.clockSeconds?.findIndex((clock, index) => clock !== null && data.elapsedSeconds?.[index] != null) ?? -1;
  return row < 0 ? null : data.clockSeconds![row]! - data.elapsedSeconds![row]!;
}

export function readingDelta(primary: number | null | undefined, compare: number | null | undefined): number | null {
  if (primary == null || compare == null) return null;
  const delta = primary - compare;
  return Number.isFinite(delta) ? delta : null;
}

