import { describeError, icon, required } from "../ui";
import type {
  ChartRange, ControlKind, Edit, Series, TrendActions, TrendSnapshot, TrendsView,
} from "./api";
import { chartWindow } from "./chart-model";
import { openControl } from "./controls";
import { renderEvidence } from "./evidence";
import { active, inboxRows, statusLabel } from "./list-model";
import { browseButton, flagTable, mountQueue } from "./list";
import "./inbox.css";

interface Selection {
  id: string;
  flight: string | null;
  range: ChartRange;
}

interface Undo {
  label: string;
  edit: Edit;
  selection: Selection | null;
}

const help = `<p>Each sensor starts with the median of its first five valid flights. Compare this fixed reference
  with the latest five follow-up flights and the five before those.</p>
  <p>Rebuild Reference recalculates the median from the first five valid flights in the current equipment
  period, regardless of your selection. Mark Equip. Change starts a new period at the flight you choose.</p>
  <p>Individual readings count toward the repeat rule. An open alert stays ongoing until three consecutive
  valid readings are inside the limit. Missing readings do not advance the count.</p>
  <p>Mark reviewed clears the unread marker. Monitoring continues. Select a flight to inspect its source.</p>
  <p>Check flight duration, range, throttle, weather and pack changes before drawing conclusions.
  A minimum or peak cannot tell you how long it lasted or whether the aircraft was at full throttle.</p>`;

export function mountTrends(host: HTMLElement, actions: TrendActions): TrendsView {
  host.classList.add("trend-inbox");
  host.innerHTML = `<header class="trend-heading">
    <div><h1>Trend inbox</h1><p data-totals></p><p data-checked></p></div>
    <nav aria-label="Trend actions">
      <button class="open-button" data-flags>All flags</button>
      <button class="open-button" data-help>How it works</button>
      <button class="open-button" data-updates>Updates</button>
      <button class="open-button" data-refresh title="Read and verify every active recording">${icon("reset")} Full refresh</button>
      <button class="open-button" data-customize>${icon("adjust")} Customize</button>
    </nav></header>
    <div class="trend-notice" role="status" hidden><span data-status></span>
      <button class="open-button" data-trend-cancel hidden>Cancel refresh</button>
      <button class="open-button" data-undo hidden></button></div>
    <div class="trend-split">
      <aside class="trend-queue" aria-label="Fleet sensors"></aside>
      <section class="trend-detail" tabindex="-1" aria-label="Sensor details">
        <div class="trend-notice" data-exception hidden><span></span>
          <button class="open-button" data-return>Return to list</button></div>
        <div data-evidence></div>
      </section>
    </div>
    <dialog class="trend-dialog" aria-labelledby="trend-dialog-heading"><header>
      <h2 id="trend-dialog-heading"></h2><button class="open-button" data-close>Close</button></header>
      <div data-body></div>
    </dialog>`;
  const get = (selector: string) => required<HTMLElement>(host, selector);
  const button = (key: string) => required<HTMLButtonElement>(host, `[data-${key}]`);
  const dialog = required<HTMLDialogElement>(host, ".trend-dialog");
  const dialogBody = get("[data-body]");
  const detail = get(".trend-detail");
  const evidence = get("[data-evidence]");
  const queueHost = get(".trend-queue");
  const queue = mountQueue(queueHost, render, choose);
  let snapshot: TrendSnapshot | null = null;
  let status = "";
  let selection: Selection | null = null;
  let previous: Selection | null = null;
  let undo: Undo | null = null;
  let writing = false;
  let lastFocus: HTMLElement | null = null;
  let flagsScroll = { top: 0, left: 0 };

  function selected() {
    return snapshot?.series.find(s => s.id === selection?.id) ?? null;
  }

  function choose(id: string) {
    previous = null;
    if (selection?.id !== id) {
      selection = { id, flight: null, range: "lifetime" };
      detail.scrollTop = 0;
    }
    render();
    if (window.matchMedia("(max-width: 790px)").matches) detail.focus();
  }

  function closeDialogs() {
    dialog.close();
    for (const modal of document.querySelectorAll<HTMLDialogElement>(
      "dialog.trend-control[open], dialog[data-trend-flights][open]"
    )) modal.close();
  }

  function showDialog(flags: boolean) {
    get("#trend-dialog-heading").textContent = flags ? "All flags" : "How it works";
    dialog.toggleAttribute("data-table", flags);
    dialogBody.innerHTML = flags ? flagTable(snapshot?.series ?? []) : help;
    dialog.showModal();
    dialogBody.scrollTo(flags ? flagsScroll : { top: 0, left: 0 });
  }
  dialogBody.onscroll = () => {
    if (dialog.open && dialog.hasAttribute("data-table")) {
      flagsScroll = { top: dialogBody.scrollTop, left: dialogBody.scrollLeft };
    }
  };
  button("flags").onclick = () => showDialog(true);
  button("help").onclick = () => showDialog(false);
  button("close").onclick = () => dialog.close();
  button("updates").onclick = actions.updates;
  button("refresh").onclick = actions.retry;
  button("customize").onclick = () => control("customize");
  dialog.onclick = event => {
    const id = (event.target as Element).closest<HTMLButtonElement>("[data-series]")?.dataset.series;
    if (!id) return;
    dialog.close();
    choose(id);
    detail.focus({ preventScroll: true });
  };

  function returnToQueue(browse: boolean) {
    if (browse) queue.browse(snapshot?.series ?? []);
    const { rows } = inboxRows(snapshot?.series ?? [], queue.filters());
    const target = rows.find(s => s.id === (browse ? selection : previous)?.id) ?? rows[0];
    // Browsing a different aircraft should not replace a flight under inspection.
    if (!browse) {
      if (!target) selection = null;
      else if (target.id === previous?.id) selection = previous;
      else if (target.id !== selection?.id) selection = { id: target.id, flight: null, range: "lifetime" };
      previous = null;
    }
    if (target) queue.expand(target);
    render();
    const focus = queueHost.querySelector<HTMLElement>('.trend-row[aria-pressed="true"]') ??
      queueHost.querySelector<HTMLElement>(".trend-row") ??
      required<HTMLElement>(queueHost, "input");
    focus.focus();
  }
  button("return").onclick = () => returnToQueue(false);
  host.addEventListener("click", event => {
    if ((event.target as Element).closest("[data-browse]")) returnToQueue(true);
  });

  function control(kind: ControlKind, flightId?: string) {
    if (!snapshot?.revision || writing) return;
    if (flightId && selection && flightId !== selection.flight) {
      selection = { ...selection, flight: flightId };
      render();
    }
    const before = snapshot;
    const saved = selection;
    openControl(kind, {
      snapshot, series: selected(), selectedId: saved?.flight ?? null, actions,
      applied(edit, result) {
        if (snapshot?.root !== result.root || snapshot.output !== result.output) return;
        if (edit.kind === "equipment") {
          undo = { label: "equipment change", edit: { kind: "undoEquipment", id: edit.id }, selection: saved };
          selection = { id: edit.id, flight: edit.flightId, range: "since" };
        } else if (edit.kind === "rules") {
          undo = { label: "rule changes", edit: { kind: "rules", rules: before.rules }, selection: saved };
        } else if (edit.kind === "quality") {
          undo = { label: "exclusions", selection: saved,
            edit: { kind: "undoQuality", id: edit.id } };
        } else {
          undo = null;
        }
        render();
      },
    });
  }

  async function apply(edit: Edit, restore?: Undo) {
    if (writing || !snapshot?.revision) return;
    writing = true;
    try {
      const result = await actions.edit(snapshot, edit, false);
      if (snapshot?.root !== result.root || snapshot.output !== result.output) return;
      if (restore) {
        undo = null;
        selection = restore.selection;
        render();
        detail.focus({ preventScroll: true });
      }
    } catch (error) {
      actions.error(describeError(error));
    } finally {
      writing = false;
    }
  }
  button("undo").onclick = () => { if (undo) void apply(undo.edit, undo); };

  function showSeries(data: TrendSnapshot, series: Series, current: Selection) {
    const chart = chartWindow(series, current.range);
    if (chart.range !== current.range) selection = current = { ...current, range: chart.range };
    renderEvidence(evidence, {
      snapshot: data, series, selectedId: current.flight, ...chart,
      // A passive rescan or another aircraft's arrival can replace the snapshot
      // while the pilot is reading an unchanged series in a modal.
      isCurrent: () => selection === current && (snapshot === data ||
        (snapshot?.root === data.root && snapshot.output === data.output &&
          JSON.stringify(selected()) === JSON.stringify(series))),
      openReading: actions.openReading, control,
      selectFlight(flight) {
        selection = { ...current, flight };
        renderPoint();
      },
      selectSeries(id, flight) {
        previous = current;
        selection = { ...current, id, flight };
        render();
      },
      setRange(range) {
        selection = { ...current, range };
        renderPoint();
      },
      toggleReview() {
        void apply({ kind: "review", id: series.id, reviewed: series.unread });
      },
      undoEquipment() {
        const same = undo?.edit.kind === "undoEquipment" && undo.edit.id === series.id;
        void apply({ kind: "undoEquipment", id: series.id }, same && undo ? undo : undefined);
      },
    });
  }

  // Arrowing along a chart should not rebuild the fleet list or disturb its scroll.
  function renderPoint() {
    const current = selected();
    if (!snapshot || !selection || !current) return;
    const focused = evidence.contains(document.activeElement);
    const scroll = detail.scrollTop;
    showSeries(snapshot, current, selection);
    detail.scrollTop = scroll;
    if (focused) restoreFocus();
  }

  function heading() {
    const { series, fleet, checkedAt } = snapshot ?? {};
    const alerts = series?.filter(active).length ?? 0;
    const unread = series?.filter(s => s.unread).length ?? 0;
    get("[data-totals]").textContent = series && fleet ?
      `${fleet.aircraft.length} aircraft · ${fleet.flights.length} flight${fleet.flights.length === 1 ? "" : "s"} · ${alerts} active alert${alerts === 1 ? "" : "s"} · ` +
      `${unread} unread change${unread === 1 ? "" : "s"}` : "";
    get("[data-checked]").textContent = checkedAt ? "Last checked " + new Date(checkedAt).toLocaleString() : "";
    const incomplete = fleet && (fleet.errors.length || fleet.pending) ?
      `Incomplete analysis · ${fleet.pending} pending · ${fleet.errors.length} issue${fleet.errors.length === 1 ? "" : "s"}` : "";
    get("[data-status]").textContent = [status, incomplete].filter(Boolean).join(" · ");
    button("customize").disabled = !snapshot?.revision;
    button("flags").disabled = !snapshot;
    button("undo").hidden = !undo;
    button("undo").textContent = undo ? "Undo " + undo.label : "";
    get(".trend-notice").hidden = !status && !incomplete && !undo;
  }

  function restoreFocus(keepInView = false) {
    if (!lastFocus || !host.getClientRects().length) return;
    const key = lastFocus.dataset.trendFocus;
    const replacement = key && Array.from(host.querySelectorAll<HTMLElement>("[data-trend-focus]"))
      .find(el => el.dataset.trendFocus === key);
    const target = lastFocus.isConnected ? lastFocus : replacement || detail;
    target.focus({ preventScroll: true });
    if (keepInView && queueHost.contains(target)) target.scrollIntoView({ block: "nearest" });
  }
  host.addEventListener("focusin", event => {
    if (event.target instanceof HTMLElement && !dialog.contains(event.target)) lastFocus = event.target;
  });
  // A background refresh may have replaced the opener while a modal was inspecting a flight.
  document.addEventListener("close", event => {
    if (event.target instanceof HTMLDialogElement && document.activeElement === document.body &&
        lastFocus && !lastFocus.isConnected) restoreFocus();
  }, true);

  function render() {
    const focused = document.activeElement;
    const hadFocus = !!focused && host.contains(focused) && !dialog.contains(focused);
    // Aircraft can change rank during a scan. Follow visible focus only, so
    // scrolling away from a focused button still leaves the pilot in place.
    const keepInView = queue.focusInView();
    const detailScroll = detail.scrollTop;
    const series = snapshot?.series ?? [];
    if (!selection) {
      const first = inboxRows(series, queue.filters()).rows[0];
      if (first) selection = { id: first.id, flight: null, range: "lifetime" };
    }
    const current = selected();
    const rows = queue.render(series, selection?.id ?? null, snapshot?.rules.repeat ?? 3);
    const exception = get("[data-exception]");
    exception.hidden = !selection || (!!current && rows.includes(current));
    if (!exception.hidden) {
      required(exception, "span").textContent = current ?
        `Temporarily showing ${current.label} outside the current filters · ${statusLabel(current.status)}.` :
        "This sensor is no longer available in the current fleet.";
      button("return").textContent = rows.length ? "Return to list" : "Clear selection";
    }
    heading();
    if (snapshot && current && selection) showSeries(snapshot, current, selection);
    else evidence.innerHTML = `<div class="trend-empty"><h2>${!snapshot ? "Waiting for library data" :
      !series.length ? "No sensor data yet" : "No sensor selected"}</h2>
      <p>Monitoring continues automatically as recordings arrive.</p>${series.length ? browseButton : ""}</div>`;
    detail.scrollTop = detailScroll;
    if (hadFocus && !focused.isConnected) restoreFocus(keepInView);
  }

  render();
  return {
    setSnapshot(next, message) {
      status = message;
      if (snapshot === next) {
        heading();
        return;
      }
      if (snapshot && (snapshot.root !== next?.root || snapshot.output !== next.output)) {
        queue.reset("Changes");
        flagsScroll = { top: 0, left: 0 };
        selection = previous = undo = lastFocus = null;
        detail.scrollTop = 0;
        closeDialogs();
      } else if (undo?.edit.kind === "undoQuality") {
        const id = undo.edit.id;
        // The backend serializes omissions in sorted order.
        if (JSON.stringify(snapshot?.omitted[id] ?? []) !== JSON.stringify(next?.omitted[id] ?? [])) undo = null;
      } else if (snapshot?.revision === 0 && next?.revision && selection) {
        // The cached default selection may have been deleted or archived
        // while the app was closed. Do not strand the inbox on a dead row.
        const current = next.series.find(s => s.id === selection?.id);
        if (!current) {
          selection = previous = null;
          detail.scrollTop = 0;
        } else if (selection.flight && !current.points.some(p => p.flightId === selection?.flight)) {
          selection = { ...selection, flight: null };
        }
      }
      snapshot = next;
      queue.refresh(next?.fleet.aircraft ?? [], next?.series ?? []);
      if (dialog.open && dialog.hasAttribute("data-table")) {
        const focused = dialog.contains(document.activeElement);
        const key = (document.activeElement as HTMLElement | null)?.dataset.trendFocus;
        const top = dialogBody.scrollTop, left = dialogBody.scrollLeft;
        dialogBody.innerHTML = flagTable(next?.series ?? []);
        dialogBody.scrollTo(left, top);
        if (focused && key) {
          const target = Array.from(dialog.querySelectorAll<HTMLElement>("[data-trend-focus]"))
            .find(el => el.dataset.trendFocus === key);
          (target ?? button("close")).focus({ preventScroll: true });
        }
      }
      render();
    },
    hide: closeDialogs,
    show() {
      restoreFocus();
    },
    refreshUnits: render,
  };
}
