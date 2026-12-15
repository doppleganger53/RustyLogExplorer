import assert from "node:assert/strict";
import test from "node:test";
import { signalIndex, signalTrace } from "../test-results/js/models/signal-model.js";
import { contextKey, mixStacks, traceView } from "../test-results/js/models/trace.js";

function synthetic() {
  const nodes = [], links = [];
  const node = (kind, ...ids) => ids.forEach(id => nodes.push({ id, kind, label: id, setting: null }));
  const link = (from, to, role = "value", status = "resolved") => {
    const edge = { from, to, role, field: to + ".field" + links.length, status };
    links.push(edge);
    return edge;
  };
  node("control", "stick", "switch", "isolated");
  node("logic", "A", "B");
  node("function", "sound", "timer");
  node("mix", "mixes[10]", "mixes[2]");
  node("output", "CH1", "CH2");
  node("curve", "direct", "shared", "mixOnly");
  link("switch", "A");
  link("A", "B");
  link("B", "A");
  link("B", "sound", "activation");
  link("B", "timer", "activation");
  const condition = link("B", "mixes[2]", "activation");
  link("stick", "mixes[2]");
  link("stick", "mixes[10]");
  link("mixes[10]", "CH1", "destination");
  link("mixes[2]", "CH1", "destination");
  link("mixes[2]", "CH2", "destination");
  link("direct", "CH1", "modifier");
  link("shared", "CH2", "modifier");
  link("shared", "mixes[2]", "modifier");
  const first = link("mixOnly", "mixes[2]", "modifier");
  const second = link("mixOnly", "mixes[2]", "modifier");
  return { index: signalIndex({ nodes, links }), condition, first, second };
}

const state = (selected, extra = {}) => ({ selected, expanded: new Set(), ...extra });

test("Control excludes isolated objects and keeps direct output curves, full traces retain every preview edge", () => {
  const { index, first, second } = synthetic();
  const whole = traceView(index, state());
  assert.ok(!whole.nodes.has("isolated") && whole.nodes.has("direct") && whole.nodes.has("shared"));
  assert.ok(!whole.nodes.has("mixOnly") && !whole.links.has(first) && !whole.links.has(second));
  for (const id of whole.nodes) {
    const view = traceView(index, state(id));
    const hover = signalTrace(index, id);
    assert.deepEqual(view.nodes, hover.nodes);
    for (const edge of hover.links) assert.ok(view.links.has(edge));
  }
  const full = traceView(index, state("CH1"));
  assert.ok(full.links.has(first) && full.links.has(second));
  assert.deepEqual(mixStacks(index, full.links).get("CH1").map(e => e.from), ["mixes[2]", "mixes[10]"]);
});

test("Direct connections expand one step at a time with no sibling destinations", () => {
  const { index, condition } = synthetic();
  const current = state("CH1", { direct: true });
  const direct = traceView(index, current);
  assert.ok(direct.more.has("mixes[2]") && !direct.nodes.has("B"));
  current.expanded.add("mixes[2]");
  const next = traceView(index, current);
  assert.ok(next.links.has(condition) && next.more.has("B"));
  assert.ok(!next.nodes.has("A") && !next.nodes.has("CH2"));
});

test("Special functions collect shared cyclic ancestors without other users", () => {
  const { index } = synthetic();
  const actions = traceView(index, state(undefined, { area: "functions" }));
  assert.deepEqual(actions.nodes, new Set(["A", "B", "switch", "sound", "timer"]));
  assert.equal(actions.links.size, 5);
});

test("Endpoint paths retain both mix routes, expanding an off-path condition adds only its inputs", () => {
  const { index, condition, first, second } = synthetic();
  for (const [start, target] of [["CH1", "stick"], ["stick", "CH1"]]) {
    const current = state(start, { target });
    const path = traceView(index, current);
    assert.deepEqual(path.nodes, new Set(["CH1", "stick", "mixes[2]", "mixes[10]"]));
    assert.equal(path.links.size, 4);
    for (const edge of [condition, first, second]) assert.ok(path.context.includes(edge));
    current.expanded.add(contextKey(condition));
    const expanded = traceView(index, current);
    assert.deepEqual(expanded.nodes, new Set([...path.nodes, "switch", "A", "B"]));
    current.expanded.add(contextKey(first));
    const withCurve = traceView(index, current);
    assert.ok(withCurve.links.has(first) && !withCurve.links.has(second));
  }
});

test("A stale endpoint cannot fall back to the whole graph", () => {
  const { index } = synthetic();
  for (const current of [state("removed"), state("stick", { target: "removed" })]) {
    const view = traceView(index, current);
    assert.equal(view.nodes.size + view.links.size, 0);
  }
});

test("Unresolved context stays visible but cannot establish a verified route", () => {
  const { index, condition } = synthetic();
  condition.status = "unresolved";
  const path = traceView(index, state("switch", { target: "CH1" }));
  assert.equal(path.links.size, 0);
  const focused = traceView(index, state("stick", { target: "CH1" }));
  assert.ok(focused.context.includes(condition));
  assert.ok(traceView(index, state("CH1")).links.has(condition));
});

test("Control omits special functions and their private targets without deleting traced uses", () => {
  const { index } = synthetic();
  const whole = traceView(index, state());
  assert(!whole.nodes.has("sound") && !whole.nodes.has("timer"));
  assert(![...whole.links].some(l => l.to === "sound" || l.to === "timer"));
  assert(whole.nodes.has("B") && whole.nodes.has("mixes[2]"));
  const p = traceView(index, state("switch"));
  assert(p.nodes.has("sound") && p.nodes.has("timer"));
  assert.equal(traceView(index, state("switch", {target:"sound"})).links.size > 0, true);
  const reset = { id:"reset",kind:"function",label:"Reset" };
  const target = { id:"all",kind:"source",label:"All timers" };
  const separate = signalIndex({ nodes:[reset,target], links:[
    { from:"reset",to:"all",role:"destination",field:"functions[0].target",status:"resolved" },
  ] });
  assert.equal(traceView(separate,state()).nodes.size,0);
  assert(traceView(separate,state("reset")).nodes.has("all"));
});
