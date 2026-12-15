import assert from "node:assert/strict";
import test from "node:test";
import { assignments, detailIndex, previewPoints } from "../test-results/js/models/details-model.js";

const field = (path, type, stored, value) => ({ path, typed: { type, stored }, value });
const ref = path => field(path, "reference", { collection: "curves", slot: 0 }, "Curve slot 0");
const mix = "mixes[1]";
const output = "channels[3]";
const action = mix + ".actions[0]";
const sample = {
  settings: [
    ref(output + ".curve"),
    field(mix + ".operation", "enum", { raw: 2, label: "Replace" }, "Replace"),
    field(mix + ".curve.default", "absent"),
    field(mix + ".curve.rates.count", "integer", 2, "2"),
    ref(mix + ".curve.rates[0].curve"),
    field(mix + ".curve.rates[0].condition", "absent"),
    ref(mix + ".curve.rates[1].curve"),
    field(action + ".active_condition", "source", {}, "Gate"),
    ref(action + ".curve.default"),
    field("curves[0].name", "text", "Ramp", "Ramp"),
    field("curves[0].smooth", "enum", { raw: 1, label: "On" }, "On"),
    field("curves[0].offset", "fixed_point", { raw: -15, scale: 10 }, "-1.5%"),
    field("curves[0].points[0].y", "fixed_point", { raw: -1000, scale: 10 }, "-100%"),
    field("curves[0].points[1].y", "fixed_point", { raw: 1000, scale: 10 }, "100%"),
    field("curves[0].points", "array", [-100, 100], "[-100,100]"),
  ],
  signalGraph: {
    nodes: [{ id: mix, kind: "mix", label: "Split" }, { id: output, kind: "output", label: "CH4" }],
    links: [], coverage: { partialMixes: [] },
  },
  physicalSources: {},
};

test("preserves saved defaults, repeated conditional selections, action and output uses", () => {
  const index = detailIndex(sample);
  const rows = assignments(index, [mix, output]);
  assert.deepEqual(rows.map(r => r.label), ["Output", "Default", "Rate 1", "Rate 2", "Action 1 · Default"]);
  assert.equal(rows.filter(r => r.curve === "curves[0]").length, 4);
  assert.equal(rows[4].activation, action + ".active_condition");
  assert.equal(rows[2].conditionPath, mix + ".curve.rates[0].condition");
  assert.equal(index.display(index.fields.get(rows[2].conditionPath)), "Unset");
  assert.equal(index.display(index.fields.get(rows[3].conditionPath)), "Unread");
  assert.deepEqual(assignments(index, [output]).map(r => r.field.path), [output + ".curve"]);
});

test("does not invent assignments for empty selectors or reuse a stale name", () => {
  const index = detailIndex({ ...sample, settings: [
    field(output + ".curve", "absent"), field(mix + ".curve.default", "absent"),
    field(mix + ".curve.rates.count", "integer", 0),
    field(action + ".curve.default", "enum", { raw: 1, label: "Expo" }, "Expo 30"),
  ] });
  const rows = assignments(index, [mix, output]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].curve, undefined);
  assert.equal(index.display(rows[0].field), "Expo 30");
});

test("plots saved numeric coordinates only and preserves point order", () => {
  const plot = points => previewPoints(field("points", "array", points));
  assert.deepEqual(plot([-100, 15.5, 100]), [{ x: -100, y: -100 }, { x: 0, y: 15.5 }, { x: 100, y: 100 }]);
  const custom = [{ x: -100, y: 30 }, { x: -53, y: 15 }, { x: 100, y: -5 }];
  assert.deepEqual(plot(custom), custom);
  assert.equal(plot([0, { type: "source" }, 100]), undefined);
  assert.equal(plot([custom[0], { x: 40, y: null }]), undefined);
  assert.equal(previewPoints(), undefined);
});

test("source-driven expo and curve references use pilot-facing channel and curve numbers", () => {
  const path = mix + ".curve.default";
  const exponent = field(path + ".exponent", "source", { category: 16, member: 3, options: 1 }, "Output channel 3");
  const expo = field(path, "enum", { raw: 1, label: "Expo" }, "Expo Output channel 3");
  const index = detailIndex({ ...sample, settings: [...sample.settings, expo, exponent],
    signalGraph: { ...sample.signalGraph, links: [{ from: output, to: mix, role: "modifier", field: exponent.path, status: "resolved" }] } });
  assert.equal(index.display(expo), "Expo CH4 · Inverted");
  assert.equal(index.display(ref(output + ".curve")), "CV1 · Ramp");
});
