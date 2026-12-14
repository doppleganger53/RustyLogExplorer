import assert from "node:assert/strict";
import test from "node:test";
import {
  physicalLabel, physicalUncertainty, signalCoverage, signalIndex, signalTrace, switchCaption,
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
  assert.match(partial.label, /2 of 3 mix records decoded · Some mix links unavailable · 1 unresolved link · 1 missing target/);
  assert.match(partial.details[0], /mixed/);
});

test("saved physical positions and inversion are separate from uncertainty and raw options", () => {
  const source = {
    control: { name: "SA" }, position: "middle", inverted: true, unknownOptions: 64,
    uncertainty: "radio_configuration", category: 10, member: 1, options: 65,
  };
  assert.equal(physicalLabel(source), "SA middle · inverted");
  assert.equal(physicalUncertainty(source), "Requires the radio configuration · Unknown options 0x40 · Raw source 0x0A / 0x0001 / 0x41");
  assert.equal(physicalLabel({ ...source, control: null }), undefined);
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
