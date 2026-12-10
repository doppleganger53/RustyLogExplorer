// SPDX-License-Identifier: GPL-3.0-or-later
// Adapted from SloppyLogExplorer's history-model.js at ba1659f.
// A site dataset contains recording medians at each resolution. Prepare period changes
// once per filter selection so playback never reloads a recording or recomputes a trend.
import type { Coverage, Grid, HistoryDataset, HistoryVolume, Period, Range } from "./data";
import { calendarDay } from "./data";

type HistoryLog = HistoryDataset["logs"][number];
type LinkedRecord = HistoryLog & { names: string[]; link: string; day: number };
type WeightedCell = HistoryCell & { weight: number; day: number };
type Reading = [x: number, y: number, value: number, samples: number, z?: number];
type Readings = (record: HistoryLog) => Iterable<Reading>;
type CellMap = Map<string, HistoryCell>;
type ChannelInfo = { unit: string; family: string; loss: boolean };

type Trend = { name: string; updates: CellMap[]; field: (number | null)[] };

const metricPatterns: [RegExp, string][] = [
  [/\b(?:rx|tx)?vfr\b/i, "VFR"],
  [/\b(?:(?:rx|tx)?rssi\d*|[12]rss|[rt]rss|signal strength)\b/i, "RSSI"],
  [/\b(?:[rt]?snr)\b/i, "SNR"],
  [/\b(?:[rt]qly|link quality|lq)\b/i, "link quality"],
  [/\bfades\b/i, "fades"],
  [/\bframe losses\b/i, "frame losses"],
  [/\bholds\b/i, "holds"],
];
const bandPatterns: [RegExp, string][] = [
  [/\b(?:2[.,]4(?:\s*g(?:hz)?)?|2g4)\b/i, "2.4 GHz"],
  [/\b900(?:\s*m(?:hz)?)?\b/i, "900 MHz"],
  [/\blo\s*ra\b/i, "LoRa"],
];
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
  periodDays: number[];
  chartPeriods: string[];
  periodGroups: LinkedRecord[][];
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

const ordered = (values: string[]) => Array.from(new Set(values)).sort();

function quantile(sorted: number[], fraction: number) {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
}

function channelNames(records: LinkedRecord[]) {
  const names = new Set<string>();
  for (const record of records) {
    for (const name of record.names) names.add(name);
  }
  return Array.from(names).sort();
}

function channelInfo(name: string): ChannelInfo {
  const unitMatch = name.match(/\(([^()]*)\)\s*(?:\.\d+)?$/);
  const unit = unitMatch ? unitMatch[1].trim() : "";
  const metric = metricPatterns.find(([pattern]) => pattern.test(name));
  const kind = metric ? metric[1] : name;
  return {
    unit,
    // Without recorded units, compare only identical headers.
    family: unit ? kind + "|" + unit.toLowerCase() : name,
    loss: ["fades", "frame losses", "holds"].includes(kind),
  };
}

function recordedLink(names: string[]) {
  if (names.some(name => /^Spektrum\s/i.test(name))) return "Spektrum";
  const bands = bandPatterns.filter(([pattern]) => names.some(name => pattern.test(name)))
    .map(([, label]) => label);
  return bands.length ? bands.join(" + ") : "Unspecified";
}

function periodChanges(records: HistoryLog[], readings: Readings): CellMap {
  const cells = new Map<string, { x: number; y: number; z?: number; values: number[]; samples: number; lastSeen: string }>();
  for (const record of records) {
    for (const [x, y, value, samples, z] of readings(record)) {
      const key = z === undefined ? x + "," + y : x + "," + y + "," + z;
      let cell = cells.get(key);
      if (!cell) {
        cell = { x, y, z, values: [], samples: 0, lastSeen: record.date };
        cells.set(key, cell);
      }
      cell.values.push(value);
      cell.samples += samples;
      cell.lastSeen = record.date;
    }
  }
  const changes: CellMap = new Map();
  for (const [key, cell] of cells) {
    changes.set(key, {
      x: cell.x, y: cell.y, z: cell.z, value: quantile(cell.values.sort((a, b) => a - b), 0.5)!,
      logs: cell.values.length, samples: cell.samples, lastSeen: cell.lastSeen, carried: false,
    });
  }
  return changes;
}

function historyChanges(state: Map<string, WeightedCell>, records: LinkedRecord[], readings: Readings, halfLife: number): CellMap {
  const changes: CellMap = new Map();
  for (const record of records) {
    for (const [x, y, value, samples, z] of readings(record)) {
      const key = z === undefined ? x + "," + y : x + "," + y + "," + z;
      const old = state.get(key);
      // Weights are relative to the last visit, which keeps isolated cells stable
      // even if the next observation comes years later or the user rewinds.
      const priorWeight = old ? old.weight * 2 ** ((old.day - record.day) / halfLife) : 0;
      const weight = priorWeight + 1;
      const cell = {
        x, y, z, value: ((old ? old.value : 0) * priorWeight + value) / weight,
        weight, day: record.day, lastSeen: record.date, carried: false,
        logs: (old ? old.logs : 0) + 1, samples: (old ? old.samples : 0) + samples,
      };
      state.set(key, cell);
      changes.set(key, cell);
    }
  }
  return changes;
}

function trendsForChannel(
  groups: LinkedRecord[][], size: Grid, channel: string, history: boolean, halfLife: number, loss: boolean,
): Trend {
  const updates: CellMap[] = [];
  const field: (number | null)[] = [];
  const throughDate = new Map<string, WeightedCell>();
  const readings: Readings = record => record.grids[size][channel] || [];
  for (const records of groups) {
    const updated = history
      ? historyChanges(throughDate, records, readings, halfLife)
      : periodChanges(records, readings);
    updates.push(updated);
    const grid = history ? throughDate : updated;
    const values = Array.from(grid.values(), cell => cell.value).sort((a, b) => a - b);
    field.push(quantile(values, loss ? 0.9 : 0.1));
  }
  return {name: channel, updates, field};
}

function frameLookup(changes: CellMap[], history: boolean): PreparedHistory["frameAt"] {
  if (!history) return index => changes[index] ?? new Map();
  // Index visits by cell. Reverse scrubbing then costs about as much as going
  // forward, with just a few assembled endpoint maps held for crossfades.
  const visits = new Map<string, {index: number; cell: HistoryCell}[]>();
  changes.forEach((updated, index) => {
    for (const [key, cell] of updated) {
      const previous = visits.get(key);
      if (previous) previous.push({index, cell});
      else visits.set(key, [{index, cell}]);
    }
  });
  const cached = new Map<number, CellMap>();
  return index => {
    if (!changes[index]) return new Map();
    const known = cached.get(index);
    if (known) return known;
    const frame: CellMap = new Map();
    for (const [key, cellVisits] of visits) {
      if (cellVisits[0].index > index) break;
      let low = 0;
      let high = cellVisits.length;
      while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (cellVisits[middle].index <= index) low = middle;
        else high = middle;
      }
      const visit = cellVisits[low];
      frame.set(key, visit.index === index ? visit.cell : Object.assign({}, visit.cell, {carried: true}));
    }
    if (cached.size === 3) cached.delete(cached.keys().next().value!);
    cached.set(index, frame);
    return frame;
  };
}

function emptyCoverage(): Coverage {
  return {
    eligibleRecordings: 0, eligibleReadings: 0,
    gps: {recordings: 0, readings: 0}, altitude: {recordings: 0, readings: 0},
  };
}

function accumulateCoverage(total: Coverage, incoming: Coverage) {
  total.eligibleRecordings += incoming.eligibleRecordings;
  total.eligibleReadings += incoming.eligibleReadings;
  for (const source of ["gps", "altitude"] as const) {
    total[source].recordings += incoming[source].recordings;
    total[source].readings += incoming[source].readings;
  }
}

export class ReceptionHistoryModel {
  readonly aircraft: string[];
  readonly metadata = new Map<string, ChannelInfo>();
  private readonly records: LinkedRecord[];
  private readonly ranges = new Map<string, Range>();

  constructor(dataset: HistoryDataset) {
    this.records = dataset.logs.map(log => {
      const names = Object.keys(log.grids["5"]);
      return Object.assign({}, log, {names, link: recordedLink(names), day: calendarDay(log.date)});
    }).sort((a, b) => a.date.localeCompare(b.date));
    this.aircraft = ordered(this.records.map(rec => rec.model));
    for (const rec of this.records) {
      for (const name of rec.names) {
        if (!this.metadata.has(name)) this.metadata.set(name, channelInfo(name));
      }
    }
  }

  links(aircraft = "") {
    return ordered(this.records.filter(rec => !aircraft || rec.model === aircraft).map(rec => rec.link));
  }

  matching(aircraft: string, link: string) {
    return this.records.filter(rec => (!aircraft || rec.model === aircraft) && (!link || rec.link === link));
  }

  channels(aircraft = "", link = "") {
    return channelNames(this.matching(aircraft, link));
  }

  private colorRange(family: string, size: Grid): Range {
    const key = family + "|" + size;
    if (!this.ranges.has(key)) {
      const values = [];
      for (const rec of this.records) {
        for (const name of rec.names) {
          if (this.metadata.get(name)?.family === family) {
            for (const row of rec.grids[size][name]) values.push(row[2]);
          }
        }
      }
      values.sort((a, b) => a - b);
      const low = Math.floor(quantile(values, 0.05) ?? 0);
      const high = Math.ceil(quantile(values, 0.95) ?? 0);
      this.ranges.set(key, low === high ? [low - 1, high + 1] : [low, high]);
    }
    return this.ranges.get(key)!;
  }

  prepare({aircraft = "", link = "", channel, cellSize = 5, granularity = "day",
           history = false, halfLife = 90}: Selection): PreparedHistory {
    const info = this.metadata.get(channel);
    const records = this.matching(aircraft, link);
    const names = channelNames(records)
      .filter(name => info && this.metadata.get(name)?.family === info.family);
    const comparable = new Set(names);
    const byPeriod = new Map<string, LinkedRecord[]>();
    for (const record of records) {
      if (!record.names.some(name => comparable.has(name))) continue;
      const period = record.date.slice(0, granularity === "month" ? 7 : 10);
      const previous = byPeriod.get(period);
      if (previous) previous.push(record);
      else byPeriod.set(period, [record]);
    }
    const chartPeriods = Array.from(byPeriod.keys());
    const groups = Array.from(byPeriod.values());
    const charts = names.map(name => trendsForChannel(groups, cellSize, name, history, halfLife, info?.loss ?? false));
    const selected = charts.find(chart => chart.name === channel);
    const changes: CellMap[] = [];
    const periods: string[] = [];
    const periodDays: number[] = [];
    const periodGroups: LinkedRecord[][] = [];
    const recordingCounts: number[] = [];
    let cumulativeCount = 0;
    groups.forEach((group, index) => {
      const selectedRecords = group.filter(rec => rec.names.includes(channel));
      const count = selectedRecords.length;
      cumulativeCount += count;
      // A comparison channel may have been flown on another day. Keep its
      // trend point, but offer a map only when the selected channel has data.
      const contributing = history ? cumulativeCount : count;
      if (contributing > 0) {
        periods.push(chartPeriods[index]);
        // The monthly frame includes observations through the last recorded day of the month.
        periodDays.push(group[group.length - 1].day);
        periodGroups.push(selectedRecords);
        changes.push(selected!.updates[index]);
        recordingCounts.push(contributing);
      }
    });
    const series = (pin: CellPosition | null = null) => charts.map(chart => {
      if (!pin) return {name: chart.name, points: chart.field};
      const key = pin.x + "," + pin.y;
      let value: number | null = null;
      const points = chart.updates.map(updated => {
        const next = updated.get(key);
        if (next) value = next.value;
        else if (!history) value = null;
        return value;
      });
      return {name: chart.name, points};
    });
    return {
      periods, periodDays, chartPeriods, periodGroups, frameAt: frameLookup(changes, history), recordingCounts, series,
      range: info ? this.colorRange(info.family, cellSize) : [0, 1],
      unit: info ? info.unit : "", loss: info ? info.loss : false,
    };
  }

  prepareVolume(selection: Selection, ground: PreparedHistory, logs: HistoryVolume["logs"]): PreparedVolume {
    const {cellSize, channel, history, halfLife} = selection;
    const byId = new Map(logs.map(log => [log.id, log]));
    const readings: Readings = function* (record) {
      for (const [x, y, z, value, samples] of byId.get(record.id)?.cubes ?? []) {
        yield [x, y, value, samples, z];
      }
    };
    const throughDate = new Map<string, WeightedCell>();
    const total = emptyCoverage();
    const coverages: Coverage[] = [];
    const changes = ground.periodGroups.map(group => {
      const coverage = emptyCoverage();
      for (const record of group) {
        const paired = record.grids[cellSize][channel] ?? [];
        const incoming = byId.get(record.id)?.coverage;
        coverage.eligibleRecordings++;
        coverage.eligibleReadings += paired.reduce((sum, row) => sum + row[3], 0);
        if (incoming) {
          for (const source of ["gps", "altitude"] as const) {
            coverage[source].recordings += incoming[source].recordings;
            coverage[source].readings += incoming[source].readings;
          }
        }
      }
      if (history) {
        accumulateCoverage(total, coverage);
        coverages.push(Object.assign({}, total, {
          gps: Object.assign({}, total.gps), altitude: Object.assign({}, total.altitude),
        }));
        return historyChanges(throughDate, group, readings, halfLife);
      }
      coverages.push(coverage);
      return periodChanges(group, readings);
    });
    return {frameAt: frameLookup(changes, history), coverageAt: index => coverages[index] ?? emptyCoverage()};
  }
}
