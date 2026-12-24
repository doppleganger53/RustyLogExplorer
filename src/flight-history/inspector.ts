import { channelScale, type DisplayScale } from "../display-units";
import { exclusionNotice } from "../recording-metrics";
import { describeError, required } from "../ui";
import { historyApi, type HistoryFlight, type InspectorOptions } from "./api";
import { clickedProgress, drawChart, type Series } from "./inspector-chart";
import { nearest, progress, sameSensor, sampleIndex, sharedChannels, viewport } from "./inspector-model";
import "./inspector.css";

function seriesScale(metrics: Series["metric"][]) {
  return channelScale(metrics[0], Math.max(...metrics.flatMap(m => [Math.abs(m.min.value), Math.abs(m.max.value)])));
}

function flightLabel(flight: HistoryFlight) {
  const unsaved = !flight.held && flight.source?.decision === "accept" ? "In app" : "Preview";
  return [flight.number === null ? unsaved : "Flight " + flight.number, flight.displayStart, flight.duration].join(" · ");
}

export function openInspector(options: InspectorOptions): void {
  const { flight, compare, root } = options;
  const flights = compare ? [flight, compare] : [flight];
  const sources = flights.map(f => f.source);
  const dialog = document.createElement("dialog");
  dialog.dataset.inspector = "";
  dialog.setAttribute("aria-labelledby", "inspector-heading");
  dialog.innerHTML = `
    <header>
      <h2 id="inspector-heading"></h2>
      <button data-prev>← Previous</button><button data-next>Next →</button>
      <button data-inspector-close autofocus>Back</button>
    </header>
    <section>
      <div class="fi-sources"></div>
      <div class="fi-tools" hidden>
        <select data-inspector-sensor aria-label="Telemetry sensor"></select>
        <button data-inspector-jump="min">Minimum</button>
        <button data-inspector-jump="max">Maximum</button>
        <span class="fi-space"></span>
        <button data-out aria-label="Zoom out">−</button>
        <button data-in aria-label="Zoom in">+</button>
        <button data-full>Full flight</button>
      </div>
      <p role="status"></p>
      <div class="fi-plot" hidden>
        <div class="fi-readings" aria-live="polite"></div>
        <canvas data-inspector-chart tabindex="0" aria-label="In-flight samples. Use left and right arrows to step through the first flight."></canvas>
        <div class="fi-tools">
          <span class="fi-hint"></span>
          <button data-inspector-step="-1">← Sample</button><button data-inspector-step="1">Sample →</button>
        </div>
        <div class="fi-summary"></div>
      </div>
      <div class="fi-edit">
        <label>Pilot notes<textarea rows="3" data-inspector-notes></textarea></label>
        <label>Equipment change or event<input data-inspector-event placeholder="e.g. Receiver changed">
          <small>Saved locally for trends and period comparisons.</small></label>
      </div>
    </section>
    <footer>
      <span role="alert"></span>
      <button data-keep hidden>Keep editing</button><button data-discard hidden>Discard changes</button>
      <button data-inspector-save class="primary-button">Save notes &amp; event</button>
    </footer>`;
  const get = (selector: string) => required<HTMLElement>(dialog, selector);
  const button = (name: string) => required<HTMLButtonElement>(dialog, "[data-" + name + "]");
  const notes = required<HTMLTextAreaElement>(dialog, "textarea");
  const event = required<HTMLInputElement>(dialog, "input");
  const sensor = required<HTMLSelectElement>(dialog, "select");
  const canvas = required<HTMLCanvasElement>(dialog, "canvas");
  const status = get("[role=status]"), warning = get("[role=alert]");
  const save = button("inspector-save"), keep = button("keep"), discard = button("discard");
  const prev = button("prev"), next = button("next");
  const stale = "Flight history changed. Return to history and reopen the flight.";
  const resize = new ResizeObserver(redraw);
  let saving = false, generation = 0;

  get("h2").textContent = flight.aircraft + " · " + (compare ? "Compare flights" : flightLabel(flight));
  get(".fi-hint").textContent = (compare ? "Nearest sample by elapsed flight percentage · First flight controls cursor"
    : "Elapsed time · In-flight samples") + " · Click or use ← → to inspect";
  prev.hidden = next.hidden = get(".fi-edit").hidden = save.hidden = !!compare || !options.save;
  prev.disabled = !options.previous;
  next.disabled = !options.next;
  notes.value = flight.notes;
  notes.readOnly = flight.number === null;
  if (notes.readOnly) {
    notes.placeholder = "Save this flight to the logbook to edit pilot notes.";
    save.textContent = "Save event";
  }
  event.value = flight.event;
  const initialNotes = notes.value, initialEvent = event.value;
  const dirty = () => notes.value !== initialNotes || event.value !== initialEvent;
  save.disabled = true;
  function edit() {
    warning.textContent = "";
    keep.hidden = discard.hidden = true;
    save.disabled = !dirty();
  }
  notes.oninput = event.oninput = keep.onclick = edit;

  function finish(action: () => void) {
    generation++;
    resize.disconnect();
    dialog.close();
    dialog.remove();
    action();
  }

  function leave(action = options.close) {
    if (saving) return;
    const exit = () => finish(options.isCurrent() ? action : options.close);
    if (!dirty()) return exit();
    warning.textContent = "Discard unsaved changes?";
    keep.hidden = discard.hidden = false;
    discard.onclick = exit;
    keep.focus();
  }
  prev.onclick = () => leave(options.previous);
  next.onclick = () => leave(options.next);
  button("inspector-close").onclick = () => leave();
  dialog.oncancel = e => { e.preventDefault(); leave(); };

  save.onclick = async () => {
    if (!options.save || compare) return;
    if (!options.isCurrent()) { warning.textContent = stale; return; }
    keep.hidden = discard.hidden = true;
    saving = save.disabled = notes.disabled = event.disabled = true;
    warning.textContent = "Saving…";
    try {
      await options.save(notes.value, event.value);
    } catch (error) {
      warning.textContent = describeError(error);
      saving = save.disabled = notes.disabled = event.disabled = false;
      return;
    }
    finish(options.close);
  };

  flights.forEach((f, i) => {
    const line = document.createElement("div");
    if (compare) line.append(flightLabel(f) + " · ");
    if (f.archived) line.append("Archived flight. Use Manage logbooks to look up the original source.");
    else if (!root || !f.sources.length) line.append("No matching telemetry in the current library.");
    else if (!f.source || f.sources.length > 1) {
      const choice = document.createElement("select");
      choice.dataset.inspectorSource = "";
      choice.setAttribute("aria-label", "Select a recording for " + flightLabel(f));
      choice.add(new Option("Choose a source for inspection…", ""));
      for (const [index, source] of f.sources.entries()) {
        choice.add(new Option(source.relativePath + " · Rows " + source.candidate.startSourceRow + "–"
          + source.candidate.endSourceRow, String(index)));
      }
      choice.value = f.source ? String(f.sources.indexOf(f.source)) : "";
      choice.onchange = () => {
        sources[i] = choice.value === "" ? null : f.sources[Number(choice.value)];
        selectSource();
      };
      line.append(choice);
    } else line.append(f.source.relativePath);
    get(".fi-sources").append(line);
  });

  let channels: ReturnType<typeof sharedChannels> = [];
  let selected = options.sensor;
  let series: Series[] = [];
  let scale: DisplayScale;
  let cursor = 0, start = 0, zoom = 1;
  let statistic = options.statistic;
  const min = button("inspector-jump=min"), max = button("inspector-jump=max");
  const back = button('inspector-step="-1"'), forward = button('inspector-step="1"');
  const plus = button("in"), minus = button("out"), full = button("full");

  function reset() {
    generation++;
    series = [];
    get(".fi-plot").hidden = true;
    get(".fi-readings").replaceChildren();
    for (const el of [min, max, plus, minus, full]) el.disabled = true;
    status.textContent = "";
  }

  function selectSource() {
    reset();
    get(".fi-tools").hidden = true;
    if (!root || sources.some(s => !s)) return;
    channels = sharedChannels(sources[0]!.interval.metrics, sources[1]?.interval.metrics);
    if (!channels.length) {
      status.textContent = compare ? "No shared sensors with matching names and units." : "No valid readings in this flight.";
      return;
    }
    get(".fi-tools").hidden = false;
    sensor.replaceChildren();
    for (const [index, metrics] of channels.entries()) {
      const metric = metrics[0];
      const name = seriesScale(metrics).label(metric.label);
      sensor.add(new Option(name + " · Column " + (metric.channelId + 1), String(index)));
    }
    const matches = selected ? channels.filter(([m]) => sameSensor(m, selected!)) : [];
    if (matches.length > 1) {
      sensor.selectedIndex = -1;
      status.textContent = "Several columns match this sensor. Choose a column to inspect.";
      return;
    }
    const index = selected ? channels.indexOf(matches[0]) : 0;
    sensor.selectedIndex = Math.max(0, index);
    void load(index < 0 ? selected?.label : undefined);
  }

  async function load(unavailable?: string) {
    reset();
    if (!root || !options.isCurrent()) { status.textContent = stale; return; }
    const request = generation;
    const metrics = channels[sensor.selectedIndex];
    selected = metrics[0];
    status.textContent = "Loading samples…";
    try {
      const loaded = await Promise.all(metrics.map(async (metric, i) => {
        const trace = await historyApi.trace(root, sources[i]!, metric.channelId);
        return { trace, metric, positions: progress(trace.x, !!compare) };
      }));
      if (request !== generation) return;
      if (!options.isCurrent()) { status.textContent = stale; return; }
      cursor = sampleIndex(loaded[0].trace, metrics[0], statistic);
      series = loaded;
      scale = seriesScale(metrics);
      status.textContent = unavailable ? unavailable + " unavailable. Showing " + selected.label + "." : "";
      get(".fi-summary").replaceChildren(...series.map(({ metric, trace }, i) => {
        const line = document.createElement("p");
        const whole = trace.recording.metrics.find(m => m.channelId === metric.channelId && sameSensor(m, metric));
        const valid = trace.values.filter(v => v !== null).length;
        const source = sources[i]!;
        line.textContent = (compare ? flightLabel(flights[i]) + " · " : "") + valid + " of " + trace.values.length
          + " usable samples" + (whole ? " · Whole recording range " + format(whole.min.value) + " to " + format(whole.max.value) : "")
          + " · " + source.candidate.evidence + " " + exclusionNotice(source.interval);
        return line;
      }));
      get(".fi-plot").hidden = false;
      min.disabled = max.disabled = false;
      setZoom(1);
    } catch (error) {
      if (request !== generation) return;
      reset();
      status.textContent = "Cannot inspect these samples. " + describeError(error) + " Reload flight history and try again.";
    }
  }

  function format(value: number | null) {
    if (value === null) return "Unavailable";
    const text = scale.changed ? scale.format(value) : String(Number(value.toPrecision(7)));
    return (text + " " + scale.unit).trim();
  }

  function redraw() {
    if (!series.length) return;
    if (!options.isCurrent()) { reset(); status.textContent = stale; return; }
    const first = series[0], position = first.positions[cursor];
    const indices = series.map((s, i) => i ? nearest(s.positions, position) : cursor);
    get(".fi-readings").replaceChildren(...series.map(({ trace, metric, positions }, i) => {
      const index = indices[i];
      const card = document.createElement("div");
      const row = document.createElement("p");
      row.dataset.inspectorRow = String(trace.sourceRows[index]);
      row.textContent = (compare ? flightLabel(flights[i]) + " · " : "")
        + (trace.timestamps[index] ?? "Time unavailable") + " · Row " + trace.sourceRows[index]
        + " · " + (positions[index] * 100).toFixed(1) + "%";
      const reading = document.createElement("strong");
      reading.textContent = format(trace.values[index]);
      if (trace.values[index] !== null) reading.title = trace.values[index] + " " + (metric.unit ?? "");
      card.append(row, reading, " Min " + format(metric.min.value) + " · Max " + format(metric.max.value)
        + " · Avg " + format(metric.average));
      return card;
    }));
    min.setAttribute("aria-pressed", String(first.trace.sourceRows[cursor] === first.metric.min.sourceRow));
    max.setAttribute("aria-pressed", String(first.trace.sourceRows[cursor] === first.metric.max.sourceRow));
    back.disabled = cursor === 0;
    forward.disabled = cursor === first.positions.length - 1;
    plus.disabled = zoom >= 128 || first.trace.x.at(-1) === 0;
    minus.disabled = full.disabled = zoom === 1;
    drawChart(canvas, series, indices, scale, start, zoom);
  }

  function move(index: number, center = false) {
    cursor = Math.max(0, Math.min(series[0].positions.length - 1, index));
    start = viewport(series[0].positions[cursor], zoom, center ? undefined : start);
    redraw();
  }

  function setZoom(value: number) {
    zoom = value;
    move(cursor, true);
  }

  for (const bound of ["min", "max"] as const) {
    button("inspector-jump=" + bound).onclick = () => {
      statistic = bound;
      move(sampleIndex(series[0].trace, series[0].metric, bound), true);
    };
  }
  sensor.onchange = () => void load();
  plus.onclick = () => setZoom(zoom * 2);
  minus.onclick = () => setZoom(zoom / 2);
  full.onclick = () => setZoom(1);
  back.onclick = () => move(cursor - 1);
  forward.onclick = () => move(cursor + 1);
  canvas.onkeydown = e => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    move(cursor + (e.key === "ArrowRight" ? 1 : -1));
  };
  canvas.onclick = e => {
    move(nearest(series[0].positions, clickedProgress(canvas, e.offsetX, start, zoom)));
    canvas.focus();
  };
  document.body.append(dialog);
  dialog.showModal();
  resize.observe(canvas);
  selectSource();
}
