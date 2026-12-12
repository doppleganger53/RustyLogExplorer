// The track, measurement marks and site bins remain in metres, including
// when distance and altitude use different display units.
import { channelQuantity, channelScale, displayScale, type DisplayScale } from "./display-units.js";
import type { Channel } from "./flight-api";
import { recordedFix, type FlightMapTrack } from "./flight-map-track.js";

// A short replay sample and a long color scale may use different distance
// units. Determine collisions once across sensors, independent of magnitude.
export function mapChannelLabels(channels: Channel[]) {
  const labels = channels.map(channel => channelScale(channel).label(channel.label));
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const qualifiers = new Map(channels.map((channel, i) =>
    [channel.id, counts.get(labels[i])! > 1 ? ` · recorded ${channel.unit}` : ""]));
  return (channel: Channel, scale: DisplayScale) => scale.label(channel.label) + qualifiers.get(channel.id);
}

export function mapDistance(meters: number, decimals?: number): string {
  const scale = displayScale("distance", "m", Math.abs(meters));
  // For fixed mi or km, small grid cells still need distinct labels.
  const value = scale.unit === "mi" || scale.unit === "km" ? scale.format(meters)
    : decimals == null ? String(Number(scale.format(meters, 2))) : scale.format(meters, decimals);
  return `${value} ${scale.unit}`;
}

export function heightBand(band: number, edge: number, separator = " to "): string {
  const scale = displayScale("altitude", "m");
  const limit = (z: number) => Number(scale.format(z * edge, 2));
  return `${limit(band)}${separator}${limit(band + 1)} ${scale.unit}`;
}

export function mapReading(scale: DisplayScale, value: number): string {
  return scale.changed ? scale.format(value) : Number(value.toPrecision(8)).toString();
}

export function differenceScale(channel: string, reference: string, unit: string, magnitude: number): DisplayScale {
  if (channelQuantity({ label: channel }) !== channelQuantity({ label: reference })) {
    return channelScale({ label: "", unit });
  }
  const scale = channelScale({ label: channel, unit }, magnitude);
  // A 10 °C difference maps to 18 °F, without the temperature origin.
  const zero = scale.convert(0);
  if (!zero) return scale;
  const convert = (value: number) => scale.convert(value) - zero;
  return {
    ...scale, convert, invert: value => scale.invert(value + zero),
    format: (value, decimals) => scale.formatDisplay(convert(value), decimals),
  };
}

export function replayAltitude(
  track: FlightMapTrack, channels: ReadonlyMap<number, Channel>, row: number, meters: number,
): string {
  const source = track.externalAltitudeSource;
  const channel = source && channels.get(source.column);
  const packed = source ? undefined : recordedFix(track, row)?.packedAltitudeUnit;
  // Undo only the normalization used for drawing. Missing unit metadata is
  // not permission to substitute the renderer's metre fallback for the log.
  const raw = meters / (source?.metersPerUnit ?? (packed === "ft" ? 0.3048 : 1));
  const scale = channel ? channelScale(channel) : displayScale("altitude", packed ?? "");
  return `${mapReading(scale, raw)} ${scale.unit}`.trimEnd();
}
