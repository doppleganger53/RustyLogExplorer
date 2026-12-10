import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { describeError } from "./ui";

export function mountLegacyImport(host: HTMLElement, onError: (message: string) => void, onImported: () => void): void {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "group-action";
  button.textContent = "Import Sloppy database";
  const result = document.createElement("output");
  result.setAttribute("role", "status");
  host.className = "legacy-import";
  host.append(button, result);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const path = await open({
        title: "Import SloppyLogExplorer database",
        filters: [{ name: "SQLite database", extensions: ["sqlite3", "sqlite", "db"] }],
      });
      if (typeof path !== "string") return;
      result.textContent = "Importing site names, notes and review decisions…";
      const counts = await invoke<{ sites: number; decisions: number; existing: number }>("import_legacy", { path });
      const sites = counts.sites === 1 ? "site" : "sites";
      const decisions = counts.decisions === 1 ? "review decision" : "review decisions";
      result.textContent = `Imported ${counts.sites} ${sites} and ${counts.decisions} ${decisions}. ${counts.existing} already existed.`;
      if (counts.sites || counts.decisions || counts.existing) onImported();
    } catch (error) {
      result.textContent = "";
      onError(`Could not import the database. ${describeError(error)}`);
    } finally {
      button.disabled = false;
    }
  });
}
