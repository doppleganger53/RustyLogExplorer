import { isTauri } from "@tauri-apps/api/core";
import { inspectSample, pickLog, plotChannels, sameLogPath } from "./flight-api";
import type { Channel, FlightInterval, FlightLog, PlotData, Sample } from "./flight-api";
import { createGroupingOverrides, groupChannels, resetGrouping, resolveChannelGroups, ungroupChannels } from "./channel-grouping";
import { ChannelSelection } from "./channel-selection";
import type { DisplayScale } from "./display-units";
import { channelName, displayPlot, telemetryUnits } from "./telemetry-units";
import {
  comparisonChannels, comparisonDash, comparisonNotice, comparisonSample, createComparisonSet,
  matchChannels, readingDelta, rebasePrimaryWindow,
} from "./log-comparison";
import type { Alignment, Comparison, ComparisonInput, ComparisonSet } from "./log-comparison";
import { exactNumber, formatAxisPosition, formatCount, formatElapsed, TelemetryChart } from "./telemetry-chart";
import { metricReading } from "./metric-reading";
import { setRecordingTitle } from "./recording-title";
import { commonMetrics, exclusionNotice, type SampleTarget } from "./recording-metrics";
import type { ExtremaScope, TrackStyle } from "./telemetry-chart";
import { describeError, icon, required } from "./ui";
import "./log-comparison.css";
import { tracePlot, type TraceView } from "./trends/trace";
import "./trends/trace.css";

const channelColors = ["#65dfca", "#f4bc72", "#91b8ff", "#f595a9", "#b3dc7c", "#c6a4f3", "#7dd5ef", "#ffa982"];

// When one channel is shown, color can distinguish files as well as dashes.
// Leave out swatches too close to the primary (which may also be an HSL color).
function comparisonPalette(primary: string): string[] {
  const style = document.createElement("span").style;
  const rgb = (color: string) => {
    style.color = color;
    return style.color.match(/\d+/g)!.map(Number);
  };
  const [r, g, b] = rgb(primary);
  return channelColors.slice(0, 6).filter(color => {
    const [red, green, blue] = rgb(color);
    return Math.hypot(red - r, green - g, blue - b) > 85;
  });
}

const deltaFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
  signDisplay: "always",
  useGrouping: false,
});

const offsetFormat = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 3,
  signDisplay: "always",
  useGrouping: false,
});

interface ChannelRow {
  channel: Channel;
  element: HTMLDivElement;
  input: HTMLInputElement;
  groupingInput: HTMLInputElement;
  searchable: string;
}

interface ReadingCell {
  element: HTMLElement;
  comparisons: {
    file: Comparison;
    reading: HTMLElement;
    delta: HTMLElement;
    scale: DisplayScale;
    values: PlotData["series"][number]["values"];
  }[];
  scale: DisplayScale;
  values: PlotData["series"][number]["values"];
}

interface SelectedPlot {
  data: PlotData;
  selected: number[];
}

export class Viewer {
  private readonly fileTitle: HTMLElement;
  private readonly sourceState: HTMLElement;
  private readonly fileInfo: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly prompt: HTMLElement;
  private readonly chartArea: HTMLElement;
  private readonly chartStatus: HTMLElement;
  private readonly filter: HTMLInputElement;
  private readonly channelList: HTMLElement;
  private readonly channelCount: HTMLElement;
  private readonly clearButton: HTMLButtonElement;
  private readonly sidebarMessage: HTMLElement;
  private readonly layout: HTMLSelectElement;
  private readonly editGroups: HTMLButtonElement;
  private readonly groupingTools: HTMLElement;
  private readonly groupingCount: HTMLElement;
  private readonly groupingStatus: HTMLElement;
  private readonly groupButton: HTMLButtonElement;
  private readonly ungroupButton: HTMLButtonElement;
  private readonly resetGroupsButton: HTMLButtonElement;
  private readonly chartButtons: HTMLButtonElement[];
  private readonly range: HTMLElement;
  private readonly extremaScope: HTMLSelectElement;
  private readonly extremaFlight: HTMLOptionElement;
  private readonly compareBar: HTMLElement;
  private readonly traceTools: HTMLElement;
  private readonly addRelated: HTMLButtonElement;
  private readonly loadCompare: HTMLButtonElement;
  private readonly compareToggle: HTMLInputElement;
  private readonly compareAlignment: HTMLSelectElement;
  private readonly compareFile: HTMLElement;
  private readonly compareStatus: HTMLElement;
  private readonly axisRanges: HTMLDetailsElement;
  private readonly axisRangeItems: HTMLElement;
  private readonly inspectorStatus: HTMLElement;
  private readonly inspectorRow: HTMLElement;
  private readonly inspectorTime: HTMLElement;
  private readonly inspectorComparison: HTMLElement;
  private readonly inspectorValues: HTMLElement;
  private readonly prevSample: HTMLButtonElement;
  private readonly nextSample: HTMLButtonElement;

  private log: FlightLog | null = null;
  private trace: TraceView | null = null;
  private compareLogs: FlightLog[] = [];
  private compareEntries: HTMLElement[] = [];
  private comparison: ComparisonSet | null = null;
  private loadedCompare: { primary: PlotData; files: (ComparisonInput | null)[]; failed: Set<number> } | null = null;
  private compareRevision = 0;
  private compareLoading = false;
  private pickingCompare = false;
  private browsing = false;
  private chart: TelemetryChart | null = null;
  private data: PlotData | null = null;
  private pendingPlot: SelectedPlot | null = null;
  private channelStyles = new Map<number, TrackStyle>();
  private scales = new Map<number, DisplayScale>();
  private comparisonFormats: (Map<number, DisplayScale> | undefined)[] = [];
  private channelRows: ChannelRow[] = [];
  private renderedSelection: number[] = [];
  private selected = new Set<number>();
  private readonly channelSelection = new ChannelSelection();
  private readonly grouping = createGroupingOverrides();
  private readonly groupSelection = new Set<number>();
  private editingGroups = false;
  private cursorIndex: number | null = null;
  private plotRevision = 0;
  private flightInterval: FlightInterval | null = null;
  private showFlightOnPlot = false;
  private pendingTarget: SampleTarget | null = null;
  private sampleRevision = 0;
  private sampleTimer = 0;
  private plotTimer = 0;
  private lastSample: Sample | null = null;
  private readingCells: ReadingCell[] = [];

  constructor(
    host: HTMLElement,
    onBrowse: () => void,
    private readonly onError: (message: string) => void,
  ) {
    host.innerHTML = `
      <div class="viewer-heading">
        <div class="viewer-title">
          <div class="source-state"><span class="status-dot"></span><span data-source-state>No log loaded</span></div>
          <div class="recording-title"><h1 data-file-title>Flight telemetry</h1></div>
        </div>
        <dl class="file-info" hidden>
          <div><dt>Recording</dt><dd><button type="button" popovertarget="recording-summary" data-recording-summary
            aria-label="Recording summary"><span data-file-duration></span> Summary ▾</button></dd></div>
          <div><dt>Samples</dt><dd data-file-samples></dd></div>
          <div><dt>Channels</dt><dd data-file-channels></dd></div>
          <div><dt>Horizontal axis</dt><dd data-file-axis></dd></div>
        </dl>
        <section id="recording-summary" popover aria-label="Recording summary">
          <h2>Whole recording</h2>
          <p data-summary-duration></p>
          <p data-summary-quality hidden></p>
          <div data-summary-readings></div>
        </section>
      </div>
      <div class="viewer-layout">
        <aside class="channel-panel" aria-label="Channels">
          <div class="channel-heading"><h2>${icon("layers")} Channels</h2><span data-channel-count>0</span></div>
          <label class="channel-filter">${icon("search")}<input type="search" aria-label="Filter channels" placeholder="Filter channels" disabled /></label>
          <div data-trace-tools hidden>
            <button type="button" class="group-action" data-trace-related>Add related channels</button>
            <span data-trace-anchor></span>
            <span data-trace-missing></span>
          </div>
          <div class="grouping-toolbar" hidden>
            <button type="button" class="group-edit" data-edit-groups aria-controls="axis-group-tools" aria-expanded="false">Edit groups</button>
            <span data-group-count hidden></span>
          </div>
          <div class="grouping-panel" id="axis-group-tools" hidden>
            <p>Use the right-hand boxes to choose channels for a shared axis in Overlay and a shared track in Tracks.</p>
            <div class="grouping-actions" role="group" aria-label="Edit axis groups">
              <button type="button" class="group-action primary" data-group>Group</button>
              <button type="button" class="group-action" data-ungroup>Ungroup</button>
              <button type="button" class="group-action" data-group-reset>Reset</button>
            </div>
            <p class="visually-hidden" role="status" data-group-status></p>
          </div>
          <div class="channel-list" data-channel-list></div>
          <p class="sidebar-message" data-sidebar-message>Available channels appear here after you open a log.</p>
          <div class="channel-footer" hidden><button type="button" class="text-button" data-clear>Clear selection</button></div>
        </aside>
        <div class="workbench">
          <section class="timeline-panel" aria-labelledby="timeline-title">
            <div class="panel-heading timeline-heading">
              <div class="timeline-heading-label"><h2 id="timeline-title">Timeline</h2><span data-range hidden></span></div>
              <div class="chart-controls" role="group" aria-label="Timeline controls">
                <select class="chart-layout" aria-label="Chart layout" disabled>
                  <option value="overlay">Overlay</option>
                  <option value="tracks">Tracks</option>
                </select>
                <span class="toolbar-rule" aria-hidden="true"></span>
                <button class="tool-button" type="button" data-chart-action="left" title="Pan left" aria-label="Pan left" disabled>${icon("chevronLeft")}</button>
                <button class="tool-button" type="button" data-chart-action="right" title="Pan right" aria-label="Pan right" disabled>${icon("chevronRight")}</button>
                <span class="toolbar-rule" aria-hidden="true"></span>
                <button class="tool-button" type="button" data-chart-action="out" title="Zoom out" aria-label="Zoom out" disabled>${icon("minus")}</button>
                <button class="tool-button" type="button" data-chart-action="in" title="Zoom in" aria-label="Zoom in" disabled>${icon("plus")}</button>
                <button class="tool-button" type="button" data-chart-action="reset" title="Reset view" aria-label="Reset view" disabled>${icon("reset")}</button>
              </div>
            </div>
            <div class="compare-bar" data-compare-bar hidden>
              <label class="extrema-scope">Extrema
                <select class="chart-layout" data-extrema-scope aria-label="Extrema scope" disabled>
                  <option value="recording">Whole recording</option>
                  <option value="visible">Visible range</option>
                  <option value="flight" hidden>Selected flight</option>
                </select>
              </label>
              <button class="chart-layout" type="button" data-load-compare>Load Compare</button>
              <label class="compare-toggle"><input type="checkbox" data-compare-toggle disabled /> Compare</label>
              <label class="compare-alignment">Alignment
                <select class="chart-layout" data-compare-alignment disabled>
                  <option value="absolute">Absolute (clock)</option>
                  <option value="relative">Relative (elapsed)</option>
                  <option value="event" hidden>Event (0 s)</option>
                </select>
              </label>
              <span class="compare-file" data-compare-file>No compare log</span>
              <span class="compare-status" data-compare-status role="status"></span>
            </div>
            <div class="chart-frame">
              <div class="chart-prompt" data-prompt>
                <div class="chart-prompt-content">
                  <div class="file-symbol">${icon("file")}</div>
                  <h3>Open a flight log</h3>
                  <p>Choose a CSV or LOG file to plot channels and inspect individual samples.</p>
                  <button type="button" class="primary-button" data-browse>${icon("folder")} Choose file</button>
                </div>
              </div>
              <div class="tracks" data-tracks tabindex="0" role="region" aria-label="Telemetry charts" aria-describedby="timeline-help" hidden></div>
              <div class="chart-status" data-chart-status role="status" hidden>Loading channels…</div>
            </div>
            <div class="timeline-help" id="timeline-help">
              <span title="A shallow drag zooms time. A taller box zooms time and values.">Drag to zoom</span><span><kbd>Shift</kbd> + drag to pan</span><span><kbd>←</kbd> <kbd>→</kbd> to step</span>
              <details class="axis-ranges" data-axis-ranges hidden>
                <summary>Axis ranges</summary>
                <div class="axis-range-panel" role="group" aria-label="Current axis ranges" data-axis-range-items></div>
              </details>
            </div>
          </section>
          <section class="inspector-panel" aria-labelledby="inspector-title">
            <div class="panel-heading inspector-heading">
              <div class="inspector-title"><h2 id="inspector-title">${icon("crosshair")} Sample inspector</h2><span class="inspector-status" data-inspector-status></span></div>
              <div class="sample-buttons" role="group" aria-label="Step between samples">
                <button class="tool-button" type="button" data-prev title="Previous sample" aria-label="Previous sample" disabled>${icon("chevronLeft")}</button>
                <button class="tool-button" type="button" data-next title="Next sample" aria-label="Next sample" disabled>${icon("chevronRight")}</button>
              </div>
            </div>
            <div class="inspector-body">
              <div class="inspector-location"><span data-inspector-row>Move over the timeline to inspect a sample.</span><span data-inspector-time></span></div>
              <p class="compare-sample" data-inspector-comparison hidden></p>
              <dl class="inspector-values" data-inspector-values hidden></dl>
            </div>
          </section>
        </div>
      </div>`;

    this.sourceState = required(host, "[data-source-state]");
    this.fileTitle = required(host, ".recording-title");
    this.fileInfo = required(host, ".file-info");
    this.summary = required(host, "#recording-summary");
    this.prompt = required(host, "[data-prompt]");
    this.chartArea = required(host, "[data-tracks]");
    this.chartStatus = required(host, "[data-chart-status]");
    this.filter = required(host, "input[type=search]");
    this.channelList = required(host, "[data-channel-list]");
    this.channelCount = required(host, "[data-channel-count]");
    this.clearButton = required(host, "[data-clear]");
    this.sidebarMessage = required(host, "[data-sidebar-message]");
    this.layout = required(host, ".chart-layout");
    this.editGroups = required(host, "[data-edit-groups]");
    this.groupingTools = required(host, "#axis-group-tools");
    this.groupingCount = required(host, "[data-group-count]");
    this.groupingStatus = required(host, "[data-group-status]");
    this.groupButton = required(host, "[data-group]");
    this.ungroupButton = required(host, "[data-ungroup]");
    this.resetGroupsButton = required(host, "[data-group-reset]");
    this.chartButtons = [...host.querySelectorAll<HTMLButtonElement>("[data-chart-action]")];
    this.range = required(host, "[data-range]");
    this.extremaScope = required(host, "[data-extrema-scope]");
    this.extremaFlight = required(this.extremaScope, 'option[value="flight"]');
    this.compareBar = required(host, "[data-compare-bar]");
    this.traceTools = required(host, "[data-trace-tools]");
    this.addRelated = required(host, "[data-trace-related]");
    this.addRelated.onclick = () => {
      if (!this.trace) return;
      for (const id of this.trace.related) this.selected.add(id);
      this.selectionChanged();
    };
    this.loadCompare = required(host, "[data-load-compare]");
    this.compareToggle = required(host, "[data-compare-toggle]");
    this.compareAlignment = required(host, "[data-compare-alignment]");
    this.compareFile = required(host, "[data-compare-file]");
    this.compareStatus = required(host, "[data-compare-status]");
    this.axisRanges = required(host, "[data-axis-ranges]");
    this.axisRangeItems = required(this.axisRanges, "[data-axis-range-items]");
    this.inspectorStatus = required(host, "[data-inspector-status]");
    this.inspectorRow = required(host, "[data-inspector-row]");
    this.inspectorTime = required(host, "[data-inspector-time]");
    this.inspectorComparison = required(host, "[data-inspector-comparison]");
    this.inspectorValues = required(host, "[data-inspector-values]");
    this.prevSample = required(host, "[data-prev]");
    this.nextSample = required(host, "[data-next]");

    const browseButton = required<HTMLButtonElement>(this.prompt, "[data-browse]");
    browseButton.addEventListener("click", onBrowse);
    this.loadCompare.addEventListener("click", () => void this.browseCompare());
    this.compareToggle.addEventListener("change", () => void this.refreshCompare());
    this.compareAlignment.addEventListener("change", () => {
      if (!this.compareLoading) this.applyCompare(true);
    });
    this.extremaScope.addEventListener("change", () => this.chart?.setExtremaScope(this.extremaScope.value as ExtremaScope));
    this.filter.addEventListener("input", () => this.filterChannels());
    this.clearButton.addEventListener("click", () => {
      this.selected.clear();
      this.commitSelection();
    });
    this.layout.addEventListener("change", () => this.redrawChart());
    required(this.axisRanges, "summary").addEventListener("click", () => {
      if (!this.axisRanges.open) this.renderAxisRanges(true);
    });
    this.axisRanges.addEventListener("toggle", () => this.renderAxisRanges());
    this.editGroups.addEventListener("click", () => this.setEditingGroups(!this.editingGroups));
    this.groupButton.addEventListener("click", () => this.editGrouping("group"));
    this.ungroupButton.addEventListener("click", () => this.editGrouping("ungroup"));
    this.resetGroupsButton.addEventListener("click", () => this.editGrouping("reset"));
    for (const button of this.chartButtons) {
      button.addEventListener("click", () => {
        switch (button.dataset.chartAction) {
          case "left": this.chart?.pan(-1); break;
          case "right": this.chart?.pan(1); break;
          case "out": this.chart?.zoom(1.6); break;
          case "in": this.chart?.zoom(0.625); break;
          case "reset": this.chart?.reset(); break;
        }
      });
    }
    this.chartArea.addEventListener("keydown", (event) => this.onChartKey(event));
    this.prevSample.addEventListener("click", () => this.chart?.step(-1));
    this.nextSample.addEventListener("click", () => this.chart?.step(1));
  }

  setBrowseBusy(busy: boolean): void {
    this.browsing = busy;
    this.syncCompareControls();
    const button = this.prompt.querySelector<HTMLButtonElement>("[data-browse]");
    if (button) button.disabled = busy;
  }

  setLog(log: FlightLog, interval: FlightInterval | null = null, target?: SampleTarget, comparisons?: FlightLog[], trace?: TraceView): void {
    this.disposeChart();
    if (this.trace) {
      this.compareLogs = [];
      this.compareAlignment.value = "relative";
    }
    this.trace = trace ?? null;
    this.traceTools.hidden = !trace;
    this.loadCompare.hidden = !!trace;
    this.compareToggle.parentElement!.hidden = this.compareAlignment.parentElement!.hidden = !!trace && !trace.baseline;
    this.compareFile.hidden = !!trace && !trace.baseline;
    required<HTMLOptionElement>(this.compareAlignment, 'option[value="event"]').hidden = !trace?.baseline;
    required<HTMLOptionElement>(this.extremaScope, 'option[value="recording"]').hidden = !!trace;
    required(this.summary, "h2").textContent = trace ? "Selected flight" : "Whole recording";
    if (trace) {
      log = trace.log;
      this.compareLogs = trace.reference ? [trace.reference] : [];
      this.compareAlignment.value = trace.reference ? "event" : "relative";
      this.compareToggle.checked = !!trace.reference;
      const anchor = trace.window ? "Shaded sustained window" : "Raw extreme";
      required(this.traceTools, "[data-trace-anchor]").textContent = trace.reference
        ? anchor + " · Each flight’s own event is at 0 s" : anchor + " · Time from flight start";
      required(this.traceTools, "[data-trace-missing]").textContent = trace.missing.join("\n");
    }
    this.pendingTarget = target ?? null;
    this.flightInterval = interval;
    this.showFlightOnPlot = interval !== null;
    this.log = log;
    if (comparisons) {
      this.compareLogs = comparisons;
      this.compareAlignment.value = "relative";
      this.compareToggle.checked = comparisons.length > 0;
    } else if (!trace) {
      this.compareLogs = this.compareLogs.filter(file => !sameLogPath(file.sourcePath, log.sourcePath));
    }
    if ((interval && !trace) || !this.compareLogs.length) this.compareToggle.checked = false;
    this.syncCompareControls();
    this.renderCompareFiles();
    this.compareBar.hidden = false;
    setRecordingTitle(this.fileTitle, log, "h1");
    this.sourceState.textContent = log.recording.excludedRows ? "Log loaded · Some readings excluded" : "Log loaded";
    this.sourceState.title = exclusionNotice(log.recording);
    this.sourceState.classList.toggle("has-exclusions", log.recording.excludedRows > 0);
    this.sourceState.parentElement?.classList.add("is-loaded");
    required(this.fileInfo, "[data-file-samples]").textContent = formatCount(log.sampleCount);
    required(this.fileInfo, "[data-file-channels]").textContent = formatCount(log.channels.length);
    required(this.fileInfo, "[data-file-axis]").textContent = log.axisKind === "elapsedSeconds" ? "Elapsed time" : "Sample index";
    this.fileInfo.hidden = false;
    this.renderSummary(log);
    this.filter.disabled = log.channels.length === 0;
    this.filter.value = "";
    this.editGroups.parentElement!.hidden = log.channels.length === 0;
    this.setEditingGroups(false);
    this.renderedSelection = [];
    // Trends is a temporary view. Normal manual choices update preferences.
    this.selected = trace ? new Set(trace.selected) : target?.onlyChannel ? new Set<number>() : this.channelSelection.initialChannels(log.channels);
    if (comparisons) this.selected = comparisonChannels(this.selected, log.channels, comparisons.map(file => file.channels));
    if (target) this.selected.add(target.channelId);
    this.scales = telemetryUnits(log).scales;
    this.buildChannelList(log.channels);
    this.selectionChanged(true);
  }

  refreshUnits(): void {
    if (!this.log) return;
    this.renderSummary(this.log);
    this.applyCompare(false, true);
  }

  private renderSummary({ recording }: FlightLog): void {
    this.summary.hidePopover();
    const duration = recording.durationSeconds === null ? "Unknown" : formatElapsed(recording.durationSeconds);
    required(this.fileInfo, "[data-file-duration]").textContent = duration;
    required(this.summary, "[data-summary-duration]").textContent = "Recorded duration · " + duration;
    const warning = required<HTMLElement>(this.summary, "[data-summary-quality]");
    warning.textContent = exclusionNotice(recording);
    warning.hidden = !warning.textContent;
    const readings = required(this.summary, "[data-summary-readings]");
    const choices = commonMetrics(recording.metrics);
    readings.replaceChildren(...choices.map(choice => metricReading(choice, target => {
      this.summary.hidePopover();
      if (this.renderedSelection.includes(target.channelId) && !this.chartArea.inert) {
        this.selectSourceRow(target.sourceRow);
      } else {
        // Include the requested reading without overwriting the pilot's saved selection.
        this.pendingTarget = target;
        this.selected.add(target.channelId);
        this.selectionChanged();
      }
    })));
    if (!choices.length) readings.textContent = "No recognized altitude, voltage or link channels.";
  }

  setComparison(log: FlightLog): void {
    this.compareLogs = [log];
    this.loadedCompare = null;
    this.compareToggle.checked = true;
    this.renderCompareFiles();
    if (this.comparison) this.applyCompare();
    void this.refreshCompare();
  }

  private renderCompareFiles(): void {
    const files = this.compareLogs;
    const multiple = files.length > 1;
    this.compareFile.classList.toggle("multiple", multiple);
    this.compareFile.textContent = files.length ? "" : "No compare log";
    if (multiple) {
      const primary = document.createElement("span");
      primary.className = "compare-primary";
      primary.textContent = "Solid · Primary";
      primary.title = this.log!.sourcePath;
      this.compareFile.append(primary);
    }
    const names = [this.log!, ...files].map(file => file.fileName.toLowerCase());
    this.compareEntries = files.map((file, index) => {
      const entry = document.createElement("span");
      entry.className = "compare-entry";
      entry.dataset.compareIndex = String(index);
      entry.title = file.sourcePath;
      const glyph = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      glyph.setAttribute("viewBox", "0 0 38 10");
      glyph.setAttribute("aria-hidden", "true");
      const line = document.createElementNS(glyph.namespaceURI, "path");
      line.setAttribute("d", "M0 5H38");
      line.setAttribute("stroke", "currentColor");
      line.setAttribute("stroke-width", "2");
      line.setAttribute("stroke-dasharray", comparisonDash(index).join(" "));
      glyph.append(line);
      const name = document.createElement("span");
      name.dataset.compareName = "";
      name.textContent = file.fileName;
      if (names.filter(other => other === file.fileName.toLowerCase()).length > 1) {
        name.dataset.folder = file.sourcePath.slice(0, -file.fileName.length);
      }
      entry.append(glyph, name);
      this.compareFile.append(entry);
      return entry;
    });
  }

  restoreFlightInterval(): void {
    const { chart, data, flightInterval } = this;
    if (!flightInterval) return;
    this.showFlightOnPlot = !chart || !data;
    if (!chart || !data) return;
    if (this.trace) {
      chart.reset();
      return;
    }

    const first = data.sourceRows.indexOf(flightInterval.startSourceRow);
    const last = data.sourceRows.indexOf(flightInterval.endSourceRow);
    const x = this.comparison?.primaryX ?? data.x;
    if (first < 0 || last < first || x[last] < x[first]) {
      this.onError("The detected interval could not be located in this recording's chart.");
      return;
    }
    if (this.cursorIndex !== null && (this.cursorIndex < first || this.cursorIndex > last)) {
      chart.setSample(null);
    }
    chart.showWindow({ min: x[first], max: x[last] });
  }

  mapSelection(): { range: { min: number; max: number } | null; sourceRow: number | null } {
    const { chart, data } = this;
    const sourceRow = this.cursorIndex === null ? null : data?.sourceRows[this.cursorIndex] ?? null;
    if (!chart || !data) {
      const range = this.showFlightOnPlot && this.flightInterval
        ? { min: this.flightInterval.startSeconds, max: this.flightInterval.endSeconds }
        : null;
      return { range, sourceRow };
    }

    const axis = chart.viewState.axis;
    const x = this.comparison?.primaryX ?? data.x;
    const { min, max } = chart.visibleBounds;
    if (this.trace) {
      const start = Math.max(min, x[0]), end = Math.min(max, x[x.length - 1]);
      const origin = this.trace.origin;
      return { range: start <= end ? { min: start + origin, max: end + origin } : null, sourceRow };
    }

    if (axis === "elapsedSeconds" && !this.comparison) {
      return { range: { min: Math.max(min, x[0]), max: Math.min(max, x[x.length - 1]) }, sourceRow };
    }

    const elapsed = data.elapsedSeconds;
    if (axis === "sampleIndex" && !elapsed?.some(time => time != null)) {
      return { range: { min: Math.max(0, min), max: Math.min(x.length - 1, max) }, sourceRow };
    }
    if (!elapsed) return { range: null, sourceRow };
    let start = Infinity;
    let end = -Infinity;
    let clockOrigin: number | null = null;
    for (let row = 0; row < elapsed.length; row += 1) {
      const time = elapsed[row];
      if (time === null) continue;
      if (axis === "clockSeconds") clockOrigin ??= x[row] - time;
      if (axis === "sampleIndex" && (x[row] < min || x[row] > max)) continue;
      start = Math.min(start, time);
      end = Math.max(end, time);
    }
    if (axis !== "sampleIndex") {
      start = Math.max(start, min - (clockOrigin ?? 0));
      end = Math.min(end, max - (clockOrigin ?? 0));
    }
    return { range: start <= end ? { min: start, max: end } : null, sourceRow };
  }

  selectSourceRow(sourceRow: number): void {
    const index = this.data?.sourceRows.indexOf(sourceRow) ?? -1;
    if (index >= 0) this.chart?.setSample(index, true, true);
  }

  private syncCompareControls(): void {
    this.loadCompare.disabled = this.browsing || this.pickingCompare;
    this.compareToggle.disabled = this.compareLogs.length === 0;
    this.compareAlignment.disabled = !!this.trace || !this.compareToggle.checked;
  }

  private async browseCompare(): Promise<void> {
    if (this.browsing || this.pickingCompare) return;
    if (!isTauri()) {
      this.onError("Open the desktop app to choose a comparison log.");
      return;
    }
    this.pickingCompare = true;
    this.syncCompareControls();
    try {
      const primary = this.log;
      const log = await pickLog("compare", primary?.sourcePath);
      if (log && primary === this.log) this.setComparison(log);
    } catch (error) {
      this.onError("Could not open comparison log. " + describeError(error));
    } finally {
      this.pickingCompare = false;
      this.syncCompareControls();
    }
  }

  private async refreshCompare(): Promise<void> {
    const revision = ++this.compareRevision;
    const { log, compareLogs, pendingPlot } = this;
    const data = pendingPlot?.data ?? this.data;
    this.syncCompareControls();
    this.compareLoading = false;
    if (!log || !compareLogs.length || !data || !this.compareToggle.checked || this.loadedCompare?.primary === data) {
      this.applyCompare();
      return;
    }

    const selected = new Set(pendingPlot?.selected ?? this.renderedSelection);
    const failed = new Set<number>();
    if (this.trace?.baseline) {
      const baseline = this.trace.baseline;
      const matches = new Map([...baseline.matches].filter(([id]) => selected.has(id)));
      this.loadedCompare = { primary: data, files: [{ ...baseline, matches }], failed };
      this.applyCompare();
      return;
    }
    this.compareLoading = true;
    this.updateCompareStatus();
    const files = await Promise.all(compareLogs.map(async (file, index) => {
      const matches = matchChannels(log.channels, file.channels, true);
      for (const channelId of matches.keys()) {
        if (!selected.has(channelId)) matches.delete(channelId);
      }
      if (!matches.size) return null;
      try {
        return { data: await plotChannels(file.logId, [...matches.values()]), matches };
      } catch (error) {
        failed.add(index);
        if (revision === this.compareRevision) this.onError(`Could not plot ${file.fileName}. ${describeError(error)}`);
        return null;
      }
    }));
    if (revision !== this.compareRevision) return;
    this.loadedCompare = { primary: data, files, failed };
    this.compareLoading = false;
    this.applyCompare();
  }

  private applyCompare(alignmentChanged = false, unitsChanged = false): void {
    const { pendingPlot, loadedCompare } = this;
    if (!this.log) return;
    const data = pendingPlot?.data ?? this.data;
    const inputs = data && this.compareToggle.checked && loadedCompare?.primary === data ? loadedCompare.files : [];
    const { scales, files } = telemetryUnits(this.log, this.compareLogs, inputs, this.grouping.manualGroups);
    this.scales = scales;
    this.comparisonFormats = files.map(file => file?.formats);
    for (const row of this.channelRows) {
      const style = this.channelStyles.get(row.channel.id)!;
      const scale = scales.get(row.channel.id)!;
      if (style.scale.unit !== scale.unit) {
        const label = row.element.querySelector(".channel-unit");
        if (label) label.textContent = scale.unit;
        const name = `${style.label} (${scale.unit})`;
        row.input.setAttribute("aria-label", "Show " + name);
        row.groupingInput.setAttribute("aria-label", "Choose " + name + " for axis grouping");
        row.searchable = `${name} ${row.channel.label}`.toLowerCase();
      }
      style.scale = scale;
    }
    if (this.filter.value) this.filterChannels();
    const compared = this.trace?.baseline && files[0] ? [{ ...this.trace.baseline, ...files[0] }] : files;
    const next = data && compared.length ? createComparisonSet(data, compared, this.compareAlignment.value as Alignment) : null;

    const redraw = pendingPlot || next || this.comparison || unitsChanged;
    this.comparison = next;
    this.pendingPlot = null;
    if (data && redraw) this.renderChart(data, pendingPlot?.selected ?? this.renderedSelection, alignmentChanged);
    if (pendingPlot) {
      this.setPlotBusy(false);
      if (this.showFlightOnPlot) this.restoreFlightInterval();
      if (this.pendingTarget) {
        this.selectSourceRow(this.pendingTarget.sourceRow);
        this.pendingTarget = null;
      }
    }
    this.updateCompareStatus();
  }

  private updateCompareStatus(visible = this.chart?.visibleBounds): void {
    let message = "";
    const active = this.compareToggle.checked;
    const count = this.compareLogs.length;
    const matches = this.comparison?.files ?? [];
    if (active && count) {
      if (this.compareLoading) message = "Loading comparison…";
      else if (count === 1 && matches.length) message = comparisonNotice(matches[0], visible);
      else if (matches.length) {
        const shown = matches.length === count ? count : `${matches.length} of ${count}`;
        const notice = matches.map(file => comparisonNotice(file, visible));
        message = `${shown} comparisons · ${notice.find(label => label.startsWith("Dashed")) ?? notice[0]}`;
      } else if (this.loadedCompare?.failed.size) message = "Comparison unavailable";
      else if (this.data) message = "No matching selected channels";
    }
    this.compareEntries.forEach((entry, i) => {
      let status = "";
      if (active && count > 1 && !this.compareLoading && this.loadedCompare) {
        const file = matches.find(match => match.fileIndex === i);
        if (!file) status = this.loadedCompare.failed.has(i) ? "Unavailable" : "No matching selected channels";
        else {
          const notice = comparisonNotice(file, visible);
          if (!notice.startsWith("Dashed")) status = notice;
        }
      }
      if (entry.dataset.notice !== status) entry.dataset.notice = status;
    });
    if (this.compareStatus.textContent !== message) this.compareStatus.textContent = message;
  }

  private buildChannelList(channels: Channel[]): void {
    const duplicates = new Map<string, number>();
    for (const channel of channels) {
      const key = channelName(channel).toLowerCase();
      duplicates.set(key, (duplicates.get(key) ?? 0) + 1);
    }

    this.channelStyles.clear();
    this.channelRows = channels.map((channel, index) => {
      const label = channelName(channel);
      const column = channel.id < 0 ? "Baseline only" : `Column ${channel.id + 1}`;
      const duplicate = label && (duplicates.get(label.toLowerCase()) ?? 0) > 1;
      const name = duplicate ? `${label} · ${column}` : label || column;
      const scale = this.scales.get(channel.id)!;
      const unit = scale.unit || null;
      const color = channelColors[index] ?? `hsl(${(index * 137.508) % 360} 65% ${[67, 80, 58][index % 3]}%)`;
      this.channelStyles.set(channel.id, { label: name, scale, color });

      const row = document.createElement("div");
      row.className = "channel-row";
      row.style.setProperty("--channel-color", color);
      row.title = duplicate ? name : channel.label || name;
      const visibility = document.createElement("label");
      visibility.className = "channel-visibility";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("aria-label", `Show ${name}${unit ? ` (${unit})` : ""}`);
      input.addEventListener("change", () => {
        if (input.checked) this.selected.add(channel.id);
        else this.selected.delete(channel.id);
        this.commitSelection();
      });
      const swatch = document.createElement("span");
      swatch.className = "channel-swatch";
      swatch.setAttribute("aria-hidden", "true");
      const detail = document.createElement("span");
      detail.className = "channel-label";
      detail.textContent = label || column;
      if (duplicate) {
        const qualifier = document.createElement("small");
        qualifier.textContent = column;
        detail.append(qualifier);
      }
      visibility.append(input, swatch, detail);
      if (unit) {
        const unitLabel = document.createElement("small");
        unitLabel.className = "channel-unit";
        unitLabel.textContent = unit;
        visibility.append(unitLabel);
      }
      const membership = document.createElement("label");
      membership.className = "channel-membership";
      membership.hidden = !this.editingGroups;
      const groupingInput = document.createElement("input");
      groupingInput.type = "checkbox";
      groupingInput.setAttribute("aria-label", `Choose ${name}${unit ? ` (${unit})` : ""} for axis grouping`);
      groupingInput.addEventListener("change", () => {
        if (groupingInput.checked) this.groupSelection.add(channel.id);
        else this.groupSelection.delete(channel.id);
        this.syncGrouping();
      });
      membership.append(groupingInput);
      row.append(visibility, membership);
      return { channel, element: row, input, groupingInput, searchable: `${name} ${channel.label} ${unit ?? ""}`.toLowerCase() };
    });
    this.channelList.replaceChildren(...this.channelRows.map(({ element }) => element));
    this.filterChannels();
  }

  private filterChannels(): void {
    const query = this.filter.value.trim().toLowerCase();
    let visible = 0;
    for (const row of this.channelRows) {
      const matches = row.searchable.includes(query);
      row.element.hidden = !matches;
      if (matches) visible += 1;
    }
    this.sidebarMessage.hidden = visible > 0;
    this.sidebarMessage.textContent = query ? "No matching channels." : "No numeric channels in this log.";
  }

  private syncSelection(): void {
    this.addRelated.disabled = !this.trace || this.trace.related.every(id => this.selected.has(id));
    if (this.trace) {
      const related = this.trace.related;
      this.addRelated.title = this.trace.log.channels.filter(c => related.includes(c.id) && !this.selected.has(c.id))
        .map(c => c.label).join(", ") || "No additional mapped channels";
    }
    for (const { input, channel } of this.channelRows) input.checked = this.selected.has(channel.id);
    this.channelCount.textContent = `${formatCount(this.selected.size)} / ${formatCount(this.channelRows.length)}`;
    this.channelCount.title = "Selected channels / available channels";
    this.clearButton.parentElement!.hidden = this.channelRows.length === 0;
    this.clearButton.disabled = this.selected.size === 0;
  }

  private setEditingGroups(editing: boolean): void {
    this.editingGroups = editing;
    this.editGroups.textContent = editing ? "Done" : "Edit groups";
    this.editGroups.setAttribute("aria-expanded", String(editing));
    this.groupingTools.hidden = !editing;
    this.groupingCount.hidden = !editing;
    if (!editing) {
      this.groupSelection.clear();
      this.groupingStatus.textContent = "";
    }
    for (const { groupingInput } of this.channelRows) {
      groupingInput.parentElement!.hidden = !editing;
      groupingInput.checked = false;
    }
    this.syncGrouping();
  }

  private syncGrouping(): void {
    const count = this.groupSelection.size;
    this.groupingCount.textContent = `${formatCount(count)} chosen`;
    this.groupButton.disabled = count < 2;
    this.ungroupButton.disabled = count === 0;
    this.resetGroupsButton.disabled = this.grouping.manualGroups.length === 0 && this.grouping.separate.size === 0;
  }

  private editGrouping(action: "group" | "ungroup" | "reset"): void {
    const channels = this.channelRows.filter(({ channel }) => this.groupSelection.has(channel.id)).map(({ channel }) => channel);
    switch (action) {
      case "group":
        groupChannels(this.grouping, channels);
        this.groupingStatus.textContent = `Axis group saved for ${formatCount(channels.length)} channels.`;
        break;
      case "ungroup":
        ungroupChannels(this.grouping, channels);
        this.groupingStatus.textContent = `Separate axes set for ${formatCount(channels.length)} channels.`;
        break;
      case "reset":
        resetGrouping(this.grouping);
        this.groupingStatus.textContent = "Automatic axis grouping restored.";
        break;
    }
    this.syncGrouping();
    if (this.data && !this.chartArea.inert) this.applyCompare(false, true);
  }

  private redrawChart(): void {
    if (!this.data || this.chartArea.inert) return;
    this.renderChart(this.data, this.renderedSelection);
  }

  private commitSelection(): void {
    if (this.log && !this.trace) this.channelSelection.remember(this.log.channels, this.selected);
    this.selectionChanged();
  }

  private selectionChanged(immediate = false): void {
    this.syncSelection();
    const revision = ++this.plotRevision;
    window.clearTimeout(this.plotTimer);
    ++this.sampleRevision;
    window.clearTimeout(this.sampleTimer);
    if (this.compareLoading) {
      ++this.compareRevision;
      this.compareLoading = false;
    }
    this.pendingPlot = null;
    if (immediate) {
      this.extremaFlight.hidden = !this.flightInterval;
      this.extremaFlight.textContent = this.flightInterval?.label ?? "Selected flight";
      this.extremaScope.value = this.flightInterval ? "flight" : "recording";
    }
    const selected = this.channelRows.map((row) => row.channel.id).filter((id) => this.selected.has(id));

    if (selected.length === 0) {
      this.pendingTarget = null;
      this.disposeChart();
      this.renderedSelection = [];
      this.setPlotBusy(false);
      this.showPrompt(this.channelRows.length ? "Select a channel" : "No numeric channels", this.channelRows.length ? "Choose channels from the list to plot their recorded values." : "Open another log to continue.");
      return;
    }

    this.setPlotBusy(true);
    if (immediate) void this.requestPlot(revision, selected);
    else this.plotTimer = window.setTimeout(() => void this.requestPlot(revision, selected), 85);
  }

  private async requestPlot(revision: number, selected: number[]): Promise<void> {
    const log = this.log;
    if (!log || revision !== this.plotRevision) return;

    try {
      const data = this.trace ? await tracePlot(this.trace, selected, plotChannels) : await plotChannels(log.logId, selected);
      if (revision !== this.plotRevision) return;
      if (data.x.length === 0 || data.series.length === 0) {
        this.disposeChart();
        this.renderedSelection = selected;
        this.showPrompt("No samples to plot", "The selected channels have no plottable records.");
        return;
      }
      this.pendingPlot = { data, selected };
      await this.refreshCompare();
    } catch (error) {
      if (revision !== this.plotRevision) return;
      this.onError(`Could not plot channels. ${describeError(error)}`);
      this.pendingTarget = null;
      this.selected = new Set(this.renderedSelection);
      this.syncSelection();
      if (!this.chart) this.showPrompt("Could not plot channels", "Select a channel to retry.");
      else this.selectSample(this.cursorIndex, this.chart.isPinned);
    } finally {
      if (revision === this.plotRevision && !this.pendingPlot) this.setPlotBusy(false);
    }
  }

  private renderChart(data: PlotData, selected: number[], alignmentChanged = false): void {
    const log = this.log;
    if (!log) return;
    const axis = this.comparison?.axis ?? log.axisKind;
    let position = this.chart?.viewState ?? null;
    if (position && !position.full && !alignmentChanged && position.axis !== axis) {
      const x = rebasePrimaryWindow(data, position.x, position.axis, axis);
      if (x) position = { ...position, axis, x };
    }
    const pinned = this.chart?.isPinned ?? false;
    const row = this.cursorIndex === null ? undefined : this.data?.sourceRows[this.cursorIndex];
    const refreshData = this.data !== data;
    const focusChart = this.chartArea.contains(document.activeElement);
    const channelIds = new Set(selected);
    const channels = log.channels.filter(({ id }) => channelIds.has(id));
    const plot = displayPlot(data, this.scales);
    const groups = resolveChannelGroups(channels, plot.series, this.grouping, this.scales);

    this.chart?.destroy();
    this.chart = null;
    if (refreshData) {
      this.lastSample = null;
      this.data = data;
      this.renderedSelection = selected;
    }
    const primary = this.comparison && this.compareLogs.length > 1 && selected.length === 1
      ? this.channelStyles.get(selected[0])?.color : undefined;
    const colors = primary ? comparisonPalette(primary) : [];
    this.compareFile.style.setProperty("--primary-color", primary ?? "");
    this.compareEntries.forEach((entry, i) => {
      entry.style.setProperty("--file-color", colors.length ? colors[i % colors.length] : "");
    });
    this.buildInspector(data, selected, colors);
    this.prompt.hidden = true;
    this.chartArea.hidden = false;
    this.chartArea.scrollLeft = 0;
    this.chartArea.scrollTop = 0;
    this.chart = new TelemetryChart(
      this.chartArea, plot, axis, this.channelStyles, groups, this.layout.value === "overlay",
      (index, isPinned) => this.selectSample(index, isPinned),
      ({ min, max }, full) => this.updateRange(min, max, full),
      position,
      () => this.renderAxisRanges(),
      this.comparison,
      this.extremaScope.value as ExtremaScope,
      this.flightInterval,
      colors,
      this.trace,
    );
    required(this.fileInfo, "[data-file-axis]").textContent =
      this.trace?.baseline ? "From event" : axis === "clockSeconds" ? "Clock time" : axis === "elapsedSeconds" ? "Elapsed time" : "Sample index";
    this.axisRanges.hidden = false;
    this.renderAxisRanges();
    const restore = row === undefined ? -1 : data.sourceRows.indexOf(row);
    if (restore >= 0) this.chart.setSample(restore, pinned);
    else this.selectSample(null, false);
    if (focusChart && !this.chartArea.inert) this.chartArea.focus({ preventScroll: true });
  }

  private disposeChart(): void {
    this.chart?.destroy();
    this.chart = null;
    this.data = null;
    this.pendingPlot = null;
    this.comparison = null;
    this.loadedCompare = null;
    ++this.compareRevision;
    this.compareLoading = false;
    this.compareStatus.textContent = "";
    if (this.log) {
      required(this.fileInfo, "[data-file-axis]").textContent =
        this.log.axisKind === "elapsedSeconds" ? "Elapsed time" : "Sample index";
    }
    this.chartArea.hidden = true;
    this.range.hidden = true;
    this.axisRanges.hidden = true;
    this.axisRanges.open = false;
    this.readingCells = [];
    this.inspectorValues.replaceChildren();
    this.selectSample(null, false);
  }

  private setPlotBusy(busy: boolean): void {
    this.chartArea.inert = busy;
    this.chartStatus.hidden = !busy;
    this.chartArea.setAttribute("aria-busy", String(busy));
    this.layout.disabled = busy || !this.chart;
    this.extremaScope.disabled = busy || !this.chart;
    for (const button of this.chartButtons) button.disabled = busy || !this.chart;
    this.syncSampleButtons();
  }

  private showPrompt(title: string, description: string): void {
    const heading = document.createElement("h3");
    heading.textContent = title;
    const detail = document.createElement("p");
    detail.textContent = description;
    const symbol = document.createElement("div");
    symbol.className = "file-symbol";
    symbol.innerHTML = icon("activity");
    required(this.prompt, ".chart-prompt-content").replaceChildren(symbol, heading, detail);
    this.prompt.hidden = false;
  }

  private updateRange(min: number, max: number, full: boolean): void {
    const log = this.log;
    const data = this.data;
    if (!log || !data) return;
    this.range.hidden = false;
    const axis = this.comparison?.axis ?? log.axisKind;
    const x = this.comparison?.plotX ?? data.x;
    const start = formatAxisPosition(Math.max(min, x[0]), axis);
    const end = formatAxisPosition(Math.min(max, x[x.length - 1]), axis);
    const suffix = this.trace?.baseline ? " from event" : axis === "elapsedSeconds" ? " elapsed" : axis === "sampleIndex" ? " index" : "";
    this.range.textContent = `${start} – ${end}${suffix}`;
    this.range.title = this.range.textContent;
    this.range.classList.toggle("is-zoomed", !full);
    this.updateCompareStatus({ min, max });
  }

  private renderAxisRanges(opening = false): void {
    if ((!this.axisRanges.open && !opening) || !this.chart) return;
    const ranges = this.chart.axisRanges.map(({ name, min, max }) => {
      const item = document.createElement("div");
      item.className = "axis-range-item";
      item.setAttribute("role", "group");
      item.setAttribute("aria-label", `${name}: ${min} to ${max}`);
      const label = document.createElement("span");
      label.textContent = name;
      const bounds = document.createElement("span");
      bounds.textContent = `${Number(min.toPrecision(8))} to ${Number(max.toPrecision(8))}`;
      item.append(label, bounds);
      return item;
    });
    this.axisRangeItems.replaceChildren(...ranges);
  }

  private onChartKey(event: KeyboardEvent): void {
    if (event.target !== this.chartArea || !this.chart || event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case "ArrowLeft": this.chart.step(-1); break;
      case "ArrowRight": this.chart.step(1); break;
      case "Home": this.chart.goToEdge(false); break;
      case "End": this.chart.goToEdge(true); break;
      case "Escape": this.chart.setSample(null); break;
      default: return;
    }
    event.preventDefault();
  }

  private syncSampleButtons(): void {
    const count = this.data?.sourceRows.length ?? 0;
    const unavailable = this.chartArea.inert || count === 0;
    this.prevSample.disabled = unavailable || this.cursorIndex === 0;
    this.nextSample.disabled = unavailable || this.cursorIndex === count - 1;
  }

  private selectSample(index: number | null, pinned: boolean): void {
    this.cursorIndex = index;
    this.syncSampleButtons();
    const revision = ++this.sampleRevision;
    window.clearTimeout(this.sampleTimer);
    const log = this.log;
    const data = this.data;

    if (index === null || !log || !data) {
      this.lastSample = null;
      this.inspectorStatus.textContent = "";
      this.inspectorStatus.removeAttribute("title");
      this.inspectorRow.textContent = "Move over the timeline to inspect a sample.";
      this.inspectorTime.textContent = "";
      this.inspectorComparison.hidden = true;
      this.inspectorValues.hidden = true;
      return;
    }

    const sourceRow = data.sourceRows[index];
    const channelIds = this.renderedSelection;
    this.inspectorStatus.textContent = pinned ? "Pinned" : "Following cursor";
    this.inspectorStatus.classList.toggle("is-pinned", pinned);
    this.inspectorStatus.removeAttribute("title");
    this.inspectorRow.textContent = `Source row ${formatCount(sourceRow)}`;
    if (this.trace) {
      // Already checked by the detector. A whole-file readback can use a
      // different clock and would fill a deliberately blank detector row.
      this.renderSample(index, log.axisKind, null);
      return;
    }
    const cached = this.lastSample?.sourceRow === sourceRow ? this.lastSample : null;
    this.renderSample(index, log.axisKind, cached);
    if (cached) return;

    this.sampleTimer = window.setTimeout(async () => {
      try {
        const sample = await inspectSample(log.logId, sourceRow, channelIds);
        if (revision !== this.sampleRevision) return;
        this.lastSample = sample;
        this.renderSample(index, log.axisKind, sample);
      } catch (error) {
        if (revision !== this.sampleRevision) return;
        this.inspectorStatus.textContent = "Readback unavailable";
        this.inspectorStatus.title = describeError(error);
      }
    }, pinned ? 0 : 60);
  }

  private buildInspector(data: PlotData, channelIds: number[], colors: string[]): void {
    const series = new Map(data.series.map(({ channelId, values }) => [channelId, values]));
    const files = this.comparison?.files ?? [];
    const multiple = this.compareLogs.length > 1;
    this.inspectorValues.classList.toggle("multiple", multiple && files.length > 0);
    this.inspectorComparison.classList.toggle("multiple", multiple);
    this.inspectorComparison.replaceChildren(...files.map(file => {
      const label = document.createElement("span");
      label.dataset.compareIndex = String(file.fileIndex);
      label.title = this.compareLogs[file.fileIndex].sourcePath;
      if (colors.length) label.style.setProperty("--file-color", colors[file.fileIndex % colors.length]);
      return label;
    }));
    const slots = channelIds.map((channelId) => {
      const style = this.channelStyles.get(channelId)!;
      const item = document.createElement("div");
      item.className = "sample-value";
      item.style.setProperty("--channel-color", style.color);
      const label = document.createElement("dt");
      label.textContent = style.label;
      label.title = style.label;
      const value = document.createElement("dd");
      item.append(label, value);
      const comparisons = files.flatMap(file => {
        const values = file.values.get(channelId);
        if (!values) return [];
        const reading = document.createElement("span");
        const delta = document.createElement("span");
        reading.dataset.compareReading = "";
        delta.dataset.compareDelta = "";
        const details = document.createElement("dd");
        details.className = "compare-readings";
        details.dataset.compareIndex = String(file.fileIndex);
        details.title = this.compareLogs[file.fileIndex].sourcePath;
        if (colors.length) details.style.setProperty("--file-color", colors[file.fileIndex % colors.length]);
        const compareLabel = document.createElement("span");
        compareLabel.textContent = multiple ? `#${file.fileIndex + 1}` : "Compare";
        const deltaLabel = document.createElement("span");
        deltaLabel.textContent = "Δ";
        deltaLabel.title = "Primary minus comparison";
        details.append(compareLabel, reading, deltaLabel, delta);
        item.append(details);
        return [{ file, reading, delta, values, scale: this.comparisonFormats[file.fileIndex]!.get(channelId)! }];
      });
      return {
        item,
        cell: { element: value, comparisons, scale: style.scale, values: series.get(channelId) ?? [] },
      };
    });
    this.readingCells = slots.map(({ cell }) => cell);
    this.inspectorValues.replaceChildren(...slots.map(({ item }) => item));
  }

  private renderSample(index: number, axisKind: FlightLog["axisKind"], sample: Sample | null): void {
    if (!this.data) return;
    const x = exactNumber(sample?.x ?? this.data.x[index]);
    const position = this.trace?.baseline ? `${x} s from event` : axisKind === "elapsedSeconds" ? `${x} s elapsed` : `Index ${x}`;
    const timestamp = this.trace?.timestamps[index] ?? sample?.timestamp;
    this.inspectorTime.textContent = timestamp ? `${timestamp} · ${position}` : position;
    if (sample?.hasExclusions) this.inspectorTime.textContent += " · Some readings excluded";
    this.renderComparisonSample(index);
    this.readingCells.forEach(({ element, comparisons, scale, values }, order) => {
      const original = sample ? sample.values[order] : values[index];
      const reading = original == null ? null : scale.convert(original);
      const suffix = scale.unit ? " " + scale.unit : "";
      const show = (value: number, format: DisplayScale) =>
        (format.changed ? format.formatDisplay(value) : exactNumber(value)) + suffix;
      element.classList.toggle("missing", reading == null);
      const text = reading == null ? "Missing" : show(reading, scale);
      if (element.textContent !== text) element.textContent = text;
      for (const pair of comparisons) {
        const compareRow = pair.file.compareRows[index];
        const paired = compareRow == null ? null : pair.values[compareRow];
        const difference = readingDelta(reading, paired);
        pair.reading.textContent = paired == null ? "—" : show(paired, pair.scale);
        pair.delta.textContent = difference == null ? "—" : (scale.changed
          ? (difference < 0 ? "−" : "+") + scale.formatDisplay(Math.abs(difference), 3)
          : deltaFormat.format(difference)) + suffix;
        pair.reading.classList.toggle("missing", paired == null);
        pair.delta.classList.toggle("missing", difference == null);
      }
    });
    this.inspectorValues.hidden = false;
  }

  private renderComparisonSample(index: number): void {
    const comparison = this.comparison;
    const detail = this.inspectorComparison;
    detail.hidden = comparison === null;
    if (!comparison) return;

    const { axis } = comparison;
    const unit = axis === "sampleIndex" ? "samples" : "s";
    const multiple = this.compareLogs.length > 1;
    comparison.files.forEach((file, i) => {
      const span = detail.children[i];
      const name = this.trace?.baseline ? "Baseline" : multiple ? `#${file.fileIndex + 1} ${this.compareLogs[file.fileIndex].fileName}` : "Compare sample";
      const paired = comparisonSample(file, index);
      detail.classList.toggle("is-distant", !multiple && !!paired?.distant);
      span.classList.toggle("is-distant", !!paired?.distant);
      if (!paired) {
        span.textContent = (multiple ? name + " · " : "") + "No comparison sample at this position";
        return;
      }
      const value = formatAxisPosition(paired.position, axis);
      const timestamp = this.trace?.baselineTimes[file.compareRows[index]!];
      const time = this.trace?.baseline ? `${timestamp ?? "Time missing"} · ${value} from event`
        : axis === "sampleIndex" ? `Index ${value}` : axis === "elapsedSeconds" ? `${value} elapsed` : value;
      const estimated = paired.estimatedTime ? " · Estimated time" : "";
      const distance = paired.distant ? " · Distant match" : "";
      span.textContent = `${name} · Source row ${formatCount(paired.sourceRow)} · ${time} · Offset ${offsetFormat.format(paired.offset)} ${unit}${estimated}${distance}`;
    });
    detail.title = "Offset is comparison position minus primary position. A gap over 1 second or 1 sample is marked as distant.";
  }
}
