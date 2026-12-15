import type { Snapshot } from "./api";
import type { ExplorerNav } from "./explorer";
import { diagnostics, type Finding } from "./diagnostics-model";
import { signalLabel } from "./signal-model";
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
  const names = new Map(doc.signalGraph.nodes.map(n => [n.id, n.label === n.id ? n.id : signalLabel(n) + " · " + n.id]));
  const page = el("div");
  page.dataset.diagnostics = "";
  page.append(el("h2", "Diagnostics · All modes"), el("p",
    "Checks the saved model across all modes. External uses and live radio state cannot be verified."));
  if (gaps.length) {
    const limits = el("details");
    limits.append(el("summary", "Coverage limits and external references"));
    const groups = new Map<string, string[]>();
    for (const gap of gaps) {
      const split = gap.indexOf(": ");
      const reason = split < 0 ? gap : gap.slice(split + 2);
      const rows = groups.get(reason) ?? [];
      rows.push(gap);
      groups.set(reason, rows);
    }
    for (const [reason, rows] of groups) {
      if (rows.length === 1) limits.append(el("p", rows[0]));
      else {
        const group = el("details");
        group.append(el("summary", reason + " · " + rows.length));
        for (const row of rows) group.append(el("p", row));
        limits.append(group);
      }
    }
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
