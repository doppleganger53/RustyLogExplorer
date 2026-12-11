import { icon, required } from "../ui";
import "./sites.css";

export function siteControls(host: HTMLElement) {
  host.innerHTML = `
    <div class="sites-layout">
      <aside class="sites-sidebar" aria-label="Site map settings">
        <div class="sites-filter">
          <h2>Site maps</h2>
          <label>Flying site <select data-site-select></select></label>
          <button type="button" data-site-recording-site hidden>Go to open recording’s site</button>
          <label>View <select data-site-view>
            <option value="combined">Combined heatmap</option><option value="history">Reception history</option>
          </select></label>
          <div class="sites-actions">
            <button type="button" data-site-refresh>Open library</button>
            <button type="button" data-site-fit disabled>Fit site</button>
          </div>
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
        <fieldset class="sites-filter" data-site-combined>
          <legend>Combine recordings</legend>
          <div class="sites-pair">
            <label>From <input type="date" data-site-from></label>
            <label>To <input type="date" data-site-to></label>
          </div>
          <div class="sites-channel-grid">
            <label>Channel <select data-site-channel></select></label>
            <label>Grid <select data-site-grid><option value="5">5 m</option><option value="2">2 m</option></select></label>
          </div>
          <label><input type="checkbox" data-site-normalize> Normalize</label>
          <div class="sites-filter" data-site-normalization hidden>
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
          <button class="primary-button sites-generate" type="button" data-site-generate>Generate Heatmap</button>
        </fieldset>
        <fieldset class="sites-filter" data-site-history hidden>
          <legend>History filters</legend>
          <label>Aircraft <select data-site-history-aircraft></select></label>
          <label>Recorded link <select data-site-history-link></select></label>
          <div class="sites-channel-grid">
            <label>Channel <select data-site-history-channel></select></label>
            <label>Grid <select data-site-history-grid><option value="5">5 m</option><option value="2">2 m</option></select></label>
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
        <fieldset class="sites-filter" data-site-presentation disabled>
          <legend>Map display</legend>
          <div class="sites-pair">
            <label>Display <select data-site-display><option value="2d">2D</option><option value="3d">3D</option></select></label>
            <label data-site-height-label hidden>Height source <select data-site-height>
              <option value="gps">GPS altitude</option><option value="altitude">Altitude (m)</option>
            </select></label>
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
            <label>Min <input type="number" step="any" data-site-min></label>
            <label>Max <input type="number" step="any" data-site-max></label>
          </div>
          <p class="sites-muted" role="status" data-site-range-error hidden>Enter a minimum below the maximum.</p>
          <p class="sites-muted" role="status" data-site-range-notice hidden>Auto range restored because the displayed measurement changed.</p>
        </fieldset>
      </aside>
      <div class="sites-main">
        <div class="sites-summary">
          <div><strong data-site-title></strong><p data-site-status class="sites-muted" role="status"></p></div>
          <div class="sites-legend" data-site-legend hidden>
            <span data-site-low></span><span data-site-ramp aria-hidden="true"></span><span data-site-high></span>
          </div>
        </div>
        <div class="sites-map-stage">
          <div class="sites-map" data-site-map role="region" aria-label="Site reception map" hidden></div>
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
  return { query, element, select, input, button };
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
