import type { Statistic } from "./api";
import { axisTicks, headerUnit } from "../display-units.js";
import { logbookState, reading, statistics, status, type Flight, type Sensor } from "./workspace-model.js";

export const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export const headings = { min: "Minimum", max: "Maximum", average: "Average" };
const number = (f: Flight) => f.number === null ? logbookState(f) : "#" + f.number;
const format = (v: number) => String(+v.toPrecision(6));
const display = (sensor: Sensor, raw: number) =>
  sensor.scale.changed ? sensor.scale.format(raw) : format(raw);
const pretty = (sensor: Sensor, raw: number) => esc((display(sensor, raw) + " " + sensor.scale.unit).trim());
export const name = (s: Sensor) => esc(s.label + (s.unit && headerUnit(s.label) !== s.unit ? " · " + s.unit : "") +
  (s.scale.changed && s.scale.unit !== s.unit ? " → " + s.scale.unit : ""));
const mean = (values: number[]) => values.reduce((a, b) => a + b / values.length, 0);
export function duration(seconds: number) {
  const n = Math.round(seconds);
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(v => String(v).padStart(2, "0")).join(":");
}

export type Row = Flight & { id: number; value: number | null };
type Valid = Row & { value: number };

function open(f: Row, text: string, extra = "") {
  return `<button data-history-open="${f.id}" ${extra}>${text}</button>`;
}

export function historyTable(rows: Row[], sensor: Sensor | undefined, stat: Statistic, pairs: Set<string>) {
  return `<div class="fh-scroll"><table>
    <thead><tr><th><span class="visually-hidden">Compare</span></th><th>Flight</th><th>Date &amp; time</th><th>Duration</th>
      ${statistics.map(s => `<th class="fh-right ${stat === s ? "fh-teal" : ""}">${headings[s]} ${esc(sensor?.scale.unit ?? "")}</th>`).join("")}
      <th>Notes &amp; flags</th><th></th></tr></thead>
    <tbody>${rows.map(f => {
      const selected = pairs.has(f.key);
      return `<tr data-history-row="${f.id}" data-history-state="${logbookState(f)}"><td><input type="checkbox" data-history-pair="${f.id}"
        aria-label="Compare ${esc(f.displayStart)}" ${selected ? "checked" : ""}
        ${!f.source || !selected && pairs.size >= 2 ? "disabled" : ""}></td>
        <td>${number(f)}${f.number === null ? "" : " · Saved"}</td>
        <td>${esc(f.displayStart)}</td><td>${esc(f.duration)}</td>
        ${statistics.map(s => {
          const value = reading(f, sensor, s);
          return `<td class="fh-right">${value === null || !sensor ? "—" :
            open(f, display(sensor, value), `data-history-sample="${s}" class="${stat === s ? "fh-teal" : ""}"`)}</td>`;
        }).join("")}
        <td class="fh-notes">${[status(f) && `<span class="fh-gold">${esc(status(f))}</span>`,
          f.event && `<mark>${esc(f.event)}</mark>`, esc(f.notes)].filter(Boolean).join(" ")}</td>
        <td>${open(f, "Open", 'class="fh-teal"')}</td></tr>`;
    }).join("")}</tbody></table></div>`;
}

export function plot(rows: Row[], sensor: Sensor | undefined, stat: Statistic, tall: boolean, split: string) {
  const valid = rows.filter((f): f is Valid => f.value !== null);
  const coverage = `<span data-history-coverage>${valid.length} of ${rows.length} flights with data</span>`;
  if (!sensor || !valid.length) return `<div class="fh-card">${coverage}<p>No usable readings for this selection. Check the backup or choose another sensor.</p></div>`;
  const ranked = [...valid].sort((a, b) => stat === "max" ? b.value - a.value : a.value - b.value);
  const best = ranked[0], ties = valid.filter(f => f.value === best.value).length;
  const title = stat === "max" ? "Highest" : stat === "min" ? "Lowest" : "Lowest average";
  const low = Math.min(best.value, ranked.at(-1)!.value);
  const span = Math.abs(best.value - ranked.at(-1)!.value);
  // Use the complete chronological index so gaps remain visible and lines break at missing flights.
  const dots = rows.map((f, i) => {
    const x = rows.length === 1 ? 50 : 100 * i / (rows.length - 1);
    const y = f.value === null || !span ? 50 : 100 - (f.value - low) / span * 100;
    return { f, x, y };
  });
  const grid = span ? [0, 25, 50, 75, 100] : [50];
  const ticks = axisTicks(sensor.scale, grid.map(y => low + span * (1 - y / 100)), 6);
  const chart = `<section class="fh-card fh-chart">
    <div><div class="fh-bar"><h3>${headings[stat]} ${name(sensor)} · In flight</h3>${coverage}</div>
      <div class="fh-graph ${tall ? "fh-tall" : ""}">
      ${grid.map((y, i) =>
        `<div class="fh-grid" style="top:${y}%"><span>${ticks[i]}</span></div>`).join("")}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path vector-effect="non-scaling-stroke" d="${dots.map(({ f, x, y }, i) =>
          f.value === null ? "" : (i && dots[i - 1].f.value !== null ? "L" : "M") + x + " " + y).join("")}"/>
      </svg>
      ${dots.map(({ f, x, y }) => {
        const marker = f.event ? `<span class="fh-marker" style="left:${x}%" title="${esc(f.event)}"></span>` : "";
        const text = esc(number(f) + " · " + f.displayStart + " · ") + (f.value === null ? "No data" : pretty(sensor, f.value)) +
          (f.event ? " · " + esc(f.event) : "");
        return marker + `<button class="fh-dot ${logbookState(f) === "Preview" ? "fh-preview" : ""} ${f === best ? "fh-best" : ""} ${f.value === null ? "fh-gap" : ""}"
          style="left:${x}%;top:${f.value === null ? 106 : y}%" data-history-open="${f.id}" aria-label="${text}" title="${text}"></button>`;
      }).join("")}</div>
      <div class="fh-bar fh-axis"><span>${esc(rows[0].date)}</span>${rows.length > 1 ? esc(rows.at(-1)!.date) : ""}</div>
      <div class="fh-bar"><span><b class="fh-teal">●</b> Saved / In app
        ${rows.some(f => logbookState(f) === "Preview") ? '<b class="fh-gold">●</b> Preview' : ""}
        ${rows.some(f => f.event) ? "<mark>│ Event</mark>" : ""} ${rows.length > valid.length ? "○ Missing" : ""}</span>
        Select a flight to inspect</div></div>
    <aside><strong>${title}${ties > 1 ? " · " + ties + " tied" : ""}</strong>
      <b class="fh-teal">${pretty(sensor, best.value)}</b><strong>${number(best)} · ${esc(best.displayStart)}</strong>
      <span>${esc(best.duration)} duration</span>${open(best, "Inspect flight")}</aside></section>`;
  if (!tall) return chart;
  const pivot = split || valid[Math.floor(valid.length / 2)].date;
  function summary(label: string, flights: Valid[]) {
    return `<div>${label} · ${flights.length} flights<b>${flights.length ? pretty(sensor!, mean(flights.map(f => f.value))) : "—"}</b></div>`;
  }
  return chart + `<div class="fh-two"><section class="fh-card" data-history-periods><h3>Compare periods</h3>
    <label>Change date <input type="date" data-history-cut value="${esc(pivot)}"></label>
    <div class="fh-bar">${summary("Before", valid.filter(f => f.date < pivot))}
      ${summary("On and after", valid.filter(f => f.date >= pivot))}</div>
    <p>Mean of flight ${headings[stat].toLowerCase()} values · Equal weight per flight</p>
    ${rows.filter(f => f.event).map(f => `<button data-history-pivot="${esc(f.date)}">${esc(f.date + " · " + f.event)}</button>`).join("")}</section>
    <section class="fh-card"><h3>${title} flights</h3>${ranked.slice(0, 5).map(f => `<div class="fh-bar">
      ${open(f, esc(number(f) + " · " + f.displayStart))}<strong>${pretty(sensor, f.value)}</strong></div>`).join("")}</section></div>`;
}

export function records(rows: Row[], sensors: Sensor[], total: number) {
  const longest = rows.reduce((a, b) => a.seconds >= b.seconds ? a : b);
  return `<div class="fh-card fh-bar"><div>Flights<b>${rows.length}</b></div><div>Time airborne<b>${duration(total)}</b></div>
    <div>Average duration<b>${duration(total / rows.length)}</b></div>
    <div>Longest flight<b>${open(longest, esc(longest.duration))}</b></div></div>
    <section class="fh-card" data-history-statistics><div class="fh-bar"><h3>Records across matching flights</h3>
    <input type="search" data-history-find placeholder="Find sensor" aria-label="Filter sensors"></div>
    <div class="fh-scroll"><table><thead><tr><th>Measurement</th><th>Coverage</th><th>Lowest reading</th>
      <th>Highest reading</th><th>Mean of flight averages</th></tr></thead><tbody>
    ${sensors.map((s, i) => {
      const available = rows.filter(f => f.readings.has(s.key));
      const averages = available.map(f => reading(f, s, "average")).filter(v => v !== null);
      const extrema = (stat: "min" | "max") => {
        let record: Row | undefined, best = stat === "min" ? Infinity : -Infinity;
        for (const f of available) {
          const value = reading(f, s, stat);
          if (value !== null && (stat === "min" ? value < best : value > best)) {
            record = f;
            best = value;
          }
        }
        return record ? open(record, pretty(s, best) + " · " + number(record),
          `data-history-record="${i}" data-history-sample="${stat}"`) : "—";
      };
      return `<tr><td><button data-history-metric="${i}" class="fh-teal">${name(s)}</button></td>
        <td>${available.length}/${rows.length}</td><td>${extrema("min")}</td><td>${extrema("max")}</td>
        <td>${averages.length ? pretty(s, mean(averages)) : "—"}</td></tr>`;
    }).join("")}</tbody></table></div></section>`;
}
