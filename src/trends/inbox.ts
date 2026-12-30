import { esc } from "../flight-history/workspace-views";
import { describeError, icon, required } from "../ui";
import { groups, type ControlKind, type Edit, type Group, type TrendActions, type TrendSnapshot, type TrendsView } from "./api";
import { openControls } from "./controls";
import { renderEvidence } from "./evidence";
import { mountQueue } from "./list";
import { breakdown, fleetModel, groupKeys, groupLeader, refreshedSelection, selectSensor,
  type FleetModel, type Selection } from "./list-model";
import { mountMatrix } from "./matrix";
import "./inbox.css";

interface Inbox extends TrendsView {
  reviewSources(): void;
  activeCounts(): ReturnType<typeof breakdown>;
}

export function mountTrends(host: HTMLElement, actions: TrendActions): Inbox {
  host.classList.add("trend-inbox");
  host.innerHTML = `<div class="trend-split">
    <aside class="trend-queue" aria-label="Fleet health">
      <div data-rail></div>
      <div class="trend-scan">
        <div><span data-checked></span><button data-updates>Updates</button>
          <button data-refresh title="Verify all active recordings">${icon("reset")} Full refresh</button>
          <button data-trend-cancel hidden>Cancel refresh</button></div>
        <p role="status" data-status hidden></p>
        <div><button data-issues hidden></button><button data-undo hidden>Undo</button></div>
      </div>
      <footer>
        <button data-quality>${icon("activity")} Data quality</button>
        <button data-customize>${icon("adjust")} Fleet defaults</button>
        <button data-help>How it works</button>
      </footer>
    </aside>
    <section class="trend-detail" tabindex="-1" aria-label="Sensor details"><div data-evidence></div></section>
  </div>
  <section class="trend-matrix" aria-label="Fleet matrix" hidden></section>
  <dialog class="trend-dialog" aria-labelledby="trend-help-heading">
    <form method="dialog"><h2 id="trend-help-heading">How it works</h2><button class="open-button">Close</button></form>
    <h3>Find an aircraft</h3>
    <p>Expand an aircraft to see its findings. All findings shows the flat list. Fleet matrix includes aircraft with no open findings.</p>
    <h3>Explore a reading</h3>
    <p>Select a point to pin its flight. Change sensors to check the same flight, including missing readings.
    Compare sustained changes with brief extremes and check the original recording in Telemetry.</p>
    <h3>Understand a finding</h3>
    <p>Trends compare qualified flights with a learned reference. Learning starts with seven flights.
    Events check continuous exposure independently, even during learning. An unavailable sensor cannot confirm normal operation.</p>
    <h3>Manage findings</h3>
    <p>Unread includes Watch. Only unread Critical and Investigate incidents count toward the badge.
    Use the checkbox to mark a finding read or unread. Use the ban icon to mute or unmute a sensor.
    Active includes read findings and lists muted sensors under Muted at the bottom.
    Review event closes an event. History keeps recovered findings, reviewed events and setup changes.</p>
  </dialog>`;
  const get = (selector: string) => required<HTMLElement>(host, selector);
  const button = (key: string) => required<HTMLButtonElement>(host, `[data-${key}]`);
  const split = get(".trend-split");
  const matrixHost = get(".trend-matrix");
  const detail = get(".trend-detail");
  const evidence = get("[data-evidence]");
  const help = required<HTMLDialogElement>(host, ".trend-dialog");
  let snapshot: TrendSnapshot | null = null;
  let model: FleetModel | null = null;
  let selection: Selection | null = null;
  let lastFocus: HTMLElement | null = null;
  let writing = false;
  const queue = mountQueue(get("[data-rail]"), {
    update: renderQueue,
    select: choose,
    matrix() {
      split.hidden = true;
      matrix.show();
    },
  });
  const matrix = mountMatrix(matrixHost, {
    back() {
      matrix.hide();
      split.hidden = false;
      button("matrix").focus();
    },
    inspect,
    control: kind => control(kind, undefined, true),
    updates: actions.updates,
  });

  function selected() {
    return model?.sensors.get(selection?.sensor ?? "") ?? null;
  }

  function choose(id: string) {
    const finding = model?.findings.find(f => f.id === id);
    const sensor = finding && model?.sensors.get(finding.sensorId);
    if (!model || !finding || !sensor) return;
    if (selection?.finding !== finding.id) {
      selection = selectSensor(model, sensor, null, finding);
      detail.scrollTop = 0;
      render();
    }
    if (window.matchMedia("(max-width: 840px)").matches) detail.focus();
  }

  function inspect(name: string, group?: Group, findingId?: string) {
    const aircraft = model?.aircraft.get(name);
    if (!model || !aircraft) return;
    const match = aircraft.open.find(f => f.id === findingId);
    const leader = match ? model.sensors.get(match.sensorId)
      : groupLeader(aircraft.sensors.filter(s => !group || s.group === group));
    selection = leader ? selectSensor(model, leader, selection, match) :
      { aircraft: name, group: group ?? "rf", sensor: null, finding: null,
        flight: selection?.aircraft === name ? selection.flight : null, range: "last20" };
    matrix.hide();
    split.hidden = false;
    detail.scrollTop = 0;
    render();
    detail.focus({ preventScroll: true });
  }

  function unavailable(current: Selection) {
    const item = model?.aircraft.get(current.aircraft);
    evidence.innerHTML = `<div class="trend-empty"><h2>${esc(current.aircraft)} · ${groups[current.group]}</h2>
      <p>${item?.incomplete ? "Analysis incomplete. See Updates for details." :
        "No sensor readings available for this subsystem."}</p>
      ${groupKeys.map(group => `<button class="open-button" data-inspect="${group}"
        ${item?.sensors.some(s => s.group === group) ? "" : "disabled"}>${groups[group]}</button>`).join("")}
      <button class="open-button" data-view-matrix>Fleet matrix</button></div>`;
    for (const target of evidence.querySelectorAll<HTMLButtonElement>("[data-inspect]")) {
      target.onclick = () => inspect(current.aircraft, target.dataset.inspect as Group);
    }
    button("view-matrix").onclick = () => button("matrix").click();
  }

  function control(kind: ControlKind, flight?: string, fleet = false) {
    const base = snapshot;
    if (!base?.revision || writing) return;
    if (flight && selection && selection.flight !== flight) {
      selection = { ...selection, flight };
      renderPoint();
    }
    const current = selection;
    openControls({
      snapshot: base, actions, kind,
      sensor: fleet ? null : selected(),
      finding: fleet ? null : model?.findings.find(f => f.id === current?.finding) ?? null,
      selectedId: fleet ? null : current?.flight ?? null,
      isCurrent: () => base === snapshot && current === selection,
      applied(edit, result) {
        if (snapshot !== result || !selection || edit.kind !== "equipment") return;
        if (selected()?.markers.includes(edit.firstFlightId)) {
          selection = { ...selection, flight: edit.firstFlightId, range: "since" };
          renderPoint();
        }
      },
    });
  }
  button("customize").onclick = () => control("settings", undefined, true);
  button("quality").onclick = () => control("quality");
  button("help").onclick = () => help.showModal();
  button("updates").onclick = button("issues").onclick = actions.updates;
  button("refresh").onclick = actions.retry;
  async function write(edit: Edit) {
    if (writing || !snapshot?.revision) return;
    host.setAttribute("aria-busy", "true");
    writing = button("undo").disabled = true;
    try {
      await actions.edit(snapshot, edit, false);
    } catch (error) {
      actions.error(describeError(error));
    } finally {
      host.removeAttribute("aria-busy");
      writing = false;
      button("undo").disabled = !snapshot?.revision;
      if (edit.kind === "undo" && button("undo").hidden && !host.hidden) detail.focus({ preventScroll: true });
    }
  }
  button("undo").onclick = () => {
    if (snapshot?.undo) void write({ kind: "undo", changeId: snapshot.undo.id });
  };
  host.addEventListener("click", event => {
    const target = (event.target as Element).closest<HTMLButtonElement>("[data-attention-action]");
    if (!target || target.disabled) return;
    const { attentionAction: action, attentionId: findingId } = target.dataset;
    if (findingId && (action === "mute" || action === "unmute" || action === "markRead" || action === "markUnread")) {
      void write({ kind: "attention", action, findingId });
    }
  });

  function heading(status: string) {
    const check = get("[data-checked]");
    check.title = snapshot?.checkedAt ? new Date(snapshot.checkedAt).toLocaleString() : "";
    check.textContent = snapshot?.checkedAt ?
      "Checked " + new Date(snapshot.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    const fleet = snapshot?.fleet;
    const conflicts = fleet?.conflicts.filter(item => !item.selected).length;
    const issues = [fleet?.pending && fleet.pending + " pending", conflicts && conflicts + " unresolved",
      fleet?.incomplete.length && fleet.incomplete.length + " incomplete",
      fleet?.errors.length && fleet.errors.length + (fleet.errors.length === 1 ? " issue" : " issues"),
      snapshot?.notices.length && "View notices"].filter(Boolean).join(" · ");
    button("issues").textContent = issues;
    button("issues").hidden = !issues;
    const message = get("[data-status]");
    message.textContent = status;
    message.hidden = !status;
    button("matrix").disabled = !snapshot;
    button("customize").disabled = !snapshot?.revision;
    button("quality").disabled = !snapshot?.revision || !selected();
    button("undo").disabled = !snapshot?.revision || writing;
    button("undo").hidden = !snapshot?.undo;
    button("undo").title = snapshot?.undo ? "Undo " + snapshot.undo.label : "";
  }

  function restoreFocus() {
    if (!lastFocus || host.hidden) return;
    const key = lastFocus.dataset.trendFocus;
    const replacement = key && Array.from(host.querySelectorAll<HTMLElement>("[data-trend-focus]"))
      .find(el => el.dataset.trendFocus === key);
    const fallback = split.hidden ? get("[data-matrix-search]")
      : key?.startsWith("row-") ? get('[data-tab][aria-pressed="true"]') : detail;
    const target = lastFocus.isConnected ? lastFocus : replacement || fallback;
    target.focus({ preventScroll: true });
  }
  host.addEventListener("focusin", event => {
    if (event.target instanceof HTMLElement && !help.contains(event.target)) lastFocus = event.target;
  });
  // A live update can replace the modal opener while the pilot is inspecting a draft.
  document.addEventListener("close", event => {
    if (event.target instanceof HTMLDialogElement && document.activeElement === document.body &&
        lastFocus && !lastFocus.isConnected) restoreFocus();
  }, true);

  function renderQueue() {
    const focused = document.activeElement;
    const rail = get(".trend-groups");
    const bounds = rail.getBoundingClientRect();
    const before = focused && rail.contains(focused) ? focused.getBoundingClientRect() : null;
    queue.render(model, selection, !!snapshot?.revision);
    if (focused && !focused.isConnected) {
      restoreFocus();
      if (before && before.bottom > bounds.top && before.top < bounds.bottom && rail.contains(document.activeElement)) {
        document.activeElement?.scrollIntoView({ block: "nearest" });
      }
    }
  }

  function renderPoint() {
    const data = snapshot;
    const current = selection;
    const sensor = selected();
    const focused = evidence.contains(document.activeElement);
    const scroll = detail.scrollTop;
    if (data && current && sensor) {
      renderEvidence(evidence, {
        snapshot: data, sensor, selectedId: current.flight, range: current.range, actions,
        finding: model?.findings.find(f => f.id === current.finding) ?? null,
        isCurrent: () => snapshot === data && selection === current && !split.hidden && !host.hidden,
        control,
        selectFlight(flight) {
          selection = { ...current, flight };
          renderPoint();
        },
        selectSensor(id, flight) {
          const next = model?.sensors.get(id);
          if (!model || !next) return;
          selection = selectSensor(model, next, current);
          if (flight) selection.flight = flight;
          render();
        },
        setRange(range) {
          selection = { ...current, range };
          renderPoint();
        },
      });
    } else if (current) unavailable(current);
    else evidence.innerHTML = `<div class="trend-empty"><h2>${data ? "No sensor readings yet" : "Waiting for library data"}</h2>
      <p>Trends checks accepted flights automatically as recordings arrive.</p></div>`;
    detail.scrollTop = scroll;
    if (focused) restoreFocus();
  }

  function render() {
    button("quality").disabled = !snapshot?.revision || !selected();
    renderQueue();
    renderPoint();
  }

  function closeDialogs() {
    help.close();
    for (const modal of document.querySelectorAll<HTMLDialogElement>(
      "dialog.trend-controls[open], dialog.te-drawer[open]"
    )) modal.close();
  }

  render();
  return {
    setSnapshot(next, message) {
      if (snapshot !== next) {
        if (snapshot && (snapshot.root !== next?.root || snapshot.output !== next.output)) {
          closeDialogs();
          queue.reset();
          matrix.reset();
          split.hidden = false;
          selection = lastFocus = null;
          detail.scrollTop = 0;
        }
        snapshot = next;
        model = next && fleetModel(next);
        selection = model && refreshedSelection(model, selection);
        const focused = matrixHost.contains(document.activeElement);
        matrix.render(model, !!next?.revision);
        if (focused) restoreFocus();
        render();
      }
      heading(message);
    },
    hide: closeDialogs,
    show: restoreFocus,
    refreshUnits: renderPoint,
    reviewSources: () => control("sources", undefined, true),
    activeCounts: () => breakdown(model?.tabs.active.values() ?? []),
  };
}
