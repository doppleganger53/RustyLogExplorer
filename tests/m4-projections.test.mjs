import assert from "node:assert/strict";
import test from "node:test";
import { signalIndex, modeGraph } from "../test-results/js/models/signal-model.js";
import { traceView } from "../test-results/js/models/trace.js";
import { objectType } from "../test-results/js/models/object-icons.js";

function model() {
  const kinds = {
    raw: "sensor", calculated: "sensor", unused: "sensor", warning: "logic", gate: "control",
    alert: "function", announcement: "function", screen: "widget", maybe: "timer", unrelated: "widget",
    "mixes[0]": "mix", "mixes[1]": "mix", channel: "output", "flight_modes[0]": "mode",
  };
  const nodes = Object.entries(kinds).map(([id, kind]) => ({ id, kind, label: "Same name", setting: id }));
  const links = [];
  function link(from, to, role = "value", status = "resolved") {
    links.push({ from, to, role, status, field: to + "." + links.length });
  }
  link("raw", "calculated");
  link("gate", "raw", "activation");
  link("calculated", "warning");
  link("warning", "alert", "activation");
  link("gate", "announcement", "activation");
  link("calculated", "screen");
  link("raw", "maybe", "value", "unresolved");
  link("maybe", "unrelated");
  link("warning", "mixes[0]", "modifier");
  link("gate", "mixes[0]", "activation");
  link("mixes[0]", "channel", "destination");
  link("mixes[1]", "channel", "destination");
  link("channel", "mixes[0]");
  return {
    settings: [{ path: "mixes[0].flight_mode_mask", typed: { type: "integer", stored: 2 } }],
    controlInventory: [{ id: "gate", kind: "function_switch" }],
    signalGraph: { nodes, links },
  };
}

test("projections share nodes and preserve feedback without inheriting sibling uses", () => {
  const doc = model();
  const original = structuredClone(doc);
  const index = signalIndex(modeGraph(doc));
  const control = traceView(index, {});
  const sensors = traceView(index, { area: "sensors" });
  const actions = traceView(index, { area: "functions" });
  for (const id of ["raw", "calculated", "warning", "gate"]) {
    for (const view of [control, sensors, actions]) assert(view.nodes.has(id));
  }
  for (const id of ["unused", "screen", "alert", "maybe"]) {
    assert(sensors.nodes.has(id));
    assert(!control.nodes.has(id));
  }
  assert(sensors.nodes.has("channel") && !sensors.nodes.has("mixes[1]"));
  assert([...sensors.links].some(l => l.status === "unresolved"));
  assert(!sensors.nodes.has("unrelated"));
  assert(actions.nodes.has("announcement"));
  for (const view of [sensors, control]) {
    assert(!view.nodes.has("announcement"));
    assert([...view.links].some(l => l.from === "channel"));
  }
  assert(traceView(index, { selected: "gate" }).nodes.has("announcement"));
  assert.deepEqual(doc, original);
});

test("mode filtering drops the excluded write in both projections without changing All modes", () => {
  const doc = model();
  for (const area of [undefined, "sensors"]) {
    const view = mode => traceView(signalIndex(modeGraph(doc, mode)), { area });
    assert(!view("flight_modes[0]").nodes.has("mixes[0]"));
    assert(view().nodes.has("mixes[0]"));
  }
});

test("category icons use control identity, source category and value links, ignoring reset links and names", () => {
  const doc = model();
  const icon = id => objectType(doc, doc.signalGraph.nodes.find(n => n.id === id));
  assert.equal(icon("raw"), "sensor");
  assert.equal(icon("calculated"), "calculated");
  assert.equal(icon("gate"), "button");
  assert.equal(icon("alert"), "action");
  assert.equal(icon("channel"), "channel");
  assert.equal(objectType(doc, { kind: "source", id: "source:1381:1b:0002" }), "special");
  assert.equal(objectType(doc, { kind: "source", id: "source:1381:1a:0001" }), "system");
});
