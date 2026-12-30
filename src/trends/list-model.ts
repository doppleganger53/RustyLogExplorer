import { groups, type ChartRange, type Condition, type Finding, type Group, type Sensor,
  type Severity, type TrendSnapshot } from "./api.js";

export const queues = { unread: "Unread", active: "Active", history: "History" };
export type Tab = keyof typeof queues;
export type SeverityFilter = "all" | Severity;
export const statusOrder: Condition[] = [
  "critical", "investigate", "watch", "incomplete", "stale", "learning", "inRange", "unmapped", "unavailable", "contextOnly",
];
const conditions: Record<Condition, string> = {
  critical: "Critical", investigate: "Investigate", watch: "Watch", incomplete: "Incomplete",
  stale: "Stale", learning: "Learning", inRange: "In range",
  unmapped: "Unmapped", unavailable: "Unavailable", contextOnly: "Context only",
};
export const conditionLabel = (status: Condition) => conditions[status];
export const groupKeys = Object.keys(groups) as Group[];

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const severity = (a: Condition, b: Condition) => statusOrder.indexOf(a) - statusOrder.indexOf(b);

export function groupLeader(sensors: Sensor[]): Sensor | undefined {
  return sensors.reduce<Sensor | undefined>((best, next) => !best ||
    severity(next.condition, best.condition) < 0 ? next : best, undefined);
}

export function compareFindings(a: Finding, b: Finding, dates?: ReadonlyMap<string, string>) {
  return severity(a.severity, b.severity) ||
    order(dates?.get(b.latest) ?? "", dates?.get(a.latest) ?? "") || order(a.id, b.id);
}

export interface Aircraft {
  name: string;
  flights: number;
  last: string;
  pending: number;
  conflicts: number;
  incomplete: boolean;
  sensors: Sensor[];
  open: Finding[];
}

export interface Incident {
  lead: Finding;
  members: Finding[];
  matches: Finding[];
  severity: Severity;
}

export function disposition(finding: Finding, reviewed: string[] = []) {
  if (finding.queue === "history") {
    // An equipment boundary closes even an unreviewed event. Never imply
    // that the pilot reviewed the evidence or a trend recovered in that case.
    if (finding.kind === "event" && finding.evidence.every(e => reviewed.includes(e.id))) return "Reviewed";
    return finding.recovered ? "Recovered" : "Setup changed";
  }
  return [finding.muted && "Muted", finding.read && "Read"].filter(Boolean).join(" · ");
}

function addIncident(tab: Map<string, Incident>, f: Finding) {
  const item = tab.get(f.incidentId);
  if (item) item.members.push(f);
  else {
    const members = [f];
    tab.set(f.incidentId, { lead: f, members, matches: members, severity: f.severity });
  }
}

// Resolve aliases for display only. Native flight IDs and source aircraft remain unchanged.
export function fleetModel(snapshot: TrendSnapshot) {
  const { fleet, health, settings } = snapshot;
  const aircraft = new Map<string, Aircraft>();
  function row(source: string) {
    const name = Object.hasOwn(settings.aliases, source) ? settings.aliases[source] : source;
    let value = aircraft.get(name);
    if (!value) {
      value = { name, flights: 0, last: "", pending: 0, conflicts: 0, incomplete: false, sensors: [], open: [] };
      aircraft.set(name, value);
    }
    return value;
  }
  fleet.aircraft.forEach(row);
  for (const name of fleet.incomplete) row(name).incomplete = true;
  for (const pending of fleet.pendingFlights) row(pending.aircraft).pending++;
  for (const conflict of fleet.conflicts) if (!conflict.selected) row(conflict.aircraft).conflicts++;
  const dates = new Map<string, string>();
  let accepted = 0;
  for (const flight of fleet.flights) {
    dates.set(flight.id, flight.displayStart);
    if (flight.reason !== null) continue; // Archived, rejected, pending and logbook-only gaps.
    const item = row(flight.aircraft);
    item.flights++;
    accepted++;
    if (flight.displayStart > item.last) item.last = flight.displayStart;
  }
  const sensors = new Map(health.sensors.map(sensor => [sensor.id, sensor]));
  for (const sensor of health.sensors) row(sensor.aircraft).sensors.push(sensor);

  const tabs: Record<Tab, Map<string, Incident>> = {
    unread: new Map(), active: new Map(), history: new Map(),
  };
  // Active counts each incident once, even when its sensors span both sections.
  const unmuted = new Map<string, Incident>();
  const muted = new Map<string, Incident>();
  const findings = [...health.findings].sort((a, b) => compareFindings(a, b, dates));
  const search = new Map<Finding, string>();
  for (const f of findings) {
    const sensor = sensors.get(f.sensorId);
    addIncident(tabs[f.queue], f);
    if (f.queue === "active") {
      if (sensor) row(sensor.aircraft).open.push(f);
      addIncident(f.muted ? muted : unmuted, f);
      if (!f.muted && !f.read) addIncident(tabs.unread, f);
    }
    search.set(f, [f.aircraft, groups[f.group], f.title, f.kind, f.severity, disposition(f, settings.reviewed),
      sensor?.label, sensor?.device, sensor?.originalUnit].join(" ").toLowerCase());
  }
  return { aircraft, accepted, sensors, dates, tabs, unmuted, muted, findings, search, reviewed: settings.reviewed };
}
export type FleetModel = ReturnType<typeof fleetModel>;

export function matrixRows(model: FleetModel, query: string, level: SeverityFilter) {
  const text = query.trim().toLowerCase();
  return [...model.aircraft.values()]
    .filter(item => item.name.toLowerCase().includes(text))
    // Unfiltered cells browse the group and keep the current pin. A filtered
    // match opens the specific episode even if a peer has a higher severity.
    .map(item => ({ item, matches: level === "all" ? [] : item.open.filter(f => f.severity === level) }))
    .filter(row => level === "all" || row.matches.length)
    .sort((a, b) => a.item.name.localeCompare(b.item.name, undefined, { numeric: true }));
}

export function queueRows(model: FleetModel, tab: Tab | "unmuted" | "muted", query: string, level: SeverityFilter = "all") {
  const tokens = query.trim().toLowerCase().split(/\s+/);
  const rows: Incident[] = [];
  const byAircraft = new Map<string, Incident[]>();
  const section = tab === "unmuted" || tab === "muted" ? model[tab] : model.tabs[tab];
  for (const incident of section.values()) {
    // Filter members independently. Keep the incident's original severity and
    // peer links, but open the highest-priority member that actually matched.
    const matches = tokens[0] || level !== "all" ? incident.members.filter(f =>
      (level === "all" || f.severity === level) && tokens.every(t => model.search.get(f)!.includes(t))) : incident.members;
    if (!matches.length) continue;
    const item = matches === incident.members ? incident : { ...incident, matches, lead: matches[0] };
    rows.push(item);
    const name = item.lead.aircraft;
    const list = byAircraft.get(name);
    if (list) list.push(item);
    else byAircraft.set(name, [item]);
  }
  return { rows, byAircraft };
}

export function breakdown(items: Iterable<Incident>) {
  const counts: Record<Severity, number> = { critical: 0, investigate: 0, watch: 0 };
  for (const item of items) counts[item.severity]++;
  return counts;
}

export interface Selection {
  aircraft: string;
  group: Group;
  sensor: string | null;
  finding: string | null;
  flight: string | null;
  range: ChartRange;
}

// A queue entry targets an episode. A channel change instead follows the pinned
// flight, even when the new sensor has no measurement on that flight.
export function selectSensor(model: FleetModel, sensor: Sensor, previous?: Selection | null, target?: Finding) {
  const keep = previous?.aircraft === sensor.aircraft && !target;
  const matching = model.findings.filter(f => f.sensorId === sensor.id);
  const finding = target ?? matching.find(f => f.queue === "active");
  const pinned = keep && sensor.points.some(p => p.flightId === previous.flight);
  const flight = pinned ? previous.flight : finding?.latest ?? sensor.points.at(-1)?.flightId ?? null;
  const range = keep ? previous.range : "last20";
  const selected: Selection = {
    aircraft: sensor.aircraft, group: sensor.group, sensor: sensor.id, finding: finding?.id ?? null, flight,
    range: range === "since" && !sensor.markers.length ? "last20" : range,
  };
  return selected;
}

export function refreshedSelection(model: FleetModel, previous: Selection | null): Selection | null {
  if (previous) {
    const sensor = previous.sensor && model.sensors.get(previous.sensor);
    if (sensor) {
      const match = model.findings.find(f => f.id === previous.finding && f.sensorId === sensor.id);
      const next = selectSensor(model, sensor, previous);
      if (match) next.finding = match.id;
      return next;
    }
    const aircraft = model.aircraft.get(previous.aircraft);
    if (aircraft) {
      const leader = groupLeader(aircraft.sensors.filter(s => s.group === previous.group));
      if (leader) return selectSensor(model, leader, previous);
      // An empty matrix cell is a deliberate selection. A removed cached
      // sensor should instead fall back to the live fleet.
      if (!previous.sensor) return previous;
    }
  }
  const first = model.tabs.unread.values().next().value?.lead ?? model.unmuted.values().next().value?.lead
    ?? model.muted.values().next().value?.lead;
  const sensor = first ? model.sensors.get(first.sensorId) : groupLeader([...model.sensors.values()]);
  return sensor ? selectSensor(model, sensor, null, first) : null;
}
