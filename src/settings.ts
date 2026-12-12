import { invoke, isTauri } from "@tauri-apps/api/core";
import { defaults, options, setDisplayUnits, validUnits, type DisplayUnits } from "./display-units";
import { describeError, required } from "./ui";
import "./settings.css";

const captions = {
  distance: "Distance",
  altitude: "Altitude",
  speed: "Speed",
  pressure: "Pressure",
  temperature: "Temperature",
};
const choiceLabels: Record<string, string> = {
  "auto-ft": "Automatic · ft / mi", "auto-m": "Automatic · m / km", recorded: "As recorded",
};

export async function mountSettings(host: HTMLElement, refresh: () => void, showError: (message: string) => void) {
  host.innerHTML = `
    <div class="settings-panel">
      <h1>Settings</h1>
      <section aria-labelledby="display-title">
        <h2 id="display-title">Display units</h2>
        <p>Applies to all aircraft and libraries. Logbooks and CSV exports keep their original units.</p>
        <fieldset disabled data-unit-controls></fieldset>
        <div class="settings-actions">
          <button type="button" class="open-button" data-restore-units disabled>Restore defaults</button>
          <span role="status" data-unit-status></span>
        </div>
      </section>
    </div>`;
  const controls = required<HTMLFieldSetElement>(host, "fieldset");
  const restore = required<HTMLButtonElement>(host, "[data-restore-units]");
  const status = required<HTMLElement>(host, "[data-unit-status]");
  const fields = Object.keys(options) as (keyof DisplayUnits)[];
  const hints: Partial<Record<keyof DisplayUnits, string>> = { speed: "Ground and air speed" };
  const choices = fields.map(key => {
    const row = document.createElement("div");
    const label = document.createElement("label");
    label.textContent = captions[key];
    const input = document.createElement("select");
    label.htmlFor = input.id = "unit-" + key;
    input.dataset.unit = key;
    input.append(...options[key].map(value => new Option(choiceLabels[value] ?? value, value)));
    const hint = document.createElement("small");
    hint.id = input.id + "-hint";
    input.setAttribute("aria-describedby", hint.id);
    row.append(label, input, hint);
    controls.append(row);
    return { key, input, hint };
  });
  function render(units: DisplayUnits) {
    hints.altitude = "Vertical speed · " + (units.altitude === "recorded" ? "As recorded" : units.altitude + "/s");
    hints.distance = units.distance === "auto-ft" ? "Miles above 1,000 ft"
      : units.distance === "auto-m" ? "Kilometers above 1,000 m" : "";
    for (const { key, input, hint } of choices) {
      input.value = units[key];
      hint.textContent = hints[key] ?? "";
    }
    setDisplayUnits(units);
  }

  let stored: unknown;
  try {
    stored = isTauri() ? await invoke("load_display_units") : null;
    if (stored && !validUnits(stored)) throw new Error("Unrecognized unit preference.");
  } catch (error) {
    showError("Could not load display units. Using defaults. " + describeError(error));
  }
  render(validUnits(stored) ? stored : defaults);
  if (validUnits(stored)) refresh();
  controls.disabled = restore.disabled = false;

  // Apply immediately, serialize writes so an earlier save cannot win a race
  // with a later selection or Restore defaults.
  let pending = Promise.resolve();
  let revision = 0;
  function apply(units: DisplayUnits) {
    const request = ++revision;
    render(units);
    status.textContent = "Saving…";
    pending = pending.then(async () => {
      if (request !== revision) return;
      if (isTauri()) await invoke("save_display_units", { units });
      if (request === revision) status.textContent = isTauri() ? "Saved" : "Applied for this session";
    }).catch(error => {
      if (request !== revision) return;
      status.textContent = "Changes only apply to this session.";
      showError("Could not save display units. " + describeError(error));
    });
    refresh();
  }
  controls.onchange = () => {
    const selected = Object.fromEntries(choices.map(({ key, input }) => [key, input.value]));
    if (validUnits(selected)) apply(selected);
  };
  restore.onclick = () => apply(defaults);
}
