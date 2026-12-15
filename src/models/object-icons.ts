import type { Snapshot } from "./api";
import type { SignalNode } from "./signal-model";

// Redrawn ETHOS 26 category symbols. Only static paths enter the SVG.
const cutout = (shape: string) =>'<path stroke="none" fill="currentColor" fill-rule="evenodd" d="M12 1a11 11 0 1 0 0 22a11 11 0 1 0 0-22Z '+shape+'"/>';
const analog = cutout('M4.9 16.9 16.9 4.9a1.55 1.55 0 0 1 2.2 2.2L7.1 19.1a1.55 1.55 0 0 1-2.2-2.2Z');
const telemetry = '<path fill="currentColor" stroke="none" d="M3 2a19 19 0 0 1 19 19h-3.4A15.6 15.6 0 0 0 3 5.4Zm0 6.4A12.6 12.6 0 0 1 15.6 21h-3.4A9.2 9.2 0 0 0 3 11.8Z"/><circle cx="5" cy="19" r="2.9" fill="currentColor" stroke="none"/>';
const glyphs = {
  stick: analog,
  slider: analog,
  switch: cutout('M6.9 3.8Q12 1 17.1 3.8L12 8ZM6.9 20.2Q12 23 17.1 20.2L12 16ZM12 9.6a2.4 2.4 0 1 0 0 4.8a2.4 2.4 0 1 0 0-4.8Z'),
  button: '<circle cx="12" cy="12" r="9" stroke-width="2.1"/><circle cx="12" cy="12" r="5.1" fill="currentColor" stroke="none"/>',
  logic: cutout('M4 13.4 19.6 8.5 20 9.8 4.4 14.7ZM8 16.3 12 13 16 16.3V17.6H8Z'),
  mix: '<g stroke-width="1.9"><path d="M3.8 1.8v10.7m0 5.5v4.2M12 1.8v4.4m0 5.6v10.4m8.2-20.4v10.7m0 5.5v4.2"/><circle cx="3.8" cy="15.25" r="2.75"/><circle cx="12" cy="9" r="2.75"/><circle cx="20.2" cy="15.25" r="2.75"/></g>',
  channel: '<path stroke-width="1.55" d="M7.5 1.4H4.2v21.2h3.3M7.6 4.2h12.3m-2.3-2.3 2.3 2.3-2.3 2.3M7.6 12h12.3m-2.3-2.3 2.3 2.3-2.3 2.3M7.6 19.8h12.3m-2.3-2.3 2.3 2.3-2.3 2.3"/>',
  sensor: telemetry,
  calculated: telemetry+'<path stroke-width="1.6" d="M18.7 1.8v6m-3-3h6"/>',
  action: '<g stroke-width="1.5"><circle cx="7" cy="7.5" r="2.6"/><path d="M7 4.9V4m0 7v-.9M4.4 7.5h-1m7.2 0h-1M4.5 5l.7.7m3.6 3.6.7.7m0-5-.7.7M5.2 9.3l-.7.7"/><circle cx="15.5" cy="5.5" r="3.3"/><path d="M15.5 2.2V1m0 9V8.8m-3.3-3.3H11m9 0h-1.2m-6.5-3.2.9.9m4.6 4.6.9.9m0-6.4-.9.9m-4.6 4.6-.9.9M10 14a4.6 4.6 0 0 1 9 0m1.5-.3L22 9"/></g><path stroke="none" fill="currentColor" fill-rule="evenodd" d="M2 12.8h20V23H2Zm1.6 3v5.8h1.5v-5.8Z"/>',
  widget: '<path stroke-width="1.65" d="M6.6 6.5H2v15.2h15.3V17M7 2h15v15H7Zm7.5 3v9m-4.5-4.5h9"/>',
  mode: '<path stroke-width="1.75" transform="rotate(30 12 12)" d="M10 3.5a2 2 0 0 1 4 0v5.2l8.5 5.2v2.4L14 14.2v4l3.5 2.4V23L12 21.5 6.5 23v-2.4l3.5-2.4v-4l-8.5 2.1v-2.4L10 8.7z"/>',
  trim: '<path stroke="none" fill="currentColor" fill-rule="evenodd" d="M10 1h4v7.3h7.5v7.4H14V23h-4v-7.3H2.5V8.3H10ZM8 11v2h8v-2Z"/>',
  variable: '<path stroke-width="2.1" d="M4 2Q0 12 4 22M20 2q4 10 0 20M7 9q2.8-2.6 4.4 2.7t4.8 3.7M7 16c4.5 0 5.2-8 9.5-8"/>',
  gyro: '<g stroke-width="1.25"><ellipse cx="12" cy="12" rx="4.8" ry="11"/><ellipse cx="12" cy="12" rx="11" ry="4.6"/><path d="m4 7-1 2 2 1m10-4 1 2 1-2"/></g>',
  trainer: '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M12.7 4Q20 4 21 7l2 10q0 5-3 2l-3-4h-4.3Zm4.2 3.2a2.6 2.6 0 1 0 0 5.2a2.6 2.6 0 1 0 0-5.2Z"/><path stroke-width="1.25" d="M11 4.6Q4 4.6 3 7.5L1.6 17q-.4 4.5 2.7 1.9L7.2 15H11Z"/><circle cx="7" cy="9.6" r="2.5" stroke="none" fill="currentColor"/>',
  timer: '<circle cx="10.5" cy="14" r="8.7" stroke-width="1.55"/><path d="M10.5 1v4M8 1h5M19 4l2.5 2.5"/><path d="M10.5 6.9V14l-5 5A7.1 7.1 0 0 1 10.5 6.9Z" fill="currentColor" stroke="none"/>',
  system: '<path stroke-width="2.1" d="M9.5 2h5l.5 3 2 1.2 3-.9 2 4-2.5 2v1.5l2.5 2-2 4-3-1-2 1.2-.5 3h-5L9 19l-2-1.2-3 1-2-4 2.5-2v-1.5L2 9.3l2-4 3 .9L9 5Z"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/>',
  special: '<path d="M5.8 21V4q0-1 1-1h10.4q1 0 1 1v17L12 18Z"/>',
  curve: '<path d="M3 20C16 20 8 4 21 4"/>',
  unknown: '<path d="M7 7a5 5 0 1 1 7 5q-2 1-2 4m0 4h.1"/>',
  rf: telemetry,
  lua: '<path d="M8 6l-6 6 6 6m8-12 6 6-6 6"/>',
};
type Icon = keyof typeof glyphs;
const types: Record<Icon, [string, string]> = {
  stick: ['Stick','#83c7ff'],
  slider: ['Slider / pot','#62d9f0'],
  switch: ['Switch','#96a6ff'],
  button: ['Function switch','#e2c8ff'],
  logic: ['Logic switch','#c9a1ff'],
  mode: ['Flight mode','#f5a0d2'],
  mix: ['Mix','#f6c36c'],
  channel: ['Channel','#6be1bb'],
  sensor: ['Sensor','#ff9776'],
  calculated: ['Calculated sensor','#cadf79'],
  widget: ['Widget','#82d399'],
  action: ['Special function','#ff91ac'],
  trim: ['Trim','#76addc'],
  variable: ['Variable','#e5a8f7'],
  gyro: ['Gyro','#a3ddd1'],
  trainer: ['Trainer','#afc5ed'],
  timer: ['Timer','#e7d376'],
  system: ['System value','#b9cbda'],
  special: ['Special source','#efb987'],
  curve: ["Curve", "#beafff"],
  unknown: ["Other source", "#96abbc"],
  lua: ["Lua", "#a0cbd3"],
  rf: ["RF", "#c0cb85"],
};

export function objectType(doc: Snapshot, node: SignalNode): Icon {
  const { kind, id } = node;
  switch (kind) {
    case "control": {
      const control = doc.controlInventory.find(c => c.id === id)?.kind;
      if (control === "function_switch") return "button";
      return control === "pot" ? "slider" : control ?? "unknown";
    }
    case "output": return "channel";
    case "function": return "action";
    case "sensor": return doc.signalGraph.links.some(e =>
      e.to === id && e.role === "value" && e.status === "resolved") ? "calculated" : "sensor";
    case "source": {
      const category = id.split(":")[2];
      if (category === "1a") return "system";
      return ["01", "02", "1b", "1c"].includes(category) ? "special" : "unknown";
    }
    default: return kind;
  }
}

export function tile(type: Icon) {
  const span = document.createElement("span");
  span.className = "object-icon";
  span.dataset.icon = type;
  span.title = types[type][0];
  span.style.setProperty("--tone", types[type][1]);
  span.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[type]}</svg>`;
  return span;
}

export function iconKey() {
  const key = document.createElement("div");
  key.className = "object-key";
  for (const type of Object.keys(types) as Icon[]) {
    const item = document.createElement("span");
    item.append(tile(type), types[type][0]);
    key.append(item);
  }
  return key;
}
