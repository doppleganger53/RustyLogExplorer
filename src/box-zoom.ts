export interface PlotPoint {
  x: number;
  y: number;
}

export interface ZoomBox {
  mode: "x" | "y" | "xy";
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function selectionBox(start: PlotPoint, end: PlotPoint, width: number, height: number): ZoomBox | null {
  const clip = (coordinate: number, limit: number) => Math.max(0, Math.min(coordinate, limit));
  const x1 = clip(start.x, width);
  const x2 = clip(end.x, width);
  const y1 = clip(start.y, height);
  const y2 = clip(end.y, height);
  const dx = Math.abs(x2 - x1);
  const dy = Math.abs(y2 - y1);

  // Sloppy snaps shallow drags first, then its Plotly drag box chooses the axes.
  const zoomHeight = dy <= Math.min(72, dx / 3) ? 0 : dy;
  if (zoomHeight < Math.min(Math.max(0.6 * dx, 8), 20)) {
    return dx < 8 ? null : { mode: "x", left: Math.min(x1, x2), right: Math.max(x1, x2), top: 0, bottom: height };
  }
  if (dx < Math.min(0.6 * zoomHeight, 20)) {
    return { mode: "y", left: 0, right: width, top: Math.min(y1, y2), bottom: Math.max(y1, y2) };
  }
  return { mode: "xy", left: Math.min(x1, x2), right: Math.max(x1, x2), top: Math.min(y1, y2), bottom: Math.max(y1, y2) };
}
