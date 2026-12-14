import type { Snapshot } from "./api";
import type { ExplorerNav } from "./explorer";
import { diagnostics, type Finding } from "./diagnostics-model";
import "./diagnostics.css";

const titles: Record<Finding["kind"], string> = {
  disabled: "Disabled action", unused: "No visible use", chain: "Ineffective chain",
  cycle: "Disconnected cycle", conflict: "Conflicting positions", override: "Superseded write",
  mode: "No active mode", unknown: "Unverified action",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

export function renderDiagnostics(host: HTMLElement, doc: Snapshot, nav: ExplorerNav) {
  const { findings, gaps } = diagnostics(doc);
  const fields = new Map(doc.settings.map(f => [f.path, f.value]));
  const names = new Map(doc.signalGraph.nodes.map(n => [n.id, n.label === n.id ? n.id : n.label + " · " + n.id]));
  const page = el("div");
  page.dataset.diagnostics = "";
  page.append(el("h2", "Diagnostics · All modes"), el("p",
    "Checks the saved model across all modes. External uses and live radio state cannot be verified."));
  if (gaps.length) {
    const limits = el("details");
    limits.append(el("summary", "Incomplete evidence · " + gaps.length));
    for (const gap of gaps) limits.append(el("p", gap));
    page.append(limits);
  }
  for (const confirmed of [true, false]) {
    const group = el("section");
    group.dataset.certainty = confirmed ? "confirmed" : "investigate";
    const rows = findings.filter(f => f.confirmed === confirmed);
    group.append(el("h3", (confirmed ? "Confirmed unused or ineffective" : "Needs investigation") + " · " + rows.length));
    if (!rows.length) group.append(el("p", "No findings in this group."));
    for (const row of rows) {
      const card = el("article");
      card.dataset.finding = row.kind;
      card.append(el("h4", titles[row.kind]), el("p", row.reason));
      const objects = el("div");
      for (const id of row.ids) {
        const button = el("button", names.get(id) ?? id);
        button.type = "button";
        button.dataset.trace = id;
        button.setAttribute("aria-label", "Trace " + button.textContent);
        button.onclick = () => nav.trace(id);
        objects.append(button);
      }
      card.append(objects);
      const evidence = el("details");
      evidence.append(el("summary", "Evidence and settings"));
      for (const l of row.links) {
        evidence.append(el("p", (names.get(l.from) ?? l.from) + " → " + (names.get(l.to) ?? l.to) +
          " · " + l.field + (l.status === "resolved" ? "" : " · " + l.status)));
      }
      const settings = el("div");
      for (const path of row.fields) {
        const button = el("button", path + " · " + fields.get(path));
        button.type = "button";
        button.dataset.setting = path;
        button.onclick = () => nav.setting(path);
        settings.append(button);
      }
      evidence.append(settings);
      card.append(evidence);
      group.append(card);
    }
    page.append(group);
  }
  host.replaceChildren(page);
}
