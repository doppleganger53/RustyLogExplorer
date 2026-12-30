export interface TrendFlight {
  id: string;
  aircraft: string;
  displayStart: string;
  duration: string;
  number: number | null;
  sourceName: string;
  digest: string;
  startSourceRow: number;
  endSourceRow: number;
  excludedRows: number;
  reason: string | null;
  manual: boolean;
}
export interface TrendSnapshot {
  root: string;
  output: string;
  /** Zero identifies a cached, display-only inbox pending reconciliation. */
  revision: number;
  fleet: {
    aircraft: string[];
    flights: TrendFlight[];
    originalFlights?: TrendFlight[];
    files: number;
    readCount: number;
    analyzed: number;
    duplicates: number;
    pending: number;
    manual: number;
    libraryChanged: boolean;
    updates: FileUpdate[];
    errors: string[];
    incomplete: string[];
    pendingFlights: PendingFlight[];
    conflicts: SourceConflict[];
  };
  health: Health;
  defaults: Partial<Record<Role, RuleSpec>>;
  settings: Settings;
  undo: Change | null;
  notices: string[];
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
export type Group = "rf" | "pack" | "receiver" | "servos" | "propulsion";

export type Role = "unmapped" | "receiverVfr" | "pathVfr" | "rssi" | "cellSpread" | "weakestCell" | "cellVoltage" | "packVoltage" | "fuel" | "rail" | "railDifference" | "receiverCurrent" | "servoCurrent" | "servoVoltage" | "servoTemperature" | "smokeCurrent" | "smokeTemperature" | "electricCurrent" | "rpm" | "escTemperature" | "cylinderTemperature" | "exhaustTemperature" | "turbineEgt" | "calculated";

export type Severity = "watch" | "investigate" | "critical";

export type Condition = "unavailable" | "contextOnly" | "unmapped" | "learning" | "inRange" | "paused" | "stale" | "incomplete" | "watch" | "investigate" | "critical";

export type Kind = "trend" | "drift" | "event" | "setup" | "streak";

export type Queue = "active" | "later" | "history";

export type Direction = "above" | "below";

export type Decision = "inherit" | "include" | "exclude" | "explainable";

export type Action = "acknowledge" | "unacknowledge" | "snooze" | "mute" | "unmute" | "pause" | "resume" | "wake";

export interface Critical {
  enabled: boolean;
  threshold: number;
  unit: string;
  direction: Direction;
  seconds: number;
  hardware: string;
  period: string;
  provenance: string;
  note: string;
}

export interface RuleSpec {
  confirmed: boolean;
  installation: string;
  enabled: boolean;
  trend: boolean;
  direction: Direction;
  absolute: number;
  fraction: number;
  minimumScale: number;
  window: number;
  consecutive: boolean;
  drift: boolean;
  minimumDuration: number;
  eventPeriod: string;
  eventEnabled: boolean;
  eventThreshold: number | null;
  eventSeconds: number | null;
  critical: Critical | null;
}

export interface Patch {
  confirmed: boolean | null;
  installation: string | null;
  enabled: boolean | null;
  absolute: number | null;
  fraction: number | null;
  minimumScale: number | null;
  drift: boolean | null;
  minimumDuration: number | null;
  eventPeriod: string | null;
  eventEnabled: boolean | null;
  eventThreshold: number | null;
  eventSeconds: number | null;
  critical: Critical | null;
  reset: string[];
}

export interface Choice {
  decision: Decision;
  reason: string;
}

export interface Boundary {
  scopeId: string;
  firstFlightId: string;
  start: string;
  note: string;
}

export interface Attention {
  acknowledged: Severity | null;
  muted: boolean;
  paused: boolean;
  until: number | null;
  flights: number | null;
  since: string;
  observed: string[];
}

export interface Assignment {
  group: Group;
  confirmedMeaning: string;
  role: Role;
  defaults: Patch | null;
}

export interface Pause {
  sensorId: string;
  start: string;
  end: string | null;
}

export interface Settings {
  overrides: Record<string, Patch>;
  archivedLimits: Record<string, Patch>;
  quality: Record<string, Choice>;
  qualified: Record<string, Choice>;
  equipment: Boundary[];
  attention: Record<string, Attention>;
  reviewed: string[];
  reviewBatches: Record<string, string>;
  reviewedThrough: Record<string, string>;
  pauses: Pause[];
  assignments: Record<string, Assignment>;
  aliases: Record<string, string>;
  sources: Record<string, string>;
}

export interface PendingFlight {
  aircraft: string;
  candidateId: string;
  displayStart: string;
  duration: string;
  path: string;
}

export interface SourceConflict {
  id: string;
  aircraft: string;
  displayStart: string;
  reason: string;
  selected: string | null;
  options: TrendFlight[];
}

export interface Window {
  value: number;
  row: number;
  startRow: number;
  endRow: number;
  start: number;
  end: number;
}

export interface Run {
  rule: string;
  severity: Severity;
  start: number;
  end: number;
  row: number;
  endRow: number;
  value: number;
  threshold: number;
  deviceGroup: string;
}

export interface ContextValue {
  label: string;
  value: number | null;
  unit: string;
}

export interface Assessment {
  id: string;
  flightId: string;
  explained: boolean;
  period: string;
  raw: Window | null;
  sustained: Window | null;
  absoluteRaw: number | null;
  absoluteSustained: number | null;
  rowCoverage: number;
  timeCoverage: number;
  reason: string | null;
  qualified: boolean;
  hit: boolean;
  hits: number;
  denominator: number;
  reference: number[];
  median: number | null;
  threshold: number | null;
  margin: number | null;
  context: ContextValue[];
  rawContext: ContextValue[];
  runs: Run[];
  contributors: string[];
  related: string[];
}

export interface Sensor {
  id: string;
  aircraft: string;
  label: string;
  unit: string;
  originalUnit: string;
  group: Group;
  role: Role;
  device: string;
  condition: Condition;
  rule: RuleSpec;
  periodRules: Record<string, RuleSpec>;
  fleetScope: string;
  aircraftScope: string;
  groupScope: string;
  markers: string[];
  points: Assessment[];
  warnings: string[];
  calculation: string | null;
}

export interface Evidence {
  id: string;
  flightId: string;
  run: Run;
}

/** Native fit over comparable flights, indexed into the complete sensor history.
 * The x coordinate for the fit is the ordinal within indices, including zero. */
export interface DriftLine {
  indices: number[];
  slope: number;
  intercept: number;
}

export interface Finding {
  id: string;
  incidentId: string;
  sensorId: string;
  aircraft: string;
  group: Group;
  severity: Severity;
  kind: Kind;
  queue: Queue;
  opened: string;
  latest: string;
  recovered: string | null;
  title: string;
  explanation: string;
  acknowledged: boolean;
  muted: boolean;
  paused: boolean;
  snoozed: boolean;
  evidence: Evidence[];
  drift?: DriftLine | null;
}

export interface Health {
  sensors: Sensor[];
  findings: Finding[];
  unread: number;
}

export interface Change {
  id: string;
  label: string;
}

export interface Impact {
  sensorId: string;
  label: string;
  beforeReference: string[];
  afterReference: string[];
  beforeQualified: number;
  afterQualified: number;
  beforeThreshold: number | null;
  afterThreshold: number | null;
  beforeHits: number;
  afterHits: number;
}

export interface Preview {
  impacts: Impact[];
  opened: number;
  cleared: number;
  warnings: string[];
}

export type Edit =
  | {kind: "configureMany"; updates: {scopeId: string; patch: Patch}[]}
  | {kind: "quality"; sensorId: string; flightId: string; decision: Decision; reason: string}
  | {kind: "qualify"; aircraftId: string; flightId: string; decision: Decision; reason: string}
  | {kind: "configure"; scopeId: string; patch: Patch}
  | {kind: "equipment"; scopeId: string; firstFlightId: string; note: string; proposalId: string | null}
  | {kind: "attention"; findingId: string; action: Action; expiry: number | null}
  | {kind: "reviewEvent"; eventId: string; observedEvidenceIds: string[]}
  | {kind: "assign"; calculationIds: string[]; group: Group; confirmedMeaning: string; role: Role; defaults: Patch | null}
  | {kind: "linkHistory"; sourceIds: string[]; canonicalId: string; resolution: string}
  | {kind: "resolveSource"; conflictId: string; flightId: string | null}
  | {kind: "undo"; changeId: string};

export interface ReadingRequest {
  snapshot: TrendSnapshot;
  sensor: Sensor;
  point: Assessment;
  anchor: "raw" | "sustained";
  findingId?: string;
  baselineFlightId?: string;
  contributor?: string;
  isCurrent(): boolean;
}

export interface TrendActions {
  openReading(request: ReadingRequest): Promise<boolean>;
  edit(snapshot: TrendSnapshot, edit: Edit, preview: false): Promise<TrendSnapshot>;
  preview(snapshot: TrendSnapshot, edit: Edit): Promise<Preview>;
  updates(): void;
  review(aircraft?: string, candidateId?: string): void;
  retry(): void;
  error(message: string): void;
}
export interface TrendsView {
  setSnapshot(snapshot: TrendSnapshot | null, status: string): void;
  show(): void;
  hide(): void;
  refreshUnits(): void;
}
export type ChartRange = "all" | "last20" | "since";
export type ControlKind = "settings" | "rule" | "equipment" | "quality" | "explain" | "attention" | "assign" | "link" | "sources" | "flights";
export interface ControlContext {
  snapshot: TrendSnapshot;
  sensor: Sensor | null;
  finding: Finding | null;
  selectedId: string | null;
  actions: TrendActions;
  kind: ControlKind;
  applied(edit: Edit, result: TrendSnapshot): void;
  isCurrent(): boolean;
}
export interface EvidenceContext {
  snapshot: TrendSnapshot;
  sensor: Sensor;
  finding: Finding | null;
  selectedId: string | null;
  actions: TrendActions;
  range: ChartRange;
  selectFlight(flightId: string): void;
  selectSensor(sensorId: string, flightId?: string): void;
  setRange(range: ChartRange): void;
  control(kind: ControlKind, flightId?: string): void;
  isCurrent(): boolean;
}

export const groups: Record<Group, string> = {
  rf: "RF link",
  pack: "Flight pack",
  receiver: "Receiver power",
  servos: "Servos and controls",
  propulsion: "Propulsion",
};
