import { channelQuantity, channelScale, displayScale, headerUnit } from "./display-units.js";

const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;

// A maintained table can contain handwritten cells. Limit conversions to
// numeric measurements under an unambiguous recorded sensor header.
export function metricColumns(headers: string[], rows: string[][]) {
  const columns = headers.flatMap((header, index) => {
    const label = /^(?:Maximum|Minimum) (.+)$/u.exec(header)?.[1];
    if (!label) return [];
    const unit = headerUnit(label);
    const channel = { label, unit };
    if (!unit || !channelQuantity(channel)) return [];

    const cells = rows.map(row => {
      const raw = row[index];
      const value = Number(raw);
      if (!number.test(raw) || !Number.isFinite(value)) return { text: raw };
      const scale = channelScale(channel, Math.abs(value));
      return { text: scale.changed ? scale.format(value) : raw, scale };
    });
    const units = new Set(cells.flatMap(cell => cell.scale ? [cell.scale.unit] : []));
    // Automatic distance can put short and long flights in the same column.
    const mixed = units.size > 1;
    const scale = cells.find(cell => cell.scale)?.scale ?? channelScale(channel);
    const heading = mixed ? header.replace(/(?:\([^()]*\)|\[[^\[\]]*\])(?=(?:\.\d+)?$)/u, "") : scale.label(header);
    const values = cells.map(cell => mixed && cell.scale ? `${cell.text} ${cell.scale.unit}` : cell.text);
    return [{ index, heading, unit, values, changed: mixed || scale.changed }];
  });
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const column of columns) {
    if (names.has(column.heading)) duplicates.add(column.heading);
    names.add(column.heading);
  }
  for (const column of columns) {
    if (duplicates.has(column.heading)) column.heading += ` · recorded ${column.unit}`;
  }
  return columns;
}

// Only these two detector messages carry a span in metres. Durations such
// as "speed 30s" describe evidence, not a speed reading.
export function reviewEvidence(text: string): string {
  return text.replace(/^(altitude span|flat altitude) (\d+(?:\.\d+)?)m(?=;|$)/u, (_, label, meters) => {
    const scale = displayScale("altitude", "m");
    return `${label} ${scale.format(Number(meters), 1)} ${scale.unit}`;
  });
}
