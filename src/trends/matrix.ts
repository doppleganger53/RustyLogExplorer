import { esc } from "../flight-history/workspace-views";
import { icon, required } from "../ui";
import { groups, type Group } from "./api";
import { conditionLabel, groupKeys, groupLeader, type Aircraft, type FleetModel } from "./list-model";
import "./matrix.css";

function aircraftRow(item: Aircraft) {
  const name = esc(item.name);
  const notes = [item.incomplete && "Incomplete", item.pending && item.pending + " pending",
    item.conflicts && item.conflicts + " unresolved"].filter(Boolean).join(" · ");
  const cells = groupKeys.map(group => {
    const sensor = groupLeader(item.sensors.filter(s => s.group === group));
    const state = !sensor ? "unavailable" : item.incomplete ? "incomplete" : sensor.condition;
    const label = conditionLabel(state);
    return `<td><button data-cell="${group}" data-aircraft="${name}" data-state="${state}"
      data-trend-focus="matrix-${group}-${name}" aria-label="${name} · ${groups[group]} · ${label}">
      ${sensor ? label : "—"}</button></td>`;
  }).join("");
  return `<tr><th scope="row"><button data-aircraft="${name}" data-trend-focus="matrix-aircraft-${name}">${name}</button>
      ${notes ? `<small>${notes}</small>` : ""}</th>
    <td>${esc(item.last || "—")}</td><td>${item.flights}</td>${cells}</tr>`;
}

interface MatrixHooks {
  back(): void;
  inspect(name: string, group?: Group): void;
  control(kind: "assign" | "link" | "settings"): void;
  updates(): void;
}

export function mountMatrix(host: HTMLElement, hooks: MatrixHooks) {
  host.innerHTML = `<header>
    <div><h2>Fleet matrix</h2><p data-matrix-count role="status"></p></div>
    <input data-matrix-search type="search" placeholder="Find an aircraft" aria-label="Find an aircraft">
    <button class="open-button" data-assign>${icon("layers")} Calculated sensors</button>
    <button class="open-button" data-link>Link history</button>
    <button class="open-button" data-defaults>Fleet defaults</button>
    <button class="open-button" data-matrix-updates>Updates</button>
    <button class="open-button" data-matrix-back>${icon("chevronLeft")} Back to Trends</button>
  </header>
  <div class="trend-matrix-scroll"><table aria-label="Fleet health by subsystem">
    <thead><tr><th scope="col">Aircraft</th><th scope="col">Last flown</th><th scope="col">Flights</th>
      ${groupKeys.map(group => `<th scope="col">${groups[group]}</th>`).join("")}
    </tr></thead><tbody></tbody></table></div>
  <footer>Choose an aircraft or subsystem to inspect it. Flights count accepted intervals. A dash means no data.</footer>`;
  const search = required<HTMLInputElement>(host, "input");
  const body = required<HTMLTableSectionElement>(host, "tbody");
  const scroller = required<HTMLElement>(host, ".trend-matrix-scroll");
  const button = (key: string) => required<HTMLButtonElement>(host, `[data-${key}]`);
  button("matrix-back").onclick = hooks.back;
  button("matrix-updates").onclick = hooks.updates;
  button("assign").onclick = () => hooks.control("assign");
  button("link").onclick = () => hooks.control("link");
  button("defaults").onclick = () => hooks.control("settings");
  let model: FleetModel | null = null;
  let key: string | undefined;
  let top = 0, left = 0;

  host.onkeydown = event => {
    if (event.key === "Escape" && !(document.activeElement === search && search.value)) hooks.back();
  };
  body.onclick = event => {
    const target = (event.target as Element).closest("button");
    if (!target) return;
    key = target.dataset.trendFocus;
    hooks.inspect(target.dataset.aircraft!, target.dataset.cell as Group | undefined);
  };
  function draw() {
    if (!model) return;
    const query = search.value.trim().toLowerCase();
    const items = [...model.aircraft.values()].filter(item => item.name.toLowerCase().includes(query))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    required(host, "[data-matrix-count]").textContent =
      `${items.length} of ${model.aircraft.size} aircraft · ${model.accepted.toLocaleString()} fleet flights`;
    body.innerHTML = items.map(aircraftRow).join("") || '<tr><td colspan="8">No matching aircraft.</td></tr>';
    scroller.scrollTo(left, top);
  }
  search.oninput = () => {
    key = undefined;
    top = left = 0;
    draw();
  };
  function savePosition() {
    top = scroller.scrollTop;
    left = scroller.scrollLeft;
  }
  function render(next: FleetModel | null, live: boolean) {
    if (!host.hidden) savePosition();
    model = next;
    for (const action of ["assign", "link", "defaults"]) button(action).disabled = !live;
    if (!host.hidden) draw();
  }
  function show() {
    host.hidden = false;
    draw();
    const cell = key && [...body.querySelectorAll("button")].find(b => b.dataset.trendFocus === key);
    (cell || search).focus({ preventScroll: true });
  }
  function hide() {
    if (!host.hidden) savePosition();
    host.hidden = true;
  }
  function reset() {
    hide();
    search.value = "";
    key = undefined;
    top = left = 0;
    body.replaceChildren();
  }
  return { show, hide, reset, render };
}
