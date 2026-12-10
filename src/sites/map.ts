// SPDX-License-Identifier: GPL-3.0-or-later
import { Map as MapLibreMap, MercatorCoordinate, NavigationControl, ScaleControl, setWorkerUrl } from "maplibre-gl";
import type { CameraOptions, RasterLayerSpecification } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { creditBasemap, flightMapStyle, registerFlightImagery } from "../flight-map-basemaps";
import type { Bounds, LngLat } from "./data";
import { ReceptionCubeLayer } from "./reception-cubes.js";
import type { CubeFrame } from "./reception-cubes.js";

export type Basemap = "osm" | "imagery" | "offline";
export type Dimension = "2d" | "3d";

const background = "flight-map-background";
const imagery = ["nasa-gibs", "usgs-naip"];

export function siteCoordinate(origin: LngLat, east: number, north: number): LngLat {
  const point = MercatorCoordinate.fromLngLat(origin);
  const unit = point.meterInMercatorCoordinateUnits();
  return new MercatorCoordinate(point.x + east * unit, point.y - north * unit).toLngLat().toArray();
}

export class SiteMap {
  private map;
  private layer;
  private styleReady = false;
  private style = flightMapStyle();
  private cameras = new Map<string, CameraOptions>();
  private frame?: CubeFrame;
  private focus?: { key: string; origin: LngLat; bounds: Bounds; dimension: Dimension };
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

  setViewport(key: string, origin: LngLat, bounds: Bounds, dimension: Dimension) {
    const previous = this.focus;
    this.focus = { key, origin, bounds, dimension };
    if (previous?.key === key) return;
    if (previous) this.cameras.set(previous.key, this.camera());
    const elevated = dimension === "3d";
    this.map.setMaxPitch(elevated ? 89.9 : 0);
    if (elevated) {
      this.map.dragRotate.enable();
      this.map.touchZoomRotate.enableRotation();
    } else {
      this.map.dragRotate.disable();
      this.map.touchZoomRotate.disableRotation();
    }
    const remembered = this.cameras.get(key);
    if (remembered) this.map.jumpTo(remembered);
    else this.fit();
  }

  fit() {
    if (!this.focus) return;
    const { origin, bounds: [west, east, south, north], dimension } = this.focus;
    const limit = 1414;
    const clearance = dimension === "3d" ? 180 : 65;
    const bottom = siteCoordinate(origin, Math.max(-limit, Math.min(-clearance, west)),
      Math.max(-limit, Math.min(-clearance, south)));
    const top = siteCoordinate(origin, Math.min(limit, Math.max(clearance, east)),
      Math.min(limit, Math.max(clearance, north)));
    const fitted = this.map.cameraForBounds([bottom, top], { padding: 26, maxZoom: 21 });
    this.map.jumpTo({
      center: fitted?.center ?? origin, zoom: fitted?.zoom ?? 16,
      pitch: dimension === "3d" ? 54 : 0, bearing: dimension === "3d" ? -25 : 0,
    });
  }

  resize() {
    this.map.resize();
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
