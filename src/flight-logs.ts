import { isTauri } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  flightLogs, isStaleReviewError, type CandidateSource, type Catalog, type Decision, type Logbook, type MetricOverrides,
  type Review, type Settings,
} from "./flight-log-api";
import { describeError, required } from "./ui";
import { metricColumns, reviewEvidence } from "./flight-log-units";
import { mountHistory } from "./flight-history/workspace";
import type { TrendSnapshot } from "./trends/api";
import { renderRefresh, selectedReady, type RefreshSelection } from "./flight-history/refresh";
import "./flight-logs.css";

const outputKey = "rusty-log-explorer.flight-log-output";
const fileName = (path: string) => path.split(/[/\\]/).at(-1) ?? path;

export interface OpenedFlight {
  source: CandidateSource;
  sourceLabel: string;
  label: string;
  origin: { kind: "review" } | { kind: "logbook"; aircraft: string; path: string; rowKey: string };
}

interface ReviewRecovery {
  rebuild: boolean;
  message: string;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendCells(row: HTMLTableRowElement, values: string[]): void {
  for (const value of values) row.append(element("td", value));
}

function table(headers: string[], rows: string[][]): HTMLTableElement {
  const node = element("table");
  const header = node.createTHead().insertRow();
  for (const label of headers) {
    const cell = element("th", label);
    cell.scope = "col";
    header.append(cell);
  }
  const body = node.createTBody();
  for (const values of rows) appendCells(body.insertRow(), values);
  return node;
}

export function mountFlightLogs(
  host: HTMLElement,
  openSource: (flight: OpenedFlight) => Promise<void>,
  refreshLibrary: () => void,
  onChange: (output: string | null) => void,
) {
  host.innerHTML = `
    <header class="logbook-heading">
      <div><h1 tabindex="-1">Flight Logs</h1><p data-log-library></p></div>
      <a href="#trends" class="group-action">Trends</a>
      <button type="button" class="group-action" data-log-pending hidden>Needs review</button>
      <button type="button" class="group-action" data-history-manage>Manage logbooks</button>
      <button type="button" class="group-action" data-history-home hidden>Back to history</button>
      <a href="#library" class="group-action">Open library</a>
      <button type="button" class="group-action" data-log-output>Choose output folder…</button>
    </header>
    <p class="logbook-path" data-log-output-path></p>
    <div class="logbook-tools logbook-activity">
      <p role="status" class="logbook-status" data-log-status></p>
      <span data-log-elapsed aria-hidden="true" hidden></span>
      <progress aria-label="Flight log progress" data-review-progress hidden></progress>
      <button type="button" class="group-action" data-cancel-review hidden disabled>Cancel review</button>
    </div>
    <div data-history-host></div>
    <fieldset hidden class="logbook-workspace" data-log-workspace>
      <legend class="visually-hidden">Flight log tools</legend>
      <aside class="logbook-sidebar" data-refresh-panel hidden>
        <h2>Aircraft</h2>
        <div class="logbook-tools">
          <button type="button" class="group-action" data-refresh-filter="all">All</button>
          <button type="button" class="group-action" data-refresh-filter="books">Existing books</button>
          <button type="button" class="group-action" data-refresh-filter="none">None</button>
        </div>
        <p>Check to save. Select a name to review.</p>
        <div data-refresh-list></div>
      </aside>
      <aside class="logbook-sidebar" data-management-sidebar>
        <h2>Aircraft to review</h2>
        <div class="logbook-tools">
          <button type="button" class="group-action" data-select-all>Select all</button>
          <button type="button" class="group-action" data-select-none>Select none</button>
        </div>
        <div data-log-aircraft class="logbook-aircraft"></div>
        <button type="button" class="primary-button" data-review-flights>Review flights</button>
        <button type="button" class="group-action" data-review-rebuild>Review rebuild…</button>
        <details data-metric-settings>
          <summary>Telemetry settings</summary>
          <label>Aircraft<select data-metric-aircraft></select></label>
          <form data-metric-form hidden>
            <label><input type="checkbox" data-metric-inherit> Use defaults for this aircraft</label>
            <label>Maximum items, one header per line<textarea rows="3" data-max-items></textarea></label>
            <label>Excluded items, one header per line<textarea rows="3" data-exclude-items></textarea></label>
            <label><input type="checkbox" data-auto-vfr> Capture VFR minimums</label>
            <label><input type="checkbox" data-auto-temperatures> Capture temperature maxima</label>
            <label><input type="checkbox" data-auto-servo> Capture paired servo-current maxima</label>
            <button class="group-action">Save telemetry settings</button>
          </form>
        </details>
      </aside>
      <div class="logbook-content">
        <section class="logbook-section" data-flight-review hidden>
          <div class="logbook-section-head">
            <h2 data-review-heading>Flight review</h2>
            <label><input type="checkbox" data-pending-only> Pending decisions only</label>
          </div>
          <div>
            <p data-review-count tabindex="-1" aria-describedby="flight-log-rebuild-notice"></p>
            <p id="flight-log-rebuild-notice" data-rebuild-notice role="status" class="logbook-blocker"></p>
          </div>
          <div data-refresh-detail hidden>
            <p>Decisions are remembered immediately, even when unchecked. Choose Decide later to hold this aircraft. Change any decision here. Save writes only checked, ready logbooks.</p>
            <div class="logbook-tools">
              <strong role="status" data-refresh-summary></strong>
              <button type="button" class="primary-button" data-refresh-save>Save ready aircraft</button>
            </div>
            <p data-refresh-targets></p>
            <h3 data-refresh-title></h3>
            <div class="logbook-blocker" data-refresh-warning></div>
            <button type="button" class="group-action" data-refresh-rebuild>Review rebuild for this aircraft…</button>
          </div>
          <div class="logbook-scroll" data-review-candidates></div>
          <div data-review-plans></div>
          <details><summary>Recording analysis</summary><ul data-source-reports></ul></details>
          <div class="logbook-tools">
            <button type="button" class="primary-button" data-save-flights>Save reviewed flights</button>
            <button type="button" class="primary-button" data-approve-rebuild aria-describedby="flight-log-rebuild-notice">Review proposed rebuild…</button>
            <button type="button" class="group-action" data-review-archive>Archive non-flight logs…</button>
          </div>
        </section>
        <section class="logbook-section" data-management-books>
          <div class="logbook-section-head">
            <h2>Maintained logbooks</h2>
            <div class="logbook-tools">
              <label class="visually-hidden" for="flight-log-book">Logbook</label>
              <select id="flight-log-book" data-logbook-select></select>
              <button type="button" class="group-action" data-logbook-refresh>Refresh logs</button>
              <button type="button" class="group-action" data-logbook-export>Export CSV…</button>
            </div>
          </div>
          <div class="logbook-scroll" data-logbook-table></div>
          <form class="logbook-notes" data-notes-form hidden>
            <label for="flight-log-notes">Pilot notes for flight <span data-note-flight></span></label>
            <textarea id="flight-log-notes" rows="3" data-pilot-notes></textarea>
            <div class="logbook-tools">
              <button class="primary-button" data-save-notes>Save pilot notes</button>
              <button type="button" class="group-action" data-cancel-notes>Cancel</button>
            </div>
          </form>
        </section>
      </div>
    </fieldset>
    <dialog class="logbook-dialog" data-logbook-dialog aria-labelledby="logbook-dialog-heading">
      <div class="logbook-dialog-inner">
        <h2 id="logbook-dialog-heading"></h2>
        <div data-logbook-dialog-body></div>
        <div class="logbook-tools">
          <button type="button" class="group-action" data-logbook-dialog-cancel>Cancel</button>
          <button type="button" class="primary-button" data-logbook-dialog-confirm></button>
        </div>
      </div>
    </dialog>`;

  const find = <E extends HTMLElement = HTMLElement>(selector: string) => required<E>(host, selector);
  const button = (selector: string) => find<HTMLButtonElement>(selector);
  const input = (selector: string) => find<HTMLInputElement>(selector);
  const textArea = (selector: string) => find<HTMLTextAreaElement>(selector);
  const select = (selector: string) => find<HTMLSelectElement>(selector);
  const workspace = find<HTMLFieldSetElement>("[data-log-workspace]");
  const status = find("[data-log-status]");
  const cancelReview = button("[data-cancel-review]");
  const reviewProgress = required<HTMLProgressElement>(host, "[data-review-progress]");
  const elapsed = find("[data-log-elapsed]");
  const bookSelect = select("[data-logbook-select]");
  const metricAircraft = select("[data-metric-aircraft]");
  const pendingOnly = input("[data-pending-only]");
  const ownerDocument = host.ownerDocument;
  const dialog = find<HTMLDialogElement>("[data-logbook-dialog]");
  const confirmButton = button("[data-logbook-dialog-confirm]");
  const notesForm = find<HTMLFormElement>("[data-notes-form]");
  const pilotNotes = textArea("[data-pilot-notes]");
  const metricForm = find<HTMLFormElement>("[data-metric-form]");
  const inheritMetrics = input("[data-metric-inherit]");

  let root: string | null = null;
  let output: string | null = null;
  let catalog: Catalog | null = null;
  let catalogRoot: string | null = null;
  let document: Logbook | null = null;
  let notesRow: number | null = null;
  let originalNotes = "";
  let review: Review | null = null;
  let reviewRecovery: ReviewRecovery | null = null;
  let contextRevision = 0;
  let reviewRequest = 0;
  let reviewing: { request: number; revision: number; started: boolean; cancelling: boolean } | null = null;
  let metricSettings: Settings | null = null;
  let busy = false;
  let refreshPending = false;
  let reviewUpdatesPending: [aircraft?: string, candidateId?: string] | null = null;
  let returnTarget: OpenedFlight | null = null;
  let confirmAction: (() => void) | null = null;
  const selected = new Set<string>();
  const home = find("[data-history-host]");
  const manage = button("[data-history-manage]");
  const back = button("[data-history-home]");
  const pending = button("[data-log-pending]");
  pending.onclick = () => reviewUpdates();
  let waitingFiles: string[] = [];
  let fleetKey = "";
  let queuedFleet: TrendSnapshot | null = null;
  let refresh: RefreshSelection | null = null;
  const history = mountHistory(home, {
    onBookSaved(book) {
      if (bookSelect.value === book.aircraft) setDocument(book);
      setReview(null);
    },
    refreshBackups(aircraft) {
      handle(() => reviewBackups(aircraft, new Set([aircraft])), "Finding aircraft in your backups…");
    },
  });

  async function reviewBackups(aircraft: string, selection: Set<string>) {
    if (!root || !output) return;
    const revision = contextRevision;
    const latest = await flightLogs.catalog(root, output);
    if (revision !== contextRevision) return;
    const active = latest.aircraft.includes(aircraft) ? aircraft : latest.aircraft[0];
    if (!active) { notice("No active aircraft recordings to review."); return; }
    const checked = new Set(latest.aircraft.filter(name => selection.has(name)));
    await startReview(false, latest.aircraft, { catalog: latest, active, checked });
  }

  function focusPending(aircraft?: string, candidateId?: string) {
    if (host.hidden || !review) return;
    const index = review.candidates.findIndex(c => c.decision === "pending"
      && (!aircraft || c.aircraft === aircraft) && (!candidateId || c.id === candidateId));
    if (index < 0) {
      find("[data-review-count]").focus();
      notice(aircraft || candidateId ? "The selected flight is no longer pending. Refresh Trends to check for updates."
        : "No pending flights in this review. Check Recording analysis for other issues.");
      return;
    }
    if (refresh && refresh.active !== review.candidates[index].aircraft) {
      refresh.active = review.candidates[index].aircraft;
      setReview(review);
    }
    focusDecision(review, index);
  }

  function reviewUpdates(aircraft?: string, candidateId?: string) {
    // Entry from the global update panel can precede initial catalog discovery.
    if (busy) { reviewUpdatesPending = [aircraft, candidateId]; return; }
    const focus = () => focusPending(aircraft, candidateId);
    if (review) {
      showHome(false);
      const known = new Set(review.candidates.filter(c => c.decision === "pending").map(c => c.relativePath));
      const missing = aircraft || candidateId
        ? !review.candidates.some(c => (!aircraft || c.aircraft === aircraft) && (!candidateId || c.id === candidateId))
        : waitingFiles.some(path => !known.has(path));
      if (missing) {
        if (hasDraftNotes()) {
          notice("Save or cancel the draft pilot notes before refreshing this review.");
          pilotNotes.focus();
          return;
        }
        const keep = new Set(refresh?.checked ?? []);
        const active = aircraft ?? refresh?.active ?? "";
        ask("New recordings need review", "Review latest flights", element("p",
          "The open review does not cover all pending flights. Refreshing replaces this plan and keeps remembered decisions. Cancel to finish the current plan first."),
          () => void handle(() => reviewBackups(active, keep), "Finding new flights…")?.then(focus));
        return;
      }
      focus();
      return;
    }
    if (hasDraftNotes()) {
      notice("Save or cancel the draft pilot notes before reviewing library updates.");
      pilotNotes.focus();
      return;
    }
    if (!currentCatalog()) { notice("Choose a logbook folder and open a library to review updates."); return; }
    void handle(() => reviewBackups(aircraft ?? "", new Set()), "Finding aircraft in your backups…")?.then(focus);
  }

  function currentCatalog() {
    return catalog && catalogRoot === root && catalog.outputDir === output;
  }

  function fleetUpdated(snapshot: TrendSnapshot, initial = false) {
    if (snapshot.root !== root) return;
    if (!currentCatalog()) {
      queuedFleet = snapshot;
      return;
    }
    if (snapshot.output !== output) return;
    const { fleet } = snapshot;
    waitingFiles = fleet.updates.filter(f => f.pending > 0).map(f => f.path);
    pending.hidden = !fleet.pending;
    pending.textContent = `Needs review (${fleet.pending})`;
    // Rule and review-state edits also publish snapshots. Re-read history only
    // when recordings or eligibility changed. Leave the active save plan intact.
    const key = JSON.stringify([fleet.aircraft, fleet.flights, fleet.pending, fleet.errors, fleet.duplicates]);
    if (key === fleetKey && !fleet.libraryChanged) return;
    fleetKey = key;
    if (!initial) history.updateFleet(fleet);
  }

  function showHistory() {
    if (!home.hidden && currentCatalog()) history.show();
  }

  function showHome(show: boolean) {
    home.hidden = manage.hidden = !show;
    workspace.hidden = back.hidden = show;
    host.scrollTop = 0;
    if (show) showHistory();
  }

  manage.onclick = () => {
    showHome(false);
    back.focus();
  };
  back.onclick = () => afterNotes(() => {
    // A subset preview must never turn into a global save when management opens.
    if (refresh) setReview(null);
    showHome(true);
    manage.focus();
  });
  button("[data-refresh-save]").onclick = () => {
    if (review && refresh) updateBooks(review, false, selectedReady(review, refresh));
  };
  button("[data-refresh-rebuild]").onclick = () => {
    if (!refresh) return;
    const { active } = refresh;
    handle(() => startReview(true, [active]), "Preparing rebuild review…");
  };
  try { output = localStorage.getItem(outputKey); } catch { /* Picker is still available. */ }

  // Redraw only the measurements. Reopening a book or a review would discard
  // draft notes, decisions, expanded plans and source navigation state.
  const redraw = new WeakMap<HTMLElement, () => void>();
  function bindUnits(node: HTMLElement, render: () => void) {
    node.dataset.logbookReading = "";
    redraw.set(node, render);
    render();
  }

  function metricTable(headers: string[], rows: string[][]) {
    const grid = table(headers, rows);
    const caption = grid.createCaption();
    caption.textContent = "Saved logbooks and CSV exports keep recorded values and units.";
    bindUnits(grid, () => {
      const columns = metricColumns(headers, rows);
      caption.hidden = !columns.some(column => column.changed);
      for (const { index, heading, values, changed } of columns) {
        const cell = grid.tHead!.rows[0].cells[index];
        cell.textContent = heading;
        cell.title = headers[index];
        values.forEach((value, row) => {
          const cell = grid.tBodies[0].rows[row].cells[index];
          cell.textContent = value;
          cell.title = changed && rows[row][index] ? `${headers[index]} · ${rows[row][index]}` : "";
        });
      }
    });
    return grid;
  }

  function notice(message: string): void {
    status.textContent = message || reviewRecovery?.message || "";
  }

  function setReviewRecovery(next: ReviewRecovery | null): void {
    reviewRecovery = next;
    updateReviewButtons();
    notice("");
  }

  function handle(action: () => Promise<void>, progress?: string): Promise<void> | undefined {
    if (busy) return;
    busy = true;
    workspace.disabled = true;
    home.inert = manage.disabled = back.disabled = true;
    button("[data-log-output]").disabled = true;
    workspace.setAttribute("aria-busy", "true");
    // Catalog discovery and save verification can both take time before
    // (or without) any per-recording progress events from the review.
    let timer: number | undefined;
    if (progress) {
      notice(progress);
      reviewProgress.removeAttribute("value");
      reviewProgress.hidden = elapsed.hidden = false;
      const start = performance.now();
      elapsed.textContent = "0:00";
      timer = window.setInterval(() => {
        const seconds = Math.floor((performance.now() - start) / 1000);
        elapsed.textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
      }, 1000);
    }
    return action().catch(error => notice(describeError(error))).finally(() => {
      window.clearInterval(timer);
      reviewProgress.hidden = elapsed.hidden = true;
      busy = false;
      workspace.disabled = false;
      home.inert = !currentCatalog();
      manage.disabled = back.disabled = false;
      button("[data-log-output]").disabled = false;
      workspace.removeAttribute("aria-busy");
      if (refreshPending) {
        refreshPending = false;
        handle(() => loadCatalog(false, undefined, true));
      } else {
        restoreSourceFocus();
        if (reviewUpdatesPending) {
          const target = reviewUpdatesPending;
          reviewUpdatesPending = null;
          if (!host.hidden) reviewUpdates(...target);
        }
      }
    });
  }

  function setReview(next: Review | null, updateFilter = false): void {
    review = next;
    if (!next) refresh = null;
    find("[data-refresh-panel]").hidden = find("[data-refresh-detail]").hidden = !refresh;
    find("[data-management-sidebar]").hidden = find("[data-management-books]").hidden = !!refresh;
    if (updateFilter) pendingOnly.checked = Boolean(next?.pending);
    find("[data-flight-review]").hidden = next === null;
    if (!next) return;
    find("[data-review-heading]").textContent = refresh ? "Refresh flight logs" : next.rebuild ? "Rebuild review" : "Flight review";
    find("[data-review-count]").textContent =
      `${next.sources.length} recordings · ${next.candidates.length} candidate flights · ${next.pending} pending`;
    renderCandidates(next);
    if (refresh) {
      renderRefresh(find("[data-refresh-panel]"), find("[data-refresh-detail]"), next, refresh, name => {
        if (!refresh) return;
        refresh.active = name;
        pendingOnly.checked = false;
        setReview(next);
        find<HTMLElement>('[data-refresh-aircraft][aria-pressed="true"]').focus({ preventScroll: true });
        find("[data-review-candidates]").scrollTop = 0;
      });
    }
    renderPlans(find("[data-review-plans]"), refresh ? {
      ...next, plans: next.plans.filter(plan => plan.aircraft === refresh?.active),
      blockers: next.blockers.filter(message => !message.startsWith(refresh?.active + ": ")),
    } : next, false);
    const reports = next.sources.map(source => {
      const line = element("li", `${fileName(source.path)} · ${source.status} · ${source.detail}`);
      if (source.rejectedSegments.length) {
        const rejected = element("ul");
        for (const result of source.rejectedSegments) {
          const item = element("li");
          bindUnits(item, () => {
            item.textContent = `${result.start} · ${result.duration} · ${result.classification} · ${reviewEvidence(result.evidence)}`;
          });
          rejected.append(item);
        }
        line.append(rejected);
      }
      return line;
    });
    find("[data-source-reports]").replaceChildren(...reports);
    button("[data-save-flights]").hidden = next.rebuild || !!refresh;
    button("[data-save-flights]").disabled = !next.canSave;
    button("[data-approve-rebuild]").hidden = !next.rebuild;
    button("[data-approve-rebuild]").disabled = !next.canSave;
    button("[data-review-archive]").hidden = !!refresh;
    button("[data-review-archive]").disabled = !next.archive.length && !next.archiveExclusions.length;
  }

  function rebuildMessage(current: Review): string {
    if (!current.rebuild || current.canSave) return "";
    if (current.pending) return "Resolve all pending decisions to review the proposed rebuild.";
    if (current.blockers.length) return "";
    if (!current.candidates.length) {
      return "No flight candidates were found. Check Recording analysis, or change the aircraft selection and run Review rebuild.";
    }
    if (current.candidates.some(candidate => candidate.decision === "accept")) {
      return "The rebuild has no proposed changes.";
    }
    return pendingOnly.checked
      ? "No flights are accepted. Clear Pending decisions only, then choose Accept for a flight to include."
      : "No flights are accepted. Choose Accept for a flight to include.";
  }

  function renderCandidates(current: Review): void {
    find("[data-rebuild-notice]").textContent = rebuildMessage(current);
    const reviewTable = table(["Aircraft", "Source", "Date/time", "Flight duration", "Confidence", "Review"], []);
    reviewTable.setAttribute("aria-label", "Flight candidates");
    const columns = reviewTable.tHead!.rows[0].cells;
    columns[1].className = "logbook-review-source";
    columns[5].className = "logbook-review-actions";
    const rows = reviewTable.tBodies[0];
    for (const [index, candidate] of current.candidates.entries()) {
      if (refresh && candidate.aircraft !== refresh.active) continue;
      if (pendingOnly.checked && candidate.decision !== "pending") continue;
      const row = rows.insertRow();
      row.dataset.candidateId = candidate.id;
      row.dataset.candidatePath = candidate.path;
      appendCells(row, [candidate.aircraft, "", candidate.displayStart, candidate.duration, candidate.confidence]);
      const source = row.cells[1];
      source.className = "logbook-review-source";
      const path = element("span", candidate.relativePath);
      path.dataset.reviewSourcePath = "";
      const details = element("div");
      details.className = "logbook-review-details";
      details.append(
        element("span", `${candidate.aircraft} · ${candidate.displayStart}`),
        element("span", `${candidate.duration} · ${candidate.confidence}`),
      );
      source.append(path, details);
      const evidence = refresh ? element("small") : null;
      if (evidence) source.append(evidence);
      bindUnits(row, () => {
        row.title = reviewEvidence(candidate.evidence);
        if (evidence) evidence.textContent = row.title;
      });
      const choice = element("select");
      const sourceAtTime = `${candidate.relativePath} at ${candidate.displayStart}`;
      choice.setAttribute("aria-label", `Decision for ${sourceAtTime}`);
      choice.add(new Option(refresh ? "Decide later" : "Pending", "pending"));
      choice.add(new Option("Accept", "accept"));
      choice.add(new Option("Reject", "reject"));
      choice.value = candidate.decision;
      choice.addEventListener("change", () => {
        const hadFocus = ownerDocument.activeElement === choice;
        let expectedRevision = current.revision;
        void handle(async () => {
          try {
            const next = await flightLogs.decide(current.revision, candidate.id, choice.value as Decision);
            onChange(output);
            if (review?.revision === current.revision) {
              if (catalog) history.setContext(root, catalog);
              setReview(next);
              expectedRevision = next.revision;
            }
          } catch (error) {
            choice.value = candidate.decision;
            throw error;
          }
        })?.then(() => {
          if (hadFocus && review?.revision === expectedRevision && !workspace.disabled &&
            ownerDocument.activeElement === ownerDocument.body) {
            focusDecision(review, index);
          }
        });
      });
      const actions = row.insertCell();
      actions.className = "logbook-review-actions";
      const inspect = element("button", "Inspect telemetry");
      inspect.className = "group-action";
      inspect.type = "button";
      inspect.dataset.reviewOpenSource = "";
      inspect.setAttribute("aria-label", `Inspect telemetry for ${sourceAtTime}`);
      inspect.addEventListener("click", () => handle(async () => {
        await openSource({
          source: candidate,
          sourceLabel: candidate.relativePath,
          label: "Candidate flight",
          origin: { kind: "review" },
        });
        notice("");
      }, "Opening candidate telemetry…"));
      actions.append(choice, inspect);
    }
    const container = find("[data-review-candidates]");
    container.replaceChildren(reviewTable);
    if (!rows.rows.length) container.append(element("p", pendingOnly.checked ? "No pending decisions." : "No flight candidates."));
  }

  function focusDecision(current: Review, candidateIndex: number): void {
    const controls = host.querySelectorAll<HTMLSelectElement>("[data-review-candidates] select");
    const preceding = current.candidates.slice(0, candidateIndex).filter(candidate =>
      (!refresh || candidate.aircraft === refresh.active) && (!pendingOnly.checked || candidate.decision === "pending")).length;
    const target = controls[Math.min(preceding, controls.length - 1)] ?? find("[data-review-count]");
    target.focus();
  }

  function renderPlans(target: HTMLElement, current: Review, expanded: boolean): void {
    const sections: HTMLElement[] = current.blockers.map(message => {
      const line = element("p", message);
      line.className = "logbook-blocker";
      return line;
    });
    for (const plan of current.plans) {
      const detail = element("details");
      detail.open = expanded;
      const protectedCount = plan.protectedHistory ? ` · ${plan.protectedHistory} protected` : "";
      detail.append(element("summary",
        `${plan.aircraft} · ${plan.added} added · ${plan.retained} retained${protectedCount} · ${plan.duplicates} duplicates · ${plan.late.length} deferred`,
      ));
      if (plan.protectedHistory) {
        detail.append(element("p", "This aircraft has archived logs. Unmatched historical flights keep their pilot notes and recorded metrics."));
      }
      const { added, removed } = plan.schemaChanges;
      if (added.length) detail.append(element("p", `Columns added: ${added.join(", ")}`));
      if (removed.length) detail.append(element("p", `Columns removed: ${removed.join(", ")}`));
      if (current.rebuild) {
        for (const flight of plan.removed) detail.append(element("p", `Removed flight: ${flight.datetime} · ${flight.duration}`));
        for (const flight of plan.unmatchedNotes) detail.append(element("p", `Unmatched notes: ${flight.datetime} · ${flight.notes}`));
      }
      for (const flight of plan.late) detail.append(element("p", `Deferred until rebuild: ${flight.datetime} · ${fileName(flight.source)}`));
      // Append plans preserve the original rows in order. Keep just the proposed
      // additions in the refresh preview, with the complete book in management.
      const visibleRows = refresh ? plan.rows.slice(plan.retained) : plan.rows;
      if (visibleRows.length) {
        const scroll = element("div");
        scroll.className = "logbook-scroll";
        if (refresh) detail.append(element("p", "Proposed additions"));
        scroll.append(metricTable(plan.headers, visibleRows));
        detail.append(scroll);
      }
      sections.push(detail);
    }
    target.replaceChildren(...sections);
  }

  function setDocument(next: Logbook | null): void {
    document = next;
    closeNotes();
    button("[data-logbook-export]").disabled = next === null;
    const container = find("[data-logbook-table]");
    if (!next) {
      container.replaceChildren(element("p", "No maintained logbook selected."));
      return;
    }
    const grid = metricTable(next.headers.concat("Actions"), next.rows);
    grid.setAttribute("aria-label", `${next.aircraft} logbook`);
    const duration = next.headers.indexOf("Flight duration");
    const start = next.headers.indexOf("Date/time");
    const notes = next.headers.indexOf("Notes");
    const number = next.headers.indexOf("Flight number");
    for (const [index, row] of [...grid.tBodies[0].rows].entries()) {
      const values = next.rows[index];
      const flight = values[number] ?? String(index + 1);
      const rowKey = JSON.stringify([flight, values[start], values[duration]]);
      row.dataset.logbookRow = rowKey;
      const actions = row.insertCell();
      actions.className = "logbook-tools";
      const edit = element("button", "Edit notes");
      edit.className = "group-action";
      edit.type = "button";
      edit.setAttribute("aria-label", `Edit notes for flight ${flight}`);
      edit.disabled = notes < 0;
      edit.addEventListener("click", () => {
        if (notesRow === Number(flight)) { pilotNotes.focus(); return; }
        afterNotes(() => {
          notesRow = Number(flight);
          notice("");
          find("[data-note-flight]").textContent = flight;
          originalNotes = values[notes] ?? "";
          pilotNotes.value = originalNotes;
          notesForm.hidden = false;
          pilotNotes.focus();
        });
      });
      const source = element("button", "Open source");
      source.className = "group-action";
      source.type = "button";
      source.dataset.bookOpenSource = "";
      source.setAttribute("aria-label", `Open source for flight ${flight}`);
      source.disabled = start < 0 || duration < 0 || !root;
      source.addEventListener("click", () => handle(async () => {
        if (!root) return;
        const revision = contextRevision;
        const matches = await flightLogs.sources(root, next.aircraft, values[start], values[duration]);
        if (revision !== contextRevision) return;
        if (!matches.length) { notice(`No matching telemetry at ${values[start]}.`); return; }
        const openMatch = async (match: CandidateSource) => {
          await openSource({
            source: match,
            sourceLabel: fileName(match.path),
            label: `Flight ${flight}`,
            origin: { kind: "logbook", aircraft: next.aircraft, path: next.path, rowKey },
          });
          notice(`Opened ${fileName(match.path)}.`);
        };
        if (matches.length === 1) {
          await openMatch(matches[0]);
          return;
        }
        const sources = element("select");
        sources.setAttribute("aria-label", "Matching source telemetry");
        for (const [index, match] of matches.entries()) sources.add(new Option(match.path, String(index)));
        ask("Choose flight telemetry", "Open selected source", sources,
          () => handle(() => openMatch(matches[Number(sources.value)])));
      }, "Finding source telemetry…"));
      actions.append(edit, source);
    }
    container.replaceChildren(grid);
  }

  function restoreSourceFocus(): void {
    if (!returnTarget || busy) return;
    const { source, origin } = returnTarget;
    returnTarget = null;
    if (host.hidden) return;
    if (origin.kind === "review") {
      const current = review?.candidates.find(candidate => candidate.id === source.id && candidate.path === source.path);
      if (review && current) {
        if (pendingOnly.checked && current.decision !== "pending") {
          pendingOnly.checked = false;
          renderCandidates(review);
        }
        const row = [...host.querySelectorAll<HTMLElement>("[data-candidate-id]")].find(
          row => row.dataset.candidateId === source.id && row.dataset.candidatePath === source.path,
        );
        row?.querySelector<HTMLElement>("[data-review-open-source]")?.focus();
      } else {
        notice("The originating flight review is no longer open.");
        find("h1").focus();
      }
      return;
    }

    const focusRow = () => {
      if (host.hidden) return;
      const row = [...host.querySelectorAll<HTMLElement>("[data-logbook-row]")].find(
        row => row.dataset.logbookRow === origin.rowKey,
      );
      const target = document?.path === origin.path
        ? row?.querySelector<HTMLButtonElement>("[data-book-open-source]")
        : null;
      if (target && !target.disabled) {
        target.focus();
      } else {
        notice("The originating logbook entry is unavailable.");
        find("h1").focus();
      }
    };
    if (document?.path === origin.path || !output || !catalog?.logs.some(log => log.path === origin.path)) {
      focusRow();
      return;
    }
    afterNotes(() => {
      const folder = output;
      const revision = contextRevision;
      if (!folder) return;
      void handle(async () => {
        const book = await flightLogs.read(folder, origin.aircraft);
        if (revision !== contextRevision || host.hidden) return;
        bookSelect.value = book.aircraft;
        setDocument(book);
      }, "Reading logbook…")?.then(focusRow);
    });
  }

  async function loadCatalog(resetAircraft = false, preferredBook?: string, keepStatus = false): Promise<void> {
    if (!isTauri()) { notice("Open the desktop app to manage flight logs."); return; }
    const savedBook = preferredBook ?? bookSelect.value;
    const currentRoot = root;
    const result = await flightLogs.catalog(root, output);
    if (currentRoot !== root) return;
    const previousAircraft = catalog?.aircraft ?? [];
    const hadAllSelected = previousAircraft.length > 0 && previousAircraft.every(aircraft => selected.has(aircraft));
    catalog = result;
    const initial = queuedFleet?.output === catalog.outputDir && queuedFleet.root === root ? queuedFleet : null;
    history.setContext(root, catalog, initial?.fleet);
    // Opening Flight Logs resolves the same default output already used by
    // the background monitor. Only the folder picker changes that scope.
    output = catalog.outputDir;
    if (resetAircraft || catalogRoot !== currentRoot || hadAllSelected) {
      selected.clear();
      for (const aircraft of catalog.aircraft) selected.add(aircraft);
    } else {
      for (const aircraft of selected) {
        if (!catalog.aircraft.includes(aircraft)) selected.delete(aircraft);
      }
    }
    catalogRoot = currentRoot;
    queuedFleet = null;
    if (initial) fleetUpdated(initial, true);
    find("[data-log-output-path]").textContent = catalog.outputDir;
    find("[data-log-library]").textContent = root ?? "Open a library to review flight recordings.";
    renderAircraft();
    bookSelect.replaceChildren(...catalog.logs.map(log => new Option(log.aircraft, log.aircraft)));
    if (catalog.logs.some(log => log.aircraft === savedBook)) bookSelect.value = savedBook;
    bookSelect.disabled = !catalog.logs.length;
    const metric = metricAircraft.value;
    metricAircraft.replaceChildren(new Option("Defaults", ""), ...catalog.aircraft.map(
      aircraft => new Option(aircraft, aircraft),
    ));
    if (catalog.aircraft.includes(metric)) metricAircraft.value = metric;
    if (find<HTMLDetailsElement>("[data-metric-settings]").open) await loadMetrics();
    if (keepStatus && hasDraftNotes()) return;
    const book = bookSelect.value;
    setDocument(null);
    if (book) setDocument(await flightLogs.read(output, book));
    if (!keepStatus) notice("");
  }

  function renderAircraft(): void {
    const list = find("[data-log-aircraft]");
    list.replaceChildren(...(catalog?.aircraft ?? []).map(aircraft => {
      const label = element("label");
      const box = element("input");
      box.type = "checkbox";
      box.checked = selected.has(aircraft);
      box.addEventListener("change", () => {
        if (box.checked) selected.add(aircraft);
        else selected.delete(aircraft);
        setReview(null);
        if (reviewRecovery) setReviewRecovery(null);
        else updateReviewButtons();
      });
      label.append(box, aircraft);
      return label;
    }));
    updateReviewButtons();
  }

  function updateReviewButtons(): void {
    const appendButton = button("[data-review-flights]");
    const rebuildButton = button("[data-review-rebuild]");
    appendButton.disabled = rebuildButton.disabled = !root || !selected.size;
    appendButton.textContent = reviewRecovery?.rebuild === false ? "Review flights again" : "Review flights";
    rebuildButton.textContent = reviewRecovery?.rebuild ? "Review rebuild again…" : "Review rebuild…";
  }

  function hasDraftNotes(): boolean {
    return notesRow !== null && pilotNotes.value !== originalNotes;
  }

  function closeNotes(): void {
    notesRow = null;
    originalNotes = "";
    notesForm.hidden = true;
  }

  function afterNotes(action: () => void): void {
    if (!hasDraftNotes()) { action(); return; }
    ask("Unsaved pilot notes", "Discard notes", element("p", "Save the pilot notes before continuing, or discard the draft."),
      () => { closeNotes(); action(); });
  }

  function ask(title: string, confirmation: string, content: HTMLElement, action?: () => void): void {
    find("#logbook-dialog-heading").textContent = title;
    find("[data-logbook-dialog-body]").replaceChildren(content);
    confirmButton.textContent = confirmation;
    confirmButton.hidden = !action;
    confirmButton.disabled = false;
    confirmAction = action ?? null;
    dialog.showModal();
    const dismissButton = button("[data-logbook-dialog-cancel]");
    dismissButton.textContent = action ? "Cancel" : "Close";
    dismissButton.focus();
  }

  async function startReview(rebuild: boolean, aircraft = [...selected], preview: RefreshSelection | null = null): Promise<void> {
    if (!root || !output) return;
    const job = { request: ++reviewRequest, revision: contextRevision, started: false, cancelling: false };
    reviewing = job;
    cancelReview.hidden = false;
    try {
      const next = await flightLogs.review(root, output, aircraft, rebuild, job.request, progress => {
        if (reviewing !== job || job.cancelling) return;
        job.started = true;
        if (job.revision !== contextRevision) {
          requestReviewCancellation();
          return;
        }
        cancelReview.disabled = false;
        switch (progress.phase) {
          case "scanning":
            notice(`Finding recordings for ${aircraft.length} aircraft…`);
            break;
          case "analyzing":
            reviewProgress.max = progress.total;
            reviewProgress.value = progress.completed;
            notice(`Analyzing recording ${progress.completed + 1} of ${progress.total} · ${progress.aircraft} · ${fileName(progress.path)}`);
            break;
          case "preparing":
            reviewProgress.removeAttribute("value");
            notice("Preparing logbook changes and archive choices…");
            break;
        }
      });
      if (job.revision !== contextRevision) return;
      if (next) {
        if (preview) {
          catalog = preview.catalog;
          showHome(false);
          history.setContext(root, catalog);
        }
        refresh = preview;
        if (!preview) {
          selected.clear();
          for (const name of aircraft) selected.add(name);
        } else {
          for (const name of selected) if (!aircraft.includes(name)) selected.delete(name);
        }
        renderAircraft();
        if (preview) pendingOnly.checked = false;
        setReview(next, !preview);
        setReviewRecovery(null);
      } else {
        notice(review ? "Flight review cancelled. The previous review is still open." : "Flight review cancelled.");
      }
    } finally {
      reviewing = null;
      cancelReview.hidden = true;
      cancelReview.disabled = true;
    }
  }

  function requestReviewCancellation(): void {
    const job = reviewing;
    if (!job?.started || job.cancelling) return;
    job.cancelling = true;
    cancelReview.disabled = true;
    if (job.revision === contextRevision) notice("Cancelling flight review…");
    void flightLogs.cancelReview(job.request).catch(error => {
      if (reviewing !== job || job.revision !== contextRevision) return;
      job.cancelling = false;
      cancelReview.disabled = false;
      notice(describeError(error));
    });
  }

  function updateBooks(current: Review, rebuild: boolean, aircraft?: string[]): void {
    handle(async () => {
      let result;
      try {
        result = aircraft ? await flightLogs.saveSelected(current.revision, aircraft)
          : await flightLogs.save(current.revision, rebuild);
      } catch (error) {
        if (!isStaleReviewError(error)) throw error;
        if (review?.revision === current.revision) {
          const retry = refresh;
          setReview(null);
          if (retry) {
            // A stale selective save must never turn into a whole-fleet append.
            showHome(true);
            notice(error.message + " Checking backups again…");
            await reviewBackups(retry.active, retry.checked);
            if (refresh) notice(error.message + " Check the updated preview before saving.");
            return;
          }
          const action = rebuild ? "Review rebuild again" : "Review flights again";
          setReviewRecovery({ rebuild, message: `${error.message} Select ${action} to use the latest changes.` });
        }
        return;
      }
      setReview(null);
      onChange(output);
      await loadCatalog(false, result.changed[0]);
      if (aircraft) showHome(true);
      const message = `Updated ${result.changed.length} logbook${result.changed.length === 1 ? "" : "s"}.`;
      notice([message, ...result.errors].join(" "));
    }, aircraft ? `Checking backups and saving logbooks for ${aircraft.length} aircraft…` : "Saving reviewed flight logs…");
  }

  async function loadMetrics(): Promise<void> {
    if (!output) return;
    metricSettings = await flightLogs.settings(output, metricAircraft.value);
    const { policy, overrides } = metricSettings;
    inheritMetrics.parentElement!.hidden = !metricAircraft.value;
    inheritMetrics.checked = Boolean(metricAircraft.value && !Object.values(overrides).some(value => value != null));
    textArea("[data-max-items]").value = policy.max_sensors.join("\n");
    textArea("[data-exclude-items]").value = policy.exclude_sensors.join("\n");
    input("[data-auto-vfr]").checked = policy.auto_vfr;
    input("[data-auto-temperatures]").checked = policy.auto_temperatures;
    input("[data-auto-servo]").checked = policy.auto_servo_currents;
    metricForm.hidden = false;
    updateMetricFields();
  }

  function updateMetricFields(): void {
    for (const field of metricForm.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
      if (field !== inheritMetrics) field.disabled = Boolean(metricAircraft.value && inheritMetrics.checked);
    }
  }

  function resetSelection(all: boolean): void {
    const changed = all ? selected.size !== catalog?.aircraft.length : selected.size > 0;
    selected.clear();
    if (all) for (const aircraft of catalog?.aircraft ?? []) selected.add(aircraft);
    setReview(null);
    if (changed && reviewRecovery) setReviewRecovery(null);
    renderAircraft();
  }

  button("[data-select-all]").addEventListener("click", () => resetSelection(true));
  button("[data-select-none]").addEventListener("click", () => resetSelection(false));
  button("[data-review-flights]").addEventListener("click", () =>
    handle(() => startReview(false), "Starting flight review…"));
  button("[data-review-rebuild]").addEventListener("click", () =>
    handle(() => startReview(true), "Starting rebuild review…"));
  cancelReview.addEventListener("click", requestReviewCancellation);
  pendingOnly.addEventListener("change", () => { if (review) renderCandidates(review); });
  button("[data-save-flights]").addEventListener("click", () => afterNotes(() => { if (review) updateBooks(review, false); }));
  button("[data-approve-rebuild]").addEventListener("click", () => afterNotes(() => {
    const current = review;
    if (!current?.rebuild) return;
    const body = element("div");
    body.append(element("p", "Rebuilding replaces the generated rows and renumbers accepted flights. Review the schema, removed flights and any unmatched pilot notes."));
    const plans = element("div");
    renderPlans(plans, current, true);
    body.append(plans);
    ask("Review flight-log rebuild", "Approve and rebuild", body, () => updateBooks(current, true));
  }));
  button("[data-review-archive]").addEventListener("click", () => afterNotes(() => {
    const current = review;
    if (!current) return;
    const items = new Map<HTMLInputElement, string>();
    const body = element("div");
    const list = element("div");
    list.className = "logbook-aircraft";
    for (const item of current.archive) {
      const label = element("label");
      const box = element("input");
      box.type = "checkbox";
      box.checked = true;
      box.addEventListener("change", () => { confirmButton.disabled = ![...items.keys()].some(input => input.checked); });
      items.set(box, item.path);
      label.append(box, item.relativePath);
      list.append(label);
    }
    if (current.archive.length) {
      body.append(element("p", "Move checked recordings to non-flight telemetry and preserve their folders and filenames."), list);
    }
    if (current.archiveExclusions.length) {
      const excluded = element("section");
      excluded.dataset.archiveExcluded = "";
      const paths = element("ul");
      for (const item of current.archiveExclusions) paths.append(element("li", item.relativePath));
      excluded.append(element("p", "These recordings stay in place because their paths use a junction or symbolic link."), paths);
      body.append(excluded);
    }
    ask("Review non-flight archive", "Archive checked logs", body, current.archive.length ? () => handle(async () => {
      const selection = [...items].filter(([input]) => input.checked).map(([, path]) => path);
      const result = await flightLogs.archive(current.revision, selection);
      setReview(null);
      if (result.moved.length) refreshLibrary();
      notice([`Archived ${result.moved.length} of ${selection.length} recordings.`, ...result.errors].join(" "));
    }, "Archiving selected recordings…") : undefined);
  }));
  confirmButton.addEventListener("click", () => {
    const action = confirmAction;
    confirmAction = null;
    dialog.close();
    action?.();
  });
  button("[data-logbook-dialog-cancel]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) confirmAction = null; });
  button("[data-log-output]").addEventListener("click", () => afterNotes(() => handle(async () => {
    const chosen = await open({ title: "Choose flight-log output folder", directory: true, defaultPath: output ?? undefined });
    if (typeof chosen !== "string") return;
    setDocument(null);
    history.invalidate();
    queuedFleet = null;
    pending.hidden = true;
    waitingFiles = [];
    fleetKey = "";
    output = chosen;
    onChange(output);
    try { localStorage.setItem(outputKey, chosen); } catch { /* The folder stays open this session. */ }
    setReview(null);
    if (reviewRecovery) setReviewRecovery(null);
    await loadCatalog();
  })));
  bookSelect.addEventListener("change", () => {
    const book = bookSelect.value;
    if (hasDraftNotes() && document) bookSelect.value = document.aircraft;
    afterNotes(() => handle(async () => {
      bookSelect.value = book;
      setDocument(null);
      if (output && book) setDocument(await flightLogs.read(output, book));
      notice("");
    }, "Reading logbook…"));
  });
  button("[data-logbook-refresh]").addEventListener("click", () => afterNotes(() =>
    handle(() => loadCatalog(), "Reading flight logbooks…")));
  button("[data-logbook-export]").addEventListener("click", () => {
    const book = document;
    if (!book || !output) return;
    handle(async () => {
      const destination = await save({
        title: "Export flight log to CSV",
        defaultPath: book.path.replace(/\.md$/i, ".csv"),
        filters: [{ name: "CSV files", extensions: ["csv"] }],
      });
      if (!destination || !output) return;
      await flightLogs.export(output, book.aircraft, destination);
      notice(`Exported ${fileName(destination)}.`);
    });
  });
  notesForm.addEventListener("submit", event => {
    event.preventDefault();
    const book = document;
    if (!book || notesRow === null || !output) return;
    const row = notesRow;
    handle(async () => {
      if (!output) return;
      setDocument(await flightLogs.notes(output, book.aircraft, row, pilotNotes.value, book.digest));
      setReview(null);
      if (catalog) history.setContext(root, catalog);
      notice("Pilot notes saved.");
    }, "Saving pilot notes…");
  });
  button("[data-cancel-notes]").addEventListener("click", closeNotes);
  find<HTMLDetailsElement>("[data-metric-settings]").addEventListener("toggle", event => {
    if ((event.currentTarget as HTMLDetailsElement).open) handle(loadMetrics);
  });
  metricAircraft.addEventListener("change", () => handle(loadMetrics));
  inheritMetrics.addEventListener("change", updateMetricFields);
  metricForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!output || !metricSettings) return;
    const items = (selector: string) => textArea(selector).value.split(/\r?\n/).map(label => label.trim()).filter(Boolean);
    const overrides: MetricOverrides = metricAircraft.value && inheritMetrics.checked ? {} : {
      maxSensors: items("[data-max-items]"),
      excludeSensors: items("[data-exclude-items]"),
      autoVfr: input("[data-auto-vfr]").checked,
      autoTemperatures: input("[data-auto-temperatures]").checked,
      autoServoCurrents: input("[data-auto-servo]").checked,
    };
    handle(async () => {
      if (!output || !metricSettings) return;
      await flightLogs.saveSettings(output, metricAircraft.value, overrides, metricSettings.digest);
      onChange(output);
      setReview(null);
      if (catalog) history.setContext(root, catalog);
      await loadMetrics();
      notice("Telemetry settings saved. Review flights to apply them.");
    });
  });
  function invalidateContext(): void {
    contextRevision += 1;
    reviewUpdatesPending = null;
    queuedFleet = null;
    pending.hidden = true;
    fleetKey = "";
    history.invalidate();
    if (reviewing) {
      requestReviewCancellation();
      notice("");
    }
    setReview(null);
    if (dialog.open) dialog.close();
  }

  updateReviewButtons();

  return {
    show: showHistory,
    fleetUpdated,
    reviewUpdates,
    refreshUnits() {
      history.refreshUnits();
      for (const node of host.querySelectorAll<HTMLElement>("[data-logbook-reading]")) redraw.get(node)?.();
    },
    setLibrary(path: string | null, refresh = false) {
      const changed = root !== path;
      root = path;
      if (changed || refresh) invalidateContext();
      if (changed) {
        selected.clear();
        if (reviewRecovery) setReviewRecovery(null);
      }
      if (!changed && !refresh && catalog) return;
      if (busy) { refreshPending = true; return; }
      handle(() => loadCatalog(changed, undefined, refresh), refresh ? undefined : "Reading flight logbooks…");
    },
    invalidateReview: invalidateContext,
    returnToSource(flight: OpenedFlight) {
      returnTarget = flight;
      restoreSourceFocus();
    },
  };
}
