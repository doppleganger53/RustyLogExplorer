import assert from "node:assert/strict";
import test from "node:test";
import { clearFilters, csvRows, flightsFor, matches, reading, status } from "../test-results/js/flight-history/workspace-model.js";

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
