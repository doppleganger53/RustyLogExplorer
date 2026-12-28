import type { FlightLog } from "./flight-api";
import { icon } from "./ui";

// Use the opened file alone. The active Library can change while this recording stays open.
export function setRecordingTitle(host: HTMLElement, log: FlightLog, level: "h1" | "h2") {
  const title = document.createElement(level);
  if (level === "h1") title.dataset.fileTitle = "";
  title.textContent = log.fileName;
  title.title = log.sourcePath;

  const path = document.createElement("code");
  path.popover = "auto";
  path.dataset.recordingPath = "";
  path.textContent = log.sourcePath;

  const button = document.createElement("button");
  button.type = "button";
  button.popoverTargetElement = path;
  button.title = log.sourcePath;
  button.dataset.recordingFolder = "";
  button.innerHTML = icon("folder");
  const folder = document.createElement("span");
  const parts = log.sourcePath.replace(/^\\\\\?\\(?:UNC\\)?/i, "").split(/[/\\]+/).filter(Boolean);
  folder.textContent = parts.slice(-3, -1).join(" / ") || (log.sourcePath.startsWith("/") ? "/" : ".");
  button.setAttribute("aria-label", `Show full recording path for ${folder.textContent}`);
  button.append(folder);
  host.replaceChildren(title, button, path);
}
