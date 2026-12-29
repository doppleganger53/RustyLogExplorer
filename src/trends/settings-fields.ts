import type { Edit, Sensor, TrendFlight } from "./api";

export type ReadEdit = () => Edit | null;

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

export function button(label: string, click: () => void, style = "tc-link") {
  const control = node("button", label, style);
  control.type = "button";
  control.onclick = click;
  return control;
}

export function row(...items: HTMLElement[]) {
  const line = node("div", "", "tc-row");
  line.append(...items);
  return line;
}

export function box(title: string, ...items: HTMLElement[]) {
  const section = node("section", "", "tc-box");
  if (title) section.append(node("h3", title));
  section.append(...items);
  return section;
}

export function pair(label: string, value: string) {
  const line = node("div", "", "tc-pair");
  line.append(node("span", label), node("strong", value));
  return line;
}

export function field(label: string, input: HTMLElement, hint = "") {
  const wrap = node("label", label, "tc-field");
  wrap.append(input);
  if (hint) wrap.append(node("small", hint));
  return wrap;
}

export function select(name: string, choices: [string, string][], value?: string) {
  const control = node("select");
  control.name = name;
  for (const [key, text] of choices) control.add(new Option(text, key));
  if (value !== undefined) control.value = value;
  return control;
}

export function input(name: string, value = "", type = "text") {
  const control = node("input");
  control.type = type;
  control.name = name;
  control.value = value;
  if (type === "number") control.step = "any";
  return control;
}

export function check(name: string, label: string, checked = false) {
  const control = input(name, "yes", "checkbox");
  control.checked = checked;
  const wrap = node("label", "", "tc-check");
  wrap.append(control, label);
  return { control, wrap };
}

export function numberValue(control: HTMLInputElement, label: string, required = false) {
  const blank = control.value === "" && !control.validity.badInput;
  const invalid = !control.validity.valid || (blank && required);
  control.setAttribute("aria-invalid", String(invalid));
  if (invalid) throw new Error(label + " · " + (control.validationMessage || "Enter a value."));
  return blank ? null : control.valueAsNumber;
}

export function sensorName(sensor: Sensor) {
  return sensor.aircraft + " · " + channelName(sensor);
}

export function channelName({ label, originalUnit }: Sensor) {
  if (!originalUnit || label.endsWith("(" + originalUnit + ")") || label.endsWith("[" + originalUnit + "]")) return label;
  return label + " · " + originalUnit;
}

export function flightName(flight?: TrendFlight) {
  if (!flight) return "Unavailable flight";
  return (flight.number == null ? "" : "F" + flight.number + " · ") + flight.displayStart;
}
