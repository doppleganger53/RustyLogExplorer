import { esc } from "../flight-history/workspace-views";
import type { Series, TrendFlight } from "./api";
import { chartGeometry, flightLabel, formatReading } from "./chart-model";

type Point = Series["points"][number];

export function description(s: Series, point: Point, flight: TrendFlight) {
  const label = flightLabel(flight) + (flight.number === null ? "" : " · " + flight.displayStart);
  const reading = point.value === null ? "Gap · " + (point.reason ?? "No matching channel")
    : (s.peak ? "Peak " : "Minimum ") + formatReading(s, point.value);
  return [label, reading, point.hit && "Qualifies", s.markers.includes(point.flightId) && "Equipment change"]
    .filter(Boolean).join(" · ");
}

// An evenly spaced chronological axis keeps every missing flight selectable.
// Rule and reference guides only extend across the current equipment period.
export function chart(s: Series, points: Point[], flights: Map<string, TrendFlight>, selected: Point, outside: boolean) {
  const limit = s.rule.enabled ? s.threshold : null;
  const { x, y, path, lo, hi, empty } = chartGeometry(points, s.fixed, limit);
  const gaps = points.some(p => p.value === null);
  const cursor = points.indexOf(selected);
  const label = (p: Point) => esc(description(s, p, flights.get(p.flightId)!));
  const left = (i: number) => i === 0 ? 0 : x(i - .5);
  const start = Math.max(0, points.findIndex(p => p.flightId === s.markers.at(-1)));
  const guide = (value: number | null, klass: string) => value === null ? "" :
    `<span class="te-grid ${klass}" style="left:${left(start)}%;width:${100 - left(start)}%;top:${y(value)}%"></span>`;
  const ticks = Math.min(points.length, 4);
  const labels = empty ? [] : [0, 25, 50, 75, 100].map(top => ({
    top, tick: formatReading(s, hi - (hi - lo) * top / 100).split(" ")[0],
  }));
  const axisRoom = Math.max(62, ...labels.map(({ tick }) => tick.length * 7 + 12));
  return `<div class="te-chart${gaps ? " te-gaps" : ""}" data-trend-chart data-trend-focus="chart"
    style="--axis-room:${axisRoom}px"
    role="slider" tabindex="0" aria-label="Flight readings. Use arrows to select a flight."
    aria-valuemin="1" aria-valuemax="${points.length}" aria-valuenow="${cursor + 1}"
    aria-valuetext="${outside ? "Selection outside this range. Use arrows to select a flight." : label(selected)}">
    ${gaps ? '<span class="te-gap">Gaps</span><span class="te-gap-band"></span>' : ""}
    ${points.map(({ flightId }, i) => {
      const kind = s.reference.includes(flightId) ? "te-fixed" : s.recent.includes(flightId) ? "te-recent" : "";
      const end = i === points.length - 1 ? 100 : left(i + 1);
      return (kind ? `<span class="te-shade ${kind}" style="left:${left(i)}%;width:${end - left(i)}%"></span>` : "")
        + (s.markers.includes(flightId) ? `<span class="te-equip" style="left:${x(i)}%" title="${label(points[i])}"></span>` : "");
    }).join("")}
    ${labels.map(({ top, tick }) => {
      return `<span class="te-grid" style="top:${top}%"></span><span class="te-axis" style="top:${top}%">${tick}</span>`;
    }).join("")}
    ${guide(s.fixed, "te-fixed")}${guide(limit, "te-limit")}
    <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
      <path d="${path}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/>
    </svg>
    ${points.map((p, i) => {
      const kind = p.value === null ? "te-missing" : s.reference.includes(p.flightId) ? "te-fixed" : p.hit ? "te-hit" : "";
      return `<span class="te-dot ${kind}${!outside && i === cursor ? " te-picked" : ""}" title="${label(p)}"
        style="left:${x(i)}%;${p.value === null ? "" : "top:" + y(p.value) + "%"}"></span>`;
    }).join("")}
    ${Array.from({ length: ticks }, (_, k) => {
      const i = ticks === 1 ? 0 : Math.round(k * (points.length - 1) / (ticks - 1));
      const flight = flights.get(points[i].flightId)!;
      return `<span class="te-tick" style="left:${x(i)}%">${flight.number === null ?
        esc(flight.displayStart.slice(5, 10)) : "#" + flight.number}</span>`;
    }).join("")}
  </div>`;
}

export function bindChart(plot: HTMLElement, points: Point[], selected: Point, choose: (id: string) => void) {
  const last = points.length - 1;
  const index = points.indexOf(selected);
  const keys: Record<string, number> = {
    ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1,
    Home: 0, End: last, Enter: index, " ": index,
  };
  function select(i: number) {
    plot.focus({ preventScroll: true });
    choose(points[Math.max(0, Math.min(last, i))].flightId);
  }
  plot.onkeydown = event => {
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    select(keys[event.key]);
  };
  plot.onclick = event => {
    const rect = plot.getBoundingClientRect();
    select(Math.round(last * (event.clientX - rect.left) / rect.width));
  };
}
