import assert from "node:assert/strict";
import test from "node:test";
import { isEdge } from "../test-results/js/models/signal-model.js";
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

const configPath = "model.function_switches.config";
const fs = Array.from({ length: 6 }, (_, i) => ({
  id: "fs:" + i, kind: "function_switch", name: "FS" + (i + 1), positions: [],
}));
function functionSwitches(config) {
  const doc = model();
  doc.controlInventory.push(...fs);
  doc.signalGraph.nodes.push(...fs.map(c => node(c.id, "control")));
  if (config !== undefined) doc.settings.push({ path: configPath, typed: { type: "enum", stored: { raw: config } } });
  assign(doc, fs[0], "mixes[0].active_condition");
  doc.physicalSources["mixes[0].active_condition"].category = 12;
  return doc;
}

test("grouped and unknown function switches keep possible interactions separate from saved uses", () => {
  for (const config of [0, 1, 2, 5, undefined]) {
    const doc = functionSwitches(config);
    const result = availability(doc, landing);
    assert.deepEqual(result.global, [sa, sb, pot, stick]);
    assert.deepEqual(result.inMode.map(r => r.control), [fs[0]]);
    assert.deepEqual(result.uncertain.map(r => r.control), fs.slice(1));
    for (const row of result.uncertain) {
      assert.deepEqual(row.uses, []);
      assert.match(row.reason, config === 2 ? /unverified membership/ : config === 0 || config === 1 ? /can clear/ : /unknown/);
      assert.deepEqual(row.related.map(r => r.field),
        [...(config === undefined ? [] : [configPath]), "mixes[0].active_condition"]);
    }
    assert.equal(doc.signalGraph.links.length, 1);
    assign(doc, fs[5], "mixes[1].active_condition");
    doc.physicalSources["mixes[1].active_condition"].category = 12;
    assert.deepEqual(availability(doc, landing).inMode, []);
    doc.decodeStop = { path: "lua", reason: "unknown" };
    assert.deepEqual(availability(doc).candidates, [sa, sb, pot, stick]);
  }
});

test("independent function switches allow global and mode-specific reuse", () => {
  for (const config of [3, 4]) {
    const doc = functionSwitches(config);
    const result = availability(doc, landing);
    assert.deepEqual(result.global, [sa, sb, pot, stick, ...fs.slice(1)]);
    assert.deepEqual(result.inMode.map(r => r.control), [fs[0]]);
    assert.deepEqual(result.uncertain, []);
  }
});

test("global inventory includes isolated controls, excludes implicit sticks and off-diagram operands", () => {
  const doc = model();
  doc.settings.push({ path: "mixes[0].name.preceding_bytes", typed: { type: "opaque" } });
  doc.signalGraph.links.push({ from: stick.id, to: "mixes[0]", field: "mixes[0].key", status: "resolved" });
  doc.physicalSources["timers[0].start"] = { control: pot, inverted: false };
  assert.deepEqual(availability(doc).global, [sa, sb]);
  assert.deepEqual(availability(doc, landing).inMode.map(row => row.control), [stick]);
});

test("a position that clears a throttle override is not offered for reuse", () => {
  for (const name of ["cut", "hold"]) {
    const doc = model();
    assign(doc, sa, "mixes[0]." + name + ".active_condition", "down", true);
    const result = availability(doc);
    assert.equal(result.partial.length, 0);
    assert.deepEqual(result.assigned.map(row => row.control), [sa]);
  }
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
  doc.physicalSources["mixes[0].input"].unknownOptions = 4;
  Object.assign(doc.physicalSources["mixes[0].input"], { member: 1, options: 4 });
  doc.signalGraph.links[0].status = "unresolved";
  const result = availability(doc, landing);
  assert.deepEqual(result.global, [sb, pot, stick]);
  assert.deepEqual([...result.partial, ...result.inMode], []);
  assert.match(result.uncertain[0].reason, /Unknown options/);
});

test("Write logs flags reserve whole input classes with jumps and uncertain function switches", () => {
  const doc = model();
  const slider = { id: "analog:8", kind: "slider", name: "Slider left", positions: [] };
  const fs = { id: "fs:0", kind: "function_switch", name: "FS1", positions: [] };
  doc.controlInventory.push(slider, fs);
  assign(doc, sa, "mixes[0].active_condition", "up");
  const flag = (name, raw) => {
    const stored = { raw };
    doc.settings.push({ path: "functions[0]." + name, typed: { type: "enum", stored } });
    return stored;
  };
  flag("key", 6);
  const enabled = flag("enabled", 1);
  const switches = flag("write_switches", 1);
  const analogs = flag("write_sticks_and_pots", 1);
  const result = availability(doc, landing);
  assert.deepEqual([...result.global, ...result.partial, ...result.inMode], []);
  assert.deepEqual(result.assigned.map(r => r.control), [sa, sb, pot, stick, slider]);
  assert.equal(result.assigned[0].uses[1].field, "functions[0].write_switches");
  assert.equal(result.assigned.at(-1).uses[0].field, "functions[0].write_sticks_and_pots");
  assert.equal(result.uncertain[0].control, fs);
  analogs.raw = 0;
  assert.deepEqual(availability(doc).global, [pot, stick, slider]);
  switches.raw = 0;
  assert.deepEqual(availability(doc).global, [sb, pot, stick, slider, fs]);
  analogs.raw = 1;
  enabled.raw = 0;
  assert.deepEqual(availability(doc).global, [sb, pot, stick, slider, fs]);
  enabled.raw = 2;
  assert.deepEqual(availability(doc).uncertain.map(r => r.control), [pot, stick, slider]);
});

test("Edge assignments reserve the switch without implying a spare level", () => {
  for (const options of [8, 9]) {
    const doc = model();
    assign(doc, sa, "mixes[0].active_condition", "middle", options === 9);
    const source = doc.physicalSources["mixes[0].active_condition"];
    source.options = options;
    assert.equal(isEdge(source), true);
    assert.equal(isEdge({ category: 15, options }), true);
    const result = availability(doc);
    assert.deepEqual(result.partial, []);
    assert.deepEqual(result.assigned[0].potential, []);
  }
});

test("direct mode condition cannot establish reuse with an unread mix mask", () => {
  const doc = model();
  assign(doc, pot, "mixes[0].input");
  doc.settings[0].typed = { type: "opaque" };
  const field = "mixes[0].active_condition";
  doc.settings.push({ path: field, typed: { type: "source", stored: { category: 24, member: 0, options: 0 } } });
  doc.signalGraph.links.push({ field, role: "activation", status: "resolved", from: "flight_modes[0]", to: "mixes[0]" });
  assert.deepEqual(availability(doc, landing).inMode, []);
});

test("logging an input class in one mode preserves global use and allows other-mode inspection", () => {
  const doc = model();
  doc.signalGraph.nodes.push(node("functions[0]", "function"));
  for (const [key, raw] of [["key", 6],["enabled",1],["write_switches",1],["write_sticks_and_pots",0]]) {
    doc.settings.push({path:"functions[0]." + key,typed:{type:"enum",stored:{raw}}});
  }
  const field = "functions[0].active_condition";
  doc.settings.push({path:field,typed:{type:"source",stored:{category:24,member:0,options:0}}});
  doc.signalGraph.links.push({from:"flight_modes[0]",to:"functions[0]",field,status:"resolved",role:"activation"});
  const result = availability(doc,landing);
  assert.deepEqual(result.global,[pot,stick]);
  assert.deepEqual(result.inMode.map(row => row.control),[sa,sb]);
  assert.deepEqual(result.inMode[0].otherModes,["FM0 · Cruise"]);
});

test("unused controls remain grouped for review when assignments may be hidden", () => {
  const doc = model();
  assign(doc, sa, "mixes[0].active_condition", "middle");
  doc.settings.push({ path:"screens[2].widgets[0].key", typed:{type:"text", stored:"User widget"} });
  const partial = availability(doc);
  assert.deepEqual(partial.candidates, [sb, pot, stick]);
  assert.deepEqual(partial.global, []);
  assert.deepEqual(partial.uncertain.map(row => row.control), [sa]);
  assert.match(partial.limits[0], /Screen 3, widget 1/);
  doc.settings.pop();
  const complete = availability(doc);
  assert.deepEqual(complete.global, [sb, pot, stick]);
  assert.deepEqual(complete.candidates, []);
  assert.deepEqual(complete.partial.map(row => row.control), [sa]);
});
