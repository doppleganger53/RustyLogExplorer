import test from "node:test";
import assert from "node:assert/strict";
import { diagnostics } from "../test-results/js/models/diagnostics-model.js";
import { assignmentRole, modeGraph, signalLabel } from "../test-results/js/models/signal-model.js";

function fixture() {
  const nodes = [], links = [], settings = [];
  const doc = { settings, unused: [], coverageNotes: [], physicalSources: {}, telemetryCoverage: { state: "complete" },
    graph: { edges: [] }, signalGraph: { nodes, links,
      coverage: { declaredMixes: 0, decodedMixes: 0, partialMixes: [], stop: null } } };
  function field(path, stored, type = "integer") {
    const typed = { type, stored };
    const existing = settings.find(f => f.path === path);
    if (existing) existing.typed = typed;
    else settings.push({ path, typed, value: JSON.stringify(stored) });
  }
  function node(kind, id) {
    const setting = id + ".key";
    field(setting, { raw: 1 }, "enum");
    nodes.push({ id, kind, setting, label: id });
  }
  function link(from, to, role = "value", field = to + ".input") {
    links.push({ from, to, role, field, status: "resolved" });
  }
  return { doc, node, link, field, findings: () => diagnostics(doc).findings };
}

test("only a verified coupling with explicitly unset activation is marked inactive", () => {
  const { doc, node, field, link, findings } = fixture();
  const id = "mixes[0]";
  node("mix", id);
  node("control", "stick");
  field(id + ".key", { raw: 17 }, "enum");
  field(id + ".active_condition", null, "absent");
  assert.deepEqual(findings(), []);
  link("stick", id, "value", id + ".key");
  assert.equal(findings()[0].kind, "disabled");
  assert.equal(modeGraph(doc).links[0].disabled, true);
  node("mode", "flight_modes[0]");
  assert(!modeGraph(doc, "flight_modes[0]").nodes.some(n => n.id === id));
  field(id + ".active_condition", null, "opaque");
  assert.deepEqual(findings(), []);
  field(id + ".active_condition", null, "absent");
  field(id + ".key", { raw: 4 }, "enum");
  assert.deepEqual(findings(), []);
});

test("a direct mode contradiction explains the mask, activation and affected chain", () => {
  const { doc, node, field, link, findings } = fixture();
  const id = "mixes[0]", gate = id + ".active_condition", mask = id + ".flight_mode_mask";
  const source = { category: 24, member: 0, options: 0 };
  node("logic", "L"); node("mix", id); node("output", "CH1");
  node("mode", "flight_modes[0]"); node("mode", "flight_modes[1]");
  link("L", id); link(id, "CH1", "destination", id + ".channels[0].index");
  link("flight_modes[0]", id, "activation", gate);
  field("flight_modes.count", 2);
  field(mask, 2);
  field(gate, source, "source");
  const result = findings();
  assert.deepEqual(result.map(f => [f.kind, f.confirmed]), [["mode", true], ["chain", true]]);
  for (const finding of result) {
    for (const path of [gate, mask, "flight_modes.count"]) assert(finding.fields.includes(path));
  }
  assert.equal(result[0].links[0].field, gate);
  source.options = 1;
  assert.deepEqual(findings(), []);
  source.options = 0;
  field("flight_modes.count", null, "opaque");
  assert.deepEqual(findings(), []);
  field("flight_modes.count", 2);
  doc.signalGraph.links.pop();
  assert.deepEqual(findings(), []);
});

test("only fully decoded unassigned channels orphan a mix input, and shared effects preserve it", () => {
  const { doc, node, field, link, findings } = fixture();
  const id = "mixes[0]", count = id + ".channels.count";
  const a = id + ".channels[0].index", b = id + ".channels[1].index";
  const coverage = doc.signalGraph.coverage;
  coverage.declaredMixes = coverage.decodedMixes = 1;
  node("logic", "L"); node("mix", id); link("L", id);
  field(id + ".input", { category: 13, member: 0, options: 0 }, "source");
  assert.deepEqual(findings(), []);
  field(count, 1);
  assert.deepEqual(findings(), []);
  field(a, 0);
  const [chain] = findings();
  assert.equal(chain.kind, "chain");
  assert.equal(chain.confirmed, true);
  assert.match(chain.reason, /no assigned output channel/);
  for (const path of [count, a, id + ".input"]) assert(chain.fields.includes(path));
  field(count, 2);
  assert.deepEqual(findings(), []);
  field(b, null, "opaque");
  assert.deepEqual(findings(), []);
  field(b, 1);
  assert.deepEqual(findings(), []);
  field(b, 0);
  assert(findings()[0].fields.includes(b));
  coverage.partialMixes.push(id);
  assert.deepEqual(findings(), []);
  coverage.partialMixes.pop();
  coverage.declaredMixes = 2;
  assert.equal(findings()[0].confirmed, false);
  coverage.declaredMixes = 1;
  node("timer", "T"); link(id, "T");
  assert.deepEqual(findings(), []);
  doc.signalGraph.links.pop();
  link("L", "T");
  assert.deepEqual(findings(), []);
});

test("different uses of a single switch and repeated actions have distinct captions", () => {
  const caption = field => assignmentRole({ role: "activation", field: "mixes[2]." + field });
  assert.equal(caption("curve.rates[0].condition"), "Curve rate 1");
  assert.equal(caption("rates[0].condition"), "Weight rate 1");
  assert.equal(caption("cut.active_condition"), "Throttle cut");
  assert.equal(caption("hold.active_condition"), "Throttle hold");
  assert.equal(signalLabel({ id: "functions[2]", kind: "function", label: "Play text" }), "#3 · Play text");
});

test("whole chains and cycles lose unused status when any branch reaches an effect", () => {
  const { node, link, field, findings } = fixture();
  node("logic", "L"); node("variable", "V"); node("curve", "C");
  link("C", "V", "modifier"); link("V", "L");
  assert.equal(findings()[0].kind, "chain");
  link("L", "V", "activation");
  assert.equal(findings()[0].kind, "cycle");
  assert.equal(findings()[0].links.length, 3);
  node("function", "audio");
  link("L", "audio", "activation");
  field("audio.enabled", { raw: 0 }, "enum");
  assert.deepEqual(findings().map(f => f.kind), ["disabled", "cycle"]);
  field("audio.enabled", { raw: 1 }, "enum");
  assert.deepEqual(findings(), []);
  field("audio.enabled", { raw: 0 }, "enum");
  node("timer", "T"); link("L", "T");
  assert.deepEqual(findings().map(f => f.kind), ["disabled"]);
});

test("isolated records require full evidence, including stored uses and external code", () => {
  const { node, link, doc, findings } = fixture();
  node("curve", "C");
  assert.equal(findings()[0].confirmed, false);
  doc.unused.push("C");
  assert.equal(findings()[0].confirmed, true);
  doc.coverageNotes.push("Unknown external Lua code");
  assert.equal(findings()[0].confirmed, false);
  doc.coverageNotes = [];
  doc.graph.edges.push({ from: "unknown", to: "C", field: "other", status: "resolved" });
  assert.equal(findings()[0].confirmed, false);
  doc.graph.edges = [];
  doc.signalGraph.coverage.declaredMixes = null;
  assert.equal(findings()[0].confirmed, false);
  node("sensor", "sensor"); link("C", "sensor", "modifier");
  assert.deepEqual(findings(), []);
});

test("only verified simultaneous AND positions conflict", () => {
  const { doc, node, link, field, findings } = fixture();
  node("logic", "L"); node("control", "S"); node("timer", "T"); link("L", "T");
  field("L.key", { raw: 10 }, "enum");
  for (const [i, position] of ["up", "down"].entries()) {
    const path = "L.values[" + i + "]";
    doc.physicalSources[path] = { position, inverted: false, unknownOptions: 0,
      control: { kind: "switch", positions: ["up", "middle", "down"], name: "SA", id: "S" } };
    link("S", "L", "value", path);
    field(path, { category: 10, member: i * 2, options: 0 }, "source");
  }
  assert.equal(findings()[0].kind, "conflict");
  assert.ok(findings()[0].fields.includes("L.values[1]"));
  const second = doc.physicalSources["L.values[1]"];
  second.inverted = true;
  assert.deepEqual(findings(), []);
  second.inverted = false;
  second.unknownOptions = 4;
  assert.deepEqual(findings(), []);
  second.unknownOptions = 0;
  field("L.key", { raw: 11 }, "enum");
  assert.deepEqual(findings(), []);
});

const first = "mixes[2]", last = "mixes[10]";
function stack() {
  const f = fixture();
  const { node, field, link, doc } = f;
  const coverage = doc.signalGraph.coverage;
  coverage.declaredMixes = coverage.decodedMixes = 2;
  node("output", "CH1"); node("control", "stick"); node("variable", "V");
  field("flight_modes.count", 2);
  for (const id of [last, first]) {
    node("mix", id);
    field(id + ".flight_mode_mask", 3);
    field(id + ".operation", { raw: id === last ? 2 : 0 }, "enum");
    field(id + ".active_condition", { category: 1, member: 0, options: 0 }, "source");
    field(id + ".channels[0].index", 1);
    link(id, "CH1", "destination", id + ".channels[0].index");
  }
  link("stick", last); link("V", first);
  return f;
}

test("numeric order, conditional overrides and partial or unread mode masks", () => {
  const { field, findings, link } = stack();
  assert.deepEqual(findings().map(f => [f.kind, f.confirmed]), [["override", true], ["chain", true]]);
  field(last + ".flight_mode_mask", 1);
  assert.deepEqual(findings(), []);
  field(first + ".flight_mode_mask", 1);
  assert.equal(findings()[0].confirmed, true);
  field(last + ".flight_mode_mask", null, "opaque");
  assert.equal(findings()[0].confirmed, false);
  field(last + ".flight_mode_mask", 3);
  field(last + ".active_condition", { category: 10, member: 0, options: 0 }, "source");
  link("stick", last, "activation", last + ".active_condition");
  assert.deepEqual(findings(), []);
  field(first + ".flight_mode_mask", 0);
  assert.deepEqual(findings().map(f => f.kind), ["mode", "chain"]);
});

test("other destinations, conditional modifiers and feedback", () => {
  const { node, link, findings, doc } = stack();
  node("output", "CH2"); link(first, "CH2", "destination", first + ".channels[1].index");
  link("V", last, "activation", last + ".actions[0].active_condition");
  assert.deepEqual(findings().map(f => f.kind), ["override"]);
  link("CH1", last, "modifier");
  assert.equal(findings()[0].confirmed, false);
  doc.signalGraph.links.pop();
  doc.signalGraph.links = doc.signalGraph.links.filter(l => l.field !== last + ".input");
  assert.equal(findings()[0].confirmed, false);
});

test("enabled class-wide logging preserves logical switches even without per-slot references", () => {
  const { node, field, doc, findings } = fixture();
  node("logic", "L"); node("function", "log");
  doc.unused.push("L");
  field("log.enabled", { raw: 1 }, "enum");
  field("log.key", { raw: 6 }, "enum");
  field("log.write_logic_switches", { raw: 1 }, "enum");
  assert.deepEqual(findings(), []);
  field("log.enabled", { raw: 0 }, "enum");
  assert.deepEqual(findings().map(f => f.kind), ["disabled", "unused"]);
});

test("unrepresented reads and missing inputs cannot prove replacement", () => {
  const { doc, findings } = stack();
  doc.graph.edges.push({ from: "elsewhere", to: "CH1", field: "other", status: "resolved" });
  assert.equal(findings()[0].confirmed, false);
  doc.graph.edges = [];
  doc.signalGraph.links.find(l => l.from === "stick").status = "missing";
  assert.equal(findings()[0].confirmed, false);
});

test("an enabled effect with an Always off gate cannot keep an unused branch live", () => {
  const { node, field, link, findings } = fixture();
  node("logic", "L"); node("function", "audio");
  field("audio.enabled", { raw: 1 }, "enum");
  field("audio.active_condition", { category: 1, member: 0, options: 1 }, "source");
  link("L", "audio", "value", "audio.source");
  assert.deepEqual(findings().map(f => f.kind), ["disabled", "chain"]);
  field("audio.active_condition", { category: 1, member: 0, options: 0 }, "source");
  assert.deepEqual(findings(), []);
});

test("a variable read only by an Always off weight action has no effective path", () => {
  const { node, link, field, findings } = fixture();
  const id = "mixes[0]", gate = id + ".actions[0].active_condition";
  node("variable","V"); node("mix", id); node("output","O");
  field(gate, { category:1,member:0,options:1 }, "source");
  link("V", id, "modifier", id + ".actions[0].weight");
  link(id,"O","destination",id+".channels[0].index");
  const result = findings().find(f => f.kind === "chain");
  assert(result?.ids.includes("V") && result.fields.includes(gate));
  field(gate, { category:1,member:0,options:0 }, "source");
  assert.deepEqual(findings(), []);
});
