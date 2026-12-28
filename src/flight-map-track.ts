// SPDX-License-Identifier: GPL-3.0-or-later
// Path filtering, height and gradient rules follow SloppyLogExplorer's plotting.py at ba1659f.
import type { SourceInterval } from "./flight-api";

export type Coordinate = [number, number];
export type Rgba = [number, number, number, number];
export type AxisRange = { min: number; max: number };

export interface Fix {
  sourceRow: number;
  latitude: number;
  longitude: number;
  altitudeMeters: number | null;
  packedAltitudeUnit?: "m" | "ft";
}

export interface FlightMapTrack {
  fixes: Fix[];
  x: number[];
  elapsedSeconds: (number | null)[];
  externalAltitudes: (number | null)[] | null;
  externalAltitudeSource: { column: number; metersPerUnit: number } | null;
}

export interface PathPoint {
  sourceRow: number;
  x: number;
  coordinate: Coordinate;
  altitude: number | null;
}

export type ReplayPosition = {
  point?: PathPoint;
  status: "recorded" | "estimated" | "before-first" | "between-fixes" | "after-last" | "off-route";
};

export interface TimelineRow {
  sourceRow: number;
  x: number;
}

export const altitudeFloor = 12;
export const groundPitch = 89.9;

export function relativeLongitude(lon: number, reference: number): number {
  return reference + ((lon - reference + 180) % 360 + 360) % 360 - 180;
}

export function groundDistance(left: Coordinate, right: Coordinate): number {
  const radians = Math.PI / 180;
  const latitude = (right[1] - left[1]) * radians;
  const longitude = (right[0] - left[0]) * radians;
  const value = Math.sin(latitude / 2) ** 2
    + Math.cos(left[1] * radians) * Math.cos(right[1] * radians) * Math.sin(longitude / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, value))));
}

export function initialBearing(first: Coordinate, last: Coordinate): number {
  const radians = Math.PI / 180;
  const [latitude, endLatitude] = [first[1] * radians, last[1] * radians];
  const longitude = (last[0] - first[0]) * radians;
  return Math.atan2(
    Math.sin(longitude) * Math.cos(endLatitude),
    Math.cos(latitude) * Math.sin(endLatitude) - Math.sin(latitude) * Math.cos(endLatitude) * Math.cos(longitude),
  ) / radians;
}

export function lowerBound<T>(values: readonly T[], target: number, key: (value: T) => number): number {
  let left = 0;
  let right = values.length;
  while (left < right) {
    const middle = left + Math.floor((right - left) / 2);
    if (key(values[middle]) < target) left = middle + 1;
    else right = middle;
  }
  return left;
}

const pointX = (point: TimelineRow) => point.x;
const pointRow = (point: { sourceRow: number }) => point.sourceRow;

export function playbackTimeline(track: FlightMapTrack) {
  const timed = track.elapsedSeconds.some(time => time != null);
  let previous = 0;
  let monotonic = true;
  const x = timed ? track.elapsedSeconds.map(time => {
    const next = time == null ? previous : Math.max(0, time);
    if (next < previous) monotonic = false;
    previous = next;
    return next;
  }) : track.x;
  const rows: TimelineRow[] = x.map((x, sourceRow) => ({ x, sourceRow }));
  if (!monotonic) rows.sort((left, right) => left.x - right.x);
  return { x, rows, timed, monotonic };
}

export function nearestRow(rows: readonly TimelineRow[], x: number, scope: AxisRange): number {
  const first = lowerBound(rows, scope.min, pointX);
  const next = Math.max(first, lowerBound(rows, x, pointX));
  const before = rows[next - 1];
  const after = rows[next];
  if (!after || after.x > scope.max || next > first && x - before.x <= after.x - x) {
    return before ? rows[lowerBound(rows, before.x, pointX)].sourceRow : (after?.sourceRow ?? 0);
  }
  return after.sourceRow;
}

export function scopeFor(rows: readonly TimelineRow[], range: AxisRange | null): AxisRange {
  const first = rows[0].x;
  const last = rows.at(-1)!.x;
  const clamp = (x: number) => Math.min(last, Math.max(first, x));
  return range ? { min: clamp(range.min), max: clamp(range.max) } : { min: first, max: last };
}

export function outsideFlight(
  flight: SourceInterval | undefined, sourceRow: number, x: number, timeline: ReturnType<typeof playbackTimeline>,
): boolean {
  if (!flight) return false;
  // Duplicate or reset timestamps can put a different sample at the same replay time.
  if (sourceRow < flight.startSourceRow || sourceRow > flight.endSourceRow) return true;
  // Between samples, use the actual replay axis. The detector and Telemetry can select different clock columns.
  return timeline.timed && timeline.monotonic &&
    (x < timeline.x[flight.startSourceRow] || x > timeline.x[flight.endSourceRow]);
}

export function pathFor(fixes: readonly Fix[], x: readonly number[], scope: AxisRange): PathPoint[][] {
  const reference = fixes[0].longitude;
  const plausible = (left: PathPoint, right: PathPoint) => groundDistance(left.coordinate, right.coordinate) <= 1e6;
  let points = fixes
    .filter(fix => x[fix.sourceRow] >= scope.min && x[fix.sourceRow] <= scope.max)
    .map<PathPoint>(fix => ({
      x: x[fix.sourceRow],
      sourceRow: fix.sourceRow,
      coordinate: [relativeLongitude(fix.longitude, reference), fix.latitude],
      altitude: fix.altitudeMeters,
    }));
  while (points.length >= 3) {
    const filtered = points.filter((point, index) => {
      const left = points[index - 1];
      const right = points[index + 1];
      if (!left) return plausible(point, right) || !plausible(right, points[index + 2]);
      if (!right) return plausible(left, point) || !plausible(points[index - 2], left);
      return plausible(left, point) || plausible(point, right) || !plausible(left, right);
    });
    if (filtered.length === points.length) break;
    points = filtered;
  }
  const parts: PathPoint[][] = [];
  let part: PathPoint[] = [];
  for (const point of points) {
    if (part.length && !plausible(part.at(-1)!, point)) {
      parts.push(part);
      part = [];
    }
    part.push(point);
  }
  parts.push(part);
  return parts.filter(part => part.length >= 2);
}

function interpolate(left: PathPoint, right: PathPoint, x: number): PathPoint {
  const fraction = (x - left.x) / (right.x - left.x);
  return {
    sourceRow: fraction <= 0.5 ? left.sourceRow : right.sourceRow,
    x,
    altitude: left.altitude == null || right.altitude == null
      ? null : left.altitude + (right.altitude - left.altitude) * fraction,
    coordinate: [
      left.coordinate[0] + (relativeLongitude(right.coordinate[0], left.coordinate[0]) - left.coordinate[0]) * fraction,
      left.coordinate[1] + (right.coordinate[1] - left.coordinate[1]) * fraction,
    ],
  };
}

export function flightPosition(parts: readonly PathPoint[][], fixes: readonly Fix[], sourceRow: number, x: number): ReplayPosition {
  if (sourceRow < fixes[0].sourceRow) return { status: "before-first" };
  if (sourceRow > fixes.at(-1)!.sourceRow) return { status: "after-last" };
  for (const part of parts) {
    const index = lowerBound(part, sourceRow, pointRow);
    const left = part[index - 1];
    const right = part[index];
    if (right?.sourceRow === sourceRow) return { status: "recorded", point: right };
    if (left && right && left.x < right.x && left.x <= x && x <= right.x) {
      return { status: "estimated", point: interpolate(left, right, x) };
    }
  }
  const fix = fixes[lowerBound(fixes, sourceRow, pointRow)];
  return { status: fix?.sourceRow === sourceRow ? "off-route" : "between-fixes" };
}

export function recordedAltitude(track: FlightMapTrack, sourceRow: number): number | null {
  if (track.externalAltitudes) return track.externalAltitudes[sourceRow] ?? null;
  return recordedFix(track, sourceRow)?.altitudeMeters ?? null;
}

export function recordedFix(track: FlightMapTrack, sourceRow: number): Fix | undefined {
  const fix = track.fixes[lowerBound(track.fixes, sourceRow, pointRow)];
  return fix?.sourceRow === sourceRow ? fix : undefined;
}

export function altitudeRange(parts: readonly PathPoint[][]): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const part of parts) {
    for (const point of part) {
      if (point.altitude == null) continue;
      min = Math.min(min, point.altitude);
      max = Math.max(max, point.altitude);
    }
  }
  return min <= max ? [min, max] : [0, 0];
}

export function renderedAltitude(point: PathPoint, base: number, exaggerated: boolean): number {
  if (point.altitude == null) return 0;
  return Math.max(0, (point.altitude - base) * (exaggerated ? 5 : 1) + altitudeFloor);
}

export function altitudePixels(meters: number, zoom: number, pitch: number): number {
  const pixelsPerMeter = Math.max(0.12, Math.min(2, 2 ** (zoom - 17) * 0.55));
  const pitchFactor = Math.max(0.25, Math.sin(pitch * Math.PI / 180));
  return meters * pixelsPerMeter * pitchFactor;
}

export function sensorRange(parts: readonly PathPoint[][], values: readonly (number | null)[]): [number, number] | undefined {
  let min = Infinity;
  let max = -Infinity;
  for (const part of parts) {
    for (const point of part) {
      const value = values[point.sourceRow];
      if (value == null) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return min <= max ? [min, max] : undefined;
}

function rgb(hex: string): [number, number, number] {
  const values = Number.parseInt(hex.slice(1), 16);
  return [values >> 16, (values >> 8) & 255, values & 255].map(value => value / 255) as [number, number, number];
}

export function segmentColors(
  values: readonly (number | null)[] | undefined,
  range: readonly [number, number] | undefined,
  midpoint: number | undefined,
  start: string,
  end: string,
  reversed: boolean,
): (left: PathPoint, right: PathPoint) => Rgba {
  if (!values) return () => [0.3333, 0.851, 0.4667, 0.98];
  const [low, high] = range ?? [0, 0];
  const [first, last] = [rgb(start), rgb(end)];
  return (left, right) => {
    const a = values[left.sourceRow];
    const b = values[right.sourceRow];
    if (a == null && b == null) return [0.6118, 0.6392, 0.6863, 0.98];
    const value = a == null ? b! : b == null ? a : (a + b) / 2;
    let ratio = low === high ? 0.5 : (value - low) / (high - low);
    if (midpoint != null && low < midpoint && midpoint < high) {
      ratio = value <= midpoint
        ? 0.5 * (value - low) / (midpoint - low)
        : 0.5 + 0.5 * (value - midpoint) / (high - midpoint);
    }
    ratio = Math.min(1, Math.max(0, ratio));
    if (reversed) ratio = 1 - ratio;
    return [
      first[0] + (last[0] - first[0]) * ratio,
      first[1] + (last[1] - first[1]) * ratio,
      first[2] + (last[2] - first[2]) * ratio,
      0.98,
    ];
  };
}
