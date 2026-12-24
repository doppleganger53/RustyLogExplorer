import { historyApi } from "../flight-history/api";
import { openInspector } from "../flight-history/inspector";
import { esc } from "../flight-history/workspace-views";
import { describeError, required } from "../ui";
import type { EvidenceContext, Point, Series, TrendFlight } from "./api";
import { flightLabel, formatReading, sourceFor } from "./chart-model";

export async function inspect(ctx: EvidenceContext, point: Point, flight: TrendFlight,
  button: HTMLButtonElement, warning: HTMLElement) {
  const { snapshot, series } = ctx;
  const stale = "This reading has changed. Reopen Flight readings to inspect the latest data.";
  const panel = button.closest("[data-evidence]");
  warning.textContent = "Finding source…";
  button.disabled = true;
  try {
    const history = await historyApi.load(snapshot.root, snapshot.output, series.aircraft);
    if (!button.isConnected) {
      // A passive update may have replaced the panel while the source loaded.
      const replacement = panel?.querySelector<HTMLButtonElement>("[data-trend-inspect]");
      if (!replacement || !ctx.isCurrent() || !replacement.getClientRects().length) return;
      button = replacement;
      warning = required<HTMLElement>(panel!, "[role=alert]");
    }
    const source = sourceFor(series, flight, point, history.sources);
    if (!ctx.isCurrent() || !source) throw new Error(stale);
    warning.textContent = "";
    button.disabled = false;
    button.focus({ preventScroll: true });
    openInspector({
      root: snapshot.root, sensor: series, statistic: series.peak ? "max" : "min",
      flight: { ...flight, key: flight.id, notes: "", event: "", sources: [source], source },
      isCurrent: ctx.isCurrent,
      close() { if (button.isConnected) button.focus({ preventScroll: true }); },
    });
  } catch (error) {
    warning.textContent = describeError(error);
  } finally {
    button.disabled = false;
  }
}

export function canMark(series: Series, point: Point) {
  const last = series.markers.at(-1);
  if (!last) return true;
  const index = series.points.findIndex(p => p.flightId === last);
  return index !== -1 && series.points.indexOf(point) > index;
}

export function showReadings(ctx: EvidenceContext, flights: Map<string, TrendFlight>, selected?: Point) {
  const { series: s } = ctx;
  const dialog = document.createElement("dialog");
  dialog.dataset.trendFlights = "";
  dialog.setAttribute("aria-labelledby", "trend-readings-heading");
  const rows = s.points.slice().reverse();
  const start = s.points.findIndex(p => p.flightId === s.markers.at(-1));
  dialog.innerHTML = `<header><h2 id="trend-readings-heading">Flight readings · ${esc(s.aircraft)} · ${esc(s.label)}</h2>
    <button data-trend-close autofocus>Back</button></header>
    <p>Select a flight to locate it on the chart. Qualifying readings use the full recorded precision.</p>
    <p role="alert"></p>
    <section><table><thead><tr><th>Flight</th><th>Period</th><th>${s.peak ? "Peak" : "Minimum"}</th>
      <th>Rule &amp; quality</th><th>Actions</th></tr></thead>
      <tbody>${rows.map((p, i) => {
        const id = p.flightId;
        const f = flights.get(id)!;
        const period = s.reference.includes(id) ? "Reference" : s.recent.includes(id) ? "Recent" :
          s.previous.includes(id) ? "Previous 5" : rows.length - 1 - i < start ? "Earlier setup" : "History";
        const reading = p.value === null ? "Gap · " + (p.reason ?? "Unavailable") : formatReading(s, p.value);
        return `<tr data-trend-hit="${p.hit}" aria-current="${selected === p}" data-index="${i}">
          <td><button data-pick>${esc(flightLabel(f))}</button>
            <small>${f.number === null ? "" : esc(f.displayStart) + " · "}${esc(f.duration)}</small></td>
          <td>${period}${s.markers.includes(id) ? "<small>Equipment change</small>" : ""}</td>
          <td>${esc(reading)}${p.value !== null && reading !== p.value + " " + s.unit
            ? `<small>Recorded ${p.value} ${esc(s.unit)}</small>` : ""}</td>
          <td>${p.hit ? "<strong>Qualifies</strong>" : "—"}${p.suspect ? `<small>${esc(p.suspect)}</small>` : ""}</td>
          <td>${p.value === null ? "" : "<button data-trend-inspect>Inspect</button>"}
            ${canMark(s, p) ? "<button data-trend-equip>Mark Equip. Change</button>" : ""}</td></tr>`;
      }).join("")}</tbody></table></section>`;
  const warning = required<HTMLElement>(dialog, "[role=alert]");
  dialog.onclose = () => dialog.remove();
  dialog.onclick = event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    if (button.hasAttribute("data-trend-close")) return dialog.close();
    if (!ctx.isCurrent()) {
      warning.textContent = "The fleet changed. Reopen Flight readings to continue.";
      return;
    }
    const point = rows[Number(button.closest("tr")?.dataset.index)];
    if (button.hasAttribute("data-trend-inspect")) {
      void inspect(ctx, point, flights.get(point.flightId)!, button, warning);
      return;
    }
    dialog.close();
    ctx.selectFlight(point.flightId);
    if (button.hasAttribute("data-trend-equip")) ctx.control("equipment", point.flightId);
  };
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector("tr[aria-current=true]")?.scrollIntoView({ block: "center" });
}
