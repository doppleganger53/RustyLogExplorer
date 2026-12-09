import assert from "node:assert/strict";
import test from "node:test";
import { selectionBox } from "../test-results/js/box-zoom.js";

const width = 800;
const height = 500;

function drag(x, y, dx, dy) {
  return selectionBox({ x, y }, { x: x + dx, y: y + dy }, width, height);
}

test("shallow gestures snap to the complete Y span in either direction", () => {
  const band = { mode: "x", left: 200, right: 380, top: 0, bottom: height };
  assert.deepEqual(drag(200, 200, 180, 30), band);
  assert.deepEqual(drag(380, 230, -180, -30), band);
  assert.deepEqual(drag(200, 200, 180, 60), band);
  assert.deepEqual(drag(200, 200, 400, 72), { ...band, right: 600 });
});

test("deliberate taller rectangles select both axes and normalize reverse corners", () => {
  const box = { mode: "xy", left: 200, right: 380, top: 200, bottom: 275 };
  assert.deepEqual(drag(200, 200, 180, 75), box);
  assert.deepEqual(drag(380, 275, -180, -75), box);
  assert.equal(drag(200, 200, 180, 61).mode, "xy");
  assert.equal(drag(200, 200, 400, 73).mode, "xy");
});

test("selection clips to plot bounds before deciding how shallow the drag is", () => {
  assert.deepEqual(drag(772, 250, 110, 30), { mode: "xy", left: 772, right: width, top: 250, bottom: 280 });
  assert.deepEqual(drag(23, 250, -75, 24), { mode: "xy", left: 0, right: 23, top: 250, bottom: 274 });
  assert.deepEqual(drag(200, 480, 180, 90), { mode: "x", left: 200, right: 380, top: 0, bottom: height });
  assert.deepEqual(drag(200, 200, -400, -300), { mode: "xy", left: 0, right: 200, top: 0, bottom: 200 });
});

test("Plotly's axis-aligned thresholds distinguish a narrow band from a click", () => {
  assert.deepEqual(drag(200, 200, 2, 80), { mode: "y", left: 0, right: width, top: 200, bottom: 280 });
  assert.deepEqual(drag(200, 200, 40, 14), { mode: "x", left: 200, right: 240, top: 0, bottom: height });
  assert.equal(drag(200, 200, 40, 20).mode, "xy");
  assert.equal(drag(200, 200, 20, 80).mode, "xy");
  assert.equal(drag(200, 200, 0, 8).mode, "y");
  assert.equal(drag(200, 200, 8, 0).mode, "x");
  assert.equal(drag(200, 200, 7, 7), null);
  assert.equal(drag(200, 200, 0, 0), null);
});
