// SPDX-License-Identifier: GPL-3.0-or-later
// Screen projection, guides and path accent adapt SloppyLogExplorer's
// gps_map_renderer.py at ba1659f.
import type { Map as MapLibreMap } from "maplibre-gl";
import { altitudePixels } from "./flight-map-track";
import type { Coordinate, PathPoint, Rgba } from "./flight-map-track";

export type ScreenPosition = [x: number, y: number];
export type ProjectFlightPoint = (coordinate: Coordinate, altitude: number) => ScreenPosition | null;

export interface FlightGeometry {
  parts: readonly PathPoint[][];
  altitude: (point: PathPoint) => number;
  color: (left: PathPoint, right: PathPoint) => Rgba;
}

interface ScreenPoint {
  ground: ScreenPosition | null;
  air: ScreenPosition | null;
  point: PathPoint;
}

interface PathBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function colorString([red, green, blue]: Rgba) {
  return `rgb(${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)})`;
}

function stroke(context: CanvasRenderingContext2D, positions: readonly (ScreenPosition | null)[],
    color: string, width: number, opacity: number) {
  context.strokeStyle = color;
  context.globalAlpha = opacity;
  context.lineWidth = width;
  context.beginPath();
  let started = false;
  for (const point of positions) {
    if (!point) {
      started = false;
    } else if (started) {
      context.lineTo(...point);
    } else {
      context.moveTo(...point);
      started = true;
    }
  }
  context.stroke();
}

function endpoint(context: CanvasRenderingContext2D, point: ScreenPosition | null, color: string, label: string) {
  if (!point) return;
  const [x, y] = point;
  context.globalAlpha = 1;
  context.fillStyle = color;
  context.strokeStyle = "#fff";
  context.lineWidth = 2;
  context.beginPath();
  context.arc(x, y, 7, 0, 2 * Math.PI);
  context.fill();
  context.stroke();
  context.font = "13px Arial, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "bottom";
  context.lineWidth = 4;
  context.strokeStyle = "#111827";
  context.fillStyle = "#fff";
  context.strokeText(label, x, y - 10);
  context.fillText(label, x, y - 10);
}

export function makeFlightCanvas(
  canvas: HTMLCanvasElement,
  updateBounds: (bounds: PathBounds | null) => void,
) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not start the GPS path canvas.");
  let lastView = "";
  let lastGeometry: FlightGeometry | undefined;

  return (map: MapLibreMap, geometry: FlightGeometry): ProjectFlightPoint => {
    const width = map.getCanvas().clientWidth;
    const height = map.getCanvas().clientHeight;
    const zoom = map.getZoom();
    const pitch = map.getPitch();
    const groundProject = (coordinate: Coordinate): ScreenPosition | null => {
      const { x, y } = map.project(coordinate);
      return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
    };
    const pixelScale = altitudePixels(1, zoom, pitch);
    const raise = (ground: ScreenPosition, altitude: number): ScreenPosition => [ground[0], ground[1] - altitude * pixelScale];
    const project: ProjectFlightPoint = (coordinate, altitude) => {
      const ground = groundProject(coordinate);
      return ground && raise(ground, altitude);
    };
    const center = map.getCenter();
    const ratio = window.devicePixelRatio || 1;
    const view = [width, height, zoom, pitch, map.getBearing(), center.lng, center.lat, ratio].join();
    if (lastGeometry === geometry && lastView === view) return project;
    lastView = view;
    lastGeometry = geometry;

    const targetWidth = Math.max(1, Math.floor(width * ratio));
    const targetHeight = Math.max(1, Math.floor(height * ratio));
    if (canvas.width !== targetWidth) canvas.width = targetWidth;
    if (canvas.height !== targetHeight) canvas.height = targetHeight;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.lineCap = "round";
    context.lineJoin = "round";

    const parts = geometry.parts.map(part => part.map<ScreenPoint>(point => {
      const ground = groundProject(point.coordinate);
      return { ground, air: ground && raise(ground, geometry.altitude(point)), point };
    }));
    const count = parts.reduce((total, part) => total + part.length, 0);
    const guideStride = Math.max(1, Math.floor(count / 24));
    const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    let index = 0;
    for (const part of parts) {
      stroke(context, part.map(({ ground }) => ground), "#111827", 3, 0.16);
      for (let i = 1; i < part.length; i += 1) {
        const left = part[i - 1];
        const right = part[i];
        const color = colorString(geometry.color(left.point, right.point));
        stroke(context, [left.ground, right.ground], color, 2, 0.22);
      }
    }
    for (const part of parts) {
      for (const { ground, air } of part) {
        if (index % guideStride === 0 || index === count - 1) {
          stroke(context, [ground, air], "#fff", 1.5, 0.28);
        }
        index += 1;
      }
      stroke(context, part.map(({ air }) => air), "#111827", 7, 0.45);
    }
    for (const part of parts) {
      for (let i = 1; i < part.length; i += 1) {
        const left = part[i - 1];
        const right = part[i];
        if (!left.air || !right.air) continue;
        stroke(context, [left.air, right.air], colorString(geometry.color(left.point, right.point)), 4, 0.92);
        for (const [x, y] of [left.air, right.air]) {
          bounds.minX = Math.min(bounds.minX, x);
          bounds.minY = Math.min(bounds.minY, y);
          bounds.maxX = Math.max(bounds.maxX, x);
          bounds.maxY = Math.max(bounds.maxY, y);
        }
      }
    }
    endpoint(context, parts[0]?.[0].air ?? null, "#27ae60", "Start");
    endpoint(context, parts.at(-1)?.at(-1)?.air ?? null, "#eb5757", "End");
    updateBounds(bounds.minX <= bounds.maxX ? bounds : null);
    return project;
  };
}
