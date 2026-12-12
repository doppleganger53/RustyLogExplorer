import assert from "node:assert/strict";
import test from "node:test";
import { commonMetrics, metricKey, previewMetrics } from "../test-results/js/recording-metrics.js";

function channels(...labels) {
  return labels.map((label, channelId) => ({
    label, channelId, unit: label.match(/\(([^)]+)\)/)?.[1] ?? null,
    min: { value: 4, sourceRow: 8 }, max: { value: 9, sourceRow: 44 },
  }));
}

test("defaults identify source channels independently of column order, without inventing altitude", () => {
  const metrics = channels("Current(A)", "TxBat(V)", "Rx VFR(%)", "VFAS(V)", "RxBatt(V)");
  assert.deepEqual(previewMetrics(metrics, []).map(metricKey), ["min:RxBatt(V)", "min:Rx VFR(%)", "min:TxBat(V)"]);
  const other = channels("Receiver Voltage(V)", "VFR 2.4G(%)", "Transmitter voltage(V)", "GPS Alt(ft)");
  assert.deepEqual(previewMetrics(other, []).map(metricKey),
    ["min:Receiver Voltage(V)", "min:VFR 2.4G(%)", "min:Transmitter voltage(V)", "max:GPS Alt(ft)"]);
});

test("recording summary retains all plausible sources, units and exact row targets", () => {
  const metrics = channels("Pack(V)", "VFAS(V)", "Altitude(m)", "Altitude(m).1", "Rx VFR(%)", "RSSI(dB)",
    "Battery Current(A)", "RxBatt(%)", "TxBatt(V)", "Cell(V)");
  const choices = commonMetrics(metrics);
  assert.deepEqual(choices.map(metricKey), ["max:Altitude(m)", "max:Altitude(m).1", "min:Pack(V)", "min:VFAS(V)",
    "min:Rx VFR(%)", "min:RSSI(dB)", "min:TxBatt(V)"]);
  assert.equal(choices[1].channel.channelId, 3);
  assert.equal(choices[1].channel[choices[1].bound].sourceRow, 44);
});

test("custom metrics use exact source labels even with duplicate columns and missing readings", () => {
  const saved = ["min:RxBatt(V).1", "max:Rudder", "max:Temp:Main(°C)", "min:RxBatt(V)"];
  const readings = previewMetrics(channels("Temp:Main(°C)", "RxBatt(V)", "RxBatt(V).1"), saved);
  assert.deepEqual(readings.map(metricKey), saved);
  assert.deepEqual(readings.map(m => m.channel?.channelId), [2, undefined, 0, 1]);
});
