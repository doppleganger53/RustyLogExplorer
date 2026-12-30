import assert from "node:assert/strict";
import { test } from "node:test";
import { baselineFor, tracePlot, traceView } from "../test-results/js/trends/trace.js";
import { comparisonSample, createComparisonSet } from "../test-results/js/log-comparison.js";

test("baseline is the closest sustained member, with a newer tie and stable source identity", () => {
  const member = (flightId, value) => ({ flightId, raw: { value: 0 }, sustained: { value }, qualified: true, period: "first" });
  const point = { ...member("selected", 10), median: 10, reference: [2, 1, 0, 3, 4] };
  const sensor = { points: [
    member("first", 9), member("second", 11), point,
    { ...member("skipped", 10), qualified: false }, { ...member("other", 10), period: "replacement" },
  ] };
  assert.equal(baselineFor(sensor, point).flightId, "second");
  sensor.points[1].sustained = null;
  assert.equal(baselineFor(sensor, point).flightId, "first");
  sensor.points[0].raw = null;
  assert.equal(baselineFor(sensor, point), null);
  assert.equal(baselineFor(sensor, { ...point, median: null }), null);
});

const current = { id: 2, label: "ELE L curr(A)", unit: "A" };
const voltage = { id: 3, label: "ELE L volt(V)", unit: "V" };
const temp = { id: 4, label: "ELE L temp(°C)", unit: "°C" };
const log = { logId: "live", channels: [current, voltage, { id: 5, label: "Throttle" }] };
const primary = {
  path: "shared.csv", startSeconds: 40, x: [0, 1, 2, 3, 4], timestamps: ["a", "b", "c", null, "d"],
  sourceRows: [40, 41, 42, 43, 44], anchorSeconds: 2, anchorRow: 42, window: [1, 4],
  target: 2, channels: [current, voltage], contributors: [], gaps: [], missing: [],
  series: [{ channelId: 2, values: [1, 2, 4, null, 1] }, { channelId: 3, values: [6, 6, 5, null, 6] }],
};
const baseline = {
  ...primary, startSeconds: 100, x: [0, 1, 3, 3, 4], sourceRows: [100, 101, 102, 103, 104],
  anchorSeconds: 3, anchorRow: 103, target: 6, gaps: [[1, 3]], channels: [{ ...current, id: 6 }, temp],
  series: [{ channelId: 6, values: [1, 2, 1, 5, 2] }, { channelId: 4, values: [25, 25, 26, 26, 27] }],
};

test("same-file comparison uses independent event origins, negative samples and blank gaps", () => {
  const view = traceView(log, { primary, baseline }, "Flight #7");
  assert.deepEqual(view.window, [-1, 2]);
  assert.equal(view.origin, 42);
  assert.deepEqual(view.primary.x, [-2, -1, 0, 1, 2]);
  assert.equal(view.reference.fileName, "Baseline · Flight #7");
  assert.deepEqual(view.selected, [2, 3, -5]);
  assert.deepEqual(log.channels.map(c => c.id), [2, 3, 5]);
  assert.deepEqual(view.primary.series.at(-1).values, [null, null, null, null, null]);
  assert.match(view.missing[0], /Flight.*temp/);
  assert.match(view.missing[1], /Baseline.*volt/);
  const comparison = createComparisonSet(view.primary, [view.baseline], "event").files[0];
  assert.equal(comparisonSample(comparison, 0).sourceRow, 101);
  assert.equal(comparisonSample(comparison, 1), null, "no nearest sample inside a gap");
  assert.equal(comparisonSample(comparison, 2).sourceRow, 103, "exact observed anchor despite duplicate clock");
  assert.equal(comparisonSample(comparison, 4), null);
  assert.equal(comparison.values.has(3), false, "primary voltage absent from baseline");
});

test("single-channel handoff and related channels leave source identities and cursor intact", async () => {
  const view = traceView(log, { primary, baseline: null }, "");
  assert.deepEqual(view.selected, [2]);
  assert.deepEqual(view.related, [2, 3]);
  assert.equal(view.origin, 40);
  const plot = await tracePlot(view, view.related, () => assert.fail("no extra recording read"));
  assert.deepEqual(plot.series, primary.series);
  assert.equal(plot.sourceRows[2], primary.anchorRow);
  const result = await tracePlot(view, [5], async (id, ids) => {
    assert.equal(id, "live");
    assert.deepEqual(ids, [5]);
    return { series: [{ channelId: 5, values: Array.from({ length: 50 }, (_, i) => i) }] };
  });
  assert.deepEqual(result.series[0].values, [40, 41, 42, null, 44]);
  assert.throws(() => traceView({ ...log, channels: [] }, { primary, baseline: null }, ""), /changed/);
});

test("a derived reading requires a real contributor or the explicit all choice", () => {
  const trace = { primary: { ...primary, contributors: [2, 3] }, baseline: null };
  assert.deepEqual(traceView(log, trace, "", voltage.label).selected, [3]);
  assert.deepEqual(traceView(log, trace, "", "all").selected, [2, 3]);
  assert.throws(() => traceView(log, trace, "", "unrelated"), /no longer available/);
});
