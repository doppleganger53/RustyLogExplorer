// SPDX-License-Identifier: GPL-3.0-or-later
// History interactions and period blending follow SloppyLogExplorer's history-viewer.html at ba1659f.
import { options } from "./controls";
import { heightBand, mapDistance } from "../flight-map-units";
import type { siteControls } from "./controls";
import { calendarDay, format, millisecondsPerDay, quantity } from "./data";
import type { Cube, Grid, HistoryDataset, Period } from "./data";
import { ReceptionHistoryModel } from "./history-model.js";
import type { CellPosition, HistoryCell, HistorySeries, PreparedHistory, PreparedVolume, Selection } from "./history-model.js";
import { HistoryTrend, seriesColors } from "./trend";

const framesPerStep = 100;
const cubeCache = new WeakMap<Map<string, HistoryCell>, [Cube[], Cube[]]>();

function cubesFor(frame: Map<string, HistoryCell>) {
  const cached = cubeCache.get(frame);
  if (cached) return cached;
  const result: [Cube[], Cube[]] = [[], []];
  for (const cell of frame.values()) {
    result[cell.carried ? 1 : 0].push([cell.x, cell.y, cell.z ?? 0, cell.value, cell.samples, cell.logs, cell.lastSeen]);
  }
  cubeCache.set(frame, result);
  return result;
}

export const offsetText = ({ x, y }: CellPosition, edge: Grid) =>
  `East ${mapDistance(x * edge)} · North ${mapDistance(y * edge)}`;

export class HistoryView {
  dataset?: HistoryDataset;
  model?: ReceptionHistoryModel;
  selection?: Selection;
  prepared?: PreparedHistory;
  position = 0;
  periodLabel = "";
  trend: HistorySeries[] = [];
  private pin?: CellPosition;
  private playback?: number;
  private chart: HistoryTrend;

  constructor(
    private controls: ReturnType<typeof siteControls>,
    private onSelection: (family: string | undefined) => void,
    private onPosition: () => void,
  ) {
    const { element, select, input, button, query } = this.controls;
    this.chart = new HistoryTrend(query("chart"), element("chart-tip"), p => this.seek(p));
    for (const name of ["aircraft", "link", "channel", "grid", "granularity"]) {
      select(`history-${name}`).onchange = () => this.rebuild();
    }
    select("history-half-life").onchange = () => this.rebuild(undefined, this.position);
    input("history-carry").onchange = () => this.rebuild();
    select("history-date").onchange = () => this.seek(this.periods.indexOf(select("history-date").value));
    button("history-play").onclick = () => this.togglePlayback();
    button("history-prev").onclick = () => this.seek(Math.ceil(this.position) - 1);
    button("history-next").onclick = () => this.seek(Math.floor(this.position) + 1);
    input("history-scrub").onpointerdown = () => this.stopPlayback();
    input("history-scrub").oninput = () => this.seek(input("history-scrub").valueAsNumber / framesPerStep);
    input("history-scrub").onkeydown = event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      this.seek(event.key === "ArrowLeft" ? Math.ceil(this.position) - 1 : Math.floor(this.position) + 1);
    };
    button("clear-pin").onclick = () => this.clearPin();
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.stopPlayback();
    });
  }

  setDataset(dataset: HistoryDataset | undefined, keepPin = false, priorPeriod?: string) {
    const { select } = this.controls;
    this.stopPlayback();
    this.dataset = dataset;
    this.model = dataset ? new ReceptionHistoryModel(dataset) : undefined;
    if (!keepPin) {
      this.pin = undefined;
      this.prepared = undefined;
      this.position = 0;
      this.selection = undefined;
    }
    options(select("history-aircraft"), this.model?.aircraft ?? [], "All aircraft");
    if (!dataset) {
      this.prepared = undefined;
      this.periodLabel = "";
      this.controls.element("timeline").hidden = true;
      return;
    }
    this.rebuild(priorPeriod);
  }

  get periods() { return this.prepared?.periods ?? []; }

  get frameIndex() {
    return this.selection?.history ? Math.floor(this.position) : Math.round(this.position);
  }

  get decay() {
    if (!this.selection?.history || !this.prepared?.periodDays.length) return undefined;
    const left = Math.floor(this.position);
    const start = this.prepared.periodDays[left];
    const end = this.prepared.periodDays[Math.ceil(this.position)];
    return { day: start + (this.position - left) * (end - start), halfLife: this.selection.halfLife };
  }

  selectedPin() {
    if (!this.pin || !this.selection) return null;
    const { cellSize: size } = this.selection;
    return { x: Math.floor(this.pin.x / size + .5), y: Math.floor(this.pin.y / size + .5) };
  }

  pinCell([x, y]: Cube) {
    if (!this.selection) return;
    this.stopPlayback();
    this.pin = { x: x * this.selection.cellSize, y: y * this.selection.cellSize };
    this.rebuildTrend();
    this.onPosition();
  }

  clearPin() {
    this.pin = undefined;
    this.rebuildTrend();
    this.onPosition();
  }

  private rebuild(priorPeriod?: string, position?: number) {
    if (!this.model) return;
    this.stopPlayback();
    const { element, select, input, button } = this.controls;
    const oldPeriod = priorPeriod ?? this.periods[Math.round(this.position)];
    const aircraft = select("history-aircraft").value;
    options(select("history-link"), this.model.links(aircraft), "All links");
    const link = select("history-link").value;
    options(select("history-channel"), this.model.channels(aircraft, link));
    const channel = select("history-channel").value;
    const selection: Selection = {
      aircraft, link, channel, cellSize: Number(select("history-grid").value) as Grid,
      granularity: select("history-granularity").value as Period, history: input("history-carry").checked,
      halfLife: Number(select("history-half-life").value),
    };
    this.selection = selection;
    this.prepared = this.model.prepare(selection);
    element("history-decay").hidden = !selection.history;
    element("carried-key").hidden = !selection.history;
    const dates = this.periods;
    const date = select("history-date");
    date.replaceChildren(new Option("Jump to date", ""), ...dates.map(date => new Option(date, date)));
    date.options[0].disabled = true;
    date.disabled = !dates.length;
    const scrub = input("history-scrub");
    scrub.max = String(Math.max(0, dates.length - 1) * framesPerStep);
    scrub.disabled = button("history-play").disabled = dates.length < 2;
    const fallback = this.model.matching(aircraft, link)
      .filter(record => record.names.includes(channel) && (record.inferred || record.dateSource === "filename"));
    element("history-audit").hidden = !fallback.length;
    element("history-audit-title").textContent = `Dates from file information (${quantity(fallback.length, "recording")})`;
    element("history-audit-dates").textContent = [...new Set(fallback.map(record =>
      `${record.date} (${record.dateSource === "filename" ? "filename" : "file modification time"})`))].join(", ");
    let index = oldPeriod ? dates.findIndex(date => date.startsWith(oldPeriod) || oldPeriod.startsWith(date)) : -1;
    if (index < 0 && oldPeriod) {
      for (let i = dates.length - 1; i >= 0; i--) {
        if (dates[i] > oldPeriod) continue;
        index = i;
        break;
      }
    }
    this.rebuildTrend();
    this.showPosition(position ?? (index < 0 ? dates.length - 1 : index), false);
    this.onSelection(this.model.metadata.get(channel)?.family);
  }

  private rebuildTrend() {
    if (!this.prepared || !this.selection) return;
    const { element, select, button } = this.controls;
    const pin = this.selectedPin();
    const { channel, cellSize, granularity } = this.selection;
    this.trend = this.prepared.series(pin);
    button("clear-pin").hidden = !pin;
    element("trend-title").textContent = pin
      ? `Pinned cell · ${offsetText(pin, cellSize)} · ${mapDistance(cellSize)} grid`
      : `Field-wide trend · ${this.prepared.loss ? "90th" : "10th"} percentile of cell values`;
    element("series").replaceChildren(...this.trend.map(({ name }, i) => {
      const choice = document.createElement("button");
      const swatch = document.createElement("i");
      swatch.style.backgroundColor = seriesColors[i % seriesColors.length];
      choice.type = "button";
      choice.append(swatch, name);
      choice.setAttribute("aria-pressed", String(name === channel));
      choice.onclick = () => { select("history-channel").value = name; this.rebuild(); };
      return choice;
    }));
    this.chart.setData(this.prepared.chartPeriods, this.periods, this.trend, channel, granularity);
    this.chart.setPosition(this.position);
  }

  refreshUnits() {
    if (this.pin) this.rebuildTrend();
  }

  private seek(value: number) {
    this.stopPlayback();
    this.showPosition(value);
  }

  private showPosition(value: number, notify = true) {
    const { element, input, select, button } = this.controls;
    const dates = this.periods;
    this.position = Math.max(0, Math.min(dates.length - 1, Math.round(value * framesPerStep) / framesPerStep));
    const left = Math.floor(this.position), right = Math.ceil(this.position);
    const decay = this.decay;
    this.periodLabel = !dates.length ? "No matching observations"
      : left === right ? dates[left]
      : decay && this.selection?.granularity === "day"
        ? new Date(Math.floor(decay.day) * millisecondsPerDay).toISOString().slice(0, 10)
        : `${dates[left]} → ${dates[right]} · ${Math.round((this.position - left) * 100)}% ${decay ? "elapsed" : "blend"}`;
    element("period").textContent = this.periodLabel;
    input("history-scrub").setAttribute("aria-valuetext", this.periodLabel);
    input("history-scrub").value = String(Math.round(this.position * framesPerStep));
    button("history-prev").disabled = this.position <= 0;
    button("history-next").disabled = this.position >= dates.length - 1;
    select("history-date").value = left === right && dates.length ? dates[left] : "";
    this.chart.setPosition(this.position);
    if (notify) this.onPosition();
  }

  stopPlayback() {
    if (this.playback !== undefined) cancelAnimationFrame(this.playback);
    this.playback = undefined;
    const play = this.controls.button("history-play");
    play.textContent = "Play";
    play.setAttribute("aria-pressed", "false");
  }

  private togglePlayback() {
    if (this.playback !== undefined) {
      this.stopPlayback();
      return;
    }
    const last = this.periods.length - 1;
    if (last <= 0) return;
    if (this.position >= last) this.showPosition(0);
    const start = performance.now(), first = this.position;
    const play = this.controls.button("history-play");
    play.textContent = "Pause";
    play.setAttribute("aria-pressed", "true");
    const tick = (now: number) => {
      const next = Math.min(last, (first + (now - start) / 1150) % (last + .6));
      if (Math.round(next * framesPerStep) !== Math.round(this.position * framesPerStep)) this.showPosition(next);
      this.playback = requestAnimationFrame(tick);
    };
    this.playback = requestAnimationFrame(tick);
  }

  layers(opacity: number, volume?: PreparedVolume) {
    const prepared = volume ?? this.prepared;
    const layers: { cubes: Cube[]; opacity: number }[] = [];
    if (!prepared || !this.periods.length) return layers;
    // Carry looks back from the scrub date. The next observation starts at its own frame.
    if (this.selection?.history) {
      // Draw the latest observations first so faded cubes cannot hide them in the depth buffer.
      return cubesFor(prepared.frameAt(this.frameIndex)).map(cubes => ({ cubes, opacity }));
    }
    const add = (index: number, weight: number) => {
      const [cubes] = cubesFor(prepared.frameAt(index));
      if (cubes.length) layers.push({ cubes, opacity: weight * opacity });
    };
    const left = Math.floor(this.position), blend = this.position - left;
    add(left, 1 - blend);
    if (blend) add(left + 1, blend);
    return layers;
  }

  describe(cube: Cube, elevated: boolean) {
    if (!this.selection || !this.prepared) return "";
    const [x, y, z, value, samples, recordings, seen] = cube;
    const { cellSize: edge } = this.selection;
    const unit = this.prepared.unit;
    const reading = (v: number, rows: number, flights: number) =>
      `${format(v)}${unit ? " " + unit : ""} · ${quantity(rows, "sample")} · ${quantity(flights, "recording")}`;
    const offset = offsetText({ x, y }, edge);
    if (elevated) return [
      `${offset} · ${heightBand(z, edge)}`,
      reading(value, samples, recordings), `Last measured ${seen}`,
    ].join("\n");
    const lines = [`${mapDistance(edge)} cell · ${offset}`];
    const indices = this.selection.history ? [this.frameIndex] : [Math.floor(this.position), Math.ceil(this.position)];
    for (const index of new Set(indices)) {
      const cell = this.prepared.frameAt(index).get(`${x},${y}`);
      const value = cell ? reading(cell.value, cell.samples, cell.logs) : "No reading";
      const last = cell && this.selection.history ? ` · Last measured ${cell.lastSeen}` : "";
      lines.push(`${this.periods[index]} · ${value}${last}`);
    }
    return lines.join("\n");
  }

  revisit(volume?: PreparedVolume) {
    const pin = this.selectedPin();
    if (!this.prepared || !pin) return null;
    const index = this.frameIndex;
    if (volume) {
      return [...volume.frameAt(index).values()].filter(cell => cell.x === pin.x && cell.y === pin.y)
        .sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
    }
    const cell = this.prepared.frameAt(index).get(`${pin.x},${pin.y}`);
    const decay = this.decay;
    return cell && decay && !cell.carried && decay.day > calendarDay(cell.lastSeen)
      ? { ...cell, carried: true } : cell ?? null;
  }
}
