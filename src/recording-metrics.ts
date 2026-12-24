import type { SourceInterval } from "./flight-api";

interface Extreme {
  value: number;
  sourceRow: number;
}

export interface ChannelExtrema {
  channelId: number;
  duplicateHeader?: boolean;
  label: string;
  unit: string | null;
  min: Extreme;
  max: Extreme;
  average: number | null;
}

export interface RecordingInterval extends SourceInterval {
  startSeconds: number | null;
  endSeconds: number | null;
  durationSeconds: number | null;
  startTimestamp: string | null;
  endTimestamp: string | null;
  hasGps: boolean;
  excludedRows: number;
  metrics: ChannelExtrema[];
}

export interface SampleTarget {
  channelId: number;
  sourceRow: number;
  onlyChannel?: boolean;
}

export function exclusionNotice({ excludedRows }: RecordingInterval): string {
  if (!excludedRows) return "";
  const rows = excludedRows === 1 ? "1 row" : excludedRows.toLocaleString("en-US") + " rows";
  return "Unreliable readings excluded in " + rows + " due to column changes or invalid sensor values.";
}

export type Bound = "min" | "max";

export interface MetricChoice {
  title: string;
  bound: Bound;
  label: string;
  channel?: ChannelExtrema;
  qualifier?: string;
}

export function metricName(label: string): string {
  return label.replace(/\s*(?:\([^()]*\)|\[[^\[\]]*\])(?=(?:\.\d+)?$)/u, "");
}

// A unit change can make GPS Alt(m) and GPS Alt(ft) indistinguishable.
// Use the same column numbers as Telemetry and leave preference keys intact.
function distinguish(metrics: ChannelExtrema[], choices: MetricChoice[]): MetricChoice[] {
  const counts = new Map<string, number>();
  for (const { label } of metrics) {
    const key = metricName(label).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return choices.map(choice => choice.channel && (counts.get(metricName(choice.label).toLowerCase()) ?? 0) > 1
    ? { ...choice, qualifier: " · Column " + (choice.channel.channelId + 1) } : choice);
}

const questions = {
  receiver: ["Receiver voltage", "min", /^(?:rx|receiver)(?:batt?(?:ery)?|volts?(?:age)?|v|bt|batt?(?:ery)?voltage)(?:\d*|left|right)$/],
  vfr: ["VFR", "min", /vfr/],
  transmitter: ["Transmitter voltage", "min", /^(?:tx|transmitter)(?:batt?(?:ery)?|volts?(?:age)?|v|bt|batt?(?:ery)?voltage)\d*$/],
  altitude: ["Altitude", "max", /^(?:gps|baro|relative|absolute|g)?(?:alt(?:itude)?|height)\d*$/],
  pack: ["Pack voltage", "min", /^(?:vfas|(?:flight|main|motor|power)?(?:pack|batt?(?:ery)?)(?:v|volts?(?:age)?)?|vbat|voltage)\d*$/],
  link: ["Link quality", "min", /vfr|rssi|linkquality|^lq$/],
} as const;

function channelName(label: string): string {
  // Duplicate headers retain their suffix in the UI and in saved preferences.
  return label.toLowerCase().replace(/\.\d+$/, "")
    .replace(/\([^()]*\)|\[[^\]]*\]/g, "").replace(/[^a-z0-9]/g, "");
}

function sources(metrics: ChannelExtrema[], question: keyof typeof questions): MetricChoice[] {
  const [title, bound, pattern] = questions[question];
  return metrics.flatMap(channel => {
    if (!pattern.test(channelName(channel.label))) return [];
    if (title.endsWith("voltage") && channel.unit && !/^(?:m?v|volts?)$/i.test(channel.unit.trim())) return [];
    return [{ title, bound, label: channel.label, channel }];
  });
}

export function commonMetrics(metrics: ChannelExtrema[]): MetricChoice[] {
  return distinguish(metrics, (["altitude", "pack", "link", "receiver", "transmitter"] as const)
    .flatMap(question => sources(metrics, question)));
}

export function previewMetrics(metrics: ChannelExtrema[], saved: string[] | null): MetricChoice[] {
  if (saved !== null) {
    return distinguish(metrics, saved.map(key => {
      const label = key.slice(4);
      return {
        bound: key.startsWith("max:") ? "max" : "min", title: label, label,
        channel: metrics.find(metric => metric.label === label),
      };
    }));
  }
  const receivers = sources(metrics, "receiver");
  const left = receivers.find(choice => channelName(choice.label).endsWith("left"));
  const right = receivers.find(choice => channelName(choice.label).endsWith("right"));
  const defaults = left && right ? [left, right] : receivers.slice(0, 1);
  for (const question of ["vfr", "transmitter", "altitude"] as const) {
    if (defaults.length === 4) break;
    const matches = sources(metrics, question);
    if (matches.length) defaults.push(matches[0]);
  }
  return distinguish(metrics, defaults);
}

export function metricKey({ bound, label }: MetricChoice): string {
  return bound + ":" + label;
}
