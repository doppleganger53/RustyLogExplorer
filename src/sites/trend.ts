// SPDX-License-Identifier: GPL-3.0-or-later
// Adapted from SloppyLogExplorer's history-viewer.html at ba1659f.
import { format } from "./data";
import type { Period } from "./data";
import type { HistorySeries } from "./history-model.js";

export const seriesColors = ["#8bcdf7", "#f6b875", "#bbabff", "#77ddba", "#f5a7c6", "#ccda7a"];

const calendarTime = (date: string) => Date.parse(date.length === 7 ? date + "-01" : date);

function chartPosition(x: number, positions: number[]) {
  const upper = positions.findIndex(point => point >= x);
  if (upper < 0) return positions.length - 1;
  if (upper === 0) return 0;
  return upper - 1 + (x - positions[upper - 1]) / (positions[upper] - positions[upper - 1]);
}

export class HistoryTrend {
  private cache = document.createElement("canvas");
  private dirty = true;
  private dates: string[] = [];
  private periods: string[] = [];
  private series: HistorySeries[] = [];
  private chartXs: number[] = [];
  private frameXs: number[] = [];
  private channel = "";
  private grain: Period = "day";
  private position = 0;

  constructor(private canvas: HTMLCanvasElement, private tip: HTMLElement, onPosition: (p: number) => void) {
    new ResizeObserver(() => this.draw()).observe(canvas);
    const offset = (event: PointerEvent) => event.clientX - canvas.getBoundingClientRect().left;
    canvas.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary || !this.frameXs.length) return;
      canvas.setPointerCapture(event.pointerId);
      this.tip.hidden = true;
      onPosition(chartPosition(offset(event), this.frameXs));
    };
    canvas.onpointermove = event => {
      const x = offset(event);
      if (canvas.hasPointerCapture(event.pointerId)) {
        onPosition(chartPosition(x, this.frameXs));
        return;
      }
      const index = Math.round(chartPosition(x, this.chartXs));
      if (index < 0 || !this.dates.length) return;
      this.tip.textContent = [
        this.dates[index], ...this.series.map(({name, points}) =>
          `${name} · ${points[index] === null ? "No reading" : format(points[index])}`),
      ].join("\n");
      this.tip.hidden = false;
      this.tip.style.left = `${Math.max(0, Math.min(x + 7, canvas.clientWidth - this.tip.offsetWidth))}px`;
      this.tip.style.top = "0";
    };
    canvas.onpointerleave = () => { this.tip.hidden = true; };
  }

  setData(dates: string[], periods: string[], series: HistorySeries[], channel: string, grain: Period) {
    this.dates = dates;
    this.periods = periods;
    this.series = series;
    this.channel = channel;
    this.grain = grain;
    this.dirty = true;
    this.tip.hidden = true;
  }

  setPosition(position: number) {
    this.position = position;
    this.draw();
  }

  private rebuild(width: number, height: number, dpr: number) {
    this.cache.width = Math.round(width * dpr);
    this.cache.height = Math.round(height * dpr);
    const ctx = this.cache.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.font = "11px Segoe UI, sans-serif";
    const left = 42, right = Math.max(left + 1, width - 24), top = 10, bottom = height - 18;
    const times = this.dates.map(calendarTime);
    const first = times[0], last = times.at(-1) ?? first;
    const toX = (time: number) => last === first ? (left + right) / 2 : left + (right - left) * (time - first) / (last - first);
    this.chartXs = times.map(toX);
    this.frameXs = this.periods.map(date => toX(calendarTime(date)));
    let min = Infinity, max = -Infinity;
    for (const series of this.series) {
      for (const value of series.points) {
        if (value === null) continue;
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
    if (min === max) { min--; max++; }
    const style = getComputedStyle(this.canvas);
    const muted = style.getPropertyValue("--muted");
    ctx.fillStyle = muted;
    if (Number.isFinite(min)) {
      const toY = (value: number) => bottom - (bottom - top) * (value - min) / (max - min);
      ctx.strokeStyle = style.getPropertyValue("--border");
      ctx.textAlign = "right";
      for (let tick = 0; tick <= 2; tick++) {
        const value = min + (max - min) * tick / 2;
        ctx.fillText(format(value), left - 4, toY(value) + 3);
        ctx.beginPath();
        ctx.moveTo(left, toY(value));
        ctx.lineTo(right, toY(value));
        ctx.stroke();
      }
      this.series.forEach(({ name, points }, i) => {
        const selected = name === this.channel;
        ctx.fillStyle = ctx.strokeStyle = seriesColors[i % seriesColors.length];
        ctx.lineWidth = selected ? 2 : 1;
        const limit = (this.grain === "day" ? 1 : 31) * 86400000;
        points.forEach((value, k) => {
          if (value === null) return;
          const previous = points[k - 1];
          if (previous != null && times[k] - times[k - 1] <= limit) {
            ctx.beginPath();
            ctx.moveTo(this.chartXs[k - 1], toY(previous));
            ctx.lineTo(this.chartXs[k], toY(value));
            ctx.stroke();
          }
          ctx.beginPath();
          ctx.arc(this.chartXs[k], toY(value), selected ? 3 : 2, 0, 2 * Math.PI);
          ctx.fill();
        });
      });
    } else {
      ctx.fillText("No readings at this location", left, height / 2);
    }
    ctx.fillStyle = muted;
    ctx.textAlign = "left";
    let lastLabel = -Infinity;
    this.dates.forEach((date, i) => {
      const textWidth = ctx.measureText(date).width;
      const x = Math.min(width - textWidth, Math.max(0, this.chartXs[i] - textWidth / 2));
      if (x <= lastLabel + 8) return;
      ctx.fillText(date, x, height - 3);
      lastLabel = x + textWidth;
    });
    this.dirty = false;
  }

  private draw() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    const dpr = devicePixelRatio;
    if (!width || !height) return;
    if (this.dirty || this.cache.width !== Math.round(width * dpr) || this.cache.height !== Math.round(height * dpr)) {
      this.rebuild(width, height, dpr);
      this.canvas.width = this.cache.width;
      this.canvas.height = this.cache.height;
    }
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(this.cache, 0, 0, width, height);
    if (!this.frameXs.length) return;
    const left = Math.floor(this.position);
    const cursor = this.frameXs[left] + (this.frameXs[Math.ceil(this.position)] - this.frameXs[left]) * (this.position - left);
    ctx.fillStyle = getComputedStyle(this.canvas).getPropertyValue("--accent");
    ctx.fillRect(cursor - .75, 2, 1.5, height - 20);
  }
}
