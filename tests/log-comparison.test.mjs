import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alignValues, comparisonChannels, comparisonDash, comparisonNotice, comparisonSample, createComparison,
  createComparisonSet, matchChannels, readingDelta, rebasePrimaryWindow,
} from "../test-results/js/log-comparison.js";

function data(x, clockSeconds, elapsedSeconds, series = []) {
  return { x, clockSeconds, elapsedSeconds, sourceRows: x.map((_, row) => row), series };
}
const primary = data([0, 1, 2, 3, 4, 6], [100, 101, 102, 103, 104, 106], [0, 1, 2, 3, 4, 6]);
const compare = data([0, 1.5, 2.75, 4.25],
  [101.25, 102.75, 104, 105.5], [0, 1.5, 2.75, 4.25],
  [{ channelId: 8, values: [2, 7, null, 20] }]);
const matches = new Map([[1, 8]]);

test("a checked set keeps every file's own clocks, nearest rows, missing values and signed deltas", () => {
  const third = data([0, 2, 3], [400, 402, 403], [0, 2, 3],
    [{ channelId: 8, values: [55, null, 42] }]);
  third.sourceRows = [10, 19, 24];
  const inputs = [{ data: compare, matches }, { data: third, matches }];
  const relative = createComparisonSet(primary, inputs, "relative");
  assert.equal(relative.axis, "elapsedSeconds");
  assert.deepEqual(relative.plotX, [0, 1, 1.5, 2, 2.75, 3, 4, 4.25, 6]);
  assert.deepEqual(relative.primarySlots, [0, 1, 3, 5, 6, 8]);
  const [first, second] = relative.files;
  assert.deepEqual(first.compareRows, [0, 1, 1, 2, 3, null]);
  assert.deepEqual(second.compareRows, [0, 0, 1, 2, null, null]);
  assert.deepEqual(comparisonSample(second, 3),
    { sourceRow: 24, position: 3, offset: 0, distant: false, estimatedTime: false });
  assert.equal(comparisonSample(second, 4), null);
  assert.equal(readingDelta(12, first.values.get(1)[first.compareRows[2]]), 5);
  assert.equal(readingDelta(12, second.values.get(1)[second.compareRows[2]]), null);
  assert.equal(readingDelta(12, second.values.get(1)[second.compareRows[3]]), -30);
  assert.deepEqual(alignValues(second.values.get(1), second.comparisonSlots, relative.plotX.length),
    [55, undefined, undefined, null, undefined, 42, undefined, undefined, undefined]);
  const absolute = createComparisonSet(primary, inputs, "absolute");
  assert.equal(absolute.axis, "clockSeconds");
  assert.equal(comparisonNotice(absolute.files[0]), "Dashed");
  assert.equal(comparisonNotice(absolute.files[1]), "No overlapping samples");
  assert.equal(comparisonSample(absolute.files[1], 2), null);
});

test("merging unordered sets preserves the multiplicity and order of duplicate timestamps", () => {
  const recording = times => data(times, times, times, [{ channelId: 8, values: times.map((_, i) => i) }]);
  const a = recording([2, 1, 1]);
  const b = recording([1, 2, 2, 1, 1]);
  const c = recording([0, 1, 2]);
  const set = createComparisonSet(a, [{ data: b, matches }, { data: c, matches }], "absolute");
  assert.deepEqual(set.plotX, [0, 1, 1, 1, 2, 2]);
  assert.deepEqual(set.primaryOrder, [1, 2, 0]);
  assert.deepEqual(set.primarySlots, [4, 1, 2]);
  assert.deepEqual(set.files[0].comparisonSlots, [1, 4, 5, 2, 3]);
  assert.deepEqual(set.files[1].comparisonSlots, [0, 1, 4]);
  assert.deepEqual(set.files[0].compareRows, [1, 0, 0]);
  assert.deepEqual(set.files[1].compareRows, [2, 1, 1]);
});

test("unmatched logs never shift file identity, add plot slots or change a timed axis", () => {
  const unrelated = data([0, 1], undefined, undefined, [{ channelId: 3, values: [22, 24] }]);
  const unmatched = { data: unrelated, matches };
  const blank = { data: data([0], [200], [0], [{ channelId: 8, values: [null] }]), matches };
  assert.equal(createComparisonSet(primary, [unmatched, null, blank], "absolute"), null);
  const set = createComparisonSet(primary, [unmatched, null, blank, { data: compare, matches }], "absolute");
  assert.equal(set.axis, "clockSeconds");
  assert.deepEqual(set.files.map(file => file.fileIndex), [3]);
  assert.deepEqual(set.plotX, createComparison(primary, compare, matches, "absolute").plotX);
  const mixed = createComparisonSet(primary, [
    { data: compare, matches }, { data: unrelated, matches: new Map([[2, 3]]) },
  ], "absolute");
  assert.equal(mixed.axis, "sampleIndex");
  assert.deepEqual(mixed.files[1].compareRows, [0, 1, 1, 1, 1, 1]);
  assert.equal(mixed.files[1].values.has(1), false);
  assert.deepEqual(mixed.files[1].values.get(2), [22, 24]);
});

test("Library starts with a shared channel when possible without replacing saved choices", () => {
  const channels = (...labels) => labels.map((label, id) => ({ id, label }));
  const primary = channels("Other", "GPS", "Rx", "VFR");
  const selected = new Set([0]);
  const others = [channels("GPS", "VFR"), channels("VFR", "Rx"), channels("No match")];
  assert.deepEqual([...comparisonChannels(selected, primary, others)], [0, 3]);
  assert.deepEqual([...comparisonChannels(selected, primary, [channels("GPS"), channels("Rx")])], [0, 1, 2]);
  assert.deepEqual([...comparisonChannels(selected, primary, [channels("No match")])], [0]);
  assert.deepEqual([...selected], [0]);
  assert.equal(new Set(Array.from({ length: 20 }, (_, i) => comparisonDash(i).join(","))).size, 20);
});

test("absolute alignment uses recorded clock, ties go earlier and timed overhangs stay blank", () => {
  const aligned = createComparison(primary, compare, matches, "absolute");
  assert.equal(aligned.axis, "clockSeconds");
  assert.deepEqual(aligned.compareRows, [null, null, 0, 1, 2, null]);
  assert.deepEqual(aligned.primaryX, primary.clockSeconds);
  assert.deepEqual(aligned.values.get(1), [2, 7, null, 20]);
  assert.equal(readingDelta(12, aligned.values.get(1)[aligned.compareRows[2]]), 10);
  assert.equal(readingDelta(17, aligned.values.get(1)[aligned.compareRows[4]]), null);
  assert.equal(readingDelta(null, 7), null);
  assert.equal(readingDelta(2, 7), -5);
});

test("relative alignment uses each recording's origin, even on different dates", () => {
  const tomorrow = { ...compare, clockSeconds: compare.clockSeconds.map((x) => x + 86400) };
  const absolute = createComparison(primary, tomorrow, matches, "absolute");
  assert.deepEqual(absolute.compareRows, [null, null, null, null, null, null]);
  const relative = createComparison(primary, tomorrow, matches, "relative");
  assert.deepEqual(relative.compareRows, [0, 1, 1, 2, 3, null]);
});

test("absolute alignment uses the 1970 clock origin for time-only logs in the input", () => {
  const clockOnly = { ...primary, clockSeconds: [43200, 43201, 43202, 43203, 43204, 43206] };
  const dated = { ...compare, clockSeconds: compare.clockSeconds.map((x) => x + 1768219200) };
  assert.deepEqual(createComparison(clockOnly, dated, matches, "absolute").compareRows,
    [null, null, null, null, null, null]);
});

test("time holes carry the nearest preceding timestamp with leading holes filled", () => {
  const withGaps = data([0, 0, 0, 3], [null, 100, null, 103], [null, 0, null, 3]);
  const actual = createComparison(withGaps, compare, matches, "relative");
  assert.deepEqual(actual.primaryX, [0, 0, 0, 3]);
  assert.deepEqual(actual.compareRows, [0, 0, 0, 2]);
});

test("row fallback with one missing timeline clamps to the terminal comparison row", () => {
  const noClock = { ...compare, clockSeconds: undefined };
  const aligned = createComparison(primary, noClock, matches, "absolute");
  assert.equal(aligned.axis, "sampleIndex");
  assert.deepEqual(aligned.compareRows, [0, 1, 2, 3, 3, 3]);
  assert.deepEqual(aligned.primaryX, [0, 1, 2, 3, 4, 5]);
});

test("matching uses exact labels and pairs duplicate occurrences in source order", () => {
  const entries = (...entries) => entries.map(([id, label]) => ({ id, label }));
  assert.deepEqual(matchChannels(
    entries([1, "Voltage(V)"], [2, "Voltage(V)"], [3, "Voltage(mV)"], [4, "Current(A)"]),
    entries([10, "Voltage(V)"], [11, "voltage(V)"], [12, "Voltage(V)"], [13, "Current"]),
  ), new Map([[1, 10], [2, 12]]));
});

test("overlays retain each recorded coordinate and keep real gaps distinct from alignment slots", () => {
  const alignment = createComparison(primary, compare, matches, "absolute");
  assert.deepEqual(alignment.plotX, [100, 101, 101.25, 102, 102.75, 103, 104, 105.5, 106]);
  assert.deepEqual(alignValues([2, 7, null, 20], alignment.comparisonSlots, alignment.plotX.length),
    [undefined, undefined, 2, undefined, 7, undefined, null, 20, undefined]);
  assert.deepEqual(alignValues([51, 52, 53, null, 55, 56], alignment.primarySlots, alignment.plotX.length),
    [51, 52, undefined, 53, undefined, null, 55, undefined, 56]);
});

test("nonmonotonic time can be compared while keeping primary source row order", () => {
  const outOfOrder = data([0, 1, 2, 3],
    [102.75, 101.25, 104, 104], [1.5, 0, 2.75, 2.75]);
  const aligned = createComparison(outOfOrder, compare, matches, "absolute");
  assert.deepEqual(aligned.compareRows, [1, 0, 2, 2]);
  assert.deepEqual(aligned.primaryOrder, [1, 0, 2, 3]);
  assert.deepEqual(aligned.plotX, [101.25, 102.75, 104, 104, 105.5]);
  assert.deepEqual(aligned.primarySlots, [1, 0, 2, 3]);
  const irregular = data([0, 1, 2, 3], [104, 100, 102, 102], [4, 0, 2, 2], compare.series);
  const cursor = data([0, 1, 2], [101, 102, 103], [1, 2, 3]);
  assert.deepEqual(createComparison(cursor, irregular, matches, "absolute").compareRows, [1, 2, 0]);
});

test("missing or blank matched series do not activate the comparison axis", () => {
  assert.equal(createComparison(primary, compare, new Map(), "absolute"), null);
  const blank = { ...compare, series: [{ channelId: 8, values: [null, null, null, null] }] };
  assert.equal(createComparison(primary, blank, matches, "absolute"), null);
});

test("comparison sample metadata identifies the source row and signed alignment offset", () => {
  const first = data([0, 20, 100], [100, 120, 200], [0, 20, 100]);
  const second = {
    ...data([0, 38, 99, 105], [900, 938, 999, 1005], [0, 38, 99, 105],
      [{ channelId: 8, values: [61, 33, 94, 90] }]),
    sourceRows: [7, 11, 24, 43],
  };
  const relative = createComparison(first, second, matches, "relative");
  assert.deepEqual(comparisonSample(relative, 1),
    { sourceRow: 11, position: 38, offset: 18, estimatedTime: false, distant: true });
  assert.deepEqual(comparisonSample(relative, 2),
    { sourceRow: 24, position: 99, offset: -1, estimatedTime: false, distant: false });
  const absolute = createComparison(first, second, matches, "absolute");
  assert.equal(comparisonSample(absolute, 1), null);
  assert.equal(comparisonNotice(absolute, { min: 0, max: 1005 }), "No overlapping samples");
});

test("comparison coverage reports a visible window outside the shared extent", () => {
  const absolute = createComparison(primary, compare, matches, "absolute");
  assert.equal(comparisonNotice(absolute, { min: 100, max: 101 }), "No overlap in visible range");
  assert.equal(comparisonNotice(absolute, { min: 101, max: 102 }), "Dashed");
});

test("intersecting the comparison extent does not imply a pairable visible row", () => {
  const first = data([0, 50, 100], [100, 150, 200], [0, 50, 100]);
  const second = data([0, 20, 40, 60], [120, 140, 160, 180], [0, 20, 40, 60], compare.series);
  const aligned = createComparison(first, second, matches, "absolute");
  assert.deepEqual(aligned.compareRows, [null, 1, null]);
  assert.equal(comparisonNotice(aligned, { min: 120, max: 140 }), "No paired samples in visible range");
  assert.equal(comparisonNotice(aligned, { min: 140, max: 150 }), "Dashed");
});

test("changing between timed and index axes preserves a zoomed primary sample interval", () => {
  const irregular = data([0, 10, 35, 60, 100], [500, 510, 535, 560, 600], [0, 10, 35, 60, 100]);
  const elapsed = { min: 5, max: 70 };
  const index = { min: 0.5, max: 3.25 };
  const clock = { min: 505, max: 570 };
  assert.deepEqual(rebasePrimaryWindow(irregular, elapsed, "elapsedSeconds", "sampleIndex"), index);
  assert.deepEqual(rebasePrimaryWindow(irregular, index, "sampleIndex", "elapsedSeconds"), elapsed);
  assert.deepEqual(rebasePrimaryWindow(irregular, clock, "clockSeconds", "sampleIndex"), index);
  assert.deepEqual(rebasePrimaryWindow(irregular, index, "sampleIndex", "clockSeconds"), clock);
  assert.deepEqual(rebasePrimaryWindow(irregular, elapsed, "elapsedSeconds", "clockSeconds"), clock);
});

test("rebasing preserves duplicate boundary samples and contains unordered source rows", () => {
  const duplicates = data([0, 10, 10, 20], [0, 10, 10, 20], [0, 10, 10, 20]);
  assert.deepEqual(rebasePrimaryWindow(duplicates, { min: 10, max: 10 }, "elapsedSeconds", "sampleIndex"),
    { min: 1, max: 2 });
  const unordered = data([0, 1, 2, 3], [100, 105, 101, 104], [0, 5, 1, 4]);
  assert.deepEqual(rebasePrimaryWindow(unordered, { min: 104, max: 105 }, "clockSeconds", "sampleIndex"),
    { min: 1, max: 3 });
});
