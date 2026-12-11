export interface Extrema {
  min: number | null;
  max: number | null;
  minIndex: number;
  maxIndex: number;
}

export interface RowRange {
  start: number;
  end: number;
}

export function lowerBound(values: readonly number[], value: number, upper = false): number {
  let start = 0;
  let end = values.length;
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2);
    if (values[middle] < value || (upper && values[middle] === value)) start = middle + 1;
    else end = middle;
  }
  return start;
}

export function rowsInRange(x: readonly number[], min: number, max: number): RowRange {
  return { start: lowerBound(x, min), end: lowerBound(x, max, true) };
}

export function extremaInRows(
  values: readonly (number | null)[],
  { start, end }: RowRange,
  order: readonly number[] | null,
): Extrema {
  let min: number | null = null;
  let max: number | null = null;
  let minIndex = 0;
  let maxIndex = 0;
  for (let index = start; index < end; index += 1) {
    const row = order?.[index] ?? index;
    const value = values[row];
    if (value == null) continue;
    if (min === null || value < min || (value === min && row < minIndex)) {
      min = value;
      minIndex = row;
    }
    if (max === null || value > max || (value === max && row < maxIndex)) {
      max = value;
      maxIndex = row;
    }
  }
  return { min, max, minIndex, maxIndex };
}
