// SPDX-License-Identifier: GPL-3.0-or-later
// Ground-distance tool follows SloppyLogExplorer's gps_measurement.py at ba1659f.
import { Marker } from "maplibre-gl";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { Feature, FeatureCollection, LineString } from "geojson";
import { displayScale } from "./display-units";
import { groundDistance, relativeLongitude } from "./flight-map-track";
import type { Coordinate } from "./flight-map-track";
import { mapDistance } from "./flight-map-units";
import { required } from "./ui";

// MapLibre's built-in scale switches at one mile and only supports unit
// systems. Measure an interval across the centre for the app's scale bar.
export function addDistanceScale(map: MapLibreMap) {
  const bar = document.createElement("div");
  bar.className = "maplibregl-ctrl maplibregl-ctrl-scale";
  let meters = 0;
  function refresh() {
    const { clientWidth, clientHeight } = map.getContainer();
    // Settings hides the map. Reformat its last measured span even if the
    // same camera and size are restored without a new move or resize event.
    if (clientWidth && clientHeight) {
      const x = clientWidth / 2, y = clientHeight / 2;
      const left = map.unproject([x - 50, y]), right = map.unproject([x + 50, y]);
      const span = left && right && left.distanceTo(right);
      if (span && Number.isFinite(span) && span > 0) meters = span;
    }
    if (!meters) return;
    const scale = displayScale("distance", "m", meters);
    const limit = scale.convert(meters);
    const step = 10 ** Math.floor(Math.log10(limit));
    const length = step * (limit >= 5 * step ? 5 : limit >= 2 * step ? 2 : 1);
    const label = mapDistance(scale.invert(length));
    bar.style.width = `${100 * length / limit}px`;
    if (bar.textContent !== label) bar.textContent = label;
  }
  map.addControl({
    onAdd() {
      map.on("move", refresh);
      map.on("resize", refresh);
      refresh();
      return bar;
    },
    onRemove() {
      map.off("move", refresh);
      map.off("resize", refresh);
      bar.remove();
    },
  }, "bottom-left");
  return refresh;
}

export function addMeasurement(map: MapLibreMap, root: HTMLElement, signal: AbortSignal) {
  const toggle = required<HTMLButtonElement>(root, '[data-measure="toggle"]');
  const undo = required<HTMLButtonElement>(root, '[data-measure="undo"]');
  const clear = required<HTMLButtonElement>(root, '[data-measure="clear"]');
  const output = required<HTMLOutputElement>(root, "[data-map-measurement]");
  const hint = required<HTMLElement>(root, "[data-measure-hint]");
  const markers: Marker[] = [];
  let active = false;
  let restoreZoom = false;

  const empty: FeatureCollection<LineString> = { type: "FeatureCollection", features: [] };
  map.addSource("measurement-line", { type: "geojson", data: empty });
  map.addLayer({
    id: "measurement-halo", source: "measurement-line", type: "line",
    paint: { "line-color": "#111827", "line-width": 5 },
  });
  map.addLayer({
    id: "measurement-path", source: "measurement-line", type: "line",
    paint: { "line-color": "#fbbf24", "line-width": 2.5 },
  });
  const source = map.getSource<GeoJSONSource>("measurement-line")!;

  const update = () => {
    const points: Coordinate[] = [];
    let meters = 0;
    markers.forEach((marker, index) => {
      const element = marker.getElement();
      element.textContent = String(index + 1);
      element.setAttribute("aria-label", `Measurement point ${index + 1}. Drag to move or click to remove.`);
      marker.setDraggable(active);
      const [longitude, latitude] = marker.getLngLat().toArray();
      const previous = points.at(-1);
      const point: Coordinate = [previous ? relativeLongitude(longitude, previous[0]) : longitude, latitude];
      if (previous) meters += groundDistance(previous, point);
      points.push(point);
    });
    const line: Feature<LineString> = {
      type: "Feature", geometry: { type: "LineString", coordinates: points }, properties: {},
    };
    void source.setData({ type: "FeatureCollection", features: points.length >= 2 ? [line] : [] });
    toggle.textContent = active ? "Done" : "Measure";
    toggle.setAttribute("aria-pressed", String(active));
    undo.disabled = clear.disabled = markers.length === 0;
    output.value = mapDistance(meters, 1);
    output.dataset.meters = String(meters);
    output.dataset.pointCount = String(points.length);
    hint.textContent = active ? "Click the map to add points. Drag to move." : "Ground distance";
  };
  const activate = (next: boolean) => {
    active = next;
    if (active) {
      restoreZoom = map.doubleClickZoom.isEnabled();
      map.doubleClickZoom.disable();
    } else if (restoreZoom) {
      map.doubleClickZoom.enable();
    }
    map.getCanvas().style.cursor = active ? "crosshair" : "";
    update();
  };

  toggle.disabled = false;
  toggle.addEventListener("click", () => activate(!active), { signal });
  undo.addEventListener("click", () => { markers.pop()?.remove(); update(); }, { signal });
  clear.addEventListener("click", () => {
    markers.splice(0).forEach(marker => marker.remove());
    update();
  }, { signal });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && active) {
      activate(false);
      event.preventDefault();
    }
  }, { signal });

  map.on("click", event => {
    if (!active || event.originalEvent.detail > 1 || Math.abs(event.lngLat.lat) > 85.051129) return;
    const element = document.createElement("button");
    element.type = "button";
    element.className = "flight-map-measure-point";
    const marker = new Marker({ element, draggable: true }).setLngLat(event.lngLat).addTo(map);
    let dragFinished = 0;
    marker.on("drag", update);
    marker.on("dragend", () => { dragFinished = Date.now(); update(); });
    element.addEventListener("click", event => {
      event.stopPropagation();
      if (!active || Date.now() - dragFinished < 250) return;
      markers.splice(markers.indexOf(marker), 1);
      marker.remove();
      update();
    }, { signal });
    markers.push(marker);
    update();
  });
  signal.addEventListener("abort", () => markers.splice(0).forEach(marker => marker.remove()), { once: true });
  update();
  return () => { output.value = mapDistance(Number(output.dataset.meters), 1); };
}
