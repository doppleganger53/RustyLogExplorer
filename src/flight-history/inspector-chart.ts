import { axisTicks, type DisplayScale } from "../display-units";
import type { ChannelExtrema } from "../recording-metrics";
import type { HistoryTrace } from "./api";
import { nearest } from "./inspector-model";

export interface Series {
  trace: HistoryTrace;
  metric: ChannelExtrema;
  positions: number[];
}

const left = 74, right = 18;
const grid = "#293a44";

export function clickedProgress(canvas: HTMLCanvasElement, offset: number, start: number, zoom: number) {
  const fraction = (offset - left) / (canvas.clientWidth - left - right);
  return start + Math.max(0, Math.min(1, fraction)) / zoom;
}

export function drawChart(canvas: HTMLCanvasElement, series: Series[], indices: number[],
  scale: DisplayScale, start: number, zoom: number) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ctx = canvas.getContext("2d")!;
  canvas.width = Math.round(width * devicePixelRatio);
  canvas.height = Math.round(height * devicePixelRatio);
  ctx.scale(devicePixelRatio, devicePixelRatio);
  const top = 16, bottom = height - 30, plotWidth = width - left - right;
  const low = Math.min(...series.map(s => s.metric.min.value));
  const high = Math.max(...series.map(s => s.metric.max.value));
  const X = (p: number) => left + (p - start) * zoom * plotWidth;
  const Y = (v: number) => high === low ? (top + bottom) / 2
    : top + (high - v) / (high - low) * (bottom - top);
  ctx.fillStyle = "#b4c5d0";
  ctx.font = "12px Segoe UI, sans-serif";
  ctx.textAlign = "right";
  const rawTicks = Array.from({ length: low === high ? 1 : 5 }, (_, i) => low + (high - low) * i / 4);
  const tickLabels = axisTicks(scale, rawTicks, 5);
  rawTicks.forEach((value, i) => {
    const y = Y(value);
    ctx.fillText(tickLabels[i], left - 9, y + 4, left - 14);
    ctx.fillStyle = grid;
    ctx.fillRect(left, y, plotWidth, 1);
    ctx.fillStyle = "#b4c5d0";
  });
  const ticks = Math.max(1, Math.floor(plotWidth / 115));
  for (let i = 0; i <= ticks; i++) {
    const p = start + i / ticks / zoom;
    const seconds = series[0].trace.x.at(-1)! * p;
    const tick = series.length > 1 ? Number((p * 100).toFixed(zoom > 16 ? 2 : 1)) + "%"
      : Number(seconds.toFixed(3)) + " s";
    ctx.textAlign = i === ticks ? "right" : i === 0 ? "left" : "center";
    ctx.fillText(tick, X(p), bottom + 20);
  }

  const cursor = X(series[0].positions[indices[0]]);
  ctx.fillStyle = "#d0dee8";
  ctx.fillRect(cursor, top, 1, bottom - top);
  ctx.beginPath();
  ctx.rect(left - 5, top - 5, plotWidth + 10, bottom - top + 10);
  ctx.clip();
  series.forEach(({ trace, positions }, n) => {
    const color = n ? "#89bcff" : "#76e1ca";
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const end = start + 1 / zoom;
    let until = nearest(positions, end);
    while (until < positions.length - 1 && positions[until] <= end) until++;
    let connected = false;
    for (let j = Math.max(0, nearest(positions, start) - 1); j <= until; j++) {
      const value = trace.values[j];
      if (value === null) { connected = false; continue; }
      const x = X(positions[j]), y = Y(value);
      if (!connected || trace.x[j] - trace.x[j - 1] > 3) {
        ctx.moveTo(x, y);
        ctx.lineTo(x + 1, y);
      } else ctx.lineTo(x, y);
      connected = true;
    }
    ctx.stroke();
    const index = indices[n], value = trace.values[index];
    if (value === null) return;
    ctx.beginPath();
    ctx.arc(X(positions[index]), Y(value), 4, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = "#0d141a";
    ctx.stroke();
  });
}
