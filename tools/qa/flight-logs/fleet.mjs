import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const books = join(process.env.APPDATA, 'io.github.doppleganger53.rustylogexplorer.portable', 'flight-logs');
const search = '.trend-filters input[type=search]';
const control = 'dialog.trend-control[open]';
const chart = '[data-trend-chart]';
const kestrel = '.trend-aircraft > [data-aircraft-fold="Kestrel"]';
const current = '.trend-group[data-state=new] .trend-row';
const ready = '[data-trend-updates][data-ready=true]';

// Reuse the detector-confirmed frozen input. Give each airborne interval a
// single known peak, an even higher ground value, and a paired temperature.
// The July 6 file has two intervals, peaking at source rows 120 and 420.
function recording(template, day, peak, { twice = false, suspect = false, seconds = twice ? 560 : 260 } = {}) {
  const [header, ...lines] = template.trimEnd().split(/\r?\n/);
  const date = '2026-07-' + String(day).padStart(2, '0');
  const fahrenheit = day <= 6;
  const result = [header + ',ELE L curr(A),ELE L temp(' + (fahrenheit ? '°F' : '°C') + ')'];
  for (let second = 0; second < seconds; second++) {
    const t = twice ? second % 300 : second;
    const time = new Date(Date.UTC(2026, 6, day, 9, 0, second)).toISOString().slice(11, 19);
    const sensors = lines[Math.min(t, 259)].split(',').slice(2);
    // An impossible VFR sample flags the flight without changing its servo peak.
    if (suspect && t === 100) sensors[0] = 101;
    const amps = t < 60 || t > 180 ? 99 : t === 120 ? peak : 0.5;
    result.push([date, time, ...sensors, amps, fahrenheit ? 104 : 40].join(','));
  }
  return result.join('\r\n') + '\r\n';
}

function enter(selector, value) {
  const field = document.querySelector(selector);
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function showing(selector) {
  return !!document.querySelector(selector)?.getClientRects().length;
}

function selected(index, count) {
  const slider = document.querySelector('[data-trend-chart]');
  return slider?.getAttribute('aria-valuenow') === String(index) &&
    slider.getAttribute('aria-valuemax') === String(count);
}

function oneUnread() {
  const badge = document.querySelector('[data-nav=trends] [data-trend-badge]');
  return badge?.getClientRects().length && badge.textContent.trim() === '1';
}

// Measure rendered text, including at high DPI. An absolutely positioned
// tick can collapse to a single character when it inherits overflow wrapping.
function readableTicks() {
  const plot = document.querySelector('[data-trend-chart]');
  const edge = plot.closest('.trend-detail').getBoundingClientRect().left;
  const labels = [...plot.querySelectorAll('.te-axis')];
  const rectangles = labels.map(label => label.getBoundingClientRect());
  return labels.length === 5 && rectangles.every((box, i) => {
    const range = document.createRange();
    range.selectNodeContents(labels[i]);
    return range.getClientRects().length === 1 && box.left >= edge &&
      box.right < plot.getBoundingClientRect().left && (!i || rectangles[i - 1].bottom < box.top);
  });
}

function savedChannels() {
  return JSON.parse(localStorage.getItem('rusty-log-explorer.selected-columns') ?? 'null');
}

async function checkTrendSource(browser, waitUi, { trigger, flight, row, interval, screenshot }) {
  const { click, dom } = browser;
  const saved = await dom(savedChannels);
  await click(trigger);
  await waitUi('Telemetry pinned to day6.csv row ' + row, (row, interval) => {
    const range = document.querySelector('[data-range].is-zoomed');
    return document.querySelector('[data-nav=telemetry][aria-current=page]') &&
      document.querySelector('[data-file-title]')?.textContent === 'day6.csv' &&
      range?.textContent === interval &&
      document.querySelector('[data-inspector-status]')?.textContent === 'Pinned' &&
      document.querySelector('[data-inspector-row]')?.textContent === 'Source row ' + row &&
      !!document.querySelector('[data-tracks] .track-cursor.is-pinned:not([hidden])');
  }, row, interval);
  assert(!await dom(showing, 'dialog[data-inspector][open], dialog[data-trend-flights][open]'));
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]:checked')]
    .map(input => input.getAttribute('aria-label'))), ['Show ELE L curr (A)']);
  assert.deepEqual(await dom(savedChannels), saved, 'Inspect preserves saved channels');
  await browser.screenshot(screenshot);

  // Make an explicit choice on the first visit. The other flight in this
  // same recording must temporarily override it without saving the peak sensor.
  if (flight === 6) {
    await click('[data-clear]');
    await click('[data-channel-list] input[aria-label="Show Rx VFR (%)"]');
    assert.deepEqual(await dom(savedChannels), ['Rx VFR(%)']);
  }
  const back = '[data-flight-origin-return]';
  assert.equal(await dom(s => document.querySelector(s).textContent.trim(), back), 'Back to Trends');
  await click(back);
  await waitUi('returned to Trends chart', showing, chart);
  await waitUi('returned to flight ' + flight, selected, flight, 8);
  assert(!await dom(showing, 'dialog[data-trend-flights][open]'));
  assert(await dom(showing, kestrel + '[aria-expanded=true]'));
  assert(await dom(showing, '.trend-tabs [data-tab=Changes][aria-pressed=true]'));
  assert(await dom(showing, '[data-trend-range=last15][aria-pressed=true]'));
  assert.match(await dom(() => document.querySelector('.trend-evidence h2').textContent), /ELE L curr/);
  assert.deepEqual(await dom(() => [...document.querySelectorAll('.trend-filters input, .trend-filters select')]
    .map(input => input.value)), ['ELE L', 'Kestrel', '']);
  assert.deepEqual(await dom(savedChannels), ['Rx VFR(%)']);
}

async function checkInbox(browser, options) {
  const { click, dom, select, screenshot, cdp } = browser;
  const { waitUi, pressKey, compactMetrics, desktopMetrics } = options;
  await click('[data-trend-shortcut]');
  await waitUi('collapsed aircraft in the inbox', showing, kestrel + '[aria-expanded=false]');
  assert.match(await dom(s => document.querySelector(s).textContent, kestrel), /1 unread\s*New 1/);
  assert(!await dom(showing, '.trend-queue .trend-row'));
  assert(await dom(s => {
    const button = document.querySelector(s);
    button.focus();
    return document.activeElement === button;
  }, kestrel), 'Kestrel can receive keyboard focus');
  // WebView2 needs the character event for native Enter activation.
  const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await cdp('Input.dispatchKeyEvent', { ...enterKey, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
  await cdp('Input.dispatchKeyEvent', { ...enterKey, type: 'keyUp' });
  await waitUi('new current change in the inbox', showing, current + ' .trend-unread');
  assert(await dom(showing, kestrel + '[aria-expanded=true]:focus'));
  await screenshot('fleet-inbox');
  assert(await dom(readableTicks), 'desktop axis labels fit without wrapping or overlap');
  // The wordmark and keyboard hint return at different widths. Check the
  // space available for the last tab with a real unread count present.
  for (const width of [681, 720, 750, 760, 1281, 1300, 1401, 1420, 1440]) {
    await cdp('Emulation.setDeviceMetricsOverride', { ...desktopMetrics, width });
    await waitUi('unread badge and all tabs fit at ' + width, target => {
      const nav = document.querySelector('.app-nav');
      const badge = nav.querySelector('[data-trend-badge]');
      return innerWidth === target && badge.getClientRects().length > 0 &&
        nav.scrollWidth <= nav.clientWidth &&
        nav.lastElementChild.getBoundingClientRect().right <= nav.getBoundingClientRect().right + 1;
    }, width);
  }
  await cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  await click('[data-flags]');
  const flags = await waitUi('fleet flags', () => {
    const rows = document.querySelectorAll('.trend-dialog[open] tbody tr');
    return rows.length && [...rows].map(row => [...row.cells].map(cell => cell.textContent));
  });
  assert.equal(flags.length, 1);
  assert.equal(flags[0][0], 'Kestrel');
  assert.match(flags[0][1], /ELE L curr/);
  assert.deepEqual(flags[0].slice(2, 4), ['New', 'Unread']);
  assert.deepEqual(flags[0].slice(4), ['1 A', '1.5 A', '+50%', '3/3']);
  await pressKey('Escape', 27);
  await click('.trend-tabs [data-tab=Learning]');
  await waitUi('new temperature unit learns independently', () =>
    [...document.querySelectorAll('.trend-row')].some(row =>
      row.textContent.includes('ELE L temp') && row.textContent.includes('1/5 reference')));
  await select('.trend-filters [data-aircraft]', 'Kestrel');
  await select('.trend-filters [data-metric]', 'servoCurrent');
  await dom(enter, search, 'absent');
  assert.match(await dom(() => document.querySelector('.trend-queue .trend-empty').innerText),
    /No matching sensors are learning for Kestrel/);
  await click('.trend-queue .trend-empty [data-browse]');
  assert.deepEqual(await dom(() => [...document.querySelectorAll('.trend-filters input, .trend-filters select')]
    .map(input => input.value)), ['', 'Kestrel', '']);
  assert(await dom(showing, '.trend-tabs [data-tab=All][aria-pressed=true]'));
  assert(await dom(showing, kestrel + '[aria-expanded=true]'));
  assert(await dom(showing, current));
  await click('.trend-tabs [data-tab=Changes]');
  await dom(enter, search, 'ELE L');
  await click(current);
  await waitUi('eight flights on the chart', showing, chart);
  await cdp('Emulation.setDeviceMetricsOverride', { ...desktopMetrics, width: 1280, height: 720 });
  await click('[data-trend-range=last15]');
  await click('[data-trend-readings]');
  const hits = await waitUi('three hits in flight readings', () =>
    document.querySelectorAll('dialog[data-trend-flights] tr[data-trend-hit=true]').length);
  assert.equal(hits, 3);
  await screenshot('fleet-readings');
  // Newest first. Pick the earlier of the two July 6 peaks, not the
  // current chart selection, to check that list inspection updates it.
  const earlier = 'dialog[data-trend-flights][open] tr[data-index="2"][aria-current=false]';
  assert.match(await dom(s => document.querySelector(s).textContent, earlier), /09:01/);
  await checkTrendSource(browser, waitUi, {
    trigger: earlier + ' [data-trend-inspect]', flight: 6, row: 120,
    interval: '01:00 – 03:00 elapsed', screenshot: 'fleet-readings-source',
  });
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('End', 35);
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('ArrowLeft', 37);
  await waitUi('historical flight seven', selected, 7, 8);
  await checkTrendSource(browser, waitUi, {
    trigger: '.trend-evidence [data-trend-inspect]', flight: 7, row: 420,
    interval: '06:00 – 08:00 elapsed', screenshot: 'fleet-source',
  });
  await click('[data-trend-range=lifetime]');
  await waitUi('paired historical temperature in original units', () =>
    [...document.querySelectorAll('[data-trend-related]')].some(button => button.textContent.includes('°F')));
  await click('[data-trend-related]');
  await waitUi('paired flight seven', selected, 7, 8);
  assert.match(await dom(() => document.querySelector('.trend-evidence h2').textContent), /ELE L temp.*°F/);
  assert.equal(await dom(s => document.querySelector(s).value, search), 'ELE L');
  await click(current);
  await cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('End', 35);
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('ArrowLeft', 37);
  await waitUi('selection in compact layout', selected, 7, 8);
  const point = await dom(() => {
    const action = document.querySelector('[data-trend-equip]');
    action.scrollIntoView({ block: 'center' });
    const rect = action.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    return action.contains(document.elementFromPoint(x, y)) && { x, y };
  });
  assert(point, 'Equipment action is reachable at 150% scale');
  await screenshot('fleet-compact');
  assert(await dom(readableTicks), 'compact axis labels fit without wrapping or overlap');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
  await waitUi('preview starts with flight seven', () => {
    const first = document.querySelector('dialog.trend-control[open] select[name=start]');
    return first?.selectedIndex === 7 && first.selectedOptions[0].text.includes('09:06');
  });
  await click(control + ' [data-cancel]');
  await cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  await waitUi('cancel retained selected flight', selected, 7, 8);
  return flags;
}

// Gate a real command without fabricating its result. Hold refresh before
// dispatch so even a fast runner cannot populate the inbox from a live scan.
async function holdCommand({ dom }, command, trigger, whilePending) {
  await dom(command => {
    const endpoint = window.__TAURI_INTERNALS__.convertFileSrc(command, 'ipc');
    const original = window.fetch;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const held = window.__heldTrendCommand = {
      finish() {
        window.fetch = original;
        release();
        delete window.__heldTrendCommand;
      },
    };
    window.fetch = async (url, init) => {
      if (url !== endpoint) return original(url, init);
      const response = command === 'trend_edit' ? await original(url, init) : null;
      held.received = true;
      await gate;
      return response ?? original(url, init);
    };
  }, command);
  try {
    await trigger();
    await waitFor(() => dom(() => window.__heldTrendCommand.received), command + ' held');
    return await whilePending();
  } finally {
    await dom(() => window.__heldTrendCommand.finish());
  }
}

async function holdQualityPreview(browser, trigger, whilePending) {
  return holdCommand(browser, 'trend_edit', trigger, async () => {
    const { dom } = browser;
    assert(await dom(() => {
      const dialog = document.querySelector('dialog.trend-control[open]');
      return dialog.querySelector('.tc-status').textContent.includes('Calculating preview') &&
        dialog.querySelector('[data-apply]').disabled;
    }), 'A pending preview cannot be applied');
    return whilePending();
  });
}

function qualityTargets() {
  const dialog = document.querySelector('dialog.trend-control[open]');
  const center = element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  };
  return {
    boxes: [...dialog.querySelectorAll('.tc-candidate input')].map(center),
    cancel: center(dialog.querySelector('[data-cancel]')),
    apply: center(dialog.querySelector('[data-apply]')),
  };
}

async function checkDelayedQuality(browser, waitUi) {
  const { click, dom, cdp, screenshot } = browser;
  const pending = await holdQualityPreview(browser, () => click('[data-trend-quality]'), async () => {
    const positions = await dom(qualityTargets);
    assert.equal(positions.boxes.length, 3);
    assert(await dom(({ x, y }) => document.elementFromPoint(x, y) ===
      document.querySelector('.tc-candidate input'), positions.boxes[0]));
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...positions.boxes[0] });
    await screenshot('fleet-quality-pending');
    return positions;
  });
  await waitUi('initial quality proposal ready', showing, control + ' [data-apply]:enabled');
  assert.deepEqual(await dom(qualityTargets), pending, 'Proposal arrival keeps controls stationary');
  await screenshot('fleet-quality-ready');
  await holdQualityPreview(browser, async () => {
    // Use the original coordinates, without re-querying or clicking a DOM node.
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, ...pending.boxes[0], button: 'left', clickCount: 1 });
    }
  }, async () => {
    assert.deepEqual(await dom(qualityTargets), pending, 'Recalculation keeps controls stationary');
    const omitted = await dom(() => [...document.querySelectorAll('.tc-candidate:has(:checked) .tc-flight')]
      .map(el => el.textContent));
    assert.equal(omitted.length, 1);
    assert.match(omitted[0], /2026-07-02/);
  });
  await waitUi('omission proposal ready', showing, control + ' [data-apply]:enabled');
  const settled = await dom(qualityTargets);
  assert.deepEqual(settled, pending, 'A changed proposal keeps controls stationary');
  await click(control + ' [data-apply]');
  await waitUi('only the intended flight was omitted', () => {
    const gaps = document.querySelectorAll('[data-trend-chart] .te-missing');
    return gaps.length === 1 && gaps[0].title.includes('2026-07-02') &&
      document.querySelector('.trend-evidence h2')?.textContent.includes('ELE L curr') &&
      document.querySelector('.trend-inbox [data-undo]')?.textContent === 'Undo exclusions';
  });
  await waitUi('selection retained after applying the omission', selected, 7, 8);
  await click('.trend-inbox [data-undo]');
  await waitUi('undo restored the reviewed alert', showing, current + ' [aria-label=Reviewed]');
  await waitUi('undo kept the selected flight', selected, 7, 8);
  return { pending, settled, omittedDay: 2 };
}

async function checkDialogRoutes({ click, dom, cdp }, waitUi, path) {
  await click('[data-trend-readings]');
  await waitUi('Flight readings before Ctrl+O', showing, 'dialog[data-trend-flights][open]');
  // Simulate just the next picker reply. Opening the recording still uses native IPC.
  await dom(path => {
    const endpoint = window.__TAURI_INTERNALS__.convertFileSrc('plugin:dialog|open', 'ipc');
    const original = window.fetch;
    window.fetch = (url, init) => {
      if (url !== endpoint) return original(url, init);
      window.fetch = original;
      return Promise.resolve(Response.json(path, { headers: { 'Tauri-Response': 'ok' } }));
    };
  }, path);
  for (const type of ['keyDown', 'keyUp']) {
    await cdp('Input.dispatchKeyEvent', { type, key: 'o', code: 'KeyO', modifiers: 2, windowsVirtualKeyCode: 79 });
  }
  await waitUi('Ctrl+O opened the selected log and closed Flight readings', () =>
    !!document.querySelector('[data-nav=telemetry][aria-current=page]') &&
    document.querySelector('[data-file-title]')?.textContent === 'day8.csv' &&
    !document.querySelector('dialog[data-trend-flights][open]'));
  await click('[data-nav=trends]');
  await click('[data-trend-rule]');
  await waitUi('rule editor before Back', showing, control);
  await dom(() => history.back());
  await waitUi('Back closed the rule editor', () =>
    !!document.querySelector('[data-nav=telemetry][aria-current=page]') && !document.querySelector('dialog.trend-control[open]'));
  await click('[data-nav=trends]');
  await waitUi('returned to the same reading', selected, 7, 8);
}

async function checkRebuild({ click, dom }, waitUi) {
  const rebuild = '[data-trend-reference]';
  assert.equal(await dom(s => document.querySelector(s).textContent.trim(), rebuild), 'Rebuild Reference');
  // The five 1 A readings already form the reference. Only Apply should replace the chart.
  await dom(s => { document.querySelector(s).dataset.beforeRebuild = ''; }, chart);
  await click(rebuild);
  await waitUi('direct rebuild preview', showing, control + ' [data-apply]:enabled');
  assert(!await dom(showing, control + ' select[name=start]'));
  assert.match(await dom(s => document.querySelector(s).innerText, control), /cannot be undone/i);
  assert.deepEqual(await dom(s => [...document.querySelectorAll(s)].map(el => el.textContent),
    control + ' .tc-preview .tc-readings strong'), Array(5).fill('1 A'));
  await click(control + ' [data-cancel]');
  assert(await dom(showing, chart + '[data-before-rebuild]'));
  assert(await dom(selected, 7, 8));
  await click(rebuild);
  await click(control + ' [data-apply]');
  await waitUi('rebuild applied without starting a new period', showing, chart + ':not([data-before-rebuild])');
  assert(await dom(selected, 7, 8));
  assert(await dom(showing, '[data-trend-range=since]:disabled'));
}

async function checkControls(browser, { waitUi }) {
  const { click, dom, screenshot } = browser;
  await checkRebuild(browser, waitUi);
  await click('[data-trend-reviewed]');
  await waitUi('reviewed alert remains active', showing, current + ' [aria-label=Reviewed]');
  assert(!await dom(showing, '[data-trend-badge]'));
  await click('[data-trend-equip]');
  await waitUi('five reference inputs and proposed learning period', () =>
    document.querySelectorAll('dialog.trend-control[open] .tc-body > .tc-readings strong').length === 5 &&
    /Learning/i.test(document.querySelector('dialog.trend-control[open] .tc-preview')?.innerText));
  await screenshot('fleet-equipment');
  await click(control + ' [data-apply]');
  await waitUi('inclusive new period with only two readings', () =>
    document.querySelector('[data-trend-chart]')?.getAttribute('aria-valuemax') === '2');
  assert(await dom(selected, 1, 2));
  assert(await dom(showing, '[data-trend-range=since][aria-pressed=true]'));
  await click('[data-trend-equip]');
  await waitUi('marker flight leaves only the later flight eligible', () => {
    const start = document.querySelector('dialog.trend-control[open] select[name=start]');
    return start?.selectedIndex === 0 && start.options[0].text === 'Choose first flight…' &&
      start.options.length === 2 && start.options[1].text.includes('2026-07-08');
  });
  await click(control + ' [data-cancel]');
  await click('[data-trend-related]');
  await waitUi('unmarked temperature uses lifetime', selected, 7, 8);
  assert.match(await dom(() => document.querySelector('.trend-evidence h2').textContent), /ELE L temp.*°F/);
  assert(await dom(showing, '[data-trend-range=lifetime][aria-pressed=true]'));
  assert(await dom(showing, '[data-trend-range=since][aria-pressed=false]:disabled'));
  await click('[data-trend-related]');
  await waitUi('returned to marked current sensor', showing, '[data-trend-undo]');
  await click('[data-trend-range=lifetime]');
  await waitUi('retained previous period', selected, 7, 8);
  await click('.trend-inbox [data-undo]');
  await waitUi('undo restored reviewed alert', showing, current + ' [aria-label=Reviewed]');
  await waitUi('undo restored selection', selected, 7, 8);
  await click('[data-customize]');
  await waitUi('nine fleet rules', () =>
    document.querySelectorAll('dialog.trend-control[open] .tc-rule input[type=number]').length === 9);
  await dom(enter, control + ' select[name=repeat]', '4');
  await waitUi('preview removes alert with only three hits', () =>
    document.querySelector('dialog.trend-control .tc-preview')?.innerText.includes('ELE L curr'));
  await screenshot('fleet-rules');
  await click(control + ' [data-cancel]');
  const delayedQuality = await checkDelayedQuality(browser, waitUi);
  await click('[data-trend-quality]');
  const suspect = control + ' .tc-candidate';
  await waitUi('quality report', showing, suspect);
  assert.match(await dom(s => document.querySelector(s).innerText, control + ' .tc-rows'),
    /\d+ of [\d,]+ sample rows had exclusions/);
  const quality = await dom(s => {
    const row = [...document.querySelectorAll(s)].find(el => el.textContent.includes('1.5 A → 9 A'));
    if (!row) return null;
    const values = ['.tc-flight', '.tc-reason', '.tc-inclusion'].map(key => row.querySelector(key).innerText.trim());
    row.querySelector('input[type=checkbox]').click();
    return values;
  }, suspect);
  assert(quality, 'Quality report identifies the jump from 1.5 A to 9 A');
  assert.match(quality[0], /Duration \d+:\d\d:\d\d/);
  assert.match(quality[1], /Large step.*1\.5 A → 9 A/s);
  assert.equal(quality[2], 'Included');
  await waitUi('omitting the suspect peak leaves only two hits', () => {
    const dialog = document.querySelector('dialog.trend-control[open]');
    return dialog.querySelector('.tc-candidate:has(:checked) .tc-inclusion')?.innerText.trim() === 'Omitted' &&
      dialog.querySelector('.tc-preview')?.innerText.includes('Proposed · Learning') &&
      dialog.querySelector('.tc-coverage')?.innerText.includes('8/8 → 7/8 valid flights');
  });
  await screenshot('fleet-quality');
  await click(control + ' [data-cancel]');
  await waitUi('quality preview preserved the original selection', selected, 7, 8);
  assert.match(await dom(() => document.querySelector('.trend-evidence h2').textContent), /ELE L curr/);
  await click('[data-trend-rule]');
  const limit = control + ' .tc-rule input[type=number]';
  await waitUi('current sensor override', showing, limit);
  await dom(enter, limit, '20');
  await click(control + ' [data-apply]');
  await waitUi('applied rule with selection retained', selected, 7, 8);
  await waitUi('edited rule applied', showing, '.trend-inbox [data-undo]');
  await click('[data-trend-rule]');
  await waitUi('new sensor threshold', s => document.querySelector(s)?.valueAsNumber === 20, limit);
  await click(control + ' [data-cancel]');
  await waitUi('review state retained', showing, current + ' [aria-label=Reviewed]');
  await click('[data-trend-reviewed]');
  await waitUi('mark unread', oneUnread);
  await click('[data-trend-reviewed]');
  await waitUi('review state restored', showing, current + ' [aria-label=Reviewed]');
  return delayedQuality;
}

async function checkDecisions(browser, { waitUi }) {
  const { click, dom, select, button } = browser;
  await click('.trend-inbox [data-updates]');
  await click('[data-trend-report] [data-trend-review]');
  const candidate = '[data-review-candidates] tr:has(select[aria-label*="Moth-2026-07-06.csv"])';
  const choice = candidate + ' select';
  await waitUi('pending Moth interval', s => document.querySelector(s)?.value === 'pending', choice);
  await click(candidate + ' [data-review-open-source]');
  await waitUi('pending interval in Telemetry', () =>
    document.querySelector('[data-file-title]')?.textContent === 'Moth-2026-07-06.csv' &&
    document.querySelector('[data-range]')?.textContent.includes('00:30 – 04:30'));
  await button('Back to review');
  await waitUi('same candidate after inspection', s =>
    document.activeElement?.closest('tr')?.querySelector('select') === document.querySelector(s), choice);
  if (await dom(() => document.querySelector('[data-pending-only]').checked)) await click('[data-pending-only]');
  for (const value of ['reject', 'pending', 'accept']) {
    await select(choice, value);
    await waitUi('remembered decision ' + value, (s, decision) =>
      !document.querySelector('[data-log-workspace]').disabled &&
      document.querySelector(s)?.value === decision, choice, value);
  }
  await waitUi('manual decision reconciled', showing, ready);
  await click('[data-trend-updates]');
  assert.deepEqual(await dom(() => ['manual', 'pending'].map(key =>
    document.querySelector('[data-trend-' + key + ']').textContent)), ['1', '0']);
  await click('[data-trend-report] form button');
  assert.equal(await dom(s => document.querySelector(s).value, choice), 'accept');
  await click('[data-history-home]');
  await click('[data-history-aircraft=Moth]');
  await waitUi('manually accepted Moth flight included', () =>
    document.querySelector('[data-history-row][data-history-state="In app"]')?.textContent.includes('2026-07-06'));
  await click('[data-history-aircraft=Kestrel]');
  await waitUi('eight distinct automatic flights', () =>
    document.querySelectorAll('[data-history-row][data-history-state="In app"]').length === 8);
}

async function checkReadCount({ click, dom }, expected) {
  await click('[data-trend-updates]');
  const value = await dom(() => document.querySelector('[data-report-body] [data-trend-read-count]')?.textContent);
  assert.equal(value, String(expected), 'Recordings read by Trends during the latest scan');
  return Number(value);
}

export async function verifyFleet(browser, options) {
  const { root, flight, uncertain, ground, waitUi, hashTree, pressKey } = options;
  const { click, dom, pick } = browser;
  const template = await readFile(flight, 'utf8');
  for (const name of ['Kestrel', 'Moth', 'Raven']) await mkdir(join(root, name), { recursive: true });
  await mkdir(books, { recursive: true });
  assert.deepEqual(await hashTree(books), {}, 'isolated runner starts with no default books');
  for (let day = 1; day <= 5; day++) {
    await writeFile(join(root, 'Kestrel', 'day' + day + '.csv'),
      recording(template, day, 1, { suspect: day === 2 || day === 4 }));
  }
  await click('[data-nav=library]');
  await pick('Open library', root);
  await waitUi('initial fleet scan completed', (path, s) =>
    document.querySelector('[data-library-path]')?.textContent === path &&
    !document.querySelector('[data-library-refresh]').disabled && !!document.querySelector(s), root, ready);
  await click('[data-nav=telemetry]');
  await waitUi('Telemetry start screen', showing, '[data-trend-shortcut]');
  assert(!await dom(showing, '[data-trend-badge]'));

  const two = recording(template, 6, 1.5, { twice: true });
  const target = join(root, 'Kestrel', 'day6.csv');
  const last = join(root, 'Kestrel', 'day8.csv');
  // Leave one complete interval in the unfinished file until the watcher
  // acknowledges it. Both intervals must then arrive in the same update.
  await writeFile(target, two.split('\r\n').slice(0, 330).join('\r\n'));
  await waitUi('copy settling before the remainder arrives', () =>
    document.querySelector('[data-library-monitor]')?.textContent.includes('Waiting for recordings'));
  await copyFile(uncertain, join(root, 'Moth', 'Moth-2026-07-06.csv'));
  const malformed = join(root, 'Raven', 'bad.csv');
  await writeFile(malformed, 'bad input\n');
  // A scale jump offers a quality exclusion without moving the 1.5 A median.
  await writeFile(last, recording(template, 8, 9));
  await copyFile(last, join(root, 'Kestrel', 'copy.csv'));
  await writeFile(target, two);
  await waitUi('automatic alert before either feature opens', oneUnread);
  assert(await dom(showing, '[data-trend-shortcut]'));
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-trend-shortcut] small span')]
    .map(item => item.textContent)), ['1 new', '0 ongoing', '0 back in range']);
  await click('[data-trend-updates]');
  const update = await waitUi('latest update counts', () => {
    const report = document.querySelector('[data-trend-report]');
    const keys = ['automatic', 'duplicates', 'pending', 'errors'];
    const fields = keys.map(key => report?.querySelector('[data-trend-' + key + ']'));
    if (!fields.every(Boolean)) return null;
    return Object.fromEntries(fields.map((field, i) => [keys[i], Number(field.textContent)]));
  });
  assert.deepEqual(update, { automatic: 3, duplicates: 1, pending: 1, errors: 1 });
  // Observe past the old five-second retry. Attribute history catches even a
  // check that finishes within a single observer delivery.
  await waitUi('settled batch with permanent input error', showing, ready);
  assert(await dom(() => new Promise(resolve => {
    const updates = document.querySelector('[data-trend-updates]');
    const idle = () => updates.dataset.ready === 'true' && !updates.classList.contains('is-busy');
    let stayedIdle = idle();
    const observer = new MutationObserver(changes => {
      stayedIdle &&= idle() && changes.every(change => change.attributeName === 'data-ready'
        ? change.oldValue === 'true' : !change.oldValue?.includes('is-busy'));
    });
    observer.observe(updates, { attributeFilter: ['data-ready', 'class'], attributeOldValue: true });
    setTimeout(() => { observer.disconnect(); resolve(stayedIdle && idle()); }, 6500);
  })), 'Unchanged malformed recording did not trigger another visible check');
  // Repair the broken file in place with a ground log. The open report
  // should update and there must be no retries racing later rule previews.
  await copyFile(ground, malformed);
  const original = await hashTree(root);
  await waitUi('replacement cleared the issue without adding a flight', () =>
    document.querySelector('[data-trend-errors]')?.textContent === '0' &&
    document.querySelector('[data-trend-automatic]')?.textContent === '0');
  await click('[data-report-retry]');
  await waitUi('repeat scan settled', showing, ready);
  // Five reference files, day6, day8, its duplicate, pending Moth and repaired Raven.
  const fullReads = await checkReadCount(browser, 10);
  assert.match(await dom(() => document.querySelector('[data-report-body]').innerText), /\b0 analyzed this scan/);
  await pressKey('Escape', 27);
  const flags = await checkInbox(browser, options);
  const delayedQuality = await checkControls(browser, options);
  await checkDialogRoutes(browser, waitUi, last);
  await checkDecisions(browser, options);
  assert.deepEqual(await hashTree(root), original, 'passive analysis and decisions preserved recordings');
  assert.deepEqual(await hashTree(books), {}, 'no books written without explicit approval');

  await click('[data-history-save]');
  await waitUi('selective Kestrel save', () =>
    document.querySelector('[data-refresh-summary]')?.textContent.includes('8 flights to add') &&
    !document.querySelector('[data-refresh-save]').matches(':disabled'));
  await click('[data-refresh-save]');
  await waitUi('eight saved Kestrel flights', () =>
    document.querySelectorAll('[data-history-row][data-history-state=Saved]').length === 8 &&
    document.querySelectorAll('[data-history-row]').length === 8);
  const saved = await hashTree(books);
  assert.deepEqual(Object.keys(saved), ['Kestrel-flight-log.md']);
  const text = await readFile(join(books, 'Kestrel-flight-log.md'), 'utf8');
  assert.equal([...text.matchAll(/\| 2026-07-\d\d /g)].length, 8);
  await click('[data-nav=trends]');
  await waitUi('reviewed after save', showing, current + ' [aria-label=Reviewed]');
  return { flags, update, saved, delayedQuality, fullReads };
}

async function checkScrolling(browser, { root, waitUi, compactMetrics, pressKey }, template) {
  const { click, dom, cdp, screenshot } = browser;
  // Populate both scroll areas with real scored rows after the single-alert checks.
  const channels = Array.from({ length: 18 }, (_, i) => 'Servo ' + (i + 1) + ' curr(A)');
  await mkdir(join(root, 'Swift'));
  async function addSwift(day) {
    const lines = recording(template, day, 1).trimEnd().split('\r\n');
    const values = channels.map(() => day >= 6 && day <= 8 ? 1.5 : 1).join(',');
    const csv = lines.map((line, i) => line + ',' + (i ? values : channels.join(',')));
    await writeFile(join(root, 'Swift', 'day' + day + '.csv'), csv.join('\r\n') + '\r\n');
  }
  for (let day = 1; day <= 8; day++) await addSwift(day);
  await waitUi('new aircraft collapsed alongside expanded Kestrel', showing,
    '[data-aircraft-fold=Swift][aria-expanded=false]');
  assert(await dom(showing, kestrel + '[aria-expanded=true]'));
  await click('[data-aircraft-fold=Swift]');
  await waitUi('all Swift alerts visible', count =>
    document.querySelectorAll('.trend-group[data-state=new] .trend-row').length === count, channels.length);
  assert(await dom(() => document.scrollingElement.scrollHeight <= innerHeight + 1),
    'Expanding a long aircraft group does not create blank space below the inbox');
  await cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  assert(await dom(() => {
    const list = document.querySelector('.trend-groups');
    const filters = document.querySelector('.trend-filters');
    const before = filters.getBoundingClientRect().top;
    list.scrollTop = list.scrollHeight;
    const bounds = list.getBoundingClientRect();
    return document.scrollingElement.scrollHeight <= innerHeight + 1 &&
      getComputedStyle(list).overscrollBehaviorY === 'contain' &&
      list.scrollTop > 0 && list.clientHeight > 0 && bounds.bottom <= innerHeight + 1 &&
      filters.getBoundingClientRect().top === before && filters.getBoundingClientRect().bottom <= bounds.top + 1;
  }), 'Fleet sensors scroll within the viewport while filters stay put');
  await screenshot('fleet-scrolled');
  const recovered = kestrel + ' ~ .trend-group[data-state=recovered] .trend-row';
  // Kestrel is below all 18 Swift rows. Scroll away from keyboard focus
  // deliberately before Swift's first in-range flight arrives.
  assert(await dom(s => {
    const list = document.querySelector('.trend-groups');
    const row = document.querySelector(s);
    row.focus();
    list.scrollTop = 0;
    return document.activeElement === row && row.getBoundingClientRect().top >= list.getBoundingClientRect().bottom;
  }, recovered));
  await addSwift(9);
  await waitUi('Swift alerts still ongoing', showing, '[data-aircraft-fold=Swift] ~ .trend-group[data-state=ongoing]');
  assert(await dom(s => document.activeElement === document.querySelector(s) &&
    document.querySelector('.trend-groups').scrollTop === 0, recovered), 'Background update respects deliberate scroll');
  await dom(s => document.querySelector(s).scrollIntoView({ block: 'end' }), recovered);
  // When Swift also recovers, alphabetic order moves Kestrel to the top.
  await addSwift(10);
  await addSwift(11);
  await waitUi('Kestrel precedes recovered Swift', showing,
    '.trend-aircraft:has(> [data-aircraft-fold=Kestrel]) + .trend-aircraft > [data-aircraft-fold=Swift] ~ .trend-group[data-state=recovered]');
  assert(await dom(s => {
    const list = document.querySelector('.trend-groups').getBoundingClientRect();
    const row = document.querySelector(s);
    const bounds = row.getBoundingClientRect();
    return document.activeElement === row && bounds.top >= list.top - 1 && bounds.bottom <= list.bottom + 1;
  }, recovered), 'Visible keyboard focus follows its sensor when aircraft reorder');
  await click('[data-flags]');
  assert(await dom(() => {
    const body = document.querySelector('.trend-dialog[open] [data-body]');
    body.scrollTop = body.scrollHeight;
    const bounds = body.getBoundingClientRect();
    const headings = [...body.querySelectorAll('th')];
    return body.scrollTop > 0 && bounds.bottom <= innerHeight + 1 && headings.length === 8 &&
      headings.every(th => Math.abs(th.getBoundingClientRect().top - bounds.top) <= 2);
  }), 'All flags column headings remain pinned above scrolled readings');
  await screenshot('fleet-flags-scrolled');
  await pressKey('Escape', 27);
}

async function checkLockedBook(browser, { waitUi, hashTree, root }) {
  const { click, dom } = browser;
  const original = await hashTree(root);
  // The default book is outside the watched library. Release a read-only
  // exclusive handle without modifying either the book or a recording.
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $book = [IO.File]::Open($env:QA_BOOK, 'Open', 'Read', 'None')
    try { [Console]::WriteLine('held'); [void][Console]::ReadLine() } finally { $book.Dispose() }
  `], { windowsHide: true, env: { ...process.env, QA_BOOK: join(books, 'Kestrel-flight-log.md') },
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 45000 });
  const closed = once(holder, 'close');
  let output = '';
  holder.stdout.on('data', chunk => { output += chunk; });
  try {
    await waitFor(() => output.includes('held'), 'exclusive logbook lock');
    await click('.trend-inbox [data-refresh]');
    await waitUi('waiting for the external logbook', () =>
      document.querySelector('.trend-inbox [data-status]').textContent.includes('Waiting for logbook access'));
    assert(await dom(showing, current + ' [aria-label=Reviewed]'));
  } finally {
    holder.stdin.end();
    assert.equal((await closed)[0], 0);
  }
  await click('.trend-inbox [data-updates]');
  await waitUi('automatic recovery after unlock', () => {
    const report = document.querySelector('[data-report-body]');
    return report.innerText.includes('Retry after a read failure') &&
      !report.innerText.includes('Automatic update incomplete') &&
      report.querySelector('[data-trend-errors]')?.textContent === '0';
  });
  await click('[data-trend-report] form button');
  assert(await dom(showing, current + ' [aria-label=Reviewed]'));
  assert.deepEqual(await hashTree(root), original);
}

// Switch from a cold scan on the first nonzero native progress event. Only
// the destination picker is simulated, so the OS dialog cannot outlast the scan.
async function switchDuringScan({ dom, pick, click }, waitUi, source, destination, template) {
  await mkdir(join(source, 'Osprey'), { recursive: true });
  for (let day = 1; day <= 20; day++) {
    await writeFile(join(source, 'Osprey', 'day' + day + '.csv'), recording(template, day, 1, { seconds: 12000 }));
  }
  await dom((source, destination) => {
    const endpoint = command => window.__TAURI_INTERNALS__.convertFileSrc(command, 'ipc');
    const original = window.fetch;
    const status = document.querySelector('.trend-inbox [data-status]');
    const state = window.__fleetSwitch = {};
    const observer = new MutationObserver(() => {
      if (!state.started || !status.textContent.includes('10 of 20')) return;
      observer.disconnect();
      state.progress = status.textContent;
      document.querySelector('[data-library-pick]').click();
    });
    observer.observe(status, { childList: true });
    window.fetch = async (url, init) => {
      if (state.progress && url === endpoint('plugin:dialog|open')) {
        window.fetch = original;
        return Response.json(destination, { headers: { 'Tauri-Response': 'ok' } });
      }
      if (url !== endpoint('trend_refresh') || document.querySelector('[data-library-path]').textContent !== source) {
        return original(url, init);
      }
      state.started = true;
      const response = await original(url, init);
      state.result = response.headers.get('Tauri-Response') === 'ok' ? 'completed' : (await response.clone().json()).message;
      return response;
    };
  }, source, destination);
  await pick('Open library', source);
  const result = await waitUi('native source scan returned', () => window.__fleetSwitch.result && window.__fleetSwitch);
  assert.match(result.progress, /10 of 20/);
  assert.match(result.result, /Flight history changed/);
  await waitUi('destination library settled', (path, s) =>
    document.querySelector('[data-library-path]')?.textContent === path && !!document.querySelector(s), destination, ready);
  await click('[data-trend-updates]');
  const report = await dom(() => document.querySelector('[data-report-body]').textContent);
  assert.match(report, /Raven.*ground\.csv/);
  assert.doesNotMatch(report, /Osprey|Flight history changed/);
  await click('[data-trend-report] form button');
  return result;
}

async function checkCachedReopen(browser, { root, waitUi, ground, pressKey }, template) {
  const { click, pick, dom, screenshot } = browser;
  const other = join(root, '..', 'Other Fleet');
  await mkdir(join(other, 'Raven'), { recursive: true });
  await copyFile(ground, join(other, 'Raven', 'ground.csv'));
  await click('[data-nav=library]');
  const midScan = await switchDuringScan(browser, waitUi, join(root, '..', 'Cold Fleet'), other, template);
  assert(!await dom(s => !!document.querySelector(s), kestrel), 'No Kestrel alert in the other library');

  // Add a flight while this library is inactive, outside the watcher.
  await writeFile(join(root, 'Kestrel', 'day9.csv'), recording(template, 9, 1));
  const cachedFlights = await holdCommand(browser, 'trend_refresh', () => pick('Open library', root), async () => {
    await click('[data-nav=trends]');
    await waitUi('cached Kestrel before refresh', showing, kestrel);
    await waitUi('eight cached Kestrel flights', showing, chart + '[aria-valuemax="8"]');
    assert(await dom(showing, '.trend-inbox [data-status]'));
    assert(await dom(() =>
      document.querySelector('.trend-inbox [data-status]').innerText.includes('Cached') &&
      !!document.querySelector('[data-trend-updates][data-cached=true]:not([data-ready=true])') &&
      document.querySelector('.trend-inbox [data-customize]').disabled), 'Cached history is labelled and read-only');
    await screenshot('fleet-cached');
    return Number(await dom(s => document.querySelector(s).getAttribute('aria-valuemax'), chart));
  });
  await waitUi('reconciled fleet', showing, ready);
  await waitUi('new Kestrel flight', showing, chart + '[aria-valuemax="9"]');
  assert(await dom(showing, '.trend-inbox [data-customize]:enabled'));
  const addedReads = await checkReadCount(browser, 1);
  await pressKey('Escape', 27);
  if (await dom(showing, kestrel + '[aria-expanded=false]')) await click(kestrel);
  await waitUi('Kestrel open after reconciliation', showing, kestrel + '[aria-expanded=true]');
  return { midScan, cachedFlights, addedReads };
}

export async function verifyFleetRestart(browser, options, evidence) {
  const { root, waitUi, hashTree, flight } = options;
  const { click, dom } = browser;
  await waitUi('restored fleet', showing, ready);
  evidence.restartReads = await checkReadCount(browser, 0);
  await options.pressKey('Escape', 27);
  await click('[data-nav=trends]');
  await click(kestrel + '[aria-expanded=false]');
  await waitUi('reviewed after restart', showing, current + ' [aria-label=Reviewed]');
  assert(!await dom(showing, '[data-trend-badge]'));
  await click(current);
  await waitUi('saved and in-app records still represent eight flights', () =>
    document.querySelector('[data-trend-chart]')?.getAttribute('aria-valuemax') === '8');
  await click('[data-trend-rule]');
  await waitUi('persisted sensor override', () =>
    document.querySelector('dialog.trend-control[open] .tc-rule input[type=number]')?.valueAsNumber === 20);
  await click(control + ' [data-cancel]');
  await checkLockedBook(browser, options);
  evidence.externalLogbookRecovered = true;
  const template = await readFile(flight, 'utf8');
  evidence.reopen = await checkCachedReopen(browser, options, template);
  for (const day of [10, 11]) {
    await writeFile(join(root, 'Kestrel', 'day' + day + '.csv'), recording(template, day, 1));
  }
  await waitUi('three in-range readings reopen unread state', showing,
    '.trend-group[data-state=recovered] .trend-row .trend-unread');
  assert(await dom(oneUnread));
  await browser.screenshot('fleet-recovered');
  await checkScrolling(browser, options, template);
  assert.deepEqual(await hashTree(books), evidence.saved, 'recovery left the saved book unchanged');
}
