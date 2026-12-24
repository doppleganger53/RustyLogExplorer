import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { describeError, icon, required } from "../ui";
import type { TrendActions, TrendSnapshot } from "./api";
import { mountTrends } from "./inbox";
import { statusLabel } from "./list-model";
import "./monitor.css";

interface Hooks {
  settled: (root: string) => Promise<boolean>;
  reconcile: (root: string) => void;
  publish: (snapshot: TrendSnapshot) => void;
  review: () => void;
  error: (text: string) => void;
}

function text<K extends keyof HTMLElementTagNameMap>(tag: K, content: string) {
  const el = document.createElement(tag);
  el.textContent = content;
  return el;
}

function summary(host: HTMLElement, data: TrendSnapshot, batch: TrendSnapshot) {
  const { fleet } = data;
  const ids = new Set(batch.added);
  const additions = batch.fleet.flights.filter(f => ids.has(f.id));
  const changed = batch.fleet.updates.filter(u => u.changed);
  const counts = document.createElement("div");
  counts.className = "trend-stats";
  function count(key: string, value: number, label: string) {
    const stat = text("div", label);
    const number = text("strong", String(value));
    number.setAttribute("data-trend-" + key, "");
    stat.prepend(number);
    counts.append(stat);
  }
  count("automatic", additions.filter(f => !f.manual).length, "Automatic additions");
  count("duplicates", batch.fleet.duplicates, "Duplicate intervals");
  count("manual", fleet.manual, "Manual decisions");
  count("pending", fleet.pending, "Need review");
  count("errors", fleet.errors.length, "Issues");
  host.replaceChildren(
    text("p", `Last checked ${new Date(data.checkedAt).toLocaleString()} · ${fleet.files} files · ${fleet.analyzed} analyzed this scan`),
    text("h3", `Latest update · ${changed.length} new or changed files · ${additions.length} added flights`), counts,
  );
  const flights = new Map(batch.fleet.flights.map(f => [f.id, f]));
  const labels = new Map(batch.series.map(s => [s.id, s.label]));
  const changes = text("ul", "");
  for (const step of batch.changes) {
    const flight = flights.get(step.flightId);
    if (flight) changes.append(text("li",
      `${step.aircraft} · ${labels.get(step.seriesId)} · ${flight.displayStart} · ${statusLabel(step.recovered ? "recovered" : "new")}`));
  }
  if (changes.childElementCount) host.append(text("h3", "Trend changes during this update"), changes);
  if (fleet.errors.length) {
    const errors = text("ul", "");
    for (const problem of fleet.errors) errors.append(text("li", problem));
    host.append(text("h3", "Issues"), errors);
  }
  const details = text("details", "");
  const files = new Map(changed.map(u => [u.path, u]));
  for (const file of fleet.updates) files.set(file.path, file);
  if (files.size) {
    details.append(text("summary", "Recording details"));
    const list = text("ul", "");
    for (const item of files.values()) {
      const outcome = [
        item.automatic && `${item.automatic} automatic`, item.manual && `${item.manual} manual`,
        item.pending && `${item.pending} pending`, item.duplicates && `${item.duplicates} duplicates`,
        item.error,
      ].filter(Boolean).join(" · ");
      list.append(text("li", `${item.aircraft} · ${item.path} — ${outcome || "No eligible flight"}`));
    }
    details.append(list);
    host.append(details);
  }
}

function readOutput() {
  try { return localStorage.getItem("rusty-log-explorer.flight-log-output"); }
  catch { return null; }
}

// Trends lives outside the lazy logbook workspace so a freshly copied flight
// can surface before the pilot has visited either page.
export function monitorFleet(app: HTMLElement, hooks: Hooks) {
  const host = required<HTMLElement>(app, "[data-trends-page]");
  const shortcut = required<HTMLAnchorElement>(app, "[data-trend-shortcut]");
  const badge = required<HTMLElement>(app, "[data-trend-badge]");
  const updates = required<HTMLButtonElement>(app, "[data-trend-updates]");
  const report = required<HTMLDialogElement>(app, "[data-trend-report]");
  const body = required<HTMLElement>(report, "[data-report-body]");
  let root: string | null = null, output = readOutput();
  let epoch = 0, timer = 0, delay = 5000;
  let snapshot: TrendSnapshot | null = null, batch: TrendSnapshot | null = null;
  let status = "Open a library to start monitoring.";
  let running = false;

  function showReport() {
    if (snapshot) summary(body, snapshot, batch ?? snapshot);
    else body.replaceChildren();
    if (status) body.prepend(text("p", status));
    required<HTMLButtonElement>(report, "[data-trend-review]").disabled = !snapshot;
    if (!report.open) report.showModal();
  }
  const actions: TrendActions = {
    async edit(base, edit, preview) {
      if (snapshot?.revision !== base.revision) throw new Error("Flight history changed. Reopen the panel to try again.");
      const result = await invoke<TrendSnapshot>("trend_edit", { revision: base.revision, edit, preview });
      if (snapshot?.revision !== base.revision) throw new Error("Flight history changed. Reopen the panel to try again.");
      if (!preview) {
        snapshot = result;
        paint();
      }
      return result;
    },
    updates: showReport,
    retry: () => { if (root) schedule(root, false); else location.hash = "library"; },
    error: hooks.error,
  };
  const inbox = mountTrends(host, actions);
  updates.onclick = showReport;
  required<HTMLAnchorElement>(report, "a").onclick = () => report.close();
  required<HTMLButtonElement>(report, "[data-report-retry]").onclick = () => {
    report.close();
    actions.retry();
  };
  required<HTMLButtonElement>(report, "[data-trend-review]").onclick = () => {
    report.close();
    hooks.review();
  };

  function paint() {
    const series = snapshot?.series ?? [];
    const unread = series.filter(s => s.unread).length;
    badge.hidden = !unread;
    badge.textContent = String(unread);
    const count = (state: string) => series.filter(s => s.status === state).length;
    const counts = required<HTMLElement>(shortcut, "small");
    if (snapshot) {
      counts.replaceChildren(
        text("span", count("new") + " new"), text("span", count("ongoing") + " ongoing"),
        text("span", count("recovered") + " back in range"),
      );
    } else counts.textContent = status;
    updates.dataset.ready = String(!!snapshot && !running);
    updates.classList.toggle("is-busy", running);
    updates.classList.toggle("has-issues", !running && !!(snapshot?.fleet.errors.length || snapshot?.fleet.pending || (root && status)));
    updates.title = status || `Library updates · ${snapshot?.fleet.pending || 0} pending · ${snapshot?.fleet.errors.length || 0} issues`;
    updates.setAttribute("aria-label", updates.title);
    inbox.setSnapshot(snapshot, status);
    if (report.open) showReport();
  }

  async function scan(path: string, request: number, passive: boolean) {
    if (!await hooks.settled(path) || request !== epoch) return;
    const progress = new Channel<[number, number]>();
    progress.onmessage = ([done, total]) => {
      if (request !== epoch || !running) return;
      status = `Checking recordings · ${done} of ${total}`;
      paint();
    };
    try {
      const next = await invoke<TrendSnapshot>("trend_refresh", { root: path, output, progress });
      if (request !== epoch) return;
      if (!batch || next.fleet.libraryChanged || next.added.length || next.changes.length) batch = next;
      snapshot = next;
      output = next.output;
      running = false;
      status = "";
      paint();
      hooks.publish(next);
      if (passive || next.fleet.libraryChanged) hooks.reconcile(path);
      // Retry transient read failures without tight loops on damaged files.
      if (next.fleet.updates.some(file => file.error)) retryLater(path);
      else delay = 5000;
    } catch (error) {
      if (request !== epoch) return;
      running = false;
      status = "Automatic update incomplete. Retrying… " + describeError(error);
      paint();
      if (passive) hooks.reconcile(path);
      retryLater(path);
    }
  }

  function retryLater(path: string) {
    timer = window.setTimeout(() => schedule(path, false), delay);
    delay = Math.min(300000, delay * 3);
  }

  function invalidate() {
    epoch++;
    window.clearTimeout(timer);
    if (running && isTauri()) void invoke("trend_cancel").catch(() => {});
    running = false;
    snapshot = batch = null;
    if (report.open) report.close();
    status = "Waiting for the active library…";
    paint();
  }

  function schedule(path: string, passive: boolean, folder = output) {
    if (!isTauri()) return;
    if (path !== root || folder !== output) {
      invalidate();
      delay = 5000;
    }
    root = path;
    output = folder;
    window.clearTimeout(timer);
    const request = ++epoch;
    running = true;
    status = "Checking flight history…";
    paint();
    timer = window.setTimeout(() => void scan(path, request, passive), 150);
  }
  paint();
  return {
    invalidate,
    schedule,
    onChange(folder: string | null) {
      if (root) schedule(root, false, folder);
      else output = folder;
    },
    snapshot: () => snapshot,
    show: inbox.show,
    refreshUnits: inbox.refreshUnits,
  };
}

export const updatesButton = `<button type="button" data-trend-updates>${icon("reset")}</button>`;
export const reportMarkup = `<dialog class="trend-report" data-trend-report aria-labelledby="trend-update-heading">
  <form method="dialog"><h2 id="trend-update-heading">Library updates</h2><button class="open-button">Close</button></form>
  <div data-report-body></div>
  <p>Accepted flights count immediately in the app. Save explicitly in Flight Logs to update Markdown logbooks.</p>
  <div class="trend-report-actions"><button class="open-button" data-report-retry>Refresh</button>
  <button class="open-button" data-trend-review>Review flights</button>
  <a class="open-button" href="#trends">Trends</a></div>
</dialog>`;
