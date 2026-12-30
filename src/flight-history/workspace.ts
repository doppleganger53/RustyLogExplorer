import { save } from "@tauri-apps/plugin-dialog";
import { flightLogs, type Catalog, type Logbook } from "../flight-log-api";
import { describeError, required } from "../ui";
import { commonMetrics } from "../recording-metrics";
import type { TrendFlight } from "../trends/api";
import { historyApi, type HistoryActions, type HistorySnapshot, type HistoryWorkspace, type Statistic } from "./api";
import { openInspector } from "./inspector";
import { clearFilters, csvRows, flightsFor, logbookState, matches, reading, statistics, visibleInHistory, type Flight, type Sensor } from "./workspace-model";
import { duration, esc, historyTable, name, plot, records, type Row } from "./workspace-views";
import "./workspace.css";

const refresh = '<button data-history-refresh title="Review recordings and choose which logbooks to save">Refresh flight logs</button>';
const retry = '<button data-history-retry>Reload history</button>';
const tabs = ["History", "Trends", "Statistics"];

export function mountHistory(host: HTMLElement, actions: HistoryActions): HistoryWorkspace {
  host.classList.add("fh");
  host.innerHTML = `<aside class="fh-fleet"><div class="fh-bar"><h3>Aircraft</h3><span></span></div>
    <input type="search" aria-label="Find aircraft" placeholder="Find aircraft"><div class="fh-list"></div></aside>
    <div class="fh-main"></div>`;
  const fleet = required<HTMLElement>(host, ".fh-list");
  const search = required<HTMLInputElement>(host, ".fh-fleet input");
  const main = required<HTMLElement>(host, ".fh-main");
  const get = <T extends HTMLElement = HTMLElement>(key: string) => required<T>(main, "[data-history-" + key + "]");
  let generation = 0, dirty = false, ready = false;
  let inspecting = false;
  let accepted: TrendFlight[] | undefined;
  let root: string | null = null, catalog: Catalog, book: Logbook | null;
  let aircraft = "", scope = "", tab = "History", query = "", split = "", sort = "recent";
  let names: string[] = [], favorites: string[] = [];
  let flights: Flight[] = [], sensors: Sensor[] = [], rows: Row[] = [];
  let snapshot: HistorySnapshot, sensor: Sensor | undefined, stat: Statistic = "min";
  let filters = clearFilters(), inApp = true, unresolved = false, reset = true;
  const pairs = new Set<string>();

  function read(key: string) {
    try { return localStorage.getItem(scope + key) ?? ""; } catch { return ""; }
  }
  function remember(key: string, value: string) {
    try { localStorage.setItem(scope + key, value); }
    catch { get("notice").textContent = "Preferences unavailable. Changes apply to this session only."; }
  }
  const pref = (key: string) => JSON.stringify([aircraft, key]);
  const eventKey = (f: Flight) => scope + "event" + f.key;
  function hasBook(a: string) { return catalog.logs.some(entry => entry.aircraft === a); }

  function renderFleet() {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.historyAircraft : undefined;
    const visible = names.filter(a => a.toLowerCase().includes(search.value.trim().toLowerCase()));
    const additions = new Map<string, number>();
    for (const f of accepted ?? []) {
      if (f.number === null && !f.reason) additions.set(f.aircraft, (additions.get(f.aircraft) ?? 0) + 1);
    }
    required(host, ".fh-fleet span").textContent = names.length + " total";
    fleet.innerHTML = [true, false].map(saved => {
      const group = visible.filter(a => hasBook(a) === saved);
      return !group.length ? "" : `<h4>${saved ? "Logbooks" : "Available in backups"}</h4>` +
        group.map(a => `<button data-history-aircraft="${esc(a)}" aria-pressed="${a === aircraft}">${esc(a)}${additions.has(a)
          ? `<span class="fh-teal" title="In app, not saved">+${additions.get(a)}</span>` : ""}</button>`).join("");
    }).join("") || "<p>No aircraft found.</p>";
    if (focused) [...fleet.querySelectorAll("button")].find(b => b.dataset.historyAircraft === focused)?.focus({ preventScroll: true });
  }
  search.oninput = renderFleet;

  function controls() {
    main.innerHTML = `<div class="fh-bar"><div><h2>${esc(aircraft)}</h2><p data-history-summary></p></div>
      <div class="fh-tools">${refresh}<input type="date" aria-label="From date" data-history-from>
      to <input type="date" aria-label="Through date" data-history-to>
      <button data-history-clear>Clear filters</button></div></div>
      <nav aria-label="Flight history" class="fh-tools">${tabs.map(t => `<button data-history-tab="${t}">${t}</button>`).join("")}
      <label><input type="checkbox" data-history-preview> In app (<span data-history-added></span>)</label>
      <label><input type="checkbox" data-history-unresolved> Preview unresolved (<span data-history-held></span>)</label></nav>
      <div class="fh-tools">
        <select data-history-sensor aria-label="Measurement"></select>
        <button data-history-favorite aria-label="Favorite this sensor" title="Pin sensor to top"></button>
        <div>${statistics.map((s, i) => `<button data-history-stat="${s}">${["Min", "Max", "Avg"][i]}</button>`).join("")}</div>
        <select data-history-op aria-label="Threshold comparison"><option value="all">Any value</option>
          <option value="lt">Below</option><option value="le">At most</option><option value="gt">Above</option><option value="ge">At least</option></select>
        <input type="number" step="any" data-history-threshold aria-label="Threshold">
        <input type="search" data-history-search aria-label="Search flights" placeholder="Search flights or notes">
        <button data-history-export title="Matching flights in original units">Export CSV</button>
      </div>
      <div data-history-notice role="status"></div>
      <div data-history-errors></div>
      <div class="fh-tools" data-history-banner hidden><span data-history-message></span>
        <button data-history-save>Review &amp; save to logbooks…</button></div>
      <div data-history-chart></div>
      <div class="fh-bar" data-history-table-tools><h3 data-history-count></h3><div class="fh-tools">
        <button data-history-compare></button><select data-history-sort aria-label="Sort flights">
        <option value="recent">Newest first</option><option value="old">Oldest first</option>
        <option value="low">Lowest first</option><option value="high">Highest first</option></select></div></div>
      <div data-history-results></div>`;
    get<HTMLButtonElement>("refresh").disabled = !root;
    get<HTMLInputElement>("preview").checked = inApp;
    get<HTMLInputElement>("unresolved").checked = unresolved;
    get<HTMLSelectElement>("sort").value = sort;
    syncFilters();
  }

  function syncFilters() {
    for (const [key, value] of Object.entries(filters)) get<HTMLInputElement>(key).value = value;
  }

  function measure() {
    const model = flightsFor(aircraft, book, snapshot.sources, snapshot.archived, accepted);
    flights = model.flights;
    for (const f of flights) if (!f.duplicate) f.event = read("event" + f.key);
    sensors = model.sensors;
    const saved = read(pref("sensor"));
    const common = commonMetrics(sensors.map(s =>
      flights.find(f => f.readings.has(s.key))?.readings.get(s.key)).filter(m => m !== undefined));
    sensor = sensors.find(s => s.key === saved) ??
      sensors.find(s => favorites.includes(s.key)) ??
      sensors.find(s => /rx.*vfr/i.test(s.label)) ??
      sensors.find(s => /vfr/i.test(s.label)) ??
      sensors.find(s => s.label === common[0]?.label && s.unit === common[0].channel?.unit) ?? sensors[0];
  }

  // A late import changes chart/table indexes. Restore the corresponding
  // control by the original flight, never by its previous row position.
  function preserveFocus() {
    const control = document.activeElement;
    if (!(control instanceof HTMLElement) || !main.contains(control)) return;
    const d = control.dataset;
    if (d.historyFind !== undefined || d.historyCut !== undefined) {
      const field = d.historyFind !== undefined ? "find" : "cut";
      const cursor = field === "find" ? (control as HTMLInputElement).selectionStart : null;
      return () => {
        const input = main.querySelector<HTMLInputElement>(`[data-history-${field}]`);
        input?.focus({ preventScroll: true });
        if (cursor !== null) input?.setSelectionRange(cursor, cursor);
      };
    }
    const id = d.historyPair ?? d.historyOpen;
    const key = rows.find(row => row.id === Number(id))?.key;
    if (!key) return;
    const section = control.closest("[data-history-results]") ? "results" : "chart";
    const action = d.historyPair !== undefined ? "pair" : "open";
    return () => {
      const row = rows.find(candidate => candidate.key === key);
      if (!row) return;
      const controls = get(section).querySelectorAll<HTMLElement>(`[data-history-${action}="${row.id}"]`);
      [...controls].find(c => c.dataset.historySample === d.historySample &&
        c.classList.contains("fh-dot") === control.classList.contains("fh-dot"))?.focus({ preventScroll: true });
    };
  }

  async function load(background = false) {
    const request = ++generation;
    dirty = false;
    if (!background) {
      ready = false;
      renderFleet();
    }
    if (!aircraft) {
      main.innerHTML = "<h2>No aircraft yet</h2><p>Open a telemetry library or choose an output folder in Manage logbooks.</p>";
      return;
    }
    if (!background) main.innerHTML = `<h2>${esc(aircraft)}</h2><p role="status">Loading flights and checking recordings…</p>`;
    const output = catalog.outputDir;
    try {
      const [saved, data] = await Promise.all([
        hasBook(aircraft) ? flightLogs.read(output, aircraft) : null,
        root
          ? historyApi.load(root, output, aircraft).catch(error => ({ sources: [], errors: [describeError(error)] }))
          : { sources: [], errors: [] },
      ]);
      if (request !== generation) return;
      if (inspecting) { dirty = true; return; }
      const restore = background ? preserveFocus() : undefined;
      book = saved;
      snapshot = data;
      if (reset) {
        filters = clearFilters();
        inApp = true;
        unresolved = false;
        pairs.clear();
        split = query = "";
        sort = "recent";
        const stored = read(pref("stat")) as Statistic;
        stat = statistics.includes(stored) ? stored : "min";
        try {
          const list = JSON.parse(read(pref("favorites")) || "[]");
          favorites = Array.isArray(list) ? list.filter(x => typeof x === "string") : [];
        } catch { favorites = []; }
      }
      const previous = sensor;
      measure();
      if (!reset && (sensor?.key !== previous?.key || sensor?.scale.unit !== previous?.scale.unit)) {
        clearThreshold();
        if (background) syncFilters();
      }
      if (!background) controls();
      get("errors").innerHTML = snapshot.errors.length ? `<details class="fh-gold"><summary>Incomplete history · ${snapshot.errors.length} issues</summary>
        ${snapshot.errors.map(e => `<p>${esc(e)}</p>`).join("")}${retry}</details>` : "";
      ready = true;
      reset = false;
      remember("aircraft", aircraft);
      render();
      restore?.();
    } catch (error) {
      if (request !== generation) return;
      if (inspecting) { dirty = true; return; }
      ready = false;
      main.innerHTML = `<h2>${esc(aircraft)}</h2><p role="alert">${esc(describeError(error))}</p>${retry} ${root ? refresh : ""}`;
    }
  }

  function clearThreshold() {
    filters.op = "all";
    filters.threshold = "";
  }

  function choose(s: Sensor) {
    sensor = s;
    remember(pref("sensor"), s.key);
    clearThreshold();
    syncFilters();
  }

  function filterRecords() {
    for (const row of main.querySelectorAll<HTMLTableRowElement>("[data-history-statistics] tbody tr")) {
      row.hidden = !row.cells[0].textContent.toLowerCase().includes(query.trim().toLowerCase());
    }
  }

  function render() {
    const added = flights.filter(f => logbookState(f) === "In app").length;
    const held = flights.filter(f => logbookState(f) === "Preview").length;
    get("added").textContent = String(added);
    get("held").textContent = String(held);
    get("preview").parentElement!.hidden = !added;
    get("unresolved").parentElement!.hidden = !held;
    const scoped = flights.filter(f => visibleInHistory(f, inApp, unresolved));
    const dated = scoped.filter(f => (!filters.from || f.date >= filters.from) && (!filters.to || f.date <= filters.to));
    const selected = scoped.filter(f => matches(f, filters, sensor, stat));
    const total = selected.reduce((sum, f) => sum + f.seconds, 0);
    get("summary").textContent = `${book?.rows.length ?? 0} saved · ${added} in app · ${new Set(selected.map(f => f.date)).size} days in view · ${duration(total)} flight time`;
    for (const b of main.querySelectorAll<HTMLElement>("[data-history-tab],[data-history-stat]")) {
      b.setAttribute("aria-pressed", String(b.dataset.historyTab === tab || b.dataset.historyStat === stat));
    }
    const select = get<HTMLSelectElement>("sensor");
    const ordered = [...sensors].sort((a, b) => +favorites.includes(b.key) - +favorites.includes(a.key));
    select.innerHTML = ordered.map(s =>
      `<option value="${esc(s.key)}" ${s === sensor ? "selected" : ""}>${favorites.includes(s.key) ? "★ " : ""}${name(s)} · ${dated.filter(f => reading(f, s, stat) !== null).length}/${dated.length}</option>`
    ).join("") || "<option>No sensors available</option>";
    const fav = get<HTMLButtonElement>("favorite");
    const pinned = !!sensor && favorites.includes(sensor.key);
    fav.textContent = pinned ? "★" : "☆";
    fav.setAttribute("aria-pressed", String(pinned));
    select.disabled = fav.disabled = get<HTMLSelectElement>("op").disabled = !sensor;
    get("threshold").hidden = filters.op === "all";
    get<HTMLInputElement>("threshold").placeholder = sensor?.scale.unit || "Value";
    get<HTMLButtonElement>("export").disabled = !selected.length;
    get("banner").hidden = !added && !held;
    get("message").textContent = [
      added ? "In-app flights count in Trends before you save to Markdown." : "",
      held ? `${held} unresolved · ${unresolved ? "Included in this preview only." : "Review before including in Trends."}` : "",
    ].filter(Boolean).join(" ");
    const chronological = selected.map((f, id) => ({ ...f, id, value: reading(f, sensor, stat) }));
    rows = [...chronological];
    if (sort === "recent") rows.reverse();
    if (sort === "low" || sort === "high") rows.sort((a, b) =>
      a.value === null || b.value === null ? +(a.value === null) - +(b.value === null) :
        (sort === "low" ? 1 : -1) * (a.value - b.value));
    for (const key of pairs) if (!rows.some(f => f.key === key && f.source)) pairs.delete(key);
    const compare = get<HTMLButtonElement>("compare");
    compare.disabled = pairs.size !== 2;
    compare.textContent = compare.disabled ? "Compare " + pairs.size + "/2" : "Compare flights";
    get("count").textContent = rows.length + (rows.length === 1 ? " flight" : " flights");
    get("table-tools").hidden = !rows.length || tab !== "History";
    const results = get("results");
    const scroll = results.querySelector(".fh-scroll");
    const left = scroll?.scrollLeft ?? 0, top = scroll?.scrollTop ?? 0;
    get("chart").innerHTML = rows.length && tab !== "Statistics" ? plot(chronological, sensor, stat, tab === "Trends", split) : "";
    if (!rows.length) {
      const message = filters.from && filters.to && filters.from > filters.to ? "Start date must be on or before the end date." :
        !scoped.length ? "Check the flight filters or refresh from backups." : "Try a different date, search or threshold.";
      results.innerHTML = `<div class="fh-card"><h3>No matching flights</h3><p>${message}</p></div>`;
    } else if (tab === "Statistics") {
      results.innerHTML = records(rows, sensors, total);
      get<HTMLInputElement>("find").value = query;
      filterRecords();
    } else results.innerHTML = tab === "History" ? historyTable(rows, sensor, stat, pairs) : "";
    results.querySelector(".fh-scroll")?.scrollTo(left, top);
  }

  function inspect(flight: Row, statistic = stat, measurement = sensor, compare?: Row) {
    inspecting = true;
    const request = generation;
    const current = () => ready && request === generation;
    const index = rows.indexOf(flight);
    const navigate = (i: number) => !compare && rows[i] ? () => inspect(rows[i], statistic, measurement) : undefined;
    let changed = false;
    openInspector({
      root, flight, compare, statistic, sensor: measurement,
      isCurrent: current, previous: navigate(index - 1), next: navigate(index + 1),
      close() {
        inspecting = false;
        if (current() && changed) render();
        show();
      },
      async save(notes, event) {
        if (!current()) throw new Error("History changed. Reopen the flight.");
        if (flight.duplicate && event !== flight.event) throw new Error("Events require a unique logbook time and duration.");
        const original = flights.find(f => f.key === flight.key)!;
        if (notes !== original.notes && book && flight.number !== null) {
          const next = await flightLogs.notes(catalog.outputDir, aircraft, flight.number, notes, book.digest);
          if (!current()) throw new Error("Notes saved to the previous logbook. Reopen history before editing events.");
          book = next;
          original.notes = next.rows.find(row => +row[next.headers.indexOf("Flight number")] === flight.number)![next.headers.indexOf("Notes")];
          changed = true;
          actions.onBookSaved(next);
        }
        if (event !== original.event) {
          try {
            if (event) localStorage.setItem(eventKey(flight), event);
            else localStorage.removeItem(eventKey(flight));
          } catch {
            throw new Error((changed ? "Notes saved. " : "") + "Local storage unavailable. Could not save the event.");
          }
          original.event = event;
          changed = true;
        }
      },
    });
  }

  async function exportFiltered() {
    const request = generation;
    const data = csvRows(rows, sensor);
    const notice = get("notice");
    notice.textContent = "";
    try {
      const destination = await save({ title: "Export filtered flight history",
        defaultPath: book?.path.replace(/\.md$/i, " history.csv") ?? `Flight history ${Date.now()}.csv`,
        filters: [{ name: "CSV", extensions: ["csv"] }] });
      if (!destination || generation !== request) return;
      await historyApi.export(destination, data);
      notice.textContent = `Exported ${data.length - 1} flights to CSV.`;
    } catch (error) { notice.textContent = describeError(error); }
  }

  host.addEventListener("click", e => {
    if (!(e.target instanceof Element)) return;
    const button = e.target.closest("button");
    if (!button || button.disabled) return;
    const d = button.dataset;
    if (d.historyAircraft !== undefined) {
      if (aircraft === d.historyAircraft) return;
      aircraft = d.historyAircraft;
      reset = true;
      void load();
      return;
    }
    if (d.historyRetry !== undefined) return void load();
    if (d.historyRefresh !== undefined || d.historySave !== undefined) return actions.refreshBackups(aircraft);
    if (!ready) return;
    if (d.historyExport !== undefined) return void exportFiltered();
    if (d.historyOpen !== undefined) {
      const row = rows.find(f => f.id === Number(d.historyOpen))!;
      return inspect(row, d.historySample as Statistic | undefined, sensors[Number(d.historyRecord)]);
    }
    if (d.historyCompare !== undefined) {
      const [first, second] = [...pairs].map(key => rows.find(f => f.key === key)!);
      return inspect(first, stat, sensor, second);
    }
    if (d.historyClear !== undefined) {
      filters = clearFilters();
      query = "";
      syncFilters();
    } else if (d.historyTab) tab = d.historyTab;
    else if (d.historyStat) {
      stat = d.historyStat as Statistic;
      remember(pref("stat"), stat);
    } else if (d.historyFavorite !== undefined && sensor) {
      const key = sensor.key;
      favorites = favorites.includes(key) ? favorites.filter(k => k !== key) : [key, ...favorites];
      remember(pref("favorites"), JSON.stringify(favorites));
    } else if (d.historyMetric !== undefined) {
      choose(sensors[+d.historyMetric]);
      tab = "History";
    } else if (d.historyPivot) split = d.historyPivot;
    else return;
    render();
  });

  main.addEventListener("input", e => {
    const target = e.target;
    if (!ready || !(target instanceof HTMLInputElement)) return;
    if (target.hasAttribute("data-history-find")) {
      query = target.value;
      filterRecords();
      return;
    }
    if (target.hasAttribute("data-history-search")) filters.search = target.value;
    else if (target.hasAttribute("data-history-threshold")) filters.threshold = target.value;
    else return;
    render();
  });
  main.addEventListener("change", e => {
    const t = e.target;
    if (!ready || !(t instanceof HTMLInputElement || t instanceof HTMLSelectElement)) return;
    const d = t.dataset;
    if (d.historySensor !== undefined) choose(sensors.find(s => s.key === t.value)!);
    else if (d.historySort !== undefined) sort = t.value;
    else if (d.historyCut !== undefined) split = t.value;
    else if (d.historyOp !== undefined) filters.op = t.value;
    else if (d.historyFrom !== undefined) filters.from = t.value;
    else if (d.historyTo !== undefined) filters.to = t.value;
    else if (t instanceof HTMLInputElement && d.historyPreview !== undefined) inApp = t.checked;
    else if (t instanceof HTMLInputElement && d.historyUnresolved !== undefined) unresolved = t.checked;
    else if (t instanceof HTMLInputElement && d.historyPair !== undefined) {
      const row = rows.find(f => f.id === Number(d.historyPair))!;
      if (t.checked) pairs.add(row.key);
      else pairs.delete(row.key);
      render();
      main.querySelector<HTMLInputElement>(`[data-history-pair="${row.id}"]`)?.focus({ preventScroll: true });
      return;
    } else return;
    render();
  });

  function show() {
    if (!dirty || !catalog || inspecting) return;
    if (!names.includes(aircraft)) {
      aircraft = names[0] ?? "";
      reset = true;
    }
    void load(ready && !reset);
  }
  return {
    updateFleet(active) {
      names = [...new Set([...catalog.logs.map(l => l.aircraft), ...active.aircraft])];
      accepted = active.originalFlights ?? active.flights;
      renderFleet();
      dirty = true;
      if (!host.closest("[hidden]")) show();
    },
    invalidate() {
      generation++;
      accepted = undefined;
      ready = false;
      dirty = true;
      main.replaceChildren();
      fleet.replaceChildren();
    },
    setContext(path, next, initialFleet) {
      generation++;
      ready = false;
      dirty = true;
      const previous = scope;
      catalog = next;
      root = path;
      scope = "flight-history:" + JSON.stringify([root, catalog.outputDir]);
      if (initialFleet || previous !== scope) accepted = initialFleet?.originalFlights ?? initialFleet?.flights;
      names = [...new Set([...catalog.logs.map(l => l.aircraft), ...catalog.aircraft, ...(initialFleet?.aircraft ?? [])])];
      const selected = [previous === scope ? aircraft : "", read("aircraft")].find(a => a && names.includes(a)) ?? names[0] ?? "";
      if (scope !== previous || selected !== aircraft) {
        reset = true;
        search.value = "";
      }
      aircraft = selected;
      if (!host.closest("[hidden]")) show();
    },
    show,
    refreshUnits() {
      if (!ready) return;
      const unit = sensor?.scale.unit;
      measure();
      if (sensor?.scale.unit !== unit) {
        clearThreshold();
        syncFilters();
      }
      render();
    },
  };
}
