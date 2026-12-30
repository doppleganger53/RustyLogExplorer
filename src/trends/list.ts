import { esc } from "../flight-history/workspace-views";
import { icon, required } from "../ui";
import { groups, type Finding, type Queue, type Severity } from "./api";
import { breakdown, conditionLabel, disposition, queueRows, queues, type FleetModel,
  type Incident, type Selection, type SeverityFilter } from "./list-model";

const tabs = Object.keys(queues) as Queue[];
export const severityOptions = `<option value="all">All severities</option>
  <option value="critical">Critical</option><option value="investigate">Investigate</option><option value="watch">Watch</option>`;

function badges(items: Incident[]) {
  const counts = breakdown(items);
  const levels = Object.keys(counts) as Severity[];
  const setup = items.some(item => item.members.some(f => f.kind === "setup" && f.queue === "active"));
  return levels.filter(level => counts[level]).map(level =>
    `<span class="trend-badge" data-state="${level}">${counts[level]} ${conditionLabel(level)}</span>`
  ).join("") + (setup ? '<span class="trend-badge" data-state="setup">Setup?</span>' : "");
}

function row(item: Incident, model: FleetModel, selected: Selection | null, flat: boolean, live: boolean) {
  const f = item.lead;
  const active = item.matches.find(member => member.id === selected?.finding);
  const target = active ?? f;
  const id = esc(target.id);
  const name = esc(f.aircraft);
  const subtitle = [f.severity !== item.severity && conditionLabel(f.severity),
    model.sensors.get(f.sensorId)?.label, f.title, disposition(f, model.reviewed)].filter(Boolean).join(" · ");
  const memberLinks = item.members.length < 2 ? "" : item.members.map(member => {
    const label = model.sensors.get(member.sensorId)?.label ?? groups[member.group];
    const title = member.kind === "setup" ? "Setup?" : label + " · " + member.title;
    return `<button data-member="${esc(member.id)}" data-trend-focus="member-${esc(member.id)}"
      aria-pressed="${member === active}">${esc(title)}</button>`;
  }).join("");
  return `<div class="trend-incident" data-selected="${!!active}">
    <button class="trend-row" data-aircraft="${name}" data-finding="${esc(f.id)}"
      data-acknowledged="${f.acknowledged}" aria-pressed="${!!active}" data-trend-focus="row-${esc(f.id)}">
      <span class="${flat ? "trend-flat-name" : "visually-hidden"}">${name}</span>
      <strong>${groups[f.group]}</strong>
      <span class="trend-badge" data-state="${item.severity}" title="Highest severity for this incident">${conditionLabel(item.severity)}</span>
      <span class="trend-caption">${esc(subtitle)}</span>
    </button>
    <div class="trend-row-actions">${memberLinks}
      <span>${esc(model.dates.get(f.latest)?.slice(0, 10) ?? "")}</span>
      ${f.queue === "history" ? "" : `<button data-attention="${id}" data-trend-focus="attention-${id}"
        aria-label="Manage attention for ${name} · ${esc(model.sensors.get(target.sensorId)?.label ?? "")} · ${esc(target.title)}"
        ${live ? "" : "disabled"}>Attention…</button>`}
    </div></div>`;
}

interface QueueHooks {
  update(): void;
  select(id: string, attention?: boolean): void;
  matrix(): void;
}

export function mountQueue(host: HTMLElement, hooks: QueueHooks) {
  host.innerHTML = `<header class="trend-heading">
    <div><h1>Fleet health</h1><button class="open-button" data-matrix>${icon("layers")} Fleet matrix</button></div>
    <p data-totals></p>
    <div class="trend-tabs" role="group" aria-label="Findings queue">
      ${tabs.map(tab => `<button data-tab="${tab}">${queues[tab]} <b></b></button>`).join("")}
    </div>
    <div class="trend-filters">
      <label>${icon("search")}<input type="search" placeholder="Aircraft or sensor" aria-label="Search aircraft and sensors"></label>
      <select data-grouping aria-label="Group findings">
        <option value="aircraft">By aircraft</option><option value="flat">All findings</option>
      </select>
      <select data-queue-severity aria-label="Finding severity">${severityOptions}</select>
    </div>
    <div data-exception hidden><span></span><button data-reveal>Show</button></div>
  </header>
  <div class="trend-groups"></div>`;
  const search = required<HTMLInputElement>(host, "input");
  const grouping = required<HTMLSelectElement>(host, "[data-grouping]");
  const severity = required<HTMLSelectElement>(host, "[data-queue-severity]");
  const rail = required<HTMLElement>(host, ".trend-groups");
  const exception = required<HTMLElement>(host, "[data-exception]");
  const expanded = { active: new Set<string>(), later: new Set<string>(), history: new Set<string>() };
  let tab: Queue = "active";
  let selection: Selection | null = null;
  let finding: Finding | undefined;
  function changed() {
    rail.scrollTop = 0;
    hooks.update();
  }
  search.oninput = grouping.onchange = severity.onchange = changed;
  for (const key of tabs) {
    required<HTMLButtonElement>(host, `[data-tab="${key}"]`).onclick = () => { tab = key; changed(); };
  }
  required<HTMLButtonElement>(host, "[data-matrix]").onclick = hooks.matrix;
  required<HTMLButtonElement>(exception, "button").onclick = () => {
    if (!finding) return hooks.matrix();
    tab = finding.queue;
    search.value = "";
    severity.value = "all";
    expanded[tab].add(finding.aircraft);
    hooks.update();
    rail.querySelector<HTMLElement>('.trend-row[aria-pressed="true"]')?.focus();
  };

  function toggle(header: HTMLButtonElement) {
    const name = header.dataset.aircraftFold!;
    const first = header.dataset.first!;
    const opening = !expanded[tab].delete(name);
    if (opening) expanded[tab].add(name);
    const filtered = search.value.trim() || severity.value !== "all";
    if (opening && (name !== selection?.aircraft || (filtered && !exception.hidden))) hooks.select(first);
    else hooks.update();
    const replacement = Array.from(rail.querySelectorAll<HTMLButtonElement>("[data-aircraft-fold]"))
      .find(el => el.dataset.aircraftFold === name);
    if (opening) replacement?.nextElementSibling?.firstElementChild?.scrollIntoView({ block: "nearest" });
    replacement?.focus();
    replacement?.scrollIntoView({ block: "nearest" });
  }

  rail.onclick = event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    const { finding, member, attention, aircraftFold } = button.dataset;
    if (aircraftFold !== undefined) toggle(button);
    else if (finding || member || attention) hooks.select((finding || member || attention)!, !!attention);
    else if (button.hasAttribute("data-browse")) hooks.matrix();
  };
  rail.onkeydown = event => {
    const target = event.target as HTMLElement;
    const header = target.closest(".trend-aircraft")?.querySelector<HTMLButtonElement>("[data-aircraft-fold]");
    if (!header || !["ArrowRight", "ArrowLeft"].includes(event.key)) return;
    const right = event.key === "ArrowRight";
    if (target !== header && right) return;
    event.preventDefault();
    if (target !== header) header.focus();
    else if (right !== (header.getAttribute("aria-expanded") === "true")) toggle(header);
    else if (right) header.nextElementSibling?.querySelector<HTMLElement>(".trend-row")?.focus();
  };

  function render(model: FleetModel | null, current: Selection | null, live: boolean) {
    selection = current;
    finding = model?.findings.find(f => f.id === current?.finding);
    const flat = grouping.value === "flat";
    const { rows, byAircraft } = model ? queueRows(model, tab, search.value, severity.value as SeverityFilter)
      : { rows: [], byAircraft: new Map<string, Incident[]>() };
    for (const key of tabs) {
      const button = required<HTMLButtonElement>(host, `[data-tab="${key}"]`);
      required(button, "b").textContent = String(model?.tabs[key].size ?? 0);
      button.setAttribute("aria-pressed", String(key === tab));
    }
    const active = model?.tabs.active.size ?? 0;
    required(host, "[data-totals]").textContent = model ?
      `${model.aircraft.size} aircraft · ${model.accepted.toLocaleString()} flight${model.accepted === 1 ? "" : "s"} · ${active} active finding${active === 1 ? "" : "s"}` : "";
    exception.hidden = !current || rows.some(item => item.matches.some(f => f === finding));
    if (current && !exception.hidden) {
      required(exception, "span").textContent = current.aircraft + (finding ? " · outside filter" : " · browsing fleet");
      required(exception, "button").textContent = finding ? "Show" : "Fleet matrix";
    }
    const top = rail.scrollTop;
    const draw = (item: Incident) => row(item, model!, current, flat, live);
    rail.innerHTML = (flat ? rows.map(draw).join("") : [...byAircraft].map(([name, items], index) => {
      const open = expanded[tab].has(name);
      const id = "trend-findings-" + index;
      return `<section class="trend-aircraft">
        <button class="trend-fold" data-aircraft-fold="${esc(name)}" data-first="${esc(items[0].lead.id)}"
          data-trend-focus="aircraft-${esc(name)}" aria-controls="${id}" aria-expanded="${open}"
          data-selected="${current?.aircraft === name}">
          ${icon("chevronRight")}<strong>${esc(name)}</strong>
          <span>${items.length} finding${items.length === 1 ? "" : "s"}</span>
          <span class="trend-breakdown">${badges(items)}</span>
        </button><div id="${id}" ${open ? "" : "hidden"}>${open ? items.map(draw).join("") : ""}</div>
      </section>`;
    }).join("")) || `<div class="trend-empty">${!model ? "Waiting for library data" : search.value.trim() || severity.value !== "all"
      ? "No matching findings." : `No findings in ${queues[tab]}.`}
      ${model ? "<button data-browse>Open fleet matrix</button>" : ""}</div>`;
    rail.scrollTop = top;
  }
  function reset() {
    tab = "active";
    search.value = "";
    severity.value = "all";
    grouping.value = "aircraft";
    for (const key of tabs) expanded[key].clear();
    rail.scrollTop = 0;
  }
  return { render, reset };
}
