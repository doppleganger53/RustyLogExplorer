import type { Snapshot } from "./api";
import type { ExplorerNav } from "./explorer";
import { availability, inputGroups, type InputRow } from "./availability-model";
import { assignmentRole, isEdge } from "./signal-model";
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
    element("p", "Model assignments on stock controls. Check global functions, radio settings and startup checks separately. Stick names identify functions.", "models-muted"));

  function group(id: string, title: string, count: number | string, note?: string) {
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
    if (item.throttleOverride) {
      name.append(element("p", "Changing position can engage or clear throttle cut or hold.", "availability-warning"));
    }
    if (item.potential.length && !showModes) name.append(element("p", "Potential positions · " + item.potential.join(", ")));
    const uses = element("div", "", "availability-uses");
    function jump(field: string, caption: string, kind = "assignment") {
      const button = element("button", caption);
      button.type = "button";
      button.dataset[kind] = field;
      button.setAttribute("aria-label", item.control.name + " · " + caption);
      button.onclick = () => nav.setting(field);
      uses.append(button);
    }
    for (const { field, link, source, logging } of item.uses) {
      const position = source?.category === 9 ? "Proportional · all positions" : source?.position;
      jump(field, [logging && "Write logs", position, source?.inverted && "inverted",
        isEdge(source) && "Edge", link && assignmentRole(link),
        link && result.labels.get(link.to), field].filter(Boolean).join(" · "));
    }
    for (const { field, label } of item.related ?? []) jump(field, "Related · " + label + " · " + field, "related");
    card.append(name, uses);
    return card;
  }

  const verify = result.limits.length > 0;
  const available = verify ? result.candidates : result.global;
  const free = verify
    ? group("candidates", "Available inputs", available.length + " to verify",
      available.length ? "No assignment found in the decoded settings. Check these inputs in ETHOS before using them."
        : "No available inputs identified in the decoded settings.")
    : group("global", "Available inputs", available.length,
      available.length ? "No saved assignments in any flight mode." : "No stock inputs confirmed available.");
  if (verify) free.append(element("p", result.limits.join(" "), "availability-warning"));
  const groups = element("div", "", "availability-groups");
  for (const [kind, label] of inputGroups) {
    const controls = available.filter(c => c.kind === kind);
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
  if (result.uncertain.length) {
    const unknown = group("uncertain", "Assignments to check", result.uncertain.length,
      "Check saved assignments and possible interactions with other controls.");
    for (const item of result.uncertain) unknown.append(row(item));
  }
  if (result.assigned.length) {
    const assigned = group("assigned", "Other assigned inputs", result.assigned.length);
    for (const item of result.assigned) assigned.append(row(item));
  }
}
