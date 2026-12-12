import { invoke } from "@tauri-apps/api/core";

export interface SiteRecord {
  id: number;
  key: string;
  memberOrdinal: number | null;
  model: string;
  date: string;
  inferred: boolean;
  dateSource: string;
  channels: string[];
}

export interface Site {
  id: number;
  name: string;
  notes: string;
  center: [number, number];
  origin: [number, number];
  records: SiteRecord[];
  combinedChannelAliases: Record<string, string>;
}

export interface SiteSnapshot {
  revision: string;
  scanned: number;
  cached: number;
  removed: number;
  statusCounts: Record<string, number>;
  sites: Site[];
}

export type HeightSource = "gps" | "altitude";

export interface CombinedQuery {
  dateFrom: string;
  dateTo: string;
  channel: string;
  edge: number;
  reference?: string;
  mode?: "ratio" | "difference" | "db_power";
  bounds?: [number, number];
  heightSource?: HeightSource;
}

export function siteIndex(path: string, retryErrors = false): Promise<SiteSnapshot> {
  return invoke("site_index", { path, retryErrors });
}

export function siteCancelScan(): Promise<void> {
  return invoke("site_cancel_scan");
}

export function siteForRecording(revision: string, path: string): Promise<number | null> {
  return invoke("site_for_recording", { revision, path });
}

export function siteCancelQuery(kind: "combined" | "history" | "volume"): Promise<void> {
  return invoke("site_cancel_query", { kind });
}

export function siteSave(revision: string, siteId: number, name: string, notes: string): Promise<void> {
  return invoke("site_save", { revision, siteId, name, notes });
}

export function siteCombined<T>(revision: string, siteId: number, query: CombinedQuery): Promise<T> {
  return invoke("site_combined", { revision, siteId, query });
}

export function siteHistory<T>(revision: string, siteId: number): Promise<T> {
  return invoke("site_history", { revision, siteId });
}

export function siteVolume<T>(revision: string, siteId: number, ids: number[], channel: string,
  edge: number, heightSource: HeightSource): Promise<T> {
  return invoke("site_volume", { revision, siteId, ids, channel, edge, heightSource });
}
