// SPDX-License-Identifier: GPL-3.0-or-later
// Site fitting follows SloppyLogExplorer's reception_map_renderer.py and
// assets/history-viewer.html at ba1659f.
import type { Bounds, CombinedGround, LngLat } from "./data";

const radians = Math.PI / 180;
const earthRadius = 6371008.8;
const tileSize = 512;
const mercatorLimit = 85.05112878;
const maxFitZoom = 17;
export const maxCombinedZoom = 22;

interface Viewport { width: number; height: number }
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const longitudeDelta = (lng: number, origin: number) => ((lng - origin + 180) % 360 + 360) % 360 - 180;

function mercatorY(lat: number) {
  const phi = clamp(lat, -mercatorLimit, mercatorLimit) * radians;
  return (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2;
}

export function groundDistance(a: LngLat, b: LngLat) {
  const latA = a[1] * radians, latB = b[1] * radians;
  const term = Math.sin((latB - latA) / 2) ** 2
    + Math.cos(latA) * Math.cos(latB) * Math.sin(longitudeDelta(b[0], a[0]) * radians / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.sqrt(clamp(term, 0, 1)));
}

function idealCornerRadius(center: LngLat, { width, height }: Viewport, zoom: number) {
  const world = tileSize * 2 ** zoom;
  const centerY = mercatorY(center[1]);
  const longitude = center[0] + 180 * width / world;
  const cornerDistance = (sign: number) => {
    const y = clamp(centerY + sign * height / (2 * world), 0, 1);
    const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / radians;
    return groundDistance(center, [longitude, latitude]);
  };
  // For a west/east pair the shortest longitude displacement is symmetric.
  return Math.max(cornerDistance(-1), cornerDistance(1));
}

export function combinedCamera(origin: LngLat, viewport: Viewport, data?: CombinedGround) {
  const focus = data?.viewport_focus;
  if (!focus || !data) return { center: origin, zoom: 14, radius: undefined };
  const center: LngLat = [focus.longitude, clamp(focus.latitude, -mercatorLimit, mercatorLimit)];
  const radius = clamp(focus.radius_m || 2000, 1, 2000);
  const cells = data.cells.map(cell => ({
    cell, distance: groundDistance([focus.longitude, focus.latitude], [cell.longitude, cell.latitude]),
  }));
  let nearby = cells.filter(({ distance }) => distance <= radius + data.cell_size_m);
  if (!nearby.length && cells.length) {
    nearby = [cells.reduce((best, entry) => entry.distance < best.distance ? entry : best)];
  }
  const centerY = mercatorY(center[1]);
  let x = 0, y = 0;
  for (const { cell } of nearby) {
    for (const [longitude, latitude] of cell.polygon ?? [[cell.longitude, cell.latitude]]) {
      x = Math.max(x, Math.abs(longitudeDelta(longitude, center[0]) / 360));
      y = Math.max(y, Math.abs(mercatorY(latitude) - centerY));
    }
  }
  const zoomX = x > 0 ? Math.log2(Math.max(1, viewport.width / 2 - 50) / (tileSize * x)) : maxFitZoom;
  const zoomY = y > 0 ? Math.log2(Math.max(1, viewport.height / 2 - 50) / (tileSize * y)) : maxFitZoom;
  const fitted = clamp(Math.min(zoomX, zoomY, maxFitZoom), 0, maxCombinedZoom);
  const edge = Math.min(centerY, 1 - centerY);
  const edgeZoom = edge > 0 ? clamp(Math.log2(viewport.height / (2 * edge * tileSize)), 0, maxCombinedZoom) : maxCombinedZoom;
  let low = 0, high = maxCombinedZoom;
  for (let i = 0; i < 32; i++) {
    const middle = (low + high) / 2;
    if (idealCornerRadius(center, viewport, middle) > radius) low = middle;
    else high = middle;
  }
  return { center, zoom: Math.max(fitted, high, edgeZoom), radius };
}

export function historyCamera(origin: LngLat, { width, height }: Viewport, [xmin, xmax, ymin, ymax]: Bounds) {
  const east = (xmin + xmax) / 2, north = (ymin + ymax) / 2;
  const scale = Math.min(width / Math.max(60, (xmax - xmin + 5) * 1.16),
    height / Math.max(60, (ymax - ymin + 5) * 1.16));
  const latitudeFactor = Math.max(1e-9, Math.cos(origin[1] * radians));
  const center: LngLat = [
    origin[0] + east / (radians * earthRadius * latitudeFactor),
    clamp(origin[1] + north / (radians * earthRadius), -mercatorLimit, mercatorLimit),
  ];
  return { center, zoom: Math.log2(scale * 2 * Math.PI * earthRadius * latitudeFactor / tileSize) };
}
