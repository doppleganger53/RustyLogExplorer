import { esc } from "../flight-history/workspace-views.js";
import { describeError, icon, required } from "../ui.js";
import type { Assessment, EvidenceContext, Run, Sensor, Settings, TrendFlight } from "./api";
import { contextValue, coveragePercent, exposureLabel, findingSummary, flightLabel, formatDelta, formatReading, numeric, reading, type Anchor } from "./chart-model.js";
import { conditionLabel, disposition } from "./list-model.js";

type Flights = Map<string, TrendFlight>;

// Compare and Open share an alert, as do all rows in the flight list.
const pending = new WeakMap<HTMLElement, { button: HTMLButtonElement }>();
const opening = "Opening in Telemetry…";

export function cancelInspection(warning: HTMLElement) {
  const request = pending.get(warning);
  if (!request) return;
  pending.delete(warning);
  request.button.disabled = false;
  if (warning.textContent === opening) warning.textContent = "";
}

export function drawer(kind: string, title: string, subtitle: string, content: string) {
  const dialog = document.createElement("dialog");
  dialog.className = "te-drawer";
  dialog.setAttribute("data-trend-" + kind, "");
  dialog.setAttribute("aria-labelledby", "te-heading");
  dialog.innerHTML = `<header><div><small>${esc(subtitle)}</small><h2 id="te-heading">${esc(title)}</h2></div>
    <button data-trend-close aria-label="Close" autofocus>${icon("close")}</button></header>
    <div role="alert"></div><section>${content}</section>`;
  dialog.onclose = () => dialog.remove();
  required<HTMLButtonElement>(dialog, "[data-trend-close]").onclick = () => dialog.close();
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function fresh(dialog: HTMLDialogElement, ctx: EvidenceContext) {
  if (ctx.isCurrent()) return true;
  required(dialog, "[role=alert]").textContent = "The fleet changed. Close and reopen this panel to continue.";
  return false;
}

export async function inspect(ctx: EvidenceContext, point: Assessment, anchor: Anchor,
  button: HTMLButtonElement, warning: HTMLElement, baselineFlightId?: string) {
  const dialog = button.closest("dialog");
  const scope = button.closest("tr, .trend-evidence");
  const cell = scope?.querySelector<HTMLSelectElement>("[data-trend-contributor]");
  const contributor = cell?.value;
  const target = scope?.querySelector("[data-trend-anchor][aria-pressed=true]");
  const { sensor, finding, snapshot } = ctx;
  if (button.disabled || !point[anchor] || !snapshot.revision || !ctx.isCurrent()) return;
  cancelInspection(warning);
  const token = { button };
  pending.set(warning, token);
  warning.textContent = opening;
  button.disabled = true;
  const owns = () => pending.get(warning) === token;
  const selected = () => contributor === cell?.value && (!target || target.getAttribute("aria-pressed") === "true");
  const current = () => owns() && selected() && ctx.isCurrent() && button.ownerDocument.querySelector("dialog[open]") === dialog;
  try {
    const opened = await ctx.actions.openReading({
      snapshot, sensor, point, anchor, contributor, baselineFlightId,
      findingId: finding?.sensorId === sensor.id ? finding.id : undefined, isCurrent: current,
    });
    if (opened && dialog && owns() && selected()) {
      dialog.close();
      ctx.selectFlight(point.flightId);
    }
  } catch (error) {
    if (current()) warning.textContent = describeError(error);
  } finally {
    if (owns()) cancelInspection(warning);
  }
}

export function contributorChoice(sensor: Sensor, point: Assessment) {
  if (sensor.role !== "cellSpread" || !point.contributors.length) return "";
  return `<select data-trend-contributor data-trend-focus="cell" aria-label="Contributing cells">
    ${point.contributors.map(label => `<option value="${esc(label)}">${esc(label)}</option>`).join("")}
    <option value="all">All contributing cells</option></select>`;
}

const coverage = (point: Assessment) =>
  `${coveragePercent(point.rowCoverage)} valid rows · ${coveragePercent(point.timeCoverage)} observed time`;

export function assessmentReason(point: Assessment, settings: Settings) {
  if (!point.explained) return point.reason;
  return ["Explained", settings.quality[point.id]?.reason, point.reason].filter(Boolean).join(" · ");
}

export function showReadings(ctx: EvidenceContext, flights: Flights, selected: Assessment, anchor: Anchor) {
  const { sensor: s, snapshot } = ctx;
  const rows = [...s.points].reverse();
  const dialog = drawer("flights", "Flight list", s.aircraft + " · " + s.label,
    `<table><thead><tr><th>Flight</th><th>Sustained · ${s.rule.window} s</th><th>Raw</th>
    <th>Assessment and coverage</th><th>Actions</th></tr></thead>
    <tbody>${rows.map((p, i) => {
      const f = flights.get(p.flightId);
      if (!f) return "";
      const member = selected.reference.includes(rows.length - i - 1);
      const status = assessmentReason(p, snapshot.settings) ?? (p.hit ? "Trend hit" : p.qualified ? "Qualified" : "Evidence only");
      const target = p[anchor] ? anchor : p.raw ? "raw" : "sustained";
      return `<tr data-trend-hit="${p.hit}" aria-current="${selected === p}" data-index="${i}">
        <td><button data-pick>${esc(flightLabel(f))}</button>
          <small>${esc([f.number !== null && f.displayStart, f.duration].filter(Boolean).join(" · "))}</small>
          ${member ? "<small>Reference member</small>" : ""}
          ${s.markers.includes(f.id) ? "<small>Equipment change</small>" : ""}</td>
        <td>${esc(reading(s, p, "sustained"))}</td><td>${esc(reading(s, p, "raw"))}</td>
        <td><strong>${esc(status)}</strong><small>${coverage(p)}</small>
          ${p.runs.length ? `<small>${exposureLabel(p)}</small>` : ""}</td>
        <td>${contributorChoice(s, p)}
          <button data-trend-inspect ${p[target] && !f.reason && snapshot.revision ? "" : "disabled"}
          aria-label="Open ${esc(flightLabel(f))} · ${target} in Telemetry">Open In Telemetry</button>
          <button data-trend-quality ${!snapshot.revision || s.condition === "incomplete" ? "disabled" : ""}>Quality</button></td>
      </tr>`;
    }).join("")}</tbody></table>`);
  const warning = required<HTMLElement>(dialog, "[role=alert]");
  dialog.onchange = () => cancelInspection(warning);
  dialog.onclick = event => {
    const button = (event.target as Element).closest("button");
    const row = button?.closest("tr");
    if (!button || !row || !fresh(dialog, ctx)) return;
    const point = rows[Number(row.dataset.index)];
    if (button.hasAttribute("data-trend-inspect")) {
      const target = point[anchor] ? anchor : point.raw ? "raw" : "sustained";
      void inspect(ctx, point, target, button, warning);
    } else {
      dialog.close();
      if (button.hasAttribute("data-trend-quality")) ctx.control("quality", point.flightId);
      else ctx.selectFlight(point.flightId);
    }
  };
  dialog.querySelector("tr[aria-current=true]")?.scrollIntoView({ block: "center" });
}

export function ruleSummary(s: Sensor, point: Assessment) {
  const r = s.periodRules?.[point.period] ?? s.rule;
  if (s.condition === "incomplete") return "Incomplete scan. Review Updates before editing this aircraft.";
  if (s.condition === "paused") return "Trend paused. Applicable events are evaluated independently.";
  if (!r.trend) return r.eventEnabled ? "Continuous exposure is checked independently of flight trends." : "Context only. No relative trend.";
  if (!r.enabled) return "Trend disabled.";
  const fraction = r.fraction ? ` and ${numeric(r.fraction * 100)}%` +
    (r.minimumScale ? " at reference magnitudes ≥" + formatReading(s, r.minimumScale) : "") : "";
  return `${r.direction === "above" ? "Rise" : "Drop"} of at least ${formatDelta(s, r.absolute).replace(/^\+/, "")}${fraction}. `
    + (r.consecutive ? "Watch after two consecutive hits." : "Watch at two hits, Investigate at three in the latest five qualified flights.");
}

function runText(s: Sensor, r: Run) {
  return `${r.rule} · ${numeric(r.start)}–${numeric(r.end)} s `
    + `(${numeric(r.end - r.start)} s) · rows ${r.row}–${r.endRow} · ${formatReading(s, r.value)} · threshold ${formatReading(s, r.threshold)}`;
}

function events(s: Sensor, point: Assessment) {
  const { eventEnabled, eventSeconds, eventThreshold, critical, direction } = s.periodRules?.[point.period] ?? s.rule;
  const mismatch = critical && (critical.period !== point.period || critical.unit !== s.unit);
  const criticalText = !critical ? "Unset" : mismatch ? "Different setup or unit" : [
    critical.enabled ? "Enabled" : "Disabled",
    critical.direction === "above" ? "≥" : "≤", formatReading(s, critical.threshold),
    "for " + critical.seconds + " s", critical.hardware,
    critical.provenance === "manufacturer" ? "Manufacturer documentation" : "Pilot override", critical.note,
  ].filter(Boolean).join(" ");
  let event = "";
  if (eventEnabled && eventThreshold !== null && eventSeconds !== null) {
    const threshold = formatReading(s, eventThreshold);
    const test = s.role === "rail" ? "≤" + eventThreshold + "% of the initial 10 s median"
      : s.role === "servoCurrent" ? "≥" + threshold + " with a simultaneous voltage dip of ≥0.50 V"
      : (direction === "above" ? "≥" : "<") + threshold;
    event = `<p>Continuous exposure · ${esc(test)} for ≥${eventSeconds} s${s.role === "pathVfr" ? " on two consecutive qualified flights" : ""}.</p>`;
  }
  return event + `<p>Hardware Critical · ${esc(criticalText)}</p>`;
}

export function selectedContext(point: Assessment, anchor: Anchor) {
  const sample = point[anchor];
  if (!sample) return null;
  return {
    label: `${anchor === "raw" ? "Raw" : "Sustained"} · row ${sample.row}`,
    values: anchor === "raw" && point.rawContext?.length ? point.rawContext : point.context,
  };
}

export function showDetails(ctx: EvidenceContext, flights: Flights, point: Assessment, anchor: Anchor) {
  const { sensor: s, finding, snapshot } = ctx;
  const context = selectedContext(point, anchor);
  const rule = s.periodRules?.[point.period] ?? s.rule;
  const select = (id: string) => {
    const f = flights.get(id);
    return f ? `<button data-pick="${esc(id)}">${esc(flightLabel(f))}</button>` : "Unavailable";
  };
  const f = flights.get(point.flightId)!;
  const rise = s.points.some(p => p.absoluteSustained !== null || p.absoluteRaw !== null);
  const window = (anchor: Anchor) => {
    const sample = point[anchor];
    if (!sample) return "Unavailable";
    return esc(reading(s, point, anchor) + " · " + numeric(sample.start) + "–" + numeric(sample.end)
      + " s · rows " + sample.startRow + "–" + sample.endRow + " · pin row " + sample.row
      + " · exact " + (rise && (anchor === "raw" ? point.absoluteRaw : point.absoluteSustained) !== null ? "ΔT " : "")
      + sample.value + " " + s.unit);
  };
  const reference = point.reference.map(i => s.points[i]).filter(Boolean);
  const choice = snapshot.settings.quality[point.id] ?? snapshot.settings.qualified[point.flightId];
  const dialog = drawer("evidence-details", "Evidence and rules", s.aircraft + " · " + s.label, `
    ${finding ? `<article><h3>${esc(finding.title)} · ${conditionLabel(finding.severity)}</h3>
      <p>${esc(findingSummary(s, finding))}</p>
      <p>Opened ${select(finding.opened)} · Latest ${select(finding.latest)}
        ${finding.recovered ? " · Closed " + select(finding.recovered) : ""} ${esc(disposition(finding, snapshot.settings.reviewed))}</p>
      ${finding.evidence.map(e => `<p>${select(e.flightId)} ${esc(runText(s, e.run))}</p>`).join("")}
      </article>` : ""}
    <article><h3>${esc(flightLabel(f))} · ${esc(f.duration)}</h3>
      <p>${esc([f.aircraft, f.displayStart, f.sourceName, s.label, s.originalUnit, s.device].filter(Boolean).join(" · "))}</p>
      <p>Sustained · ${window("sustained")}</p><p>Raw extreme · ${window("raw")}</p>
      ${point.contributors.length ? "<p>Contributors · " + esc(point.contributors.join(", ")) + "</p>" : ""}
      <p>${coverage(point)}. Each must reach 75% with a full contiguous window.</p>
      <p>${esc(assessmentReason(point, snapshot.settings) ?? (point.hit ? "Trend hit" : point.qualified ? "Qualified" : "Evidence only"))}</p>
      ${point.explained ? "<p>Independent event checks still apply.</p>" :
        choice ? `<p>Pilot decision · ${esc(choice.decision)} · ${esc(choice.reason)}</p>` : ""}
      ${point.runs.some(r => r.rule.endsWith(" (unverified)")) ?
        "<p>Some radio samples lack evidence of fresh updates. Only independently verified portions count toward alerts.</p>" : ""}
      ${point.runs.map(r => `<p>${esc(runText(s, r))}</p>`).join("")}
      ${context ? `<h3>Context · ${esc(context.label)}</h3>` : ""}
      ${context?.values.map(c => `<p>${esc(c.label)} · ${esc(contextValue(c))}</p>`).join("") ?? ""}
      ${point.related.length ? "<p>Related channels · " + esc(point.related.join(", ")) + "</p>" : ""}
      ${s.calculation ? "<p>" + esc(s.calculation) + "</p>" : ""}
      ${s.warnings.map(w => "<p>" + esc(w) + "</p>").join("")}
    </article>
    <article><h3>Effective rule${s.periodRules?.[point.period] ? " · earlier setup" : ""}</h3><p>${esc(ruleSummary(s, point))}</p>
      ${rule.trend ? `<p>Reference median · ${esc(formatReading(s, point.median, rise))} · ${reference.length} of 15 members.
        Scoring starts after seven qualified reference flights. An open incident holds the reference until recovery or review.</p>
        <p>${reference.map(p => select(p.flightId)).join(" ")}</p>
        <p>Margin · ${esc(formatDelta(s, point.margin))}. The largest applicable floor, resolution or three times the median absolute deviation applies.</p>
        <p>Trigger · ${esc(formatReading(s, point.threshold, rise))} · ${point.hits} hits in ${point.denominator} scored flights.</p>
        <p>Recovery requires both the latest reading and the recent median on the clean side of the frozen trigger.</p>
        ${rule.drift ? "<p>Drift uses 12 comparable flights. Two successive adverse slopes across 11 steps must reach the margin.</p>" : ""}` : ""}
      ${events(s, point)}
      ${s.markers.length ? "<p>Setup changes · " + s.markers.map(select).join(" ") + "</p>" : ""}
    </article>`);
  dialog.onclick = event => {
    const id = (event.target as Element).closest<HTMLElement>("[data-pick]")?.dataset.pick;
    if (id && fresh(dialog, ctx)) { dialog.close(); ctx.selectFlight(id); }
  };
}
