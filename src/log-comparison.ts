import { lowerBound } from "./chart-extrema.js";
import { channelQuantity, channelScale } from "./display-units.js";
import { channelName } from "./telemetry-units.js";
import type { Channel, PlotData } from "./flight-api";

export type Alignment = "absolute" | "relative" | "event";
export type HorizontalAxis = "clockSeconds" | "elapsedSeconds" | "sampleIndex";

type Values = PlotData["series"][number]["values"];

interface AxisWindow {
  min: number;
  max: number;
}

export interface ComparisonInput {
  data: PlotData;
  matches: ReadonlyMap<number, number>;
  /** A checked flight can have holes in the detector clock. */
  gaps?: [number, number][];
  anchorRow?: number;
}

interface ComparisonAxis {
  axis: HorizontalAxis;
  primaryX: number[];
  primaryOrder: number[];
  primaryTimes: PlotData["clockSeconds"];
  plotX: number[];
  primarySlots: number[];
}

export interface ComparisonSet extends ComparisonAxis {
  files: Comparison[];
}

export interface Comparison extends ComparisonAxis {
  fileIndex: number;
  compareRows: (number | null)[];
  compareX: number[];
  compareSourceRows: number[];
  compareTimes: PlotData["clockSeconds"];
  overlap: AxisWindow | null;
  pairedX: number[];
  values: ReadonlyMap<number, Values>;
  comparisonSlots: number[];
}

export function matchChannels(
  primary: readonly Channel[], compare: readonly Channel[], cacheOtherUnits = false,
): Map<number, number> {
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
  // Only consider a unit substitution when the same named sensor has a
  // unique identity in both files. Never pair duplicates by converted text.
  const unique = (channels: readonly Channel[]) => {
    const names = new Map<string, Channel | null>();
    for (const channel of channels) {
      if (!channel.unit || !channelQuantity(channel)) continue;
      const name = channelName(channel).replace(/\.\d+$/, "");
      names.set(name, names.has(name) ? null : channel);
    }
    return names;
  };
  const others = unique(compare);
  for (const [name, channel] of unique(primary)) {
    const other = others.get(name);
    if (!channel || !other || matches.has(channel.id) || channel.unit === other.unit) continue;
    if (cacheOtherUnits || channelScale(channel).unit === channelScale(other).unit) matches.set(channel.id, other.id);
  }
  return matches;
}

// A remembered primary-only channel should not make a new Library comparison
// look empty. Only augment this view; leave the pilot's saved selection alone.
export function comparisonChannels(
  selected: ReadonlySet<number>, primary: readonly Channel[], others: readonly (readonly Channel[])[],
): Set<number> {
  const result = new Set(selected);
  const matches = others.map(channels => matchChannels(primary, channels)).filter(map => map.size);
  if (!matches.length) return result;
  const common = [...matches[0].keys()].filter(id => matches.every(map => map.has(id)));
  if (common.length) {
    if (!common.some(id => result.has(id))) result.add(common[0]);
  } else {
    for (const match of matches) {
      const ids = [...match.keys()];
      if (!ids.some(id => result.has(id))) result.add(ids[0]);
    }
  }
  return result;
}

// Reuse each channel's color across recordings. The legend and plot share
// the same dash pattern, indexed by file even when a channel is unmatched.
export function comparisonDash(index: number): number[] {
  const patterns = [[6, 4], [2, 3], [9, 3, 2, 3], [12, 5], [4, 3, 1, 3], [7, 2, 2, 2, 2, 2]];
  if (index < patterns.length) return patterns[index];
  // Additional files use a long lead dash followed by short/long pairs.
  const digits = (index - patterns.length).toString(2);
  return [10, 3, ...[...digits].flatMap(digit => [digit === "0" ? 1 : 4, 2])];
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

// Consume at most one row per file at each coordinate. A duplicate timestamp
// within one log must get another plot slot, in its original source order.
function mergeAxes(axes: { x: number[]; order: number[] }[]) {
  const plotX: number[] = [];
  const slots = axes.map(({ x }) => new Array<number>(x.length));
  const next = axes.map(() => 0);
  while (true) {
    let time = Infinity;
    for (let i = 0; i < axes.length; ++i) {
      const { x, order } = axes[i];
      if (next[i] < order.length) time = Math.min(time, x[order[next[i]]]);
    }
    if (time === Infinity) break;
    for (let i = 0; i < axes.length; ++i) {
      const { x, order } = axes[i];
      if (x[order[next[i]]] === time) slots[i][order[next[i]++]] = plotX.length;
    }
    plotX.push(time);
  }
  return { plotX, slots };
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
  return createComparisonSet(primary, [{ data: compare, matches: channelMatches }], alignment)?.files[0] ?? null;
}

export function createComparisonSet(
  primary: PlotData, inputs: readonly (ComparisonInput | null)[], alignment: Alignment,
): ComparisonSet | null {
  if (!primary.sourceRows.length) return null;
  const timeKey = alignment === "absolute" ? "clockSeconds" : "elapsedSeconds";
  const usable = inputs.flatMap((input, fileIndex) => {
    if (!input || !input.data.sourceRows.length) return [];
    const { data, matches } = input;
    const byId = new Map(data.series.map(({ channelId, values }) => [channelId, values]));
    const values = new Map<number, Values>();
    for (const [primaryId, compareId] of matches) {
      const series = byId.get(compareId);
      if (series?.some(value => value !== null)) values.set(primaryId, series);
    }
    return values.size ? [{ fileIndex, data, values, times: fillTimeline(data[timeKey]), input }] : [];
  });
  if (!usable.length) return null;

  // All visible series must use the same units. An unmatched log cannot
  // force a sample-index fallback or extend the plot's time range.
  const primaryTime = fillTimeline(primary[timeKey]);
  const timed = primaryTime !== null && usable.every(file => file.times !== null);
  const axis: HorizontalAxis = timed ? timeKey : "sampleIndex";
  const primaryX = timed ? primaryTime : primary.sourceRows.map((_, index) => index);
  const primaryOrder = sortedRows(primaryX);
  const axes = usable.map(({ times, data }) => {
    const x = timed ? times! : data.sourceRows.map((_, index) => index);
    return { x, order: sortedRows(x) };
  });
  const { plotX, slots } = mergeAxes([{ x: primaryX, order: primaryOrder }, ...axes]);
  const shared: ComparisonAxis = {
    axis, primaryX, primaryOrder, primaryTimes: timed ? primary[timeKey] : undefined, plotX, primarySlots: slots[0],
  };
  const files = usable.map(({ fileIndex, data, values, input }, i) => ({
    ...shared, fileIndex, values, comparisonSlots: slots[i + 1],
    compareSourceRows: data.sourceRows, compareTimes: timed ? data[timeKey] : undefined,
    ...pairSamples(shared, axes[i].x, axes[i].order, alignment, input),
  }));
  return { ...shared, files };
}

function pairSamples(
  { primaryX, primaryOrder, axis }: ComparisonAxis, compareX: number[], compareOrder: number[], alignment: Alignment,
  { gaps, anchorRow, data }: ComparisonInput,
) {
  const timed = axis !== "sampleIndex";
  const cursorX = alignment === "relative" && timed ? compareX.map((value) => Math.max(0, value)) : compareX;
  let cursorOrder = compareOrder;
  if (compareOrder.some((row, i) => row !== i)) {
    // Sloppy searches unordered recordings in source order. At equal distances
    // it keeps the first original row, including duplicate or clipped times.
    const firstAtTime = new Map<number, number>();
    cursorX.forEach((time, row) => { if (!firstAtTime.has(time)) firstAtTime.set(time, row); });
    cursorOrder = [...firstAtTime.values()].sort((left, right) => cursorX[left] - cursorX[right]);
  }
  const anchor = anchorRow === undefined ? -1 : data.sourceRows.indexOf(anchorRow);
  const gapStarts = gaps?.map(g => g[0]);
  const compareRows = primaryX.map((value, index) => {
    if (!timed) return Math.min(index, compareX.length - 1);
    if (alignment === "event") {
      // Unlike log-relative alignment, negative positions are real samples.
      if (value === 0 && anchor >= 0) return anchor;
      const gap = gaps && gapStarts && gaps[lowerBound(gapStarts, value) - 1];
      if (gap && value < gap[1]) return null;
    }
    const target = alignment === "relative" ? Math.max(0, value) : value;
    return nearestRow(cursorX, cursorOrder, target);
  });
  const pairedX: number[] = [];
  for (const row of primaryOrder) if (compareRows[row] !== null) pairedX.push(primaryX[row]);
  const min = Math.max(primaryX[primaryOrder[0]], compareX[compareOrder[0]]);
  const max = Math.min(primaryX[primaryOrder.at(-1)!], compareX[compareOrder.at(-1)!]);
  return { compareRows, compareX, overlap: min <= max ? { min, max } : null, pairedX };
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

