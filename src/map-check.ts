import { Map as MapLibreMap, NavigationControl, ScaleControl, addProtocol, removeProtocol, setWorkerUrl } from "maplibre-gl";
import type { StyleSpecification } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import "./map-check/map-check.css";
import { cells, duration, grid, imageryTile, initialCamera, sampleAt } from "./map-check/fixture";
import { makeFlightLayer } from "./map-check/flight-layer";
import { imageryProtocol, imageryTiles, makeImageryCache } from "./map-check/imagery-cache";

const rasterId = "fixture-imagery";
const gridId = "fixture-grid";
const cellId = "fixture-reception";
const offlineKey = "rusty-log-explorer-map-check-offline";

function mapStyle(): StyleSpecification {
  return {
    version: 8,
    projection: { type: "mercator" },
    sources: {
      [rasterId]: {
        type: "raster",
        tiles: [imageryTiles],
        tileSize: 512,
        minzoom: imageryTile.z,
        maxzoom: imageryTile.z,
        bounds: imageryTile.bounds,
      },
      [gridId]: { type: "geojson", data: grid },
      [cellId]: { type: "geojson", data: cells },
    },
    layers: [
      { id: "fixture-background", type: "background", paint: { "background-color": "#182837" } },
      { id: rasterId, type: "raster", source: rasterId, paint: { "raster-fade-duration": 0 } },
      {
        id: gridId, type: "line", source: gridId, layout: { visibility: "none" },
        paint: {
          "line-color": "#688399",
          "line-opacity": ["case", ["boolean", ["get", "major"], false], 0.55, 0.28],
          "line-width": 1,
        },
      },
      {
        id: cellId, type: "fill-extrusion", source: cellId,
        paint: {
          "fill-extrusion-base": ["get", "base"],
          "fill-extrusion-height": ["get", "top"],
          "fill-extrusion-color": ["case", ["boolean", ["feature-state", "selected"], false], "#f7f9ff", ["get", "color"]],
          "fill-extrusion-vertical-gradient": true,
        },
      },
    ],
    light: { anchor: "viewport", position: [1.2, 215, 50], color: "#f9faff", intensity: 0.46 },
  };
}

export function mountMapCheck(container: HTMLElement): () => void {
  const section = document.createElement("section");
  section.className = "map-check";
  section.innerHTML = `
    <div class="map-check-toolbar">
      <div class="map-check-title">
        <h2>MapLibre check</h2>
        <p>Synthetic telemetry and imagery</p>
      </div>
      <label>Basemap
        <select data-map-basemap disabled>
          <option value="imagery">Synthetic imagery</option>
          <option value="grid">Local grid</option>
        </select>
      </label>
      <label class="map-check-offline"><input type="checkbox" data-map-offline disabled> Simulate provider offline</label>
      <label class="map-check-offline"><input type="checkbox" data-altitude-scale disabled> Exaggerate altitude (5×)</label>
      <button type="button" data-map-reset disabled>Reset view</button>
    </div>
    <div class="map-check-stage">
      <div class="map-check-viewport" role="region" aria-label="Synthetic flight and reception map"></div>
      <p class="map-check-error" role="alert" hidden></p>
      <div class="map-check-legend" aria-label="Synthetic RSSI, from minus 95 to minus 58 dBm">
        <span>Flight RSSI</span><span>−95 dBm</span><i aria-hidden="true"></i><span>−58 dBm</span>
      </div>
    </div>
    <div class="map-check-playback">
      <button type="button" data-map-play disabled>Play</button>
      <input type="range" min="0" max="${duration}" step="0.05" value="0" data-map-time aria-label="Flight time in seconds" disabled>
      <output data-map-telemetry></output>
    </div>
    <div class="map-check-details">
      <output data-map-cell aria-live="polite">Select a reception cell on the map.</output>
      <output data-map-cache>Provider requests 0 · Tiles stored 0 · Cache hits 0 · Offline misses 0</output>
    </div>`;
  container.replaceChildren(section);

  const target = section.querySelector<HTMLElement>(".map-check-viewport")!;
  const basemap = section.querySelector<HTMLSelectElement>("[data-map-basemap]")!;
  const offline = section.querySelector<HTMLInputElement>("[data-map-offline]")!;
  const exaggerate = section.querySelector<HTMLInputElement>("[data-altitude-scale]")!;
  const altitudeScale = () => exaggerate.checked ? 5 : 1;
  const reset = section.querySelector<HTMLButtonElement>("[data-map-reset]")!;
  const play = section.querySelector<HTMLButtonElement>("[data-map-play]")!;
  const time = section.querySelector<HTMLInputElement>("[data-map-time]")!;
  const telemetry = section.querySelector<HTMLOutputElement>("[data-map-telemetry]")!;
  const selection = section.querySelector<HTMLOutputElement>("[data-map-cell]")!;
  const stats = section.querySelector<HTMLOutputElement>("[data-map-cache]")!;
  const error = section.querySelector<HTMLElement>(".map-check-error")!;
  offline.checked = localStorage.getItem(offlineKey) === "yes";

  const showError = (message: string) => {
    error.textContent = message;
    error.hidden = false;
  };

  const cache = makeImageryCache(() => offline.checked, counters => {
    stats.textContent = `Provider requests ${counters.providerRequests} · Tiles stored ${counters.cacheWrites} · Cache hits ${counters.cacheHits} · Offline misses ${counters.cacheMisses}`;
  });
  setWorkerUrl(workerUrl);
  addProtocol(imageryProtocol, cache.load);

  let map: MapLibreMap;
  try {
    map = new MapLibreMap({
      ...initialCamera,
      container: target,
      style: mapStyle(),
      minZoom: 15.5,
      maxZoom: 18.8,
      maxPitch: 72,
      maxBounds: imageryTile.bounds,
      attributionControl: false,
      canvasContextAttributes: { antialias: true },
      renderWorldCopies: false,
    });
  } catch (cause) {
    showError(`MapLibre could not start. ${cause instanceof Error ? cause.message : String(cause)}`);
    removeProtocol(imageryProtocol);
    cache.close();
    return () => section.remove();
  }

  const resize = new ResizeObserver(() => map.resize());
  resize.observe(target);
  map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");

  let cursor = sampleAt(0);
  let selected: string | undefined;
  let animation = 0;

  const updatePlayback = (seconds: number) => {
    cursor = sampleAt(seconds);
    telemetry.textContent = `${seconds.toFixed(1)} / ${duration.toFixed(1)} s · ${cursor.altitude.toFixed(0)} m · ${cursor.rssi.toFixed(0)} dBm`;
    time.value = String(seconds);
    map.triggerRepaint();
  };
  const stopPlayback = () => {
    cancelAnimationFrame(animation);
    animation = 0;
    play.textContent = "Play";
  };

  updatePlayback(0);
  map.once("load", () => {
    try {
      map.addLayer(makeFlightLayer(() => cursor, altitudeScale));
      for (const control of [basemap, offline, exaggerate, reset, play, time]) control.disabled = false;
    } catch (cause) {
      showError(cause instanceof Error ? cause.message : String(cause));
    }
  });
  map.on("error", event => showError(event.error.message));

  basemap.addEventListener("change", () => {
    const useImagery = basemap.value === "imagery";
    map.setLayoutProperty(rasterId, "visibility", useImagery ? "visible" : "none");
    map.setLayoutProperty(gridId, "visibility", useImagery ? "none" : "visible");
  });
  offline.addEventListener("change", () => {
    localStorage.setItem(offlineKey, offline.checked ? "yes" : "no");
    error.hidden = true;
    map.refreshTiles(rasterId);
  });
  reset.addEventListener("click", () => map.jumpTo(initialCamera));
  exaggerate.addEventListener("change", () => {
    map.setPaintProperty(cellId, "fill-extrusion-base", ["*", ["get", "base"], altitudeScale()]);
    map.setPaintProperty(cellId, "fill-extrusion-height", ["*", ["get", "top"], altitudeScale()]);
    map.triggerRepaint();
  });

  map.on("click", cellId, event => {
    const picked = event.features?.[0]?.properties.id;
    const match = cells.features.find(feature => feature.id === picked);
    if (!match) return;
    if (selected) map.setFeatureState({ source: cellId, id: selected }, { selected: false });
    selected = match.properties.id;
    map.setFeatureState({ source: cellId, id: selected }, { selected: true });
    const { label, base, top, rssi } = match.properties;
    selection.textContent = `${label} · ${base}–${top} m · ${rssi} dBm`;
  });
  map.on("mouseenter", cellId, () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", cellId, () => { map.getCanvas().style.cursor = ""; });

  time.addEventListener("input", () => {
    stopPlayback();
    updatePlayback(time.valueAsNumber);
  });
  play.addEventListener("click", () => {
    if (animation) {
      stopPlayback();
      return;
    }
    const started = performance.now() - (cursor.seconds === duration ? 0 : cursor.seconds * 1000);
    play.textContent = "Pause";
    const advance = (now: number) => {
      const seconds = Math.max(0, Math.min(duration, (now - started) / 1000));
      updatePlayback(seconds);
      if (seconds < duration) animation = requestAnimationFrame(advance);
      else stopPlayback();
    };
    animation = requestAnimationFrame(advance);
  });

  return () => {
    stopPlayback();
    resize.disconnect();
    map.remove();
    cache.close();
    removeProtocol(imageryProtocol);
    section.remove();
  };
}
