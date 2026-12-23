import assert from "node:assert/strict";
import test from "node:test";
import { nearest, progress, sampleIndex, sharedChannels, viewport } from "../test-results/js/flight-history/inspector-model.js";

const voltage = {
  label: "Pack", unit: "V", channelId: 4,
  min: { sourceRow: 34, value: 4 }, max: { sourceRow: 29, value: 8 },
};

test("comparison uses exact label and unit, resolving channel IDs per recording", () => {
  const other = { ...voltage, channelId: 2 };
  const wrong = [{ ...voltage, unit: "mV" }, { ...voltage, label: "Pack.1" }];
  assert.deepEqual(sharedChannels([voltage], [...wrong, other]), [[voltage, other]]);
  assert.deepEqual(sharedChannels([voltage], wrong), []);
  assert.deepEqual(sharedChannels([voltage], [other, voltage]), []);
  assert.deepEqual(sharedChannels([voltage, other], [voltage]), []);
  const duplicate = { ...other, duplicateHeader: true };
  assert.deepEqual(sharedChannels([duplicate]), [[duplicate]]);
  assert.deepEqual(sharedChannels([voltage], [duplicate]), []);
  assert.deepEqual(sharedChannels([duplicate], [voltage]), []);
});

test("extrema navigate by original row, even at tied times and reordered rows", () => {
  const trace = { x: [0, 1, 1, 8], sourceRows: [26, 34, 29, 31], values: [null, 4, 8, 8] };
  assert.equal(sampleIndex(trace, voltage, "max"), 2);
  assert.equal(sampleIndex(trace, voltage, "min"), 1);
  assert.throws(() => sampleIndex({ ...trace, sourceRows: [26, 34, 30, 31] }, voltage, "max"));
  assert.throws(() => sampleIndex({ ...trace, values: [null, null, 8, 8] }, voltage, "min"));
});

test("cursor matches elapsed flight progress at different rates and lengths", () => {
  const a = progress([0, 1, 4, 5], true);
  const b = progress([0, 14, 16, 19, 20], true);
  assert.equal(nearest(b, a[2]), 2);
  assert.equal(nearest(b, a[1]), 0);
  assert.equal(nearest(b, 1), 4);
  assert.equal(sampleIndex({ x: [0, 1, 2, 3, 45, 90] }, voltage, "average"), 4);
  assert.throws(() => progress([0, 0], true));
  assert.deepEqual(progress([0], false), [0]);
  assert.throws(() => progress([], false));
});

test("zoom centers on the selected sample and keeps the window stable while stepping", () => {
  assert.equal(viewport(.5, 4), .375);
  assert.equal(viewport(.6, 4, .375), .375);
  assert.equal(viewport(.95, 4, .375), .75);
  assert.equal(viewport(.01, 4), 0);
  assert.equal(viewport(.9, 1), 0);
});
