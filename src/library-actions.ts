import { invoke } from "@tauri-apps/api/core";
import { required } from "./ui";

export type LibraryAction = "archiveAircraft" | "restoreAircraft" | "archive" | "restore" | "markFlight"
  | "markNonFlight" | "useAutomatic" | "planMove" | "move";
export interface LibraryMove {
  source: string;
  destination: string;
  digest: string;
}

interface ActionResult {
  path: string;
  status: "updated" | "ready" | "moved" | "restored" | "skipped" | "failed";
  destination?: string;
  message?: string;
}

interface ActionResponse {
  results: ActionResult[];
  moves: LibraryMove[];
}

interface ActionTargets {
  files?: string[];
  model?: string;
  moves?: LibraryMove[];
}

export function runLibraryAction(path: string, action: LibraryAction, targets: ActionTargets): Promise<ActionResponse> {
  let flightLogOutput: string | null = null;
  if (action === "planMove" || action === "move") {
    try { flightLogOutput = localStorage.getItem("rusty-log-explorer.flight-log-output"); } catch { /* Use the default. */ }
  }
  return invoke<ActionResponse>("library_action", { path, action, ...targets, flightLogOutput });
}

export const actionLabels: Record<LibraryAction, string> = {
  archiveAircraft: "Archive aircraft",
  restoreAircraft: "Restore aircraft",
  archive: "Archive recording",
  restore: "Restore",
  markFlight: "Mark as flight",
  markNonFlight: "Mark as non-flight",
  useAutomatic: "Use automatic detection",
  planMove: "Move to non-flight telemetry…",
  move: "Move to non-flight telemetry",
};

export interface MenuItem {
  label: string;
  run: () => void;
  disabled?: boolean;
  title?: string;
}

export function mountLibraryMenu(menu: HTMLElement, onClose: () => void) {
  let trigger: HTMLElement | null = null;
  const isOpen = () => menu.matches(":popover-open");

  function close(restoreFocus = true): void {
    if (!isOpen()) return;
    menu.hidePopover();
    trigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger?.focus({ preventScroll: true });
    trigger = null;
    onClose();
  }

  function open(label: string, items: MenuItem[], anchor: HTMLElement, position?: { x: number; y: number }): void {
    close(false);
    trigger = anchor;
    menu.setAttribute("aria-label", label);
    const heading = document.createElement("p");
    heading.className = "library-menu-label";
    heading.setAttribute("aria-hidden", "true");
    heading.textContent = label;
    const buttons = items.map((item) => {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.tabIndex = -1;
      button.textContent = item.label;
      button.disabled = item.disabled ?? false;
      if (item.title) button.title = item.title;
      button.addEventListener("click", () => {
        close();
        item.run();
      });
      return button;
    });
    menu.replaceChildren(heading, ...buttons);
    menu.showPopover();
    if (anchor.hasAttribute("aria-haspopup")) anchor.setAttribute("aria-expanded", "true");
    const bounds = anchor.getBoundingClientRect();
    const { x, y } = position ?? { x: bounds.left, y: bounds.bottom + 4 };
    const height = menu.offsetHeight;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
    buttons.find(button => !button.disabled)?.focus({ preventScroll: true });
  }

  document.addEventListener("pointerdown", (event) => {
    if (isOpen() && event.target instanceof Node && !menu.contains(event.target) && !trigger?.contains(event.target)) {
      close(false);
    }
  });
  window.addEventListener("hashchange", () => close(false));
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      close();
      return;
    }
    const items = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    if (!items.length) return;
    const index = items.findIndex(button => button === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (index + 1) % items.length; break;
      case "ArrowUp": next = (index <= 0 ? items.length : index) - 1; break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next].focus();
  });

  return { open, close, isOpen };
}

export function pathLabel(root: string, path: string): string {
  const prefix = root.replace(/[/\\]+$/, "");
  if (path.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()
    || !/[/\\]/.test(path.charAt(prefix.length))) return path;
  return path.slice(prefix.length + 1);
}

export function showActionResults(host: HTMLElement, root: string, action: LibraryAction, results: ActionResult[]): void {
  const summary = required<HTMLElement>(host, "[data-library-result-text]");
  const details = required<HTMLDetailsElement>(host, "details");
  const list = required<HTMLUListElement>(details, "ul");
  const counts = new Map<ActionResult["status"], number>();
  for (const result of results) counts.set(result.status, (counts.get(result.status) ?? 0) + 1);
  const totals = [...counts].map(([status, count]) => `${count} ${status}`);
  if (action === "archiveAircraft") summary.textContent = "Aircraft archived.";
  else if (action === "restoreAircraft") summary.textContent = "Aircraft restored.";
  else if (action === "planMove") summary.textContent = "No selected recordings can be moved.";
  else summary.textContent = `${actionLabels[action]}. ${totals.length ? totals.join(" · ") : "No changes"}.`;
  const rows = results.flatMap((result) => {
    if (result.status === "updated" || result.status === "ready") return [];
    const item = document.createElement("li");
    const outcome = result.message || result.status;
    const destination = result.destination ? ` → ${pathLabel(root, result.destination)}` : "";
    item.textContent = `${pathLabel(root, result.path)}${destination} — ${outcome}`;
    return [item];
  });
  list.replaceChildren(...rows);
  details.hidden = rows.length === 0;
  details.open = results.some(result => result.status === "failed" || result.status === "skipped");
  host.hidden = false;
}

export function confirmLibraryMoves(dialog: HTMLDialogElement, root: string, response: ActionResponse): Promise<boolean> {
  const summary = required<HTMLElement>(dialog, "[data-move-summary]");
  const proposed = required<HTMLUListElement>(dialog, "[data-move-proposed]");
  const exclusions = required<HTMLUListElement>(dialog, "[data-move-exclusions]");
  const selected = response.moves.length;
  summary.textContent = `${selected} recording${selected === 1 ? "" : "s"} will move to the paths shown below.`;
  proposed.replaceChildren(...response.moves.map((move) => {
    const row = document.createElement("li");
    const from = document.createElement("span");
    from.textContent = pathLabel(root, move.source);
    const to = document.createElement("strong");
    to.textContent = `→ ${pathLabel(root, move.destination)}`;
    row.append(from, to);
    return row;
  }));
  exclusions.replaceChildren(...response.results.filter(result => result.status !== "ready").map((result) => {
    const row = document.createElement("li");
    row.textContent = `${pathLabel(root, result.path)} — ${result.message || result.status}`;
    return row;
  }));
  required<HTMLElement>(dialog, "[data-move-skipped]").hidden = !exclusions.children.length;
  dialog.returnValue = "";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "move"), { once: true });
    dialog.showModal();
  });
}
