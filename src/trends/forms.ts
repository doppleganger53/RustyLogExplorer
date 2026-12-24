import { displayScale } from "../display-units.js";
import type { Metric } from "./api";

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
