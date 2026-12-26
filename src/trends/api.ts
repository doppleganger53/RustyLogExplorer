export type Metric = "servoCurrent" | "servoTemperature" | "vfr" | "rpm" | "receiverVoltage" | "escTemperature" | "packVoltage" | "cellVoltage" | "rssi";
export type Status = "learning" | "new" | "ongoing" | "recovered" | "inRange" | "paused" | "unavailable";
export interface Rule {
  enabled: boolean;
  /** Positive percent, percentage points, delta °F, V, or dB. */
  limit: number;
}
export interface Rules {
  repeat: number;
  defaults: Record<Metric, Rule>;
  overrides: Record<string, Rule>;
}
export interface TrendFlight {
  id: string;
  aircraft: string;
  displayStart: string;
  duration: string;
  number: number | null;
  digest: string;
  startSourceRow: number;
  endSourceRow: number;
  excludedRows: number;
  reason: string | null;
  manual: boolean;
}
export interface Point {
  flightId: string;
  value: number | null;
  reason: string | null;
  suspect: string | null;
  hit: boolean;
}
export interface Series {
  id: string;
  aircraft: string;
  label: string;
  unit: string;
  metric: Metric;
  component: string;
  peak: boolean;
  relative: boolean;
  rule: Rule;
  points: Point[];
  markers: string[];
  reference: string[];
  recent: string[];
  previous: string[];
  fixed: number | null;
  current: number | null;
  /** Signed delta in percent (40 = 40%) for relative series, recorded units otherwise. */
  change: number | null;
  previousChange: number | null;
  threshold: number | null;
  status: Status;
  hits: number;
  recovery: number;
  opened: string | null;
  episode: string | null;
  unread: boolean;
  transitions: {flightId: string; status: Status}[];
  warnings: string[];
}
export interface TrendSnapshot {
  root: string;
  output: string;
  /** Zero identifies a cached, display-only inbox pending reconciliation. */
  revision: number;
  fleet: {
    aircraft: string[];
    flights: TrendFlight[];
    files: number;
    readCount: number;
    analyzed: number;
    duplicates: number;
    pending: number;
    manual: number;
    libraryChanged: boolean;
    updates: FileUpdate[];
    errors: string[];
  };
  series: Series[];
  rules: Rules;
  factory: Rules;
  omitted: Record<string, string[]>;
  checkedAt: number;
  added: string[];
  changes: { aircraft: string; seriesId: string; flightId: string; recovered: boolean }[];
}
export interface FileUpdate {
  path: string;
  aircraft: string;
  changed: boolean;
  automatic: number;
  manual: number;
  duplicates: number;
  pending: number;
  error: string | null;
  retryable: boolean;
}
export type Edit =
  | {kind: "rules"; rules: Rules}
  | {kind: "equipment"; id: string; flightId: string}
  | {kind: "undoEquipment"; id: string}
  | {kind: "review"; id: string; reviewed: boolean}
  | {kind: "quality"; id: string; omitted: string[]}
  | {kind: "undoQuality"; id: string}
  | {kind: "resetReference"; id: string};

export interface ReadingRequest {
  snapshot: TrendSnapshot;
  series: Series;
  flight: TrendFlight;
  point: Point;
  isCurrent(): boolean;
}

export interface TrendActions {
  openReading: (request: ReadingRequest) => Promise<boolean>;
  /** Apply publishes the snapshot to the app, including Trends, before resolving. */
  edit: (snapshot: TrendSnapshot, edit: Edit, preview: boolean) => Promise<TrendSnapshot>;
  updates: () => void;
  retry: () => void;
  error: (message: string) => void;
}
export interface TrendsView {
  setSnapshot(snapshot: TrendSnapshot | null, status: string): void;
  show(): void;
  hide(): void;
  refreshUnits(): void;
}
export type ChartRange = "lifetime" | "last15" | "since";
export type ControlKind = "customize" | "rule" | "reference" | "equipment" | "quality";
export interface ControlContext {
  snapshot: TrendSnapshot;
  series: Series | null;
  selectedId: string | null;
  actions: TrendActions;
  applied: (edit: Edit, result: TrendSnapshot) => void;
}
export interface EvidenceContext {
  snapshot: TrendSnapshot;
  series: Series;
  /** Explicit selection only. Display latest valid point by default. */
  selectedId: string | null;
  range: ChartRange;
  points: Point[];
  sinceAvailable: boolean;
  selectFlight: (flightId: string) => void;
  selectSeries: (seriesId: string, flightId: string) => void;
  setRange: (range: ChartRange) => void;
  control: (kind: ControlKind, flightId?: string) => void;
  undoEquipment: () => void;
  toggleReview: () => void;
  openReading: TrendActions["openReading"];
  isCurrent: () => boolean;
}
