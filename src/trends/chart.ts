import { esc } from "../flight-history/workspace-views";
import { icon, required } from "../ui";
import type { Assessment, ChartRange, DriftLine, EvidenceContext, Sensor, TrendFlight } from "./api";
import {
  chartGeometry, chartWindow, driftWindow, exposureLabel, flightLabel, formatDelta, formatReading, pan, reading, zoom, type Span,
} from "./chart-model";
import { assessmentReason } from "./readings";

const ranges: Record<ChartRange, string> = { last20: "Last 20", since: "Since change", all: "All flights" };
const views = new WeakMap<HTMLElement, { key: string; span: Span; preset: ReturnType<typeof chartWindow> }>();

function describe({ sensor: s, snapshot }: EvidenceContext, point: Assessment, flight: TrendFlight | undefined) {
  return [
    flight && flightLabel(flight), flight?.number != null && flight.displayStart,
    point.sustained && "Sustained " + reading(s, point, "sustained"),
    point.raw && "Raw " + reading(s, point, "raw"),
    !point.raw && "Gap", assessmentReason(point, snapshot.settings), point.hit && "Trend hit",
    exposureLabel(point),
    s.markers.includes(point.flightId) && "Equipment change",
  ].filter(Boolean).join(" · ");
}

function draw(plot: HTMLElement, s: Sensor, flights: Map<string, TrendFlight>, selected: Assessment,
  { first, count }: Span, rise: boolean, drift?: DriftLine | null) {
  const points = s.points.slice(first, first + count);
  const { x, path, driftPath, marks, guide, lo, hi, empty } = chartGeometry(points, rise, drift, first);
  const labels = empty ? [] : [0, 25, 50, 75, 100].map(top => {
    const value = formatReading(s, hi - (hi - lo) * top / 100, rise).split(" ")[0];
    return { top, value };
  });
  plot.style.setProperty("--axis-room", Math.max(42, ...labels.map(l => l.value.length * 7 + 12)) + "px");
  const ticks = Math.min(points.length, Math.max(2, Math.floor(plot.clientWidth / 80)));
  const dot = (i: number, top: number, kind: string) =>
    `<span class="te-dot ${kind}" style="left:${x(i)}%;top:${top}%"></span>`;
  plot.innerHTML = labels.map(({ top, value }) =>
    `<span class="te-grid" style="top:${top}%"></span><span class="te-axis" style="top:${top}%">${esc(value)}</span>`
  ).join("") + `
    <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
      <path class="te-fixed" d="${guide("median")}"/>
      <path class="te-limit" d="${guide("threshold")}"/>
      <path d="${path}"/>
      ${driftPath ? `<path class="te-drift" data-trend-drift d="${driftPath}"/>` : ""}
    </svg>
    ${points.map((p, i) => {
      const left = `style="left:${x(i)}%"`;
      return (s.markers.includes(p.flightId) ? `<span class="te-equip" ${left}></span>` : "")
        + (p === selected ? `<span class="te-line" ${left}></span>` : "")
        + marks(i, selected.reference.includes(first + i), p === selected)
          .map(({ top, kind }) => dot(i, top, kind)).join("");
    }).join("")}
    ${Array.from({ length: ticks }, (_, k) => {
      const i = ticks === 1 ? 0 : Math.round(k * (count - 1) / (ticks - 1));
      const f = flights.get(points[i].flightId);
      const label = f?.number == null ? f?.displayStart.slice(5, 10) || "–" : "#" + f.number;
      return `<span class="te-tick" style="left:${x(i)}%">${esc(label)}</span>`;
    }).join("")}
    <span class="te-hover" hidden></span>`;
  return !!driftPath;
}

function stepButton(action: string, label: string, symbol: Parameters<typeof icon>[0], value = "") {
  return `<button data-trend-${action}="${value}" data-trend-focus="chart-${action}${value}" title="${label}" aria-label="${label}">${icon(symbol)}</button>`;
}

export function mountChart(host: HTMLElement, ctx: EvidenceContext, selected: Assessment,
  flights: Map<string, TrendFlight>, open: () => void) {
  const { sensor: s, snapshot } = ctx;
  const total = s.points.length;
  const index = s.points.indexOf(selected);
  const rise = s.points.some(p => p.absoluteRaw !== null || p.absoluteSustained !== null);
  const preset = chartWindow(s, ctx.range);
  const drift = ctx.finding?.kind === "drift" ? ctx.finding.drift : null;
  const fit = drift && driftWindow(total, drift);
  const key = JSON.stringify([snapshot.root, snapshot.output, s.aircraft, total, drift && ctx.finding?.id, drift?.indices]);
  const prior = views.get(host);
  // Reveal a sparse or historical window once. Subsequent range changes and
  // pinning must respect the pilot's view, even when the fit is off screen.
  let span: Span = preset;
  if (prior?.key === key) {
    if (prior.preset.range === preset.range && prior.preset.first === preset.first) span = prior.span;
  } else if (drift && fit && drift.indices[0] < preset.first) {
    span = fit;
  }
  const pane = required<HTMLElement>(host, ".te-plot");
  pane.innerHTML = `<div class="te-chart" data-trend-chart data-trend-focus="chart"
      role="slider" tabindex="0" aria-valuemin="1" aria-valuemax="${total}" aria-valuenow="${index + 1}"
      aria-label="${esc(s.label)}. Arrows select a flight, plus and minus zoom, Enter opens Telemetry."
      aria-valuetext="${esc(describe(ctx, selected, flights.get(selected.flightId)))}"></div>
    <div class="te-range">
      <div class="te-seg" role="group" aria-label="Chart range">
        ${(Object.keys(ranges) as ChartRange[]).map(mode => {
          const unavailable = mode === "since" && !preset.sinceAvailable;
          return `<button data-trend-range="${mode}" data-trend-focus="range-${mode}"
            ${unavailable ? 'disabled title="No equipment change recorded for this sensor"' : ""}>${ranges[mode]}</button>`;
        }).join("")}
        ${fit ? '<button data-trend-show-drift data-trend-focus="show-drift" title="Show the drift fit">Show drift</button>' : ""}
      </div>
      ${stepButton("earlier", "Pan earlier", "chevronLeft")}
      <input type="range" data-trend-pan data-trend-focus="chart-pan" aria-label="Pan flight history" min="0">
      ${stepButton("later", "Pan later", "chevronRight")}
      ${!preset.sinceAvailable ? '<span class="te-boundary">No setup change</span>' : ""}
      <span data-trend-bounds></span>
      ${stepButton("zoom", "Zoom out", "minus", "out")}
      ${stepButton("zoom", "Zoom in", "plus", "in")}
    </div>`;
  const plot = required<HTMLElement>(pane, "[data-trend-chart]");
  const slider = required<HTMLInputElement>(pane, "[data-trend-pan]");
  const earlier = required<HTMLButtonElement>(pane, "[data-trend-earlier]");
  const later = required<HTMLButtonElement>(pane, "[data-trend-later]");
  const zoomIn = required<HTMLButtonElement>(pane, "[data-trend-zoom=in]");
  const zoomOut = required<HTMLButtonElement>(pane, "[data-trend-zoom=out]");
  const locate = required<HTMLButtonElement>(host, "[data-trend-locate]");
  const modes = pane.querySelectorAll<HTMLButtonElement>("[data-trend-range]");
  const showDrift = pane.querySelector<HTMLButtonElement>("[data-trend-show-drift]");
  const driftLabel = host.querySelector<HTMLElement>("[data-trend-drift-label]");
  const outside = (i: number) => i < span.first || i >= span.first + span.count;
  function redraw() {
    views.set(host, { key, span, preset });
    const last = span.first + span.count;
    const visible = draw(plot, s, flights, selected, span, rise, drift);
    if (drift && driftLabel) {
      const label = `Drift fit · ${formatDelta(s, drift.slope, 3)} per qualified flight${visible ? "" : " · outside view"}`;
      driftLabel.textContent = label;
      driftLabel.title = `Latest adverse window of ${drift.indices.length} qualified flights. Dashes connect the fit across skipped flights.`;
      plot.setAttribute("aria-description", label + ". " + driftLabel.title);
    }
    required(pane, "[data-trend-bounds]").textContent = `${span.first + 1}–${last} of ${total}`;
    slider.max = String(total - span.count);
    slider.value = String(span.first);
    slider.disabled = zoomOut.disabled = total === span.count;
    earlier.disabled = span.first === 0;
    later.disabled = last === total;
    zoomIn.disabled = span.count <= 5;
    locate.hidden = !outside(index);
    for (const mode of modes) mode.setAttribute("aria-pressed", String(mode.dataset.trendRange === preset.range
      && preset.first === span.first && preset.count === span.count));
  }
  function move(next: Span) {
    span = next;
    redraw();
  }
  function select(i: number) {
    i = Math.max(0, Math.min(total - 1, i));
    if (outside(i)) move(pan(total, span.count, i < span.first ? i : i - span.count + 1));
    ctx.selectFlight(s.points[i].flightId);
  }
  redraw();
  if (showDrift && fit) showDrift.onclick = () => move(fit);
  for (const mode of modes) mode.onclick = () => {
    const requested = mode.dataset.trendRange as ChartRange;
    if (ctx.range !== requested) ctx.setRange(requested);
    else move(preset);
  };
  slider.oninput = () => move(pan(total, span.count, slider.valueAsNumber));
  earlier.onclick = () => move(pan(total, span.count, span.first - 1));
  later.onclick = () => move(pan(total, span.count, span.first + 1));
  zoomIn.onclick = () => move(zoom(total, span, true, index));
  zoomOut.onclick = () => move(zoom(total, span, false, index));
  locate.onclick = () => {
    move(pan(total, span.count, index - (span.count - 1) / 2));
    plot.focus();
  };
  const keys: Record<string, number> = {
    ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1,
    Home: 0, End: total - 1,
  };
  plot.onkeydown = event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (Object.hasOwn(keys, event.key)) select(keys[event.key]);
    else if (event.key === "Enter") open();
    else if (["+", "=", "-"].includes(event.key)) move(zoom(total, span, event.key !== "-", index));
    else return;
    event.preventDefault();
  };
  function at(event: MouseEvent) {
    const rect = plot.getBoundingClientRect();
    return span.first + Math.round((span.count - 1) * Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
  }
  plot.onclick = event => {
    plot.focus({ preventScroll: true });
    select(at(event));
  };
  plot.onpointermove = event => {
    const p = s.points[at(event)];
    const tip = required<HTMLElement>(plot, ".te-hover");
    tip.hidden = false;
    tip.textContent = describe(ctx, p, flights.get(p.flightId));
    tip.style.left = Math.max(0, Math.min(plot.clientWidth - tip.offsetWidth,
      event.clientX - plot.getBoundingClientRect().left + 10)) + "px";
  };
  plot.onpointerleave = () => required<HTMLElement>(plot, ".te-hover").hidden = true;
  plot.onwheel = event => {
    if (event.ctrlKey || !event.deltaY) return;
    // At high display scaling the context and actions can be below the fold.
    const pane = plot.closest<HTMLElement>(".trend-detail");
    if (pane && pane.scrollHeight > pane.clientHeight) return;
    const next = zoom(total, span, event.deltaY < 0, at(event));
    if (span.count === next.count) return;
    event.preventDefault();
    move(next);
  };
  required<HTMLButtonElement>(host, "[data-trend-prev]").onclick = () => select(index - 1);
  required<HTMLButtonElement>(host, "[data-trend-next]").onclick = () => select(index + 1);
}
