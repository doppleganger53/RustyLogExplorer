import { displayScale } from "../display-units.js";
import type { Metric, Point, Series, TrendFlight } from "./api";

export function qualitySummary(points: Point[], flights: Map<string, TrendFlight>, omitted: Set<string>) {
  let rows = 0, excluded = 0, affected = 0, valid = 0, missing = 0, includedSuspects = 0;
  for (const point of points) {
    const flight = flights.get(point.flightId);
    // A saved gap has no interval. Its default row bounds (0, 0) are placeholders.
    if (flight && !flight.reason) {
      rows += flight.endSourceRow - flight.startSourceRow + 1;
      excluded += flight.excludedRows;
      if (flight.excludedRows) affected++;
    }
    if (point.value !== null) {
      valid++;
      if (point.suspect) includedSuspects++;
    } else if (!omitted.has(point.flightId)) missing++;
  }
  return { rows, excluded, affected, valid, missing, includedSuspects, omitted: points.length - valid - missing };
}

export function setupPoints(series: Series) {
  const marker = series.markers.at(-1);
  if (!marker) return series.points;
  const start = series.points.findIndex(p => p.flightId === marker);
  return start < 0 ? [] : series.points.slice(start);
}

export function equipmentPoints(series: Series) {
  return series.markers.length ? setupPoints(series).slice(1) : series.points;
}

export function equipmentOptions(series: Series, flights: Map<string, TrendFlight>, selected: string | null) {
  return equipmentPoints(series).flatMap(point => {
    const flight = flights.get(point.flightId);
    return flight ? [{ flight, gap: point.value === null, selected: point.flightId === selected }] : [];
  });
}

export function coverageChange(before: Point[], after: Point[]) {
  const coverage = (points: Point[]) => points.filter(p => p.value !== null).length + "/" + points.length;
  return coverage(before) + " → " + coverage(after) + " valid flights";
}

export function ruleDirection(metric: Metric) {
  if (metric === "rpm") return "Peak falls by";
  if (metric === "servoCurrent" || metric === "servoTemperature" || metric === "escTemperature") {
    return "Peak rises by";
  }
  return "Minimum falls by";
}

// Limits are differences. The fleet rule spans mixed recorded units, so in
// Recorded mode it uses the stored °F limit. A sensor uses its own unit.
export function ruleScale(metric: Metric, recordedUnit = "°F") {
  switch (metric) {
    case "escTemperature":
    case "servoTemperature": {
      const unit = displayScale("temperature", recordedUnit).unit;
      const celsius = /^(?:°?c|℃|celsius)$/iu.test(unit.trim());
      return { unit, factor: celsius ? 5 / 9 : 1 };
    }
    case "vfr": return { unit: "pp", factor: 1 };
    case "rssi": return { unit: "dB", factor: 1 };
    case "receiverVoltage":
    case "cellVoltage": return { unit: "V", factor: 1 };
    default: return { unit: "%", factor: 1 };
  }
}

export function limitText(limit: number, factor: number) {
  return String(Number((limit * factor).toPrecision(10)));
}

// Keep the exact stored threshold when editing a different field. Re-parsing
// rounded Celsius text here can move an inclusive borderline hit.
export function readLimit(value: number, original: number, factor: number) {
  if (value === Number(limitText(original, factor))) return original;
  return value / factor;
}
