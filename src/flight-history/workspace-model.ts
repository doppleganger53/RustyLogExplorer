import type { Logbook } from "../flight-log-api";
import type { TrendFlight } from "../trends/api";
import type { ChannelExtrema } from "../recording-metrics";
import { channelScale, type DisplayScale } from "../display-units.js";
import type { HistoryFlight, HistorySnapshot, HistorySource, Statistic } from "./api";

export interface Flight extends HistoryFlight {
  duplicate?: boolean;
  date: string;
  seconds: number;
  readings: Map<string, ChannelExtrema>;
}

export interface Sensor {
  key: string;
  label: string;
  unit: string | null;
  scale: DisplayScale;
}

export const statistics: Statistic[] = ["min", "max", "average"];

export function reading(flight: Flight, sensor: Sensor | undefined, stat: Statistic) {
  const metric = sensor && flight.readings.get(sensor.key);
  if (!metric) return null;
  const value = stat === "average" ? metric.average : metric[stat].value;
  return Number.isFinite(value) ? value : null;
}

export function flightsFor(
  aircraft: string, book: Logbook | null, sources: HistorySource[], archived: HistorySnapshot["archived"] = [],
  fleet?: TrendFlight[],
) {
  const flights = new Map<string, Flight>();
  const protectedKeys = new Set(archived.map(f => JSON.stringify([aircraft, f.displayStart, f.duration])));
  function ensure(displayStart: string, duration: string) {
    const key = JSON.stringify([aircraft, displayStart, duration]);
    let flight = flights.get(key);
    if (!flight) {
      flight = {
        key, aircraft, displayStart, duration, date: displayStart.slice(0, 10),
        seconds: duration.split(":").reduce((n, part) => n * 60 + Number(part), 0),
        number: null, notes: "", event: "", sources: [], source: null, readings: new Map(),
      };
      flights.set(key, flight);
    }

    return flight;
  }
  if (book) {
    const index = (header: string) => book.headers.indexOf(header);
    for (const row of book.rows) {
      let flight = ensure(row[index("Date/time")], row[index("Flight duration")]);
      const number = Number(row[index("Flight number")]);
      if (!Number.isSafeInteger(number)) throw new Error("Flight number exceeds the supported range.");
      if (flight.number !== null) {
        flight.duplicate = true;
        flight = { ...flight, key: JSON.stringify([flight.key, number]) };
        flights.set(flight.key, flight);
      }
      flight.number = number;
      flight.archived = protectedKeys.has(JSON.stringify([aircraft, flight.displayStart, flight.duration]));
      flight.notes = row[index("Notes")];
    }
  }
  for (const source of sources) {
    const c = source.candidate;
    if (c.aircraft === aircraft && source.decision !== "reject") {
      const flight = ensure(c.displayStart, c.duration);
      if (!flight.archived) flight.sources.push(source);
    }
  }
  const sensors = new Map<string, Sensor>();
  const magnitude = new Map<string, number>();
  const eligible = fleet && new Map(fleet.filter(f => f.aircraft === aircraft).map(f =>
    [JSON.stringify([aircraft, f.displayStart, f.duration]), f]));
  const starts = new Set<string>(), conflicts = new Set<string>();
  for (const f of flights.values()) {
    if (starts.has(f.displayStart)) conflicts.add(f.displayStart);
    starts.add(f.displayStart);
  }
  for (const f of flights.values()) {
    // Cache hits may arrive first. Keep the same default path for identical copies.
    f.sources.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const first = f.sources[0];
    // Only byte-identical copies of the same interval are interchangeable.
    if (f.duplicate || !first || !f.sources.every(s => s.digest === first.digest &&
        s.interval.startSourceRow === first.interval.startSourceRow &&
        s.interval.endSourceRow === first.interval.endSourceRow)) continue;
    f.source = first;
    // Time and duration locate a possible match only. Require the exact
    // accepted interval, including after replacement at the original path.
    const accepted = eligible?.get(f.key);
    if (conflicts.has(f.displayStart)) f.held = "Conflicting flight times";
    else if (eligible && (!accepted || accepted.reason || first.digest !== accepted.digest ||
      first.interval.startSourceRow !== accepted.startSourceRow || first.interval.endSourceRow !== accepted.endSourceRow)) {
      f.held = accepted?.reason ?? "Outside accepted history";
    }
    if (f.number !== null && (f.held || first.decision !== "accept")) continue;
    const seen = new Set<string>();
    for (const metric of first.interval.metrics) {
      // A generated suffix distinguishes columns in one file, not sensors across files.
      if (metric.duplicateHeader) continue;
      const { label, unit } = metric;
      const key = JSON.stringify([label, unit]);
      if (seen.has(key)) {
        f.readings.delete(key);
        continue;
      }
      seen.add(key);
      f.readings.set(key, metric);
      const max = Math.max(Math.abs(metric.min.value), Math.abs(metric.max.value), magnitude.get(key) ?? 0);
      if (!sensors.has(key) || max > magnitude.get(key)!) {
        magnitude.set(key, max);
        sensors.set(key, { key, label, unit, scale: channelScale(metric, max) });
      }
    }
  }
  return {
    flights: [...flights.values()].sort((a, b) => a.displayStart.localeCompare(b.displayStart)),
    sensors: [...sensors.values()].sort((a, b) => a.label.localeCompare(b.label)),
  };
}

export function logbookState(f: Flight) {
  if (f.number !== null) return "Saved";
  return !f.held && f.source?.decision === "accept" && f.sources.every(s => s.decision === "accept") ? "In app" : "Preview";
}

export function visibleInHistory(f: Flight, inApp: boolean, unresolved: boolean) {
  const state = logbookState(f);
  return state === "Saved" || (state === "In app" ? inApp : unresolved);
}

export function status(f: Flight) {
  const flags = [];
  if (f.duplicate) flags.push("Duplicate logbook time");
  else if (f.archived) flags.push("Archived flight");
  else if (!f.sources.length) flags.push("No matching backup");
  else if (!f.source) flags.push("Ambiguous sources");
  else if (f.held) flags.push(f.held);
  if (f.sources.length > 1) flags.push(f.sources.length + " sources");
  if (f.sources.some(s => s.decision === "pending")) flags.push("Uncertain");
  if (f.source?.interval.excludedRows) flags.push("Excluded unreliable readings");
  return flags.join(" · ");
}

export const clearFilters = () => ({ from: "", to: "", search: "", op: "all", threshold: "" });
export type Filters = ReturnType<typeof clearFilters>;

export function matches(f: Flight, filters: Filters, sensor: Sensor | undefined, stat: Statistic) {
  const { from, to, search, op, threshold } = filters;
  if ((from && f.date < from) || (to && f.date > to)) return false;
  const q = search.trim().toLowerCase();
  if (q && ![f.displayStart, f.duration, logbookState(f), f.number === null ? "" : "#" + f.number,
    f.notes, f.event, ...f.sources.map(s => s.relativePath)].join(" ").toLowerCase().includes(q)) return false;
  if (op === "all" || !threshold.trim()) return true;
  const raw = reading(f, sensor, stat);
  if (!sensor || raw === null) return false;
  const value = sensor.scale.convert(raw);
  const limit = Number(threshold);
  if (!Number.isFinite(limit)) return false;
  return op === "lt" ? value < limit : op === "le" ? value <= limit : op === "gt" ? value > limit : value >= limit;
}

export function csvRows(rows: Flight[], sensor?: Sensor) {
  return [["Aircraft", "Flight", "Date/time", "Duration", "Sensor", "Unit", "Min", "Max", "Average",
    "Status", "Notes", "Event", "Recording"], ...rows.map(f => [
      f.aircraft, String(f.number ?? logbookState(f)), f.displayStart, f.duration, sensor?.label ?? "", sensor?.unit ?? "",
      ...statistics.map(stat => String(reading(f, sensor, stat) ?? "")),
      status(f), f.notes, f.event, f.source?.relativePath ?? "",
    ])];
}
