import { esc } from "../flight-history/workspace-views";
import { icon, required } from "../ui";
import { groups, type Assessment, type EvidenceContext, type Group, type Sensor } from "./api";
import { attentionButtons, muteButton } from "./attention-buttons";
import { mountChart } from "./chart";
import { contextValue, coveragePercent, findingSummary, flightLabel, formatReading, reading, type Anchor } from "./chart-model";
import { conditionLabel, groupKeys, groupLeader, statusOrder } from "./list-model";
import {
  assessmentReason, cancelInspection, contributorChoice, drawer, fresh, inspect, ruleSummary, selectedContext, showDetails, showReadings,
} from "./readings";
import { baselineFor } from "./trace";
import "./evidence.css";

const symbols: Record<Group, Parameters<typeof icon>[0]> = {
  rf: "signal", pack: "battery", receiver: "radio", servos: "adjust", propulsion: "activity",
};
const preferredAnchor = new WeakMap<Sensor, Anchor>();

function tiles(sensors: Sensor[], current: Sensor) {
  return groupKeys.map(group => {
    const leader = groupLeader(sensors.filter(s => s.group === group));
    const state = leader?.condition ?? "unavailable";
    return `<button data-trend-group="${group}" data-trend-focus="tile-${group}" data-condition="${state}"
      aria-pressed="${group === current.group}" ${!leader ? 'disabled title="No matching channels for this aircraft"' : ""}>
      ${icon(symbols[group])}<span>${groups[group]}</span><small>${conditionLabel(state)}</small></button>`;
  }).join("");
}

function chooseChannel(ctx: EvidenceContext, sensors: Sensor[]) {
  const { sensor, selectedId } = ctx;
  const dialog = drawer("channels", "Select channel", sensor.aircraft,
    `<input autofocus type="search" data-trend-search placeholder="Search channels, devices and units"
       aria-label="Search aircraft channels"><div data-choices></div>`);
  const search = required<HTMLInputElement>(dialog, "[data-trend-search]");
  const choices = required<HTMLElement>(dialog, "[data-choices]");
  const order = [sensor.group, ...groupKeys.filter(g => g !== sensor.group)];
  function render() {
    const tokens = search.value.toLowerCase().trim().split(/\s+/);
    choices.innerHTML = order.map(group => {
      const items = sensors.map((s, i) => {
        if (s.group !== group) return "";
        const status = conditionLabel(s.condition);
        const name = [s.label, s.originalUnit, s.device, status, groups[group]].join(" ").toLowerCase();
        if (!tokens.every(t => name.includes(t))) return "";
        const p = s.points.find(p => p.flightId === selectedId);
        const value = !p?.raw ? "Gap" : reading(s, p, p.sustained ? "sustained" : "raw");
        return `<button data-trend-sensor="${i}" aria-pressed="${s === sensor}" data-condition="${s.condition}">
          <span>${esc(s.label)}<small>${esc([s.device, s.originalUnit, value].filter(Boolean).join(" · "))}</small></span>
          <span class="te-state">${status}</span></button>`;
      }).filter(Boolean);
      return items.length ? `<h3>${groups[group]} · ${items.length}</h3>${items.join("")}` : "";
    }).join("") || "<p>No matching channels.</p>";
  }
  choices.onclick = event => {
    const button = (event.target as Element).closest<HTMLElement>("[data-trend-sensor]");
    if (!button || !fresh(dialog, ctx)) return;
    dialog.close();
    ctx.selectSensor(sensors[Number(button.dataset.trendSensor)].id, selectedId ?? undefined);
  };
  search.oninput = render;
  search.onkeydown = event => {
    if (event.key === "Enter") choices.querySelector("button")?.click();
    if (event.key === "ArrowDown") choices.querySelector("button")?.focus();
  };
  render();
  search.focus();
}

function stats(s: Sensor, p: Assessment, anchor: Anchor) {
  const rule = s.periodRules?.[p.period] ?? s.rule;
  const rise = p.absoluteSustained !== null || p.absoluteRaw !== null;
  const plot = (v: number | null) => esc(formatReading(s, v, rise));
  const metric = (label: string, value: string) => `<small>${label}</small><strong>${value}</strong>`;
  const target = (key: Anchor, label: string) =>
    `<button data-trend-anchor="${key}" data-trend-focus="anchor-${key}" aria-pressed="${key === anchor}"
      title="Select the ${key} reading for context and Telemetry" ${!p[key] ? "disabled" : ""}>
      ${metric(label, esc(reading(s, p, key)))}</button>`;
  const raw = s.role === "rpm" || rule.direction === "above" ? "Raw peak" : "Raw low";
  const comparison = rule.trend
    ? metric(`Reference${rise ? " ΔT" : ""} · ${p.reference.length} flights`, plot(p.median))
    : metric("Valid rows", coveragePercent(p.rowCoverage));
  const summary = rule.trend
    ? metric(p.threshold === null ? "Trend hits" :
      (rule.direction === "above" ? "At or above " : "At or below ") + plot(p.threshold),
      p.denominator ? `${p.hits} of ${p.denominator} flights` : p.qualified ? "Learning" : "Unscored")
    : s.condition === "contextOnly" ? metric("Time coverage", coveragePercent(p.timeCoverage))
    : metric("Continuous runs", String(p.runs.length));
  return `${target("sustained", "Sustained · " + rule.window + " s")}${target("raw", raw)}
    <div>${comparison}</div><div>${summary}</div>`;
}

function context(p: Assessment, anchor: Anchor) {
  const selected = selectedContext(p, anchor);
  if (!selected) return '<strong>Gap · flight kept</strong>';
  const values = selected.values.map(c => `<div><small>${esc(c.label)}</small><strong>${esc(contextValue(c))}</strong></div>`);
  return `<div><small>${esc(selected.label)}</small><strong>${coveragePercent(p.timeCoverage)} coverage</strong></div>
    ${values.slice(0, 3).join("")}
    ${values.length > 3 ? `<button data-trend-more data-trend-focus="more-context">+${values.length - 3} more</button>` : ""}`;
}

function action(key: string, text: string, disabled = "", symbol?: Parameters<typeof icon>[0]) {
  return `<button data-trend-${key} data-trend-focus="evidence-${key}" ${disabled ? `disabled title="${esc(disabled)}"` : ""}>
    ${symbol ? icon(symbol) : ""}${esc(text)}</button>`;
}

export function renderEvidence(host: HTMLElement, ctx: EvidenceContext) {
  const { snapshot, sensor: s, selectedId, finding } = ctx;
  const flights = new Map(snapshot.fleet.flights.map(f => [f.id, f]));
  const sensors = snapshot.health.sensors.filter(item => item.aircraft === s.aircraft)
    .sort((a, b) => statusOrder.indexOf(a.condition) - statusOrder.indexOf(b.condition));
  const family = sensors.filter(item => item.group === s.group);
  const peers = family.filter(peer => peer !== s && ["critical", "investigate", "watch"].includes(peer.condition));
  const p = selectedId === null ? s.points.at(-1) : s.points.find(item => item.flightId === selectedId);
  const f = p && flights.get(p.flightId);
  const cached = !snapshot.revision ? "Refresh the cached view to continue" : "";
  const locked = cached || (s.condition === "incomplete" ? "Refresh this incomplete aircraft before editing" : "");
  const buttons = finding?.queue === "active"
    ? attentionButtons(finding, s.label, "detail", !locked)
    : muteButton(s.id, s.label, !!snapshot.settings.attention[s.id]?.muted, "detail", !locked);
  if (!p || !f) {
    host.innerHTML = `<div class="trend-evidence"><div class="te-row">${esc(s.label)}${buttons}</div>
      <div class="trend-empty">Flight unavailable. Choose another finding or aircraft.</div></div>`;
    return;
  }
  const index = s.points.indexOf(p);
  const baseline = baselineFor(s, p);
  const missing = cached || f.reason || (!p.raw && !p.sustained ? "No reading on this flight" : "");
  const setup = finding?.kind === "setup" && finding.queue !== "history";
  const review = finding?.kind === "event" && finding.queue === "active" && finding.evidence.length > 0;
  const rise = s.points.some(item => item.absoluteRaw !== null || item.absoluteSustained !== null);
  const summary = [assessmentReason(p, snapshot.settings), s.warnings.at(0), finding ? findingSummary(s, finding) : ruleSummary(s, p)]
    .filter(Boolean).join(" · ");
  const accepted = s.points.filter(item => flights.get(item.flightId)?.reason === null).length;
  const preferred = preferredAnchor.get(s) ?? "sustained";
  let anchor: Anchor = p[preferred] ? preferred : p.raw ? "raw" : "sustained";
  host.innerHTML = `<div class="trend-evidence">
    <header class="te-row">
      <h2 title="${esc(s.aircraft)}">${esc(s.aircraft)}</h2><span>${accepted} accepted flights</span>
      <div class="te-spacer"></div>
      ${s.condition === "incomplete" ? action("updates", "Incomplete · Updates") : ""}
      ${action("equip", setup ? "Review setup change" : "Equipment log", locked, "file")}
      ${action("profile", "Profile", locked, "settings")}
    </header>
    <div class="te-tiles">${tiles(sensors, s)}</div>
    <section class="te-panel" data-condition="${s.condition}">
      <div class="te-head">
        <div class="te-row">
          <button data-trend-chooser data-trend-focus="chooser" aria-haspopup="dialog"
            aria-label="Select channel · ${esc(s.label)} · ${conditionLabel(s.condition)}"
            title="${esc([s.label, s.device, s.originalUnit].filter(Boolean).join(" · "))}">
            <span>${esc(s.label)}</span><small>${family.length} ${family.length === 1 ? "channel" : "channels"}</small>
            ${icon("chevronRight")}</button>
          <span class="te-state">${conditionLabel(s.condition)}</span>
          <div class="te-spacer"></div>
          ${action("details", "Evidence", "", "file")}
          ${action("readings", "Flight list", "", "sort")}
          ${action("rule", "Sensor rule", locked, "adjust")}
          ${review ? action("review-event", "Review event", locked) : ""}
          ${buttons}
        </div>
        ${peers.length ? `<div class="te-peers"><small>Flagged</small>
          ${peers.slice(0, 4).map((peer, i) =>
            `<button data-trend-related="${i}" data-trend-focus="related-${i}" data-condition="${peer.condition}"
              title="${esc(peer.label)} · ${conditionLabel(peer.condition)}">
              <span>${esc(peer.label)}</span> · ${conditionLabel(peer.condition)}</button>`).join("")}
          ${peers.length > 4 ? action("others", "+" + (peers.length - 4)) : ""}</div>` : ""}
        <p class="te-summary" title="${esc(summary)}">${esc(summary)}</p>
        <div class="te-stats">${stats(s, p, anchor)}</div>
      </div>
      <div class="te-legend">
        <span>Sustained${rise ? " ΔT" : ""}</span><span class="te-raw">Raw${rise ? " ΔT" : ""}</span>
        ${s.points.some(item => item.explained) ? '<span class="te-explained">Explained</span>' : ""}
        ${finding?.kind === "drift" && finding.drift ? '<span class="te-drift" data-trend-drift-label></span>' : ""}
        ${s.rule.trend ? '<span class="te-fixed">Reference</span><span class="te-limit">Trigger</span>' : ""}
        ${s.markers.length ? '<span class="te-equip">Equipment</span>' : ""}
        ${s.points.some(item => item.runs.length) ? '<span class="te-event">Exposure</span>' : ""}
        ${action("quality", "Quality · " + s.points.filter(item => !item.qualified && !item.explained).length + " excluded / gaps", locked)}
      </div>
      <div class="te-plot"></div>
      <div class="te-context">
        <div class="te-nav">
          <div class="te-row">
            <button data-trend-prev data-trend-focus="previous-flight" aria-label="Previous flight" ${index ? "" : "disabled"}>${icon("chevronLeft")}</button>
            <strong data-trend-pin>${f.number === null ? "In app" : esc(flightLabel(f))}</strong>
            <button data-trend-next data-trend-focus="next-flight" aria-label="Next flight" ${index === s.points.length - 1 ? "disabled" : ""}>${icon("chevronRight")}</button>
          </div>
          <small>${esc(f.displayStart)} · ${esc(f.duration || "Unknown duration")}</small>
        </div>
        <div class="te-values" aria-live="polite">${context(p, anchor)}</div>
        <div class="te-actions">
          <button data-trend-locate data-trend-focus="locate" hidden>Show pinned flight</button>
          ${contributorChoice(s, p)}
          ${action("explain", p.explained ? "Edit explanation" : "Mark explained", locked || missing)}
          ${action("compare", "Compare vs. Baseline", missing || (!baseline ? "No comparable reference flight" : ""), "compare")}
          ${action("inspect", "Open In Telemetry", missing, "activity")}
        </div>
      </div>
      <div role="alert"></div>
    </section>
  </div>`;
  const bind = (name: string, handler: (b: HTMLButtonElement) => void) => {
    const button = host.querySelector<HTMLButtonElement>("[data-trend-" + name + "]");
    if (button) button.onclick = () => handler(button);
  };
  const warning = required<HTMLElement>(host, "[role=alert]");
  const open = (button: HTMLButtonElement, compare = false) => {
    void inspect(ctx, p, anchor, button, warning, compare ? baseline?.flightId : undefined);
  };
  const details = () => showDetails(ctx, flights, p, anchor);
  const choose = () => chooseChannel(ctx, sensors);
  bind("chooser", choose);
  bind("others", choose);
  bind("updates", () => ctx.actions.updates());
  bind("details", details);
  bind("more", details);
  bind("readings", () => showReadings(ctx, flights, p, anchor));
  bind("explain", () => ctx.control("explain", p.flightId));
  bind("inspect", open);
  bind("compare", button => open(button, true));
  bind("profile", () => ctx.control("settings"));
  bind("equip", () => ctx.control("equipment"));
  bind("review-event", () => ctx.control("review"));
  for (const kind of ["rule", "quality"] as const) bind(kind, () => ctx.control(kind));
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-trend-group]")) {
    const leader = groupLeader(sensors.filter(item => item.group === button.dataset.trendGroup));
    if (leader) button.onclick = () => ctx.selectSensor(leader.id, p.flightId);
  }
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-trend-related]")) {
    button.onclick = () => ctx.selectSensor(peers[Number(button.dataset.trendRelated)].id, p.flightId);
  }
  const anchors = host.querySelectorAll<HTMLButtonElement>("[data-trend-anchor]");
  const contributor = host.querySelector<HTMLSelectElement>("[data-trend-contributor]");
  if (contributor) contributor.onchange = () => cancelInspection(warning);
  for (const button of anchors) button.onclick = () => {
    if (anchor === button.dataset.trendAnchor) return;
    cancelInspection(warning);
    anchor = button.dataset.trendAnchor as Anchor;
    preferredAnchor.set(s, anchor);
    for (const other of anchors) other.setAttribute("aria-pressed", String(button === other));
    required(host, ".te-values").innerHTML = context(p, anchor);
    bind("more", details);
  };
  mountChart(host, ctx, p, flights, () => open(required(host, "[data-trend-inspect]")));
}
