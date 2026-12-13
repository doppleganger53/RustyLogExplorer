import assert from "node:assert/strict";
import test from "node:test";
import { branches, dependencyIndex, fieldCaption } from "../test-results/js/models/dependency-model.js";

function model(settings, edges = [], isolated = []) {
  const paths = new Set([...isolated, ...edges.flatMap(({ from, to }) => [from, to])]);
  return dependencyIndex({
    settings: Object.entries(settings).map(([path, value]) => ({ path, value })),
    graph: { nodes: [...paths].map(path => ({ path, label: "Legacy display label" })), edges, coverage: [] },
  });
}

test("use saved names, paths and slots even when names look like paths", () => {
  const timer = "timers[0]";
  const first = "telemetry.sensors[0]";
  const second = "telemetry.sensors[1]";
  const firstWidget = "screens[0].widgets[1]";
  const secondWidget = "screens[1].widgets[1]";
  const index = model({
    [timer + ".name.preceding_bytes"]: "1 byte", [timer + ".name"]: "Time (timers[1])",
    [timer + ".start_condition"]: "Telemetry slot 1", [first + ".name"]: "Repeated", [second + ".name"]: "Repeated",
    [firstWidget + ".key"]: "Value", [secondWidget + ".key"]: "Value",
  }, [
    { from: firstWidget, to: timer, field: firstWidget + ".source", status: "resolved" },
    { from: timer, to: second, field: timer + ".start_condition", status: "resolved" },
  ], [first, secondWidget]);
  const selected = index.objects.get(index.initial);
  assert.equal(selected.path, timer);
  assert.equal(selected.name, "Time (timers[1])");
  assert.equal(selected.setting, timer + ".name");
  assert.equal(selected.outgoing[0].caption, "Start condition");
  assert.equal(selected.outgoing[0].to, second);
  assert.equal(selected.incoming[0].from, firstWidget);
  assert.equal(index.objects.get(firstWidget).context, "Screen 1 · Widget 2");
  assert.equal(index.objects.get(secondWidget).context, "Screen 2 · Widget 2");
  assert.deepEqual(index.groups.get("Sensors").map(n => [n.name, n.context, n.incoming.length]), [
    ["Repeated", "Sensor · Slot 0", 0], ["Repeated", "Sensor · Slot 1", 1],
  ]);
});

test("output labels use radio numbers even for named and disconnected outputs", () => {
  const index = model({ "channels[0].name": "", "channels[2].name": "Rudder", "channels[10].name": "" }, [],
    ["channels[10]", "channels[2]", "channels[0]"]);
  assert.deepEqual(index.groups.get("Outputs").map(n => [n.name, n.context]), [
    ["CH1", "Output · Slot 0"], ["Rudder", "Output · CH3"], ["CH11", "Output · Slot 10"],
  ]);
  assert.match(index.objects.get("channels[2]").search, /slot 2/);
  assert.equal(fieldCaption({ from: "mixes[0]", field: "mixes[0].channels[0].index" }), "Destination 1");
  assert.equal(fieldCaption({ from: "logic_switches[1]", field: "logic_switches[1].values[0]" }), "Input 1");
});

test("trainer channels keep their own slots and referring settings separate from radio outputs", () => {
  const trainer = "trainer.channels[0]";
  const field = trainer + ".active_condition";
  const index = model({ "trainer.mode": "Master", [trainer + ".mode"]: "Replace", [field]: "Logic switch slot 1" }, [
    { from: trainer, to: "logic_switches[1]", field, status: "resolved" },
  ], ["trainer", "channels[0]"]);
  const row = index.objects.get(trainer);
  assert.equal(row.name, "Trainer channel · Slot 0");
  assert.equal(row.group, "Trainer channels");
  assert.equal(row.outgoing[0].caption, "Active condition");
  assert.ok(row.settingPaths.includes(field));
  assert.ok(!index.objects.get("trainer").settingPaths.includes(field));
  assert.equal(index.objects.get("channels[0]").name, "CH1");
});

test("unrecognized layouts fall back to the screen slot and keep the exact setting", () => {
  const index = dependencyIndex({
    settings: [
      { path: "screens[0].layout", access: "Read only", value: "2x2" },
      { path: "screens[1].layout", access: "Unresolved enum", value: "42" },
    ],
    graph: { nodes: [{ path: "screens[0]" }, { path: "screens[1]" }], edges: [], coverage: [] },
  });
  assert.deepEqual(index.groups.get("Screens").map(n => [n.name, n.context, n.setting]), [
    ["Screen 1", "2x2", "screens[0].layout"], ["Screen 2", "Slot 1", "screens[1].layout"],
  ]);
});

test("blank names use a readable fallback while other saved names retain spaces", () => {
  const index = model({ "channels[0].name": "  ", "channels[1].name": "  Left " }, [], ["channels[0]", "channels[1]"]);
  assert.equal(index.objects.get("channels[0]").name, "CH1");
  assert.equal(index.objects.get("channels[1]").name, "  Left ");
});

test("parallel references retain both settings, cycles remain one hop, unknown targets are distinct from missing ones", () => {
  const from = "timers[0]";
  const to = "telemetry.sensors[1]";
  const index = model({}, [
    { from, to, field: from + ".start_condition", status: "resolved" },
    { from, to, field: from + ".reset_condition", status: "resolved" },
    { from: to, to: from, field: to + ".reset_source", status: "resolved" },
    { from, to: "lua.sources[3]", field: from + ".counting_source", status: "unresolved" },
    { from: "timers[1]", to: "telemetry.sensors[44]", field: "timers[1].start_condition", status: "missing" },
  ]);
  const timer = index.objects.get(from);
  const outgoing = branches(timer, "outgoing");
  assert.deepEqual(outgoing.map(([key]) => key), [to, "lua.sources[3]"]);
  assert.deepEqual(outgoing[0][1].map(l => l.caption), ["Start condition", "Reset condition"]);
  assert.equal(branches(timer, "incoming")[0][0], to);
  assert.equal(index.unresolved.length, 1);
  assert.equal(index.objects.get("lua.sources[3]").context, "Unresolved · Slot 3");
  assert.equal(index.objects.get("telemetry.sensors[44]").status, "missing");
  assert.equal(index.objects.get("telemetry.sensors[44]").setting, undefined);
});
