import type { Snapshot } from "./api";
import type { ExplorerNav } from "./explorer";
import { availability, inputGroups, isEdge, type InputRow } from "./availability-model";
import { roleLabel } from "./signal-model";
import "./availability.css";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = style;
  return node;
}

export function renderAvailability(host: HTMLElement, doc: Snapshot, nav: ExplorerNav) {
  const result = availability(doc, nav.mode);
  const root = element("div");
  root.dataset.availability = "";
  host.replaceChildren(root);
  root.append(element("h2", "Control availability"),
    element("p", "Saved signal assignments on stock controls. Check radio configuration and startup checks separately. Stick names identify functions.", "models-muted"));

  function group(id: string, title: string, count: number, note?: string) {
    const section = element("section");
    section.dataset.group = id;
    section.append(element("h3", title + " · " + count));
    if (note) section.append(element("p", note, "models-muted"));
    root.append(section);
    return section;
  }

  function row(item: InputRow, showModes = false) {
    const card = element("div", "", "availability-row");
    card.dataset.control = item.control.id;
    const name = element("div");
    name.append(element("strong", item.control.name));
    if (showModes) name.append(element("p", "Assigned in " + item.otherModes.join(", ")));
    if (item.reason) name.append(element("p", item.reason, "availability-warning"));
    if (item.potential.length && !showModes) name.append(element("p", "Potential positions · " + item.potential.join(", ")));
    const uses = element("div", "", "availability-uses");
    for (const { field, link, source, logging } of item.uses) {
      const position = source?.category === 9 ? "Proportional · all positions" : source?.position;
      const caption = [logging && "Write logs", position, source?.inverted && "inverted",
        isEdge(source) && "Edge", link && roleLabel[link.role],
        link && result.labels.get(link.to), field].filter(Boolean).join(" · ");
      const button = element("button", caption);
      button.type = "button";
      button.dataset.assignment = field;
      button.setAttribute("aria-label", item.control.name + " · " + caption);
      button.onclick = () => nav.setting(field);
      uses.append(button);
    }
    card.append(name, uses);
    return card;
  }

  if (result.limits.length) root.append(element("p", result.limits.join(" "), "availability-warning"));
  const free = group("global", "Available inputs", result.global.length,
    result.global.length ? "No assignments across all modes." : "No globally free inputs confirmed.");
  const groups = element("div", "", "availability-groups");
  for (const [kind, label] of inputGroups) {
    const controls = result.global.filter(c => c.kind === kind);
    if (!controls.length) continue;
    const list = element("div");
    list.append(element("strong", label));
    for (const c of controls) {
      const name = element("span", c.name);
      name.dataset.control = c.id;
      list.append(name);
    }
    groups.append(list);
  }
  free.append(groups);
  if (nav.mode) {
    const current = group("mode", "Available in this flight mode", result.inMode.length,
      result.selected ? result.selected.label + " · Only assignments excluded by verified mode settings." : "Flight mode unavailable.");
    if (result.uncheckedMasks) current.append(element("p", "Inputs with unread mix masks remain assigned.", "availability-warning"));
    for (const item of result.inMode) current.append(row(item, true));
  }
  const partial = group("partial", "Partially assigned inputs", result.partial.length,
    result.partial.length ? "Potential positions are not guaranteed safe. Moving through a position can trigger or cancel an action. Inverted conditions apply in every other position." : undefined);
  for (const item of result.partial) partial.append(row(item));
  if (result.uncertain.length || result.limits.length) {
    const unknown = group("uncertain", "Availability unknown", result.uncertain.length,
      "Only known assignments are shown. Other uses or positions may be hidden.");
    const unconfirmed = result.uncertain.filter(item => !item.uses.length);
    if (unconfirmed.length) unknown.append(element("p", "No confirmed use · " + unconfirmed.map(item => item.control.name).join(", ")));
    for (const item of result.uncertain) if (item.uses.length) unknown.append(row(item));
  }
  if (result.assigned.length) {
    const assigned = group("assigned", "Other assigned inputs", result.assigned.length);
    for (const item of result.assigned) assigned.append(row(item));
  }
}
