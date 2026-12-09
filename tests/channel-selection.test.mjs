import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ChannelSelection } from "../test-results/js/channel-selection.js";

function channels(...labels) {
  return labels.map((label, id) => ({ id, label }));
}

function active(selection, available) {
  const identifiers = selection.initialChannels(available);
  return available.filter(({ id }) => identifiers.has(id)).map(({ label }) => label);
}

function memoryStorage(seed = null) {
  return {
    raw: seed,
    writes: 0,
    getItem() { return this.raw; },
    setItem(_key, value) { this.raw = value; this.writes += 1; },
  };
}

test("the reference grouping fixture uses five file-order columns when none has priority", () => {
  const fixture = readFileSync(new URL("../fixtures/grouping.csv", import.meta.url), "utf8");
  const available = channels(...fixture.split(/\r?\n/)[0].split(",").slice(1));
  const storage = memoryStorage();
  assert.deepEqual(active(new ChannelSelection(storage), available), [
    "Motor Temp(°C)", "ESC Temp(°C)", "Cell(V)", "Pack(V)", "RX Current(A)",
  ]);
  assert.equal(storage.writes, 0);
});

test("exact preferred names take priority and only the remaining slots use file order", () => {
  const available = channels("First", "current(A)", "Altitude(m)", "Third", "Fourth", "Current(A)", "VFAS(V)");
  assert.deepEqual(active(new ChannelSelection(null), available), ["First", "current(A)", "Altitude(m)", "Current(A)", "VFAS(V)"]);
  const prioritized = channels("RSSI 900M(dB)", "VFR 2.4G(%)", "BEC voltage(V)", "RxBatt(V)", "Current(A)", "TRUE Current(A)", "VFAS(V)");
  assert.deepEqual(active(new ChannelSelection(null), prioritized), ["BEC voltage(V)", "RxBatt(V)", "Current(A)", "TRUE Current(A)", "VFAS(V)"]);
});

test("partial matches use only remembered labels and zero matches suggest without writing", () => {
  const storage = memoryStorage(JSON.stringify(["Remembered", "VFAS(V)"]));
  const selection = new ChannelSelection(storage);
  assert.deepEqual(active(selection, channels("Altitude(m)", "VFAS(V)", "Other")), ["VFAS(V)"]);
  assert.deepEqual(active(selection, channels("Altitude(m)", "Different")), ["Altitude(m)", "Different"]);
  assert.deepEqual(active(selection, channels("Remembered", "Altitude(m)", "VFAS(V)")), ["Remembered", "VFAS(V)"]);
  assert.equal(storage.writes, 0);
});

test("explicit choices carry across fresh sessions and may exceed the suggestion limit", () => {
  const storage = memoryStorage();
  const available = channels("One", "Two", "Three", "Four", "Five", "Six", "Seven");
  const first = new ChannelSelection(storage);
  first.remember(available, new Set([0, 1, 2, 3, 4, 6]));
  const reopened = new ChannelSelection(storage);
  assert.deepEqual(active(reopened, channels("Seven", "Six", "Five", "Four", "Three", "Two", "One")), ["Seven", "Five", "Four", "Three", "Two", "One"]);
  reopened.remember(available, new Set());
  assert.equal(storage.raw, "[]");
  assert.deepEqual(active(new ChannelSelection(storage), available), ["One", "Two", "Three", "Four", "Five"]);
});

test("invalid or unavailable storage does not interrupt opening and current-session selections", () => {
  const available = channels("First", "Second");
  for (const bad of ["{", "null", '"Second"', '[false,"Second"]']) {
    assert.deepEqual(active(new ChannelSelection(memoryStorage(bad)), available), ["First", "Second"]);
  }
  const blocked = {
    getItem() { throw Error("Storage unavailable"); },
    setItem() { throw Error("Storage unavailable"); },
  };
  const selection = new ChannelSelection(blocked);
  selection.remember(available, new Set([1]));
  assert.deepEqual(active(selection, available), ["Second"]);
});
