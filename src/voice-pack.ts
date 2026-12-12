import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { dirname, join } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { describeError, required } from "./ui";
import "./voice-pack.css";

interface VoiceItem {
  text: string;
  filename: string;
}

interface VoiceGeneration {
  files: string[];
  voiceToken: string;
  rate: number;
  volume: number;
}

interface VoiceProgress {
  jobId: number;
  completed: number;
  total: number;
  publishing: boolean;
}

interface VoiceRequest {
  jobId?: number;
  cancelling: boolean;
}

type SortKey = keyof VoiceItem;
type Direction = "ascending" | "descending";
type Feedback = "busy" | "success" | "warning" | "error" | "cancelled";

const csvFilter = { name: "CSV files", extensions: ["csv"] };
const defaultCsvName = "audio_list.csv";
const hasContent = /[^\p{White_Space}\u001c-\u001f]/u;
const collator = new Intl.Collator();

function isComplete({ text, filename }: VoiceItem): boolean {
  return hasContent.test(text) && hasContent.test(filename);
}

function incompleteRows(count: number): string {
  return `${count} incomplete ${count === 1 ? "row" : "rows"}`;
}

export function mountVoicePack(host: HTMLElement): void {
  host.classList.add("voice-pack-page");
  host.innerHTML = `
    <header class="voice-pack-heading">
      <div class="voice-pack-title">
        <h1>Voice Pack</h1>
        <span class="voice-pack-dirty" role="status" data-voice-dirty></span>
      </div>
      <fieldset class="voice-pack-tools" data-voice-tools>
        <legend class="visually-hidden">Voice-pack actions</legend>
        <button class="group-action" type="button" data-voice-add>Add Item</button>
        <button class="group-action" type="button" data-voice-open>Open CSV</button>
        <button class="group-action" type="button" data-voice-save>Save CSV</button>
        <button class="primary-button" type="button" data-voice-generate>Generate WAV Files</button>
      </fieldset>
    </header>
    <div class="voice-pack-feedback">
      <p class="voice-pack-status" role="status" data-voice-status></p>
      <progress aria-label="WAV generation progress" data-voice-progress hidden></progress>
      <button class="group-action" type="button" data-voice-cancel hidden>Cancel generation</button>
    </div>
    <div class="voice-pack-editor" data-voice-editor>
      <table aria-label="Voice-pack items">
        <thead>
          <tr>
            <th scope="col" aria-sort="descending"><button type="button" data-voice-sort="text">Text to be Spoken <span aria-hidden="true"></span></button></th>
            <th scope="col"><button type="button" data-voice-sort="filename">Target WAV Filename <span aria-hidden="true"></span></button></th>
            <th scope="col" aria-label="Row actions"></th>
          </tr>
        </thead>
        <tbody data-voice-rows></tbody>
      </table>
      <p class="voice-pack-empty" data-voice-empty>Open a voice-pack CSV or add an item.</p>
    </div>
    <dialog class="voice-pack-prompt" data-voice-prompt aria-labelledby="voice-prompt-title" aria-describedby="voice-prompt-description">
      <h2 id="voice-prompt-title"></h2>
      <p id="voice-prompt-description"></p>
      <form method="dialog">
        <button class="group-action" type="submit" value="keep" autofocus>Keep editing</button>
        <button class="group-action" type="submit" value="discard">Discard changes</button>
        <button class="primary-button" type="submit" value="save"></button>
      </form>
    </dialog>`;

  const button = (selector: string) => required<HTMLButtonElement>(host, selector);
  const tools = required<HTMLFieldSetElement>(host, "[data-voice-tools]");
  const add = button("[data-voice-add]");
  const cancel = button("[data-voice-cancel]");
  const generationProgress = required<HTMLProgressElement>(host, "[data-voice-progress]");
  const status = required<HTMLElement>(host, "[data-voice-status]");
  const dirtyIndicator = required<HTMLElement>(host, "[data-voice-dirty]");
  const editor = required<HTMLElement>(host, "[data-voice-editor]");
  const body = required<HTMLTableSectionElement>(host, "[data-voice-rows]");
  const empty = required<HTMLElement>(host, "[data-voice-empty]");
  const prompt = required<HTMLDialogElement>(host, "[data-voice-prompt]");
  const promptTitle = required<HTMLElement>(prompt, "#voice-prompt-title");
  const promptDescription = required<HTMLElement>(prompt, "#voice-prompt-description");
  const promptDiscard = required<HTMLButtonElement>(prompt, '[value="discard"]');
  const promptSave = required<HTMLButtonElement>(prompt, '[value="save"]');
  // A window-close request can arrive while another page is showing.
  document.body.append(prompt);
  const headings = {
    text: button('[data-voice-sort="text"]'),
    filename: button('[data-voice-sort="filename"]'),
  };
  const items = new WeakMap<HTMLTableRowElement, VoiceItem>();
  let savedItems = new Map<VoiceItem, VoiceItem>();
  let sorting: { key: SortKey; direction: Direction } = { key: "text", direction: "descending" };
  let openedCsvPath: string | null = null;
  let activeRequest: VoiceRequest | undefined;

  function setFeedback(message: string, state: Feedback, generation?: VoiceGeneration): void {
    status.textContent = message;
    status.dataset.state = state;
    delete status.dataset.voiceToken;
    delete status.dataset.voiceRate;
    delete status.dataset.voiceVolume;
    if (generation) {
      status.dataset.voiceToken = generation.voiceToken;
      status.dataset.voiceRate = String(generation.rate);
      status.dataset.voiceVolume = String(generation.volume);
    }
  }

  function sortRows(): void {
    const { key, direction } = sorting;
    const rows = Array.from(body.rows);
    rows.sort((left, right) => {
      const order = collator.compare(items.get(left)![key], items.get(right)![key]);
      return direction === "ascending" ? order : -order;
    });
    rows.forEach((row, index) => {
      if (row !== body.rows[index]) body.insertBefore(row, body.rows[index]);
    });
  }

  function sortBy(key: SortKey): void {
    const direction = sorting.key === key && sorting.direction === "ascending" ? "descending" : "ascending";
    sorting = { key, direction };
    headings.text.parentElement?.removeAttribute("aria-sort");
    headings.filename.parentElement?.removeAttribute("aria-sort");
    headings[key].parentElement?.setAttribute("aria-sort", direction);
    sortRows();
  }

  function addRow(item: VoiceItem): HTMLTextAreaElement {
    const row = body.insertRow();
    items.set(row, item);
    const text = document.createElement("textarea");
    text.rows = 1;
    text.value = item.text;
    text.dataset.voiceText = "";
    text.setAttribute("aria-label", "Text to be Spoken");
    row.insertCell().append(text);

    const filename = document.createElement("input");
    filename.type = "text";
    filename.value = item.filename;
    filename.dataset.voiceFilename = "";
    filename.setAttribute("aria-label", "Target WAV Filename");
    filename.spellcheck = false;
    row.insertCell().append(filename);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "group-action";
    remove.dataset.voiceRemove = "";
    remove.textContent = "Remove";
    row.insertCell().append(remove);

    function nameRemoveButton(): void {
      const name = (item.filename.trim() || item.text.trim()).slice(0, 60);
      remove.setAttribute("aria-label", name ? `Remove row: ${name}` : "Remove empty row");
    }

    nameRemoveButton();
    // Keep the pressed button in place until click. Blurring an edited
    // field on pointer-down could sort the table under the pointer.
    remove.addEventListener("pointerdown", event => {
      if (event.button === 0) event.preventDefault();
    });
    remove.addEventListener("click", () => {
      const neighbor = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && body.contains(focused)) focused.blur();
      empty.hidden = body.rows.length > 0;
      updateDirtyIndicator();
      (neighbor?.querySelector<HTMLButtonElement>("[data-voice-remove]") ?? add).focus();
    });

    for (const [control, key] of [[text, "text"], [filename, "filename"]] as const) {
      control.addEventListener("input", () => {
        item[key] = control.value;
        nameRemoveButton();
        updateDirtyIndicator();
      });
      control.addEventListener("change", () => { if (sorting.key === key) sortRows(); });
    }
    return text;
  }

  function tableItems(): VoiceItem[] {
    return Array.from(body.rows, row => items.get(row)!);
  }

  function hasUnsavedChanges(): boolean {
    if (body.rows.length !== savedItems.size) return true;
    for (const row of body.rows) {
      const item = items.get(row)!;
      const saved = savedItems.get(item);
      if (!saved || saved.text !== item.text || saved.filename !== item.filename) return true;
    }
    return false;
  }

  function updateDirtyIndicator(): void {
    const message = hasUnsavedChanges() ? "Unsaved changes" : "";
    if (dirtyIndicator.textContent !== message) dirtyIndicator.textContent = message;
  }

  function rememberSaved(items: VoiceItem[]): void {
    savedItems = new Map(items.map(item => [item, { ...item }]));
    updateDirtyIndicator();
  }

  function ask(title: string, description: string, saveLabel: string, allowDiscard: boolean): Promise<string> {
    promptTitle.textContent = title;
    promptDescription.textContent = description;
    promptSave.textContent = saveLabel;
    promptSave.hidden = saveLabel === "";
    promptDiscard.hidden = !allowDiscard;
    prompt.returnValue = "keep";
    prompt.showModal();
    return new Promise(resolve => {
      prompt.addEventListener("close", () => resolve(prompt.returnValue), { once: true });
    });
  }

  async function saveCsv(complete: VoiceItem[], skipped: number): Promise<void> {
    try {
      const defaultPath = openedCsvPath ? await join(await dirname(openedCsvPath), defaultCsvName) : defaultCsvName;
      const path = await save({
        title: "Save voice-pack CSV",
        defaultPath,
        filters: [csvFilter],
      });
      if (!path) return;
      setFeedback("Saving voice CSV…", "busy");
      await invoke("save_voice_csv", { path, items: complete });
    } catch (error) {
      setFeedback(`Voice CSV could not be saved. ${describeError(error)}`, "error");
      return;
    }
    rememberSaved(complete);
    if (skipped > 0) {
      setFeedback(`Voice CSV saved with ${incompleteRows(skipped)} skipped.`, "warning");
    } else {
      setFeedback("Voice CSV saved", "success");
    }
  }

  async function confirmLeaving(action: string): Promise<boolean> {
    if (!hasUnsavedChanges()) return true;
    sortRows();
    const table = tableItems();
    const complete = table.filter(isComplete);
    const skipped = table.length - complete.length;
    let saveLabel = "Save CSV";
    let description = `Save your Voice Pack changes before ${action}?`;
    if (skipped > 0) {
      saveLabel = complete.length > 0 ? "Save complete rows" : "";
      description = complete.length > 0
        ? `Saving leaves ${incompleteRows(skipped)} in the editor. Complete or discard the remaining work before ${action}.`
        : `Complete a row to save a Voice Pack CSV, or discard changes before ${action}.`;
    }
    const choice = await ask("Unsaved Voice Pack changes", description, saveLabel, true);
    if (choice === "discard") return true;
    if (choice === "save") await saveCsv(complete, skipped);
    return !hasUnsavedChanges();
  }

  async function run(action: () => Promise<void>, errorMessage: string): Promise<void> {
    if (tools.disabled) return;
    if (!isTauri()) {
      setFeedback("Open the Windows desktop app to work with voice-pack files.", "error");
      return;
    }
    const focused = document.activeElement;
    tools.disabled = true;
    editor.inert = true;
    try {
      await action();
    } catch (error) {
      setFeedback(`${errorMessage}. ${describeError(error)}`, "error");
    } finally {
      tools.disabled = false;
      editor.inert = false;
      if (!host.hidden && document.activeElement === document.body
        && focused instanceof HTMLElement && host.contains(focused)) {
        focused.focus();
      }
    }
  }

  headings.text.addEventListener("click", () => sortBy("text"));
  headings.filename.addEventListener("click", () => sortBy("filename"));

  add.addEventListener("click", () => {
    const text = addRow({ text: "", filename: "" });
    empty.hidden = true;
    sortRows();
    updateDirtyIndicator();
    text.focus();
  });

  button("[data-voice-open]").addEventListener("click", () => void run(async () => {
    const path = await open({
      title: "Open voice-pack CSV",
      filters: [csvFilter, { name: "All files", extensions: ["*"] }],
    });
    if (!path || !await confirmLeaving("opening the selected CSV")) return;
    setFeedback("Opening voice CSV…", "busy");
    const loaded = await invoke<VoiceItem[]>("load_voice_csv", { path });
    openedCsvPath = path;
    body.replaceChildren();
    loaded.forEach(addRow);
    empty.hidden = loaded.length > 0;
    sortRows();
    rememberSaved(loaded);
    const label = loaded.length === 1 ? "item" : "items";
    setFeedback(`Loaded ${loaded.length} ${label}`, "success");
  }, "Voice CSV could not be opened"));

  button("[data-voice-save]").addEventListener("click", () => void run(async () => {
    sortRows();
    const table = tableItems();
    const complete = table.filter(isComplete);
    const skipped = table.length - complete.length;
    if (skipped > 0 && complete.length === 0) {
      setFeedback(`Complete a row before saving. The editor has ${incompleteRows(skipped)}.`, "warning");
      return;
    }
    if (skipped > 0 && await ask("Save Voice Pack CSV?",
      `${incompleteRows(skipped)} will stay in the editor. The CSV will contain only complete rows.`,
      "Save complete rows", false) !== "save") return;
    await saveCsv(complete, skipped);
  }, "Voice CSV could not be saved"));

  button("[data-voice-generate]").addEventListener("click", () => {
    sortRows();
    const items = tableItems();
    const total = items.filter(isComplete).length;
    if (total === 0) {
      setFeedback("Add at least one text/filename row.", "error");
      return;
    }
    void run(async () => {
      const outputDir = await open({ title: "Choose voice-pack output folder", directory: true });
      if (!outputDir) return;
      setFeedback(`Preparing ${total} WAV ${total === 1 ? "file" : "files"}…`, "busy");
      const request: VoiceRequest = { cancelling: false };
      activeRequest = request;
      generationProgress.removeAttribute("value");
      generationProgress.hidden = false;
      const progress = new Channel<VoiceProgress>((update) => {
        if (activeRequest !== request) return;
        request.jobId = update.jobId;
        if (update.publishing) {
          generationProgress.removeAttribute("value");
          cancel.hidden = true;
          setFeedback("Saving staged WAV files…", "busy");
        } else if (!request.cancelling) {
          generationProgress.max = update.total;
          generationProgress.value = update.completed;
          cancel.hidden = false;
          setFeedback(`Rendered ${update.completed} of ${update.total} prompts…`, "busy");
        }
      });
      try {
        const generation = await invoke<VoiceGeneration | null>("generate_voice_pack", { outputDir, items, progress });
        if (generation === null) {
          setFeedback("Voice generation cancelled. Existing WAV files were preserved.", "cancelled");
          return;
        }
        const label = generation.files.length === 1 ? "file" : "files";
        setFeedback(`Generated ${generation.files.length} WAV ${label}`, "success", generation);
      } finally {
        activeRequest = undefined;
        generationProgress.hidden = true;
        cancel.hidden = true;
        cancel.disabled = false;
      }
    }, "Voice pack could not be generated");
  });

  cancel.addEventListener("click", async () => {
    const request = activeRequest;
    if (request?.jobId === undefined || request.cancelling || cancel.hidden) return;
    request.cancelling = true;
    cancel.disabled = true;
    setFeedback("Cancelling after the current prompt…", "busy");
    try {
      const accepted = await invoke<boolean>("cancel_voice_pack", { jobId: request.jobId });
      if (!accepted && activeRequest === request) {
        cancel.hidden = true;
        setFeedback("Saving staged WAV files…", "busy");
      }
    } catch (error) {
      if (activeRequest !== request || cancel.hidden) return;
      request.cancelling = false;
      cancel.disabled = false;
      setFeedback(`Could not request cancellation. ${describeError(error)}`, "error");
    }
  });

  if (isTauri()) {
    tools.disabled = true;
    void getCurrentWindow().onCloseRequested(async (event) => {
      if (!hasUnsavedChanges()) return;
      if (host.hidden) location.hash = "voice-pack";
      let confirmed = false;
      await run(async () => { confirmed = await confirmLeaving("closing the window"); }, "Could not close Voice Pack");
      if (!confirmed) event.preventDefault();
    }).then(() => {
      tools.disabled = false;
    }, (error) => {
      setFeedback(`Could not protect unsaved Voice Pack changes. ${describeError(error)}`, "error");
    });
  }
}
