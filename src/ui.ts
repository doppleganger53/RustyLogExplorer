const paths = {
  settings: '<circle cx="12" cy="12" r="3.4"/><path d="M10 2h4l.6 2.6 2 .9L19 4l2.5 3-1.6 2.3.6 2.1 2 1.2-1 3.8-2.8.1-1.6 1.7.2 2.5-3.7 1.3-1.6-2-2.3-.1L8 22l-3.5-2 .6-2.6-1.3-1.8-2.5-.6v-4l2.3-.9.8-2L3 6l3.2-2.5L8.4 5l1.2-.5z"/>',
  plane: '<path d="M20 10 14 8l-.5-5L12 1l-1.5 2-.5 5-8 3v2l8-.6.7 6.2-3 2V22l4.3-1 4.3 1v-1.4l-3-2 .7-6.2 8 .6v-2z"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
  archive: '<rect x="2" y="4" width="20" height="4" rx="1"/><path d="M4 8v12h16V8m-10 4h4"/>',
  sort: '<path d="M3 5h11M3 10h8M3 15h5m10-9v14m-4-4 4 4 4-4"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  open: '<path d="M14 4h6v6m-9 3 9-9M9 5H4v15h15v-5"/>',
  compare: '<path d="M3 8h17l-4-4M21 16H4l4 4"/>',
  time: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  stopwatch: '<circle cx="12" cy="14" r="8"/><path d="M10 2h4m-2 0v4m6 2 2-2m-8 8 3-4"/>',
  adjust: '<path d="M3 7h4m4 0h10M3 17h10m4 0h4"/><circle cx="9" cy="7" r="2.4"/><circle cx="15" cy="17" r="2.4"/>',
  filter: '<path d="M3 5h18l-7 8v5l-4 2v-7z"/>',
  battery: '<rect x="2" y="7" width="18" height="11" rx="2"/><path d="M22 11v3M5 10v5m4-5v5m4-5v5"/>',
  signal: '<path stroke-width="2.5" d="M4 17v2m5-7v7m5-11v11m5-15v15"/>',
  mountain: '<path d="m2 19 8-14 6 10 2-3 4 7zM7 10l3 2 3-2"/>',
  radio: '<rect x="3" y="10" width="18" height="11" rx="2"/><path d="m12 10-2-7M6 8V6m12 2V6"/><circle cx="8" cy="15" r="1.5"/><circle cx="16" cy="15" r="1.5"/>',
  activity: '<path d="M2 12h4l3-7 4 14 3-7h6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  crosshair: '<circle cx="12" cy="12" r="7"/><path d="M12 2v6m0 8v6M2 12h6m8 0h6"/>',
  file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8m-8 4h5"/>',
  folder: '<path d="M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2M4 20h14a2 2 0 0 0 2-1.6l1.7-6A1.2 1.2 0 0 0 20.5 11H8a2 2 0 0 0-1.9 1.4L4 20Z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
  map: '<path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M5 12h14m-7-7v14"/>',
  reset: '<path d="M3 12a9 9 0 1 1 2.6 6.4M3 4v8h8"/>',
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5"/>',
} as const;

export function icon(name: keyof typeof paths): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}

export function required<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element ${selector}`);
  return element;
}

export function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return "An unexpected error occurred.";
}
