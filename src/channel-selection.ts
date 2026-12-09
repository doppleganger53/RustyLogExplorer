import type { Channel } from "./flight-api";

const selectionKey = "rusty-log-explorer.selected-columns";
const preferredColumns = [
  "VFAS(V)",
  "TRUE Current(A)",
  "Current(A)",
  "RxBatt(V)",
  "BEC voltage(V)",
  "VFR 2.4G(%)",
  "Rx VFR(%)",
  "VFR 900M(%)",
  "RSSI 2.4G(dB)",
  "RSSI 900M(dB)",
  "Altitude(m)",
];
const suggestionLimit = 5;

type SelectionStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): SelectionStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readSelection(storage: SelectionStorage | null): string[] {
  try {
    const stored: unknown = JSON.parse(storage?.getItem(selectionKey) ?? "[]");
    if (Array.isArray(stored) && stored.every((label) => typeof label === "string")) return stored;
  } catch {
    return [];
  }
  return [];
}

export class ChannelSelection {
  private remembered: Set<string>;

  constructor(private readonly storage = browserStorage()) {
    this.remembered = new Set(readSelection(storage));
  }

  initialChannels(channels: readonly Channel[]): Set<number> {
    const matching = channels.filter(({ label }) => this.remembered.has(label));
    if (matching.length > 0) return new Set(matching.map(({ id }) => id));

    const available = new Set(channels.map(({ label }) => label));
    const suggested = new Set(preferredColumns.filter((label) => available.has(label)).slice(0, suggestionLimit));
    for (const { label } of channels) {
      if (suggested.size >= suggestionLimit) break;
      suggested.add(label);
    }
    return new Set(channels.filter(({ label }) => suggested.has(label)).map(({ id }) => id));
  }

  remember(channels: readonly Channel[], selected: ReadonlySet<number>): void {
    this.remembered = new Set(channels.filter(({ id }) => selected.has(id)).map(({ label }) => label));
    try {
      this.storage?.setItem(selectionKey, JSON.stringify([...this.remembered]));
    } catch {
      // The session selection still works if WebView storage cannot be written.
    }
  }
}
