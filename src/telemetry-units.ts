import { channelScale, type DisplayScale } from "./display-units.js";
import type { Channel, FlightLog, PlotData } from "./flight-api";
import type { ComparisonInput } from "./log-comparison";

export function channelName(channel: Channel): string {
  const label = channel.label.trim();
  const parts = label.match(/^(.*?)(?:\(([^()]+)\)|\[([^\[\]]+)\])(\.\d+)?$/);
  if (!parts || (parts[2] ?? parts[3]).trim() !== channel.unit?.trim()) return label;
  return `${parts[1].trim()}${parts[4] ?? ""}`;
}

function recordingScales(log: FlightLog) {
  const magnitude = new Map(log.recording.metrics.map(metric =>
    [metric.channelId, Math.max(Math.abs(metric.min.value), Math.abs(metric.max.value))]));
  return new Map(log.channels.map(channel => [channel.id, channelScale(channel, magnitude.get(channel.id))]));
}

export function displayPlot(data: PlotData, scales: ReadonlyMap<number, DisplayScale>): PlotData {
  return {
    ...data,
    series: data.series.map(line => {
      const scale = scales.get(line.channelId);
      if (!scale?.changed) return line;
      return { channelId: line.channelId, values: line.values.map(value => value === null ? null : scale.convert(value)) };
    }),
  };
}

// Keep source rows, selection keys, timing and the cached plot intact. An
// automatic distance scale must cover the largest reading on either trace.
export function telemetryUnits(
  log: FlightLog, comparisons: readonly FlightLog[] = [], inputs: readonly (ComparisonInput | null)[] = [],
  manualGroups: readonly string[][] = [],
) {
  const scales = recordingScales(log);
  const primary = new Map(log.channels.map(channel => [channel.id, channel]));
  const files = inputs.map((input, i) => {
    if (!input) return null;
    const file = comparisons[i];
    const channels = new Map(file.channels.map(channel => [channel.id, channel]));
    const other = recordingScales(file);
    const matches = new Map<number, number>();
    for (const [id, paired] of input.matches) {
      const channel = primary.get(id)!;
      const peer = channels.get(paired)!;
      // An As recorded selection, or an unsupported unit, can make the
      // two values incomparable. Never subtract them or plot them together.
      if (channelScale(channel).unit !== channelScale(peer).unit) continue;
      if (scales.get(id)!.unit !== other.get(paired)!.unit) {
        scales.set(id, channelScale(channel, Infinity));
      }
      matches.set(id, paired);
    }
    return { input, channels, other, matches };
  });
  // A manual distance group can include both long and short recordings.
  // Promote the whole group if one member crossed an automatic threshold.
  for (const labels of manualGroups) {
    const members = log.channels.filter(c => labels.includes(c.label));
    if (!members.some(c => channelScale(c).unit !== scales.get(c.id)!.unit)) continue;
    for (const channel of members) scales.set(channel.id, channelScale(channel, Infinity));
  }
  // Resolve every file after choosing the scale, including files visited
  // before a longer comparison promoted the scale from feet to miles.
  const converted = files.map(file => {
    if (!file?.matches.size) return null;
    const { input, channels, other, matches } = file;
    for (const [id, paired] of matches) {
      if (other.get(paired)!.unit !== scales.get(id)!.unit) {
        other.set(paired, channelScale(channels.get(paired)!, Infinity));
      }
    }
    const formats = new Map([...matches].map(([id, paired]) => [id, other.get(paired)!]));
    return { data: displayPlot(input.data, other), matches, formats };
  });
  return { scales, files: converted };
}
