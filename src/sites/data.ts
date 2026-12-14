// SPDX-License-Identifier: GPL-3.0-or-later

export type Grid = 2 | 5;
export type HeightSource = "gps" | "altitude";
export type Period = "day" | "month";
export type LatLng = [latitude: number, longitude: number];
export type LngLat = [longitude: number, latitude: number];
export type GroundReading = [east: number, north: number, value: number, samples: number];
export type GroundCell = [...GroundReading, recordings: number];
export type VolumeReading = [east: number, north: number, band: number, value: number, samples: number];
export type Cube = [...VolumeReading, recordings: number, lastSeen?: string];
export type Range = [number, number];
export type Bounds = [minEast: number, maxEast: number, minNorth: number, maxNorth: number];

export interface Coverage {
  eligibleRecordings: number;
  eligibleReadings: number;
  gps: { recordings: number; readings: number };
  altitude: { recordings: number; readings: number };
}

export interface CombinedGround {
  status: string;
  message?: string;
  telemetry_label: string;
  telemetry_unit: string;
  cell_size_m: Grid;
  auto_color_range?: Range;
  value_min?: number | null;
  value_max?: number | null;
  reference_range_min?: number | null;
  reference_range_max?: number | null;
  logs_used: number;
  logs_considered: number;
  missing_channel_count?: number;
  missing_reference_count?: number;
  invalid_reference_sample_count?: number;
  clamped_reference_sample_count?: number;
  off_site_sample_count?: number;
  date_inferred_count?: number;
  error_count?: number;
  viewport_focus?: { latitude: number; longitude: number; radius_m: number };
  cells: {
    latitude: number;
    longitude: number;
    value: number;
    sample_count: number;
    flight_count: number;
    polygon?: LngLat[];
  }[];
}

export interface CombinedVolume {
  origin: LngLat;
  cell_size_m: Grid;
  cubes: Cube[];
  coverage: Coverage;
}

export interface HistoryRecording {
  id: number;
  date: string;
  model: string;
  inferred: boolean;
  dateSource: string;
}

export interface HistoryDataset {
  logs: (HistoryRecording & { grids: Record<Grid, Record<string, GroundReading[]>> })[];
  siteBounds: Bounds | null;
  gridOrigin: LatLng;
  counts: Record<string, number>;
}

export interface HistoryVolume {
  logs: (HistoryRecording & { cubes: VolumeReading[]; coverage: Coverage })[];
}

export const heightLabels = { gps: "GPS altitude", altitude: "Altitude" };
export const millisecondsPerDay = 86_400_000;
export const calendarDay = (date: string) => Date.parse(date) / millisecondsPerDay;
export const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format;
export const quantity = (value: number, noun: string) => `${format(value)} ${noun}${value === 1 ? "" : "s"}`;

const metresPerDegree = Math.PI * 6371008.8 / 180;
export function groundCells(data: CombinedGround, [lat, lng]: LatLng): GroundCell[] {
  const metresPerLongitude = metresPerDegree * Math.cos(lat * Math.PI / 180);
  const edge = data.cell_size_m;
  return data.cells.map(({ latitude, longitude, value, sample_count, flight_count }): GroundCell => [
    Math.round((((longitude - lng + 540) % 360) - 180) * metresPerLongitude / edge),
    Math.round((latitude - lat) * metresPerDegree / edge), value, sample_count, flight_count,
  ]).sort(([ax, ay], [bx, by]) => ax - bx || ay - by);
}

export function colorFor([low, high]: Range, reverse: boolean, history: boolean) {
  const colors = history ? [[220, 68, 68], [237, 197, 73], [54, 174, 129]]
    : [[220, 38, 38], [250, 204, 21], [22, 163, 74]];
  if (reverse) colors.reverse();
  return (value: number) => {
    const scaled = Math.max(0, Math.min(2, (2 * (value - low)) / (high - low)));
    const index = Math.min(1, Math.floor(scaled));
    const rgb = colors[index].map((c, k) => Math.round(c + (colors[index + 1][k] - c) * (scaled - index)));
    return `rgb(${rgb.join(",")})`;
  };
}
