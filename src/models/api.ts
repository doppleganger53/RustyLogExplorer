import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { required } from "../ui";
import type { SensorRow } from "./sensors";
import type { PhysicalControl, PhysicalSource, SignalGraph } from "./signal-model";

export interface ModelSource { path: string; member?: string | null }
export type StoredValue =
  | { type: "integer"; stored: number }
  | { type: "text"; stored: string }
  | { type: "array"; stored: unknown[] }
  | { type: "fixed_point"; stored: { raw: number; scale: number } }
  | { type: "enum"; stored: { raw: number; label: string | null } }
  | { type: "source"; stored: { category: number; member: number; options: number } }
  | { type: "reference"; stored: { collection: string; slot: number } }
  | { type: "absent" | "opaque" };

export interface Setting {
  typed: StoredValue;
  section: string;
  path: string;
  access: string;
  value: string;
  offset: number;
  length: number;
}

export interface Difference {
  section: string;
  path: string;
  kind: string;
  before: string | null;
  after: string | null;
}

export type TelemetryCoverage = { state: "unread" }
  | { state: "partial"; declaredRecords: number; decodedRecords: number }
  | { state: "complete"; records: number };

export interface DecodeStop {
  path: string;
  offset: number;
  reason: string;
  recordName: string | null;
  recordType: string | null;
}

export interface Snapshot {
  revision: number;
  source: ModelSource;
  earlier: ModelSource | null;
  editable: boolean;
  settings: Setting[];
  differences: (Difference & { currentField: string | null })[];
  warnings: string[];
  defects: { description: string; fields: string[] }[];
  unused: string[];
  coverageNotes: string[];
  signalSensorFields: Setting[];
  controlInventory: PhysicalControl[];
  physicalSources: Record<string, PhysicalSource>;
  signalGraph: SignalGraph;
  graph: {
    nodes: { path: string; label: string }[];
    edges: { from: string; to: string; field: string; status: "resolved" | "missing" | "unresolved" }[];
    coverage: string[];
  };
  sensors: SensorRow[];
  telemetryCoverage: TelemetryCoverage;
  earlierTelemetryCoverage: TelemetryCoverage | null;
  decodeStop: DecodeStop | null;
  comparisonLimited: boolean;
  staged: Difference[];
  duplicateWarnings: string[];
}

export function sourceName(source: ModelSource): string {
  const name = source.path.split(/[\\/]/).pop() || source.path;
  return source.member ? `${name} › ${source.member}` : name;
}

export async function pickModel(dialog: HTMLDialogElement, title: string): Promise<ModelSource | null> {
  const path = await open({ title, filters: [{ name: "ETHOS model or archive", extensions: ["bin", "zip"] }] });
  if (!path || !/\.zip$/i.test(path)) return path ? { path } : null;

  const members = await invoke<string[]>("models_members", { path });
  // A modal in a hidden view would make the entire WebView inert.
  if (dialog.closest("[hidden]")) return null;
  const select = required<HTMLSelectElement>(dialog, "[data-member]");
  select.replaceChildren(...members.map(name => new Option(name, name)));
  required(dialog, "p").textContent = sourceName({ path });
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise<void>(resolve => dialog.addEventListener("close", () => resolve(), { once: true }));
  return dialog.returnValue === "open" ? { path, member: select.value } : null;
}
