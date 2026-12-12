import type { LibraryInterval } from "./library-model";

// Format the source's wall clock directly. Parsing a dated string with Date
// would move offset-bearing samples into the computer's time zone.
export function clockLabel(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

export function timestampLabel(stamp: string, includeDate = true): string {
  const parts = /^(?:(\d{4}-\d\d-\d\d)[T ])?(\d{1,2}):(\d\d)/u.exec(stamp);
  if (!parts) return stamp;
  const date = includeDate && parts[1] ? parts[1] + " " : "";
  return date + clockLabel(Number(parts[2]) * 60 + Number(parts[3]));
}

export function intervalLabel({ startTimestamp: start, endTimestamp: end }: LibraryInterval): string {
  if (!start || !end) return "Time unavailable";
  const crossesDate = start.length > 10 && start[10] === "T" && start.slice(0, 10) !== end.slice(0, 10);
  const first = timestampLabel(start, crossesDate);
  const last = timestampLabel(end, crossesDate);
  return first === last ? first : `${first} – ${last}`;
}

export function durationLabel(seconds: number | null): string {
  if (seconds === null) return "Unknown";
  const total = Math.round(seconds);
  if (!total && seconds > 0) return "<1s";
  const hours = Math.floor(total / 3600);
  return (hours ? hours + "h " : "") + Math.floor(total / 60) % 60 + "m " + String(total % 60).padStart(2, "0") + "s";
}

export function fileSize(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB`
    : bytes >= 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${bytes.toLocaleString()} B`;
}
