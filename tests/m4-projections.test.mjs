import assert from "node:assert/strict";
import test from "node:test";
import { signalIndex, modeGraph } from "../test-results/js/models/signal-model.js";
import { resetOnlySensors, traceView } from "../test-results/js/models/trace.js";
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
  assert(!sensors.nodes.has("unused"));
  assert(traceView(index, { selected: "unused" }).nodes.has("unused"));
  for (const id of ["screen", "alert", "maybe"]) {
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

test("only resolved reset-only sensors fold, while individual resets remain traceable", () => {
  const doc = model();
  const { nodes, links } = doc.signalGraph;
  for (const id of ["a", "b", "unknown", "raw"]) {
    if (id !== "raw") nodes.push({ id, kind: "sensor", label: id });
    links.push({ from: "gate", to: id, role: "activation", field: id + ".reset_source",
      status: id === "unknown" ? "unresolved" : "resolved" });
  }
  // A terminal calculation still consumes its source even with no downstream readers.
  nodes.push({ id: "terminal", kind: "sensor", label: "Computed" });
  links.push({ from: "raw", to: "terminal", role: "value", status: "resolved", field: "terminal.source" });
  const index = signalIndex(doc.signalGraph);
  const view = traceView(index, { area: "sensors" });
  assert(!view.nodes.has("terminal"));
  assert(traceView(index, { selected: "raw" }).nodes.has("terminal"));
  assert.deepEqual(resetOnlySensors(index), new Set(["a", "b"]));
  for (const id of ["a", "b", "unknown", "raw"]) assert(view.nodes.has(id));
  assert.deepEqual(traceView(index, { selected: "a" }).nodes, new Set(["gate", "a"]));
});

test("only a proven lone default mode disappears from overviews, never from full traces", () => {
  const doc = model();
  const mode = "flight_modes[0]";
  const count = { path: "flight_modes.count", typed: { type: "integer", stored: 1 } };
  const gate = { path: mode + ".active_condition", typed: { type: "absent" } };
  doc.settings.push(count, gate);
  const edge = { from: mode, to: "warning", role: "activation", field: "warning.mode", status: "resolved" };
  doc.signalGraph.links.push(edge);
  const index = signalIndex(doc.signalGraph);
  for (const area of [undefined, "functions", "sensors"]) {
    const view = traceView(index, { area }, doc);
    assert(!view.nodes.has(mode) && !view.links.has(edge));
  }
  assert(traceView(index, { selected: "warning" }, doc).nodes.has(mode));
  count.typed.stored = 2;
  assert(traceView(index, {}, doc).nodes.has(mode));
  count.typed.stored = 1;
  gate.typed.type = "opaque";
  assert(traceView(index, {}, doc).nodes.has(mode));
});

test("a direct output curve survives mode filtering independently of its channel's mixes", () => {
  const doc = model();
  const channel = "channels[7]", curve = "curves[3]", mix = "mixes[0]";
  doc.signalGraph.nodes.push({ id: channel, kind: "output", label: "CH8" },
    { id: curve, kind: "curve", label: "CV4" }, { id: "flight_modes[1]", kind: "mode", label: "FM1" });
  const direct = { from: curve, to: channel, field: channel + ".curve", role: "modifier", status: "resolved" };
  const write = { from: mix, to: channel, field: mix + ".channels[1].index", role: "destination", status: "resolved" };
  doc.signalGraph.links.push(direct, write);
  for (const mode of [undefined, "flight_modes[0]", "flight_modes[1]"]) {
    const index = signalIndex(modeGraph(doc, mode));
    const view = traceView(index, {}, doc);
    assert(view.nodes.has(channel) && view.nodes.has(curve) && view.links.has(direct), mode ?? "All modes");
    assert.equal(view.links.has(write), mode !== "flight_modes[0]");
    for (const [selected, target] of [[channel, curve], [curve, channel]]) {
      assert(traceView(index, { selected, target }, doc).links.has(direct));
    }
  }
});
