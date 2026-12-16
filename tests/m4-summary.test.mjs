import assert from "node:assert/strict";
import test from "node:test";
import { collections, countCaption, overview, recordCells, searchGroups, stagedSettingCount } from "../test-results/js/models/overview-model.js";

const field = (path, value, section = "Mixes") => ({ path, value, section });
const node = (id, label, kind) => ({ id, label, kind });
const graph = {
  nodes: [
    node("mixes[0]", "Split", "mix"), node("mixes[1]", "Split", "mix"),
    node("channels[10]", "CH11", "output"), node("channels[1]", "CH2", "output"),
    node("stick:e", "Elevator", "control"),
  ],
  links: [
    { from: "stick:e", to: "mixes[0]", role: "value", status: "resolved" },
    { from: "mixes[0]", to: "channels[1]", role: "destination", status: "resolved" },
    { from: "mixes[0]", to: "channels[10]", role: "destination", status: "unresolved" },
  ],
  coverage: { decodedMixes: 2, partialMixes: [] },
};
const model = {
  settings: [
    field("mixes.count", "2"), field("mixes[0].name", "Split"), field("mixes[0].operation", "Add"),
    field("mixes[0].actions[0].weight", "50"), field("mixes[0].actions[1].weight", "50"),
    field("mixes[0].active_condition", "Gate"), field("mixes[1].name", "Split"),
    field("channels[1].name", "Wing", "Outputs"), field("channels[1].limit_min", "-80%", "Outputs"),
    field("channels[1].limit_max", "95%", "Outputs"), field("channels[1].center", "2%", "Outputs"),
    field("channels[1].invert", "On", "Outputs"), field("functions.count", "0", "Special functions"),
  ],
  signalGraph: graph, physicalSources: {},
  telemetryCoverage: { state: "unread" },
};

test("missing collections are unread, verified zero and incomplete lists stay distinct", () => {
  const view = overview(model);
  assert.equal(countCaption(view, "functions"), "0");
  assert.equal(countCaption(view, "logic_switches"), "Unread");
  assert.equal(countCaption(view, "telemetry.sensors"), "Unread");
  assert.equal(countCaption(view, "mixes"), "2");
  const partial = overview({ ...model,
    signalGraph: { ...graph, coverage: { decodedMixes: 1 } },
    telemetryCoverage: { state: "partial", decodedRecords: 0, declaredRecords: 4 },
  });
  assert.equal(countCaption(partial, "mixes"), "1 of 2 · partial");
  assert.equal(countCaption(partial, "telemetry.sensors"), "0 of 4 · partial");
});

test("list cells preserve implicit sticks, destination order, repeated weights and direction", () => {
  const view = overview(model);
  function row(root, id) {
    return recordCells(view, collections.find(c => c.root === root), id, view.records.get(root).get(id));
  }
  assert.deepEqual(row("mixes", "mixes[0]"), ["M1 · Split", "Elevator", "CH2 · Wing, CH11 · unresolved", "Add", "50 · 50", "Gate"]);
  assert.deepEqual(row("channels", "channels[1]"), ["CH2", "Wing", "-80% … 95%", "Reversed", "2%"]);
});

test("search keeps duplicate names, exact field jumps and staged output names distinct", () => {
  const view = overview(model);
  const matches = searchGroups(view, " sPLIt ");
  assert.deepEqual(matches.get("Mixes").map(r => r.id), ["mixes[0]", "mixes[1]"]);
  assert.deepEqual(matches.get("Settings · Mixes").map(r => r.field), ["mixes[0].name", "mixes[1].name"]);
  assert.equal(searchGroups(view, "wing").get("Outputs")[0].id, "channels[1]");
  assert.equal(searchGroups(view, "  ").size, 0);
});

test("per-destination weights and verified switch positions stay visible in the List", () => {
  const view = overview({ ...model,
    settings: [field("mixes[0].weights[0]", "45"), field("mixes[0].weights[1]", "-25"),
      field("mixes[0].active_condition", "Switch position 1 (options 1)")],
    physicalSources: { "mixes[0].active_condition": { control: { name: "SA" }, position: "middle", inverted: true } },
  });
  const row = recordCells(view, collections.find(c => c.root === "mixes"), "mixes[0]", view.records.get("mixes").get("mixes[0]"));
  assert.deepEqual(row.slice(-2), ["45 · -25", "SA middle · inverted"]);
});

test("Summary counts staged settings independently of the regenerated header", () => {
  const staged = ["header.crc", "header.payload_length", "telemetry.sensors[1].application_id",
    "telemetry.sensors[2].application_id"].map(path => ({ path }));
  assert.equal(stagedSettingCount({ staged }), 2);
});

test("Free mix weight actions keep their own activation and ordered rates across intervening curves", () => {
  const first = "mixes[0].actions[0]";
  const curve = "mixes[0].actions[1].curve";
  const last = "mixes[0].actions[2]";
  const settings = [
    field("mixes[0].active_condition", "Gate"),
    field(first + ".active_condition", "Cruise"), field(first + ".weight", "70"),
    field(first + ".rates[0].condition", "Switch position 0"), field(first + ".rates[0].value", "35"),
    field(first + ".rates[1].condition", "Landing"), field(first + ".rates[1].value", "-30"),
    field(curve + ".rates[0].condition", "Other"), field(curve + ".rates[0].curve", "Expo"),
    field(last + ".active_condition", "Switch position 4"), field(last + ".weight", "70"),
    field(last + ".rates[0].condition", "Landing"), field(last + ".rates[0].value", "0"),
  ];
  const view = overview({ ...model, settings, physicalSources: {
    [first + ".rates[0].condition"]: { control: { name: "SA" }, position: "up" },
    [last + ".active_condition"]: { control: { name: "SB" }, position: "middle", inverted: true },
  } });
  const row = recordCells(view, collections.find(c => c.root === "mixes"), "mixes[0]", settings);
  assert.deepEqual(row.slice(-2), [
    "Action 1 · Default 70%\nSA up → 35%\nLanding → -30%\nAction 3 · Default 70%\nLanding → 0%",
    "Gate\nAction 1 · Cruise\nAction 3 · SB middle · inverted",
  ]);
});

test("Free mix List distinguishes unset conditions from incomplete rate and activation fields", () => {
  const action = "mixes[0].actions[0]";
  const settings = [
    field(action + ".weight", "70"),
    { ...field(action + ".rates[0].condition", "None"), typed: { type: "absent" } },
    field(action + ".rates[0].value", "35"), field(action + ".rates[1].value", "Variable 2"),
    field(action + ".rates[2].condition", "Landing"),
  ];
  const view = overview({ ...model, settings });
  const row = recordCells(view, collections.find(c => c.root === "mixes"), "mixes[0]", settings);
  assert.deepEqual(row.slice(-2), [
    "Action 1 · Default 70%\nUnset → 35%\nUnread → Variable 2\nLanding → Unread",
    "Action 1 · Unread",
  ]);
});

test("flight mode numbering matches the selector and rate conditions stay searchable in saved order", () => {
  const mix = "mixes[0]";
  const rates = mix + ".rates";
  const settings = [field("flight_modes[0].name", "Cruise", "Flight modes"), field(mix + ".weight", "70"),
    field(rates + "[0].condition", "Switch position 1"), field(rates + "[0].value", "35"),
    field(rates + "[1].condition", "Switch position 4"), field(rates + "[1].value", "80")];
  const view = overview({ ...model, settings, physicalSources: {
    [rates + "[0].condition"]: { control: { name: "SA" }, position: "middle", inverted: true },
    [rates + "[1].condition"]: { control: { name: "SB" }, position: "middle", uncertainty: "radio_configuration" },
  } });
  const row = (root, id) => recordCells(view, collections.find(c => c.root === root), id, view.records.get(root).get(id));
  assert.equal(row("flight_modes", "flight_modes[0]")[0], "FM0 · Cruise");
  assert.equal(row("mixes", mix)[4], "Default 70%\nSA middle · inverted → 35%\nSB middle (verify) → 80%");
  assert.deepEqual(searchGroups(view, "sb middle").get("Settings · Mixes"),
    [{ field: rates + "[1].condition", label: "SB middle (verify)" }]);
});
