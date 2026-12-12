import assert from "node:assert/strict";
import test from "node:test";
import { filterRows, objectFor, rowsFor } from "../test-results/js/models/rows.js";

const sensor = { section: "Telemetry", path: "telemetry.sensors[3].application_id", value: "6802", access: "Edit in Sensors" };
const changed = { section: "Telemetry", path: "Throttle [slot 0].application_id",
  currentField: sensor.path, kind: "changed", before: "6803", after: "6802" };
const doc = {
  settings: [{ section: "File", path: "header.crc" }, sensor, { section: "Model", path: "model.name" }],
  differences: [
    { section: "File", path: "header.crc" }, { section: "File", path: "header.payload_length" },
    { section: "Model", path: "model.runtime" }, changed, { ...changed, kind: "ambiguous", currentField: null },
  ],
};

test("model menu order and search include both values and the current matched slot", () => {
  assert.deepEqual(rowsFor(doc, false).map(row => row.section), ["Model", "Telemetry", "File"]);
  const rows = rowsFor(doc, true);
  assert.equal(filterRows(rows, "Model", "6803").length, 0);
  assert.equal(filterRows(rows, "Telemetry", " 6803 ").length, 2);
  assert.equal(filterRows(rows, "", "6802").length, 2);
  assert.equal(filterRows(rows, "", "SENSORS[3]")[0].field, sensor);
  assert.equal(filterRows(rows, "", "ambiguous")[0].field, undefined);
});

test("only timeline comparisons hide derived fields and optionally runtime", () => {
  assert.equal(rowsFor(doc, true).length, 5);
  assert.deepEqual(rowsFor(doc, true, false).map(r => r.status), ["changed", "ambiguous"]);
  assert.equal(rowsFor(doc, true, true)[0].path, "model.runtime");
});

test("dependency navigation uses the referring object and exact slot boundaries", () => {
  const graph = {
    nodes: ["timers[1]", "timers[1].source"].map(path => ({ path })),
    edges: [{ field: "timers[1].source.member", from: "timers[1]", to: "telemetry.sensors[3]" }],
  };
  assert.equal(objectFor({ graph }, "timers[1].source.member"), "timers[1]");
  assert.equal(objectFor({ graph }, "timers[1].source.other"), "timers[1].source");
  assert.equal(objectFor({ graph }, "timers[10].name"), undefined);
});
