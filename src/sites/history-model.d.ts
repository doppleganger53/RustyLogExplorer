import type { Coverage, Grid, HistoryDataset, HistoryVolume, Period, Range } from "./data";

export interface CellPosition { x: number; y: number }
export interface HistoryCell extends CellPosition {
  z?: number;
  value: number;
  logs: number;
  samples: number;
  lastSeen: string;
  carried: boolean;
}

export interface HistorySeries { name: string; points: (number | null)[] }
export interface Selection {
  aircraft: string;
  link: string;
  channel: string;
  cellSize: Grid;
  granularity: Period;
  history: boolean;
  halfLife: number;
}

export interface PreparedHistory {
  periods: string[];
  chartPeriods: string[];
  periodGroups: HistoryDataset["logs"][];
  frameAt(index: number): Map<string, HistoryCell>;
  recordingCounts: number[];
  series(pin?: CellPosition | null): HistorySeries[];
  range: Range;
  unit: string;
  loss: boolean;
}

export interface PreparedVolume {
  frameAt(index: number): Map<string, HistoryCell>;
  coverageAt(index: number): Coverage;
}

export class ReceptionHistoryModel {
  constructor(dataset: HistoryDataset);
  aircraft: string[];
  metadata: Map<string, { unit: string; family: string; loss: boolean }>;
  links(aircraft?: string): string[];
  matching(aircraft: string, link: string): (HistoryDataset["logs"][number] & { names: string[] })[];
  channels(aircraft?: string, link?: string): string[];
  prepare(selection: Selection): PreparedHistory;
  prepareVolume(selection: Selection, ground: PreparedHistory, logs: HistoryVolume["logs"]): PreparedVolume;
}
