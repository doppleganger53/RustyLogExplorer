// SPDX-License-Identifier: GPL-3.0-or-later
import type { Cube, Range } from "./data";
import type { siteControls } from "./controls";

type Part = "low" | "high" | "band";
const steps = 1000;
export const fullRange = (): Range => [0, steps];

function move([low, high]: Range, part: Part, delta: number): Range {
  if (part === "low") return [Math.max(0, Math.min(high - 1, low + delta)), high];
  if (part === "high") return [low, Math.min(steps, Math.max(low + 1, high + delta))];
  const shift = Math.max(-low, Math.min(steps - high, delta));
  return [low + shift, high + shift];
}

export function visibleRangeControl({ element }: ReturnType<typeof siteControls>,
  get: () => Range, change: (range: Range) => void) {
  const track = element("track");
  const handles = [element("lower"), element("upper")];
  track.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    const start = get();
    const width = track.getBoundingClientRect().width;
    const part = event.shiftKey ? "band" : event.target === handles[0] ? "low"
      : event.target === handles[1] ? "high" : "band";
    track.setPointerCapture(event.pointerId);
    track.onpointermove = track.onpointerup = next => {
      if (next.pointerId !== event.pointerId) return;
      const range = move(start, part, Math.round((next.clientX - event.clientX) * steps / width));
      const current = get();
      if (range[0] !== current[0] || range[1] !== current[1]) change(range);
    };
  };
  track.onlostpointercapture = () => { track.onpointermove = track.onpointerup = null; };
  track.ondblclick = () => change(fullRange());
  const keys: Record<string, number> = {
    ArrowLeft: -10, ArrowDown: -10, ArrowRight: 10, ArrowUp: 10,
    PageDown: -100, PageUp: 100, Home: -steps, End: steps,
  };
  handles.forEach((handle, index) => {
    handle.onkeydown = event => {
      if (!(event.key in keys)) return;
      event.preventDefault();
      change(move(get(), event.shiftKey ? "band" : index ? "high" : "low", keys[event.key]));
    };
  });

  return ([min, max]: Range, label: (value: number) => string) => {
    const [low, high] = get();
    const from = min + (max - min) * low / steps;
    const to = min + (max - min) * high / steps;
    track.style.setProperty("--low", low / steps * 100 + "%");
    track.style.setProperty("--high", high / steps * 100 + "%");
    handles.forEach((handle, index) => {
      const text = label(index ? to : from);
      element(index ? "high" : "low").textContent = text;
      handle.setAttribute("aria-valuetext", text);
      handle.setAttribute("aria-valuenow", String(index ? high : low));
      handle.setAttribute("aria-valuemin", String(index ? low + 1 : 0));
      handle.setAttribute("aria-valuemax", String(index ? steps : high - 1));
    });
    // Automatic colors saturate at percentiles. An untouched end includes the tail.
    if (low === 0 && high === steps) return undefined;
    return (cube: Cube) => (!low || cube[3] >= from) && (high === steps || cube[3] <= to);
  };
}
