import { invoke } from "@tauri-apps/api/core";
import { plotChannels, type FlightInterval, type PlotData } from "./flight-api";
import type { LibraryPreviewSelection, LibraryRecordingMetadata } from "./library-model";
import { clockLabel, durationLabel, fileSize, intervalLabel } from "./library-format";
import { metricCard, mountPreviewPlot, refreshMetricCard } from "./library-plot";
import { exclusionNotice, metricKey, previewMetrics, type RecordingInterval, type SampleTarget } from "./recording-metrics";
import { describeError, icon, required } from "./ui";
import "./library-preview.css";

interface DetectedFlight extends RecordingInterval {
  confidence: string;
  evidence: string;
  startSeconds: number;
  endSeconds: number;
}

interface Preview {
  logId: string;
  clockMinutes: (number | null)[];
  summary: LibraryRecordingMetadata;
  recording: RecordingInterval | null;
  flights: DetectedFlight[];
}

export interface PreviewRequest {
  path: string;
  destination: "telemetry" | "flight-map";
  flight?: FlightInterval & { model: string };
  target?: SampleTarget;
}

export function mountPreview(
  host: HTMLElement,
  onOpen: (request: PreviewRequest) => Promise<void>,
  onSummary: (file: LibraryPreviewSelection, summary: LibraryRecordingMetadata) => void,
) {
  host.innerHTML = `
    <div class="preview-panel">
      <header class="preview-heading">
        <h2 data-preview-heading>Flight preview</h2>
        <strong data-preview-model hidden></strong>
        <span data-preview-date hidden></span>
        <button type="button" class="group-action" data-edit-metrics aria-expanded="false" hidden>${icon("adjust")} Choose metrics</button>
      </header>
      <p data-preview-status role="status"></p>
      <div data-preview-details hidden>
        <form data-preview-settings hidden>
          <p>Choose up to four readings for this aircraft. Save with all slots empty to hide the readings and chart.</p>
          <div data-metric-choices></div>
          <p data-metric-error role="alert" hidden>Each reading can only be selected once.</p>
          <div class="preview-actions">
            <button class="group-action primary" data-save-metrics>Save</button>
            <button type="button" class="group-action" data-clear-metrics>Clear all</button>
            <button type="button" class="group-action" data-reset-metrics>Use defaults</button>
            <button type="button" class="group-action" data-cancel-metrics>Cancel</button>
          </div>
        </form>
        <div data-preview-flights role="group" aria-label="Detected flights"></div>
        <div class="preview-durations">
          <div class="preview-stopwatch">${icon("stopwatch")}</div>
          <div data-preview-flight-duration>Flight duration<strong data-preview-duration></strong></div>
          <div data-preview-recording-duration>Recording duration<strong data-preview-total></strong></div>
          <div class="preview-period"><span data-preview-period></span><strong data-preview-time></strong></div>
          <div class="preview-switch">
            <div data-preview-recording-total>Recording duration <strong></strong></div>
            <button type="button" data-preview-scope></button>
            <span data-preview-none>No flight detected</span>
          </div>
        </div>
        <p data-preview-evidence hidden></p>
        <p data-preview-quality hidden></p>
        <div data-preview-metrics></div>
        <div data-preview-plot hidden></div>
        <footer class="preview-footer">
          <div class="preview-file">${icon("file")}
            <div><strong data-preview-name></strong><span data-preview-file-info></span></div>
          </div>
          <button type="button" class="open-button" data-preview-read hidden>Preview archived log</button>
          <div class="preview-actions">
            <button type="button" class="primary-button" data-preview-open>${icon("activity")} Open Telemetry</button>
            <button type="button" class="open-button" data-preview-map>${icon("map")} Flight Map</button>
          </div>
        </footer>
      </div>
    </div>`;
  const element = (key: string) => required<HTMLElement>(host, "[data-preview-" + key + "]");
  const status = element("status");
  const details = element("details");
  const read = required<HTMLButtonElement>(host, "[data-preview-read]");
  const scope = required<HTMLButtonElement>(host, "[data-preview-scope]");
  const open = required<HTMLButtonElement>(host, "[data-preview-open]");
  const map = required<HTMLButtonElement>(host, "[data-preview-map]");
  const metrics = element("metrics");
  const edit = required<HTMLButtonElement>(host, "[data-edit-metrics]");
  const form = required<HTMLFormElement>(host, "[data-preview-settings]");
  const choices = required<HTMLElement>(form, "[data-metric-choices]");
  const save = required<HTMLButtonElement>(form, "[data-save-metrics]");
  const reset = required<HTMLButtonElement>(form, "[data-reset-metrics]");
  const inspect = (target: SampleTarget) => void navigate("telemetry", target);
  const chart = mountPreviewPlot(element("plot"), metrics, inspect);
  let plot: { key: string; data: Promise<PlotData> } | null = null;
  let chartRevision = 0;
  let flightIndex = 0;
  let whole = false;
  let selection: LibraryPreviewSelection | null = null;
  let preview: Preview | null = null;
  let revision = 0;
  let opening = false;

  function message(text: string) {
    status.hidden = !text;
    status.textContent = text;
  }

  async function select(file: LibraryPreviewSelection | null, explicit: boolean) {
    const previous = selection;
    selection = file;
    // A passive catalog scan allocates fresh groups. Preserve the inspected
    // row and channel unless the actual selection or visible metrics changed.
    const sameMetrics = file && previous &&
      JSON.stringify(file.settings.previewMetrics) === JSON.stringify(previous.settings.previewMetrics);
    if (file && previous && file.root === previous.root && file.path === previous.path &&
        file.modifiedMs === previous.modifiedMs && file.sizeBytes === previous.sizeBytes &&
        (!file.archived || (sameMetrics && (!explicit || read.hidden)))) {
      if (preview && !sameMetrics) renderMetrics();
      return;
    }
    const request = ++revision;
    preview = null;
    plot = null;
    ++chartRevision;
    chart.clear();
    read.hidden = true;
    details.classList.remove("archived-summary");
    details.hidden = edit.hidden = element("model").hidden = element("date").hidden = true;
    element("heading").textContent = "Flight preview";
    setEditing(false);
    host.scrollTop = 0;
    if (!file) {
      message("Select a recording to preview its flights and measurements.");
      return;
    }
    element("name").textContent = file.name;
    element("name").title = "Double-click to open only this log in Telemetry";
    if (file.archived && !explicit) {
      // Checking a box, filtering, and refreshing may change the highlighted
      // file, but only a deliberate preview should open an archived source.
      element("heading").textContent = "Archived recording";
      element("file-info").textContent = fileSize(file.sizeBytes);
      details.classList.add("archived-summary");
      details.hidden = read.hidden = false;
      message("Archived logs are not checked automatically.");
      return;
    }
    message("Reading " + file.name + "…");
    try {
      const result = await invoke<Preview>("library_recording_preview", { root: file.root, path: file.path });
      if (revision !== request) return;
      onSummary(file, result.summary);
      if (!result.recording) {
        message(result.summary.detail || "This file has no readable telemetry.");
        return;
      }
      preview = result;
      flightIndex = 0;
      whole = result.flights.length === 0;
      element("model").textContent = file.model;
      const duration = durationLabel(result.recording.durationSeconds);
      element("total").textContent = duration;
      required(element("recording-total"), "strong").textContent = duration;
      const recorded = result.recording.startTimestamp ? "Recorded " + intervalLabel(result.recording) : "Recorded time unavailable";
      element("file-info").textContent = `${recorded} · ${fileSize(file.sizeBytes)}`;
      const flights = element("flights");
      flights.hidden = result.flights.length < 2;
      flights.replaceChildren();
      if (!flights.hidden) {
        result.flights.forEach((flight, index) => {
          const choice = document.createElement("button");
          choice.type = "button";
          choice.dataset.flightIndex = String(index);
          const label = document.createElement("strong");
          label.textContent = `Flight ${index + 1}` + (flight.confidence === "confirmed" ? "" : " · Tentative");
          const length = document.createElement("strong");
          length.textContent = durationLabel(flight.durationSeconds);
          choice.append(label, intervalLabel(flight), length);
          choice.onclick = () => {
            whole = false;
            flightIndex = index;
            renderInterval();
          };
          flights.append(choice);
        });
      }
      details.hidden = edit.hidden = element("model").hidden = element("date").hidden = false;
      message("");
      renderInterval();
    } catch (error) {
      if (request === revision) message("Could not preview " + file.name + ". " + describeError(error));
    }
  }

  function selectedFlight() {
    return whole ? undefined : preview?.flights[flightIndex];
  }

  function renderInterval() {
    if (!preview?.recording) return;
    const flight = selectedFlight();
    const interval = flight ?? preview.recording;
    const count = preview.flights.length;
    for (const button of element("flights").querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(!whole && Number(button.dataset.flightIndex) === flightIndex));
    }
    element("heading").textContent = flight ? "Flight preview" : "Recording preview";
    element("flight-duration").hidden = element("recording-total").hidden = !flight;
    element("recording-duration").hidden = !!flight;
    element("duration").textContent = flight ? durationLabel(flight.durationSeconds) : "";
    element("period").textContent = !flight ? "Recorded interval" : count === 1 ? "Flight interval"
      : `Flight ${flightIndex + 1} of ${count}`;
    element("time").textContent = intervalLabel(interval);
    element("date").textContent = interval.startTimestamp?.match(/^\d{4}-\d\d-\d\d/u)?.[0]
      ?? preview.summary.recordedDate ?? "Unknown date";
    scope.hidden = !count;
    scope.textContent = flight ? "View whole recording" : "Back to flight" + (count > 1 ? " " + (flightIndex + 1) : "");
    scope.insertAdjacentHTML("beforeend", icon("arrow"));
    element("none").hidden = count > 0;
    const evidence = element("evidence");
    evidence.textContent = flight && flight.confidence !== "confirmed" ? "Tentative flight · " + flight.evidence
      : preview.summary.classification === "generic" ? "Generic numeric data" : "";
    evidence.hidden = !evidence.textContent;
    const warning = element("quality");
    warning.textContent = exclusionNotice(interval);
    warning.hidden = !warning.textContent;
    map.disabled = !interval.hasGps;
    map.title = map.disabled ? "No usable GPS positions in this interval" : "";
    renderMetrics();
  }

  function renderMetrics() {
    if (!selection || !preview?.recording) return;
    const interval = selectedFlight() ?? preview.recording;
    const readings = previewMetrics(interval.metrics, selection.settings.previewMetrics);
    const { logId, clockMinutes } = preview;
    metrics.replaceChildren(...readings.map((choice, i) => {
      const minute = choice.channel && clockMinutes[choice.channel[choice.bound].sourceRow];
      return metricCard(choice, i, minute == null ? null : clockLabel(minute), inspect);
    }));
    metrics.hidden = selection.settings.previewMetrics?.length === 0;
    if (!metrics.hidden && !readings.length) metrics.textContent = "No default measurements available for this interval.";
    edit.disabled = preview.recording.metrics.length === 0 && selection.settings.previewMetrics === null;
    const request = ++chartRevision;
    const channels = [...new Set(readings.flatMap(({ channel }) => channel ? [channel.channelId] : []))];
    chart.clear();
    if (!channels.length) return;
    chart.prepare(readings, clockMinutes);
    const key = channels.join(",");
    if (plot?.key !== key) plot = { key, data: plotChannels(logId, channels) };
    void plot.data.then(data => {
      if (request === chartRevision) chart.show(data, clockMinutes, interval, readings);
    }).catch(error => {
      if (request !== chartRevision) return;
      plot = null;
      chart.fail("Could not plot the selected readings. " + describeError(error));
    });
  }

  function setEditing(active: boolean) {
    edit.setAttribute("aria-expanded", String(active));
    form.hidden = !active;
    if (!active || !selection || !preview?.recording) return;
    const all = preview.recording.metrics;
    const saved = previewMetrics(all, selection.settings.previewMetrics).map(metricKey);
    choices.replaceChildren();
    for (let i = 0; i < 4; i++) {
      const control = document.createElement("select");
      control.setAttribute("aria-label", "Measurement " + (i + 1));
      control.add(new Option("None", ""));
      for (const channel of all) {
        control.add(new Option("Min · " + channel.label, "min:" + channel.label));
        control.add(new Option("Max · " + channel.label, "max:" + channel.label));
      }
      const key = saved[i];
      if (key && ![...control.options].some(option => option.value === key)) {
        control.add(new Option(key + " (unavailable)", key));
      }
      control.value = key ?? "";
      choices.append(control);
    }
    validate();
    choices.querySelector("select")?.focus();
  }

  function validate() {
    const keys = [...choices.querySelectorAll("select")].map(input => input.value).filter(Boolean);
    save.disabled = new Set(keys).size !== keys.length;
    required<HTMLElement>(form, "[data-metric-error]").hidden = !save.disabled;
    return keys;
  }

  async function persist(keys: string[] | null) {
    if (!selection) return;
    const file = selection;
    save.disabled = reset.disabled = true;
    form.inert = true;
    try {
      await invoke("save_library_metrics", { path: file.root, model: file.model, metrics: keys });
      file.settings.previewMetrics = keys;
      if (file.settings === selection?.settings) {
        message("");
        setEditing(false);
        renderMetrics();
        edit.focus();
      }
    } catch (error) {
      if (file.settings === selection?.settings) message("Could not save measurements. " + describeError(error));
    } finally {
      reset.disabled = form.inert = false;
      validate();
    }
  }

  async function navigate(destination: PreviewRequest["destination"], target?: SampleTarget) {
    if (opening || !selection) return;
    const file = selection;
    const flight = selectedFlight();
    opening = true;
    details.inert = edit.disabled = true;
    message("Opening " + file.name + "…");
    try {
      await onOpen({
        path: file.path, destination, target,
        flight: flight && {
          model: file.model,
          label: "Flight " + (flightIndex + 1),
          startSeconds: flight.startSeconds, endSeconds: flight.endSeconds,
          startSourceRow: flight.startSourceRow, endSourceRow: flight.endSourceRow,
        },
      });
      if (selection?.path === file.path) message("");
    } catch (error) {
      if (selection?.path === file.path) message("Could not open " + file.name + ". " + describeError(error));
    } finally {
      opening = details.inert = false;
      edit.disabled = !preview?.recording?.metrics.length && selection?.settings.previewMetrics === null;
    }
  }

  scope.onclick = () => {
    whole = !whole;
    renderInterval();
  };
  read.onclick = () => { if (selection) void select(selection, true); };
  open.onclick = () => void navigate("telemetry");
  map.onclick = () => void navigate("flight-map");
  edit.onclick = () => setEditing(!!form.hidden);
  choices.onchange = validate;
  form.onsubmit = event => {
    event.preventDefault();
    const keys = validate();
    if (!save.disabled) void persist(keys);
  };
  required<HTMLButtonElement>(form, "[data-clear-metrics]").onclick = () => {
    for (const control of choices.querySelectorAll("select")) control.value = "";
    validate();
  };
  reset.onclick = () => void persist(null);
  required<HTMLButtonElement>(form, "[data-cancel-metrics]").onclick = () => {
    setEditing(false);
    edit.focus();
  };
  void select(null, false);
  function refreshUnits() {
    if (!selection || !preview?.recording) return;
    const interval = selectedFlight() ?? preview.recording;
    const readings = previewMetrics(interval.metrics, selection.settings.previewMetrics);
    for (const [i, card] of metrics.querySelectorAll<HTMLElement>(".preview-metric").entries()) {
      if (readings[i]) refreshMetricCard(card, readings[i]);
    }
    chart.refreshUnits();
  }

  return { select, refreshUnits };
}
