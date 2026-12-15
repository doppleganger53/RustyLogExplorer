import type { PhysicalControl, SignalLink, SignalRole, SignalNode } from "./signal-model";

export interface ExplorerNav {
  mode?: string;
  changeMode(mode?: string): void;
  connect(start: string, target: string): void;
  back(): void;
  summary(): void;
  whole(): void;
  sensorGraph(): void;
  functions(): void;
  list(section?: string): void;
  trace(id: string): void;
  details(id: string): void;
  setting(path: string): void;
  health(): void;
  availability(): void;
  diagnostics(): void;
}

export interface DiagramState {
  order?: "mixes" | "inputs" | "channels";
  hiddenLines?: Set<SignalRole | "unknown">;
  zoom?: number;
  left?: number;
  top?: number;
  expanded: Set<string>;
  collapsed: Set<string>;
  focus?: string;
}

export interface DiagramView {
  nodes: SignalNode[];
  links: SignalLink[];
  selected?: string;
  paired: string[];
  overview: boolean;
  area?: TraceState["area"];
  controls?: PhysicalControl[];
  resetGroup?: Set<string>;
  state: DiagramState;
  preview(id: string): { nodes: Set<string>; links: Set<SignalLink> };
  select(id: string, pair: boolean): void;
  icon(node: SignalNode): HTMLElement;
  caption(node: SignalNode): string;
  describe(link: SignalLink): string;
}

export interface TraceState {
  selected?: string;
  target?: string;
  area?: "functions" | "sensors";
  keyOpen?: boolean;
  direct?: boolean;
  expanded: Set<string>;
  paired: string[];
  diagram: DiagramState;
}

export function newTrace(): TraceState {
  return { expanded: new Set(), paired: [], diagram: { expanded: new Set(), collapsed: new Set() } };
}
