import assert from "node:assert/strict";
import test from "node:test";
import { defaults, setDisplayUnits } from "../test-results/js/display-units.js";
import { clearFilters, csvRows, flightsFor, logbookState, matches, reading, status, visibleInHistory } from "../test-results/js/flight-history/workspace-model.js";
import { historyTable, plot, records } from "../test-results/js/flight-history/workspace-views.js";

const time = "2026-06-01 14:25:00";
const duration = "00:03:21";
const row = ["First flight", duration, "1", time];
const book = {
  aircraft: "Glider",
  headers: ["Notes", "Flight duration", "Flight number", "Date/time"],
  rows: [row],
};
const altitude = {
  channelId: 7, label: "Altitude", unit: "m", average: 15.123456789,
  min: { value: 0, sourceRow: 11 }, max: { value: 30, sourceRow: 13 },
};
function source(changes = {}) {
  return {
    candidate: { aircraft: "Glider", displayStart: time, duration, metrics: { Altitude: 1000 }, ...changes },
    relativePath: "test.csv", digest: "one", decision: "accept",
    interval: { startSourceRow: 11, endSourceRow: 16, metrics: [altitude] },
  };
}

test("matches both time and duration, preserving history and stable event identities across numbering", () => {
  const { flights } = flightsFor("Glider", book, [source({ duration: "00:03:22" }), source({ aircraft: "Other" })]);
  assert.equal(flights.length, 2);
  assert.equal(flights[0].source, null);
  assert.match(status(flights[0]), /No matching/);
  assert.equal(flights[0].notes, "First flight");
  assert.equal(flights[0].seconds, 201);
  assert.equal(flights[1].number, null);
  const renumbered = { ...book, rows: [["", duration, "12", time]] };
  assert.equal(flightsFor("Glider", renumbered, []).flights[0].key, flights[0].key);
  assert.equal(flightsFor("Glider", null, [source()]).flights[0].key, flights[0].key);
});

test("an active recording cannot take over the matching archived entry", () => {
  const archived = [{ displayStart: time, duration }];
  const { flights, sensors } = flightsFor("Glider", book, [source()], archived);
  assert.equal(flights.length, 1);
  assert.equal(flights[0].notes, "First flight");
  assert.match(status(flights[0]), /Archived/);
  assert.deepEqual(flights[0].sources, []);
  assert.deepEqual(sensors, []);
  assert.equal(flightsFor("Glider", null, [source()], archived).sensors.length, 1);
});

test("repeated sensor headers are available individually without contributing to records", () => {
  const a = source();
  a.interval.metrics = [altitude, { ...altitude, label: "Probe", duplicateHeader: true },
    { ...altitude, label: "Probe.1", duplicateHeader: true }];
  const { flights, sensors } = flightsFor("Glider", book, [a]);
  assert.equal(flights[0].source.interval.metrics.length, 3);
  assert.deepEqual(sensors.map(s => s.label), ["Altitude"]);
});

test("identical copies count once, conflicting intervals and duplicate book times stay unmeasured", () => {
  const a = source(), b = source();
  a.relativePath = "second/test.csv";
  b.relativePath = "first/test.csv";
  const snapshot = flightsFor("Glider", book, [a, b]);
  assert.equal(snapshot.flights.length, 1);
  assert.equal(snapshot.flights[0].sources.length, 2);
  assert.equal(snapshot.flights[0].source.relativePath, "first/test.csv");
  assert.equal(csvRows(flightsFor("Glider", book, [b, a]).flights)[1].at(-1), "first/test.csv");
  assert.equal(reading(snapshot.flights[0], snapshot.sensors[0], "max"), 30);
  b.interval.startSourceRow++;
  assert.equal(flightsFor("Glider", book, [a, b]).flights[0].source, null);
  b.interval.startSourceRow--;
  b.digest = "two";
  assert.equal(flightsFor("Glider", book, [a, b]).sensors.length, 0);
  const duplicate = { ...book, rows: [row, ["Second", duration, "2", time]] };
  const result = flightsFor("Glider", duplicate, [a]).flights;
  assert.deepEqual(result.map(f => f.notes), ["First flight", "Second"]);
  assert.ok(result.every(f => f.duplicate && !f.source));
});

test("thresholds apply to display values, export keeps full precision, zero, original units and missing cells", () => {
  const other = source({ displayStart: "2026-06-02 09:00:00" });
  other.interval.metrics = [{ ...altitude, unit: "ft", average: null }];
  const { flights, sensors } = flightsFor("Glider", book, [source(), other]);
  assert.equal(sensors.length, 2);
  const [a, b] = flights;
  const sensor = sensors.find(s => s.unit === "m");
  const filters = { ...clearFilters(), op: "gt", threshold: "90" };
  assert.ok(matches(a, filters, sensor, "max"));
  assert.ok(!matches(a, filters, sensor, "average"));
  assert.ok(!matches(b, { ...filters, op: "lt" }, sensor, "max"));
  assert.equal(reading(b, sensors.find(s => s.unit === "ft"), "average"), null);
  const [, first, second] = csvRows(flights, sensor);
  assert.deepEqual(first.slice(5, 9), ["m", "0", "30", "15.123456789"]);
  assert.deepEqual(second.slice(6, 9), ["", "", ""]);
});

test("rejected previews stay out, pending ones remain searchable by event, date and recording", () => {
  const { flights } = flightsFor("Glider", null, [{ ...source(), decision: "pending" },
    { ...source({ duration: "00:03:22" }), decision: "reject" }]);
  assert.equal(flights.length, 1);
  const f = flights[0];
  assert.match(status(f), /Uncertain/);
  f.event = "Updated receiver";
  for (const search of ["receiver", "TEST.csv", "preview"]) {
    assert.ok(matches(f, { ...clearFilters(), from: f.date, to: f.date, search }, undefined, "min"));
  }
  assert.ok(!matches(f, { ...clearFilters(), to: "2026-05-31" }, undefined, "min"));
});

test("accepted additions appear by default and become one saved entry without losing their event key", () => {
  const flight = { aircraft: "Glider", displayStart: time, duration, digest: "one", startSourceRow: 11, endSourceRow: 16 };
  const candidates = [source(), { ...source(), relativePath: "copy.csv" }];
  const [added] = flightsFor("Glider", null, candidates, [], [flight]).flights;
  assert.equal(logbookState(added), "In app");
  assert.ok(visibleInHistory(added, true, false));
  assert.ok(!visibleInHistory(added, false, true));
  assert.equal(csvRows([added])[1][1], "In app");
  assert.ok(matches(added, { ...clearFilters(), search: "in app" }, undefined, "min"));
  const saved = flightsFor("Glider", book, candidates, [], [{ ...flight, number: 1 }]).flights;
  assert.equal(saved.length, 1);
  assert.equal(logbookState(saved[0]), "Saved");
  assert.ok(visibleInHistory(saved[0], false, false));
  assert.equal(saved[0].key, added.key);
  assert.equal(saved[0].notes, "First flight");
});

test("only an exact accepted interval can join in-app history, with unresolved evidence available on request", () => {
  const flight = { aircraft: "Glider", displayStart: time, duration, digest: "one", startSourceRow: 11, endSourceRow: 16 };
  for (const change of [{ digest: "replacement" }, { startSourceRow: 12 }, { endSourceRow: 17 }, { aircraft: "Other" },
    { reason: "Awaiting a decision" }]) {
    const [row] = flightsFor("Glider", null, [source()], [], [{ ...flight, ...change }]).flights;
    assert.equal(logbookState(row), "Preview");
    assert.ok(!visibleInHistory(row, true, false));
    assert.ok(visibleInHistory(row, false, true));
  }
  const pending = { ...source(), decision: "pending" };
  assert.equal(logbookState(flightsFor("Glider", null, [pending]).flights[0]), "Preview");
  const conflict = flightsFor("Glider", book, [source(), source({ duration: "00:03:22" })]);
  assert.deepEqual(conflict.flights.map(logbookState), ["Saved", "Preview"]);
  assert.equal(conflict.flights[0].readings.size, 0);
  assert.match(status(conflict.flights[0]), /Conflicting/);
});

test("history views round converted speed and altitude to tenths while CSV export keeps source precision", () => {
  try {
    setDisplayUnits({ ...defaults, speed: "km/h", altitude: "ft" });
    const speedMetric = {
      channelId: 8, label: "GPS speed(mph)", unit: "mph", average: 40,
      min: { value: 0, sourceRow: 11 }, max: { value: 65, sourceRow: 13 },
    };
    const altMetric = {
      channelId: 9, label: "GPS alt(m)", unit: "m", average: 17.7,
      min: { value: 0, sourceRow: 11 }, max: { value: 35.4, sourceRow: 13 },
    };
    const second = source({ displayStart: "2026-06-02 09:00:00" });
    const first = source();
    first.interval.metrics = [speedMetric, altMetric];
    second.interval.metrics = [
      { ...speedMetric, max: { value: 100, sourceRow: 13 } },
      { ...altMetric, max: { value: 35.41, sourceRow: 13 } },
    ];
    const { flights, sensors } = flightsFor("Glider", book, [first, second]);
    const speed = sensors.find(s => s.label === "GPS speed(mph)");
    const alt = sensors.find(s => s.label === "GPS alt(m)");
    const speedRows = flights.map((f, id) => ({ ...f, id, value: reading(f, speed, "max") }));
    const tableHtml = historyTable(speedRows, speed, "max", new Set());
    assert.match(tableHtml, />104\.6<\/button>/);
    assert.match(tableHtml, />160\.9<\/button>/);
    assert.doesNotMatch(tableHtml, /104\.607/);
    const chartHtml = plot(speedRows, speed, "max", true, "");
    assert.match(chartHtml, /160\.9 km\/h/);
    assert.doesNotMatch(chartHtml, /160\.934/);
    const recordsHtml = records(speedRows, sensors, 402);
    assert.match(recordsHtml, /160\.9 km\/h/);
    assert.match(recordsHtml, /116\.2 ft/);
    assert.doesNotMatch(recordsHtml, /116\.175/);
    // Narrow altitude range across flights still produces distinct grid tick labels.
    const altRows = flights.map((f, id) => ({ ...f, id, value: reading(f, alt, "max") }));
    const narrowPlot = plot(altRows, alt, "max", false, "");
    const gridTicks = [...narrowPlot.matchAll(/class="fh-grid"[^>]*><span>([^<]+)<\/span>/g)].map(m => m[1]);
    assert.equal(new Set(gridTicks).size, gridTicks.length);
    // CSV export stays in original units with full source precision.
    const [, exported] = csvRows(flights, alt);
    assert.deepEqual(exported.slice(5, 9), ["m", "0", "35.4", "17.7"]);
  } finally {
    setDisplayUnits(defaults);
  }
});
