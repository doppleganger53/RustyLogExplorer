import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createGroupingOverrides,
  groupChannels,
  resetGrouping,
  resolveChannelGroups,
  ungroupChannels,
} from "../test-results/js/channel-grouping.js";

function channel(id, label, unit) {
  return { id, label: unit && !label.endsWith(")") ? `${label}(${unit})` : label, unit };
}

function seriesFor(channels, values) {
  return channels.map(({ id }, index) => ({ channelId: id, values: values[index] }));
}

function groupSummary(groups) {
  return groups.map(({ kind, channelIds }) => [kind, channelIds]);
}

test("the acceptance fixture shares temperature and current scales but splits cell and pack voltage", () => {
  const fixture = readFileSync(new URL("../fixtures/grouping.csv", import.meta.url), "utf8").trim();
  const [header, ...rows] = fixture.split(/\r?\n/).map((row) => row.split(","));
  const channels = header.slice(1).map((label, index) => channel(index + 1, label, label.match(/\(([^)]+)\)$/)?.[1]));
  const values = channels.map(({ id }) => rows.map((row) => row[id] === "" ? null : Number(row[id])));
  const series = seriesFor(channels, values);
  for (const line of series) Object.freeze(line.values);
  const groups = resolveChannelGroups(channels, series, createGroupingOverrides());

  assert.deepEqual(groupSummary(groups), [["auto", [1, 2]], ["single", [3]], ["single", [4]], ["auto", [5, 6]]]);
  assert.deepEqual(groups.map(({ title }) => title), ["°C group", "Cell(V)", "Pack(V)", "A group"]);
  assert.equal(series[1].values[3], null);
  assert.equal(series[5].values[4], 32.5);
});

test("automatic grouping checks every pair and keeps plotted order", () => {
  const channels = [channel(2, "middle", "A"), channel(1, "low", "A"), channel(3, "high", "A")];
  const series = seriesFor(channels, [[10.5], [10], [11.01]]);
  assert.deepEqual(
    groupSummary(resolveChannelGroups(channels, series, createGroupingOverrides())),
    [["auto", [2, 1]], ["single", [3]]],
  );
});

test("automatic grouping uses finite full-recording ranges and exact nonempty units", () => {
  const channels = [
    channel(5, "left", "°C"), channel(2, "right", "°C"), channel(4, "different", "C"),
    channel(9, "unitless", null), channel(6, "also unitless", ""), channel(3, "missing", "°C"),
  ];
  const withoutSpike = [[20, null, 21], [20.25, Infinity, 22], [20, 21, 22], [20, 21, 22], [20, 21, 22], [null, NaN, -Infinity]];
  const overrides = createGroupingOverrides();
  const groups = resolveChannelGroups(channels, seriesFor(channels, withoutSpike), overrides);
  assert.deepEqual(groupSummary(groups), [["auto", [5, 2]], ["single", [4]], ["single", [9]], ["single", [6]], ["single", [3]]]);

  const withSpike = withoutSpike.map((values, index) => index === 1 ? [...values, 100] : values);
  assert.deepEqual(
    groupSummary(resolveChannelGroups(channels, seriesFor(channels, withSpike), overrides)),
    channels.map(({ id }) => ["single", [id]]),
  );
});

test("bracketed units and duplicate suffixes keep separate axes as in SloppyLogExplorer", () => {
  const channels = ["RX(V)", "RX(V).1", "Aux [V]", "Other(V)"].map((label, id) => ({ id, label, unit: "V" }));
  const values = channels.map(() => [5, 6]);
  assert.deepEqual(groupSummary(resolveChannelGroups(channels, seriesFor(channels, values), createGroupingOverrides())),
    [["auto", [0, 3]], ["single", [1]], ["single", [2]]]);
});

test("magnitude and gap thresholds are inclusive", () => {
  const channels = [channel(0, "first", "V"), channel(1, "second", "V")];
  const count = (left, right) => resolveChannelGroups(channels, seriesFor(channels, [left, right]), createGroupingOverrides()).length;

  assert.equal(count([0, 4], [1, 10]), 1);
  assert.equal(count([0, 4], [1, 10.01]), 2);
  assert.equal(count([18, 20], [22, 24]), 1);
  assert.equal(count([18, 20], [22.01, 24.01]), 2);
  assert.equal(count([-1, 1], [-0.5, 1.5]), 1);
});

test("manual mixed-unit overrides win over auto grouping, isolates, and regroup only chosen members", () => {
  const a = channel(1, "pack", "V");
  const b = channel(2, "motor", "A");
  const c = channel(3, "receiver", "A");
  const d = channel(4, "temperature", "°C");
  const channels = [a, b, c, d];
  const series = seriesFor(channels, [[16, 16.5], [8, 9], [8.5, 9.5], [50, 55]]);
  const overrides = createGroupingOverrides();
  const resolve = () => resolveChannelGroups(channels, series, overrides);

  ungroupChannels(overrides, [b]);
  assert.deepEqual(groupSummary(resolve()), channels.map(({ id }) => ["single", [id]]));
  groupChannels(overrides, [a, b, c]);
  assert.equal(resolve()[0].title, "Grouped axis");
  assert.deepEqual(groupSummary(resolve()), [["manual", [1, 2, 3]], ["single", [4]]]);

  groupChannels(overrides, [b, d]);
  assert.deepEqual(groupSummary(resolve()), [["manual", [1, 3]], ["manual", [2, 4]]]);
  ungroupChannels(overrides, [b]);
  assert.deepEqual(groupSummary(resolve()), [["manual", [1, 3]], ["single", [2]], ["single", [4]]]);

  resetGrouping(overrides);
  assert.deepEqual(groupSummary(resolve()), [["single", [1]], ["auto", [2, 3]], ["single", [4]]]);
});

test("overrides survive hidden members and different channel IDs in a later log", () => {
  const original = [channel(1, "pack", "V"), channel(2, "motor", "A"), channel(3, "receiver", "A")];
  const overrides = createGroupingOverrides();
  groupChannels(overrides, original);
  const initial = resolveChannelGroups(original, [], overrides);

  const newPack = channel(11, "pack", "V");
  const newMotor = channel(18, "motor", "A");
  const unrelated = channel(3, "another channel", "V");
  const fewer = resolveChannelGroups([newPack, unrelated, newMotor], [], overrides);
  assert.deepEqual(groupSummary(fewer), [["manual", [11, 18]], ["single", [3]]]);
  assert.equal(fewer[0].id, initial[0].id);
  assert.deepEqual(groupSummary(resolveChannelGroups([newPack], [], overrides)), [["single", [11]]]);

  const newReceiver = channel(21, "receiver", "A");
  assert.deepEqual(
    groupSummary(resolveChannelGroups([newPack, newMotor, newReceiver], [], overrides)),
    [["manual", [11, 18, 21]]],
  );
  ungroupChannels(overrides, [newMotor]);
  const newEquivalent = [channel(50, "motor", "A"), channel(51, "second current", "A")];
  assert.deepEqual(
    groupSummary(resolveChannelGroups(newEquivalent, seriesFor(newEquivalent, [[12, 13], [12, 13]]), overrides)),
    [["single", [50]], ["single", [51]]],
  );
});
