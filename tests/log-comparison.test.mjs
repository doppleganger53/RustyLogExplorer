import assert from "node:assert/strict";
import { test } from "node:test";
import { alignValues, createComparison, matchChannels, readingDelta } from "../test-results/js/log-comparison.js";

function data(x, clockSeconds, elapsedSeconds, series = []) {
  return { x, clockSeconds, elapsedSeconds, sourceRows: x.map((_, row) => row), series };
}
const primary = data([0, 1, 2, 3, 4, 6], [100, 101, 102, 103, 104, 106], [0, 1, 2, 3, 4, 6]);
const compare = data([0, 1.5, 2.75, 4.25],
  [101.25, 102.75, 104, 105.5], [0, 1.5, 2.75, 4.25],
  [{ channelId: 8, values: [2, 7, null, 20] }]);
const matches = new Map([[1, 8]]);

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
  const irregular = data([0, 1, 2, 3], [104, 100, 102, 102], [4, 0, 2, 2]);
  const cursor = data([0, 1, 2], [101, 102, 103], [1, 2, 3]);
  assert.deepEqual(createComparison(cursor, irregular, matches, "absolute").compareRows, [1, 2, 0]);
});

