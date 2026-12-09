import uPlot from "uplot";
import type { FlightLog, PlotData } from "./flight-api";
import "uplot/dist/uPlot.min.css";

export interface TrackStyle {
  label: string;
  unit: string | null;
  color: string;
}

interface WindowBounds {
  min: number;
  max: number;
}

interface PlotTrack {
  chart: uPlot;
  line: HTMLDivElement;
  gesture: HTMLDivElement;
}

interface ChartGesture {
  pointerId: number;
  startX: number;
  startView: WindowBounds;
  mode: "zoom" | "pan";
  moved: boolean;
}

const trackHeight = 160;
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

export function formatAxisPosition(value: number, axisKind: FlightLog["axisKind"]): string {
  return axisKind === "elapsedSeconds" ? formatElapsed(value) : formatCount(value);
}

function lowerBound(values: number[], value: number): number {
  let start = 0;
  let end = values.length;
  while (start < end) {
    const mid = start + Math.floor((end - start) / 2);
    if (values[mid] < value) start = mid + 1;
    else end = mid;
  }
  return start;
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
  private readonly x: number[];
  private readonly extent: WindowBounds;
  private readonly minimumSpan: number;
  private view: WindowBounds;
  private sampleIndex: number | null = null;
  private pinned = false;

  constructor(
    private readonly container: HTMLElement,
    data: PlotData,
    axisKind: FlightLog["axisKind"],
    channelStyles: Map<number, TrackStyle>,
    private readonly onSample: (index: number | null, pinned: boolean) => void,
    private readonly onView: (current: WindowBounds, full: boolean) => void,
    previousView: WindowBounds | null,
  ) {
    this.x = data.x;
    const first = this.x[0];
    const last = this.x[this.x.length - 1];
    const span = last - first;
    const margin = span > 0 ? span * 0.008 : 0.5;
    this.extent = { min: first - margin, max: last + margin };
    this.minimumSpan = span > 0 ? Math.min(span, axisKind === "elapsedSeconds" ? 0.02 : 1) : 1;
    this.view = this.extent;

    for (const series of data.series) {
      const style = channelStyles.get(series.channelId);
      if (style) this.addTrack(style, axisKind, series.values);
    }

    this.setWindow(previousView ?? this.extent, true);
    this.resize = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      if (width < 160) return;
      for (const { chart } of this.tracks) {
        if (chart.width !== width) chart.setSize({ width, height: trackHeight });
      }
    });
    this.resize.observe(container);
  }

  destroy(): void {
    this.resize.disconnect();
    for (const { chart } of this.tracks) chart.destroy();
    this.container.replaceChildren();
  }

  get window(): WindowBounds {
    return this.view;
  }

  get isPinned(): boolean {
    return this.pinned;
  }

  setSample(index: number | null, pinned = false, reveal = false): void {
    if (index === this.sampleIndex && pinned === this.pinned) return;
    this.sampleIndex = index;
    this.pinned = pinned;
    if (index !== null && reveal) {
      const x = this.x[index];
      if (x < this.view.min || x > this.view.max) {
        const half = (this.view.max - this.view.min) / 2;
        this.setWindow({ min: x - half, max: x + half });
      }
    }
    this.renderCursor();
    this.onSample(index, pinned);
  }

  step(amount: number): void {
    const start = this.sampleIndex ?? (amount > 0 ? -1 : this.x.length);
    this.setSample(clamp(start + amount, 0, this.x.length - 1), true, true);
  }

  goToEdge(last: boolean): void {
    this.setSample(last ? this.x.length - 1 : 0, true, true);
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

  reset(): void {
    this.setWindow(this.extent);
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
    this.onView(this.view, span === fullSpan);
  }

  private renderCursor(): void {
    const x = this.sampleIndex === null ? null : this.x[this.sampleIndex];
    const visible = x !== null && x >= this.view.min && x <= this.view.max;
    for (const { line } of this.tracks) {
      line.hidden = !visible;
      line.classList.toggle("is-pinned", this.pinned);
      if (visible) line.style.left = `${((x - this.view.min) / (this.view.max - this.view.min)) * 100}%`;
    }
  }

  private addTrack(style: TrackStyle, axisKind: FlightLog["axisKind"], values: (number | null)[]): void {
    const section = document.createElement("section");
    section.className = "chart-track";
    section.style.setProperty("--track-color", style.color);
    const head = document.createElement("div");
    head.className = "track-header";
    const name = document.createElement("h3");
    name.textContent = style.label;
    name.title = style.label;
    head.append(name);
    if (style.unit) {
      const unit = document.createElement("span");
      unit.className = "track-unit";
      unit.textContent = style.unit;
      head.append(unit);
    }
    const stats = describeValues(values);
    const metrics = document.createElement("div");
    metrics.className = "track-metrics";
    if (stats.min !== null && stats.max !== null) {
      metrics.append(this.extreme("Min", stats.min, stats.minIndex), this.extreme("Max", stats.max, stats.maxIndex));
    }
    if (stats.missing > 0) {
      const gaps = document.createElement("span");
      gaps.textContent = `${formatCount(stats.missing)} missing`;
      metrics.append(gaps);
    }
    head.append(metrics);
    const body = document.createElement("div");
    body.className = "track-plot";
    body.setAttribute("aria-hidden", "true");
    section.append(head, body);
    this.container.append(section);

    const chart = new uPlot({
      width: Math.max(160, this.container.clientWidth),
      height: trackHeight,
      padding: [9, 19, 0, 0],
      scales: { x: { time: false }, y: { auto: true } },
      cursor: { show: false },
      legend: { show: false },
      axes: [{
        stroke: "#91a5b0",
        font: axisFont,
        grid,
        ticks: { show: true, stroke: "#354a56", size: 4 },
        space: 85,
        size: 27,
        values: (_chart, splits) => splits.map((value) => {
          if (value < 0 || (axisKind === "sampleIndex" && !Number.isInteger(value))) return "";
          return formatAxisPosition(value, axisKind);
        }),
      }, {
        stroke: "#91a5b0",
        font: axisFont,
        grid,
        size: 71,
        space: 33,
        ticks: { show: true, stroke: "#354a56", size: 4 },
        values: (_chart, splits) => splits.map((value) => axisNumber.format(value)),
      }],
      series: [{}, {
        stroke: style.color,
        width: 1.55,
        spanGaps: false,
        points: {
          show: false,
          size: 4.5,
          fill: style.color,
          filter: (_chart, _series, _show, _gaps) => stats.isolated,
        },
      }],
    }, [this.x, values], body);

    if (stats.min === null) {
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
    chart.over.append(line, gesture);
    const track = { chart, line, gesture };
    this.tracks.push(track);
    this.bindPointer(track);
  }

  private extreme(label: string, value: number, index: number): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "track-extreme";
    button.title = `Inspect ${label.toLowerCase()}imum value ${exactNumber(value)}`;
    button.textContent = `${label} ${axisNumber.format(value)}`;
    button.addEventListener("click", () => this.setSample(index, true, true));
    return button;
  }

  private bindPointer({ chart, gesture: brush }: PlotTrack): void {
    const over = chart.over;
    let gesture: ChartGesture | null = null;
    const position = (event: MouseEvent) => {
      const rect = over.getBoundingClientRect();
      return clamp((event.clientX - rect.left) / rect.width, 0, 1);
    };
    const xAt = (fraction: number, view = this.view) => view.min + fraction * (view.max - view.min);

    over.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      this.container.focus({ preventScroll: true });
      gesture = {
        pointerId: event.pointerId,
        startX: position(event),
        startView: this.view,
        mode: event.shiftKey ? "pan" : "zoom",
        moved: false,
      };
      over.setPointerCapture(event.pointerId);
    });

    over.addEventListener("pointermove", (event) => {
      const fraction = position(event);
      if (!gesture) {
        if (!this.pinned) this.setSample(nearestIndex(this.x, xAt(fraction)));
        return;
      }

      const delta = gesture.startX - fraction;
      if (!gesture.moved && Math.abs(delta) * over.clientWidth < 5) return;
      gesture.moved = true;
      if (gesture.mode === "pan") {
        const { startView } = gesture;
        const shift = (startView.max - startView.min) * delta;
        this.setWindow({ min: startView.min + shift, max: startView.max + shift });
        return;
      }

      brush.hidden = false;
      brush.style.left = `${100 * Math.min(gesture.startX, fraction)}%`;
      brush.style.width = `${100 * Math.abs(delta)}%`;
    });

    over.addEventListener("pointerup", (event) => {
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const fraction = position(event);
      if (gesture.moved && gesture.mode === "zoom") {
        this.setWindow({
          min: xAt(Math.min(gesture.startX, fraction), gesture.startView),
          max: xAt(Math.max(gesture.startX, fraction), gesture.startView),
        });
      } else if (!gesture.moved) {
        const index = nearestIndex(this.x, xAt(fraction));
        this.setSample(index, !(this.pinned && index === this.sampleIndex));
      }
      gesture = null;
      brush.hidden = true;
    });

    over.addEventListener("lostpointercapture", () => {
      gesture = null;
      brush.hidden = true;
    });

    over.addEventListener("wheel", (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      this.zoom(event.deltaY < 0 ? 0.79 : 1.26, xAt(position(event)));
    }, { passive: false });
  }
}
