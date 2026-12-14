import assert from "node:assert/strict";
import test from "node:test";
import { availability } from "../test-results/js/models/availability-model.js";

const sa = { id: "switch:0", kind: "switch", name: "SA", positions: ["up", "middle", "down"] };
const sb = { ...sa, id: "switch:1", positions: ["up", "down"] }; // duplicate display name
const pot = { id: "analog:4", kind: "pot", name: "Pot1", positions: [] };
const stick = { id: "analog:0", kind: "stick", name: "Rudder", positions: [] };
const node = (id, kind, label = id) => ({ id, kind, label, setting: id + ".name" });
function model() {
  return {
    controlInventory: [sa, sb, pot, stick, { id: "gyro:1", kind: "gyro" }],
    physicalSources: {},
    telemetryCoverage: { state: "complete" },
    signalGraph: {
      nodes: [node("flight_modes[0]", "mode", "Cruise"), node("flight_modes[1]", "mode", "Landing"),
        node("mixes[0]", "mix"), node("mixes[1]", "mix"), node("channels[0]", "output"),
        ...[sa, sb, pot, stick].map(c => node(c.id, "control"))],
      links: [],
      coverage: { declaredMixes: 2, decodedMixes: 2, partialMixes: [] },
    },
    settings: [1, 3].map((stored, i) => ({ path: "mixes[" + i + "].flight_mode_mask", typed: { type: "integer", stored } })),
  };
}
function assign(doc, control, field, position = null, inverted = false) {
  doc.physicalSources[field] = { control, category: control.kind === "switch" ? position ? 10 : 9 : 8,
    position, inverted, unknownOptions: 0 };
  doc.signalGraph.links.push({ from: control.id, to: field.split(".")[0], field, status: "resolved", role: "value" });
}
const landing = "flight_modes[1]";

test("global inventory includes isolated controls, excludes implicit sticks and off-diagram operands", () => {
  const doc = model();
  doc.settings.push({ path: "mixes[0].name.preceding_bytes", typed: { type: "opaque" } });
  doc.signalGraph.links.push({ from: stick.id, to: "mixes[0]", field: "mixes[0].key", status: "resolved" });
  doc.physicalSources["timers[0].start"] = { control: pot, inverted: false };
  assert.deepEqual(availability(doc).global, [sa, sb]);
  assert.deepEqual(availability(doc, landing).inMode.map(row => row.control), [stick]);
});

test("partial positions use stock detents and inversion, proportional assignment consumes all", () => {
  const doc = model();
  assign(doc, sa, "mixes[0].active_condition", "up", true);
  assign(doc, sb, "mixes[1].active_condition", "down");
  assert.deepEqual(availability(doc).partial.map(row => row.potential), [["up"], ["up"]]);
  doc.physicalSources["mixes[0].active_condition"].inverted = false;
  assert.deepEqual(availability(doc).partial[0].potential, ["middle", "down"]);
  assign(doc, sa, "mixes[1].input");
  assert.deepEqual(availability(doc).partial.map(row => row.control), [sb]);
  assert.equal(availability(doc).assigned[0].uses.length, 2);
});

test("mode reuse requires every assignment excluded and another named mode included", () => {
  const doc = model();
  assign(doc, pot, "mixes[0].input");
  const result = availability(doc, landing);
  assert.deepEqual(result.inMode[0].otherModes, ["FM0 · Cruise"]);
  assert.equal(result.inMode[0].uses[0].field, "mixes[0].input");
  assert.ok(!result.global.includes(pot));
  assert.deepEqual(availability(doc, "flight_modes[0]").inMode, []);
  doc.signalGraph.nodes[0].setting = null;
  assert.deepEqual(availability(doc, landing).inMode, []);
  doc.signalGraph.nodes[0].setting = "flight_modes[0].name";
  assign(doc, pot, "mixes[1].input");
  assert.deepEqual(availability(doc, landing).inMode, []);
  doc.settings[1].typed = { type: "opaque" };
  assert.equal(availability(doc, landing).uncheckedMasks, true);
  assert.deepEqual(availability(doc, landing).inMode, []);
});

test("stops, incomplete mixes, unchecked scripts and unidentified inputs withhold positives", () => {
  for (const limit of [
    doc => doc.decodeStop = { path: "trainer", reason: "unknown" },
    doc => doc.signalGraph.coverage.partialMixes.push("mixes[1]"),
    doc => doc.signalGraph.coverage.decodedMixes--,
    doc => doc.settings.push({ path: "lua.tasks.count", typed: { type: "integer", stored: 1 } }),
    doc => doc.physicalSources["timers[0].reset"] = { control: null },
    doc => doc.signalGraph.links.push({ status: "unresolved", field: "mixes[1].input" }),
  ]) {
    const doc = model();
    assign(doc, sa, "mixes[0].active_condition", "up");
    limit(doc);
    const result = availability(doc, landing);
    assert.ok(result.limits.length);
    assert.deepEqual([...result.global, ...result.partial, ...result.inMode], []);
    assert.equal(result.uncertain[0].uses[0].field, "mixes[0].active_condition");
  }
});

test("known control with uncertain options only withholds its own positions and modes", () => {
  const doc = model();
  assign(doc, sa, "mixes[0].input", "middle");
  doc.physicalSources["mixes[0].input"].unknownOptions = 8;
  Object.assign(doc.physicalSources["mixes[0].input"], { member: 1, options: 8 });
  doc.signalGraph.links[0].status = "unresolved";
  const result = availability(doc, landing);
  assert.deepEqual(result.global, [sb, pot, stick]);
  assert.deepEqual([...result.partial, ...result.inMode], []);
  assert.match(result.uncertain[0].reason, /Unknown options/);
});
