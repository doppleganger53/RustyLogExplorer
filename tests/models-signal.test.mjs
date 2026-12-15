import assert from "node:assert/strict";
import test from "node:test";
import {
  inversion, physicalLabel, physicalUncertainty, signalCoverage, signalIndex, signalTrace, switchCaption,
} from "../test-results/js/models/signal-model.js";

const node = (id, kind, label = id) => ({ id, kind, label, setting: null });
const link = (from, to, role, field, status = "resolved") => ({ from, to, role, field, status });
const mixCount = { declaredMixes: 3, decodedMixes: 3, partialMixes: [], stop: null };
const graph = {
  nodes: [
    node("aileron", "control"), node("sa", "control"), node("pot", "control"),
    node("mixed", "mix"), node("monitor", "mix"), node("additional", "mix"),
    node("ch1", "output"), node("ch2", "output"),
  ],
  links: [
    link("aileron", "mixed", "value", "mixes[0].input"),
    link("sa", "mixed", "activation", "mixes[0].active_condition"),
    link("mixed", "ch1", "destination", "mixes[0].channels[0].index"),
    link("aileron", "monitor", "value", "mixes[1].input"),
    link("monitor", "ch2", "destination", "mixes[1].channels[0].index"),
    link("pot", "additional", "value", "mixes[2].input"),
    link("additional", "ch1", "destination", "mixes[2].channels[0].index"),
  ],
  coverage: mixCount,
};
const paths = trace => [...trace.links].map(edge => edge.field).sort();

test("a shared input traces both destinations and includes activation without taking unrelated paths", () => {
  const trace = signalTrace(signalIndex(graph), "aileron");
  assert.deepEqual(new Set(trace.nodes), new Set(["aileron", "sa", "mixed", "monitor", "ch1", "ch2"]));
  assert.deepEqual(paths(trace), graph.links.slice(0, 5).map(edge => edge.field).sort());
});

test("a focused branch follows the chosen input and retains the condition and exact setting", () => {
  const trace = signalTrace(signalIndex(graph), "aileron", "ch1");
  assert.deepEqual(new Set(trace.nodes), new Set(["aileron", "sa", "mixed", "ch1"]));
  assert.deepEqual(paths(trace), [
    "mixes[0].active_condition", "mixes[0].channels[0].index", "mixes[0].input",
  ]);
});

test("an output trace includes every writer and excludes unrelated destinations", () => {
  const trace = signalTrace(signalIndex(graph), "ch1");
  assert.deepEqual(new Set(trace.nodes), new Set(["ch1", "mixed", "additional", "aileron", "sa", "pot"]));
  assert.deepEqual([...trace.links].filter(edge => edge.role === "destination").map(edge => edge.from), ["mixed", "additional"]);
  assert.equal([...trace.links].find(edge => edge.role === "activation").field, "mixes[0].active_condition");
  assert(!paths(trace).includes("mixes[1].channels[0].index"));
});

test("a processing selection follows the mix's inputs and outputs without including siblings", () => {
  const trace = signalTrace(signalIndex(graph), "mixed");
  assert.deepEqual(trace.nodes, new Set(["aileron", "sa", "mixed", "ch1"]));
  assert.deepEqual(paths(trace), graph.links.slice(0, 3).map(edge => edge.field).sort());
});

test("repeated mix names retain distinct visible identities", () => {
  const { labels } = signalIndex({ ...graph, nodes: [
    node("mixes[0]", "mix", "Free mix"), node("mixes[9]", "mix", "Free mix"),
    node("mixes[1]", "mix", "Monitor"),
  ] });
  assert.deepEqual([...labels.values()], ["Free mix · Mix 1", "Free mix · Mix 10", "Monitor"]);
});

test("cycles stop after visiting each link and preserve unresolved links", () => {
  const feedback = link("ch1", "mixed", "value", "feedback", "unresolved");
  const trace = signalTrace(signalIndex({ ...graph, links: [...graph.links, feedback] }), "ch1");
  assert(trace.links.has(feedback));
  assert.equal(trace.links.size, 6);
});

test("coverage distinguishes an unread count, a known zero, and partly represented records", () => {
  const coverage = (values, links = []) => signalCoverage({ ...graph, links, coverage: { ...mixCount, ...values } });
  assert.deepEqual(coverage({ declaredMixes: 0, decodedMixes: 0 }),
    { label: "No saved mixes", details: [], incomplete: false });
  assert.deepEqual(coverage({ declaredMixes: null, decodedMixes: 0,
    stop: { path: "channels[0]", reason: "Unsupported", offset: 99 } }), {
    label: "Mix records unread", details: ["Decoder stopped at channels[0] · Unsupported · byte 99"], incomplete: true,
  });
  const partial = coverage({ decodedMixes: 2, partialMixes: ["mixed"] }, [
    { status: "unresolved" }, { status: "missing" },
  ]);
  assert.match(partial.label, /2 of 3 mix records decoded · 1 mix needs review · 1 unresolved link · 1 missing target/);
  assert.match(partial.details[0], /mixed/);
});

test("only verified Boolean uses show inverted throttle events and sensor activity", () => {
  const path = "logic_switches[0].values[1]";
  const edge = link("source", "logic_switches[0]", "value", path);
  const active = new Map([[path, { typed: { type: "source", stored: { category: 23, member: 1, options: 0 } } }]]);
  assert.equal(inversion(edge, active), "Telemetry active");
  assert.equal(inversion({ ...edge, status: "missing" }, active), undefined);
  for (const [category, text] of [[27, "Inverted"], [23, "Telemetry active · Inverted"]]) {
    const fields = new Map([[path, { typed: { type: "source", stored: { category, member: 1, options: 1 } } }]]);
    assert.equal(inversion(edge, fields), text);
    for (const status of ["missing", "unresolved"]) {
      assert.equal(inversion({ ...edge, status }, fields), undefined);
    }
  }
  const numeric = new Map([[path, { typed: { type: "source", stored: { category: 22, member: 1, options: 1 } } }]]);
  assert.equal(inversion(edge, numeric), undefined);
});

test("saved physical positions and inversion are separate from uncertainty and raw options", () => {
  const source = {
    control: { name: "SA" }, position: "middle", inverted: true, unknownOptions: 64,
    uncertainty: "radio_configuration", category: 10, member: 1, options: 65,
  };
  assert.equal(physicalLabel(source), "SA middle · inverted");
  assert.equal(physicalUncertainty(source), "Requires the radio configuration · Unknown options 0x40 · Raw source 0x0A / 0x0001 / 0x41");
  assert.equal(physicalLabel({ ...source, control: null }), undefined);
  const sg = { ...source, control: { name: "SG", id: "control:1381:switch:6" }, member: 19, options: 0,
    unknownOptions: 0, inverted: false };
  assert.match(physicalUncertainty(sg), /Verify SG is set to 3-POS/);
  assert.equal(physicalUncertainty({ ...source, uncertainty: null, unknownOptions: 0 }), undefined);
});

test("switch captions identify consistent inversion and stay neutral for shared mixed polarity", () => {
  const inverted = { control: { name: "SA" }, position: "middle", inverted: true };
  const positive = { ...inverted, inverted: false };
  assert.equal(switchCaption([inverted]), "Switch · middle · inverted");
  assert.equal(switchCaption([positive]), "Switch · middle");
  assert.equal(switchCaption([inverted, positive]), "Physical switch");
  assert.equal(switchCaption([inverted, undefined]), "Physical switch");
  assert.equal(switchCaption([inverted, { ...inverted, position: "up" }]), "Physical switch · inverted");
  assert.deepEqual([inverted, positive].map(physicalLabel), ["SA middle · inverted", "SA middle"]);
});

test("mode choices remove only excluded writes and explicit mode gates", async () => {
  const { modeGraph } = await import("../test-results/js/models/signal-model.js");
  const modes = [0, 1].map(i => node("flight_modes[" + i + "]", "mode"));
  const mix = node("mixes[0]", "mix");
  const other = node("mixes[1]", "mix");
  const unverified = node("mixes[2]", "mix");
  const gate = "mixes[1].active_condition";
  const mask = "mixes[0].flight_mode_mask";
  const doc = {
    settings: [
      { path: mask, typed: { type: "integer", stored: 0xfffffffe } },
      { path: gate, typed: { type: "source", stored: { category: 24, member: 1, options: 1 } } },
      { path: "mixes[2].flight_mode_mask", typed: { type: "opaque" } },
    ],
    signalGraph: { nodes: [...modes, mix, other, unverified], links: [
      link(modes[1].id, mix.id, "activation", mask), link(modes[1].id, other.id, "activation", gate),
    ], coverage: mixCount },
  };
  const visible = i => modeGraph(doc, modes[i].id).nodes.filter(n => n.kind === "mix").map(n => n.id);
  assert.deepEqual(visible(0), [other.id, unverified.id]);
  assert.deepEqual(visible(1), [mix.id, unverified.id]);
  doc.signalGraph.links[1].status = "unresolved";
  assert(visible(1).includes(other.id));
  assert.equal(modeGraph(doc), doc.signalGraph);
});

test("verified endpoint routes preserve parallel assignments and exclude unknown paths", async () => {
  const { between } = await import("../test-results/js/models/signal-model.js");
  const parallel = link("mixed", "ch1", "destination", "mixes[0].channels[8].index");
  const unknown = link("aileron", "ch1", "value", "unknown", "unresolved");
  const index = signalIndex({ ...graph, links: [...graph.links, parallel, unknown] });
  for (const [a,b] of [["aileron","ch1"], ["ch1","aileron"]]) {
    const result = between(index, a, b);
    assert(result.links.has(parallel));
    assert(result.links.has(graph.links[2]));
    assert(!result.links.has(unknown));
    assert(result.context.has(graph.links[1]));
  }
  const fields = new Map([["mixes[0].inverted_outputs[1]", { typed: { type: "integer", stored: 1 } }]]);
  assert.equal(inversion(parallel, fields), "Reversed assignment");
  assert.equal(inversion(graph.links[2], fields), undefined);
});

test("logic prerequisites include the other operand without following its other destinations", async () => {
  const { between } = await import("../test-results/js/models/signal-model.js");
  const sa = link("sa","logic","value","logic_switches[0].values[0]");
  const sb = link("sb","logic","value","logic_switches[0].values[1]");
  const gate = link("logic","mixed","activation","mixes[0].active_condition");
  const unrelated = link("sb","monitor","value","mixes[1].input");
  const index = signalIndex({ ...graph, nodes: [...graph.nodes, node("sb","control"), node("logic","logic")],
    links: [sa, sb, gate, unrelated, graph.links[2]] });
  const full = signalTrace(index,"sa");
  assert(full.nodes.has("sb"));
  assert(!full.nodes.has("monitor"));
  const result = between(index,"sa","ch1");
  assert(result.context.has(sb));
  assert(!result.links.has(sb));
});

test("nested gates remove individual routes, preserve unverified ones and retain other uses", async () => {
  const { modeGraph, between } = await import("../test-results/js/models/signal-model.js");
  const m = "mixes[0]", fm = "flight_modes[1]", other = "flight_modes[0]";
  const action = m + ".actions[0]", rate = m + ".actions[1].curve.rates[0]";
  const links = [
    link(fm, m, "activation", action + ".active_condition"),
    link("var", m, "modifier", action + ".weight"),
    link(fm, m, "activation", rate + ".condition"),
    link("c", m, "modifier", rate + ".curve"),
    link("c", m, "modifier", m + ".actions[1].curve.default"),
    link(m,"ch1","destination",m + ".channels[0].index"),
  ];
  const settings = [links[0], links[2]].map(({field}) => ({ path: field,
    typed: {type: "source", stored: {category:24, member:1, options:0}} }));
  const doc = { settings, signalGraph:{ nodes:[node(m,"mix"), node(fm,"mode"), node(other,"mode"),
    node("var","variable"),node("c","curve"),node("ch1","output")], links, coverage:mixCount }};
  const filtered = modeGraph(doc,other);
  assert.deepEqual(filtered.links,links.slice(4));
  assert.equal(between(signalIndex(filtered),"var","ch1").links.size,0);
  assert.equal(modeGraph(doc,fm).links.length,5);
  assert(!modeGraph(doc,fm).links.includes(links[4]), "a verified rate overrides the default curve");
  links[0].status = "unresolved";
  assert(modeGraph(doc,other).links.includes(links[1]));
  settings.push({path:m+".active_condition",typed:{type:"source",stored:{category:1,member:0,options:1}}});
  assert.equal(modeGraph(doc,fm).links.length,0);
  const all = modeGraph(doc);
  assert.equal(all.links.length,6);
  assert.equal(between(signalIndex(all),"c","ch1").links.size,0);
});

test("disabled trainer profiles and rows cannot provide an active endpoint route", async () => {
  const { modeGraph, between } = await import("../test-results/js/models/signal-model.js");
  const id = "trainer.bluetooth", row = id + ".channels[0]";
  const links = [link(id,row,"activation",row + ".mode"),link(row,"ch1","destination",row + ".destination")];
  const setting = raw => ({type:"enum",stored:{raw}});
  const doc = { settings: [{path:"trainer.links",typed:{type:"integer",stored:1}},
    {path:"trainer.links[0]",typed:setting(1)}, {path:id + ".mode",typed:setting(2)}, {path:row + ".mode",typed:setting(1)}],
    signalGraph:{nodes:[node(id,"trainer"),node(row,"trainer"),node("ch1","output")],links,coverage:mixCount}};
  const count = () => between(signalIndex(modeGraph(doc)),id,"ch1").links.size;
  assert.equal(count(),2);
  for (const field of doc.settings.slice(1)) {
    const original = field.typed;
    field.typed = setting(0);
    assert.equal(count(),0);
    field.typed = original;
  }
});

test("action-specific Offset and first matching Weight rows have complementary verified paths", async () => {
  const { modeGraph, between } = await import("../test-results/js/models/signal-model.js");
  const id = "mixes[0]", fm0 = "flight_modes[0]", fm1 = "flight_modes[1]";
  const use = (from, leaf, role = "modifier") => link(from,id,role,id + "." + leaf);
  const links = [use(fm0,"actions[0].active_condition","activation"),
    use("a","actions[0].offset_active"),use("i","actions[0].offset_inactive"),
    use("d","actions[1].weight"),use(fm0,"actions[1].rates[0].condition","activation"),
    use("other","actions[1].rates[1].value"),link(id,"out","destination",id+".channels[0].index")];
  const settings = [links[0], links[4]].map(({field}) => ({ path:field,
    typed:{ type:"source", stored:{ category:24,member:0,options:0 } } }));
  settings.push({path:id+".actions[1].rates[1].condition",typed:{ type:"absent" }});
  const doc = {settings,signalGraph:{links,nodes:[node(id,"mix"),node("out","output"),node(fm0,"mode"),
    node(fm1,"mode"),...["a","i","d","other"].map(n => node(n,"variable"))],coverage:mixCount}};
  const routes = mode => {
    const index = signalIndex(modeGraph(doc,mode));
    return ["a","i","d","other"].filter(source => between(index,source,"out").links.size);
  };
  assert.deepEqual(routes(fm0),["a"]);
  assert.deepEqual(routes(fm1),["i","d","other"]);
  links[0].status = links[4].status = "unresolved";
  assert.deepEqual(routes(fm0),["a","i","d","other"]);
});

test("curve rates distinguish an unset condition, an unread one and a matching None selector", async () => {
  const { modeGraph } = await import("../test-results/js/models/signal-model.js");
  const mix = "mixes[0]", fm = "flight_modes[0]", root = mix + ".curve";
  const links = [link("c",mix,"modifier",root+".default"),link("c",mix,"modifier",root+".rates[0].curve"),
    link("c",mix,"modifier",root+".rates[1].curve"),link(fm,mix,"activation",root+".rates[2].condition"),
    link("c",mix,"modifier",root+".rates[3].curve")];
  const settings = [
    {path:root+".rates[0].condition",typed:{type:"absent"}},
    {path:root+".rates[2].curve",typed:{type:"absent"}},
    {path:root+".rates[2].condition",typed:{type:"source",stored:{category:24,member:0,options:0}}},
    {path:root+".rates[3].condition",typed:{type:"source",stored:{category:1,member:0,options:0}}},
  ];
  const doc = {settings, signalGraph:{nodes:[node("c","curve"),node(fm,"mode"),node(mix,"mix")],links,coverage:mixCount}};
  assert.deepEqual(modeGraph(doc,fm).links, [links[2],links[3]]);
  assert.equal(modeGraph(doc).links.length,5, "all assignments remain inspectable");
});

test("a trace explains its own gaps without inheriting another object's warning", () => {
  const graph = {
    nodes: [node("mixes[0]", "mix", "Stock"), node("mixes[1]", "mix", "Coupling")],
    links: [link("sg","fn","activation","functions[0].active_condition","unresolved")],
    coverage: { ...mixCount, partialMixes:["mixes[1]"], partialMixReasons:{"mixes[1]":["Implicit input unverified"]} },
  };
  const local = signalCoverage(graph,{nodes:new Set(["mixes[0]"]),links:new Set()});
  assert.equal(local.incomplete,false);
  assert.deepEqual(local.details,[]);
  const full = signalCoverage(graph);
  assert.match(full.label, /1 mix needs review/);
  assert.deepEqual(full.details, ["Coupling · mixes[1] · Implicit input unverified", "functions[0].active_condition · unresolved"]);
});

test("a verified function switch edge stays separate from inversion and unsupported options", () => {
  const fs = { category: 12, control: { name: "FS3" }, options: 8, unknownOptions: 0, inverted: false };
  assert.equal(physicalLabel(fs), "FS3 · Edge");
  assert.equal(physicalLabel({ ...fs, options: 9, inverted: true }), "FS3 · inverted · Edge");
  assert.equal(physicalLabel({ ...fs, unknownOptions: 8 }), "FS3");
});
