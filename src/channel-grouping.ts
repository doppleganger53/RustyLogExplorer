import type { Channel, PlotData } from "./flight-api";
import type { DisplayScale } from "./display-units";

export interface GroupingOverrides {
  manualGroups: string[][];
  separate: Set<string>;
}

export interface ChannelGroup {
  id: string;
  title: string;
  channelIds: number[];
  kind: "auto" | "manual" | "single";
}

type ValueRange = { min: number; max: number };

export function createGroupingOverrides(): GroupingOverrides {
  return { manualGroups: [], separate: new Set() };
}

function removeManualMembers(overrides: GroupingOverrides, labels: Set<string>): void {
  overrides.manualGroups = overrides.manualGroups
    .map((group) => group.filter((label) => !labels.has(label)))
    .filter((group) => group.length >= 2);
}

export function groupChannels(overrides: GroupingOverrides, channels: readonly Channel[]): void {
  const labels = new Set(channels.map((channel) => channel.label));
  if (labels.size < 2) return;

  removeManualMembers(overrides, labels);
  overrides.manualGroups.push([...labels]);
  for (const label of labels) overrides.separate.delete(label);
}

export function ungroupChannels(overrides: GroupingOverrides, channels: readonly Channel[]): void {
  const labels = new Set(channels.map((channel) => channel.label));
  removeManualMembers(overrides, labels);
  for (const label of labels) overrides.separate.add(label);
}

export function resetGrouping(overrides: GroupingOverrides): void {
  overrides.manualGroups = [];
  overrides.separate.clear();
}

function fullRange(values: readonly (number | null)[]): ValueRange | undefined {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return min <= max ? { min, max } : undefined;
}

function rangesAreSimilar(left: ValueRange, right: ValueRange): boolean {
  const leftMagnitude = Math.max(Math.abs(left.min), Math.abs(left.max), 1);
  const rightMagnitude = Math.max(Math.abs(right.min), Math.abs(right.max), 1);
  const ratio = Math.max(leftMagnitude, rightMagnitude) / Math.min(leftMagnitude, rightMagnitude);
  if (ratio > 2.5) return false;

  const gap = Math.max(left.min, right.min) - Math.min(left.max, right.max);
  const tolerance = Math.max(
    left.max - left.min,
    right.max - right.min,
    leftMagnitude * 0.05,
    rightMagnitude * 0.05,
    1,
  );
  return gap <= tolerance;
}

function axisUnit(label: string): string | undefined {
  // The reference chart reads a trailing parenthesized unit on the display label.
  // Inspector metadata also recognizes bracketed units and disambiguated headers.
  return /\(([^()]+)\)\s*$/.exec(label)?.[1].trim() || undefined;
}

function describeGroup(
  members: readonly Channel[],
  kind: ChannelGroup["kind"],
  display: (channel: Channel) => string,
  labels = members.map((channel) => channel.label),
): ChannelGroup {
  const [first] = members;
  const firstUnit = axisUnit(display(first));
  const commonUnit = firstUnit && members.every((channel) => axisUnit(display(channel)) === firstUnit) ? firstUnit : null;
  const title = kind === "single" ? display(first) : commonUnit ? `${commonUnit} group` : "Grouped axis";
  return { id: `${kind}:${JSON.stringify(labels)}`, title, channelIds: members.map((channel) => channel.id), kind };
}

export function resolveChannelGroups(
  channels: readonly Channel[],
  series: readonly PlotData["series"][number][],
  overrides: GroupingOverrides,
  scales?: ReadonlyMap<number, DisplayScale>,
): ChannelGroup[] {
  const display = (channel: Channel) => scales?.get(channel.id)?.label(channel.label) ?? channel.label;
  const groups: ChannelGroup[] = [];
  const claimed = new Set<number>();
  const byLabel = new Map(channels.map((channel) => [channel.label, channel]));
  const order = new Map(channels.map((channel, index) => [channel.id, index]));

  for (const labels of overrides.manualGroups) {
    const members = labels
      .map((label) => byLabel.get(label))
      .filter((channel): channel is Channel => channel !== undefined && !claimed.has(channel.id));
    if (members.length < 2) continue;
    groups.push(describeGroup(members, "manual", display, labels));
    for (const channel of members) claimed.add(channel.id);
  }

  const values = new Map(series.map((line) => [line.channelId, line.values]));
  const eligible = channels.flatMap((channel) => {
    const unit = axisUnit(display(channel));
    if (claimed.has(channel.id) || overrides.separate.has(channel.label) || !unit) return [];
    const range = fullRange(values.get(channel.id) ?? []);
    return range ? [{ channel, range, unit }] : [];
  });
  for (const first of eligible) {
    if (claimed.has(first.channel.id)) continue;
    const members = [first];
    claimed.add(first.channel.id);
    for (const candidate of eligible) {
      if (claimed.has(candidate.channel.id) || candidate.unit !== first.unit) continue;
      if (members.every((member) => rangesAreSimilar(member.range, candidate.range))) {
        members.push(candidate);
        claimed.add(candidate.channel.id);
      }
    }
    groups.push(describeGroup(members.map((member) => member.channel), members.length > 1 ? "auto" : "single", display));
  }

  for (const channel of channels) {
    if (!claimed.has(channel.id)) groups.push(describeGroup([channel], "single", display));
  }
  // The first member owns the track position, including for manually ordered groups.
  return groups.sort((left, right) => order.get(left.channelIds[0])! - order.get(right.channelIds[0])!);
}
