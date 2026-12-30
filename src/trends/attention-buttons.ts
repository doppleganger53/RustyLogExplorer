import { esc } from "../flight-history/workspace-views";
import type { Action, Finding } from "./api";

type Scope = "row" | "detail";

function button(action: Action, id: string, label: string, focus: string, pressed: boolean, live: boolean, shape: string) {
  return `<button type="button" data-attention-action="${action}" data-attention-id="${esc(id)}"
    data-trend-focus="${esc(focus)}" title="${esc(label)}" aria-label="${esc(label)}"
    aria-pressed="${pressed}" ${live ? "" : "disabled"}>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shape}</svg></button>`;
}

export function muteButton(sensorId: string, sensorLabel: string, muted: boolean, scope: Scope, live: boolean,
  focusId = sensorId) {
  return button(muted ? "unmute" : "mute", sensorId, (muted ? "Unmute sensor" : "Mute sensor") + " · " + sensorLabel,
    scope + "-mute-" + focusId, muted, live, '<circle cx="12" cy="12" r="9"/><path d="M6 6l12 12"/>');
}

export function attentionButtons(f: Finding, sensorLabel: string, scope: Scope, live: boolean) {
  if (f.queue !== "active") return "";
  const label = f.aircraft + " · " + sensorLabel;
  return button(f.read ? "markUnread" : "markRead", f.id,
    (f.read ? "Mark unread" : "Mark read") + " · " + label + " · " + f.title, scope + "-read-" + f.id,
    f.read, live, '<rect x="3" y="3" width="18" height="18" rx="3"/>' + (f.read ? '<path d="m7 12 3 3 7-7"/>' : "")) +
    muteButton(f.sensorId, label, f.muted, scope, live, f.id);
}
