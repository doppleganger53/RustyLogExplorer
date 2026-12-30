import { channelScale, displayScale } from "../display-units.js";
import type { Assessment, ChartRange, ContextValue, DriftLine, Finding, ReadingRequest, Sensor, TrendFlight } from "./api";
import { ruleScale } from "./forms.js";

export type Anchor = ReadingRequest["anchor"];

// A raw stretch can contain verified portions. Adding both together would
// count some samples twice and make a data gap look like another alert.
export function exposureLabel(point: Assessment) {
  const unverified = point.runs.filter(run => run.rule.endsWith(" (unverified)")).length;
  const verified = point.runs.length - unverified;
  if (!unverified) return verified ? verified + (verified === 1 ? " continuous run" : " continuous runs") : "";
  return [verified && verified + " verified", unverified + " unverified"].filter(Boolean).join(" · ");
}

export function flightLabel(flight: TrendFlight) {
  return flight.number === null ? "In app · " + flight.displayStart : "Flight #" + flight.number;
}

export const numeric = (value: number, digits = 8) => String(Number(value.toPrecision(digits)));

// Rounding must not turn insufficient support into a qualifying or complete reading.
export function coveragePercent(fraction: number) {
  return Math.floor(fraction * 1000) / 10 + "%";
}

export function formatReading(sensor: Sensor, value: number | null, difference = false, digits = 8) {
  if (value === null) return "—";
  if (sensor.unit === "°C") {
    const scale = ruleScale(sensor, difference);
    return numeric(value * scale.factor + scale.offset, digits) + " " + scale.unit;
  }
  const scale = channelScale(sensor);
  return (numeric(scale.convert(value), digits) + " " + scale.unit).trim();
}

export function formatDelta(sensor: Sensor, value: number | null, digits = 8) {
  if (value === null) return "—";
  return (value > 0 ? "+" : value < 0 ? "−" : "")
    + formatReading(sensor, Math.abs(value), true, digits).replace(/ %$/, " pp");
}

export function findingSummary(sensor: Sensor, finding: Finding) {
  const fit = finding.drift;
  if (!fit) return finding.explanation;
  const end = sensor.points[fit.indices.at(-1)!];
  if (end?.margin == null) return finding.explanation;
  const change = formatDelta(sensor, fit.slope * (fit.indices.length - 1), 4);
  const threshold = formatDelta(sensor, end.margin).replace(/^\+/, "");
  return `Fitted change across ${fit.indices.length} comparable flights was ${change}. The drift threshold was ${threshold}.`;
}

export function contextValue(item: ContextValue) {
  if (item.value === null) return "Unavailable";
  const scale = item.unit === "°C" ? displayScale("temperature", item.unit) : channelScale(item);
  return (numeric(scale.convert(item.value)) + " " + scale.unit).trim();
}

export function reading(sensor: Sensor, point: Assessment, anchor: Anchor) {
  const sample = point[anchor];
  if (!sample) return "—";
  const absolute = anchor === "raw" ? point.absoluteRaw : point.absoluteSustained;
  return absolute === null ? formatReading(sensor, sample.value)
    : formatReading(sensor, absolute) + " · ΔT " + formatDelta(sensor, sample.value);
}

export function chartWindow(sensor: Sensor, requested: ChartRange) {
  const { points, markers } = sensor;
  const boundary = points.findIndex(p => p.flightId === markers.at(-1));
  const range = requested === "since" && boundary < 0 ? "all" : requested;
  const first = range === "last20" ? Math.max(0, points.length - 20) : range === "since" ? boundary : 0;
  return { range, first, count: points.length - first, sinceAvailable: boundary >= 0 };
}

export interface Span { first: number; count: number }

export function pan(total: number, count: number, first: number): Span {
  count = Math.min(total, Math.max(1, count));
  return { count, first: Math.max(0, Math.min(total - count, Math.round(first))) };
}

export function zoom(total: number, span: Span, inward: boolean, anchor: number): Span {
  if (inward && span.count <= 5) return span;
  const count = Math.min(total, Math.max(5, Math.round(span.count * (inward ? .65 : 1.55))));
  if (anchor < span.first || anchor >= span.first + span.count) anchor = span.first + Math.floor(span.count / 2);
  const ratio = (anchor - span.first) / Math.max(1, span.count - 1);
  return pan(total, count, anchor - ratio * (count - 1));
}

export function driftWindow(total: number, { indices }: DriftLine): Span {
  const first = indices[0], last = indices.at(-1)!;
  const count = Math.max(20, last - first + 1);
  return pan(total, count, (first + last + 1 - count) / 2);
}

// The scorer fits qualified ordinals, while the chart preserves every flight.
// Clip the connecting segments at the viewport edges, even inside a long gap.
function driftVertices({ indices, intercept, slope }: DriftLine, first: number, count: number) {
  const vertices: { index: number; value: number }[] = [];
  for (let i = 1; i < indices.length; i++) {
    const a = indices[i - 1], b = indices[i];
    const left = Math.max(first, a), right = Math.min(first + count - 1, b);
    if (left >= right) continue;
    const vertex = (x: number) => ({
      index: x - first, value: intercept + slope * (i - 1 + (x - a) / (b - a)),
    });
    if (!vertices.length) vertices.push(vertex(left));
    vertices.push(vertex(right));
  }
  return vertices;
}

// An absolute-only temperature must never land on a rise axis.
export function chartGeometry(points: Assessment[], rise: boolean, drift?: DriftLine | null, first = 0) {
  const raw = points.map(p => rise && p.absoluteRaw === null ? null : p.raw?.value ?? null);
  const sustained = points.map(p => rise && p.absoluteSustained === null ? null : p.sustained?.value ?? null);
  let lo = Infinity, hi = -Infinity;
  points.forEach((p, i) => {
    for (const value of [raw[i], sustained[i], p.median, p.threshold]) {
      if (value === null) continue;
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
  });
  const fit = drift ? driftVertices(drift, first, points.length) : [];
  for (const { value } of fit) {
    lo = Math.min(lo, value);
    hi = Math.max(hi, value);
  }
  const empty = lo === Infinity;
  if (empty) lo = hi = 0;
  const margin = (hi - lo) * .12 || Math.abs(lo) * .05 || 1;
  lo -= margin;
  hi += margin;
  const x = (i: number) => points.length <= 1 ? 50 : 100 * i / (points.length - 1);
  const y = (value: number) => 100 * (hi - value) / (hi - lo);
  const driftPath = fit.map(({ index, value }, i) => (i ? "L" : "M") + x(index) + " " + y(value)).join("");
  // Each reference and trigger belongs only to its own assessment.
  const guide = (key: "threshold" | "median") => points.map((p, i) => {
    if (p[key] === null) return "";
    const start = i === 0 ? 0 : x(i - .5);
    const end = i === points.length - 1 ? 100 : x(i + .5);
    return `M${start} ${y(p[key])}H${end}`;
  }).join("");
  const path = sustained.map((value, i) => value === null ? "" :
    (!i || sustained[i - 1] === null || points[i].period !== points[i - 1].period ? "M" : "L")
      + x(i) + " " + y(value)).join("");
  // Exposure and reference marks live at the plot edges. Only measured
  // values use the sensor scale, which may be a very narrow voltage range.
  function marks(i: number, member: boolean, selected: boolean) {
    const result: { top: number; kind: string }[] = [];
    const p = points[i];
    if (raw[i] !== null) result.push({ top: y(raw[i]), kind: "te-raw" });
    if (sustained[i] !== null) {
      result.push({ top: y(sustained[i]), kind: p.hit ? "te-hit" : p.qualified ? "" : "te-skip" });
    }
    if (!result.length) result.push({ top: 95, kind: "te-missing" });
    if (p.explained) result.push({ top: result.at(-1)!.top, kind: "te-explained" });
    if (selected) result.push({ top: result.at(-1)!.top, kind: "te-picked" });
    if (member) result.push({ top: 100, kind: "te-member" });
    if (p.runs.length) result.push({ top: 0, kind: "te-event" });
    return result;
  }
  return { x, y, path, driftPath, guide, marks, raw, sustained, lo, hi, empty };
}
