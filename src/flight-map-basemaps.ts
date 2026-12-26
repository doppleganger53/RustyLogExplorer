// SPDX-License-Identifier: GPL-3.0-or-later
// Raster providers, layer order, and imagery cache follow SloppyLogExplorer's
// map_basemaps.py and imagery_tiles.py at ba1659f.
import { addProtocol } from "maplibre-gl";
import type { Map as MapLibreMap, RasterSourceSpecification, StyleSpecification } from "maplibre-gl";

const protocol = "flight-imagery";
// OSM uses WebView2’s HTTP cache and conditional requests. Flight imagery uses its own protocol.
const osm = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const naip = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer";
const gibs = "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/default/GoogleMapsCompatible_Level8";
const bounds: [number, number, number, number] = [-124.831355, 24.485906, -66.851641, 49.571293];
const providers = ["osm", "nasa-gibs", "usgs-naip"] as const;
const imageryProviders = ["nasa-gibs", "usgs-naip"] as const;
export type Basemap = "osm" | "imagery" | "offline";
const tileStore = "raster";
const oldest = "storedAt";
const maxTiles = 512;
const maxTileBytes = 1024 * 1024;
const week = 7 * 24 * 60 * 60 * 1000;
let registered = false;
let database: Promise<IDBDatabase> | undefined;

interface RasterTile { data: ArrayBuffer; storedAt: number }

function imageryDatabase(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("rusty-log-explorer-flight-imagery-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(tileStore).createIndex(oldest, oldest);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readTile(url: string): Promise<RasterTile | undefined> {
  const db = await imageryDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(tileStore).objectStore(tileStore).get(url);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function writeTile(url: string, data: ArrayBuffer) {
  const db = await imageryDatabase();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(tileStore, "readwrite");
    const store = transaction.objectStore(tileStore);
    store.put({ data, storedAt: Date.now() }, url);
    const count = store.count();
    count.onsuccess = () => {
      let remove = count.result - maxTiles;
      if (remove <= 0) return;
      const cursor = store.index(oldest).openKeyCursor();
      cursor.onsuccess = () => {
        const entry = cursor.result;
        if (!entry || remove-- <= 0) return;
        store.delete(entry.primaryKey);
        entry.continue();
      };
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

function providerUrl(request: string): string {
  const tile = new URL(request);
  if (tile.hostname === "gibs" && /^\/\d+\/\d+\/\d+$/.test(tile.pathname)) {
    return `${gibs}${tile.pathname}.jpeg`;
  }
  const bbox = tile.searchParams.get("bbox");
  if (tile.hostname === "naip" && bbox?.split(",").length === 4
      && bbox.split(",").every(value => value && Number.isFinite(Number(value)))) {
    const args = new URLSearchParams({
      f: "image", bbox, bboxSR: "3857", imageSR: "3857", size: "256,256", format: "png32",
      renderingRule: JSON.stringify({ rasterFunction: "NaturalColor" }),
    });
    return `${naip}/exportImage?${args}`;
  }
  throw new Error("Invalid imagery tile");
}

export function registerFlightImagery() {
  if (registered) return;
  addProtocol(protocol, async (request, controller) => {
    const url = providerUrl(request.url);
    const { signal } = controller;
    const cached = await readTile(url).catch(() => undefined);
    signal.throwIfAborted();
    if (cached && Date.now() - cached.storedAt < week) return { data: cached.data };
    try {
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) {
        throw Object.assign(new Error(`Imagery returned HTTP ${response.status}`), { status: response.status });
      }
      const data = await response.arrayBuffer();
      if (data.byteLength <= maxTileBytes && !response.headers.get("cache-control")?.includes("no-store")) {
        await writeTile(url, data).catch(() => undefined);
      }
      return { data };
    } catch (error) {
      signal.throwIfAborted();
      if (cached) return { data: cached.data };
      throw error;
    }
  });
  registered = true;
}

const rasterSources: Record<typeof providers[number], RasterSourceSpecification> = {
  osm: { type: "raster", tileSize: 256, maxzoom: 19, tiles: [osm] },
  "nasa-gibs": {
    type: "raster", tileSize: 256, maxzoom: 8,
    tiles: [`${protocol}://gibs/{z}/{y}/{x}`],
  },
  "usgs-naip": {
    type: "raster", tileSize: 256, maxzoom: 19, bounds,
    tiles: [`${protocol}://naip/?bbox={bbox-epsg-3857}`],
  },
};

export function flightMapStyle(): StyleSpecification {
  return {
    version: 8,
    projection: { type: "mercator" },
    sources: {},
    layers: [{ id: "flight-map-background", type: "background", paint: { "background-color": "#263848" } }],
  };
}

export function setRasterBasemap(map: MapLibreMap, basemap: Basemap, opacity: number, beforeId?: string) {
  for (const source of providers) {
    const id = `${source}-raster`;
    const enabled = basemap !== "offline" && (source === "osm" || (basemap === "imagery" && opacity > 0));
    if (!enabled) {
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(source)) map.removeSource(source);
      continue;
    }
    const amount = source === "osm" ? 1 : opacity;
    if (map.getLayer(id)) {
      map.setPaintProperty(id, "raster-opacity", amount);
    } else {
      map.addSource(source, rasterSources[source]);
      map.addLayer({
        id, type: "raster", source, paint: { "raster-fade-duration": 0, "raster-opacity": amount },
      }, beforeId);
    }
  }
}

export function imageryUnavailable(map: MapLibreMap): boolean {
  // Inspect the current view after MapLibre goes idle. Failed and out-of-coverage
  // sources can be loaded without a renderable tile, and cached tiles need no request.
  return imageryProviders.every(id => {
    const tiles = map.style.tileManagers[id];
    return tiles?.loaded() && !tiles.getRenderableIds().length;
  });
}

// Track the current viewport, including after a zoom cancels outstanding requests.
// Fast cache hits should not flash a status, and replay renders need no polling.
export function watchRasterLoading(map: MapLibreMap, status: HTMLElement, signal: AbortSignal) {
  let timer: number | undefined;
  const labels = { osm: "OpenStreetMap", "nasa-gibs": "NASA GIBS", "usgs-naip": "USGS NAIP" };
  function update() {
    const pending = providers.filter(id => map.getSource(id) && !map.isSourceLoaded(id));
    status.hidden = pending.length === 0;
    if (!status.hidden) {
      const message = "Loading map tiles… " + pending.map(id => labels[id]).join(" · ");
      if (status.textContent !== message) status.textContent = message;
    }
  }
  function clear() {
    window.clearTimeout(timer);
    timer = undefined;
    status.hidden = true;
  }
  map.on("sourcedataloading", event => {
    if (timer !== undefined || !status.hidden || !providers.some(id => id === event.sourceId)) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      update();
    }, 400);
  });
  map.on("render", () => {
    if (!status.hidden) update();
  });
  map.on("idle", clear);
  signal.addEventListener("abort", clear, { once: true });
  return clear;
}

export function creditBasemap(target: HTMLElement, basemap: Basemap) {
  if (basemap === "offline") {
    target.textContent = "Offline grid";
    return;
  }
  target.innerHTML = 'Map tiles © <a target="_blank" rel="noopener noreferrer" href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';
  if (basemap === "imagery") {
    target.insertAdjacentHTML("beforeend",
      ` · <a target="_blank" rel="noopener noreferrer" href="${naip}">USGS NAIP</a> · <a target="_blank" rel="noopener noreferrer" href="https://nasa-gibs.github.io/gibs-api-docs/">NASA GIBS</a>`);
  }
}
