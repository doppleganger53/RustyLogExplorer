import { newTrace, type TraceState } from "./explorer";

export const tabs = {
  library: "Model library", "fleet-diagnostics": "Fleet diagnostics", standards: "Standards",
  summary: "Summary", signal: "Diagrams", list: "List", settings: "Model settings",
  differences: "Differences", sensors: "Manage sensors", dependencies: "Dependencies", health: "Health check", find: "Find models",
};

export type Page = keyof typeof tabs | "search" | "details" | "availability" | "diagnostics";

export interface Visit {
  page: Page;
  path?: string;
  slot?: number;
  mode?: string;
  trace: TraceState;
  origin?: Visit;
  title: string;
  inspector?: { section?: string; filter?: string; selected?: string };
  restore?: () => void;
}

const headings: Record<Page, string> = {
  ...tabs, search: "Search",
  details: "Details", availability: "Control availability", diagnostics: "Diagnostics",
};

// Keep paths and potentially identifying names in memory. Browser history only
// receives a transient key. A replacement document invalidates every old key.
export function mountNavigation(host: HTMLElement, render: (view: Visit) => void) {
  const bar = host.querySelector<HTMLElement>("[data-model-navigation]")!;
  const crumbs = bar.querySelector<HTMLElement>("nav")!;
  const previous = bar.querySelector<HTMLButtonElement>("button")!;
  const work = host.querySelector<HTMLElement>(".model-work")!;
  const visits: Visit[] = [];
  let generation = 0;
  let cursor = -1;
  const current = () => visits[cursor];
  const showing = () => location.hash === "#models" && !host.closest("[hidden], [inert]") && !document.querySelector(":modal");
  const stamp = () => ({ modelVisit: cursor, generation });

  function remember() {
    const view = current();
    if (!view) return;
    const panel = work.querySelector<HTMLElement>(":scope > section:not([hidden])");
    if (!panel) return;
    const controls = "button, a, input, select, summary, [tabindex]";
    const focused = [...panel.querySelectorAll(controls)].findIndex(el => el === document.activeElement);
    const opened = [...panel.querySelectorAll("details")].map(el => el.open);
    const scrolled = [work, panel, ...panel.querySelectorAll<HTMLElement>("*")]
      .flatMap((el, index) => el.scrollTop || el.scrollLeft ? [{ index, x: el.scrollLeft, y: el.scrollTop }] : []);
    view.restore = () => {
      panel.querySelectorAll("details").forEach((el, i) => { if (i < opened.length) el.open = opened[i]; });
      const all = [work, panel, ...panel.querySelectorAll<HTMLElement>("*")];
      for (const { index, x, y } of scrolled) all[index]?.scrollTo(x, y);
      if (focused >= 0) panel.querySelectorAll<HTMLElement>(controls)[focused]?.focus({ preventScroll: true });
    };
  }

  function paint() {
    const view = current();
    previous.disabled = cursor <= 0;
    bar.hidden = cursor <= 0 && view.page === "summary";
    crumbs.replaceChildren();
    for (let i = 0; i <= cursor; i++) {
      const item = document.createElement(i === cursor ? "span" : "button");
      item.textContent = visits[i].title;
      item.title = visits[i].title;
      if (i === cursor) item.setAttribute("aria-current", "page");
      else item.onclick = () => jump(i);
      crumbs.append(item);
    }
    work.scrollTo(0, 0);
    render(view);
    crumbs.scrollLeft = crumbs.scrollWidth;
    if (view.restore) view.restore();
    else if (view.page === "signal" && view.trace.selected) {
      work.querySelector<HTMLElement>("[data-signal-node][aria-current=true]")?.focus({ preventScroll: true });
    }
  }

  function jump(to: number) {
    if (to < 0 || to >= visits.length || to === cursor) return;
    const state = history.state;
    if (state?.generation === generation && state.modelVisit === cursor && location.hash === "#models") {
      history.go(to - cursor);
    } else {
      remember();
      cursor = to;
      paint();
    }
  }

  function open(page: Page, options: Partial<Omit<Visit, "page">> = {}, reset = false) {
    if (reset) {
      visits.length = 0;
      cursor = -1;
      generation++;
    } else remember();
    const source = current();
    // Details and exact setting jumps can open another trace. A top-level
    // tab (including Model settings without a path) starts a new context.
    const inspecting = (page === "details" || page === "settings") && options.path;
    const drillDown = inspecting || (page === "signal" && options.trace?.selected);
    const overviewSource = source?.page === "signal" && !source.trace.selected;
    const origin = drillDown ? (overviewSource ? source : source?.origin) : undefined;
    const trace = newTrace();
    if (inspecting) trace.area = origin?.trace.area;
    visits.splice(cursor + 1);
    visits.push({ page, title: headings[page], mode: source?.mode, trace, origin, ...options });
    cursor++;
    if (location.hash === "#models") {
      if (reset) history.replaceState(stamp(), "");
      else history.pushState(stamp(), "");
    }
    paint();
  }

  function overview(area?: TraceState["area"]) {
    const view = current();
    const origin = view.origin && view.origin.trace.area === area ? view.origin : undefined;
    const mode = !area && !view.trace.area && !view.trace.selected && view.page === "signal"
      ? undefined : (origin ?? view).mode;
    // Keep the previous overview immutable. Returning to it starts a new
    // history step so Back can still recover the trace that led here.
    const prior = origin ?? visits.slice(0, cursor + 1).reverse().find(v =>
      v.page === "signal" && !v.trace.selected && v.trace.area === area && v.mode === mode);
    if (prior && prior === current()) return;
    const trace = prior ? structuredClone(prior.trace) : newTrace();
    trace.area = area;
    const title = area === "functions" ? "Special functions" : area === "sensors" ? "Sensors" : "Control";
    open("signal", { title, mode, trace, restore: prior?.restore });
  }

  function refresh() {
    // A non-structural sensor edit leaves object and field identities intact.
    // The editor keeps its own selection and filters across this repaint.
    remember();
    paint();
  }

  function back() { jump(cursor - 1); }

  previous.onclick = back;
  window.addEventListener("hashchange", () => {
    // A fresh navigation link back into Models has no same-page history.
    // Rebuild the contiguous prefix so native Back still visits the previous
    // selection, without crossing into another app page during a breadcrumb jump.
    if (location.hash !== "#models" || cursor < 0 || history.state?.generation === generation) return;
    history.replaceState({ generation, modelVisit: 0 }, "");
    for (let i = 1; i <= cursor; i++) history.pushState({ generation, modelVisit: i }, "");
  });
  window.addEventListener("popstate", event => {
    const state = event.state;
    if (!showing() || !state || !Number.isInteger(state.modelVisit)) return;
    if (state.generation !== generation) {
      // A new file replaces the current entry. Skip the contiguous older
      // document prefix on native Back, without opening retired selections.
      // When Models was the very first entry there is no page before
      // that prefix. The browser ignores out-of-range jumps, so synchronize
      // the landing entry first to keep subsequent app Back steps usable.
      history.replaceState(stamp(), "");
      history.go(-1 - state.modelVisit);
      return;
    }
    if (!visits[state.modelVisit] || cursor === state.modelVisit) return;
    remember();
    cursor = state.modelVisit;
    paint();
  });
  document.addEventListener("keydown", event => {
    if (cursor <= 0 || event.defaultPrevented || !showing()) return;
    if (event.key === "BrowserBack" || (event.altKey && event.key === "ArrowLeft")) {
      event.preventDefault();
      if (!event.repeat) back();
    }
  });
  document.addEventListener("mouseup", event => {
    if (cursor <= 0 || event.button !== 3 || event.defaultPrevented || !showing()) return;
    event.preventDefault();
    back();
  });

  return { open, back, overview, refresh, current, previous: () => visits[cursor - 1] };
}
