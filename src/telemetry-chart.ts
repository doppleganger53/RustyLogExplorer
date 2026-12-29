import uPlot from "uplot";
import { selectionBox } from "./box-zoom";
import type { PlotPoint, ZoomBox } from "./box-zoom";
import { extremaInRows, lowerBound, rowsInRange } from "./chart-extrema";
import type { Extrema, RowRange } from "./chart-extrema";
import type { ChannelGroup } from "./channel-grouping";
import type { DisplayScale } from "./display-units";
import type { FlightInterval, PlotData } from "./flight-api";
import { alignValues, comparisonDash } from "./log-comparison";
import type { ComparisonSet, HorizontalAxis } from "./log-comparison";
import type { TraceView } from "./trends/trace";
import "uplot/dist/uPlot.min.css";

export interface TrackStyle {
  label: string;
  scale: DisplayScale;
  color: string;
}

interface WindowBounds {
  min: number;
  max: number;
}

interface ChartViewState {
  x: WindowBounds;
  axis: HorizontalAxis;
  full: boolean;
  y: ReadonlyMap<string, WindowBounds>;
}

export interface AxisRange extends WindowBounds {
  name: string;
}

interface PlotTrack {
  chart: uPlot;
  line: HTMLDivElement;
  gesture: HTMLDivElement;
  section: HTMLElement;
  heading: HTMLElement;
  minimumWidth: number;
  overlay: boolean;
  axes: AxisGroup[];
}

interface PlotSeries extends TrackStyle {
  channelId: number;
  values: PlotData["series"][number]["values"];
  stats: ReturnType<typeof describeValues>;
}

export type ExtremaScope = "recording" | "visible" | "flight";

interface ExtremaButtons {
  series: PlotSeries;
  min: HTMLButtonElement;
  max: HTMLButtonElement;
  empty: HTMLSpanElement;
  missing: HTMLSpanElement;
  current: Extrema;
}

interface AxisGroup {
  key: string;
  identity: string;
  label: string;
  kind: ChannelGroup["kind"];
  series: PlotSeries[];
}

interface ChartGesture {
  pointerId: number;
  bounds: DOMRect;
  start: PlotPoint;
  startView: WindowBounds;
  mode: "zoom" | "pan";
  moved: boolean;
}

const trackHeight = 160;
const overlayMinPlotHeight = 190;
const axisWidth = 66;
const axisLabelWidth = 18;
const axisFont = '11px "Cascadia Mono", Consolas, monospace';
const grid = { show: true, stroke: "#26353e", width: 1 };
const countFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const axisNumber = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });

export function formatCount(value: number): string {
  return countFormat.format(value);
}

export function exactNumber(value: number): string {
  return Object.is(value, -0) ? "−0" : String(value);
}

export function formatElapsed(value: number): string {
  if (value < 0 || !Number.isFinite(value)) return "";
  const milliseconds = Math.round(value * 1000);
  const ms = milliseconds % 1000;
  const seconds = Math.floor(milliseconds / 1000) % 60;
  const minutes = Math.floor(milliseconds / 60000) % 60;
  const hours = Math.floor(milliseconds / 3600000);
  const pad = (part: number) => String(part).padStart(2, "0");
  const fraction = ms ? `.${String(ms).padStart(3, "0").replace(/0+$/, "")}` : "";
  return `${hours ? `${hours}:` : ""}${pad(minutes)}:${pad(seconds)}${fraction}`;
}

export function formatAxisPosition(value: number, axis: HorizontalAxis): string {
  if (axis === "clockSeconds") {
    return new Date(Math.round(value * 1000)).toISOString().slice(0, -1)
      .replace("T", " ").replace(/\.000$/, "");
  }
  if (axis === "elapsedSeconds") return (value < 0 ? "−" : "") + formatElapsed(Math.abs(value));
  return formatCount(value);
}

function nearestIndex(values: number[], value: number): number {
  const position = lowerBound(values, value);
  if (position === 0) return 0;
  if (position === values.length) return position - 1;
  return values[position] - value < value - values[position - 1] ? position : position - 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function scaleBounds(scale: uPlot.Scale): WindowBounds | null {
  const { min, max } = scale;
  if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min >= max) return null;
  return { min, max };
}

// Clock gaps lack an intervening CSV row. Clip the stroke without inventing
// a sample that the inspector could step to. uPlot supplies pixel-space gaps.
function clockGaps(chart: uPlot, missing: uPlot.Series.Gaps, gaps?: [number, number][]) {
  if (!gaps?.length) return missing;
  const all = missing.slice();
  for (const [start, end] of gaps) {
    const left = Math.max(chart.bbox.left, chart.valToPos(start, "x", true));
    const right = Math.min(chart.bbox.left + chart.bbox.width, chart.valToPos(end, "x", true));
    if (left < right) all.push([left, right]);
  }
  const merged: uPlot.Series.Gaps = [];
  for (const gap of all.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && gap[0] <= last[1]) last[1] = Math.max(last[1], gap[1]);
    else merged.push(gap);
  }
  return merged;
}

function describeValues(values: (number | null)[]) {
  let min: number | null = null;
  let max: number | null = null;
  let minIndex = 0;
  let maxIndex = 0;
  let missing = 0;
  const isolated = [];

  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === null) {
      missing += 1;
      continue;
    }
    if (min === null || value < min) {
      min = value;
      minIndex = index;
    }
    if (max === null || value > max) {
      max = value;
      maxIndex = index;
    }
    if (values[index - 1] == null && values[index + 1] == null) isolated.push(index);
  }

  return { min, max, minIndex, maxIndex, missing, isolated };
}

export class TelemetryChart {
  private readonly tracks: PlotTrack[] = [];
  private readonly resize: ResizeObserver;
  private readonly pointerEvents = new AbortController();
  private readonly fixedY = new Map<string, WindowBounds>();
  private readonly x: number[];
  private readonly sampleX: number[];
  private readonly sampleOrder: number[] | null;
  private readonly orderedSampleX: number[];
  private readonly extent: WindowBounds;
  private readonly minimumSpan: number;
  private readonly extremaButtons: ExtremaButtons[] = [];
  private readonly flightRows: RowRange | null;
  private extremaRows: RowRange | null = null;
  private view: WindowBounds;
  private sampleIndex: number | null = null;
  private pinned = false;

  constructor(
    private readonly container: HTMLElement,
    data: PlotData,
    private readonly axisKind: HorizontalAxis,
    channelStyles: Map<number, TrackStyle>,
    channelGroups: readonly ChannelGroup[],
    overlay: boolean,
    private readonly onSample: (index: number | null, pinned: boolean) => void,
    private readonly onView: (current: WindowBounds, full: boolean) => void,
    previousView: ChartViewState | null,
    private readonly onRangesChanged: () => void,
    private readonly comparison: ComparisonSet | null,
    private extremaScope: ExtremaScope,
    private readonly flightInterval: FlightInterval | null,
    private readonly comparisonColors: string[],
    private readonly trace: TraceView | null = null,
  ) {
    this.x = comparison?.plotX ?? data.x;
    this.sampleX = comparison?.primaryX ?? data.x;
    this.sampleOrder = comparison?.primaryOrder ?? null;
    this.orderedSampleX = this.sampleOrder?.map((index) => this.sampleX[index]) ?? this.sampleX;
    this.flightRows = flightInterval && !trace
      ? rowsInRange(data.sourceRows, flightInterval.startSourceRow, flightInterval.endSourceRow)
      : null;
    const first = this.x[0];
    const last = this.x[this.x.length - 1];
    const span = last - first;
    const margin = span > 0 ? span * 0.008 : 0.5;
    this.extent = { min: first - margin, max: last + margin };
    this.minimumSpan = span > 0 ? Math.min(span, axisKind === "sampleIndex" ? 1 : 0.02) : 1;
    this.view = this.extent;

    const channelSeries = new Map<number, PlotSeries>();
    for (const { channelId, values } of data.series) {
      const style = channelStyles.get(channelId);
      if (style) channelSeries.set(channelId, { ...style, channelId, values, stats: describeValues(values) });
    }
    const layout = overlay ? "overlay" : "track";
    const axes = channelGroups.flatMap((group, index) => {
      const series = group.channelIds.flatMap((id) => channelSeries.get(id) ?? []);
      if (!series.length) return [];
      const { label: name, scale } = series[0];
      const label = group.kind === "single" ? name + (scale.unit ? ` (${scale.unit})` : "") : group.title;
      // A fixed Y range belongs to the unit in which it was zoomed. Keep
      // the time window and all unaffected axes when preferences change.
      const identity = JSON.stringify([layout, group.id, series.map(s => s.scale.unit)]);
      return { key: overlay ? `group${index}` : "y", identity, label, kind: group.kind, series };
    });
    const labelCounts = new Map<string, number>();
    for (const axis of axes) labelCounts.set(axis.label, (labelCounts.get(axis.label) ?? 0) + 1);
    const numbered = new Map<string, number>();
    for (const axis of axes) {
      if (labelCounts.get(axis.label) === 1) continue;
      const sequence = (numbered.get(axis.label) ?? 0) + 1;
      numbered.set(axis.label, sequence);
      axis.label = `${axis.label} ${sequence}`;
    }
    if (overlay) {
      if (axes.length) this.addPlot(axes, true, previousView?.y);
    } else {
      for (const axis of axes) this.addPlot([axis], false, previousView?.y);
    }

    const restoreX = previousView && !previousView.full && previousView.axis === axisKind;
    this.setWindow(restoreX ? previousView.x : this.extent, true);
    this.resize = new ResizeObserver(() => {
      if (container.clientWidth < 160) return;
      for (const { chart, section, heading, minimumWidth, overlay } of this.tracks) {
        const size = this.plotSize(section, heading, minimumWidth, overlay);
        if (chart.width !== size.width || chart.height !== size.height) chart.setSize(size);
      }
    });
    this.resize.observe(container);
    for (const { heading } of this.tracks) this.resize.observe(heading);
  }

  destroy(): void {
    this.pointerEvents.abort();
    this.resize.disconnect();
    for (const { chart } of this.tracks) chart.destroy();
    this.container.replaceChildren();
  }

  get viewState(): ChartViewState {
    return { x: this.view, axis: this.axisKind, full: this.view === this.extent, y: new Map(this.fixedY) };
  }

  get visibleBounds(): WindowBounds {
    return this.view;
  }

  get axisRanges(): AxisRange[] {
    const [first] = this.tracks;
    if (!first) return [];
    const ranges: AxisRange[] = [];
    const x = scaleBounds(first.chart.scales.x);
    const axisNames = { clockSeconds: "Clock time (s)", elapsedSeconds: "Elapsed time (s)", sampleIndex: "Sample index" };
    if (x) ranges.push({ name: axisNames[this.axisKind], ...x });
    for (const { chart, axes } of this.tracks) {
      for (const { key, label } of axes) {
        const bounds = scaleBounds(chart.scales[key]);
        if (bounds) ranges.push({ name: label, ...bounds });
      }
    }
    return ranges;
  }

  get isPinned(): boolean {
    return this.pinned;
  }

  setSample(index: number | null, pinned = false, reveal = false): void {
    if (index !== null && reveal) {
      const x = this.sampleX[index];
      if (x < this.view.min || x > this.view.max) {
        const half = (this.view.max - this.view.min) / 2;
        this.setWindow({ min: x - half, max: x + half });
      }
    }
    if (index === this.sampleIndex && pinned === this.pinned) return;
    this.sampleIndex = index;
    this.pinned = pinned;
    this.renderCursor();
    this.onSample(index, pinned);
  }

  step(amount: number): void {
    const start = this.sampleIndex ?? (amount > 0 ? -1 : this.sampleX.length);
    this.setSample(clamp(start + amount, 0, this.sampleX.length - 1), true, true);
  }

  goToEdge(last: boolean): void {
    this.setSample(last ? this.sampleX.length - 1 : 0, true, true);
  }

  pan(direction: number): void {
    const delta = (this.view.max - this.view.min) * 0.24 * direction;
    this.setWindow({ min: this.view.min + delta, max: this.view.max + delta });
  }

  zoom(factor: number, anchor = (this.view.min + this.view.max) / 2): void {
    this.setWindow({
      min: anchor + (this.view.min - anchor) * factor,
      max: anchor + (this.view.max - anchor) * factor,
    });
  }

  showWindow(bounds: WindowBounds): void {
    this.setWindow(bounds);
  }

  setExtremaScope(scope: ExtremaScope): void {
    this.extremaScope = scope;
    this.extremaRows = null;
    this.updateExtrema();
  }

  reset(): void {
    this.fixedY.clear();
    // A Y-only zoom leaves X at the full extent, so force a re-range on reset.
    this.setWindow(this.extent, true);
  }

  private applyBox(track: PlotTrack, box: ZoomBox, gesture: ChartGesture): void {
    if (box.mode !== "y") {
      for (const { chart, axes } of this.tracks) {
        for (const { key, identity } of axes) {
          const bounds = scaleBounds(chart.scales[key]);
          if (bounds) this.fixedY.set(identity, bounds);
        }
      }
    }

    if (box.mode !== "x") {
      for (const { key, identity } of track.axes) {
        const a = track.chart.posToVal(box.top, key);
        const b = track.chart.posToVal(box.bottom, key);
        if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) continue;
        const bounds = { min: Math.min(a, b), max: Math.max(a, b) };
        this.fixedY.set(identity, bounds);
        track.chart.setScale(key, { ...bounds });
      }
    }

    if (box.mode !== "y") {
      const { min, max } = gesture.startView;
      const step = (max - min) / gesture.bounds.width;
      this.setWindow({ min: min + box.left * step, max: min + box.right * step });
    }
  }

  private setWindow(window: WindowBounds, initialize = false): void {
    const fullSpan = this.extent.max - this.extent.min;
    const span = clamp(window.max - window.min, this.minimumSpan, fullSpan);
    const min = clamp((window.min + window.max - span) / 2, this.extent.min, this.extent.max - span);
    const next = span === fullSpan ? this.extent : { min, max: min + span };
    if (!initialize && next.min === this.view.min && next.max === this.view.max) return;
    this.view = next;
    for (const { chart } of this.tracks) chart.setScale("x", { ...this.view });
    this.renderCursor();
    this.updateExtrema();
    this.onView(this.view, span === fullSpan);
  }

  private renderCursor(): void {
    const x = this.sampleIndex === null ? null : this.sampleX[this.sampleIndex];
    const visible = x !== null && x >= this.view.min && x <= this.view.max;
    for (const { line } of this.tracks) {
      line.hidden = !visible;
      line.classList.toggle("is-pinned", this.pinned);
      if (visible) line.style.left = `${((x - this.view.min) / (this.view.max - this.view.min)) * 100}%`;
    }
  }

  private seriesHeading(series: PlotSeries): HTMLElement {
    const { label, scale: { unit }, color, stats } = series;
    const head = document.createElement("div");
    head.className = "track-header";
    head.style.setProperty("--track-color", color);
    const name = document.createElement("h3");
    name.textContent = label;
    name.title = label;
    head.append(name);
    if (unit) {
      const unitLabel = document.createElement("span");
      unitLabel.className = "track-unit";
      unitLabel.textContent = unit;
      head.append(unitLabel);
    }
    const metrics = document.createElement("div");
    metrics.className = "track-metrics";
    const min = document.createElement("button");
    const max = document.createElement("button");
    const empty = document.createElement("span");
    empty.className = "track-no-extrema";
    empty.textContent = "No readings";
    const missing = document.createElement("span");
    missing.className = "track-missing";
    missing.textContent = `${formatCount(stats.missing)} missing`;
    const buttons = { series, min, max, empty, missing, current: stats };
    for (const [button, index] of [[min, "minIndex"], [max, "maxIndex"]] as const) {
      button.type = "button";
      button.className = "track-extreme";
      button.addEventListener("click", () => this.setSample(buttons.current[index], true, true));
    }
    min.dataset.extreme = "min";
    max.dataset.extreme = "max";
    this.extremaButtons.push(buttons);
    metrics.append(min, max, empty, missing);
    head.append(metrics);
    return head;
  }

  private overlayHeading(groups: AxisGroup[]): HTMLElement {
    const heading = document.createElement("div");
    heading.className = "overlay-legend";
    heading.setAttribute("role", "group");
    heading.setAttribute("aria-label", "Chart axes and channels");
    for (const group of groups) {
      const entry = document.createElement("div");
      entry.className = "overlay-axis";
      entry.dataset.groupKind = group.kind;
      entry.dataset.channelCount = String(group.series.length);
      entry.style.setProperty("--axis-color", group.series[0].color);
      entry.setAttribute("role", "group");
      entry.setAttribute("aria-label", group.label);
      if (group.kind !== "single") {
        const label = document.createElement("span");
        label.className = "overlay-axis-label";
        label.textContent = group.label;
        label.title = group.label;
        entry.append(label);
      }
      entry.append(...group.series.map((series) => this.seriesHeading(series)));
      heading.append(entry);
    }
    return heading;
  }

  private plotSize(section: HTMLElement, heading: HTMLElement, minimumWidth: number, overlay: boolean) {
    if (section.getClientRects().length === 0) {
      return { width: minimumWidth, height: overlay ? overlayMinPlotHeight : trackHeight };
    }
    const box = getComputedStyle(section);
    // Fit in layout pixels. Rounding up can toggle a scrollbar on every resize.
    const width = Math.max(minimumWidth, Math.floor(parseFloat(box.width)));
    const height = overlay
      ? Math.max(overlayMinPlotHeight, Math.floor(parseFloat(box.height) - parseFloat(getComputedStyle(heading).height)))
      : trackHeight;
    return { width, height };
  }

  private trackHeading(group: AxisGroup): HTMLElement {
    if (group.series.length === 1) return this.seriesHeading(group.series[0]);
    const heading = document.createElement("div");
    heading.className = "track-channels";
    heading.append(...group.series.map((series) => this.seriesHeading(series)));
    return heading;
  }

  private addPlot(groups: AxisGroup[], overlay: boolean, previousY?: ReadonlyMap<string, WindowBounds>): void {
    const allSeries = groups.flatMap(({ series }) => series);
    const comparison = this.comparison;
    const chartSeries = groups.flatMap(({ key, series }) => series.flatMap(({ channelId, color, values, stats }) => {
      const trace = (samples: PlotSeries["values"], isolated: number[], slots?: number[], dash?: number[], stroke = color) => ({
        options: {
          scale: key,
          stroke,
          width: dash ? 1.35 : 1.55,
          dash,
          spanGaps: false,
          gaps: (chart, _series, _first, _last, missing) =>
            clockGaps(chart, missing, dash ? this.trace?.baseline?.gaps : this.trace?.gaps),
          points: {
            show: false,
            size: 4.5,
            fill: stroke,
            filter: () => isolated.length ? isolated : null,
          },
        } satisfies uPlot.Series,
        values: slots ? alignValues(samples, slots, this.x.length) : samples,
      });
      const mainSlots = comparison?.primarySlots;
      const mainPoints = mainSlots ? stats.isolated.map((row) => mainSlots[row]) : stats.isolated;
      const primary = trace(values, mainPoints, mainSlots);
      const traces = [primary];
      for (const file of comparison?.files ?? []) {
        const paired = file.values.get(channelId);
        if (!paired) continue;
        const slots = file.comparisonSlots;
        const isolated = describeValues(paired).isolated.map(row => slots[row]);
        const stroke = this.comparisonColors.length ? this.comparisonColors[file.fileIndex % this.comparisonColors.length] : color;
        traces.push(trace(paired, isolated, slots, comparisonDash(file.fileIndex), stroke));
      }
      return traces;
    }));
    const section = document.createElement("section");
    section.className = overlay ? "chart-track overlay-track" : "chart-track";
    if (overlay) {
      section.style.setProperty("--overlay-plot-min-height", String(overlayMinPlotHeight) + "px");
    } else {
      section.setAttribute("role", "group");
      section.setAttribute("aria-label", `${groups[0].label} track`);
    }
    const heading = overlay ? this.overlayHeading(groups) : this.trackHeading(groups[0]);
    const body = document.createElement("div");
    body.className = "track-plot";
    section.append(heading, body);
    this.container.append(section);

    const minimumWidth = overlay ? 220 + groups.length * (axisWidth + axisLabelWidth) : 160;
    const scales: uPlot.Scales = { x: { time: false } };
    const axes = groups.map(({ key, identity, label, series }, index): uPlot.Axis => {
      const savedY = previousY?.get(identity);
      if (savedY) this.fixedY.set(identity, savedY);
      scales[key] = { ...savedY, auto: () => !this.fixedY.has(identity) };
      const color = overlay ? series[0].color : "#91a5b0";
      return {
        scale: key,
        side: index === 0 ? 3 : 1,
        label: overlay ? (label.length > 28 ? `${label.slice(0, 27)}…` : label) : undefined,
        labelFont: axisFont,
        labelSize: axisLabelWidth,
        labelGap: 2,
        stroke: color,
        font: axisFont,
        grid: index === 0 ? grid : { show: false },
        size: overlay ? axisWidth : 71,
        space: 33,
        ticks: { show: true, stroke: overlay ? color : "#354a56", size: 4 },
        values: (_chart, splits) => {
          const { scale } = series[0];
          if (scale.changed && series.every(s => s.scale.unit === scale.unit)) {
            const labels = splits.map(value => scale.formatDisplay(value));
            if (new Set(labels).size === labels.length) return labels;
          }
          return splits.map(value => axisNumber.format(value));
        },
      };
    });
    const chart = new uPlot({
      ...this.plotSize(section, heading, minimumWidth, overlay),
      padding: [9, 19, 0, 0],
      scales,
      cursor: { show: false },
      legend: { show: false },
      hooks: {
        draw: [this.onRangesChanged],
        drawClear: [chart => {
          if (!this.trace?.window) return;
          const [start, end] = this.trace.window;
          const { left, top, width, height } = chart.bbox;
          const x = Math.max(left, chart.valToPos(start, "x", true));
          const right = Math.min(left + width, chart.valToPos(end, "x", true));
          if (right <= x) return;
          chart.ctx.save();
          chart.ctx.fillStyle = "rgba(101, 223, 202, 0.22)";
          chart.ctx.fillRect(x, top, Math.max(1, right - x), height);
          chart.ctx.restore();
        }],
      },
      axes: [{
        stroke: "#91a5b0",
        font: axisFont,
        grid,
        ticks: { show: true, stroke: "#354a56", size: 4 },
        space: this.axisKind === "clockSeconds" ? 164 : 85,
        size: 27,
        values: (_chart, splits) => splits.map((value) => {
          if (this.axisKind === "sampleIndex" && (value < 0 || !Number.isInteger(value))) return "";
          if (value < 0 && !comparison && !this.trace?.baseline) return "";
          return formatAxisPosition(value, this.axisKind);
        }),
      }, ...axes],
      series: [{}, ...chartSeries.map(({ options }) => options)],
    }, [this.x, ...chartSeries.map(({ values }) => values)], body);

    if (allSeries.every(({ stats, channelId }) => stats.min === null
      && !comparison?.files.some(file => file.values.has(channelId)))) {
      const missing = document.createElement("div");
      missing.className = "track-no-values";
      missing.textContent = "No numeric values";
      body.append(missing);
    }

    const line = document.createElement("div");
    line.className = "track-cursor";
    line.hidden = true;
    const gesture = document.createElement("div");
    gesture.className = "track-gesture";
    gesture.hidden = true;
    chart.over.setAttribute("role", "img");
    chart.over.setAttribute("aria-label", overlay ? "Telemetry plot area" : `${groups[0].label} plot area`);
    chart.over.append(line, gesture);
    const track = { chart, line, gesture, section, heading, minimumWidth, overlay, axes: groups };
    this.tracks.push(track);
    this.bindPointer(track);
  }

  private updateExtrema(): void {
    const visible = this.extremaScope === "visible";
    const rows = visible
      ? rowsInRange(this.orderedSampleX, this.view.min, this.view.max)
      : this.extremaScope === "flight" ? this.flightRows : null;
    const rangeChanged = this.extremaRows?.start !== rows?.start || this.extremaRows?.end !== rows?.end;
    this.extremaRows = rows;
    const scope = visible ? "Visible range"
      : this.extremaScope === "flight" ? this.flightInterval?.label ?? "Selected flight" : "Whole recording";
    for (const entry of this.extremaButtons) {
      if (!rows) entry.current = entry.series.stats;
      else if (rangeChanged) entry.current = extremaInRows(entry.series.values, rows, visible ? this.sampleOrder : null);
      const { min, max, minIndex, maxIndex } = entry.current;
      this.updateExtremeButton(entry.min, "Min", min, minIndex, scope, entry.series.scale);
      this.updateExtremeButton(entry.max, "Max", max, maxIndex, scope, entry.series.scale);
      entry.empty.hidden = min !== null;
      entry.empty.title = `${scope} · No readings`;
      entry.missing.hidden = rows !== null || entry.series.stats.missing === 0;
    }
  }

  private updateExtremeButton(
    button: HTMLButtonElement, label: "Min" | "Max", value: number | null, index: number, scope: string, scale: DisplayScale,
  ): void {
    button.hidden = value === null;
    if (value === null) return;
    const x = this.sampleX[index];
    const offScreen = x < this.view.min || x > this.view.max;
    const formatted = scale.changed ? scale.formatDisplay(value) : axisNumber.format(value);
    const exact = scale.changed ? formatted : exactNumber(value);
    const text = `${label} ${formatted}${offScreen ? " · pan" : ""}`;
    const title = `${scope} · Inspect ${label.toLowerCase()}imum value ${exact}${offScreen ? " · Off-screen, pans to sample" : ""}`;
    if (button.textContent !== text) button.textContent = text;
    if (button.title !== title) button.title = title;
    button.classList.toggle("is-offscreen", offScreen);
  }

  private bindPointer(track: PlotTrack): void {
    const { chart, gesture: brush } = track;
    const over = chart.over;
    const { signal } = this.pointerEvents;
    let gesture: ChartGesture | null = null;
    const point = (event: MouseEvent, bounds: DOMRect): PlotPoint => ({
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    });
    const xAt = (event: MouseEvent) => {
      const bounds = over.getBoundingClientRect();
      const fraction = clamp(point(event, bounds).x / bounds.width, 0, 1);
      return this.view.min + fraction * (this.view.max - this.view.min);
    };
    const sampleAt = (event: MouseEvent): number | null => {
      const index = nearestIndex(this.orderedSampleX, xAt(event));
      const x = this.orderedSampleX[index];
      if (this.comparison && (x < this.view.min || x > this.view.max)) return null;
      return this.sampleOrder?.[index] ?? index;
    };
    const finish = () => {
      gesture = null;
      brush.hidden = true;
    };
    const panDrag = (drag: ChartGesture, end: PlotPoint) => {
      const delta = drag.start.x - clamp(end.x, 0, drag.bounds.width);
      if (!drag.moved && Math.abs(delta) < 5) return;
      drag.moved = true;
      const { min, max } = drag.startView;
      const shift = (max - min) * delta / drag.bounds.width;
      this.setWindow({ min: min + shift, max: max + shift });
    };

    over.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || gesture) return;
      const bounds = over.getBoundingClientRect();
      this.container.focus({ preventScroll: true });
      gesture = {
        pointerId: event.pointerId,
        bounds,
        start: point(event, bounds),
        startView: this.view,
        mode: event.shiftKey || event.ctrlKey ? "pan" : "zoom",
        moved: false,
      };
      over.setPointerCapture(event.pointerId);
    }, { signal });

    over.addEventListener("pointermove", (event) => {
      if (!gesture) {
        if (!this.pinned) this.setSample(sampleAt(event));
        return;
      }
      if (gesture.pointerId !== event.pointerId) return;

      const { width, height } = gesture.bounds;
      const end = point(event, gesture.bounds);
      if (gesture.mode === "pan") {
        panDrag(gesture, end);
        return;
      }

      const box = selectionBox(gesture.start, end, width, height);
      brush.hidden = box === null;
      if (!box) return;
      gesture.moved = true;
      brush.dataset.mode = box.mode;
      brush.style.left = `${100 * box.left / width}%`;
      brush.style.top = `${100 * box.top / height}%`;
      brush.style.width = `${100 * (box.right - box.left) / width}%`;
      brush.style.height = `${100 * (box.bottom - box.top) / height}%`;
    }, { signal });

    over.addEventListener("pointerup", (event) => {
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const { width, height } = gesture.bounds;
      const end = point(event, gesture.bounds);
      if (gesture.mode === "pan") panDrag(gesture, end);
      const box = gesture.mode === "zoom" ? selectionBox(gesture.start, end, width, height) : null;
      if (box) this.applyBox(track, box, gesture);
      else if (!gesture.moved) {
        const index = sampleAt(event);
        this.setSample(index, index !== null && !(this.pinned && index === this.sampleIndex));
      }
      finish();
    }, { signal });

    over.addEventListener("pointercancel", finish, { signal });
    over.addEventListener("lostpointercapture", finish, { signal });
    window.addEventListener("blur", finish, { signal });

    over.addEventListener("wheel", (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (!gesture) this.zoom(event.deltaY < 0 ? 0.79 : 1.26, xAt(event));
    }, { passive: false, signal });
  }
}
