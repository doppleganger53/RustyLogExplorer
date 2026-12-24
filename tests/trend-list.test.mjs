import test from "node:test";
import assert from "node:assert/strict";
import {
  active, inboxRows, learningProgress, sparkline, statusLabel,
} from "../test-results/js/trends/list-model.js";

const sensor = {
  aircraft: "Trainer 1", label: "Port", metric: "servoCurrent", unit: "A", unread: false,
};
const fleet = [
  { ...sensor, id: "a", status: "recovered", unread: true },
  { ...sensor, id: "b", status: "paused" },
  { ...sensor, id: "c", status: "ongoing" },
  { ...sensor, id: "d", status: "new", aircraft: "Sport", unread: true },
  { ...sensor, id: "e", status: "unavailable" },
  { ...sensor, id: "f", status: "learning", metric: "servoTemperature", unit: "°C" },
  { ...sensor, id: "g", status: "inRange" },
];
const filters = { aircraft: "", metric: "", query: "", tab: "Changes" };

test("fleet changes include recovery and reviewed flags, separate from active and unread totals", () => {
  const { rows, groups } = inboxRows(fleet, filters);
  assert.deepEqual(rows.map(s => s.id), ["d", "c", "a"]);
  assert.deepEqual(groups.Unread.map(s => s.id), ["a", "d"]);
  assert.equal(fleet.filter(active).length, 2);
  assert.equal(groups.Learning.length, 1);
  assert.equal(groups.All.length, 7);
  assert.equal(statusLabel(rows[2].status), "Back in range");
});

test("the aircraft, metric and search restrictions apply together across tabs", () => {
  const narrowed = { ...filters, aircraft: "Trainer 1", query: "  PORT   servo ", metric: "servoCurrent" };
  const { groups, rows } = inboxRows(fleet, narrowed);
  assert.deepEqual(rows.map(s => s.id), ["c", "a"]);
  assert.equal(groups.Learning.length, 0);
  assert.equal(groups.All.length, 5);
  assert.equal(inboxRows(fleet, { ...narrowed, tab: "Unread" }).rows[0].id, "a");
  assert.equal(inboxRows(fleet, { ...filters, tab: "All", query: "°c" }).rows[0].id, "f");
  assert.equal(inboxRows(fleet, { ...filters, aircraft: "Absent" }).rows.length, 0);
});

test("learning distinguishes the fixed reference from the configured follow-up count", () => {
  assert.equal(learningProgress({ reference: ["1", "2"] }, 4), "2/5 reference");
  assert.equal(learningProgress({ reference: ["1", "2", "3", "4", "5"], recent: ["6"] }, 4), "1/4 follow-up");
});

test("sparklines preserve gaps, constant readings and real zeros", () => {
  const path = values => sparkline(values.map(value => ({ value })));
  assert.equal(path([null]), "");
  assert.equal(path([0]), "M50.0 14.0h0");
  assert.equal(path([0, null, 1]), "M2.0 25.0h0M98.0 3.0h0");
  assert.equal(path([1, 1]), "M2.0 14.0h0L98.0 14.0");
});
