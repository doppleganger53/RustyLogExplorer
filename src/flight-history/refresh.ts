import type { Catalog, Review } from "../flight-log-api";

export interface RefreshSelection {
  catalog: Catalog;
  active: string;
  checked: Set<string>;
}

export function selectedReady(review: Review, state: RefreshSelection) {
  return review.readyAircraft.filter(name => state.checked.has(name));
}

// Readiness comes from the native plan. Counts here only explain the result.
export function renderRefresh(
  panel: HTMLElement, detail: HTMLElement, review: Review, state: RefreshSelection,
  selectAircraft: (name: string) => void,
) {
  const { catalog, active, checked } = state;
  const books = new Set(catalog.logs.map(log => log.aircraft));
  const plans = new Map(review.plans.map(plan => [plan.aircraft, plan]));
  const pending = new Map<string, number>();
  const errors = new Set(review.sources.map(source => source.aircraft).filter(Boolean));
  for (const candidate of review.candidates) {
    if (candidate.decision === "pending") {
      pending.set(candidate.aircraft, (pending.get(candidate.aircraft) ?? 0) + 1);
    }
  }
  const ready = new Set(review.readyAircraft);
  const held = new Set<string>();
  const list = panel.querySelector<HTMLElement>("[data-refresh-list]")!;
  const save = detail.querySelector<HTMLButtonElement>("[data-refresh-save]")!;
  const summary = detail.querySelector<HTMLElement>("[data-refresh-summary]")!;
  const targets = detail.querySelector<HTMLElement>("[data-refresh-targets]")!;
  const warning = detail.querySelector<HTMLElement>("[data-refresh-warning]")!;
  const rebuild = detail.querySelector<HTMLButtonElement>("[data-refresh-rebuild]")!;
  const boxes = new Map<string, HTMLInputElement>();

  function update() {
    const selected = selectedReady(review, state);
    const count = selected.reduce((sum, name) => sum + (plans.get(name)?.added ?? 0), 0);
    const waiting = [...checked].filter(name => held.has(name)).length;
    summary.textContent = `${selected.length} of ${checked.size} checked aircraft ready · ${count} flights to add · ${waiting} on hold`;
    targets.textContent = selected.length ? "Will save " + selected.join(", ") : "Check a ready aircraft to save its additions.";
    save.disabled = !selected.length;
  }

  const scroll = list.scrollTop;
  list.replaceChildren();
  warning.replaceChildren();
  rebuild.hidden = true;
  for (const name of catalog.aircraft) {
    const plan = plans.get(name);
    const issues = review.blockers.filter(message => message.startsWith(name + ": "));
    const count = pending.get(name);
    if (count) issues.push(`${count} pending. Decide below or leave this aircraft on hold.`);
    if (errors.has(name)) issues.push("Unreadable recording. Check Recording analysis below and refresh after correcting it.");
    if (plan?.late.length) issues.push(`${plan.late.length} earlier flights require a reviewed rebuild. No flights will be appended to this book.`);
    if (!ready.has(name) && (issues.length || plan?.added || (!plan && review.blockers.some(b => b.startsWith("Multiple aircraft map"))))) {
      held.add(name);
    }
    const row = document.createElement("div");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.dataset.refreshCheck = name;
    box.checked = checked.has(name);
    box.setAttribute("aria-label", "Include " + name);
    box.onchange = () => {
      if (box.checked) checked.add(name);
      else checked.delete(name);
      update();
    };
    boxes.set(name, box);
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.refreshAircraft = name;
    button.setAttribute("aria-pressed", String(active === name));
    button.onclick = () => selectAircraft(name);
    const hint = document.createElement("span");
    hint.textContent = ready.has(name)
      ? `${books.has(name) ? "Append" : "New book"} · +${plan?.added}`
      : held.has(name) ? count ? `${count} pending` : "On hold" : "No additions";
    hint.classList.toggle("logbook-blocker", held.has(name));
    button.append(name, hint);
    row.append(box, button);
    list.append(row);
    if (active === name) {
      for (const issue of issues) {
        const line = document.createElement("p");
        line.textContent = issue;
        warning.append(line);
      }
      rebuild.hidden = !plan?.late.length && !issues.some(issue => /rebuild/i.test(issue));
      detail.querySelector<HTMLElement>("[data-refresh-title]")!.textContent =
        `${name} · ${hint.textContent}${plan ? ` · ${plan.retained} retained · ${plan.duplicates} duplicates` : ""}`;
    }
  }
  list.scrollTop = scroll;
  for (const filter of panel.querySelectorAll<HTMLButtonElement>("[data-refresh-filter]")) {
    filter.onclick = () => {
      checked.clear();
      for (const [name, box] of boxes) {
        box.checked = filter.dataset.refreshFilter === "all" || (filter.dataset.refreshFilter === "books" && books.has(name));
        if (box.checked) checked.add(name);
      }
      update();
    };
  }
  update();
}
