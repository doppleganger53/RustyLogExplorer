import { displayScale } from "../display-units.js";
import type { HistorySource } from "../flight-history/api";
import type { ChartRange, Series, TrendFlight } from "./api";

type Point = Series["points"][number];

export function flightLabel(flight: TrendFlight) {
  return flight.number === null ? "In app · " + flight.displayStart : "Flight #" + flight.number;
}

function temperature(series: Series) {
  return series.metric === "servoTemperature" || series.metric === "escTemperature"
    ? displayScale("temperature", series.unit) : null;
}

export function numeric(value: number) {
  return String(Number(value.toPrecision(8)));
}

export function formatReading(series: Series, value: number | null) {
  if (value === null) return "—";
  const scale = temperature(series);
  return numeric(scale ? scale.convert(value) : value) + " " + (scale?.unit ?? series.unit);
}

export function formatDelta(series: Series, delta: number | null) {
  if (delta === null) return "—";
  const scale = temperature(series);
  const amount = scale ? scale.convert(delta) - scale.convert(0) : delta;
  const unit = series.relative ? "%" : " " + (series.metric === "vfr" ? "pp" : scale?.unit ?? series.unit);
  return (amount > 0 ? "+" : amount < 0 ? "−" : "") + Number(Math.abs(amount).toPrecision(4)) + unit;
}

const pairs: Partial<Record<Series["metric"], Series["metric"]>> = {
  servoCurrent: "servoTemperature", servoTemperature: "servoCurrent",
  rpm: "escTemperature", escTemperature: "rpm",
};

export function relatedSeries(series: Series, fleet: Series[], flightId: string) {
  const opposite = pairs[series.metric];
  if (!opposite || !series.component) return [];
  const candidates = fleet.filter(s => s.aircraft === series.aircraft && s.metric === opposite
    && s.component === series.component && s.points.some(p => p.flightId === flightId));
  // Resolve against the selected interval. Offer explicit choices if there
  // are two channels or only gaps, and never substitute another flight.
  const present = candidates.filter(s => s.points.some(p => p.flightId === flightId && p.value !== null));
  return present.length ? present : candidates;
}

export function sourceFor(series: Series, flight: TrendFlight, point: Point, sources: HistorySource[]) {
  if (point.value === null || point.flightId !== flight.id || flight.aircraft !== series.aircraft) return;
  for (const { candidate, interval, digest, decision } of sources) {
    if (digest !== flight.digest || candidate.aircraft !== series.aircraft ||
        candidate.startSourceRow !== flight.startSourceRow || candidate.endSourceRow !== flight.endSourceRow ||
        decision !== "accept") continue;
    const columns = interval.metrics.filter(m => m.label === series.label && m.unit === series.unit);
    if (columns.length !== 1 || columns[0].duplicateHeader) continue;
    const column = columns[0];
    const { value, sourceRow } = column[series.peak ? "max" : "min"];
    if (value === point.value && sourceRow >= flight.startSourceRow && sourceRow <= flight.endSourceRow) {
      return { candidate, target: { channelId: column.channelId, sourceRow } };
    }
  }
}

export function chartWindow(series: Series, requested: ChartRange) {
  const marker = series.markers.at(-1);
  const start = series.points.findIndex(p => p.flightId === marker);
  const range = requested === "since" && start < 0 ? "lifetime" : requested;
  const points = range === "last15" ? series.points.slice(-15) :
    range === "since" ? series.points.slice(start) : series.points;
  return { range, points, sinceAvailable: start >= 0 };
}

export function chartGeometry(points: Point[], fixed: number | null, threshold: number | null) {
  const values = [fixed, threshold, ...points.map(p => p.value)].filter((v): v is number => v !== null);
  let lo = Infinity, hi = -Infinity;
  for (const value of values) {
    lo = Math.min(lo, value);
    hi = Math.max(hi, value);
  }
  if (!values.length) lo = hi = 0;
  const margin = (hi - lo) * .12 || Math.abs(lo) * .05 || 1;
  lo -= margin;
  hi += margin;
  const x = (i: number) => points.length <= 1 ? 50 : 100 * i / (points.length - 1);
  const y = (value: number) => 100 * (hi - value) / (hi - lo);
  const path = points.map(({ value }, i) => value === null ? "" :
    (i === 0 || points[i - 1].value === null ? "M" : "L") + x(i) + " " + y(value)).join("");
  return { x, y, path, lo, hi, empty: !values.length };
}
