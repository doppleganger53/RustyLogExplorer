import type { FeatureCollection, LineString, Polygon } from "geojson";
import type { CameraOptions } from "maplibre-gl";

export const imageryTile = {
  z: 14,
  x: 4801,
  y: 6172,
  bounds: [-74.50927734375, 40.49709237269567, -74.4873046875, 40.51379915504413] as [number, number, number, number],
};

const center: [number, number] = [-74.498291, 40.505446];
export const initialCamera: CameraOptions = { center, zoom: 15.92, pitch: 50, bearing: -19 };
export const duration = 28;

function position(east: number, north: number): [number, number] {
  return [center[0] + east / 84_600, center[1] + north / 111_000];
}

export interface FlightSample {
  coordinate: [number, number];
  seconds: number;
  altitude: number;
  rssi: number;
}

const fixes = [
  [-300, -80, 20, -58], [-240, 10, 40, -60], [-130, 100, 92, -62],
  [0, 136, 136, -67], [132, 115, 158, -75], [248, 53, 146, -88],
  [294, -42, 108, -94], [245, -141, 69, -87], [136, -218, 42, -78],
  [-10, -238, 58, -68], [-154, -212, 82, -65], [-252, -167, 53, -61],
  [-300, -80, 20, -58],
];

export const flight: FlightSample[] = fixes.map(([east, north, altitude, rssi], index) => ({
  coordinate: position(east, north),
  seconds: duration * index / (fixes.length - 1),
  altitude,
  rssi,
}));

export function sampleAt(seconds: number): FlightSample {
  const offset = seconds * (flight.length - 1) / duration;
  const index = Math.min(flight.length - 2, Math.floor(offset));
  const [start, end] = [flight[index], flight[index + 1]];
  const interpolate = (a: number, b: number) => a + (b - a) * (offset - index);
  return {
    coordinate: [interpolate(start.coordinate[0], end.coordinate[0]), interpolate(start.coordinate[1], end.coordinate[1])],
    altitude: interpolate(start.altitude, end.altitude),
    rssi: interpolate(start.rssi, end.rssi),
    seconds,
  };
}

type RGB = [number, number, number];
const signalColors: [number, RGB][] = [
  [-95, [1, 0.34, 0.28]], [-77, [1, 0.76, 0.33]], [-58, [0.27, 0.91, 0.75]],
];

export function signalColor(rssi: number): RGB {
  const [low, high] = rssi < signalColors[1][0] ? signalColors.slice(0, 2) : signalColors.slice(1);
  const weight = Math.min(1, Math.max(0, (rssi - low[0]) / (high[0] - low[0])));
  return [0, 1, 2].map(channel => low[1][channel] + weight * (high[1][channel] - low[1][channel])) as RGB;
}

const gridCoordinates = Array.from({ length: 25 }, (_, index) => (index - 12) * 100);
export const grid: FeatureCollection<LineString> = {
  type: "FeatureCollection",
  features: gridCoordinates.flatMap(offset => [
    [position(offset, -1200), position(offset, 1200)],
    [position(-1200, offset), position(1200, offset)],
  ].map(coordinates => ({
    type: "Feature",
    properties: { major: offset % 500 === 0 },
    geometry: { type: "LineString", coordinates },
  }))),
};

export interface ReceptionCell {
  id: string;
  label: string;
  base: number;
  top: number;
  rssi: number;
  color: string;
}

const footprint = [position(14, -93), position(66, -93), position(66, -41), position(14, -41), position(14, -93)];

export const cells: FeatureCollection<Polygon, ReceptionCell> = {
  type: "FeatureCollection",
  features: [
    { id: "low", label: "Lower cell", base: 20, top: 72, rssi: -66, color: "#69cafa" },
    { id: "high", label: "Upper cell", base: 114, top: 166, rssi: -88, color: "#f1a851" },
  ].map(properties => ({
    type: "Feature",
    id: properties.id,
    properties,
    geometry: { type: "Polygon", coordinates: [footprint] },
  })),
};
