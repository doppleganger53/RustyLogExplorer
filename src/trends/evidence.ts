import { esc } from "../flight-history/workspace-views";
import { required } from "../ui";
import type { ChartRange, EvidenceContext, Series, TrendFlight } from "./api";
import { bindChart, chart, description } from "./chart";
import { flightLabel, formatDelta, formatReading, relatedSeries } from "./chart-model";
import { limitText, qualitySummary, ruleDirection, ruleScale } from "./forms";
import { flagged, learningProgress, metricLabel, statusLabel } from "./list-model";
import { canMark, inspect, showReadings } from "./readings";
import "./evidence.css";

const ranges: Record<ChartRange, string> = { lifetime: "Lifetime", last15: "Last 15", since: "Since change" };

function reason(s: Series, repeat: number, flights: Map<string, TrendFlight>) {
  const { unit, factor } = ruleScale(s.metric, s.unit);
  const opened = s.opened && flights.get(s.opened);
  const recovery = s.status === "recovered" ? "Back in range after 3 consecutive readings." :
    s.status === "new" || s.status === "ongoing" ? "Recovery " + s.recovery + "/3." : "";
  return `<div class="te-reason">
    ${s.status === "paused" ? "<strong>Alerts paused. Edit the rule to resume.</strong>" :
      `<div><strong>${s.hits} of ${s.recent.length} recent readings qualify.</strong>
        ${ruleDirection(s.metric)} at least ${limitText(s.rule.limit, factor)} ${esc(unit)} from fixed.
        Requires ${repeat} of the latest 5.</div>`}
    ${s.status === "learning" ? `<div>Learning · ${learningProgress(s, repeat)}. Gaps are skipped.</div>` : ""}
    ${opened || recovery ? `<div>${opened ? "Opened " + esc(flightLabel(opened) +
      (opened.number === null ? "" : " · " + opened.displayStart)) + ". " : ""}${recovery}</div>` : ""}
    <div class="te-muted">Check flight duration, range, throttle, weather and pack changes.
      A single extreme does not show how long it lasted.</div>
    ${s.warnings.map(w => `<div class="te-muted">${esc(w)}</div>`).join("")}
  </div>`;
}

function action(key: string, text: string) {
  return `<button data-trend-${key} data-trend-focus="evidence-${key}">${text}</button>`;
}

export function renderEvidence(host: HTMLElement, ctx: EvidenceContext) {
  const { series: s, snapshot, range, selectedId } = ctx;
  const flights = new Map(snapshot.fleet.flights.map(f => [f.id, f]));
  const start = s.points.findIndex(p => p.flightId === s.markers.at(-1));
  const points = range === "last15" ? s.points.slice(-15) :
    range === "since" && start >= 0 ? s.points.slice(start) : s.points;
  const chosen = s.points.find(p => p.flightId === selectedId);
  const latest = points.slice().reverse().find(p => p.value !== null) ?? points.at(-1);
  const point = selectedId === null ? latest : chosen;
  const cursor = chosen && points.includes(chosen) ? chosen : latest;
  const current = point && flights.get(point.flightId);
  const related = point ? relatedSeries(s, snapshot.series, point.flightId) : [];
  const { valid, includedSuspects, omitted, missing } = qualitySummary(s.points, flights, new Set(snapshot.omitted[s.id]));
  const quality = ["Data quality", includedSuspects && includedSuspects + " suspect included",
    omitted && omitted + " omitted", missing && missing + " missing"].filter(Boolean).join(" · ");
  const status = statusLabel(s.status);
  const label = (value: number | null) => esc(formatReading(s, value));
  const marker = s.markers.at(-1);
  const change = marker && flights.get(marker);
  const controls = (Object.keys(ranges) as ChartRange[]).map(key =>
    `<button data-trend-range="${key}" data-trend-focus="range-${key}" aria-pressed="${key === range}"
       ${key === "since" && start < 0 ? "disabled" : ""}>${ranges[key]}</button>`).join("");
  host.innerHTML = `<div class="trend-evidence" data-status="${status}">
    <div class="te-row te-spread">
      <div class="te-flex">
        <div class="te-muted">${esc(s.aircraft)} · ${metricLabel(s.metric)} · ${s.peak ? "Peak" : "Minimum"} in flight
          · ${valid}/${s.points.length} readings</div>
        <h2>${esc(s.label)}</h2>
      </div>
      <span class="te-badge">${status}</span>
    </div>
    <div class="te-stats">
      <div>Fixed median · ${s.reference.length}/5<b>${label(s.fixed)}</b></div>
      <div>Recent median · ${s.recent.length}/5<b>${label(s.current)}</b></div>
      <div>vs. fixed<b class="te-delta">${esc(formatDelta(s, s.change))}</b></div>
      <div>vs. previous 5<b>${esc(formatDelta(s, s.previousChange))}</b></div>
    </div>
    <div class="te-row te-spread">
      <div class="te-row te-legend">
        <span>Fixed reference</span>
        ${s.rule.enabled && s.threshold !== null ? `<span class="te-limit">Alert at ${label(s.threshold)}</span>` : ""}
        <span class="te-recent">Recent</span>
        ${marker ? '<span class="te-marker">Equipment</span>' : ""}
      </div>
      <div role="group" aria-label="Chart range">${controls}</div>
    </div>
    ${cursor ? chart(s, points, flights, cursor, cursor !== point) : ""}
    <div class="te-row te-spread">
      <div class="te-flex" role="status">${point && current ?
        `${point === cursor ? "" : "Outside chart range · "}${esc(description(s, point, current))}
          ${point.suspect ? `<div class="te-muted">${esc(point.suspect)}</div>` : ""}` :
        "Flight unavailable. Select another flight to continue."}</div>
      ${point && point.value !== null ? action("inspect", "Inspect") : ""}
      ${action("readings", "Flight readings ›")}
    </div>
    <div role="alert"></div>
    ${!chosen && cursor ? '<div class="te-muted">Click a point or use the arrow keys to mark an equipment change.</div>' : ""}
    ${marker ? `<div>Equipment change · ${change ? esc(flightLabel(change)) +
      (change.number === null ? "" : " · " + esc(change.displayStart)) : "Flight unavailable"}
      ${action("undo", "Undo")}</div>` : ""}
    ${reason(s, snapshot.rules.repeat, flights)}
    <div class="te-row">
      ${action("quality", quality)}
      ${related.map((r, i) => {
        const gap = r.points.find(p => p.flightId === point?.flightId)?.value === null;
        return `<button data-trend-related="${i}" data-trend-focus="related-${i}">${esc(r.label)}${gap ? " · Gap" : ""} ›</button>`;
      }).join("")}
    </div>
    <div class="te-actions">
      ${action("reference", "Reference")}${action("rule", "Edit rule")}
      ${chosen && canMark(s, chosen) ? action("equip", "+ Mark Equip. Change") : ""}
      ${flagged(s) ? action("reviewed", s.unread ? "Mark reviewed" : "Mark unread") : ""}
    </div>
  </div>`;

  const plot = host.querySelector<HTMLElement>("[data-trend-chart]");
  if (snapshot.revision === 0) {
    for (const button of host.querySelectorAll<HTMLButtonElement>(
      "[data-trend-inspect], [data-trend-readings], [data-trend-quality], .te-actions button"
    )) button.disabled = true;
  }
  if (plot && cursor) bindChart(plot, points, cursor, ctx.selectFlight);
  const on = (key: string, run: (button: HTMLButtonElement) => void) => {
    const button = host.querySelector<HTMLButtonElement>("[data-trend-" + key + "]");
    if (button) button.onclick = () => run(button);
  };
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-trend-range]")) {
    button.onclick = () => ctx.setRange(button.dataset.trendRange as ChartRange);
  }
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-trend-related]")) {
    button.onclick = () => {
      if (point) ctx.selectSeries(related[Number(button.dataset.trendRelated)].id, point.flightId);
    };
  }
  on("readings", () => showReadings(ctx, flights, point));
  if (point && current) on("inspect", button => void inspect(ctx, point, current, button, required(host, "[role=alert]")));
  on("reference", () => ctx.control("reference"));
  on("rule", () => ctx.control("rule"));
  on("equip", () => ctx.control("equipment"));
  on("quality", () => ctx.control("quality"));
  on("undo", () => ctx.undoEquipment());
  on("reviewed", () => ctx.toggleReview());
}
