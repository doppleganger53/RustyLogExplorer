import test from "node:test";
import assert from "node:assert/strict";
import {
  breakdown, conditionLabel, disposition, fleetModel, groupKeys, groupLeader, matrixRows, queueRows, refreshedSelection, selectSensor,
} from "../test-results/js/trends/list-model.js";

const dates = ["2026-02-07 12:30:00", "2026-02-08 09:30:00", "2026-02-09 12:30:00"];
const points = dates.map((_, index) => ({ flightId: "f" + index }));
const sensor = {
  aircraft: "Trainer", id: "current", group: "servos", condition: "watch",
  label: "Port current", device: "Left", originalUnit: "A", points, markers: [],
};
const peer = { ...sensor, id: "other", label: "Port temperature", originalUnit: "°C", condition: "investigate",
  points: points.map((point, i) => i === 0 ? { ...point, raw: null, reason: "Gap" } : point) };
const other = { ...sensor, aircraft: "Jet", id: "jet", condition: "critical" };
const finding = {
  aircraft: "Trainer", id: "a", incidentId: "one", sensorId: "current", latest: "f1", group: "servos",
  title: "Current rise", kind: "trend", severity: "watch", queue: "active", read: false, muted: false,
};
const findings = [
  finding,
  { ...finding, id: "b", sensorId: "other", severity: "investigate", title: "Temperature rise" },
  { ...finding, id: "c", kind: "setup", title: "Possible setup change" },
  { ...finding, id: "d", incidentId: "two", latest: "f2", severity: "investigate" },
  { ...finding, id: "z", incidentId: "three", aircraft: "Jet", sensorId: "jet", severity: "critical", latest: "f0" },
  { ...finding, id: "h", incidentId: "one", queue: "history", kind: "event", evidence: [{id: "run"}] },
  { ...finding, id: "s", incidentId: "four", read: true },
];
function makeModel(episodes = findings) {
  return fleetModel({
    health: { sensors: [sensor, peer, other], findings: episodes },
    settings: { aliases: { Old: "Trainer" }, reviewed: ["run"] },
    fleet: {
      aircraft: ["Trainer", "Old", "Jet", "Quiet"], incomplete: ["Old", "Missing"],
      pendingFlights: [{ aircraft: "Jet" }], conflicts: [{ aircraft: "Quiet", selected: null }, { aircraft: "Jet", selected: "f1" }],
      flights: dates.map((displayStart, i) => ({
        id: "f" + i, displayStart, reason: null, aircraft: i === 0 ? "Old" : "Trainer",
      })).concat([{ id: "gap", aircraft: "Trainer", reason: "Archived flight", displayStart: "2026-12-15 10:00:00" }]),
    },
  });
}

test("one row per incident, with device and setup details retained and read findings counted", () => {
  const model = makeModel();
  const { rows, byAircraft } = queueRows(model, "active", "");
  assert.deepEqual(rows.map(item => item.lead.id), ["z", "d", "b", "s"]);
  assert.deepEqual([...byAircraft.keys()], ["Jet", "Trainer"]);
  assert.deepEqual(rows[2].members.map(f => f.id), ["b", "a", "c"]);
  assert.deepEqual(breakdown(byAircraft.get("Trainer")), { critical: 0, investigate: 2, watch: 1 });
  assert.equal(disposition(rows[3].lead), "Read");
});

test("mixed incidents split before grouping and filtering, while Active totals count them once", () => {
  const muted = { ...findings[1], muted: true };
  const model = makeModel([finding, muted, { ...findings[2], read: true }]);
  assert.equal(model.tabs.active.size, 1);
  assert.equal(model.tabs.unread.size, 1);
  assert.equal(refreshedSelection(model, null).finding, "a");
  for (const [section, ids, severity] of [
    ["unread", ["a"], "watch"], ["unmuted", ["a", "c"], "watch"], ["muted", ["b"], "investigate"],
  ]) {
    const { rows, byAircraft } = queueRows(model, section, "Trainer");
    assert.deepEqual(rows, byAircraft.get("Trainer"));
    assert.deepEqual(rows[0].members.map(f => f.id), ids);
    assert.equal(rows[0].severity, severity);
  }
  assert.deepEqual(queueRows(model, "muted", "temperature", "watch").rows, []);
  assert.deepEqual(queueRows(model, "unmuted", "temperature").rows, []);
  assert.equal(queueRows(model, "muted", "temperature", "investigate").rows[0].lead, muted);
  assert.equal(makeModel([muted]).tabs.unread.size, 0);
});

test("search matches member channels, device, group and original unit, without losing severity", () => {
  const model = makeModel();
  const { rows } = queueRows(model, "active", "  TRAINER  left  °C   CONTROLS ");
  assert.deepEqual(rows.map(r => r.lead.id), ["b"]);
  assert.equal(queueRows(model, "active", "setup").rows[0].severity, "investigate");
  assert.equal(queueRows(model, "active", "absent").rows.length, 0);
});

test("search cannot combine text from two members of one incident", () => {
  const { rows, byAircraft } = queueRows(makeModel(), "active", "temperature setup");
  assert.deepEqual(rows, []);
  assert.equal(byAircraft.size, 0);
});

test("flat and grouped searches open the matching peer while preserving incident severity and links", () => {
  const model = makeModel();
  const { rows, byAircraft } = queueRows(model, "active", "Trainer port current watch");
  for (const list of [rows, byAircraft.get("Trainer")]) {
    assert.deepEqual(list.map(r => r.lead.id), ["a", "s"]);
    const item = list[0];
    assert.equal(item.lead.id, "a");
    assert.deepEqual(item.matches.map(f => f.id), ["a", "c"]);
    assert.deepEqual(item.members.map(f => f.id), ["b", "a", "c"]);
    assert.deepEqual(breakdown(list), { critical: 0, investigate: 1, watch: 1 });
    assert.equal(selectSensor(model, model.sensors.get(item.lead.sensorId), null, item.lead).sensor, "current");
  }
  assert.equal(model.tabs.active.get("one").lead.id, "b");
});

test("queue severity and search must match the same member without suppressing a higher incident badge", () => {
  const model = makeModel();
  assert.deepEqual(queueRows(model, "active", "temperature", "watch").rows, []);
  const { rows, byAircraft } = queueRows(model, "active", "current", "watch");
  assert.deepEqual(rows, byAircraft.get("Trainer"));
  assert.deepEqual(rows.map(item => item.lead.id), ["a", "s"]);
  assert.equal(rows[0].severity, "investigate");
  assert.deepEqual(rows[0].members.map(f => f.id), ["b", "a", "c"]);
  assert.deepEqual(queueRows(model, "unread", "", "watch").rows.map(r => r.lead.id), ["a"]);
  assert.equal(queueRows(model, "history", "", "watch").rows[0].lead.id, "h");
});

test("Unread excludes read and closed findings, even for members sharing one incident", () => {
  const model = makeModel();
  assert.deepEqual(queueRows(model, "unread", "").rows.map(r => r.lead.id), ["z", "d", "b"]);
  const event = queueRows(model, "history", "").rows[0].lead;
  assert.equal(disposition(event, model.reviewed), "Reviewed");
  assert.equal(disposition(event, []), "Setup changed");
  assert.equal(disposition({ queue: "active", muted: true }), "Muted");
  assert.equal(disposition({ queue: "history", kind: "trend", recovered: "f1" }), "Recovered");
  assert.equal(disposition({ queue: "history", kind: "trend", recovered: null }), "Setup changed");
});

test("matrix includes quiet and incomplete aircraft, folds aliases and excludes logbook gaps", () => {
  const { aircraft, accepted } = makeModel();
  assert.deepEqual([...aircraft.keys()], ["Trainer", "Jet", "Quiet", "Missing"]);
  assert.equal(aircraft.get("Trainer").incomplete, true);
  assert.equal(aircraft.get("Missing").incomplete, true);
  assert.equal(aircraft.get("Trainer").flights, 3);
  assert.equal(aircraft.get("Trainer").last, dates[2]);
  assert.equal(accepted, 3);
  assert.equal(aircraft.get("Jet").pending, 1);
  assert.equal(aircraft.get("Jet").conflicts, 0);
  assert.equal(aircraft.get("Quiet").flights, 0);
  assert.equal(aircraft.get("Quiet").conflicts, 1);
  assert.deepEqual(groupKeys, ["rf", "pack", "receiver", "servos", "propulsion"]);
});

test("matrix matches exact open severity and aircraft together, including less severe members", () => {
  const model = makeModel();
  const names = (query, level) => matrixRows(model, query, level).map(row => row.item.name);
  assert.deepEqual(names("", "all"), ["Jet", "Missing", "Quiet", "Trainer"]);
  assert.deepEqual(names("", "critical"), ["Jet"]);
  assert.deepEqual(names(" JET ", "investigate"), []);
  assert.deepEqual(names(" rai ", "watch"), ["Trainer"]);
  const [row] = matrixRows(model, "", "watch");
  assert.equal(row.item.incomplete, true);
  assert.equal(groupLeader(row.item.sensors), peer);
  assert.deepEqual(row.matches.map(f => f.id), ["a", "c", "s"]);
  assert.equal(row.matches[0].sensorId, sensor.id);
  assert.deepEqual(matrixRows(model, "", "investigate")[0].matches.map(f => f.id), ["d", "b"]);
});

test("matrix distinguishes open alerts from historic ones, even for a single channel", () => {
  for (const fields of [{ read: true }, { muted: true }]) {
    const model = makeModel([{ ...finding, ...fields }]);
    assert.equal(matrixRows(model, "", "watch")[0].matches[0].id, finding.id);
  }
  const model = makeModel([findings[5]]);
  assert.deepEqual(matrixRows(model, "", "watch"), []);
  assert.equal(matrixRows(model, "Trainer", "all").length, 1);
});

test("filtered matrix targets the matching drift and its flight despite a more severe finding on the same sensor", () => {
  const drift = { ...finding, kind: "drift", queue: "active", muted: true };
  const model = makeModel([drift, findings[3]]);
  const previous = selectSensor(model, sensor, null);
  assert.equal(previous.finding, "d");
  const match = matrixRows(model, "", "watch")[0].matches.find(f => f.group === "servos");
  const selected = selectSensor(model, model.sensors.get(match.sensorId), previous, match);
  assert.equal(selected.finding, drift.id);
  assert.equal(selected.flight, drift.latest);
});

test("group lead ranks conditions without classifying missing channels as in range", () => {
  assert.equal(groupLeader([sensor, peer]), peer);
  assert.equal(groupLeader([]), undefined);
  const rawCell = { ...sensor, condition: "contextOnly" };
  const unconfirmedPack = { ...sensor, condition: "unavailable" };
  assert.equal(groupLeader([rawCell, unconfirmedPack]), unconfirmedPack);
  assert.equal(conditionLabel(rawCell.condition), "Context only");
  for (const state of ["unavailable", "contextOnly", "unmapped", "learning", "stale", "incomplete"]) {
    assert.notEqual(conditionLabel(state), "In range");
  }
});

test("sensor changes pin even a gap, switching aircraft targets its own finding", () => {
  const model = makeModel();
  const first = selectSensor(model, sensor, null, finding);
  assert.equal(first.flight, "f1");
  const next = selectSensor(model, peer, { ...first, range: "all", flight: "f0" });
  assert.equal(next.flight, "f0");
  assert.equal(next.range, "all");
  assert.equal(selectSensor(model, peer, { ...first, range: "since" }).range, "last20");
  assert.equal(selectSensor(model, other, first).flight, "f0");
  assert.equal(selectSensor(model, sensor, first, findings[3]).flight, "f2");
});

test("refresh retains episode, range and pin across snapshots but drops removed selections", () => {
  const model = makeModel();
  const first = refreshedSelection(model, null);
  assert.equal(first.finding, "z");
  const history = { ...selectSensor(model, sensor, null, findings[5]), flight: "f0", range: "all" };
  assert.deepEqual(refreshedSelection(makeModel(), history), history);
  const missing = refreshedSelection(model, { ...history, flight: "removed" });
  assert.ok(sensor.points.some(point => point.flightId === missing.flight));
  const cached = { ...history, aircraft: "Removed", sensor: "previous" };
  assert.deepEqual(refreshedSelection(model, cached), first);
  const empty = { ...history, aircraft: "Quiet", sensor: null, finding: null, flight: null };
  assert.deepEqual(refreshedSelection(model, empty), empty);
});
