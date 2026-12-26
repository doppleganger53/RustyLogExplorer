import { esc } from "../flight-history/workspace-views";
import { icon, required } from "../ui";
import type { Series } from "./api";
import { formatDelta, formatReading } from "./chart-model";
import {
  browseAircraft, emptyMessage, flagged, inboxRows, learningProgress, metricLabel, sparkline,
  statusLabel, statusOrder, tabs, type Filters,
} from "./list-model";

function sensor(s: Series) {
  return esc(s.label);
}

function row(s: Series, selected: string | null, repeat: number) {
  const progress = s.status === "learning" ? learningProgress(s, repeat) : formatDelta(s, s.change);
  const mark = s.unread ? '<span class="trend-unread"><span class="visually-hidden">Unread</span></span>' :
    flagged(s) ? '<span aria-label="Reviewed" title="Reviewed">✓</span>' : "<span></span>";
  return `<button class="trend-row" data-series="${esc(s.id)}" aria-pressed="${selected === s.id}"
      data-trend-focus="row-${esc(s.id)}">
    ${mark}<span><span class="visually-hidden">${esc(s.aircraft)} · </span>${sensor(s)}</span>
    <svg aria-hidden="true" viewBox="0 0 100 28" preserveAspectRatio="none">
      <path d="${sparkline(s.points.slice(-40))}" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
    </svg>
    <strong>${esc(progress)}</strong></button>`;
}

export function flagTable(series: Series[]) {
  const flags = series.filter(flagged);
  if (!flags.length) return "<p>No active or recovered flags across the fleet.</p>";
  return `<p>Across the fleet, including reviewed changes. Choose a sensor to inspect it.</p>
    <table><thead><tr><th>Aircraft</th><th>Sensor</th><th>Status</th><th>Review</th>
    <th>Fixed</th><th>Recent</th><th>Change</th><th>Hits</th></tr></thead>
    <tbody>${flags.map(s => `<tr><td>${esc(s.aircraft)}</td>
    <td><button class="open-button" data-series="${esc(s.id)}" data-trend-focus="flag-${esc(s.id)}">${sensor(s)}</button></td>
    <td>${statusLabel(s.status)}</td><td>${s.unread ? "Unread" : "Reviewed"}</td>
    <td>${esc(formatReading(s, s.fixed))}</td><td>${esc(formatReading(s, s.current))}</td>
    <td>${esc(formatDelta(s, s.change))}</td><td>${s.hits}/${s.recent.length}</td></tr>`).join("")}
    </tbody></table>`;
}

export const browseButton = '<button class="trend-browse open-button" data-browse>Browse sensors</button>';

function aircraftGroup(name: string, sensors: Series[], open: boolean, collapsed: Set<string>,
  selected: string | null, repeat: number) {
  const unread = sensors.filter(s => s.unread).length;
  const counts: string[] = [];
  const sections = statusOrder.map(state => {
    const group = sensors.filter(s => s.status === state);
    if (!group.length) return "";
    counts.push(`<span data-state="${state}">${statusLabel(state)} ${group.length}</span>`);
    if (!open) return "";
    const key = esc(state + "-" + name);
    const closed = collapsed.has(state + "-" + name);
    return `<section class="trend-group" data-state="${state}">
      <button class="trend-fold" data-state="${state}" data-fold="${key}" data-trend-focus="fold-${key}" aria-expanded="${!closed}">
        ${icon("chevronRight")}${statusLabel(state)} <b>${group.length}</b></button>
      ${closed ? "" : group.map(s => row(s, selected, repeat)).join("")}</section>`;
  }).join("");
  return `<section class="trend-aircraft">
    <button class="trend-fold" data-aircraft-fold="${esc(name)}" data-trend-focus="aircraft-${esc(name)}"
      aria-expanded="${open}" data-selected="${sensors.some(s => s.id === selected)}">
      ${icon("chevronRight")}<span>${esc(name)}</span>
      ${unread ? `<b>${unread} unread</b>` : ""}
      <span class="trend-breakdown">${counts.join("")}</span>
    </button>${sections}</section>`;
}

export function mountQueue(host: HTMLElement, update: () => void, select: (id: string) => void) {
  host.innerHTML = `<div class="trend-tabs" role="group" aria-label="Trend filters">
    ${tabs.map(tab => `<button data-tab="${tab}"></button>`).join("")}</div>
    <div class="trend-filters">
      <input type="search" placeholder="Aircraft or sensor" aria-label="Find an aircraft or sensor">
      <select data-aircraft aria-label="Filter by aircraft"></select>
      <select data-metric aria-label="Filter by metric"></select>
    </div><p class="trend-count" role="status"></p><div class="trend-groups"></div>`;
  const aircraft = required<HTMLSelectElement>(host, "[data-aircraft]");
  const metric = required<HTMLSelectElement>(host, "[data-metric]");
  const search = required<HTMLInputElement>(host, "input");
  const groupsHost = required<HTMLElement>(host, ".trend-groups");
  const expanded = new Set<string>();
  const collapsed = new Set<string>();
  let tab: Filters["tab"] = "Changes";
  function reset(next: Filters["tab"]) {
    tab = next;
    search.value = aircraft.value = metric.value = "";
    expanded.clear();
    collapsed.clear();
    groupsHost.scrollTop = 0;
  }
  function browse(series: Series[]) {
    tab = "All";
    search.value = metric.value = "";
    aircraft.value = browseAircraft(series, aircraft.value);
    if (aircraft.value) expanded.add(aircraft.value);
    groupsHost.scrollTop = 0;
  }
  function filters(): Filters {
    return { tab, aircraft: aircraft.value, metric: metric.value, query: search.value };
  }
  function changed() {
    groupsHost.scrollTop = 0;
    update();
  }
  search.oninput = aircraft.onchange = metric.onchange = changed;
  for (const key of tabs) {
    required<HTMLButtonElement>(host, `[data-tab="${key}"]`).onclick = () => { tab = key; changed(); };
  }
  groupsHost.onclick = event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    const { aircraftFold, fold, series } = button.dataset;
    if (aircraftFold !== undefined) {
      if (!expanded.delete(aircraftFold)) expanded.add(aircraftFold);
      update();
    } else if (fold) {
      if (!collapsed.delete(fold)) collapsed.add(fold);
      update();
    } else if (series) select(series);
  };

  // Keep a temporarily absent filter value when background analysis replaces the fleet.
  function options(field: HTMLSelectElement, title: string, entries: Map<string, string>) {
    const value = field.value;
    if (value && !entries.has(value)) entries.set(value, field.selectedOptions[0].text);
    const html = `<option value="">${title}</option>` + [...entries].map(([key, label]) =>
      `<option value="${esc(key)}">${esc(label)}</option>`).join("");
    if (field.innerHTML !== html) {
      field.innerHTML = html;
      field.value = value;
    }
  }
  function refresh(names: string[], series: Series[]) {
    options(aircraft, "All aircraft", new Map(names.map(name => [name, name])));
    options(metric, "All metrics", new Map(series.map(s => [s.metric, metricLabel(s.metric)])));
  }
  function render(series: Series[], selected: string | null, repeat: number) {
    const { groups, rows, byAircraft } = inboxRows(series, filters());
    for (const key of tabs) {
      const button = required<HTMLButtonElement>(host, `[data-tab="${key}"]`);
      button.textContent = key + " " + groups[key].length;
      button.setAttribute("aria-pressed", String(key === tab));
    }
    required(host, ".trend-count").textContent =
      `${byAircraft.size} aircraft · ${rows.length} of ${series.length} fleet sensor${series.length === 1 ? "" : "s"}`;
    const scroll = groupsHost.scrollTop;
    groupsHost.innerHTML = [...byAircraft].map(([name, sensors]) =>
      aircraftGroup(name, sensors, expanded.has(name), collapsed, selected, repeat)
    ).join("") || `<div class="trend-empty">${esc(emptyMessage(series, filters()))}${series.length ? browseButton : ""}</div>`;
    groupsHost.scrollTop = scroll;
    return rows;
  }
  function expand(s: Series) {
    expanded.add(s.aircraft);
    collapsed.delete(s.status + "-" + s.aircraft);
  }
  function focusInView() {
    const focused = document.activeElement;
    if (!focused || !groupsHost.contains(focused)) return false;
    const bounds = groupsHost.getBoundingClientRect();
    const item = focused.getBoundingClientRect();
    return item.bottom > bounds.top && item.top < bounds.bottom;
  }
  return { reset, browse, render, refresh, filters, expand, focusInView };
}
