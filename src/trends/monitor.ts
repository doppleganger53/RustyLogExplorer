import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { describeError, icon, required } from "../ui";
import type { Preview, TrendActions, TrendSnapshot } from "./api";
import { mountTrends } from "./inbox";
import "./monitor.css";

interface Hooks {
  openReading: TrendActions["openReading"];
  settled: (root: string) => Promise<boolean>;
  reconcile: (root: string) => void;
  publish: (snapshot: TrendSnapshot) => void;
  review: TrendActions["review"];
  error: (text: string) => void;
}

const triggers = {
  library: "Library opened",
  refresh: "Full refresh",
  archive: "Archive updated",
  files: "Recordings changed",
  signal: "Library activity",
  history: "Logbooks or decisions changed",
  retry: "Retry after a read failure",
};
type Trigger = keyof typeof triggers;

function text<K extends keyof HTMLElementTagNameMap>(tag: K, content: string) {
  const el = document.createElement(tag);
  el.textContent = content;
  return el;
}

function summary(host: HTMLElement, data: TrendSnapshot, batch: TrendSnapshot, refreshing: boolean) {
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
  count("errors", fleet.errors.length, fleet.errors.length === 1 ? "Issue" : "Issues");
  const checked = text("p", `Last checked ${new Date(data.checkedAt).toLocaleString()} · ${fleet.files} file${fleet.files === 1 ? "" : "s"} · `);
  const reads = text("span", String(fleet.readCount));
  reads.dataset.trendReadCount = "";
  checked.append(reads, ` read · ${fleet.analyzed} analyzed this scan`);
  host.replaceChildren(
    checked,
    text("h3", `Latest update · ${changed.length} new or changed file${changed.length === 1 ? "" : "s"} · ${additions.length} added flight${additions.length === 1 ? "" : "s"}`), counts,
  );
  const flights = new Map(batch.fleet.flights.map(f => [f.id, f]));
  const sensors = new Map(batch.health.sensors.map(s => [s.id, s.label]));
  const labels = new Map(batch.health.findings.map(f => [f.id, sensors.get(f.sensorId) ?? f.title]));
  const changes = text("ul", "");
  for (const step of batch.changes) {
    const flight = flights.get(step.flightId);
    if (flight) changes.append(text("li",
      `${step.aircraft} · ${labels.get(step.seriesId) ?? "Sensor"} · ${flight.displayStart} · ${step.recovered ? "Recovered" : "Opened"}`));
  }
  if (changes.childElementCount) host.append(text("h3", "Trend changes during this update"), changes);
  if (fleet.pendingFlights.length) {
    const list = text("ul", "");
    for (const flight of fleet.pendingFlights) {
      const button = text("button", `${flight.aircraft} · ${flight.displayStart} · ${flight.duration}`);
      button.dataset.pendingId = flight.candidateId;
      button.disabled = refreshing;
      button.title = "Review in Flight Logs · " + flight.path;
      const item = text("li", "");
      item.append(button);
      list.append(item);
    }
    host.append(text("h3", "Review pending flights in Flight Logs"), list);
  }
  if (fleet.conflicts.length) {
    const list = text("ul", "");
    for (const item of fleet.conflicts) {
      list.append(text("li", `${item.aircraft} · ${item.displayStart} · ${item.selected ? "Source selected" : item.reason}`));
    }
    host.append(text("h3", "Conflicting recordings"), list);
  }
  if (fleet.incomplete.length) host.append(text("h3", "Incomplete aircraft"), text("p", fleet.incomplete.join(" · ")));
  for (const message of data.notices) host.append(text("p", message));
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
        item.pending && `${item.pending} pending`, item.duplicates && `${item.duplicates} duplicate${item.duplicates === 1 ? "" : "s"}`,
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
  const sources = required<HTMLButtonElement>(report, "[data-review-sources]");
  let root: string | null = null, output = readOutput();
  let epoch = 0, cacheEpoch = 0, timer = 0, retries = 0;
  let opening = false, fullRequested = false;
  let snapshot: TrendSnapshot | null = null, batch: TrendSnapshot | null = null;
  let status = "Open a library to start monitoring.";
  let lastTrigger = "";
  let running = false;
  let scanning = -1, cancelled = -1;
  let verifying = false, deferredSignal = false;

  function waitingForUpgrade() {
    return snapshot?.revision === 0 && !snapshot.checkedAt && snapshot.notices.length > 0;
  }

  function message() {
    if (snapshot?.revision !== 0) return status;
    const state = waitingForUpgrade() ? "Settings upgrade waiting for all aircraft to be readable" :
      snapshot.checkedAt ? "Cached Trends" : "Cached readings · Verifying previous library";
    return [state, "Read-only", status].filter(Boolean).join(" · ");
  }

  function showReport() {
    const focus = (document.activeElement as HTMLElement | null)?.dataset.pendingId;
    if (snapshot?.revision) summary(body, snapshot, batch ?? snapshot, running);
    else {
      body.replaceChildren();
      if (snapshot?.fleet.incomplete.length) {
        body.append(text("h3", "Incomplete aircraft"), text("p", snapshot.fleet.incomplete.join(" · ")));
      }
      for (const notice of snapshot?.notices ?? []) body.append(text("p", notice));
    }
    if (snapshot && lastTrigger) body.prepend(text("p", lastTrigger));
    if (message()) body.prepend(text("p", message()));
    required<HTMLButtonElement>(report, "[data-trend-review]").disabled = !snapshot?.revision || running;
    sources.hidden = !snapshot?.revision || !snapshot.fleet.conflicts.length;
    sources.disabled = running;
    required<HTMLButtonElement>(report, "[data-report-retry]").disabled = opening;
    if (!report.open) report.showModal();
    if (focus) ([...body.querySelectorAll<HTMLButtonElement>("[data-pending-id]")]
      .find(button => button.dataset.pendingId === focus) ?? required<HTMLButtonElement>(report, "form button"))
      .focus({ preventScroll: true });
  }
  function check(base: TrendSnapshot) {
    if (!base.revision || snapshot !== base) throw new Error("Flight history changed. Reopen the panel to try again.");
  }
  const actions: TrendActions = {
    openReading: hooks.openReading,
    review: hooks.review,
    async preview(base, edit) {
      check(base);
      const diff = await invoke<Preview>("trend_edit", { revision: base.revision, edit, preview: true });
      check(base);
      return diff;
    },
    async edit(base, edit, preview) {
      check(base);
      const result = await invoke<TrendSnapshot>("trend_edit", { revision: base.revision, edit, preview });
      check(base);
      snapshot = result;
      paint();
      return result;
    },
    updates: showReport,
    retry: () => { if (root) schedule(root, "refresh"); else location.hash = "library"; },
    error: hooks.error,
  };
  const inbox = mountTrends(host, actions);
  const cancel = required<HTMLButtonElement>(host, "[data-trend-cancel]");
  cancel.onclick = () => {
    if (!running || scanning !== epoch) return;
    // Keep this request's completion handler. A scan already committing must
    // deliver its result, and any deferred file notification still needs a probe.
    cancelled = epoch;
    running = fullRequested = false;
    void invoke("trend_cancel").catch(error => hooks.error(describeError(error)));
    status = "Refresh cancelled.";
    paint();
    required<HTMLButtonElement>(host, "[data-refresh]").focus();
  };
  updates.onclick = showReport;
  sources.onclick = () => {
    report.close();
    inbox.reviewSources();
  };
  function review(id?: string) {
    if (running || !snapshot?.revision) return;
    const target = snapshot.fleet.pendingFlights.find(item => !id || item.candidateId === id);
    if (id && !target) return;
    report.close();
    hooks.review(target?.aircraft, target?.candidateId);
  }
  body.onclick = event => {
    const id = (event.target as Element).closest<HTMLButtonElement>("[data-pending-id]")?.dataset.pendingId;
    if (id) review(id);
  };
  required<HTMLAnchorElement>(report, "a").onclick = () => report.close();
  required<HTMLButtonElement>(report, "[data-report-retry]").onclick = () => {
    report.close();
    actions.retry();
  };
  required<HTMLButtonElement>(report, "[data-trend-review]").onclick = () => review();

  let counted: TrendSnapshot | null = null;
  let refreshing: TrendSnapshot | null = null;
  function paint() {
    // A logbook save can finish before its new Trends revision arrives.
    // Keep browsing and selection live, but don't open a draft or trace
    // against a snapshot that is already being superseded. Reuse this
    // read-only view across progress ticks so focus and scrolling stay put.
    if (snapshot?.revision && running) {
      if (!refreshing || counted !== snapshot) refreshing = { ...snapshot, revision: 0 };
    } else refreshing = null;
    inbox.setSnapshot(refreshing ?? snapshot, refreshing ? message() + " · Read-only" : message());
    const unread = snapshot?.health.unread ?? 0;
    badge.hidden = !unread;
    badge.textContent = String(unread);
    badge.title = `${unread} unread Critical or Investigate incident${unread === 1 ? "" : "s"}`;
    const counts = required<HTMLElement>(shortcut, "small");
    if (snapshot && counted !== snapshot) {
      const totals = inbox.activeCounts();
      counts.replaceChildren(
        text("span", totals.critical + " Critical"), text("span", totals.investigate + " Investigate"),
        text("span", totals.watch + " Watch"),
      );
    } else if (!snapshot) counts.textContent = message();
    counted = snapshot;
    updates.dataset.cached = String(snapshot?.revision === 0 && !waitingForUpgrade());
    updates.dataset.ready = String(!!snapshot?.revision && !running);
    updates.classList.toggle("is-busy", running);
    const conflicts = snapshot?.fleet.conflicts.filter(item => !item.selected).length ?? 0;
    updates.classList.toggle("has-issues", !running && !!(snapshot?.fleet.errors.length || snapshot?.fleet.pending ||
      conflicts || snapshot?.fleet.incomplete.length || snapshot?.notices.length || (root && status)));
    const issues = snapshot?.fleet.errors.length ?? 0;
    updates.title = message() || `Library updates · ${snapshot?.fleet.pending || 0} pending · ${conflicts} unresolved · ${issues} issue${issues === 1 ? "" : "s"}`;
    updates.setAttribute("aria-label", updates.title);
    cancel.hidden = !running || scanning !== epoch;
    required<HTMLButtonElement>(host, "[data-refresh]").disabled = opening;
    if (report.open) showReport();
  }

  async function scan(path: string, request: number, trigger: Trigger) {
    if (!await hooks.settled(path) || request !== epoch) return;
    scanning = request;
    cancel.hidden = !running;
    const full = fullRequested;
    const progress = new Channel<[number, number]>();
    progress.onmessage = ([done, total]) => {
      if (request !== epoch || !running) return;
      if (!full && snapshot?.checkedAt) return;
      status = `${full ? triggers.refresh : triggers[trigger]} · ${full ? "Verifying recordings" : "Checking file details"} · ${done} of ${total}`;
      paint();
    };
    try {
      const next = await invoke<TrendSnapshot>("trend_refresh", {
        root: path, output, progress, full, activity: trigger === "signal",
      });
      if (request !== epoch) return;
      fullRequested = false;
      if (verifying && next.revision && snapshot?.revision === next.revision) {
        // An unrelated write caused a native notification. No changed
        // recording, so do not flash progress or redraw the pilot's view.
        if (next.fleet.updates.some(file => file.retryable)) retryLater(path, "recording");
        return;
      }
      if (next.revision && (!batch || next.fleet.libraryChanged || next.added.length || next.changes.length)) batch = next;
      snapshot = next;
      output = next.output;
      running = false;
      lastTrigger = full && trigger !== "retry" ? triggers.refresh : triggers[trigger];
      status = "";
      paint();
      if (next.revision) hooks.publish(next);
      if (trigger === "files" || next.fleet.libraryChanged) hooks.reconcile(path);
      if (next.fleet.updates.some(file => file.retryable)) retryLater(path, "recording");
      else retries = 0;
    } catch (error) {
      if (request !== epoch || cancelled === request) return;
      running = false;
      status = "Automatic update incomplete. " + describeError(error);
      const blocked = error && typeof error === "object" && "kind" in error && error.kind === "blocked";
      status += blocked ? " Waiting for logbook access…" : retries < 3 ? " Retrying…" : " Use Full refresh to try again.";
      if (!blocked && retries >= 3) fullRequested = false;
      paint();
      if (trigger === "files") hooks.reconcile(path);
      if (blocked) retryLater(path, "book");
      else if (retries < 3) retryLater(path, null);
    } finally {
      if (request === epoch) {
        scanning = -1;
        verifying = false;
        if (deferredSignal) {
          deferredSignal = false;
          schedule(path, "signal");
        }
      }
    }
  }

  function retryLater(path: string, probe: "recording" | "book" | null) {
    const request = epoch;
    const delay = Math.min(300000, 5000 * 3 ** Math.min(retries, 4));
    timer = window.setTimeout(async () => {
      if (request !== epoch) return;
      if (probe) {
        // Revision zero probes the in-memory scan during a deferred upgrade.
        // Only a blocked logbook uses a null revision.
        const revision = probe === "book" ? null : snapshot?.revision;
        const ready = await invoke<boolean>("trend_retry_ready", { revision }).catch(() => false);
        if (request !== epoch) return;
        if (!ready) {
          retries++;
          retryLater(path, probe);
          return;
        }
      }
      retries++;
      schedule(path, "retry");
    }, delay);
  }

  function stopScan() {
    epoch++;
    retries = 0;
    opening = fullRequested = false;
    window.clearTimeout(timer);
    if ((running || verifying) && isTauri()) void invoke("trend_cancel").catch(() => {});
    running = false;
    verifying = deferredSignal = false;
  }

  function invalidate() {
    stopScan();
    cacheEpoch++;
    lastTrigger = "";
    snapshot = batch = null;
    if (report.open) report.close();
    status = "Waiting for the active library…";
    paint();
  }

  // Read the display snapshot in parallel with directory enumeration. An
  // older folder's reply must never replace a newer scope or live result.
  function restore(path: string, folder: string | null) {
    const request = ++cacheEpoch;
    void invoke<TrendSnapshot | null>("trend_cached", { root: path, output: folder }).then(cached => {
      if (request !== cacheEpoch || snapshot || !cached || cached.revision !== 0 ||
          root !== path || output !== folder || cached.root !== path || (folder && cached.output !== folder)) return;
      snapshot = cached;
      paint();
    }).catch(() => {}); // The live scan also works with a cold or unreadable cache.
  }

  function beginOpen(path: string) {
    const previous = root;
    if (previous === path && snapshot?.revision) return () => {};
    invalidate();
    root = path;
    opening = running = true;
    status = "Opening library…";
    paint();
    restore(path, output);
    return () => {
      if (!opening || root !== path) return;
      invalidate();
      root = null;
      if (previous) schedule(previous, "library");
    };
  }

  function schedule(path: string, trigger: Trigger, folder = output) {
    if (!isTauri()) return;
    if ((trigger === "signal" || trigger === "files") && path !== root) return;
    if (opening && trigger !== "library") {
      if (trigger === "history" && folder !== output) {
        output = folder;
        snapshot = null;
        paint();
        restore(path, folder);
      }
      return;
    }
    opening = false;
    if (trigger === "signal" && root === path && (running || verifying)) {
      deferredSignal = true;
      return;
    }
    if (path !== root || folder !== output) {
      invalidate();
      restore(path, folder);
    } else if (running || verifying) {
      // Stop superseded work now, before the debounce and library readiness wait.
      void invoke("trend_cancel").catch(() => {});
    }
    if (trigger !== "retry" && trigger !== "signal") retries = 0;
    root = path;
    output = folder;
    window.clearTimeout(timer);
    const request = ++epoch;
    if (trigger === "refresh") fullRequested = true;
    verifying = trigger === "signal" && !!snapshot && !status;
    running = !verifying;
    if (running) {
      status = fullRequested ? "Verifying all recordings…" : "Checking for changes…";
      paint();
    }
    timer = window.setTimeout(() => void scan(path, request, trigger), 150);
  }
  paint();
  return {
    opening: beginOpen,
    invalidate,
    schedule,
    onChange(folder: string | null) {
      if (root) schedule(root, "history", folder);
      else output = folder;
    },
    snapshot: () => snapshot?.revision ? snapshot : null,
    show: inbox.show,
    hide: inbox.hide,
    refreshUnits: inbox.refreshUnits,
  };
}

export const updatesButton = `<button type="button" data-trend-updates>${icon("reset")}</button>`;
export const reportMarkup = `<dialog class="trend-report" data-trend-report aria-labelledby="trend-update-heading">
  <form method="dialog"><h2 id="trend-update-heading">Library updates</h2><button class="open-button">Close</button></form>
  <div data-report-body></div>
  <p>Accepted flights count immediately in the app. Save explicitly in Flight Logs to update Markdown logbooks.</p>
  <div class="trend-report-actions"><button class="open-button" data-report-retry>Full refresh</button>
  <button class="open-button" data-review-sources hidden>Review sources</button>
  <button class="open-button" data-trend-review>Review flights</button>
  <a class="open-button" href="#trends">Trends</a></div>
</dialog>`;
