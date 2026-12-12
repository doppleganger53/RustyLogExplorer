import { invoke } from "@tauri-apps/api/core";
import type { FlightInterval } from "./flight-api";
import type { LibraryPreviewSelection, LibraryRecordingMetadata } from "./library-model";
import { metricReading } from "./metric-reading";
import { exclusionNotice, metricKey, previewMetrics, type RecordingInterval, type SampleTarget } from "./recording-metrics";
import { formatElapsed } from "./telemetry-chart";
import { describeError, icon, required } from "./ui";
import "./library-preview.css";

interface DetectedFlight extends RecordingInterval {
  confidence: string;
  evidence: string;
  startSeconds: number;
  endSeconds: number;
}

interface Preview {
  summary: LibraryRecordingMetadata;
  recording: RecordingInterval | null;
  flights: DetectedFlight[];
}

export interface PreviewRequest {
  path: string;
  destination: "telemetry" | "flight-map";
  flight?: FlightInterval;
  target?: SampleTarget;
}

function duration(interval: RecordingInterval): string {
  return interval.durationSeconds === null ? "Unknown" : formatElapsed(interval.durationSeconds);
}

function timestamps({ startTimestamp, endTimestamp }: RecordingInterval): string {
  if (!startTimestamp || !endTimestamp) return "Recorded time unavailable";
  const start = startTimestamp.replace("T", " ");
  const end = endTimestamp.replace("T", " ");
  if (start === end) return start;
  const sameDay = start[10] === " " && start.slice(0, 11) === end.slice(0, 11);
  return start + " – " + (sameDay ? end.slice(11) : end);
}

export function mountPreview(host: HTMLElement, onOpen: (request: PreviewRequest) => Promise<void>) {
  host.innerHTML = `
    <div class="preview-panel">
      <h2>Flight preview</h2>
      <p data-preview-status role="status"></p>
      <div data-preview-details hidden>
        <strong data-preview-model></strong>
        <p data-preview-name></p>
        <select data-preview-scope aria-label="Preview interval"></select>
        <p data-preview-time></p>
        <p data-preview-evidence></p>
        <p data-preview-quality hidden></p>
        <div class="preview-durations">
          <div>Recording duration<strong data-preview-total></strong></div>
          <div hidden>Flight duration<strong data-preview-duration></strong></div>
        </div>
        <div class="preview-heading"><h3>Measurements</h3>
          <button type="button" class="group-action" data-edit-metrics aria-expanded="false">Choose metrics</button>
        </div>
        <form data-preview-settings hidden>
          <p>Choose three or four readings for this aircraft.</p>
          <div data-metric-choices></div>
          <div class="preview-actions">
            <button class="group-action primary" data-save-metrics>Save</button>
            <button type="button" class="group-action" data-reset-metrics>Use defaults</button>
            <button type="button" class="group-action" data-cancel-metrics>Cancel</button>
          </div>
        </form>
        <div data-preview-metrics></div>
        <div class="preview-actions">
          <button type="button" class="primary-button" data-preview-open>${icon("activity")} Open Telemetry</button>
          <button type="button" class="open-button" data-preview-map>${icon("map")} Flight Map</button>
        </div>
      </div>
    </div>`;
  const element = (key: string) => required<HTMLElement>(host, "[data-preview-" + key + "]");
  const status = element("status");
  const details = element("details");
  const scope = required<HTMLSelectElement>(host, "[data-preview-scope]");
  const open = required<HTMLButtonElement>(host, "[data-preview-open]");
  const map = required<HTMLButtonElement>(host, "[data-preview-map]");
  const metrics = element("metrics");
  const edit = required<HTMLButtonElement>(host, "[data-edit-metrics]");
  const form = required<HTMLFormElement>(host, "[data-preview-settings]");
  const choices = required<HTMLElement>(form, "[data-metric-choices]");
  const save = required<HTMLButtonElement>(form, "[data-save-metrics]");
  const reset = required<HTMLButtonElement>(form, "[data-reset-metrics]");
  let selection: LibraryPreviewSelection | null = null;
  let preview: Preview | null = null;
  let revision = 0;
  let opening = false;

  function message(text: string) {
    status.hidden = !text;
    status.textContent = text;
  }

  async function select(file: LibraryPreviewSelection | null) {
    const previous = selection;
    selection = file;
    if (file && previous && file.root === previous.root && file.path === previous.path &&
        file.modifiedMs === previous.modifiedMs && file.sizeBytes === previous.sizeBytes) {
      if (preview && previous.previewMetrics !== file.previewMetrics) renderMetrics();
      return;
    }
    const request = ++revision;
    preview = null;
    details.hidden = true;
    setEditing(false);
    host.scrollTop = 0;
    if (!file) {
      message("Select a recording to preview its flights and measurements.");
      return;
    }
    message("Reading " + file.name + "…");
    try {
      const result = await invoke<Preview>("library_recording_preview", { path: file.path });
      if (revision !== request) return;
      if (!result.recording) {
        message(result.summary.detail || "This file has no readable telemetry.");
        return;
      }
      preview = result;
      element("model").textContent = file.model;
      element("name").textContent = file.name;
      element("name").title = file.path;
      element("total").textContent = duration(result.recording);
      scope.replaceChildren(new Option("Whole recording", ""));
      for (const [index, flight] of result.flights.entries()) {
        const tentative = flight.confidence === "confirmed" ? "" : " · Tentative";
        scope.add(new Option("Flight " + (index + 1) + " of " + result.flights.length + " · " + duration(flight) + tentative,
          String(index + 1)));
      }
      scope.hidden = result.flights.length === 0;
      map.disabled = !result.summary.hasGps;
      map.title = map.disabled ? "No usable GPS positions in this recording" : "";
      details.hidden = false;
      message("");
      renderInterval();
    } catch (error) {
      if (request === revision) message("Could not preview " + file.name + ". " + describeError(error));
    }
  }

  function selectedFlight() {
    return preview?.flights[scope.selectedIndex - 1];
  }

  function renderInterval() {
    if (!preview?.recording) return;
    const flight = selectedFlight();
    const time = element("duration");
    time.parentElement!.hidden = !flight;
    time.textContent = flight ? duration(flight) : "";
    element("time").textContent = timestamps(flight ?? preview.recording);
    element("evidence").textContent = flight?.evidence ?? (preview.summary.classification === "generic"
      ? "Generic numeric data" : "");
    const warning = element("quality");
    warning.textContent = exclusionNotice(flight ?? preview.recording);
    warning.hidden = !warning.textContent;
    renderMetrics();
  }

  function renderMetrics() {
    if (!selection || !preview?.recording) return;
    const interval = selectedFlight() ?? preview.recording;
    const readings = previewMetrics(interval.metrics, selection.previewMetrics);
    metrics.replaceChildren(...readings.map(choice => metricReading(choice, target => void navigate("telemetry", target))));
    if (!readings.length) metrics.textContent = "No default measurements available for this interval.";
    edit.disabled = preview.recording.metrics.length === 0 && !selection.previewMetrics.length;
  }

  function setEditing(active: boolean) {
    edit.setAttribute("aria-expanded", String(active));
    form.hidden = !active;
    if (!active || !selection || !preview?.recording) return;
    const all = preview.recording.metrics;
    const saved = previewMetrics(all, selection.previewMetrics).map(metricKey);
    choices.replaceChildren();
    for (let i = 0; i < 4; i++) {
      const control = document.createElement("select");
      control.setAttribute("aria-label", "Measurement " + (i + 1));
      control.add(new Option("Choose a reading", ""));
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
    save.disabled = keys.length < 3 || new Set(keys).size !== keys.length;
    return keys;
  }

  async function persist(keys: string[]) {
    if (!selection) return;
    const file = selection;
    save.disabled = reset.disabled = true;
    form.inert = true;
    try {
      await invoke("save_library_metrics", { path: file.root, model: file.model, metrics: keys });
      file.previewMetrics.splice(0, file.previewMetrics.length, ...keys);
      if (file.previewMetrics === selection?.previewMetrics) {
        message("");
        setEditing(false);
        renderMetrics();
        edit.focus();
      }
    } catch (error) {
      if (file.previewMetrics === selection?.previewMetrics) message("Could not save measurements. " + describeError(error));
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
    details.inert = true;
    message("Opening " + file.name + "…");
    try {
      await onOpen({
        path: file.path, destination, target,
        flight: flight && {
          label: "Flight " + scope.selectedIndex,
          startSeconds: flight.startSeconds, endSeconds: flight.endSeconds,
          startSourceRow: flight.startSourceRow, endSourceRow: flight.endSourceRow,
        },
      });
      if (selection?.path === file.path) message("");
    } catch (error) {
      if (selection?.path === file.path) message("Could not open " + file.name + ". " + describeError(error));
    } finally {
      opening = details.inert = false;
    }
  }

  scope.onchange = renderInterval;
  open.onclick = () => void navigate("telemetry");
  map.onclick = () => void navigate("flight-map");
  edit.onclick = () => setEditing(!!form.hidden);
  choices.onchange = validate;
  form.onsubmit = event => {
    event.preventDefault();
    const keys = validate();
    if (!save.disabled) void persist(keys);
  };
  reset.onclick = () => void persist([]);
  required<HTMLButtonElement>(form, "[data-cancel-metrics]").onclick = () => {
    setEditing(false);
    edit.focus();
  };
  void select(null);
  return { select };
}
