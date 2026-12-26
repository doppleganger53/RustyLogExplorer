export const options = {
  distance: ["auto-ft", "auto-m", "yd", "mi", "km", "recorded"],
  altitude: ["ft", "m", "recorded"],
  speed: ["mph", "km/h", "knots", "m/s", "recorded"],
  pressure: ["PSI", "bar", "kPa", "hPa", "inHg", "recorded"],
  temperature: ["°F", "°C", "recorded"],
} as const;

export type DisplayUnits = { [K in keyof typeof options]: typeof options[K][number] };
export type Quantity = keyof DisplayUnits | "verticalSpeed";
export const defaults: DisplayUnits = {
  distance: "auto-ft", altitude: "ft", speed: "mph", pressure: "PSI", temperature: "°F",
};
let preferences = defaults;

export function setDisplayUnits(value: DisplayUnits): void {
  preferences = { ...value };
}

export function validUnits(value: unknown): value is DisplayUnits {
  return !!value && typeof value === "object" && Object.entries(options).every(([key, choices]) =>
    (choices as readonly string[]).includes((value as DisplayUnits)[key as keyof DisplayUnits]));
}

interface Reading { label: string; unit?: string | null }

export interface DisplayScale {
  unit: string;
  changed: boolean;
  convert(value: number): number;
  invert(value: number): number;
  format(value: number, decimals?: number): string;
  // Format a value already on this axis (e.g. a comparison delta).
  formatDisplay(value: number, decimals?: number): string;
  label(sourceLabel: string): string;
}

// Factors to metres, metres/second, pascals and degrees Celsius.
// Temperature also needs an offset. Avoid round-tripping identity conversions.
const length: Record<string, number> = { ft: 0.3048, m: 1, yd: 0.9144, mi: 1609.344, km: 1000 };
const speed: Record<string, number> = {
  "m/s": 1, "ft/s": length.ft, "ft/min": length.ft / 60, "km/h": 1 / 3.6, mph: 0.44704, knots: 1852 / 3600,
};
const factors: Record<Quantity, Record<string, number>> = {
  altitude: length, distance: length, speed, verticalSpeed: speed,
  pressure: { PSI: 6894.757293168, bar: 1e5, kPa: 1e3, hPa: 100, Pa: 1, inHg: 3386.389 },
  temperature: { "°F": 5 / 9, "°C": 1 },
};
const aliases = new Map(Object.entries({
  feet: "ft", foot: "ft", meters: "m", metres: "m", meter: "m", metre: "m",
  miles: "mi", mile: "mi", yards: "yd", kph: "km/h", kmh: "km/h", kt: "knots", kts: "knots",
  kn: "knots", knot: "knots", fps: "ft/s", fpm: "ft/min", mps: "m/s",
  psi: "PSI", pa: "Pa", kpa: "kPa", hpa: "hPa", mbar: "hPa", inhg: "inHg",
  "°c": "°C", "°f": "°F", c: "°C", f: "°F", "℃": "°C", "℉": "°F",
  celsius: "°C", fahrenheit: "°F",
}));

// Round decimal midpoints consistently (e.g. 1.45 km → 1.5 km).
const distanceFormats = [1, 2].map(digits => new Intl.NumberFormat("en-US", {
  useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits,
}));

const suffix = /(\(([^()]*)\)|\[([^\[\]]*)\])(\s*\.\d+)?$/u;
const bareHeight = /^((?:gps\s*z|(?:gps|baro)\s*height|(?:gps|baro)?\s*alt(?:itude)?)\s+)(ft|feet|foot|m|meters?|metres?)(\s*\.\d+)?$/iu;
export function headerUnit(label: string): string {
  const match = label.trim().match(suffix);
  return (match?.[2] ?? match?.[3] ?? label.trim().match(bareHeight)?.[2] ?? "").trim();
}

export function channelQuantity({ label }: Reading): Quantity | undefined {
  if (bareHeight.test(label.trim())) return "altitude";
  const sensor = label.trim().replace(suffix, "").toLowerCase().replace(/[^a-z0-9]/gu, "");
  const name = sensor.replace(/\d+$/u, "");
  // A length alone cannot distinguish a height from a ground distance, nor
  // can m/s distinguish a climb rate from airspeed. Leave unknowns untouched.
  if (name === "gpsz" || /^(?:gps|baro|relative|absolute|g|rel|abs)?(?:alt|altitude|height|elevation|agl)$/u.test(name)) return "altitude";
  if (/^(?:gps|baro)?(?:vspd|vspeed|vario|verticalspeed|verticalspd|climb|climbrate|rateofclimb|descentrate|sinkrate)$/u.test(name)) return "verticalSpeed";
  if (/^(?:gps|ground|air|g|a|trueair|indicatedair)?(?:speed|spd)$|^(?:tas|ias|sog)$/u.test(name)) return "speed";
  if (/^(?:gps|ground|home|total|flight|trip|horizontal|travel|3d|2d)?(?:dist|distance)(?:tohome|fromhome)?$|^(?:range|odometer)$/u.test(name)) return "distance";
  if (/^t[12]$/u.test(sensor) || /(?:temp|temperature|temp[ab]|cht|egt)$|^tmp$/u.test(name)
    || /\b(?:temperature|temp|cht|egt)\b/iu.test(label.replace(suffix, ""))) return "temperature";
  if (/(?:pressure|press|pres)$|^(?:baro|barometer)$/u.test(name)) return "pressure";
  return undefined;
}

function original(unit: string): DisplayScale {
  const identity = (value: number) => value;
  const format = (value: number, decimals?: number) => decimals === undefined ? String(value) : value.toFixed(decimals);
  return { unit, changed: false, convert: identity, invert: identity, format, formatDisplay: format, label: text => text };
}

export function channelScale(channel: Reading, maxAbs = 0): DisplayScale {
  const quantity = channelQuantity(channel);
  const unit = channel.unit ?? "";
  return quantity ? displayScale(quantity, unit, maxAbs) : original(unit);
}

const tenthsQuantities = new Set<Quantity>(["altitude", "speed", "verticalSpeed", "temperature"]);
const tenthsScales = new WeakSet<DisplayScale>();

export function displayScale(quantity: Quantity, unit: string, maxAbs = 0): DisplayScale {
  const key = unit.toLowerCase().replace(/\s+/gu, "");
  const source = aliases.get(key) ?? key;
  const table = factors[quantity];
  let target: string = preferences[quantity === "verticalSpeed" ? "altitude" : quantity];
  if (target === "recorded" || !Object.hasOwn(table, source)) return original(unit);
  if (quantity === "verticalSpeed") target += "/s";
  let fixed: number | undefined;
  if (target === "auto-ft" || target === "auto-m") {
    const feet = target === "auto-ft";
    const small = feet ? "ft" : "m";
    // Compare in source units without rounding the reading or scaling the axis twice.
    const far = Math.abs(maxAbs) * table[source] > 1000 * length[small];
    target = far ? (feet ? "mi" : "km") : small;
    if (far) fixed = feet ? 2 : 1;
  }
  if (target === unit && fixed === undefined) return original(unit);
  const ratio = table[source] / table[target];
  const from = source === "°F" ? 32 : 0;
  const to = target === "°F" ? 32 : 0;
  const convert = source === target ? (x: number) => x : (x: number) => (x - from) * ratio + to;
  const invert = source === target ? (x: number) => x : (x: number) => (x - to) / ratio + from;
  const tenths = tenthsQuantities.has(quantity) && source !== target;
  const formatDisplay = (x: number, decimals?: number) => {
    if (fixed !== undefined) return distanceFormats[fixed - 1].format(x);
    if (decimals !== undefined) return (Object.is(Number(x.toFixed(decimals)), -0) ? 0 : x).toFixed(decimals);
    if (tenths) return String(Number(x.toFixed(1)));
    return String(Number(x.toPrecision(6)));
  };
  const scale: DisplayScale = {
    unit: target, changed: true, convert, invert, formatDisplay,
    format: (x, decimals) => formatDisplay(convert(x), decimals),
    label: text => {
      const bare = text.match(bareHeight);
      if (bare && bare[2] === unit) return bare[1] + target + (bare[3] ?? "");
      return text.replace(suffix, (match, bracket, round, square, duplicate) =>
        (round ?? square).trim() === unit.trim()
          ? bracket[0] + target + bracket.at(-1) + (duplicate ?? "") : match);
    },
  };
  if (tenths) tenthsScales.add(scale);
  return scale;
}

export function axisBounds(scale: DisplayScale, min: number, max: number): [string, string] {
  const axis = (n: number) => scale.changed ? scale.format(n) : String(Number(n.toPrecision(5)));
  let low = axis(min), high = axis(max);
  // A narrow range on a tenths-rounded scale can put both ends in the same tenth.
  if (tenthsScales.has(scale) && min !== max) {
    for (let digits = 2; low === high && digits <= 15; digits++) {
      low = scale.format(min, digits);
      high = scale.format(max, digits);
    }
  }
  return [low, high];
}

export function axisTicks(scale: DisplayScale, values: readonly number[], precision = 5): string[] {
  if (!scale.changed) return values.map(n => String(Number(n.toPrecision(precision))));
  let labels = values.map(n => scale.format(n));
  const distinct = new Set(values).size;
  if (distinct > 1 && new Set(labels).size < distinct) {
    if (tenthsScales.has(scale)) {
      for (let digits = 2; new Set(labels).size < distinct && digits <= 15; digits++) {
        labels = values.map(n => scale.format(n, digits));
      }
    }
    if (new Set(labels).size < distinct) {
      return values.map(n => String(Number(scale.convert(n).toPrecision(precision))));
    }
  }
  return labels;
}

export function maxMagnitude(values: readonly (number | null)[]): number {
  let max = 0;
  for (const value of values) if (value !== null) max = Math.max(max, Math.abs(value));
  return max;
}
