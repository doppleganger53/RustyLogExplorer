import { icon } from "./ui";

export const libraryMarkup = `
  <div class="library-workspace" data-library-workspace data-layout="grouped">
    <div class="library-browser">
      <div class="library-heading">
        <h1>Log library</h1>
        <div class="library-actions">
          <a href="#trends">Trends</a>
          <button type="button" class="open-button" data-library-pick>${icon("folder")} Open library</button>
          <button type="button" class="group-action" data-library-refresh disabled aria-label="Refresh" title="Refresh">${icon("reset")}</button>
        </div>
      </div>
      <div class="library-summary">
        <p data-library-path hidden></p>
        <div class="library-status">
          <p id="library-status" role="status" data-library-status>Choose a folder to browse its recordings.</p>
          <progress aria-labelledby="library-status" data-library-progress hidden></progress>
        </div>
        <p data-library-monitor role="status" hidden></p>
        <p data-library-passive-error role="status" hidden></p>
      </div>
      <div data-library-navigation hidden>
        <div class="library-controls">
          <div class="library-segments" role="group" aria-label="Library view">
            <button type="button" data-library-view="active" aria-pressed="true">${icon("folder")} Active</button>
            <button type="button" data-library-view="archive" aria-pressed="false">${icon("archive")} Archive</button>
          </div>
          <div class="library-segments" role="group" aria-label="Library layout">
            <button type="button" data-library-layout="grouped" aria-pressed="true">Grouped</button>
            <button type="button" data-library-layout="list" aria-pressed="false">List</button>
          </div>
        </div>
        <div class="library-controls library-discovery">
          <label class="library-search">
            ${icon("search")}
            <input type="search" aria-label="Search aircraft or recordings" aria-keyshortcuts="Control+F"
              placeholder="Search aircraft, logs or dates" data-library-search>
            <kbd>Ctrl F</kbd>
          </label>
          <details class="library-filters" data-library-filters>
            <summary class="group-action">${icon("filter")} Filters<span data-library-filter-count hidden></span></summary>
            <div class="library-filter-panel">
              <label class="library-check"><input type="checkbox" data-library-gps> GPS logs only</label>
              <label class="library-check"><input type="checkbox" data-library-hide-other> Hide generic and unreadable files</label>
              <label class="library-filter-site">Flying site
                <select data-library-site><option value="">All flying sites</option></select>
              </label>
              <fieldset>
                <legend>Date range</legend>
                <p data-library-date-label>All dates</p>
                <div class="library-dates">
                  <label>From <input type="date" data-library-from></label>
                  <label>To <input type="date" data-library-to></label>
                </div>
                <p class="library-filter-error" data-library-date-error hidden>End date must be on or after the start date.</p>
              </fieldset>
              <button type="button" class="group-action" data-library-clear>Clear all</button>
            </div>
          </details>
        </div>
        <div class="library-refinements">
          <div class="library-filter-chips" data-library-filter-chips></div>
          <p class="library-analysis-status" data-library-analysis hidden></p>
        </div>
        <div class="library-result" data-library-result hidden>
          <p role="status" data-library-result-text></p>
          <details><summary>Details</summary><ul></ul></details>
        </div>
        <div class="library-toolbar">
          <div class="library-sort">
            <button type="button" data-library-direction>${icon("sort")}</button>
            <select data-library-sort aria-label="Sort by">
              <option value="recorded">Recorded</option>
              <option value="modified">Modified</option>
              <option value="name">Model / Log</option>
              <option value="count">Logs</option>
              <option value="size">Size</option>
            </select>
          </div>
          <button type="button" class="group-action" data-library-batch aria-haspopup="menu" aria-expanded="false" hidden></button>
          <button type="button" data-clear-selection hidden title="Clear all checked logs">Clear</button>
        </div>
        <div class="library-table">
          <table aria-label="Library recordings"><thead><tr></tr></thead><tbody></tbody></table>
        </div>
        <p class="library-empty" data-library-empty hidden></p>
      </div>
      <div data-import></div>
    </div>
    <aside class="library-preview-host" data-library-preview aria-label="Recording preview" hidden></aside>
  </div>
  <div class="library-menu" popover="manual" role="menu" data-library-menu></div>
  <dialog class="library-move-dialog" aria-labelledby="library-move-title" data-library-move-dialog>
    <form method="dialog">
      <h2 id="library-move-title">Move to non-flight telemetry</h2>
      <p data-move-summary></p>
      <div class="library-move-paths">
        <ul data-move-proposed></ul>
        <div data-move-skipped hidden><h3>Skipped</h3><ul data-move-exclusions></ul></div>
      </div>
      <div class="library-dialog-actions">
        <button type="submit" class="group-action" value="cancel" autofocus>Cancel</button>
        <button type="submit" class="group-action primary" value="move">Move recordings</button>
      </div>
    </form>
  </dialog>`;
