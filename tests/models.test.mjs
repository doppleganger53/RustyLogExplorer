import assert from "node:assert/strict";
import test from "node:test";
import { decoderStopSummary, filterRows, objectFor, rowsFor, sensorCoverageNote, telemetrySummary } from "../test-results/js/models/rows.js";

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

test("opaque sensor parameters are distinct from an incomplete sensor list", () => {
  const complete = { state: "complete", records: 12 };
  const params = { ...sensor, path: "telemetry.sensors[11].parameters", access: "Opaque" };
  assert.equal(sensorCoverageNote(complete, [sensor, params]),
    "Sensor parameter coverage is partial. Undecoded bytes are preserved.");
  assert.equal(sensorCoverageNote(complete, [
    { ...params, access: "Read only" }, { ...params, path: "mixes[0].parameters" },
    { ...params, path: "telemetry.sensors[11].parameters.extra" },
  ]), "");
  assert.equal(sensorCoverageNote({ state: "unread" }, []), "");
  assert.equal(sensorCoverageNote({ state: "complete", records: 0 }, []), "");
  assert.equal(sensorCoverageNote({ state: "partial", decodedRecords: 1, declaredRecords: 4 }, [params]),
    "The decoder could not verify the full list, so no sensor rows are shown.");
});

test("telemetry summaries distinguish verified zero, unread, partial, and a later stop", () => {
  const stop = { path: "telemetry.sensors[1]", offset: 0x1af, recordName: "Throttle volts", recordType: "S.Port",
    reason: "S.Port Application ID FEEE, sub-ID 1" };
  assert.equal(telemetrySummary({ state: "complete", records: 0 }, null), "0 sensors");
  assert.equal(telemetrySummary({ state: "unread" }, stop), "Telemetry unread");
  assert.equal(telemetrySummary({ state: "partial", decodedRecords: 0, declaredRecords: 4 }, stop),
    "Telemetry incomplete · 0 of 4 sensor records read");
  assert.equal(telemetrySummary({ state: "partial", decodedRecords: 1, declaredRecords: 4 }, stop),
    "Telemetry incomplete · 1 of 4 sensor records read");
  assert.equal(telemetrySummary({ state: "complete", records: 4 }, stop),
    "4 sensors · Decoder stopped after telemetry");
  assert.equal(decoderStopSummary(stop),
    "Decoder stopped · Throttle volts · S.Port · S.Port Application ID FEEE, sub-ID 1");
  assert.equal(decoderStopSummary({ ...stop, recordName: null, recordType: null }),
    "Decoder stopped · S.Port Application ID FEEE, sub-ID 1");
});
