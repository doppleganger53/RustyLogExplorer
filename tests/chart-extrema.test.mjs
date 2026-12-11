import assert from "node:assert/strict";
import { test } from "node:test";
import { extremaInRows, rowsInRange } from "../test-results/js/chart-extrema.js";

test("visible extrema exclude off-screen source values and include duplicate boundary times", () => {
  const x = [0, 10, 20, 30, 30, 40];
  const values = [40, 70, 80, 85, 87, 90];
  assert.deepEqual(extremaInRows(values, rowsInRange(x, 7.3, 32.7), null),
    { min: 70, minIndex: 1, max: 87, maxIndex: 4 });
  assert.deepEqual(extremaInRows(values, rowsInRange(x, 30, 30), null),
    { min: 85, minIndex: 3, max: 87, maxIndex: 4 });
});

test("Flight 2 extrema use the inclusive source-row interval", () => {
  const rows = Array.from({ length: 661 }, (_, row) => row);
  const values = rows.map(() => 97);
  values[260] = 3;
  values[464] = 53;
  values[520] = 99;
  assert.deepEqual(extremaInRows(values, rowsInRange(rows, 360, 520), null),
    { min: 53, minIndex: 464, max: 99, maxIndex: 520 });
});

test("sorted comparison coordinates select original source rows and handle empty scopes", () => {
  const values = [12, null, 7, 7];
  const sortedX = [10, 15, 20, 30];
  const order = [3, 2, 1, 0];
  assert.deepEqual(extremaInRows(values, rowsInRange(sortedX, 10, 20), order),
    { min: 7, minIndex: 2, max: 7, maxIndex: 2 });
  assert.deepEqual(extremaInRows(values, rowsInRange(sortedX, 17, 20), order),
    { min: null, minIndex: 0, max: null, maxIndex: 0 });
});
