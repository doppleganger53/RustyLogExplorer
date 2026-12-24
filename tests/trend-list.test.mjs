import test from "node:test";
import assert from "node:assert/strict";
import {
  active, browseAircraft, emptyMessage, inboxRows, learningProgress, sparkline, statusLabel,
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

test("aircraft stay together in priority order with naturally ordered sensors within each status", () => {
  const extra = [
    { ...sensor, id: "h", aircraft: "Sport", label: "Port 10", status: "ongoing" },
    { ...sensor, id: "i", aircraft: "Sport", label: "Port 2", status: "ongoing" },
    { ...sensor, id: "j", aircraft: "Alpha", status: "recovered" },
  ];
  const series = [...fleet, ...extra];
  const { byAircraft, rows } = inboxRows(series, filters);
  assert.deepEqual([...byAircraft.keys()], ["Sport", "Trainer 1", "Alpha"]);
  assert.deepEqual(rows.map(s => s.id), ["d", "i", "h", "c", "a", "j"]);
  assert.deepEqual(byAircraft.get("Trainer 1").map(s => s.status), ["ongoing", "recovered"]);
  const unread = inboxRows(series, { ...filters, tab: "Unread" }).byAircraft;
  assert.deepEqual([...unread.values()].map(group => group.map(s => s.id)), [["d"], ["a"]]);
});

test("empty Learning distinguishes a filtered aircraft from one without readings", () => {
  const learning = { ...filters, tab: "Learning", aircraft: "Sport" };
  assert.match(emptyMessage(fleet, learning), /No sensors are learning for Sport.*five reference flights.*All for Sport/);
  assert.match(emptyMessage(fleet, { ...learning, metric: "rpm" }), /No matching sensors are learning/);
  assert.match(emptyMessage(fleet, { ...learning, aircraft: "Absent" }), /No sensor readings yet for Absent/);
  assert.equal(browseAircraft(fleet, "Sport"), "Sport");
  assert.equal(browseAircraft(fleet, "Absent"), "");
  assert.equal(browseAircraft(fleet, ""), "");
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
