import type { Series } from "./api";

const metrics: Record<Series["metric"], string> = {
  servoCurrent: "Servo current", servoTemperature: "Servo temperature",
  vfr: "VFR", rpm: "RPM", receiverVoltage: "Receiver voltage",
  escTemperature: "ESC temperature", packVoltage: "Pack voltage",
  cellVoltage: "Cell voltage", rssi: "RSSI",
};

const statuses: Record<Series["status"], string> = {
  new: "New", ongoing: "Ongoing", recovered: "Back in range", learning: "Learning",
  inRange: "In range", paused: "Paused", unavailable: "Unavailable",
};

export const statusLabel = (status: Series["status"]) => statuses[status];
export const metricLabel = (metric: Series["metric"]) => metrics[metric];
export const statusOrder = Object.keys(statuses) as Series["status"][];
export const tabs = ["Changes", "Unread", "Learning", "All"] as const;
export type Tab = typeof tabs[number];
export interface Filters { tab: Tab; aircraft: string; metric: string; query: string }

export const active = (s: Series) => s.status === "new" || s.status === "ongoing";
export const flagged = (s: Series) => active(s) || s.status === "recovered";
const names = new Intl.Collator(undefined, { numeric: true });

export function browseAircraft(series: Series[], aircraft: string) {
  return series.some(s => s.aircraft === aircraft) ? aircraft : "";
}

export function emptyMessage(series: Series[], filters: Filters) {
  if (!series.length) return "No sensor readings yet.";
  const { aircraft, metric, query, tab } = filters;
  const scope = aircraft ? ` for ${aircraft}` : "";
  if (aircraft && !browseAircraft(series, aircraft)) {
    return `No sensor readings yet${scope}. Browse sensors across the fleet.`;
  }
  const narrowed = metric || query.trim();
  if (tab === "Learning") {
    return `No ${narrowed ? "matching " : ""}sensors are learning${scope}. ` +
      "Learning shows sensors still collecting five reference flights or enough follow-up readings. " +
      `Browse sensors opens All${scope}.`;
  }
  if (narrowed) return `No matching sensors${scope}.`;
  return tab === "Unread" ? `No unread changes${scope}.` : `No changes to review${scope}.`;
}

export function inboxRows(series: Series[], filters: Filters) {
  const { aircraft, metric, query, tab } = filters;
  const tokens = query.trim().toLowerCase().split(/\s+/);
  const all = series.filter(s => {
    if ((aircraft && aircraft !== s.aircraft) || (metric && metric !== s.metric)) return false;
    const text = [s.aircraft, s.label, s.unit, metricLabel(s.metric)].join(" ").toLowerCase();
    return tokens.every(token => text.includes(token));
  });
  const groups = {
    Changes: all.filter(flagged),
    Unread: all.filter(s => s.unread),
    Learning: all.filter(s => s.status === "learning"),
    All: all,
  };
  const sorted = groups[tab].slice().sort((a, b) =>
    statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status) ||
    names.compare(a.aircraft, b.aircraft) || names.compare(a.label, b.label) ||
    names.compare(a.unit, b.unit) || a.id.localeCompare(b.id));
  // First appearance ranks aircraft by their highest priority visible status.
  const byAircraft = new Map<string, Series[]>();
  for (const sensor of sorted) {
    const list = byAircraft.get(sensor.aircraft);
    if (list) list.push(sensor);
    else byAircraft.set(sensor.aircraft, [sensor]);
  }
  const rows = [...byAircraft.values()].flat();
  return { groups, rows, byAircraft };
}

export function learningProgress(s: Series, repeat: number) {
  return s.reference.length < 5 ? `${s.reference.length}/5 reference` :
    `${Math.min(repeat, s.recent.length)}/${repeat} follow-up`;
}

// Keep missing flights at their true x position. A gap starts a new subpath.
export function sparkline(points: Series["points"]) {
  const values = points.flatMap(p => p.value === null ? [] : [p.value]);
  if (!values.length) return "";
  const low = Math.min(...values), high = Math.max(...values);
  return points.map(({ value }, i) => {
    if (value === null) return "";
    const x = points.length === 1 ? 50 : 2 + i * 96 / (points.length - 1);
    const y = high === low ? 14 : 25 - 22 * (value - low) / (high - low);
    const start = !i || points[i - 1].value === null;
    return `${start ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}${start ? "h0" : ""}`;
  }).join("");
}
