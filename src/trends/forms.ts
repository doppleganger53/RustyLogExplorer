import { displayScale } from "../display-units.js";
import type { Assessment, Critical, Decision, Edit, Patch, Sensor, TrendFlight } from "./api";

export function emptyPatch(): Patch {
  return {
    enabled: null, drift: null, absolute: null, fraction: null, minimumScale: null,
    minimumDuration: null, confirmed: null, installation: null, eventEnabled: null,
    eventThreshold: null, eventSeconds: null, eventPeriod: null, critical: null, reset: [],
  };
}

export type Setting = Exclude<keyof Patch, "reset">;

function equalValue(a: Patch[Setting], b: Patch[Setting]) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (Object.keys(a) as (keyof Critical)[]).every(key => a[key] === b[key]);
}

// A missing draft field wasn't rendered. A blank rendered field removes only
// that override. Zero and false both carry an explicit pilot decision.
export function diffPatch(saved: Patch | undefined, values: Partial<Omit<Patch, "reset">>): Patch | null {
  const patch = emptyPatch();
  let changed = false;
  function compare<K extends Setting>(key: K) {
    const next = values[key] ?? null;
    if (equalValue(saved?.[key] ?? null, next)) return;
    if (next === null) patch.reset.push(key);
    else patch[key] = next;
    changed = true;
  }
  for (const key of Object.keys(values) as Setting[]) compare(key);
  return changed ? patch : null;
}

export function equipmentOptions(sensor: Sensor, flights: Map<string, TrendFlight>, selected: string | null) {
  const last = sensor.markers.at(-1);
  const boundary = last ? sensor.points.findIndex(p => p.flightId === last) : -1;
  if (last && boundary < 0) return [];
  return sensor.points.slice(boundary + 1).flatMap(point => {
    const flight = flights.get(point.flightId);
    return flight && !flight.reason ? [{ flight, gap: !point.raw, selected: point.flightId === selected }] : [];
  });
}

export function qualityEdit(sensor: Sensor, point: Assessment, wholeFlight: boolean,
  decision: Decision, reason: string): Edit {
  const choice = { decision, reason: decision === "inherit" ? "" : reason.trim(), flightId: point.flightId };
  if (wholeFlight) {
    if (decision !== "include" && decision !== "inherit") {
      throw new Error("Explain or exclude readings one sensor at a time.");
    }
    return { kind: "qualify", aircraftId: sensor.aircraft, ...choice };
  }
  return { kind: "quality", sensorId: sensor.id, ...choice };
}

export function criticalLimit(sensor: Sensor, draft: Omit<Critical, "unit" | "period">): Critical {
  if (!draft.hardware.trim()) throw new Error("Identify the hardware for this limit.");
  if (draft.provenance === "manufacturer" && !draft.note.trim()) throw new Error("Add a manufacturer reference.");
  if (!Number.isFinite(draft.threshold) || !(draft.seconds > 0 && draft.seconds <= 86400)) {
    throw new Error("Enter a limit and positive continuous exposure up to one day.");
  }
  return {
    enabled: draft.enabled, threshold: draft.threshold, unit: sensor.unit, direction: draft.direction,
    seconds: draft.seconds, hardware: draft.hardware.trim(), period: sensor.points.at(-1)?.period ?? "initial",
    provenance: draft.provenance, note: draft.note.trim(),
  };
}

export function periodBound(sensor: Sensor) {
  return sensor.role === "turbineEgt" || (sensor.role === "pathVfr" && sensor.device.startsWith("Unspecified path"));
}

export function ruleScale(sensor: Sensor, difference: boolean) {
  if (sensor.unit === "°C") {
    const unit = displayScale("temperature", sensor.originalUnit || sensor.unit).unit;
    if (/^(?:°?f|℉|fahrenheit)$/iu.test(unit.trim())) {
      return { unit: "°F", factor: 1.8, offset: difference ? 0 : 32 };
    }
  }
  return { unit: difference && sensor.unit === "%" ? "percentage points" : sensor.unit, factor: 1, offset: 0 };
}

type Scale = ReturnType<typeof ruleScale>;
export function limitText(limit: number, scale: Scale) {
  return String(Number((limit * scale.factor + scale.offset).toPrecision(12)));
}

// Keep untouched thresholds bit-for-bit when another field changes.
export function readLimit(value: number, original: number | null, scale: Scale) {
  if (original !== null && value === Number(limitText(original, scale))) return original;
  return (value - scale.offset) / scale.factor;
}
