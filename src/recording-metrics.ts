import type { SourceInterval } from "./flight-api";

interface Extreme {
  value: number;
  sourceRow: number;
}

export interface ChannelExtrema {
  channelId: number;
  label: string;
  unit: string | null;
  min: Extreme;
  max: Extreme;
  sparkline?: (number | null)[];
}

export interface RecordingInterval extends SourceInterval {
  startSeconds: number | null;
  endSeconds: number | null;
  durationSeconds: number | null;
  startTimestamp: string | null;
  endTimestamp: string | null;
  metrics: ChannelExtrema[];
}

export interface SampleTarget {
  channelId: number;
  sourceRow: number;
}

export type Bound = "min" | "max";

export interface MetricChoice {
  title: string;
  bound: Bound;
  label: string;
  channel?: ChannelExtrema;
}

const questions = {
  receiver: ["Receiver voltage", "min", /^(?:rx|receiver)(?:batt?(?:ery)?|volts?(?:age)?|v|bt|batt?(?:ery)?voltage)\d*$/],
  vfr: ["VFR", "min", /vfr/],
  transmitter: ["Transmitter voltage", "min", /^(?:tx|transmitter)(?:batt?(?:ery)?|volts?(?:age)?|v|bt|batt?(?:ery)?voltage)\d*$/],
  altitude: ["Altitude", "max", /^(?:gps|baro|relative|absolute|g)?(?:alt(?:itude)?|height)\d*$/],
  pack: ["Pack voltage", "min", /^(?:vfas|(?:flight|main|motor|power)?(?:pack|batt?(?:ery)?)(?:v|volts?(?:age)?)?|vbat|voltage)\d*$/],
  link: ["Link quality", "min", /vfr|rssi|linkquality|^lq$/],
} as const;

function sources(metrics: ChannelExtrema[], question: keyof typeof questions): MetricChoice[] {
  const [title, bound, pattern] = questions[question];
  return metrics.flatMap(channel => {
    // Duplicate headers retain their suffix in the UI and in saved preferences.
    const name = channel.label.toLowerCase().replace(/\.\d+$/, "")
      .replace(/\([^()]*\)|\[[^\]]*\]/g, "").replace(/[^a-z0-9]/g, "");
    if (!pattern.test(name)) return [];
    if (title.endsWith("voltage") && channel.unit && !/^(?:m?v|volts?)$/i.test(channel.unit.trim())) return [];
    return [{ title, bound, label: channel.label, channel }];
  });
}

export function commonMetrics(metrics: ChannelExtrema[]): MetricChoice[] {
  return (["altitude", "pack", "link", "receiver", "transmitter"] as const)
    .flatMap(question => sources(metrics, question));
}

export function previewMetrics(metrics: ChannelExtrema[], saved: string[]): MetricChoice[] {
  if (saved.length) {
    return saved.map(key => {
      const label = key.slice(4);
      return {
        bound: key.startsWith("max:") ? "max" : "min", title: label, label,
        channel: metrics.find(metric => metric.label === label),
      };
    });
  }
  const defaults: MetricChoice[] = [];
  for (const question of ["receiver", "vfr", "transmitter", "altitude"] as const) {
    const matches = sources(metrics, question);
    if (matches.length) defaults.push(matches[0]);
  }
  return defaults;
}

export function metricKey({ bound, label }: MetricChoice): string {
  return bound + ":" + label;
}
