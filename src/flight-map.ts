import { invoke } from "@tauri-apps/api/core";
import { LngLatBounds, Map as MapLibreMap, NavigationControl, setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import "./flight-map.css";
import { plotChannels } from "./flight-api";
import type { Channel, FlightLog, SourceInterval } from "./flight-api";
import { setRecordingTitle } from "./recording-title";
import { formatElapsed } from "./telemetry-chart";
import { channelScale, type DisplayScale } from "./display-units";
import { creditBasemap, flightMapStyle, imageryUnavailable, registerFlightImagery, setRasterBasemap, watchRasterLoading } from "./flight-map-basemaps";
import type { Basemap } from "./flight-map-basemaps";
import { ReceptionCubeLayer } from "./sites/reception-cubes.js";
import { makeFlightCanvas } from "./flight-map-layer";
import type { FlightGeometry, ProjectFlightPoint } from "./flight-map-layer";
import { addDistanceScale, addMeasurement } from "./flight-map-measurement";
import { mapChannelLabels, mapReading, replayAltitude } from "./flight-map-units";
import {
  altitudeRange, flightPosition, groundPitch, initialBearing, nearestRow, pathFor, playbackTimeline, recordedAltitude, renderedAltitude,
  outsideFlight, scopeFor, segmentColors, sensorRange,
} from "./flight-map-track";
import type { AxisRange, Coordinate, FlightMapTrack, PathPoint, ReplayPosition } from "./flight-map-track";
import { describeError, required } from "./ui";

const activeMaps = new WeakMap<HTMLElement, {
  update: (range: AxisRange | null, row: number | null) => void;
}>();
const savedControls = new Map<string, string | boolean>();
type ColorBounds = [number | undefined, number | undefined];
let savedColorScale: {
  channel: Channel;
  bounds: ColorBounds | null;
  midpoint: number | null;
} | undefined;

export function updateFlightMap(container: HTMLElement, range: AxisRange | null, sourceRow: number | null) {
  activeMaps.get(container)?.update(range, sourceRow);
}

const cameraPitches = { top: 0, orbit: 54, ground: groundPitch };
type Camera = keyof typeof cameraPitches;

const positionLabels: Record<ReplayPosition["status"], string> = {
  recorded: "Recorded fix",
  estimated: "Estimated between GPS fixes",
  "before-first": "Before first GPS fix",
  "between-fixes": "Unavailable between GPS fixes",
  "after-last": "After last GPS fix",
  "off-route": "Fix outside the connected route",
};

function displayedNumber(number: number) {
  return Number(number.toPrecision(8)).toString();
}

function flightMapPanel(): HTMLElement {
  const section = document.createElement("section");
  section.className = "flight-map";
  section.setAttribute("aria-label", "Flight Map");
  section.dataset.flightMap = "";
  return section;
}

export async function mountFlightMap(
  container: HTMLElement,
  log: FlightLog,
  range: AxisRange | null,
  sourceRow: number | null,
  onRow: (row: number) => void,
  origin: { label: string; source: SourceInterval } | null,
): Promise<{ dispose: () => void; pause?: () => void; refreshUnits?: () => void }> {
  const section = flightMapPanel();
  const title = document.createElement("div");
  title.className = "recording-title";
  setRecordingTitle(title, log, "h2");
  const track = await invoke<FlightMapTrack>("flight_map_track", { logId: log.logId });
  if (!track.fixes.length) {
    section.innerHTML = '<p class="flight-map-empty">No GPS latitude/longitude coordinates were found in this recording.</p>';
    section.prepend(title);
    container.replaceChildren(section);
    return { dispose: () => section.remove() };
  }

  section.innerHTML = `
    <div class="flight-map-settings">
      <div class="flight-map-row">
        <label>Color by <select data-map-color></select></label>
        <label>Start <input type="color" value="#2f80ed" data-map-start></label>
        <label>End <input type="color" value="#eb5757" data-map-end></label>
        <label><input type="checkbox" data-map-reverse> Reverse</label>
        <label><input type="checkbox" data-map-auto checked> Auto range</label>
        <label>Min <input type="number" step="any" data-map-min></label>
        <label>Max <input type="number" step="any" data-map-max></label>
        <label><input type="checkbox" data-map-midpoint-enabled> Midpoint</label>
        <input type="number" step="any" aria-label="Midpoint value" data-map-midpoint>
        <small data-map-range-notice role="status" hidden></small>
      </div>
      <div class="flight-map-row">
        <div class="flight-map-row" role="group" aria-label="Marker values">
          <span>Marker values</span>
          <select aria-label="Marker value 1" data-map-marker></select>
          <select aria-label="Marker value 2" data-map-marker></select>
          <select aria-label="Marker value 3" data-map-marker></select>
        </div>
        <label>Basemap <select data-map-basemap>
          <option value="osm">OpenStreetMap</option>
          <option value="imagery">Imagery (NAIP → NASA GIBS)</option>
          <option value="offline">Offline grid</option>
        </select></label>
        <label>Imagery opacity <input type="range" min="0" max="100" value="100" data-map-opacity disabled></label>
        <output data-map-opacity-value>100%</output>
      </div>
      <div class="flight-map-row" data-map-imagery-notice hidden>
        <span role="status">Imagery unavailable for this view.</span>
        <button type="button" data-map-offline>Switch to Offline grid</button>
      </div>
    </div>
    <div class="flight-map-stage">
      <div class="flight-map-viewport" role="region" aria-label="Recorded GPS path"></div>
      <canvas class="flight-map-path" aria-hidden="true"></canvas>
      <div class="flight-map-point" data-map-position aria-hidden="true" hidden></div>
      <dl class="flight-map-readout" data-map-readout aria-label="Marker readings" hidden></dl>
      <div class="flight-map-overlay flight-map-measure">
        <div class="flight-map-row">
          <button data-measure="toggle" aria-pressed="false" disabled>Measure</button>
          <button data-measure="undo" disabled>Undo</button>
          <button data-measure="clear" disabled>Clear</button>
        </div>
        <output data-map-measurement aria-label="Measured ground distance"></output>
        <small data-measure-hint>Ground distance</small>
      </div>
      <div class="flight-map-overlay flight-map-camera">
        <div class="flight-map-row" role="group" aria-label="Map camera">
          <button data-camera-mode="top" aria-pressed="false">Top</button>
          <button data-camera-mode="orbit" aria-pressed="true">3D</button>
          <button data-camera-mode="ground" aria-pressed="false">Ground</button>
        </div>
        <label><input type="checkbox" data-map-altitude checked> Exaggerate altitude (5×)</label>
      </div>
      <div class="flight-map-overlay flight-map-legend" aria-label="Sensor color legend" data-map-legend hidden>
        <strong></strong><i aria-hidden="true"></i><div></div>
      </div>
      <p class="flight-map-overlay flight-map-warning" data-map-warning role="status" hidden></p>
      <span class="flight-map-overlay flight-map-loading" data-map-loading role="status" hidden>Loading map tiles…</span>
      <p class="flight-map-attribution" aria-label="Active basemap attribution"></p>
    </div>
    <div class="flight-map-playback">
      <div class="flight-map-row">
        <span>Current replay <strong data-map-interval></strong></span>
        <span data-map-outside role="status" hidden></span>
        <span>Cursor <output data-map-elapsed aria-live="off"></output></span>
        <span>Duration <output data-map-duration></output></span>
      </div>
      <div class="flight-map-transport">
        <button data-map-play disabled>Play</button>
        <input type="range" step="any" aria-label="Flight timeline" data-map-time disabled>
        <select aria-label="Playback speed" data-map-speed>
          <option value="0.25">.25x</option><option value="0.5">.5x</option>
          <option value="1" selected>1x</option><option value="2">2x</option>
          <option value="5">5x</option><option value="10">10x</option>
        </select>
      </div>
    </div>`;
  section.prepend(title);
  container.replaceChildren(section);

  const find = <T extends Element>(selector: string) => required<T>(section, selector);
  const viewport = find<HTMLElement>(".flight-map-viewport");
  const pathCanvas = find<HTMLCanvasElement>(".flight-map-path");
  const warning = find<HTMLElement>("[data-map-warning]");
  const color = find<HTMLSelectElement>("[data-map-color]");
  const marker = [...section.querySelectorAll<HTMLSelectElement>("[data-map-marker]")];
  const start = find<HTMLInputElement>("[data-map-start]");
  const end = find<HTMLInputElement>("[data-map-end]");
  const reverse = find<HTMLInputElement>("[data-map-reverse]");
  const auto = find<HTMLInputElement>("[data-map-auto]");
  const min = find<HTMLInputElement>("[data-map-min]");
  const max = find<HTMLInputElement>("[data-map-max]");
  const useMidpoint = find<HTMLInputElement>("[data-map-midpoint-enabled]");
  const midpoint = find<HTMLInputElement>("[data-map-midpoint]");
  const rangeNotice = find<HTMLElement>("[data-map-range-notice]");
  const legend = find<HTMLElement>("[data-map-legend]");
  const exaggeration = find<HTMLInputElement>("[data-map-altitude]");
  const basemap = find<HTMLSelectElement>("[data-map-basemap]");
  const opacity = find<HTMLInputElement>("[data-map-opacity]");
  const opacityValue = find<HTMLOutputElement>("[data-map-opacity-value]");
  const imageryNotice = find<HTMLElement>("[data-map-imagery-notice]");
  const offline = find<HTMLButtonElement>("[data-map-offline]");
  const attribution = find<HTMLElement>(".flight-map-attribution");
  const play = find<HTMLButtonElement>("[data-map-play]");
  const time = find<HTMLInputElement>("[data-map-time]");
  const speed = find<HTMLSelectElement>("[data-map-speed]");
  const elapsed = find<HTMLOutputElement>("[data-map-elapsed]");
  const duration = find<HTMLOutputElement>("[data-map-duration]");
  const interval = find<HTMLElement>("[data-map-interval]");
  const outside = find<HTMLElement>("[data-map-outside]");
  if (origin) outside.textContent = `Cursor outside ${origin.label}`;
  const position = find<HTMLElement>("[data-map-position]");
  const readout = find<HTMLElement>("[data-map-readout]");
  const cameraButtons = [...section.querySelectorAll<HTMLButtonElement>("[data-camera-mode]")];
  const channels = new Map(log.channels.map(channel => [channel.id, channel]));
  const values = new Map<number, (number | null)[]>();
  const listener = new AbortController();
  const { signal } = listener;
  const timeline = playbackTimeline(track);
  let scope = scopeFor(timeline.rows, range);
  let parts = pathFor(track.fixes, timeline.x, scope);
  let geometry: FlightGeometry;
  let selected = sourceRow;
  let x = scope.min;
  let cursor: PathPoint | undefined;
  let markerValues: number[] = [];
  let animation = 0;
  let running = false;
  let selectionRequest = 0;
  let camera: Camera = "orbit";
  let renderReady = false;
  let graphicsError = "";
  let basemapError = "";
  let channelError = "";
  let autoRange: [number, number] | undefined;
  // Keep manual bounds in the sensor's recorded units. Only an actual edit
  // should feed a displayed (possibly rounded) value back into the color ramp.
  let manualBounds: ColorBounds | undefined;
  let manualMidpoint: number | undefined;

  const channelControls = [color, ...marker];
  const scales = new Map<number, DisplayScale>();
  const labels = new Map<number, string>();
  let labelFor: ReturnType<typeof mapChannelLabels>;
  function refreshLabels() {
    const magnitudes = new Map(log.recording.metrics.map(m =>
      [m.channelId, Math.max(Math.abs(m.min.value), Math.abs(m.max.value))]));
    labelFor = mapChannelLabels(log.channels);
    for (const channel of log.channels) {
      const scale = channelScale(channel, magnitudes.get(channel.id));
      scales.set(channel.id, scale);
      labels.set(channel.id, labelFor(channel, scale));
    }
    for (const select of channelControls) {
      for (const option of select.options) if (option.value) option.text = labels.get(Number(option.value))!;
    }
  }
  for (const select of channelControls) {
    select.add(new Option("(none)", ""));
    for (const channel of log.channels) select.add(new Option(channel.label, String(channel.id)));
  }
  refreshLabels();
  marker.forEach((select, index) => {
    const label = savedControls.get(`marker${index}`);
    const channel = log.channels.find(channel => channel.label === label);
    if (channel) select.value = String(channel.id);
  });
  function setRangeNotice(message: string) {
    rangeNotice.textContent = message;
    rangeNotice.hidden = !message;
  }
  if (savedColorScale) {
    const { channel, bounds, midpoint: savedMidpoint } = savedColorScale;
    const match = log.channels.find(({ label, unit }) => label === channel.label && unit === channel.unit);
    if (match) {
      color.value = String(match.id);
      if (bounds && bounds[0] != null && bounds[1] != null) {
        auto.checked = false;
        manualBounds = bounds;
      } else if (bounds) {
        setRangeNotice("The previous color range was incomplete. Auto range is on.");
      }
      if (savedMidpoint !== null) {
        useMidpoint.checked = true;
        manualMidpoint = savedMidpoint;
      }
    } else if (bounds || savedMidpoint !== null) {
      setRangeNotice(`${channel.label} is unavailable in the same units. Color scaling returned to Auto range.`);
    }
  }
  const controls = { start, end, reverse, basemap, opacity, exaggeration };
  for (const [name, control] of Object.entries(controls)) {
    const saved = savedControls.get(name);
    if (typeof saved === "boolean" && control instanceof HTMLInputElement) control.checked = saved;
    if (typeof saved === "string") control.value = saved;
  }
  const colorChannel = () => color.value === "" ? undefined : channels.get(Number(color.value));
  const hasPath = () => parts.length > 0;
  const { timed } = timeline;
  const bearing = () => initialBearing(firstCoordinate(), parts.at(-1)?.at(-1)?.coordinate ?? firstCoordinate());
  function firstCoordinate(): Coordinate {
    return parts[0]?.[0].coordinate ?? [track.fixes[0].longitude, track.fixes[0].latitude];
  }

  setWorkerUrl(workerUrl);
  registerFlightImagery();
  let map: MapLibreMap;
  try {
    map = new MapLibreMap({
      container: viewport,
      style: flightMapStyle(),
      center: firstCoordinate(),
      bearing: bearing(),
      pitch: cameraPitches[camera],
      zoom: 16,
      maxZoom: 19,
      maxPitch: groundPitch,
      renderWorldCopies: false,
      attributionControl: false,
      canvasContextAttributes: { antialias: true },
    });
  } catch (error) {
    warning.textContent = `Flight Map could not start. ${describeError(error)}`;
    warning.hidden = false;
    return { dispose: () => section.remove() };
  }

  const resize = new ResizeObserver(() => map.resize());
  resize.observe(viewport);
  map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");
  const refreshScale = addDistanceScale(map);
  let refreshMeasurement: (() => void) | undefined;

  let grid: ReceptionCubeLayer | undefined;
  const clearLoading = watchRasterLoading(map, find<HTMLElement>("[data-map-loading]"), signal);
  const updateBasemap = () => {
    const selected = basemap.value as Basemap;
    opacity.disabled = selected !== "imagery";
    opacityValue.value = `${opacity.value}%`;
    if (selected !== "imagery" || opacity.valueAsNumber === 0) imageryNotice.hidden = true;
    creditBasemap(attribution, selected);
    if (!renderReady) return;
    setRasterBasemap(map, selected, opacity.valueAsNumber / 100, "measurement-halo");
    if (selected === "offline") {
      clearLoading();
      grid ??= new ReceptionCubeLayer(map);
      grid.setFrame({
        origin: firstCoordinate(), cellSize: 5, ground: true, zScale: 1,
        colorKey: "", color: () => "", layers: [], offline: true,
        onError: message => { graphicsError = message; showWarning(); },
      }, "measurement-halo");
    } else {
      grid?.clear();
    }
  };
  updateBasemap();
  function showWarning() {
    const scopeMessage = hasPath() ? ""
      : "Fewer than two connected GPS fixes were found in the visible telemetry range.";
    const message = scopeMessage || graphicsError || channelError || basemapError;
    warning.textContent = message;
    warning.hidden = !message;
  }

  function setCamera(mode: Camera, fit: boolean, animate: boolean) {
    camera = mode;
    cameraButtons.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.cameraMode === mode)));
    const pitch = cameraPitches[mode];
    const viewBearing = mode === "top" ? 0 : bearing();
    const bounds = new LngLatBounds(firstCoordinate(), firstCoordinate());
    for (const part of parts) {
      for (const point of part) bounds.extend(point.coordinate);
    }
    const options = fit && hasPath()
      ? map.cameraForBounds(bounds, {
        padding: { top: 86, right: 72, bottom: 132, left: 72 },
        maxZoom: 17, bearing: viewBearing, pitch,
      })
      : undefined;
    if (mode === "ground") {
      map.easeTo({ center: firstCoordinate(), pitch, bearing: viewBearing, zoom: Math.max(map.getZoom(), 18.2), duration: animate ? 650 : 0 });
    } else {
      map.easeTo({ ...options, pitch, bearing: viewBearing, duration: animate ? 650 : 0 });
    }
  }

  function updateGeometry(refreshInputs = false) {
    const [base, top] = altitudeRange(parts);
    section.dataset.altitudeBase = String(base);
    section.dataset.altitudeMax = String(top);
    const id = colorChannel()?.id;
    const series = id == null ? undefined : values.get(id);
    autoRange = series && sensorRange(parts, series);
    const display = id == null ? undefined : scales.get(id);
    const inputValue = (value?: number) => value == null || !display ? "" : mapReading(display, value);
    if (auto.checked || refreshInputs) {
      const shown = auto.checked ? autoRange : manualBounds;
      min.value = inputValue(shown?.[0]);
      max.value = inputValue(shown?.[1]);
    }
    auto.disabled = useMidpoint.disabled = !series;
    reverse.disabled = start.disabled = end.disabled = id == null;
    min.disabled = max.disabled = id == null || auto.checked;
    midpoint.disabled = id == null || !useMidpoint.checked;
    const manual = autoRange && [manualBounds?.[0] ?? autoRange[0], manualBounds?.[1] ?? autoRange[1]];
    const rampRange: [number, number] | undefined = !auto.checked && manual
      ? [Math.min(manual[0], manual[1]), Math.max(manual[0], manual[1])]
      : autoRange;
    const center = rampRange && (rampRange[0] + (rampRange[1] - rampRange[0]) / 2);
    if (!useMidpoint.checked || refreshInputs) midpoint.value = inputValue(manualMidpoint ?? center);
    const middle = useMidpoint.checked ? manualMidpoint : undefined;
    const scale = exaggeration.checked;
    geometry = {
      parts,
      altitude: point => renderedAltitude(point, base, scale),
      color: segmentColors(series, rampRange, middle, start.value, end.value, reverse.checked),
    };
    legend.hidden = !rampRange;
    if (rampRange && id != null && display) {
      const [low, high] = rampRange;
      const gradientStart = reverse.checked ? end.value : start.value;
      const gradientEnd = reverse.checked ? start.value : end.value;
      required(legend, "strong").textContent = labels.get(id)!;
      required<HTMLElement>(legend, "i").style.backgroundImage = `linear-gradient(90deg, ${gradientStart}, ${gradientEnd})`;
      const legendValues = required(legend, "div");
      legendValues.replaceChildren();
      for (const value of [low, middle != null && low < middle && middle < high ? middle : null, high]) {
        const label = document.createElement("span");
        label.textContent = value == null ? "" : mapReading(display, value);
        legendValues.append(label);
      }
    }
    map.triggerRepaint();
    showWarning();
  }

  function textPair(label: string, value: string) {
    const title = document.createElement("dt");
    const content = document.createElement("dd");
    title.textContent = label;
    content.textContent = value;
    return [title, content];
  }

  function syncReadout(row: number, status: ReplayPosition["status"], observed: number | null, altitude: number | null) {
    const rows = textPair("Source row", row.toLocaleString());
    const recordedTime = track.elapsedSeconds[row];
    if (recordedTime != null) rows.push(...textPair("Elapsed", `${displayedNumber(recordedTime)} s`));
    rows.push(...textPair("GPS position", positionLabels[status]));
    const altitudeText = altitude == null ? "Unavailable"
      : replayAltitude(track, channels, cursor?.sourceRow ?? row, altitude) + (observed == null ? " (estimated)" : "");
    rows.push(...textPair("Altitude", altitudeText));
    for (const id of markerValues) {
      const value = values.get(id)?.[row];
      const channel = channels.get(id)!;
      const scale = value == null ? scales.get(id)! : channelScale(channel, Math.abs(value));
      const label = labelFor(channel, scale);
      rows.push(...textPair(label, value == null ? "—" : mapReading(scale, value)));
    }
    readout.replaceChildren(...rows);
    readout.hidden = false;
  }

  function drawMarker(project: ProjectFlightPoint) {
    const projected = cursor && project(cursor.coordinate, geometry.altitude(cursor));
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const visible = projected && projected[0] >= 0 && projected[1] >= 0 && projected[0] <= width && projected[1] <= height;
    position.hidden = !visible;
    if (!cursor || !projected || !visible) {
      readout.style.transform = "translate(10px, 100px)";
      return;
    }
    const ground = project(cursor.coordinate, 0);
    position.dataset.groundX = ground ? String(ground[0]) : "";
    position.dataset.groundY = ground ? String(ground[1]) : "";
    const [screenX, screenY] = projected;
    position.dataset.screenX = String(screenX);
    position.dataset.screenY = String(screenY);
    position.style.transform = `translate(${screenX}px,${screenY}px)`;
    const left = Math.max(8, Math.min(width - Math.max(280, readout.offsetWidth + 8), screenX + 12));
    const top = Math.max(8, Math.min(height - Math.max(160, readout.offsetHeight + 8), screenY - 76));
    readout.style.transform = `translate(${left}px,${top}px)`;
  }

  function setPosition(target: number, notify: boolean, exactSourceRow?: number) {
    x = Math.max(scope.min, Math.min(scope.max, target));
    const previous = selected;
    selected = exactSourceRow ?? nearestRow(timeline.rows, x, scope);
    // At a restored boundary two rows can share a timestamp. Keep an explicitly inspected row,
    // otherwise prefer the flight's own first sample over an earlier ground sample.
    const startRow = origin?.source.startSourceRow;
    if (exactSourceRow === undefined && startRow !== undefined && selected < startRow &&
        timeline.x[selected] === scope.min && timeline.x[startRow] === scope.min) selected = startRow;
    const { point, status } = flightPosition(parts, track.fixes, selected, timeline.x[selected]);
    const observed = recordedAltitude(track, selected);
    const altitude = observed ?? point?.altitude ?? null;
    cursor = point && { ...point, altitude };
    time.value = String(x);
    elapsed.value = timed ? formatElapsed(x) : `Row ${selected + 1}`;
    time.setAttribute("aria-valuetext", timed ? `${elapsed.value} from recording start` : elapsed.value);
    const hideWarning = !outsideFlight(origin?.source, selected, x, timeline);
    if (outside.hidden !== hideWarning) outside.hidden = hideWarning;
    elapsed.dataset.x = String(x);
    elapsed.dataset.seconds = String(timed ? x : "");
    position.dataset.sourceRow = String(selected);
    position.dataset.lat = cursor ? String(cursor.coordinate[1]) : "";
    position.dataset.lon = cursor ? String(cursor.coordinate[0]) : "";
    position.dataset.altitude = altitude == null ? "" : String(altitude);
    position.dataset.renderedAltitude = cursor ? String(geometry.altitude(cursor)) : "";
    position.toggleAttribute("data-estimated", status === "estimated");
    syncReadout(selected, status, observed, altitude);
    map.triggerRepaint();
    if (notify && previous !== selected) onRow(selected);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(animation);
    play.textContent = "Play";
  }
  function setScopePlayback() {
    section.dataset.rangeMin = String(scope.min);
    section.dataset.rangeMax = String(scope.max);
    time.min = String(scope.min);
    time.max = String(scope.max);
    time.disabled = scope.max <= scope.min;
    play.disabled = time.disabled || !hasPath();
    interval.textContent = timed ? `${formatElapsed(scope.min)}–${formatElapsed(scope.max)} elapsed`
      : `rows ${nearestRow(timeline.rows, scope.min, scope) + 1}–${nearestRow(timeline.rows, scope.max, scope) + 1}`;
    duration.parentElement!.hidden = !timed;
    duration.value = timed ? formatElapsed(scope.max - scope.min) : "";
  }
  function update(nextRange: AxisRange | null, row: number | null) {
    const incoming = scopeFor(timeline.rows, nextRange);
    const rangeChanged = scope.min !== incoming.min || scope.max !== incoming.max;
    if (!rangeChanged && (row == null || row === selected)) return;
    stop();
    if (rangeChanged) {
      scope = incoming;
      parts = pathFor(track.fixes, timeline.x, scope);
      updateGeometry();
      setScopePlayback();
      if (hasPath() && renderReady && camera !== "ground") setCamera(camera, true, false);
    }
    const desired = row == null ? x : timeline.x[row] ?? x;
    const valid = desired >= scope.min && desired <= scope.max;
    setPosition(desired, false, valid ? row ?? undefined : undefined);
  }

  play.addEventListener("click", () => {
    if (running) { stop(); return; }
    running = true;
    if (x >= scope.max) setPosition(scope.min, true);
    play.textContent = "Pause";
    let previous = performance.now();
    const tick = (now: number) => {
      if (!running) return;
      const next = x + (now - previous) * Number(speed.value) / 1000;
      previous = now;
      setPosition(next, true);
      if (x >= scope.max) stop();
      if (running) animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
  }, { signal });
  time.addEventListener("input", () => {
    stop();
    setPosition(Number(time.value), true);
  }, { signal });

  const loadChannels = async () => {
    const request = ++selectionRequest;
    const ids = [color, ...marker].filter(control => control.value !== "").map(control => Number(control.value));
    markerValues = [...new Set(ids)];
    const missing = markerValues.filter(id => !values.has(id));
    try {
      if (missing.length) {
        const data = await plotChannels(log.logId, missing);
        if (signal.aborted) return;
        for (const series of data.series) values.set(series.channelId, series.values);
      }
      if (request !== selectionRequest || signal.aborted) return;
      channelError = "";
      updateGeometry();
      setPosition(x, false, selected ?? undefined);
    } catch (error) {
      if (request === selectionRequest && !signal.aborted) {
        channelError = `Could not read marker values. ${describeError(error)}`;
        showWarning();
      }
    }
  };
  color.addEventListener("change", () => {
    setRangeNotice(!auto.checked || useMidpoint.checked
      ? "Color channel changed. Color scaling returned to Auto range." : "");
    auto.checked = true;
    useMidpoint.checked = false;
    midpoint.value = "";
    manualBounds = manualMidpoint = undefined;
    updateGeometry();
    void loadChannels();
  }, { signal });
  marker.forEach(select => select.addEventListener("change", loadChannels, { signal }));
  auto.addEventListener("input", () => {
    if (!auto.checked) manualBounds ??= autoRange;
    setRangeNotice("");
  }, { signal });
  useMidpoint.addEventListener("input", () => {
    if (useMidpoint.checked && manualMidpoint == null && autoRange) {
      const [low, high] = auto.checked ? autoRange : manualBounds ?? autoRange;
      manualMidpoint = ((low ?? autoRange[0]) + (high ?? autoRange[1])) / 2;
    }
  }, { signal });
  for (const control of [start, end, reverse, auto, min, max, useMidpoint, midpoint, exaggeration]) {
    control.addEventListener("input", () => {
      if (control === min || control === max || control === midpoint) {
        const scale = scales.get(Number(color.value));
        const value = Number.isFinite(control.valueAsNumber) ? scale?.invert(control.valueAsNumber) : undefined;
        if (control === midpoint) manualMidpoint = value;
        else if (manualBounds) manualBounds[control === min ? 0 : 1] = value;
      }
      updateGeometry(control === auto);
      setPosition(x, false, selected ?? undefined);
    }, { signal });
  }
  basemap.addEventListener("change", () => { basemapError = ""; updateBasemap(); showWarning(); }, { signal });
  offline.addEventListener("click", () => {
    basemap.value = "offline";
    basemap.dispatchEvent(new Event("change"));
    basemap.focus();
  }, { signal });
  opacity.addEventListener("input", updateBasemap, { signal });
  cameraButtons.forEach(button => button.addEventListener("click", () => {
    const mode = button.dataset.cameraMode as Camera;
    setCamera(mode, mode !== "ground", true);
  }, { signal }));

  const updateCameraData = () => {
    section.dataset.pitch = String(map.getPitch());
    section.dataset.bearing = String(map.getBearing());
    section.dataset.zoom = String(map.getZoom());
    const center = map.getCenter();
    section.dataset.centerLon = String(center.lng);
    section.dataset.centerLat = String(center.lat);
  };
  map.on("move", updateCameraData);
  map.on("movestart", () => {
    // Showing the notice resizes the flexible replay viewport. MapLibre also
    // emits movestart for that layout change, even with a stationary camera.
    if (map.isMoving()) imageryNotice.hidden = true;
  });
  map.on("idle", () => {
    imageryNotice.hidden = basemap.value !== "imagery" || opacity.valueAsNumber === 0 || !imageryUnavailable(map);
  });
  updateCameraData();
  map.on("error", event => {
    // Basemap outages can leave useful cached tiles. Keep the flight overlay available.
    const sourceId = "sourceId" in event ? event.sourceId : undefined;
    if (sourceId === "osm" || sourceId === "nasa-gibs" || sourceId === "usgs-naip") {
      if (sourceId === "osm" && basemap.value === "osm") {
        basemapError = "Some basemap tiles are unavailable.";
      }
      if (basemap.value === "imagery") map.triggerRepaint();
    } else {
      graphicsError = `Flight Map: ${event.error.message}`;
    }
    showWarning();
  });

  function refreshUnits() {
    refreshLabels();
    refreshScale();
    refreshMeasurement?.();
    updateGeometry(true);
    setPosition(x, false, selected ?? undefined);
  }
  updateGeometry(true);
  setScopePlayback();
  const initialX = sourceRow == null ? scope.min : timeline.x[sourceRow] ?? scope.min;
  const initialRow = initialX >= scope.min && initialX <= scope.max ? sourceRow : null;
  setPosition(initialX, false, initialRow ?? undefined);
  map.once("style.load", () => {
    try {
      refreshMeasurement = addMeasurement(map, section, signal);
      const drawPath = makeFlightCanvas(pathCanvas, bounds => {
        for (const field of ["minX", "minY", "maxX", "maxY"] as const) {
          const key = `path${field[0].toUpperCase()}${field.slice(1)}`;
          if (bounds) section.dataset[key] = String(bounds[field]);
          else delete section.dataset[key];
        }
      });
      map.on("render", () => drawMarker(drawPath(map, geometry)));
      renderReady = true;
      updateBasemap();
      setCamera(camera, true, false);
    } catch (error) {
      graphicsError = describeError(error);
      showWarning();
    }
  });
  if (channelControls.some(select => select.value)) void loadChannels();

  const mounted = { update };
  activeMaps.set(container, mounted);
  function dispose() {
    if (activeMaps.get(container) === mounted) activeMaps.delete(container);
    // A slow track request may finish mounting after its recording has already been replaced.
    if (container.isConnected) {
      const channel = colorChannel();
      savedColorScale = channel ? {
        channel,
        bounds: auto.checked ? null : [manualBounds?.[0] ?? autoRange?.[0], manualBounds?.[1] ?? autoRange?.[1]],
        midpoint: useMidpoint.checked ? manualMidpoint ?? null : null,
      } : undefined;
      marker.forEach((select, index) => {
        const label = select.value === "" ? "" : channels.get(Number(select.value))?.label ?? "";
        savedControls.set(`marker${index}`, label);
      });
      for (const [name, control] of Object.entries(controls)) {
        savedControls.set(name, control instanceof HTMLInputElement && control.type === "checkbox"
          ? control.checked : control.value);
      }
    }
    stop();
    listener.abort();
    resize.disconnect();
    map.remove();
    section.remove();
  }
  return { dispose, pause: stop, refreshUnits };
}
