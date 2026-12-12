import assert from "node:assert/strict";
import test from "node:test";
import { commonMetrics, metricKey, previewMetrics } from "../test-results/js/recording-metrics.js";

function channels(...labels) {
  return labels.map((label, channelId) => ({
    label, channelId, unit: label.match(/\(([^)]+)\)/)?.[1] ?? null,
    min: { value: 4, sourceRow: 8 }, max: { value: 9, sourceRow: 44 },
  }));
}

test("source columns distinguish readings that acquire the same display unit", () => {
  const metrics = channels("GPS Alt(m)", "GPS Alt(ft)");
  const keys = ["max:GPS Alt(m)", "max:GPS Alt(ft)"];
  for (const choices of [commonMetrics(metrics), previewMetrics(metrics, keys)]) {
    assert.deepEqual(choices.map(choice => choice.qualifier), [" · Column 1", " · Column 2"]);
    assert.deepEqual(choices.map(metricKey), keys);
  }
});

test("defaults identify source channels independently of column order, without inventing altitude", () => {
  const metrics = channels("Current(A)", "TxBat(V)", "Rx VFR(%)", "VFAS(V)", "RxBatt(V)");
  assert.deepEqual(previewMetrics(metrics, null).map(metricKey), ["min:RxBatt(V)", "min:Rx VFR(%)", "min:TxBat(V)"]);
  const other = channels("Receiver Voltage(V)", "VFR 2.4G(%)", "Transmitter voltage(V)", "GPS Alt(ft)");
  assert.deepEqual(previewMetrics(other, null).map(metricKey),
    ["min:Receiver Voltage(V)", "min:VFR 2.4G(%)", "min:Transmitter voltage(V)", "max:GPS Alt(ft)"]);
});

test("paired receiver batteries fit alongside VFR and transmitter voltage in the four defaults", () => {
  const metrics = channels("RxBatt1(V)", "RxBatt Right(V)", "GPS Alt(ft)", "Rx VFR(%)",
    "RxBatt Right(V).1", "RxBatt Left(V)", "TxBat(V)");
  metrics[1].min = { value: 7.84, sourceRow: 19 };
  metrics[5].min = { value: 7.61, sourceRow: 12 };
  const choices = previewMetrics(metrics, null);
  assert.deepEqual(choices.map(metricKey),
    ["min:RxBatt Left(V)", "min:RxBatt Right(V)", "min:Rx VFR(%)", "min:TxBat(V)"]);
  assert.deepEqual(choices.slice(0, 2).map(({ channel, bound }) => [channel.channelId, channel.unit, channel[bound]]),
    [[5, "V", { value: 7.61, sourceRow: 12 }], [1, "V", { value: 7.84, sourceRow: 19 }]]);
  assert.deepEqual(previewMetrics(metrics.filter(channel => channel.label !== "TxBat(V)"), null).map(metricKey),
    ["min:RxBatt Left(V)", "min:RxBatt Right(V)", "min:Rx VFR(%)", "max:GPS Alt(ft)"]);
});

test("a lone receiver side or numbered receivers keep a single default slot", () => {
  const named = channels("RxBatt Right(V)", "RxBatt Right(V).1", "RxBatt Left(A)", "GPS Alt(ft)", "Rx VFR(%)", "TxBat(V)");
  assert.deepEqual(previewMetrics(named, null).map(metricKey),
    ["min:RxBatt Right(V)", "min:Rx VFR(%)", "min:TxBat(V)", "max:GPS Alt(ft)"]);
  const numbered = channels("RxBatt2(V)", "RxBatt1(V)", "GPS Alt(ft)", "Rx VFR(%)", "TxBat(V)");
  assert.deepEqual(previewMetrics(numbered, null).map(metricKey),
    ["min:RxBatt2(V)", "min:Rx VFR(%)", "min:TxBat(V)", "max:GPS Alt(ft)"]);
});

test("recording summary retains all plausible sources, units and exact row targets", () => {
  const metrics = channels("Pack(V)", "VFAS(V)", "Altitude(m)", "Altitude(m).1", "Rx VFR(%)", "RSSI(dB)",
    "Battery Current(A)", "RxBatt(%)", "TxBatt(V)", "Cell(V)", "RxBatt1(V)", "RxBatt2(V)",
    "RxBatt Left(V)", "RxBatt Right(mV)", "RxBatt Left(V).1", "RxBatt Left Current(V)", "RxBatt Right(A)", "RxBatt Bright(V)");
  const choices = commonMetrics(metrics);
  assert.deepEqual(choices.map(metricKey), ["max:Altitude(m)", "max:Altitude(m).1", "min:Pack(V)", "min:VFAS(V)",
    "min:Rx VFR(%)", "min:RSSI(dB)", "min:RxBatt1(V)", "min:RxBatt2(V)", "min:RxBatt Left(V)",
    "min:RxBatt Right(mV)", "min:RxBatt Left(V).1", "min:TxBatt(V)"]);
  assert.equal(choices[1].channel.channelId, 3);
  assert.equal(choices[1].channel[choices[1].bound].sourceRow, 44);
  assert.equal(choices.find(choice => choice.label === "RxBatt Right(mV)").channel.unit, "mV");
});

test("custom metrics use exact source labels even with duplicate columns and missing readings", () => {
  const saved = ["min:RxBatt Left(V).1", "max:Rudder", "max:Temp:Main(°C)", "min:RxBatt(V)"];
  const readings = previewMetrics(channels("Temp:Main(°C)", "RxBatt(V)", "RxBatt Left(V).1", "RxBatt Left(V)", "RxBatt Right(V)"), saved);
  assert.deepEqual(readings.map(metricKey), saved);
  assert.deepEqual(readings.map(m => m.channel?.channelId), [2, undefined, 0, 1]);
});

test("explicit zero through four readings are distinct from aircraft defaults", () => {
  const metrics = channels("RxBatt(V)", "VFR(%)", "TxBat(V)", "Altitude(m)");
  const choices = ["max:TxBat(V)", "min:Altitude(m)", "max:VFR(%)", "min:RxBatt(V)"];
  for (let count = 0; count <= 4; ++count) {
    const selected = choices.slice(0, count);
    assert.deepEqual(previewMetrics(metrics, selected).map(metricKey), selected);
  }
  assert.deepEqual(previewMetrics(metrics, null).map(metricKey),
    ["min:RxBatt(V)", "min:VFR(%)", "min:TxBat(V)", "max:Altitude(m)"]);
});
