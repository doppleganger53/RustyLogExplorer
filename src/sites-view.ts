// SPDX-License-Identifier: GPL-3.0-or-later
import { siteCancelQuery, siteCombined, siteForRecording, siteHistory, siteSave, siteVolume } from "./site-api";
import type { CombinedQuery, Site, SiteSnapshot } from "./site-api";
import { describeError } from "./ui";
import { channelScale, maxMagnitude, type DisplayScale } from "./display-units";
import { differenceScale, heightBand, mapDistance } from "./flight-map-units";
import { options, siteControls } from "./sites/controls";
import { colorFor, format, groundCells, heightLabels, quantity } from "./sites/data";
import type {
  Bounds, CombinedGround, CombinedVolume, Coverage, Cube, Grid, GroundCell,
  HeightSource, HistoryDataset, HistoryVolume, LngLat, Range,
} from "./sites/data";
import { HistoryView, offsetText } from "./sites/history";
import type { PreparedVolume } from "./sites/history-model.js";
import { fullRange, visibleRangeControl } from "./sites/visible-range";
import { SiteMap } from "./sites/map";
import type { Basemap, Dimension } from "./sites/map";
import { channelUnit, powerCorrectionIssue } from "./sites/power-correction";

type SiteView = "combined" | "history";
type Mode = NonNullable<CombinedQuery["mode"]>;
type Measurement = Pick<CombinedQuery, "channel" | "mode" | "reference">;
type Settings = {
  dimension: Dimension; height: HeightSource; scale: 1 | 5;
  auto: boolean; reverse: boolean; range: Range; visible: Range;
  rangeSource?: string; rangeRestored?: boolean;
};
type CombinedResult = { data: CombinedGround; query: CombinedQuery; cells: GroundCell[]; cubes: Cube[] };

const defaultBounds: Bounds = [0, 0, 0, 0];
const defaults = (): Settings => ({ dimension: "2d", height: "gps", scale: 1, auto: true, reverse: false, range: [0, 1], visible: fullRange() });
const normalizationNames: Record<Mode, string> = {
  ratio: "Ratio", difference: "Difference", db_power: "dB power correction",
};

function siteName({ id, name }: Site) {
  return name || "Flying site " + id;
}

function ratioUnit({ channel, mode, reference }: CombinedQuery) {
  if (mode !== "ratio" || !reference) return "";
  const numerator = channelUnit(channel), denominator = channelUnit(reference);
  return numerator && denominator && numerator !== denominator ? `${numerator}/${denominator}` : "";
}

function reading(scale: DisplayScale, value: number) {
  return `${scale.changed ? scale.format(value) : format(value)} ${scale.unit}`.trim();
}

function coverageText(coverage: Coverage, height: HeightSource) {
  const { recordings, readings } = coverage[height];
  return `${heightLabels[height]} ${format(recordings)}/${quantity(coverage.eligibleRecordings, "recording")}, `
    + `${format(readings)}/${quantity(coverage.eligibleReadings, "reading")}`;
}

function dateIssue(dateFrom: string, dateTo: string) {
  if (!dateFrom) return "Enter a From date.";
  if (!dateTo) return "Enter a To date.";
  if (dateFrom > dateTo) return "From must be on or before To.";
}

function remember<K, V>(cache: Map<K, V>, key: K, value: V) {
  if (cache.size >= 8) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

export function mountSites(host: HTMLElement, onError: (message: string) => void, diagnosticsEnabled: boolean) {
  const controls = siteControls(host);
  const { element, select, input, button, query } = controls;
  const name = input("name");
  const notes = query<HTMLTextAreaElement>("notes");
  const mapHost = element("map");
  const layout = mapHost.closest(".sites-layout") as HTMLElement;
  const notice = element("notice");
  const noticeMessage = element("message");
  const progress = query<HTMLProgressElement>("progress");
  const settings = { combined: defaults(), history: defaults() };
  const combinedCache = new Map<string, Promise<CombinedVolume>>();
  const historyCache = new Map<string, Promise<HistoryVolume>>();
  const combinedRequests = new Set<Promise<unknown>>();

  let snapshot: SiteSnapshot | undefined;
  let site: Site | undefined;
  let recordingPath: string | undefined;
  let recordingSiteId: number | null = null;
  let map: SiteMap | undefined;
  let view: SiteView = "combined";
  let active = false, busy = false, saving = false;
  let onRefresh = () => {};
  let work = 0, heightWork = 0;
  let combinedCancellation = Promise.resolve();
  let pending = false, heightPending = false;
  let retryGrid = false;
  let volumeQueryCount = 0, volumeReused = false;
  let result: CombinedResult | undefined;
  let combinedVolume: CombinedVolume | undefined;
  let historyVolume: PreparedVolume | undefined;
  let picked: Cube | undefined;
  let failure = "";
  let heightFailure = "";
  let edited = false;
  let keepHistoryPin = false;
  let preserveHistoryDate: string | undefined;
  let viewportVersion = 0;
  let displayedCoverage: Coverage | undefined;
  let referenceChannel = "";
  const history = new HistoryView(controls, family => {
    if (family) setRangeSource("history", family);
    if (view === "history") {
      clearPick();
      selectHeight();
      paint();
    }
  }, () => paint());

  const updateVisibility = visibleRangeControl(controls, () => settings[view].visible, range => {
    settings[view].visible = range;
    paint();
  });

  function setRangeSource(view: SiteView, source: string) {
    const current = settings[view];
    if (source === current.rangeSource) return;
    current.rangeRestored = current.rangeSource !== undefined && !current.auto;
    if (current.rangeRestored) current.auto = true;
    current.visible = fullRange();
    current.rangeSource = source;
  }

  function combinedRangeSource(query: Measurement) {
    return JSON.stringify([query.channel, query.mode, query.reference]);
  }

  function setManualRange(range = settings[view].range) {
    settings[view].range = range;
    // A pilot can set limits before the first result for a new site arrives.
    if (view === "combined" && !result) {
      const measurement = selectedMeasurement();
      if (measurement) settings.combined.rangeSource = combinedRangeSource(measurement);
    }
  }

  function ensureMap() {
    if (!active || !site || map) return;
    mapHost.hidden = false;
    try {
      map = new SiteMap(mapHost, element("credits"));
    } catch (error) {
      mapHost.hidden = true;
      failure = `Site map unavailable. ${describeError(error)}`;
      onError(failure);
    }
  }

  function clearPick() {
    picked = undefined;
    element("inspection").hidden = true;
  }

  function syncSiteOptions() {
    options(select("select"), (snapshot?.sites ?? []).map(site => {
      const { id, records } = site;
      const latest = records.reduce((latest, { date }) => date > latest ? date : latest, "");
      const context = [quantity(records.length, "recording"), latest && "latest " + latest].filter(Boolean);
      return [String(id), siteName(site) + " — " + context.join(" · ")];
    }));
  }

  function syncRecordingAction() {
    const jump = button("recording-site");
    jump.hidden = recordingSiteId === null;
    jump.disabled = jump.hidden || busy || site?.id === recordingSiteId;
  }

  function resolveRecordingSite() {
    recordingSiteId = null;
    syncRecordingAction();
    const index = snapshot, path = recordingPath;
    if (!index?.revision || !index.sites.length || !path) return;
    const stillCurrent = () => snapshot === index && recordingPath === path;
    void siteForRecording(index.revision, path).then(id => {
      if (!stillCurrent()) return;
      recordingSiteId = id;
      syncRecordingAction();
    }).catch(error => {
      if (stillCurrent()) onError(describeError(error));
    });
  }

  function setSite(keep = false) {
    cancelCombinedQuery();
    const previous = site;
    site = snapshot?.sites.find(entry => String(entry.id) === select("select").value);
    const same = keep && previous?.id === site?.id;
    keepHistoryPin = !!same;
    preserveHistoryDate = same ? history.periods[Math.round(history.position)] : undefined;
    viewportVersion++;
    work++;
    heightWork++;
    pending = heightPending = retryGrid = false;
    edited = false;
    failure = heightFailure = "";
    result = combinedVolume = historyVolume = undefined;
    combinedCache.clear();
    historyCache.clear();
    map?.resetCameras();
    clearPick();
    history.setDataset(undefined, same);
    const dates = site?.records.map(({ date }) => date).filter(Boolean).sort() ?? [];
    if (!same || !input("from").value) input("from").value = dates[0] ?? "";
    if (!same || !input("to").value) input("to").value = dates.at(-1) ?? "";
    name.value = site?.name ?? "";
    notes.value = site?.notes ?? "";
    element("metadata").hidden = !site;
    element("save-status").textContent = "";
    syncCombinedChannels();
    if (active && view === "history") void loadHistory();
    paint();
  }

  function syncCombinedChannels() {
    const from = input("from").value, to = input("to").value;
    const records = site?.records.filter(record => (!from || record.date >= from) && (!to || record.date <= to)) ?? [];
    const aliases = new Map(Object.entries(site?.combinedChannelAliases ?? {}));
    const recordChannels = records.map(record => new Set(record.channels.map(name => aliases.get(name) ?? name)));
    const counts = new Map<string, number>();
    for (const channels of recordChannels) {
      for (const channel of channels) counts.set(channel, (counts.get(channel) ?? 0) + 1);
    }
    const candidates = [...counts.keys()].sort((a, b) => {
      const priority = (value: string) => Number(!/rssi|vfr|snr|link quality/i.test(value));
      return priority(a) - priority(b) || a.localeCompare(b);
    });
    options(select("channel"), candidates.map(channel =>
      [channel, `${channel} — ${counts.get(channel)}/${records.length} logs`]));
    const source = select("channel").value;
    const references = new Map<string, number>();
    let paired = 0;
    for (const channels of recordChannels) {
      if (!channels.has(source)) continue;
      paired++;
      for (const channel of channels) {
        if (channel !== source) references.set(channel, (references.get(channel) ?? 0) + 1);
      }
    }
    options(select("reference"), [...references.keys()].sort((a, b) => {
      const priority = (value: string) => Number(!/power|tpwr/i.test(value));
      return priority(a) - priority(b) || a.localeCompare(b);
    }).map(channel => [channel, `${channel} — ${references.get(channel)}/${paired} source logs`]));
    syncReferenceRange();
  }

  function syncReferenceRange() {
    const channel = select("reference").value;
    if (!channel || channel === referenceChannel) return;
    if (referenceChannel) {
      const auto = input("reference-auto");
      element("reference-notice").hidden = auto.checked;
      auto.checked = true;
      input("reference-min").value = input("reference-max").value = "";
    }
    referenceChannel = channel;
  }

  function selectedMeasurement(): Measurement | undefined {
    const channel = select("channel").value;
    if (!channel) return;
    if (!input("normalize").checked) return { channel };
    const reference = select("reference").value;
    if (reference) return { channel, reference, mode: select("normalization-mode").value as Mode };
  }

  function currentQuery(): CombinedQuery | string {
    const dateFrom = input("from").value, dateTo = input("to").value;
    const invalidDates = dateIssue(dateFrom, dateTo);
    if (invalidDates) return invalidDates;
    const measurement = selectedMeasurement();
    if (!measurement) return select("channel").value
      ? "Choose a Reference channel or turn off Normalize."
      : "No channels match From and To. Choose dates with recordings.";
    const scope: CombinedQuery = { ...measurement, dateFrom, dateTo, edge: Number(select("grid").value) };
    if (scope.mode === "db_power" && scope.reference) {
      const issue = powerCorrectionIssue(scope.channel, scope.reference);
      if (issue) return issue;
    }
    if (scope.mode === "ratio" && !input("reference-auto").checked) {
      const low = input("reference-min").valueAsNumber, high = input("reference-max").valueAsNumber;
      if (!Number.isFinite(low)) return "Enter a number for Reference min.";
      if (!Number.isFinite(high)) return "Enter a number for Reference max.";
      if (low >= high) return "Reference max must be greater than Reference min.";
      scope.bounds = [low, high];
    }
    return scope;
  }

  function invalidateCombined(refreshChannels = false) {
    if (pending && view === "combined") cancelCombinedQuery();
    work++;
    pending = retryGrid = false;
    // An in-flight height layer still belongs to the displayed result.
    edited = !!result;
    failure = "";
    if (refreshChannels && !dateIssue(input("from").value, input("to").value)) syncCombinedChannels();
    paint();
  }

  function cancelCombinedQuery() {
    if (!combinedRequests.size) return;
    combinedCancellation = combinedCancellation.then(() => siteCancelQuery("combined")).catch(() => {});
  }

  function queryCombined<T>(revision: string, id: number, scope: CombinedQuery) {
    const request = siteCombined<T>(revision, id, scope);
    combinedRequests.add(request);
    const remove = () => combinedRequests.delete(request);
    void request.then(remove, remove);
    return request;
  }

  async function generate(fromGrid = false) {
    const scope = currentQuery();
    if (!site || !snapshot || typeof scope === "string" || busy) {
      invalidateCombined();
      return;
    }
    if (fromGrid && result && result.query.edge !== scope.edge) {
      result = combinedVolume = undefined;
    }
    cancelCombinedQuery();
    const token = ++work;
    heightWork++;
    heightPending = false;
    pending = true;
    retryGrid = fromGrid;
    edited = false;
    failure = heightFailure = "";
    clearPick();
    const { center, id } = site;
    const { revision } = snapshot;
    paint();
    let generated = false;
    try {
      // Ground and 3D share a native query slot. Retire queued IPC before
      // starting the latest grid so an older request cannot cancel it.
      await Promise.allSettled([combinedCancellation, ...combinedRequests]);
      if (token !== work) return;
      const data = await queryCombined<CombinedGround>(revision, id, scope);
      if (token !== work) return;
      const cells = groundCells(data, center);
      const cubes: Cube[] = cells.map(([x, y, value, samples, flights]) => [x, y, 0, value, samples, flights]);
      setRangeSource("combined", combinedRangeSource(scope));
      result = { data, query: scope, cells, cubes };
      combinedVolume = undefined;
      viewportVersion++;
      if (scope.mode === "ratio" && input("reference-auto").checked) {
        input("reference-min").value = Number.isFinite(data.reference_range_min) ? String(data.reference_range_min) : "";
        input("reference-max").value = Number.isFinite(data.reference_range_max) ? String(data.reference_range_max) : "";
      }
      generated = true;
    } catch (error) {
      if (token === work) failure = describeError(error);
    } finally {
      if (token === work) {
        pending = retryGrid = false;
        if (generated) selectHeight();
        else paint();
      }
    }
  }

  async function loadHistory() {
    if (!site || !snapshot || history.dataset || pending) return;
    const token = ++work;
    pending = true;
    paint();
    try {
      const data = await siteHistory<HistoryDataset>(snapshot.revision, site.id);
      if (token !== work) return;
      history.setDataset(data, keepHistoryPin, preserveHistoryDate);
      keepHistoryPin = false;
      preserveHistoryDate = undefined;
    } catch (error) {
      if (token === work) failure = describeError(error);
    } finally {
      if (token === work) {
        pending = false;
        paint();
      }
    }
  }

  function selectHeight() {
    const token = ++heightWork;
    heightFailure = "";
    heightPending = false;
    combinedVolume = historyVolume = undefined;
    if (!site || !snapshot || settings[view].dimension !== "3d") {
      paint();
      return;
    }
    const { id } = site, { revision } = snapshot, height = settings[view].height;
    volumeReused = false;
    const succeed = () => {
      if (token !== heightWork) return;
      heightPending = false;
      paint();
    };
    const fail = (error: unknown) => {
      if (token !== heightWork) return;
      heightFailure = describeError(error);
      succeed();
    };
    if (view === "combined" && result && !pending) {
      const scope = { ...result.query, heightSource: height };
      const key = JSON.stringify(scope);
      let promise = combinedCache.get(key);
      if (promise) volumeReused = true;
      else {
        volumeQueryCount++;
        promise = queryCombined<CombinedVolume>(revision, id, scope);
        remember(combinedCache, key, promise);
        promise.catch(() => { if (combinedCache.get(key) === promise) combinedCache.delete(key); });
      }
      heightPending = true;
      void promise.then(data => {
        if (token === heightWork) combinedVolume = data;
        succeed();
      }, fail);
    } else if (view === "history" && history.prepared && history.selection) {
      const { prepared, selection, model } = history;
      const { channel, cellSize } = selection;
      const ids = [...new Set(prepared.periodGroups.flatMap(group => group.map(record => record.id)))].sort((a, b) => a - b);
      if (!ids.length) return;
      const key = JSON.stringify([ids, channel, cellSize, height]);
      let promise = historyCache.get(key);
      if (promise) volumeReused = true;
      else {
        volumeQueryCount++;
        promise = siteVolume<HistoryVolume>(revision, id, ids, channel, cellSize, height);
        remember(historyCache, key, promise);
        promise.catch(() => { if (historyCache.get(key) === promise) historyCache.delete(key); });
      }
      heightPending = true;
      void promise.then(data => {
        if (token === heightWork && model) historyVolume = model.prepareVolume(selection, prepared, data.logs);
        succeed();
      }, fail).catch(fail);
    }
    paint();
  }

  function colorScale(): DisplayScale {
    // Reception history contains link metrics only. Paired channels and
    // ratios are computed on the original values, even in mixed-unit logs.
    const measured = view === "combined" ? result?.query ?? selectedMeasurement() : undefined;
    if (!measured) return channelScale({ label: "", unit: history.prepared?.unit });
    const { channel, reference, mode } = measured;
    const data = result?.data;
    const magnitude = maxMagnitude([data?.value_min ?? 0, data?.value_max ?? 0]);
    const unit = channelUnit(channel);
    if (!mode) return channelScale({ label: channel, unit }, magnitude);
    if (mode === "difference" && reference && channelUnit(reference) === unit) {
      return differenceScale(channel, reference, unit, magnitude);
    }
    const derived = result && (data?.telemetry_unit || ratioUnit(result.query));
    return channelScale({ label: "", unit: derived });
  }

  function syncPresentation(canGenerate: boolean, scale: DisplayScale) {
    const current = settings[view];
    const isHistory = view === "history";
    const elevated = current.dimension === "3d";
    const prepared = isHistory ? history.prepared : result?.data;
    const canSetRange = isHistory ? !!prepared && !!history.selection?.channel : !!result || !!selectedMeasurement();
    select("display").value = current.dimension;
    select("height").value = current.height;
    input("vertical-scale").checked = current.scale === 5;
    element("height-label").hidden = element("vertical-label").hidden = !elevated;
    input("auto").checked = current.auto;
    for (const field of ["auto", "min", "max"]) input(field).disabled = !canSetRange;
    input("reverse").checked = current.reverse;
    element("range").hidden = current.auto;
    element("range-notice").hidden = !current.rangeRestored;
    if (current.auto) element("range-error").hidden = true;
    query<HTMLFieldSetElement>("presentation").disabled = !site;
    select("display").disabled = !prepared;
    input("imagery-opacity").disabled = select("basemap").value !== "imagery";
    element("imagery-value").textContent = `${input("imagery-opacity").value}%`;
    element("opacity-value").textContent = `${input("opacity").value}%`;
    const unit = scale.unit ? ` (${scale.unit})` : "";
    element("min-label").textContent = "Min" + unit;
    element("max-label").textContent = "Max" + unit;
    if (document.activeElement !== input("min")) input("min").value = scale.format(current.range[0]);
    if (document.activeElement !== input("max")) input("max").value = scale.format(current.range[1]);
    const normalize = input("normalize").checked;
    element("normalization").hidden = !normalize;
    element("ratio").hidden = select("normalization-mode").value !== "ratio";
    element("reference-bounds").hidden = input("reference-auto").checked;
    const hasReference = !!select("reference").value;
    for (const field of ["reference-auto", "reference-min", "reference-max"]) input(field).disabled = !hasReference;
    const generating = pending && !isHistory;
    button("generate").textContent = generating ? "Cancel generation" : "Generate heatmap";
    button("generate").disabled = !generating && (!canGenerate || busy);
    select("grid").disabled = busy;
    button("refresh").textContent = busy ? "Cancel scan" : snapshot ? "Refresh site index" : "Open library";
    button("fit").hidden = !site || !map;
    button("save").disabled = saving;
    syncRecordingAction();
  }

  function paint() {
    const current = settings[view];
    const isHistory = view === "history";
    const prepared = history.prepared;
    const data = result?.data;
    const combinedQuery = !isHistory && site ? currentQuery() : undefined;
    const validation = typeof combinedQuery === "string" ? combinedQuery : "";
    const elevated = current.dimension === "3d";
    const channel = isHistory ? history.selection?.channel : result?.query.channel;
    const scale = colorScale();
    const edge = (isHistory ? history.selection?.cellSize : data?.cell_size_m) ?? 5;
    if (current.auto) current.range = (isHistory ? prepared?.range : data?.auto_color_range) ?? [0, 1];
    const reverse = isHistory && prepared?.loss ? !current.reverse : current.reverse;
    const color = colorFor(current.range, reverse, isHistory);
    const opacity = input("opacity").valueAsNumber / 100;
    const period = history.frameIndex;
    displayedCoverage = elevated
      ? isHistory ? historyVolume?.coverageAt(period) : combinedVolume?.coverage
      : undefined;
    const cubeCount = elevated ? isHistory ? historyVolume?.frameAt(period).size : combinedVolume?.cubes.length : undefined;

    element("combined").hidden = isHistory;
    element("history").hidden = !isHistory;
    element("normalization-settings").hidden = isHistory;
    button("heatmap-view").setAttribute("aria-pressed", String(!isHistory));
    button("history-view").setAttribute("aria-pressed", String(isHistory));
    element("timeline").hidden = !isHistory || !prepared;
    query<HTMLFieldSetElement>(isHistory ? "history" : "combined").disabled = !site;
    query<HTMLFieldSetElement>("normalization-fields").disabled = !site;
    element("legend").hidden = !channel;
    const visible = updateVisibility(current.range, value => reading(scale, value));
    element("ramp").style.background = `linear-gradient(90deg, ${color(current.range[0])}, ${color((current.range[0] + current.range[1]) / 2)}, ${color(current.range[1])})`;
    element("title").textContent = site ? siteName(site) : isHistory ? "Reception history" : "Heatmap";
    const recordingCount = elevated ? displayedCoverage?.[current.height].recordings : data?.logs_used;
    const recordings = !isHistory && recordingCount !== undefined && data
      ? recordingCount === data.logs_considered ? quantity(recordingCount, "recording")
        : `${format(recordingCount)} of ${quantity(data.logs_considered, "recording")}`
      : "";
    element("result").textContent = [channel && scale.label(channel), recordings].filter(Boolean).join(" · ");
    const mode = !isHistory && result?.query.mode;
    element("result-normalization").hidden = !mode;
    element("result-normalization").textContent = mode ? `${normalizationNames[mode]} · ${resultLabel(scale)}` : "";
    const status = [
      isHistory ? historyStatus() : combinedStatus(validation),
      displayedCoverage ? `${coverageText(displayedCoverage, "gps")} · ${coverageText(displayedCoverage, "altitude")}` : "",
    ].filter(Boolean).join(" · ");
    if (element("status").textContent !== status) element("status").textContent = status;
    const working = busy ? "Indexing flying sites…"
      : pending ? isHistory ? "Preparing reception history…" : "Generating heatmap…"
      : heightPending ? `Loading ${heightLabels[current.height]}…` : "";
    const message = working || failure || heightFailure || (site
      ? isHistory && prepared && !prepared.periods.length ? "No paired reception readings match this selection."
      : !isHistory && !result && !validation ? "Choose a channel and generate a heatmap."
      : !isHistory && data?.status === "empty" ? data.message || "No samples match this selection."
      : elevated && !cubeCount ? `No paired readings with ${heightLabels[current.height]} in this selection.` : ""
      : snapshot ? "No flying sites were found in this library." : "Open a library to find flying sites.");
    notice.hidden = !message;
    if (noticeMessage.textContent !== message) noticeMessage.textContent = message;
    progress.hidden = !working;
    mapHost.setAttribute("aria-busy", String(Boolean(working)));
    ensureMap();
    syncPresentation(typeof combinedQuery === "object", scale);
    mapHost.hidden = !site || !map;
    if (!active || !site || !map) return;

    const origin: LngLat = isHistory
      ? [site.origin[1], site.origin[0]]
      : combinedVolume?.origin ?? [site.center[1], site.center[0]];
    const layers = isHistory
      ? elevated && !historyVolume ? [] : history.layers(opacity, historyVolume)
      : [{ cubes: (elevated ? combinedVolume?.cubes : result?.cubes) ?? [], opacity }];
    if (visible) {
      for (const layer of layers) layer.cubes = layer.cubes.filter(visible);
      if (picked && !visible(picked)) clearPick();
    }
    // Fit observed bounds once. Pending/empty displays retain the pilot's existing camera.
    const viewKey = `${site.id}:${view}:${isHistory ? Number(!!history.dataset) : viewportVersion}:${current.dimension}`;
    map.setBasemap(select("basemap").value as Basemap, input("imagery-opacity").valueAsNumber / 100);
    map.setViewport(viewKey, origin, isHistory
      ? { kind: "history", bounds: history.dataset?.siteBounds ?? defaultBounds }
      : { kind: "combined", result: result?.data }, current.dimension);
    map.render({
      origin, cellSize: edge, ground: !elevated, zScale: current.scale, layers, color,
      decay: isHistory ? history.decay : undefined,
      pin: isHistory && !picked ? history.selectedPin()
        : picked ? { x: picked[0], y: picked[1], z: elevated ? picked[2] : undefined } : null,
      colorKey: `${view}:${current.range.join(",")}:${reverse}`,
      sourceLabel: heightLabels[current.height],
      describe: cube => describe(cube, edge, elevated, scale),
      onPick: cube => {
        picked = cube;
        if (isHistory) history.pinCell(cube);
        else paint();
      },
      onError: message => {
        if (elevated) {
          current.dimension = "2d";
          selectHeight();
          heightFailure = `3D display unavailable. ${message}`;
          paint();
        } else {
          onError(`Site map unavailable. ${message}`);
        }
      },
    });
    paintInspection(edge, elevated, scale);
  }

  function combinedStatus(validation: string) {
    if (pending) return "";
    if (validation || edited) {
      const hasCells = settings.combined.dimension === "3d" ? combinedVolume?.cubes.length : result?.cells.length;
      const previous = hasCells ? "Showing the heatmap from the last valid run." : "";
      const message = validation || (busy ? "" : "Filters changed. Generate heatmap to apply them.");
      return [message, previous].filter(Boolean).join(" ");
    }
    if (!result) return "";
    const { data, cells } = result;
    return [
      settings.combined.dimension === "3d"
        ? combinedVolume && quantity(combinedVolume.cubes.length, `${mapDistance(data.cell_size_m)} cube`)
        : quantity(cells.length, `${mapDistance(data.cell_size_m)} cell`),
      data.missing_channel_count ? `${format(data.missing_channel_count)} missing channel` : "",
      data.missing_reference_count ? `${format(data.missing_reference_count)} missing reference` : "",
      data.invalid_reference_sample_count ? `${quantity(data.invalid_reference_sample_count, "invalid reference sample")}` : "",
      data.clamped_reference_sample_count ? `${quantity(data.clamped_reference_sample_count, "clamped reference sample")}` : "",
      data.off_site_sample_count ? `${quantity(data.off_site_sample_count, "off-site GPS sample")} excluded` : "",
      data.date_inferred_count ? quantity(data.date_inferred_count, "inferred date") : "",
      data.error_count ? quantity(data.error_count, "read error") : "",
    ].filter(Boolean).join(" · ");
  }

  function historyStatus() {
    if (!history.prepared) return "";
    const count = history.prepared.recordingCounts[history.frameIndex] ?? 0;
    const skipped = Object.entries(history.dataset?.counts ?? {})
      .filter(([key, value]) => key !== "included" && value).map(([key, value]) => `${value} ${key.replaceAll("_", " ")}`);
    return [`${quantity(count, "recording")} with paired reception`, skipped.length ? `Skipped ${skipped.join(", ")}` : ""].filter(Boolean).join(" · ");
  }

  function resultLabel(scale: DisplayScale) {
    if (!result) return "";
    const { channel, mode, reference } = result.query;
    if (mode === "difference" && reference) return `${scale.label(channel)} − ${scale.label(reference)}`;
    return mode ? result.data.telemetry_label : scale.label(channel);
  }

  function describe(cube: Cube, edge: Grid, elevated: boolean, scale: DisplayScale) {
    if (view === "history") return history.describe(cube, elevated);
    const [x, y, z, value, samples, recordings] = cube;
    const lines = [
      resultLabel(scale), offsetText({ x, y }, edge),
      elevated ? `Height ${heightBand(z, edge)}` : `${mapDistance(edge)} cell`,
      reading(scale, value), `${quantity(samples, "sample")} · ${quantity(recordings, "recording")}`,
    ];
    return lines.filter(Boolean).join("\n");
  }

  function paintInspection(edge: Grid, elevated: boolean, scale: DisplayScale) {
    if (view === "history") {
      const pin = history.selectedPin();
      const revisit = history.revisit();
      if (pin && revisit && !Array.isArray(revisit)) {
        const from = revisit.carried ? "Carried" : "Measured";
        const lines = [`Pinned cell · ${offsetText(pin, edge)}`, `${from} ${reading(scale, revisit.value)}`,
          `Last measured ${revisit.lastSeen}`];
        const bands = elevated ? history.revisit(historyVolume) : undefined;
        if (Array.isArray(bands)) {
          for (const { z, value, lastSeen } of bands) if (z !== undefined) {
            lines.push(`${heightBand(z, edge, "–")} · ${reading(scale, value)} · ${lastSeen}`);
          }
        }
        element("inspected").textContent = lines.join("\n");
        element("inspection").hidden = false;
      } else {
        element("inspection").hidden = true;
      }
      return;
    }
    if (!picked) return;
    element("inspected").textContent = describe(picked, edge, elevated, scale);
    element("inspection").hidden = false;
  }

  select("select").onchange = () => setSite();
  button("recording-site").onclick = () => {
    if (recordingSiteId === null || busy || site?.id === recordingSiteId) return;
    const picker = select("select");
    picker.value = String(recordingSiteId);
    setSite();
    picker.focus();
  };
  function switchView(next: SiteView) {
    if (next === view) return;
    if (pending && view === "combined") cancelCombinedQuery();
    pending = false;
    work++;
    view = next;
    failure = "";
    history.stopPlayback();
    clearPick();
    if (view === "combined" && retryGrid && !busy) void generate(true);
    else {
      selectHeight();
      if (view === "history") void loadHistory();
    }
  }
  button("heatmap-view").onclick = () => switchView("combined");
  button("history-view").onclick = () => switchView("history");
  input("from").oninput = input("to").oninput = () => invalidateCombined(true);
  select("channel").onchange = () => invalidateCombined(true);
  select("grid").onchange = () => void generate(true);
  select("reference").onchange = () => { syncReferenceRange(); invalidateCombined(); };
  input("reference-auto").onchange = () => { element("reference-notice").hidden = true; invalidateCombined(); };
  input("reference-min").oninput = input("reference-max").oninput = () => invalidateCombined();
  for (const field of ["normalize", "normalization-mode"]) {
    element(field).onchange = () => invalidateCombined();
  }
  button("generate").onclick = () => {
    if (pending && view === "combined") invalidateCombined();
    else void generate();
  };
  button("refresh").onclick = () => onRefresh();
  button("fit").onclick = () => map?.fit();
  button("dismiss").onclick = () => {
    clearPick();
    if (view === "history") history.clearPin();
  };
  query("save").closest("form")!.onsubmit = async event => {
    event.preventDefault();
    if (!snapshot || !site || saving) return;
    saving = true;
    const index = snapshot, target = site, label = name.value.trim(), details = notes.value;
    button("save").disabled = true;
    try {
      await siteSave(index.revision, target.id, label, details);
      if (snapshot === index) {
        target.name = label;
        target.notes = details;
        syncSiteOptions();
        if (site === target) {
          element("save-status").textContent = "Saved";
          paint();
        }
      }
    } catch (error) {
      onError(describeError(error));
    } finally {
      saving = false;
      button("save").disabled = false;
    }
  };
  select("display").onchange = () => {
    settings[view].dimension = select("display").value as Dimension;
    clearPick();
    selectHeight();
  };
  select("height").onchange = () => {
    settings[view].height = select("height").value as HeightSource;
    clearPick();
    selectHeight();
  };
  input("vertical-scale").onchange = () => {
    settings[view].scale = input("vertical-scale").checked ? 5 : 1;
    clearPick();
    paint();
  };
  select("basemap").onchange = () => paint();
  input("opacity").oninput = input("imagery-opacity").oninput = () => paint();
  input("auto").onchange = () => {
    settings[view].auto = input("auto").checked;
    settings[view].rangeRestored = false;
    if (!settings[view].auto) setManualRange();
    element("range-error").hidden = true;
    paint();
  };
  input("reverse").onchange = () => { settings[view].reverse = input("reverse").checked; paint(); };
  input("min").oninput = input("max").oninput = () => {
    const low = input("min").valueAsNumber, high = input("max").valueAsNumber;
    const valid = Number.isFinite(low) && Number.isFinite(high) && low < high;
    element("range-error").hidden = valid;
    if (valid) {
      const scale = colorScale();
      const source = (value: number, previous: number) =>
        value === Number(scale.format(previous)) ? previous : scale.invert(value);
      const [min, max] = settings[view].range;
      setManualRange([source(low, min), source(high, max)]);
      paint();
    }
  };

  if (diagnosticsEnabled) Object.defineProperty(window, "__rustySitesQa", { value: Object.freeze({
    getState: () => {
      const current = settings[view], mapState = map?.diagnostics();
      const isHistory = view === "history";
      const period = history.frameIndex;
      const edge = (isHistory ? history.selection?.cellSize : result?.data.cell_size_m) ?? 5;
      const base = (picked?.[2] ?? 0) * edge, top = base + edge;
      const cells = isHistory ? [...(history.prepared?.frameAt(period).values() ?? [])]
        .map(({ x, y, value, samples, logs }) => [x, y, value, samples, logs]) : result?.cells;
      const cubes = current.dimension === "3d" ? isHistory ? [...(historyVolume?.frameAt(period).values() ?? [])]
        .map(({ x, y, z, value, samples, logs, lastSeen }) => [x, y, z, value, samples, logs, lastSeen])
        : combinedVolume?.cubes : undefined;
      return structuredClone({
        ...mapState,
        ready: Boolean(active && mapState?.ready && !pending && !heightPending),
        view, displayMode: current.dimension, heightSource: current.height, verticalScale: current.scale,
        basemap: select("basemap").value, imageryOpacity: input("imagery-opacity").valueAsNumber / 100,
        cells: cells ?? [], cubes: cubes ?? [], coverage: displayedCoverage ?? null,
        volumeQueryCount, volumeReused,
        pickedCube: current.dimension === "3d" ? picked ?? null : null,
        pickedBand: picked && current.dimension === "3d"
          ? { base, top, renderedBase: base * current.scale, renderedTop: top * current.scale } : null,
        position: history.position, periods: history.periods, periodLabel: history.periodLabel,
        pin: history.selectedPin(), revisit: history.revisit(), trend: history.trend,
      });
    },
    cubePoint: (x: number, y: number, z: number) => map?.cellPoint(x, y, z),
    groundPoint: (x: number, y: number) => map?.cellPoint(x, y),
  }) });
  new ResizeObserver(() => { if (active) map?.resize(); }).observe(layout);
  paint();
  return {
    refreshUnits() {
      controls.refreshUnits();
      map?.refreshScale();
      history.refreshUnits();
      paint();
    },
    setIndex(index: SiteSnapshot) {
      const previous = snapshot;
      snapshot = index;
      syncSiteOptions();
      resolveRecordingSite();
      element("scan").textContent = [
        quantity(index.sites.length, "site"), `${format(index.scanned)} scanned`, `${format(index.cached)} cached`,
        index.removed ? `${format(index.removed)} removed` : "",
        ...Object.entries(index.statusCounts).filter(([state, count]) => state !== "ok" && count)
          .map(([state, count]) => `${format(count)} ${state.replaceAll("_", " ")}`),
      ].filter(Boolean).join(" · ");
      if (previous?.revision !== index.revision) setSite(!!previous);
      else paint();
    },
    setRecording(path: string | undefined) {
      if (recordingPath === path) return;
      recordingPath = path;
      resolveRecordingSite();
    },
    setBusy(value: boolean) {
      busy = value;
      if (!busy && view === "combined" && retryGrid && !pending) void generate(true);
      else paint();
    },
    setRefresh(callback: () => void) { onRefresh = callback; },
    activate() {
      active = true;
      if (view === "history") void loadHistory();
      paint();
      requestAnimationFrame(() => map?.resize());
    },
    deactivate() {
      active = false;
      history.stopPlayback();
    },
  };
}
