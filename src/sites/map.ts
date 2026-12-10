// SPDX-License-Identifier: GPL-3.0-or-later
import { Map as MapLibreMap, MercatorCoordinate, NavigationControl, ScaleControl, setWorkerUrl } from "maplibre-gl";
import type { CameraOptions, RasterLayerSpecification } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { creditBasemap, flightMapStyle, registerFlightImagery } from "../flight-map-basemaps";
import { combinedCamera, groundDistance, historyCamera, maxCombinedZoom } from "./camera";
import type { Bounds, CombinedGround, LngLat } from "./data";
import { ReceptionCubeLayer } from "./reception-cubes.js";
import type { CubeFrame } from "./reception-cubes.js";

export type Basemap = "osm" | "imagery" | "offline";
export type Dimension = "2d" | "3d";
type Fit = { kind: "combined"; result?: CombinedGround } | { kind: "history"; bounds: Bounds };

const background = "flight-map-background";
const imagery = ["nasa-gibs", "usgs-naip"];

export class SiteMap {
  private map;
  private layer;
  private styleReady = false;
  private style = flightMapStyle();
  private cameras = new Map<string, CameraOptions>();
  private frame?: CubeFrame;
  private focus?: { key: string; origin: LngLat; fit: Fit; dimension: Dimension };
  private followingSite = false;
  private viewport = { width: 0, height: 0 };
  private basemap: Basemap = "osm";
  private opacity = 1;

  constructor(container: HTMLElement, private credits: HTMLElement) {
    setWorkerUrl(workerUrl);
    registerFlightImagery();
    this.map = new MapLibreMap({
      container,
      style: {
        version: 8, projection: { type: "mercator" }, sources: {},
        layers: [{ id: background, type: "background", paint: { "background-color": "#263848" } }],
      },
      attributionControl: false,
      maxZoom: 22,
      maxPitch: 0,
      renderWorldCopies: true,
    });
    this.layer = new ReceptionCubeLayer(this.map, { MercatorCoordinate });
    this.map.getCanvas().setAttribute("aria-label", "Site map. Drag to pan and scroll to zoom. Click a cell to inspect it.");
    this.map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    this.map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");
    this.map.on("movestart", event => { if (event.originalEvent) this.followingSite = false; });
    new ResizeObserver(() => this.resize()).observe(container);
    this.map.once("style.load", () => {
      this.styleReady = true;
      this.syncBasemap();
      if (this.frame) this.layer.setFrame(this.frame);
    });
  }

  resetCameras() {
    this.focus = undefined;
    this.cameras.clear();
  }

  setViewport(key: string, origin: LngLat, fit: Fit, dimension: Dimension) {
    const previous = this.focus;
    this.focus = { key, origin, fit, dimension };
    if (previous?.key === key) return;
    if (previous) {
      this.cameras.set(previous.key, this.camera());
      if (this.cameras.size > 8) this.cameras.delete(this.cameras.keys().next().value!);
    }
    const elevated = dimension === "3d";
    this.map.setMaxZoom(fit.kind === "history" ? 24 : maxCombinedZoom);
    this.map.setMaxPitch(elevated ? 89.9 : 0);
    if (elevated) {
      this.map.dragRotate.enable();
      this.map.touchZoomRotate.enableRotation();
    } else {
      this.map.dragRotate.disable();
      this.map.touchZoomRotate.disableRotation();
    }
    const remembered = this.cameras.get(key);
    const ground = elevated ? this.cameras.get(key.replace(/3d$/, "2d")) : undefined;
    const angle = elevated ? { pitch: fit.kind === "history" ? 52 : 55, bearing: -25 }
      : { pitch: 0, bearing: 0 };
    this.followingSite = false;
    if (remembered) this.map.jumpTo(remembered);
    else if (ground) this.map.jumpTo({ ...ground, ...angle });
    else this.fit(angle);
  }

  fit(angle?: { pitch: number; bearing: number }) {
    if (!this.focus) return;
    const { origin, fit, dimension } = this.focus;
    const container = this.map.getContainer();
    const viewport = { width: container.clientWidth, height: container.clientHeight };
    if (!viewport.width || !viewport.height) return;
    const orientation = angle ?? (dimension === "3d"
      ? { pitch: this.map.getPitch(), bearing: this.map.getBearing() } : { pitch: 0, bearing: 0 });
    this.viewport = viewport;
    this.map.resize();
    this.followingSite = dimension === "2d";
    if (fit.kind === "history") {
      this.map.jumpTo({ ...historyCamera(origin, viewport, fit.bounds), ...orientation });
      return;
    }
    const { center, zoom, radius } = combinedCamera(origin, viewport, fit.result);
    const fitGround = (next: number) => this.map.jumpTo({ center, zoom: next, pitch: 0, bearing: 0 });
    fitGround(zoom);
    if (radius !== undefined && this.visibleRadius(center) > radius && zoom < maxCombinedZoom) {
      // At the Mercator edges MapLibre can constrain the camera after jumpTo.
      let low = zoom, high = maxCombinedZoom;
      for (let i = 0; i < 28; i++) {
        const mid = (low + high) / 2;
        fitGround(mid);
        if (this.visibleRadius(center) > radius) low = mid;
        else high = mid;
      }
      fitGround(high);
    }
    if (dimension === "3d") this.map.jumpTo(orientation);
  }

  private visibleRadius(center: LngLat) {
    const [[west, south], [east, north]] = this.map.getBounds().toArray();
    return Math.max(groundDistance(center, [west, south]), groundDistance(center, [west, north]),
      groundDistance(center, [east, south]), groundDistance(center, [east, north]));
  }

  resize() {
    const { clientWidth: width, clientHeight: height } = this.map.getContainer();
    if (!width || !height || (this.viewport.width === width && this.viewport.height === height)) return;
    this.viewport = { width, height };
    this.map.resize();
    if (this.followingSite) this.fit();
  }

  setBasemap(basemap: Basemap, opacity: number) {
    if (this.basemap === basemap && this.opacity === opacity) return;
    this.basemap = basemap;
    this.opacity = opacity;
    if (this.styleReady) this.syncBasemap();
  }

  private syncBasemap() {
    const raster = this.basemap === "offline" ? [] : this.basemap === "osm" ? ["osm"] : ["osm", ...imagery];
    for (const layer of [...this.style.layers].reverse()) {
      if (layer.type !== "raster" || raster.includes(layer.source)) continue;
      if (this.map.getLayer(layer.id)) this.map.removeLayer(layer.id);
      if (this.map.getSource(layer.source)) this.map.removeSource(layer.source);
    }
    for (const layer of this.style.layers) {
      if (layer.type !== "raster" || !raster.includes(layer.source)) continue;
      const paint = { ...layer.paint, "raster-opacity": layer.source === "osm" ? 1 : this.opacity };
      if (!this.map.getLayer(layer.id)) {
        this.map.addSource(layer.source, this.style.sources[layer.source]);
        const rasterLayer: RasterLayerSpecification = { ...layer, layout: { visibility: "visible" }, paint };
        this.map.addLayer(rasterLayer, this.map.getLayer(this.layer.id) ? this.layer.id : undefined);
      } else {
        this.map.setPaintProperty(layer.id, "raster-opacity", paint["raster-opacity"]);
      }
    }
    if (this.basemap === "offline") this.credits.textContent = "Offline grid";
    else creditBasemap(this.credits, this.basemap === "imagery");
  }

  render(frame: CubeFrame) {
    this.frame = { ...frame, offline: this.basemap === "offline" };
    if (this.styleReady) this.layer.setFrame(this.frame);
  }

  camera() {
    return {
      center: this.map.getCenter().toArray(), zoom: this.map.getZoom(),
      pitch: this.map.getPitch(), bearing: this.map.getBearing(),
    };
  }

  diagnostics() {
    const tileSources = this.styleReady ? Object.keys(this.map.getStyle().sources) : [];
    const renderedTiles = imagery.reduce((count, id) =>
      count + (this.map.style?.tileManagers?.[id]?.getRenderableIds().length ?? 0), 0);
    return {
      ready: this.styleReady && this.layer.getState().ready,
      camera: this.camera(),
      tileSources,
      imagery: { renderedTiles },
    };
  }

  cellPoint(x: number, y: number, z = 0) {
    return this.layer.cellPoint(x, y, z);
  }
}
