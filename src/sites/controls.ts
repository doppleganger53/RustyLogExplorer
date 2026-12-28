import { icon, required } from "../ui";
import { mapDistance } from "../flight-map-units";
import { displayScale } from "../display-units";
import { heightLabels } from "./data";
import "./sites.css";

export function siteControls(host: HTMLElement) {
  host.innerHTML = `
    <div class="sites-layout">
      <aside class="sites-sidebar" aria-label="Site map settings">
        <div class="sites-filter">
          <h2>Site maps</h2>
          <div class="sites-view" role="group" aria-label="Site map view">
            <button type="button" data-site-heatmap-view aria-pressed="true" aria-controls="sites-heatmap">Heatmap</button>
            <button type="button" data-site-history-view aria-pressed="false" aria-controls="sites-history">History</button>
          </div>
          <label>Flying site <select data-site-select></select></label>
          <button type="button" data-site-recording-site hidden>Go to open recording’s site</button>
        </div>
        <fieldset id="sites-heatmap" class="sites-filter sites-run" aria-label="Heatmap filters" data-site-combined>
          <label>Recorded channel <select data-site-channel></select></label>
          <div class="sites-pair" role="group" aria-label="Date range">
            <label>From <input type="date" data-site-from></label>
            <label>To <input type="date" data-site-to></label>
          </div>
          <label>Grid size <select data-site-grid></select></label>
          <button class="primary-button sites-generate" type="button" data-site-generate>Generate heatmap</button>
        </fieldset>
        <details class="sites-disclosure" data-site-normalization-settings>
          <summary>Normalization</summary>
          <fieldset class="sites-filter" aria-label="Normalization" data-site-normalization-fields>
            <label><input type="checkbox" data-site-normalize> Normalize</label>
            <div class="sites-filter" data-site-normalization hidden>
              <p class="sites-muted">Normalization uses recorded values and units.</p>
              <label>Reference <select data-site-reference></select></label>
              <label>Mode <select data-site-normalization-mode>
                <option value="ratio">Ratio</option><option value="difference">Difference</option>
                <option value="db_power">dB power correction</option>
              </select></label>
              <div class="sites-filter" data-site-ratio>
                <label><input type="checkbox" data-site-reference-auto checked> Auto reference range</label>
                <p class="sites-muted" role="status" data-site-reference-notice hidden>Auto reference range restored because the reference channel changed.</p>
                <div class="sites-pair" data-site-reference-bounds hidden>
                  <label>Reference min <input type="number" step="any" value="0" data-site-reference-min></label>
                  <label>Reference max <input type="number" step="any" value="100" data-site-reference-max></label>
                </div>
              </div>
            </div>
          </fieldset>
        </details>
        <fieldset id="sites-history" class="sites-filter" data-site-history hidden>
          <legend>History filters</legend>
          <label>Aircraft <select data-site-history-aircraft></select></label>
          <label>Recorded link <select data-site-history-link></select></label>
          <div class="sites-channel-grid">
            <label>Channel <select data-site-history-channel></select></label>
            <label>Grid <select data-site-history-grid></select></label>
          </div>
          <label>Interval <select data-site-history-granularity><option value="day">Daily</option><option value="month">Monthly</option></select></label>
          <label><input type="checkbox" data-site-history-carry> Keep historical cells</label>
          <label data-site-history-decay hidden>Half-life <select data-site-history-half-life>
            <option value="7">7 days</option><option value="30">30 days</option>
            <option value="90" selected>90 days</option><option value="365">365 days</option>
          </select></label>
          <details data-site-history-audit hidden>
            <summary data-site-history-audit-title></summary>
            <p class="sites-muted" data-site-history-audit-dates></p>
          </details>
        </fieldset>
        <details class="sites-disclosure" data-site-display-settings>
          <summary>Display settings</summary>
          <fieldset class="sites-filter" aria-label="Display settings" data-site-presentation disabled>
            <div class="sites-pair">
              <label>Display <select data-site-display><option value="2d">2D</option><option value="3d">3D</option></select></label>
              <label data-site-height-label hidden>Height source <select data-site-height></select></label>
            </div>
            <label data-site-vertical-label hidden><input type="checkbox" data-site-vertical-scale> Exaggerate height (5×)</label>
            <label>Basemap <select data-site-basemap>
              <option value="osm">OpenStreetMap</option>
              <option value="imagery">Imagery (NAIP → NASA GIBS)</option><option value="offline">Offline grid</option>
            </select></label>
            <label class="sites-opacity">Imagery opacity <output data-site-imagery-value>100%</output>
              <input type="range" min="0" max="100" value="100" data-site-imagery-opacity disabled>
            </label>
            <label class="sites-opacity">Heatmap opacity <output data-site-opacity-value>72%</output>
              <input type="range" min="0" max="100" value="72" data-site-opacity>
            </label>
            <div class="sites-actions">
              <label><input type="checkbox" data-site-auto checked> Auto range</label>
              <label><input type="checkbox" data-site-reverse> Reverse</label>
            </div>
            <div class="sites-pair" data-site-range hidden>
              <label><span data-site-min-label>Min</span><input type="number" step="any" data-site-min></label>
              <label><span data-site-max-label>Max</span><input type="number" step="any" data-site-max></label>
            </div>
            <p class="sites-muted" role="status" data-site-range-error hidden>Enter a minimum below the maximum.</p>
            <p class="sites-muted" role="status" data-site-range-notice hidden>Auto range restored because the displayed measurement changed.</p>
          </fieldset>
        </details>
        <div class="sites-filter sites-index">
          <button type="button" data-site-refresh>Open library</button>
          <p class="sites-muted" data-site-scan role="status"></p>
          <details data-site-metadata hidden>
            <summary>Site name and notes</summary>
            <form>
              <label>Site name <input type="text" data-site-name placeholder="Flying-site name"></label>
              <label>Notes <textarea rows="2" data-site-notes placeholder="Optional flying-site notes"></textarea></label>
              <button type="submit" data-site-save>Save Name / Notes</button>
              <p class="sites-muted" data-site-save-status role="status"></p>
            </form>
          </details>
        </div>
      </aside>
      <div class="sites-main">
        <div class="sites-summary">
          <div class="sites-summary-text">
            <strong data-site-title></strong>
            <p class="sites-muted"><span data-site-result></span><span data-site-status role="status"></span></p>
            <p class="sites-muted" data-site-result-normalization hidden></p>
          </div>
          <div class="sites-legend" data-site-legend role="group" aria-label="Map color scale" hidden>
            <span data-site-low></span>
            <div data-site-track title="Drag either handle to filter cells or drag the band to move both. Double-click to show all.">
              <div data-site-ramp></div>
              <div data-site-lower role="slider" tabindex="0" aria-label="Minimum visible value"></div>
              <div data-site-upper role="slider" tabindex="0" aria-label="Maximum visible value"></div>
            </div>
            <span data-site-high></span>
          </div>
        </div>
        <div class="sites-map-stage">
          <div class="sites-map" data-site-map role="region" aria-label="Site reception map" hidden></div>
          <button type="button" class="sites-fit" data-site-fit hidden>Fit site</button>
          <div class="sites-map-message" data-site-notice hidden>
            <p id="sites-map-message" data-site-message role="status"></p>
            <progress data-site-progress aria-labelledby="sites-map-message" hidden></progress>
          </div>
          <div class="sites-inspection" data-site-inspection hidden>
            <output data-site-inspected></output>
            <button type="button" data-site-dismiss aria-label="Clear inspected cell">${icon("close")}</button>
          </div>
          <p class="sites-credits" data-site-credits></p>
        </div>
        <section class="sites-timeline" aria-label="Reception history timeline" data-site-timeline hidden>
          <div class="sites-actions sites-transport">
            <button type="button" data-site-history-play aria-pressed="false">Play</button>
            <button type="button" data-site-history-prev aria-label="Previous observation">${icon("chevronLeft")}</button>
            <input type="range" min="0" max="0" step="1" value="0" aria-label="History date" data-site-history-scrub>
            <button type="button" data-site-history-next aria-label="Next observation">${icon("chevronRight")}</button>
            <select data-site-history-date aria-label="Jump to date"></select>
          </div>
          <div class="sites-timeline-label">
            <output data-site-period></output><span data-site-carried-key hidden>Older cells fade with age</span>
          </div>
          <div class="sites-trend-head">
            <strong data-site-trend-title>Field-wide trend</strong>
            <button type="button" data-site-clear-pin hidden>Show whole field</button>
          </div>
          <div class="sites-chart">
            <canvas data-site-chart aria-label="Reception trend by calendar date. Drag to scrub"></canvas>
            <span data-site-chart-tip class="sites-chart-tip" hidden></span>
          </div>
          <div class="sites-series" data-site-series></div>
        </section>
      </div>
    </div>`;

  const query = <T extends Element>(name: string) => required<T>(host, `[data-site-${name}]`);
  const element = (name: string) => query<HTMLElement>(name);
  const select = (name: string) => query<HTMLSelectElement>(name);
  const input = (name: string) => query<HTMLInputElement>(name);
  const button = (name: string) => query<HTMLButtonElement>(name);
  for (const name of ["normalization-settings", "display-settings"]) {
    const details = query<HTMLDetailsElement>(name);
    const key = `rusty-log-explorer.sites.${name}`;
    try { details.open = localStorage.getItem(key) === "open"; } catch { /* Use the initial closed state. */ }
    details.ontoggle = () => {
      try { localStorage.setItem(key, details.open ? "open" : "closed"); } catch { /* The section still toggles. */ }
    };
  }
  function refreshUnits() {
    for (const name of ["grid", "history-grid"]) {
      options(select(name), [5, 2].map(size => [String(size), mapDistance(size)]));
    }
    const unit = displayScale("altitude", "m").unit;
    options(select("height"), Object.entries(heightLabels).map(([key, label]) => [key, `${label} (${unit})`]));
  }
  refreshUnits();
  return { query, element, select, input, button, refreshUnits };
}

export function options(
  control: HTMLSelectElement,
  values: readonly (string | [value: string, label: string])[],
  emptyLabel?: string,
) {
  const selected = control.value;
  const entries = values.map(value => typeof value === "string" ? new Option(value, value) : new Option(value[1], value[0]));
  if (emptyLabel !== undefined) entries.unshift(new Option(emptyLabel, ""));
  control.replaceChildren(...entries);
  if (entries.some(option => option.value === selected)) control.value = selected;
}
