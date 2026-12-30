import { invoke, isTauri } from "@tauri-apps/api/core";
import { openLogPath, openLogSet, pickLog, releaseLog, sameLogPath, type FlightInterval, type FlightLog } from "./flight-api";
import { mountFlightLogs, type OpenedFlight } from "./flight-logs";
import { mountLibrary } from "./library";
import { mountPreview, type PreviewRequest } from "./library-preview";
import type { SampleTarget } from "./recording-metrics";
import { mountLegacyImport } from "./legacy-import";
import { siteCancelScan, siteIndex, type SiteSnapshot } from "./site-api";
import type { mountSites } from "./sites-view";
import { formatAxisPosition } from "./telemetry-chart";
import { describeError, icon, required } from "./ui";
import { Viewer } from "./viewer";
import { mountSettings } from "./settings";
import { monitorFleet, reportMarkup, updatesButton } from "./trends/monitor";
import type { ReadingRequest } from "./trends/api";
import { flightLabel } from "./trends/chart-model";
import { traceView, type TrendTrace, type TraceView } from "./trends/trace";
import "./style.css";

const app = required<HTMLDivElement>(document, "#app");
app.innerHTML = `
  <header class="app-bar">
    <div class="product"><span class="product-mark">${icon("activity")}</span><span class="product-wordmark">Rusty Log Explorer</span></div>
    <nav class="app-nav" aria-label="Views">
      <a href="#library" data-nav="library">${icon("folder")} Library</a>
      <a href="#telemetry" data-nav="telemetry">${icon("activity")} Telemetry</a>
      <a href="#flight-map" data-nav="flight-map">${icon("map")} Flight Map</a>
      <a href="#flight-logs" data-nav="flight-logs">${icon("file")} Flight Logs</a>
      <a href="#trends" data-nav="trends">${icon("activity")} Trends <span data-trend-badge hidden></span></a>
      <a href="#sites" data-nav="sites">${icon("layers")} Site maps</a>
      <a href="#voice-pack" data-nav="voice-pack">${icon("file")} Voice Pack</a>
      <a href="#models" data-nav="models">${icon("layers")} Models</a>
    </nav>
    <div class="app-actions">
      ${updatesButton}
      <a class="settings-link" href="#settings" data-nav="settings">${icon("settings")} Settings</a>
      <button type="button" class="open-button" data-open aria-keyshortcuts="Control+O">
        ${icon("folder")} <span data-open-label>Open log</span> <kbd>Ctrl O</kbd>
      </button>
    </div>
  </header>
  ${reportMarkup}
  <div class="error-banner" hidden><p role="alert" data-error></p><button type="button" class="tool-button" aria-label="Dismiss error">${icon("close")}</button></div>
  <section class="flight-origin" aria-label="Originating flight" data-flight-origin hidden>
    <div class="flight-origin-details" tabindex="-1" data-flight-origin-details>
      <strong data-flight-origin-aircraft></strong>
      <strong data-flight-origin-label></strong>
      <span data-flight-origin-kind></span>
      <span data-flight-origin-interval></span>
      <span class="flight-origin-source" data-flight-origin-source></span>
    </div>
    <div class="flight-origin-actions">
      <button type="button" class="group-action" data-flight-origin-restore></button>
      <button type="button" class="group-action" data-flight-origin-return></button>
    </div>
  </section>
  <main class="app-main">
    <section class="settings-page" aria-label="Settings" data-settings hidden></section>
    <section class="library-page" aria-label="Library" data-library hidden><div data-library-content></div></section>
    <section class="telemetry-page" data-telemetry></section>
    <section class="map-page" aria-label="Recorded flight" data-flight-page hidden></section>
    <section class="logbook-page" aria-label="Flight Logs" data-flight-logs hidden></section>
    <section aria-label="Trends" data-trends-page hidden></section>
    <section class="site-page" aria-label="Site maps" data-sites hidden></section>
    <section aria-label="Voice Pack" data-voice-pack hidden></section>
    <section class="models-page" aria-label="Model Explorer" data-models hidden></section>
    <section class="map-page" aria-label="Map check" data-map hidden></section>
  </main>`;

const flightOriginBar = required<HTMLElement>(app, "[data-flight-origin]");
const flightOriginDetails = required<HTMLElement>(flightOriginBar, "[data-flight-origin-details]");
const restoreFlightButton = required<HTMLButtonElement>(flightOriginBar, "[data-flight-origin-restore]");
const returnToFlightButton = required<HTMLButtonElement>(flightOriginBar, "[data-flight-origin-return]");
const telemetryPage = required<HTMLElement>(app, "[data-telemetry]");
const libraryPage = required<HTMLElement>(app, "[data-library]");
const flightPage = required<HTMLElement>(app, "[data-flight-page]");
const flightLogsPage = required<HTMLElement>(app, "[data-flight-logs]");
const trendsPage = required<HTMLElement>(app, "[data-trends-page]");
const sitePage = required<HTMLElement>(app, "[data-sites]");
const voicePackPage = required<HTMLElement>(app, "[data-voice-pack]");
const modelsPage = required<HTMLElement>(app, "[data-models]");
const settingsPage = required<HTMLElement>(app, "[data-settings]");
const mapPage = required<HTMLElement>(app, "[data-map]");
const errorBanner = required<HTMLElement>(app, ".error-banner");
const errorText = required<HTMLElement>(errorBanner, "[data-error]");
const openButton = required<HTMLButtonElement>(app, "[data-open]");
const openLabel = required<HTMLElement>(openButton, "[data-open-label]");
const navigation = required(app, ".app-nav");
const mapDiagnostics = isTauri()
  ? invoke<boolean>("map_diagnostics_enabled").catch(() => false)
  : Promise.resolve(import.meta.env.DEV);
void mapDiagnostics.then(enabled => {
  if (enabled) navigation.insertAdjacentHTML("beforeend",
    `<a href="#map-check" data-nav="map-check">${icon("map")} Map check</a>`);
});
let browsing = false;
let voicePackMounted = false;
let modelsMounted = false;
let routeRevision = 0;
let exitMap: (() => void) | null = null;
let currentLog: FlightLog | null = null;
interface ViewerFlight {
  source: Omit<FlightInterval, "label"> & { path: string };
  aircraft: string;
  sourceLabel: string;
  label: string;
  returnTo: "library" | "trends";
}
let flightOrigin: OpenedFlight | ViewerFlight | null = null;
let readingRequest = 0;
let focusFlightOrigin = false;
let returnTarget: OpenedFlight | null = null;
let libraryRoot: string | null = null;
let siteSnapshot: SiteSnapshot | null = null;
const sitesByRecording = new Map<string, number>();
let siteRequest = 0;
let scanningSites = false;
let logbookView: ReturnType<typeof mountFlightLogs> | null = null;
let siteView: ReturnType<typeof mountSites> | null = null;
let mountedFlight: { log: FlightLog; host: HTMLElement; dispose?: () => void; pause?: () => void; refreshUnits?: () => void } | null = null;

const viewer = new Viewer(telemetryPage, () => void browse(), showError);
let reviewUpdates: [aircraft?: string, candidateId?: string] | null = null;
required(telemetryPage, ".viewer-heading").insertAdjacentHTML("beforeend",
  `<a href="#trends" data-trend-shortcut>${icon("activity")}<span>Trends<small></small></span>${icon("chevronRight")}</a>`);
const monitor = monitorFleet(app, {
  openReading: openTrendReading,
  settled: (path): Promise<boolean> => library.whenSettled(path),
  reconcile: (path): void => library.refreshPassive(path),
  publish: data => logbookView?.fleetUpdated(data),
  review(aircraft, candidateId) {
    if (!flightLogsPage.hidden && logbookView) logbookView.reviewUpdates(aircraft, candidateId);
    else {
      reviewUpdates = [aircraft, candidateId];
      location.hash = "flight-logs";
    }
  },
  error: showError,
});
const library = mountLibrary(required(libraryPage, "[data-library-content]"), async request => {
  clearError();
  if (request.role === "set" || request.role === "solo") {
    const [primary, ...comparisons] = await openLogSet(request.role === "set" ? request.paths : [request.path]);
    showRecording(primary, null, { comparisons });
  } else if (request.role === "compare") {
    if (!currentLog) throw new Error("Open the primary recording first or check the logs to compare in Library.");
    if (sameLogPath(request.path, currentLog.sourcePath)) throw new Error("Choose a different recording from the primary.");
    const primary = currentLog;
    const comparison = await openLogPath(request.path, "compare");
    if (currentLog !== primary) return;
    if (flightOrigin && "returnTo" in flightOrigin && flightOrigin.returnTo === "trends") {
      showRecording(currentLog, null, { comparisons: [comparison] });
    } else viewer.setComparison(comparison);
    location.hash = "telemetry";
  } else {
    showRecording(await openLogPath(request.path));
  }
}, showError, (path, trigger) => {
  const retryErrors = trigger !== "library";
  logbookView?.setLibrary(path, retryErrors);
  monitor.schedule(path, trigger);
  void refreshSites(path, retryErrors);
}, {
  opening: monitor.opening,
  onPassiveChange: (path, probe) => monitor.schedule(path, probe ? "signal" : "files"),
  mountPreview: (host, onSummary) => mountPreview(host, openPreview, onSummary),
  invalidateMembership() {
    // Retire pending UI callbacks as well as the native readers. A failed
    // refresh must not leave an old site's archived recordings queryable.
    ++siteRequest;
    monitor.invalidate();
    logbookView?.invalidateReview();
    siteSnapshot = null;
    sitesByRecording.clear();
    siteView?.setIndex({ revision: "", sites: [], scanned: 0, cached: 0, removed: 0, statusCounts: {} });
  },
  getFlyingSites: () => siteSnapshot?.sites ?? [],
  matchSite: (_, file) => file.moved ? null :
    sitesByRecording.get(file.originalRelativePath.replaceAll("\\", "/").toLowerCase()) ?? null,
});
mountLegacyImport(required(libraryPage, "[data-import]"), showError, () => {
  logbookView?.invalidateReview();
  if (libraryRoot) monitor.schedule(libraryRoot, "history");
  if (libraryRoot) void refreshSites(libraryRoot, false);
});
openButton.addEventListener("click", () => void browse());
restoreFlightButton.addEventListener("click", () => {
  viewer.restoreFlightInterval();
  if (!flightPage.hidden) {
    void showFlightMap().catch(error => showError(`Could not restore the map interval. ${describeError(error)}`));
  }
});
returnToFlightButton.addEventListener("click", () => {
  if (!flightOrigin) return;
  if ("returnTo" in flightOrigin) {
    location.hash = flightOrigin.returnTo;
    return;
  }
  returnTarget = flightOrigin;
  location.hash = "flight-logs";
});
required(errorBanner, "button").addEventListener("click", clearError);
window.addEventListener("hashchange", () => void setRoute());
window.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== "o") return;
  event.preventDefault();
  void browse();
});

function showError(message: string): void {
  errorBanner.hidden = false;
  errorText.textContent = message;
}

function clearError(): void {
  errorBanner.hidden = true;
  errorText.textContent = "";
}

async function refreshSites(path: string, retryErrors: boolean): Promise<void> {
  const request = ++siteRequest;
  if (path !== libraryRoot) {
    siteSnapshot = null;
    sitesByRecording.clear();
    library.refreshSites();
    siteView?.setIndex({ revision: "", sites: [], scanned: 0, cached: 0, removed: 0, statusCounts: {} });
  }
  libraryRoot = path;
  scanningSites = true;
  siteView?.setBusy(true);
  try {
    const next = await siteIndex(path, retryErrors);
    if (request !== siteRequest) return;
    siteSnapshot = next;
    // The Library and Site maps enumerate the same logical paths. Use the
    // existing Windows source keys and exclude virtual ZIP member records.
    sitesByRecording.clear();
    for (const site of next.sites) {
      for (const record of site.records) {
        if (record.memberOrdinal === null) sitesByRecording.set(record.key, site.id);
      }
    }
    library.refreshSites();
    siteView?.setIndex(next);
  } catch (error) {
    if (request === siteRequest) showError(`Could not index the library. ${describeError(error)}`);
  } finally {
    if (request === siteRequest) {
      scanningSites = false;
      siteView?.setBusy(false);
    }
  }
}

async function showSites(): Promise<void> {
  if (!siteView) {
    const { mountSites } = await import("./sites-view");
    const diagnostics = await mapDiagnostics;
    if (sitePage.hidden) return;
    if (!siteView) {
      siteView = mountSites(sitePage, showError, diagnostics);
      siteView.setRefresh(() => {
        if (scanningSites) {
          const request = ++siteRequest;
          void siteCancelScan().catch(error => showError(describeError(error))).finally(() => {
            if (request !== siteRequest) return;
            scanningSites = false;
            siteView?.setBusy(false);
          });
        } else if (libraryRoot) void refreshSites(libraryRoot, true);
        else location.hash = "library";
      });
      if (siteSnapshot) siteView.setIndex(siteSnapshot);
      siteView.setRecording(currentLog?.sourcePath);
      siteView.setBusy(scanningSites);
    }
  }
  siteView.activate();
}

async function openPreview({ path, destination, flight, target }: PreviewRequest): Promise<void> {
  clearError();
  const log = await openLogPath(path);
  showRecording(log, flight ? {
    source: { ...flight, path }, aircraft: flight.model, sourceLabel: log.fileName, label: flight.label, returnTo: "library",
  } : null, { destination, target });
}

async function openTrendReading({ snapshot, point, anchor, findingId, baselineFlightId, contributor, isCurrent }: ReadingRequest): Promise<boolean> {
  const request = ++readingRequest;
  const route = routeRevision;
  const previousLogId = currentLog?.logId ?? null;
  const current = () => request === readingRequest && route === routeRevision &&
    location.hash === "#trends" && !browsing && isCurrent() && monitor.snapshot() === snapshot &&
    (currentLog?.logId ?? null) === previousLogId;
  if (!current()) return false;
  const trace = await invoke<TrendTrace>("trend_trace", {
    revision: snapshot.revision, pointId: point.id, anchor, findingId, baselineFlightId,
  });
  if (!current()) return false;
  const { primary, baseline } = trace;
  const flight = snapshot.fleet.flights.find(f => f.id === point.flightId);
  const reference = baseline && snapshot.fleet.flights.find(f => f.id === baselineFlightId);
  if (!flight || primary.flightId !== point.flightId || primary.anchorRow !== point[anchor]?.row
      || baseline?.flightId !== baselineFlightId || (baseline && !reference)) {
    throw new Error("This reading is no longer available. Refresh Trends and try again.");
  }

  // Keep the existing Telemetry recording usable if the pilot moves on while
  // this file opens. Release only the unused ID after validating the result.
  const log = await openLogPath(primary.path, "primary", {
    root: snapshot.root, aircraft: primary.aircraft, digest: primary.digest, previousLogId,
  });
  let unused: string | null = log.logId;
  try {
    if (!current()) return false;
    const view = traceView(log, trace, reference ? flightLabel(reference) : "", contributor);
    const { path, startSeconds, endSeconds, startSourceRow, endSourceRow } = primary;
    clearError();
    showRecording(log, {
      source: { path, startSeconds, endSeconds, startSourceRow, endSourceRow }, aircraft: primary.aircraft,
      label: flightLabel(flight), sourceLabel: log.fileName, returnTo: "trends",
    }, { destination: "telemetry", target: { channelId: view.selected[0], sourceRow: primary.anchorRow, onlyChannel: true }, trace: view });
    unused = previousLogId;
    return true;
  } finally {
    if (unused) void releaseLog(unused).catch(error => showError(describeError(error)));
  }
}

function showRecording(log: FlightLog, origin: OpenedFlight | ViewerFlight | null = null,
  { destination, target, comparisons, trace }: { destination?: PreviewRequest["destination"]; target?: SampleTarget; comparisons?: FlightLog[]; trace?: TraceView } = {}): void {
  mountedFlight?.dispose?.();
  mountedFlight = null;
  flightPage.replaceChildren();
  currentLog = log;
  flightOrigin = origin;
  focusFlightOrigin = origin !== null;
  returnTarget = null;
  siteView?.setRecording(log.sourcePath);
  viewer.setLog(log, origin ? { ...origin.source, label: origin.label } : null, target, comparisons, trace);
  if (destination && location.hash !== "#" + destination) location.hash = destination;
  else if (location.hash === "#flight-map" || location.hash === "#telemetry") void setRoute();
  else location.hash = "telemetry";
}

function updateFlightOrigin(): void {
  const origin = flightOrigin;
  flightOriginBar.hidden = !origin || (telemetryPage.hidden && flightPage.hidden);
  if (!origin || flightOriginBar.hidden) return;

  const { label, source, sourceLabel } = origin;
  const position = (seconds: number) => formatAxisPosition(seconds, "elapsedSeconds");
  const aircraft = required<HTMLElement>(flightOriginBar, "[data-flight-origin-aircraft]");
  aircraft.textContent = "returnTo" in origin ? origin.aircraft
    : origin.origin.kind === "logbook" ? origin.origin.aircraft : origin.source.aircraft;
  aircraft.title = "returnTo" in origin && origin.returnTo === "library" ? `Library group: ${origin.aircraft}` : aircraft.textContent;
  required(flightOriginBar, "[data-flight-origin-kind]").textContent =
    "origin" in origin && origin.origin.kind === "logbook" ? "Logbook interval" : "Flight interval";
  required(flightOriginBar, "[data-flight-origin-label]").textContent = label;
  required(flightOriginBar, "[data-flight-origin-interval]").textContent =
    `${position(source.startSeconds)}–${position(source.endSeconds)} elapsed`;
  const sourceName = required<HTMLElement>(flightOriginBar, "[data-flight-origin-source]");
  sourceName.textContent = sourceLabel;
  sourceName.hidden = sourceLabel === currentLog?.fileName;
  sourceName.title = source.path;
  const fromReview = "origin" in origin && origin.origin.kind === "review";
  restoreFlightButton.textContent = `Restore ${fromReview ? "candidate flight" : label} interval`;
  returnToFlightButton.textContent = fromReview ? "Back to review"
    : "returnTo" in origin ? (origin.returnTo === "trends" ? "Back to Trends" : "Back to Library")
    : "Back to logbook";
  if (focusFlightOrigin) {
    focusFlightOrigin = false;
    flightOriginDetails.focus();
  }
}

async function showFlightMap(): Promise<void> {
  const log = currentLog;
  if (!log) {
    flightPage.textContent = "Open a recording to view its GPS path.";
    return;
  }
  const module = await import("./flight-map");
  if (currentLog !== log || flightPage.hidden) return;
  const { range, sourceRow } = viewer.mapSelection();
  if (mountedFlight?.log === log) {
    module.updateFlightMap(mountedFlight.host, range, sourceRow);
    return;
  }
  const host = document.createElement("div");
  host.className = "flight-map-host";
  flightPage.replaceChildren(host);
  const instance: NonNullable<typeof mountedFlight> = { log, host };
  mountedFlight = instance;
  try {
    const map = await module.mountFlightMap(host, log, range, sourceRow, (row) => {
      if (currentLog === log && location.hash === "#flight-map") viewer.selectSourceRow(row);
    }, flightOrigin);
    if (mountedFlight === instance) {
      instance.dispose = map.dispose;
      instance.pause = map.pause;
      instance.refreshUnits = map.refreshUnits;
      const selection = viewer.mapSelection();
      module.updateFlightMap(instance.host, selection.range, selection.sourceRow);
    } else map.dispose();
  } catch (error) {
    if (mountedFlight !== instance) return;
    mountedFlight = null;
    throw error;
  }
}

async function browse(): Promise<void> {
  if (browsing) return;
  if (!isTauri()) {
    showError("Open the desktop app to choose a local log file.");
    return;
  }

  clearError();
  ++readingRequest;
  browsing = true;
  openButton.disabled = true;
  openLabel.textContent = "Opening…";
  viewer.setBrowseBusy(true);
  try {
    const log = await pickLog();
    if (!log) return;
    showRecording(log);
  } catch (error) {
    showError(`Could not open log. ${describeError(error)}`);
  } finally {
    browsing = false;
    openButton.disabled = false;
    openLabel.textContent = "Open log";
    viewer.setBrowseBusy(false);
  }
}

async function setRoute(): Promise<void> {
  const revision = ++routeRevision;
  let route = location.hash.slice(1) || "telemetry";
  if (route !== "flight-map") mountedFlight?.pause?.();
  if (route === "map-check" && !await mapDiagnostics) route = "telemetry";
  if (revision !== routeRevision) return;

  for (const link of app.querySelectorAll<HTMLAnchorElement>("[data-nav]")) {
    if (link.dataset.nav === route) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }

  libraryPage.hidden = route !== "library";
  if (!libraryPage.hidden) library.refreshSites();
  flightPage.hidden = route !== "flight-map";
  sitePage.hidden = route !== "sites";
  voicePackPage.hidden = route !== "voice-pack";
  modelsPage.hidden = route !== "models";
  settingsPage.hidden = route !== "settings";
  if (modelsPage.hidden) modelsPage.querySelector<HTMLDialogElement>("dialog[open]")?.close("cancel");
  flightLogsPage.hidden = route !== "flight-logs";
  trendsPage.hidden = route !== "trends";
  if (trendsPage.hidden) monitor.hide();
  else monitor.show();
  if (sitePage.hidden) siteView?.deactivate();
  telemetryPage.hidden = ["library", "flight-map", "map-check", "sites", "flight-logs", "trends", "voice-pack", "models", "settings"].includes(route);
  mapPage.hidden = route !== "map-check";
  updateFlightOrigin();
  if (route !== "map-check") {
    exitMap?.();
    exitMap = null;
    mapPage.replaceChildren();
    if (route === "flight-map") {
      try { await showFlightMap(); }
      catch (error) { if (revision === routeRevision) showError(`Could not open Flight Map. ${describeError(error)}`); }
    }
    if (route === "flight-logs" && !logbookView) {
      logbookView = mountFlightLogs(flightLogsPage, async flight => {
        const log = await openLogPath(flight.source.path);
        showRecording(log, flight);
      }, library.refreshAfterMove, monitor.onChange);
      logbookView.setLibrary(libraryRoot);
      const fleet = monitor.snapshot();
      if (fleet) logbookView.fleetUpdated(fleet);
    }
    if (route === "flight-logs") logbookView?.show();
    if (route === "flight-logs" && reviewUpdates) {
      logbookView?.reviewUpdates(...reviewUpdates);
      reviewUpdates = null;
    }
    if (route === "flight-logs" && returnTarget) {
      logbookView?.returnToSource(returnTarget);
      returnTarget = null;
    }
    if (route === "voice-pack" && !voicePackMounted) {
      try {
        const { mountVoicePack } = await import("./voice-pack");
        if (revision !== routeRevision) return;
        mountVoicePack(voicePackPage);
        voicePackMounted = true;
      } catch (error) {
        if (revision === routeRevision) showError(`Could not open Voice Pack. ${describeError(error)}`);
      }
    }
    if (route === "models" && !modelsMounted) {
      try {
        const { mountModels } = await import("./models");
        if (revision !== routeRevision) return;
        mountModels(modelsPage, {
          telemetryAircraft: () => {
            const snap = monitor.snapshot();
            return snap ? [...new Set(snap.fleet.aircraft)].sort() : [];
          },
          openFlightLogs: () => { location.hash = "flight-logs"; },
          openTrends: () => { location.hash = "trends"; },
        });
        modelsMounted = true;
      } catch (error) {
        if (revision === routeRevision) showError(`Could not open Model Explorer. ${describeError(error)}`);
      }
    }
    if (route === "sites") {
      try { await showSites(); }
      catch (error) { if (revision === routeRevision) showError(`Could not open Site maps. ${describeError(error)}`); }
    }
    return;
  }

  if (exitMap) return;
  const loading = document.createElement("p");
  loading.className = "map-route-status";
  loading.setAttribute("role", "status");
  loading.textContent = "Loading map check…";
  mapPage.replaceChildren(loading);
  try {
    const { mountMapCheck } = await import("./map-check");
    if (revision !== routeRevision) return;
    mapPage.replaceChildren();
    exitMap = mountMapCheck(mapPage);
  } catch (error) {
    if (revision !== routeRevision) return;
    loading.setAttribute("role", "alert");
    loading.textContent = `Could not open map check. ${describeError(error)}`;
    mapPage.replaceChildren(loading);
  }
}

void mountSettings(settingsPage, refreshUnits, showError).then(() => setRoute());

function refreshUnits() {
  viewer.refreshUnits();
  library.refreshUnits();
  logbookView?.refreshUnits();
  monitor.refreshUnits();
  mountedFlight?.refreshUnits?.();
  siteView?.refreshUnits();
}
