import { isTauri } from "@tauri-apps/api/core";
import { pickLog } from "./flight-api";
import { describeError, icon, required } from "./ui";
import { Viewer } from "./viewer";
import "./style.css";

const app = required<HTMLDivElement>(document, "#app");
app.innerHTML = `
  <header class="app-bar">
    <div class="product"><span class="product-mark">${icon("activity")}</span><span>Rusty Log Explorer</span></div>
    <nav class="app-nav" aria-label="Views">
      <a href="#telemetry" data-nav="telemetry">${icon("activity")} Telemetry</a>
      <a href="#map-check" data-nav="map-check">${icon("map")} Map check</a>
    </nav>
    <div class="app-actions">
      <button type="button" class="open-button" data-open aria-keyshortcuts="Control+O">
        ${icon("folder")} <span data-open-label>Open log</span> <kbd>Ctrl O</kbd>
      </button>
    </div>
  </header>
  <div class="error-banner" hidden><p role="alert" data-error></p><button type="button" class="tool-button" aria-label="Dismiss error">${icon("close")}</button></div>
  <main class="app-main">
    <section class="telemetry-page" data-telemetry></section>
    <section class="map-page" aria-label="Map check" data-map hidden></section>
  </main>`;

const telemetryPage = required<HTMLElement>(app, "[data-telemetry]");
const mapPage = required<HTMLElement>(app, "[data-map]");
const errorBanner = required<HTMLElement>(app, ".error-banner");
const errorText = required<HTMLElement>(errorBanner, "[data-error]");
const openButton = required<HTMLButtonElement>(app, "[data-open]");
const openLabel = required<HTMLElement>(openButton, "[data-open-label]");
const navigation = app.querySelectorAll<HTMLAnchorElement>("[data-nav]");
let browsing = false;
let routeRevision = 0;
let exitMap: (() => void) | null = null;

const viewer = new Viewer(telemetryPage, () => void browse(), showError);
openButton.addEventListener("click", () => void browse());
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

async function browse(): Promise<void> {
  if (browsing) return;
  if (!isTauri()) {
    showError("Open the desktop app to choose a local log file.");
    return;
  }

  clearError();
  browsing = true;
  openButton.disabled = true;
  openLabel.textContent = "Opening…";
  viewer.setBrowseBusy(true);
  try {
    const log = await pickLog();
    if (!log) return;
    if (location.hash === "#map-check") location.hash = "telemetry";
    viewer.setLog(log);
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
  const route = location.hash === "#map-check" ? "map-check" : "telemetry";

  for (const link of navigation) {
    if (link.dataset.nav === route) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }

  telemetryPage.hidden = route !== "telemetry";
  mapPage.hidden = route !== "map-check";
  if (route !== "map-check") {
    exitMap?.();
    exitMap = null;
    mapPage.replaceChildren();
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

void setRoute();
