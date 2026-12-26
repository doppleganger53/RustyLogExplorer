import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { defaults, setDisplayUnits } from "../test-results/js/display-units.js";
import { metricColumns, reviewEvidence } from "../test-results/js/flight-log-units.js";

afterEach(() => setDisplayUnits(defaults));

test("logbook metric headers and numbers change together without mutating export or note values", () => {
  const headers = ["Flight number", "Maximum GPS Alt(m)", "Maximum Temp2(°C)", "Maximum Airspeed(m/s)",
    "Maximum VSpd(m/s)", "Maximum Pressure(hPa)", "Notes"];
  const rows = [["1", "30.48", "-10.123456789", "10", "-3.048", "1013.25", "30.48"],
    ["2", "", "n/a", "1.2E1", "0", "—", "100 ft"]];
  const original = structuredClone({ headers, rows });
  const projected = metricColumns(headers, rows);
  assert.deepEqual(projected.map(c => [c.heading, ...c.values]), [
    ["Maximum GPS Alt(ft)", "100", ""], ["Maximum Temp2(°F)", "13.8", "n/a"],
    ["Maximum Airspeed(mph)", "22.4", "26.8"], ["Maximum VSpd(ft/s)", "-10", "0"],
    ["Maximum Pressure(PSI)", "14.6959", "—"],
  ]);
  assert.deepEqual({ headers, rows }, original);
  setDisplayUnits({ ...defaults, temperature: "recorded" });
  assert.deepEqual(metricColumns(headers, rows)[1].values, ["-10.123456789", "n/a"]);
  setDisplayUnits({ ...defaults, speed: "km/h", altitude: "ft" });
  const speedAlt = metricColumns(["Maximum GPS speed(mph)", "Maximum GPS alt(m)", "Maximum VSpd(m/s)"], [["65", "35.4", "1.2"]]);
  assert.deepEqual(speedAlt.map(c => [c.heading, ...c.values]), [
    ["Maximum GPS speed(km/h)", "104.6"], ["Maximum GPS alt(ft)", "116.1"], ["Maximum VSpd(ft/s)", "3.9"],
  ]);
  setDisplayUnits({ ...defaults, speed: "recorded", altitude: "recorded" });
  assert.deepEqual(
    metricColumns(["Maximum GPS speed(mph)", "Maximum GPS alt(m)", "Maximum VSpd(m/s)"], [["65", "35.4", "1.2"]])
      .map(c => [c.heading, ...c.values]),
    [["Maximum GPS speed(mph)", "65"], ["Maximum GPS alt(m)", "35.4"], ["Maximum VSpd(m/s)", "1.2"]],
  );
});

test("each flight uses its own unrounded distance and mixed columns keep units beside the values", () => {
  const [column] = metricColumns(["Maximum Distance(ft)"], [["1000"], ["1000.000001"], ["5280"]]);
  assert.equal(column.heading, "Maximum Distance");
  assert.deepEqual(column.values, ["1000 ft", "0.19 mi", "1.00 mi"]);
});

test("duplicated display labels retain sensor identity while unknown readings stay as logged", () => {
  const headers = ["Maximum GPS Alt(m)", "Maximum GPS Alt(ft)", "Maximum GPS Alt(custom)",
    "Maximum Temperature", "Maximum Mystery(m)", "Notes"];
  const rows = [["30.48", "98.1000", "0.123456789", "100", "9", "42.0"]];
  assert.deepEqual(metricColumns(headers, rows).map(c => [c.heading, c.values[0]]), [
    ["Maximum GPS Alt(ft) · recorded m", "100"], ["Maximum GPS Alt(ft) · recorded ft", "98.1000"],
    ["Maximum GPS Alt(custom)", "0.123456789"],
  ]);
});

test("review evidence follows altitude while preserving elapsed time and unrelated text", () => {
  assert.equal(reviewEvidence("altitude span 30.5m; speed 12s"), "altitude span 100.1 ft; speed 12s");
  assert.equal(reviewEvidence("flight speed 30s"), "flight speed 30s");
  setDisplayUnits({ ...defaults, altitude: "m" });
  assert.equal(reviewEvidence("flat altitude 0.5m"), "flat altitude 0.5 m");
});
