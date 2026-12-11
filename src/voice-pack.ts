import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { dirname, join } from "@tauri-apps/api/path";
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
type Feedback = "busy" | "success" | "error" | "cancelled";

const csvFilter = { name: "CSV files", extensions: ["csv"] };
const defaultCsvName = "audio_list.csv";
const hasContent = /[^\p{White_Space}\u001c-\u001f]/u;
const collator = new Intl.Collator();

export function mountVoicePack(host: HTMLElement): void {
  host.classList.add("voice-pack-page");
  host.innerHTML = `
    <header class="voice-pack-heading">
      <h1>Voice Pack</h1>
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
          </tr>
        </thead>
        <tbody data-voice-rows></tbody>
      </table>
      <p class="voice-pack-empty" data-voice-empty>Open a voice-pack CSV or add an item.</p>
    </div>`;

  const button = (selector: string) => required<HTMLButtonElement>(host, selector);
  const tools = required<HTMLFieldSetElement>(host, "[data-voice-tools]");
  const cancel = button("[data-voice-cancel]");
  const generationProgress = required<HTMLProgressElement>(host, "[data-voice-progress]");
  const status = required<HTMLElement>(host, "[data-voice-status]");
  const editor = required<HTMLElement>(host, "[data-voice-editor]");
  const body = required<HTMLTableSectionElement>(host, "[data-voice-rows]");
  const empty = required<HTMLElement>(host, "[data-voice-empty]");
  const headings = {
    text: button('[data-voice-sort="text"]'),
    filename: button('[data-voice-sort="filename"]'),
  };
  const items = new WeakMap<HTMLTableRowElement, VoiceItem>();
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

    for (const [control, key] of [[text, "text"], [filename, "filename"]] as const) {
      control.addEventListener("input", () => { item[key] = control.value; });
      control.addEventListener("change", () => { if (sorting.key === key) sortRows(); });
    }
    return text;
  }

  function tableItems(): VoiceItem[] {
    return Array.from(body.rows, row => items.get(row)!);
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

  button("[data-voice-add]").addEventListener("click", () => {
    const text = addRow({ text: "", filename: "" });
    empty.hidden = true;
    sortRows();
    text.focus();
  });

  button("[data-voice-open]").addEventListener("click", () => void run(async () => {
    const path = await open({
      title: "Open voice-pack CSV",
      filters: [csvFilter, { name: "All files", extensions: ["*"] }],
    });
    if (!path) return;
    setFeedback("Opening voice CSV…", "busy");
    const loaded = await invoke<VoiceItem[]>("load_voice_csv", { path });
    openedCsvPath = path;
    body.replaceChildren();
    loaded.forEach(addRow);
    empty.hidden = loaded.length > 0;
    sortRows();
    const label = loaded.length === 1 ? "item" : "items";
    setFeedback(`Loaded ${loaded.length} ${label}`, "success");
  }, "Voice CSV could not be opened"));

  button("[data-voice-save]").addEventListener("click", () => void run(async () => {
    const defaultPath = openedCsvPath ? await join(await dirname(openedCsvPath), defaultCsvName) : defaultCsvName;
    const path = await save({
      title: "Save voice-pack CSV",
      defaultPath,
      filters: [csvFilter],
    });
    if (!path) return;
    sortRows();
    setFeedback("Saving voice CSV…", "busy");
    await invoke("save_voice_csv", { path, items: tableItems() });
    setFeedback("Voice CSV saved", "success");
  }, "Voice CSV could not be saved"));

  button("[data-voice-generate]").addEventListener("click", () => {
    sortRows();
    const items = tableItems();
    const total = items.filter(({ text, filename }) => hasContent.test(text) && hasContent.test(filename)).length;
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
}
