import type { PlotData } from "./flight-api";
import type { ChannelExtrema, MetricChoice, RecordingInterval, SampleTarget } from "./recording-metrics";
import { metricName } from "./recording-metrics";
import { lowerBound } from "./chart-extrema";
import { clockLabel, durationLabel } from "./library-format";
import { channelScale, type DisplayScale } from "./display-units";
import { icon, required } from "./ui";

const colors = ["#76e1ca", "#92bcff", "#deb1fd", "#f3c488"];
const names = new Map([
  ["Receiver voltage", "Rx voltage"], ["Transmitter voltage", "Tx voltage"],
  ["Altitude", "altitude"], ["VFR", "VFR"],
]);

function reading(value: number, scale: DisplayScale): string {
  return scale.format(value) + (scale.unit ? " " + scale.unit : "");
}

function metricScale(channel: ChannelExtrema): DisplayScale {
  return channelScale(channel, Math.max(Math.abs(channel.min.value), Math.abs(channel.max.value)));
}

export function refreshMetricCard(button: HTMLElement, { channel, label, title, bound, qualifier = "" }: MetricChoice) {
  if (!channel) return;
  const scale = metricScale(channel);
  const name = scale.label(label) + qualifier;
  required(button, "b").textContent = (bound === "min" ? "Lowest " : "Peak ") + (names.get(title) ?? scale.label(title));
  const source = required<HTMLElement>(button, "[data-source]");
  source.textContent = name;
  source.title = label;
  const number = required(button, "[data-value]");
  number.textContent = scale.format(channel[bound].value);
  if (scale.unit) {
    const unit = document.createElement("small");
    unit.textContent = " " + scale.unit;
    number.append(unit);
  }
  if (channel.average !== null) {
    const average = scale.changed ? channel.average : Number(channel.average.toFixed(2));
    required(button, "[data-average]").textContent = "Avg " + reading(average, scale);
  }
  const jump = required(button, ".preview-jump");
  const extreme = bound === "min" ? "minimum" : "maximum";
  jump.setAttribute("aria-label", `Open ${name} ${extreme} in Telemetry at row ${channel[bound].sourceRow}`);
}

export function metricCard(choice: MetricChoice, index: number, time: string | null,
  inspect: (target: SampleTarget) => void): HTMLElement {
  const { channel, bound, title, label } = choice;
  const card = document.createElement("div");
  card.className = "preview-metric";
  card.style.setProperty("--tone", colors[index]);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "preview-mark";
  button.disabled = true; // The summary can be marked once its series has arrived.
  card.append(button);
  const glyph = title === "Altitude" ? "mountain" : title === "VFR" ? "signal" :
    title === "Transmitter voltage" ? "radio" : title === "Receiver voltage" ? "battery" : "activity";
  button.innerHTML = `
    <span class="preview-metric-title">${icon(glyph)}<b></b></span>
    <strong data-value></strong>
    <span class="preview-metric-time">${icon("time")}<span></span></span>
    <span class="preview-metric-source"><span data-source></span><span data-average></span></span>`;
  required(button, "b").textContent = (bound === "min" ? "Lowest " : "Peak ") + (names.get(title) ?? title);
  required(button, "[data-source]").textContent = label;
  if (!channel) {
    button.disabled = true;
    required(button, "[data-value]").textContent = "Unavailable";
    required<HTMLElement>(button, ".preview-metric-time").hidden = true;
    return card;
  }
  const { sourceRow } = channel[bound];
  button.dataset.metric = bound + ":" + label;
  button.dataset.sourceRow = String(sourceRow);
  required(button, ".preview-metric-time span").textContent = time ?? "Row " + sourceRow;
  const extreme = bound === "min" ? "minimum" : "maximum";
  button.dataset.hint = `Show ${extreme} on chart`;
  button.setAttribute("aria-description", button.dataset.hint);
  const open = document.createElement("button");
  open.type = "button";
  open.className = "preview-jump";
  open.dataset.openExtreme = button.dataset.metric;
  open.dataset.hint = "Open in Telemetry";
  open.innerHTML = icon("chevronRight");
  open.onclick = () => inspect({ sourceRow, channelId: channel.channelId });
  card.append(open);
  refreshMetricCard(card, choice);
  return card;
}

interface Track {
  channel: ChannelExtrema;
  scale: DisplayScale;
  bound: MetricChoice["bound"];
  color: string;
  name: string;
  values: (number | null)[];
  card: HTMLButtonElement;
  toggle: HTMLInputElement;
  marker: HTMLButtonElement;
  dot: HTMLElement;
}

// Plot data is in original row order. Keep all samples, including ties and gaps.
// The canvas only redraws for a resize or channel change. Cursor motion updates
// the lightweight overlay without repainting the traces.
export function mountPreviewPlot(host: HTMLElement, cards: HTMLElement, inspect: (target: SampleTarget) => void) {
  host.innerHTML = `
    <p data-plot-status role="status" hidden></p>
    <div class="preview-plot-heading"><h3>Telemetry summary</h3><div data-plot-toggles></div></div>
    <div class="preview-plot-area">
      <canvas tabindex="0" aria-label="Telemetry summary. Click a sample or use arrow keys to change sample and channel. Enter to inspect."></canvas>
      <div data-plot-markers></div>
      <span data-plot-cursor></span>
    </div>
    <div class="preview-inspect">
      ${icon("crosshair")} <strong data-plot-reading></strong><span data-plot-time></span><span data-plot-row></span>
      <button type="button" data-inspect-sample>${icon("open")} Inspect sample</button>
    </div>`;
  const status = required<HTMLElement>(host, "[data-plot-status]");
  const toggles = required(host, "[data-plot-toggles]");
  const canvas = required<HTMLCanvasElement>(host, "canvas");
  const markers = required(host, "[data-plot-markers]");
  const cursor = required<HTMLElement>(host, "[data-plot-cursor]");
  const value = required<HTMLElement>(host, "[data-plot-reading]");
  const time = required(host, "[data-plot-time]");
  const row = required<HTMLElement>(host, "[data-plot-row]");
  const inspectButton = required<HTMLButtonElement>(host, "[data-inspect-sample]");
  let redraw: (() => void) | undefined;
  let refresh: (() => void) | undefined;
  new ResizeObserver(() => redraw?.()).observe(canvas);

  function resetInteraction() {
    redraw = undefined;
    refresh = undefined;
    canvas.onclick = canvas.onkeydown = inspectButton.onclick = null;
    markers.replaceChildren();
    for (const card of cards.querySelectorAll<HTMLButtonElement>("[data-metric]")) {
      card.disabled = true;
      card.onclick = null;
      card.removeAttribute("aria-pressed");
    }
  }

  function clear() {
    resetInteraction();
    host.hidden = status.hidden = true;
    host.removeAttribute("aria-busy");
    status.textContent = value.textContent = time.textContent = row.textContent = "";
    toggles.replaceChildren();
  }

  function fail(reason: string) {
    resetInteraction();
    status.textContent = reason;
    status.hidden = false;
    host.removeAttribute("aria-busy");
  }

  function describeSample(label: string, sampleTime: string, sourceRow: number) {
    value.textContent = label;
    time.textContent = sampleTime;
    row.textContent = "Row " + sourceRow.toLocaleString("en-US");
    row.hidden = sampleTime === row.textContent;
  }

  // Let the actual legend and first sample wrap at the available width while
  // the series load. The status covers the chart until its controls are ready.
  function prepare(readings: MetricChoice[], minutes: (number | null)[]) {
    host.hidden = status.hidden = false;
    host.setAttribute("aria-busy", "true");
    status.textContent = "Loading telemetry chart…";
    for (const [index, { channel, bound, qualifier = "" }] of readings.entries()) {
      if (!channel) continue;
      const name = metricName(channel.label) + qualifier;
      if (!toggles.childElementCount) {
        const extreme = channel[bound];
        const minute = minutes[extreme.sourceRow];
        describeSample(name + " " + bound + "   " + reading(extreme.value, metricScale(channel)),
          minute == null ? "Row " + extreme.sourceRow.toLocaleString("en-US") : clockLabel(minute), extreme.sourceRow);
      }
      const label = document.createElement("label");
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = true;
      toggle.style.accentColor = colors[index];
      const same = readings.filter(r => r.channel === channel).length > 1;
      label.append(toggle, same ? name + " " + bound : name);
      label.title = channel.label;
      toggles.append(label);
    }
  }

  function show(plot: PlotData, minutes: (number | null)[], interval: RecordingInterval, readings: MetricChoice[]) {
    const { startSourceRow: start, endSourceRow: end } = interval;
    const tracks: Track[] = [];
    const buttons = cards.querySelectorAll<HTMLButtonElement>("[data-metric]");
    const inputs = toggles.querySelectorAll("input");
    for (const [index, { channel, bound, qualifier = "" }] of readings.entries()) {
      if (!channel) continue;
      const values = plot.series.find(s => s.channelId === channel.channelId)!.values;
      const color = colors[index];
      const name = metricName(channel.label) + qualifier;
      const toggle = inputs[tracks.length];
      const marker = document.createElement("button");
      const dot = document.createElement("span");
      marker.type = "button";
      marker.style.setProperty("--tone", color);
      dot.style.background = color;
      const extreme = channel[bound];
      marker.title = `Mark ${name} ${bound} on chart at row ${extreme.sourceRow}`;
      marker.setAttribute("aria-label", marker.title);
      marker.dataset.extreme = bound + ":" + channel.label;
      marker.dataset.sourceRow = String(extreme.sourceRow);
      const card = buttons[tracks.length];
      card.disabled = false;
      const badge = document.createElement("span");
      const scale = metricScale(channel);
      badge.textContent = reading(extreme.value, scale);
      marker.append(badge);
      markers.append(marker, dot);
      tracks.push({ channel, scale, bound, color, name, values, card, toggle, marker, dot });
    }
    let visible = tracks;
    let active = visible[0];
    let selected = active.channel[active.bound].sourceRow;
    const x = plot.x[end] > plot.x[start] ? plot.x : plot.sourceRows;
    const range = x[end] - x[start];
    let left = 0, right = 0, step = 0;
    const top = 6;
    const position = (r: number) => left + (right - left) * (range ? (x[r] - x[start]) / range : 0.5);
    const height = (track: Track, i: number, n: number) => {
      const { min, max } = track.channel;
      const fraction = max.value === min.value ? 0.5 : (max.value - n) / (max.value - min.value);
      return top + i * step + 8 + (step - 16) * fraction;
    };
    const atX = (pixel: number) => {
      const point = x[start] + (pixel - left) * range / (right - left);
      const next = Math.max(start, lowerBound(x, point));
      if (next > end) return end;
      return next > start && point - x[next - 1] < x[next] - point ? next - 1 : next;
    };
    const sampleLabel = (r: number) => {
      if (minutes[r] != null) return clockLabel(minutes[r]);
      const elapsed = plot.elapsedSeconds?.[r];
      return interval.durationSeconds !== null && elapsed != null && elapsed >= 0 ? durationLabel(elapsed) : "Row " + r.toLocaleString("en-US");
    };

    function updateCursor() {
      const pixel = position(selected);
      cursor.style.left = pixel + "px";
      visible.forEach((track, i) => {
        const n = track.values[selected];
        track.dot.hidden = n === null;
        track.dot.style.left = pixel + "px";
        if (n !== null) track.dot.style.top = height(track, i, n) + "px";
      });
      for (const track of tracks) {
        const atExtreme = active === track && selected === track.channel[track.bound].sourceRow;
        track.marker.classList.toggle("is-active", atExtreme);
        track.card.setAttribute("aria-pressed", String(atExtreme));
      }
      const n = active.values[selected];
      const bound = active.channel[active.bound].sourceRow === selected ? " " + active.bound : "";
      value.style.color = active.color;
      describeSample(active.name + bound + "   " + (n === null ? "Missing" : reading(n, active.scale)),
        sampleLabel(selected), selected);
      inspectButton.disabled = n === null;
    }

    inspectButton.onclick = () => inspect({ channelId: active.channel.channelId, sourceRow: selected });
    canvas.onclick = event => {
      selected = atX(event.offsetX);
      active = visible[Math.max(0, Math.min(visible.length - 1, Math.floor((event.offsetY - top) / step)))];
      updateCursor();
    };
    canvas.onkeydown = event => {
      if (event.key === "ArrowLeft") selected = Math.max(start, selected - 1);
      else if (event.key === "ArrowRight") selected = Math.min(end, selected + 1);
      else if (event.key === "ArrowUp") active = visible[Math.max(0, visible.indexOf(active) - 1)];
      else if (event.key === "ArrowDown") active = visible[Math.min(visible.length - 1, visible.indexOf(active) + 1)];
      else if (event.key === "Enter") inspectButton.click();
      else return;
      event.preventDefault();
      updateCursor();
    };

    redraw = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      const ctx = canvas.getContext("2d")!;
      const scale = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      ctx.scale(scale, scale);
      left = w > 625 ? 112 : 86;
      right = w - 32;
      const bottom = h - 26;
      step = (bottom - top) / visible.length;
      ctx.font = '12px "Segoe UI", sans-serif';
      ctx.textAlign = "center";
      ctx.fillStyle = "#a1b5c1";
      ctx.strokeStyle = "#253943";
      const ticks = Math.min(8, Math.max(2, Math.floor((right - left) / 105)));
      let lastLabel = "";
      ctx.beginPath();
      for (let i = 0; i <= ticks; i++) {
        const px = left + (right - left) * i / ticks;
        const label = sampleLabel(atX(px));
        if (label === lastLabel) continue;
        ctx.fillText(label, px, bottom + 18, 68);
        lastLabel = label;
        ctx.moveTo(px, top);
        ctx.lineTo(px, bottom);
      }
      for (let i = 0; i <= visible.length; i++) {
        ctx.moveTo(left, top + step * i);
        ctx.lineTo(right, top + step * i);
      }
      ctx.stroke();
      visible.forEach((track, i) => {
        const { channel, values, marker, color } = track;
        const y = top + i * step;
        ctx.fillStyle = color;
        ctx.textAlign = "left";
        ctx.fillText(track.name, 6, y + step / 2 - 1, left - 14);
        ctx.fillStyle = "#a1b5c1";
        ctx.fillText(track.scale.unit, 6, y + step / 2 + 14, left - 16);
        ctx.textAlign = "right";
        const axis = (n: number) => track.scale.changed ? track.scale.format(n) : String(Number(n.toPrecision(5)));
        ctx.fillText(axis(channel.max.value), left - 7, y + 12, left - 16);
        if (channel.min.value !== channel.max.value) ctx.fillText(axis(channel.min.value), left - 7, y + step - 5, left - 16);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.lineJoin = ctx.lineCap = "round";
        ctx.beginPath();
        let connected = false;
        for (let r = start; r <= end; r++) {
          const v = values[r];
          if (v === null) {
            connected = false;
            continue;
          }
          const px = position(r), py = height(track, i, v);
          if (!connected) ctx.moveTo(px, py);
          ctx.lineTo(px, py);
          connected = true;
        }
        ctx.stroke();
        const extreme = channel[track.bound];
        const px = position(extreme.sourceRow);
        marker.style.left = px + "px";
        marker.style.top = height(track, i, extreme.value) + "px";
        marker.classList.toggle("near-end", px > right - 100);
        marker.classList.toggle("peak", track.bound === "max");
      });
      updateCursor();
    };
    const change = () => {
      visible = tracks.filter(track => track.toggle.checked);
      for (const track of tracks) {
        track.marker.hidden = track.dot.hidden = !track.toggle.checked;
        track.toggle.disabled = track.toggle.checked && visible.length === 1;
      }
      if (!visible.includes(active)) {
        active = visible[0];
        selected = active.channel[active.bound].sourceRow;
      }
      redraw?.();
    };
    for (const track of tracks) {
      track.toggle.onchange = change;
      track.card.onclick = track.marker.onclick = () => {
        active = track;
        selected = track.channel[track.bound].sourceRow;
        if (!track.toggle.checked) {
          track.toggle.checked = true;
          change();
        } else updateCursor();
      };
    }
    refresh = () => {
      for (const track of tracks) {
        track.scale = metricScale(track.channel);
        required(track.marker, "span").textContent = reading(track.channel[track.bound].value, track.scale);
      }
      updateCursor();
      redraw?.();
    };
    change();
    status.hidden = true;
    status.textContent = "";
    host.removeAttribute("aria-busy");
  }
  return { clear, prepare, show, fail, refreshUnits: () => refresh?.() };
}
