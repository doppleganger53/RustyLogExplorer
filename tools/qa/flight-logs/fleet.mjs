import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const books = join(process.env.APPDATA, 'io.github.doppleganger53.rustylogexplorer.portable', 'flight-logs');
const search = '.trend-queue input[type=search]';
const control = 'dialog.trend-controls[open]';
const chart = '[data-trend-chart]';
const kestrel = '[data-aircraft-fold="Kestrel"]';
const current = '.trend-row[data-aircraft=Kestrel]';
const findingRow = id => current + '[data-finding="' + id + '"]';
const member = id => '.trend-incident [data-member="' + id + '"]';
const ready = '[data-trend-updates][data-ready=true]';
const apply = control + ' [data-trend-apply]:enabled';
const cancel = control + ' [data-trend-cancel]';
const absolute = control + ' [name=absolute]';
const matrixSize = 'select[data-matrix-size]';
const matrixSeverity = 'select[data-matrix-severity]';

// Keep the detector-confirmed motion. The first six files plus the first
// interval in day7.csv seed a 1 A reference. The next three flights each
// sustain 1.60 A, with a separate single-row peak and higher ground values.
// Flight eight's nearest, newest reference is in the very same recording.
function recording(template, day, level, { twice = false, seconds = twice ? 560 : 260 } = {}) {
  const [header, ...lines] = template.trimEnd().split(/\r?\n/);
  const date = '2026-07-' + String(day).padStart(2, '0');
  const fahrenheit = day <= 7;
  const result = [header + ',ELE L curr(A),ELE L temp(' + (fahrenheit ? '°F' : '°C') + ')'];
  for (let second = 0; second < seconds; second++) {
    const t = twice ? second % 300 : second;
    const time = new Date(Date.UTC(2026, 6, day, 9, 0, second)).toISOString().slice(11, 19);
    const sensors = lines[Math.min(t, 259)].split(',').slice(2);
    const sustained = twice && second < 300 ? 1 : level;
    const amps = t < 60 || t > 180 ? 99 : t === 120 ? sustained + 0.4 : sustained - (t % 8 === 0 ? 0.01 : 0);
    result.push([date, time, ...sensors, amps.toFixed(2), (fahrenheit ? 104 : 40) + t % 2].join(','));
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

// Use hit testing as well as bounding boxes. A clipped control can still
// respond to .click() or report a non-empty layout rectangle.
function reachable(selector, scroll) {
  const element = document.querySelector(selector);
  if (!element) return false;
  if (scroll) element.scrollIntoView({ block: 'center', inline: 'nearest' });
  const rect = element.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  return rect.top >= -1 && rect.left >= -1 && rect.right <= innerWidth + 1 &&
    rect.bottom <= innerHeight + 1 && element.contains(document.elementFromPoint(x, y)) && { x, y };
}

async function checkLayout({ cdp, dom, screenshot }, { waitUi, compactMetrics, desktopMetrics }) {
  const screens = [{ ...desktopMetrics, width: 1366, height: 768 },
    { ...desktopMetrics, width: 1920, height: 1080 }, compactMetrics];
  for (const screen of screens) {
    await cdp('Emulation.setDeviceMetricsOverride', screen);
    await waitUi('fleet viewport ' + screen.width, ({ width, height, deviceScaleFactor }) =>
      innerWidth === width && innerHeight === height && devicePixelRatio === deviceScaleFactor, screen);
    for (const selector of ['[data-trend-chooser]', '[data-trend-range=last20]', chart, '.te-context',
      '.trend-evidence [data-trend-inspect]', '[data-trend-compare]', '[data-trend-explain]',
      '[data-trend-rule]', '[data-trend-equip]']) {
      await waitUi(selector + ' reachable at ' + screen.width, reachable, selector, screen === compactMetrics);
    }
    assert(await dom(() => document.scrollingElement.scrollWidth <= innerWidth + 1),
      'No page-wide horizontal overflow at ' + screen.width);
    assert(await dom(readableTicks), 'Unwrapped and non-overlapping chart labels at ' + screen.width);
    await screenshot('fleet-' + screen.width + 'x' + screen.height);
  }
  await cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  return screens;
}

function savedChannels() {
  return JSON.parse(localStorage.getItem('rusty-log-explorer.selected-columns') ?? 'null');
}

function checkedChannels() {
  return [...document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]:checked')]
    .map(input => input.getAttribute('aria-label'));
}

async function checkTrendSource(browser, waitUi, { trigger, flight, row, interval, comparison = false, sustained = false }) {
  const { click, dom } = browser;
  const saved = await dom(savedChannels);
  await trigger();
  await waitUi('Telemetry pinned to day7.csv row ' + row, (row, interval, comparison) => {
    return document.querySelector('[data-nav=telemetry][aria-current=page]') &&
      document.querySelector('[data-file-title]')?.textContent === 'day7.csv' &&
      document.querySelector('[data-flight-origin-interval]')?.textContent === interval &&
      (comparison || document.querySelector('[data-range]')?.textContent === '00:00 – 02:00 elapsed') &&
      document.querySelector('[data-inspector-status]')?.textContent === 'Pinned' &&
      document.querySelector('[data-inspector-row]')?.textContent === 'Source row ' + row &&
      !!document.querySelector('[data-tracks] .track-cursor.is-pinned:not([hidden])');
  }, row, interval, comparison);
  const checked = await dom(checkedChannels);
  if (comparison) assert(checked.includes('Show ELE L curr (A)'));
  else assert.deepEqual(checked, ['Show ELE L curr (A)']);
  assert.match(await dom(() => document.querySelector('[data-trace-anchor]').textContent),
    sustained ? /sustained window/i : /raw extreme/i);
  assert.deepEqual(await dom(savedChannels), saved, 'Inspect preserves saved channels');
  if (comparison) {
    await waitUi('aligned baseline from the first interval', () =>
      document.querySelector('[data-compare-toggle]')?.checked &&
      document.querySelector('[data-compare-alignment]')?.value === 'event' &&
      document.querySelector('[data-inspector-comparison]')?.textContent.includes('Source row 120'));
  }
  await browser.screenshot(comparison ? 'fleet-comparison' : 'fleet-source-' + row);
  if (flight === 7) {
    // Even manual changes in a temporary trace leave the normal preset intact.
    await click('[data-clear]');
    await click('[data-channel-list] input[aria-label="Show Rx VFR (%)"]');
    assert.deepEqual(await dom(savedChannels), saved);
  } else if (!comparison && !sustained) {
    await click('[data-trace-related]');
    await waitUi('paired servo temperature enabled', () =>
      !!document.querySelector('[data-channel-list] input[aria-label^="Show ELE L temp"]:checked') &&
      !!document.querySelector('[data-tracks][aria-busy=false] .track-cursor.is-pinned:not([hidden])'));
    assert.equal(await dom(() => document.querySelector('[data-inspector-row]').textContent), 'Source row 420');
    assert.deepEqual(await dom(savedChannels), saved, 'Adding companions preserves presets');
  }
  await click('[data-flight-origin-return]');
  await waitUi('returned to flight ' + flight, selected, flight, 10);
  assert(!await dom(showing, 'dialog[data-trend-flights][open]'));
  assert(await dom(showing, kestrel + '[aria-expanded=true]'));
  assert(await dom(showing, '[data-trend-range=last20][aria-pressed=true]'));
  assert.match(await dom(() => document.querySelector('.trend-evidence').innerText), /ELE L curr/);
  assert.equal(await dom(s => document.querySelector(s).value, search), 'ELE L');
  assert.deepEqual(await dom(savedChannels), saved);
  assert(await dom(oneUnread), 'Opening evidence leaves the finding unread');
}

function cellMetrics(selector) {
  const cell = document.querySelector(selector);
  return { font: parseFloat(getComputedStyle(cell).fontSize), height: cell.closest('tr').getBoundingClientRect().height };
}

async function checkMatrix({ click, dom, select, screenshot, cdp }, { waitUi, desktopMetrics, compactMetrics }) {
  await click('[data-matrix]');
  const cell = '[data-cell=servos][data-aircraft=Kestrel]';
  await waitUi('matrix has five groups for Kestrel', showing, cell);
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-cell][data-aircraft=Kestrel]')]
    .map(button => button.dataset.cell)), ['rf', 'pack', 'receiver', 'servos', 'propulsion']);
  await cdp('Emulation.setDeviceMetricsOverride', { ...desktopMetrics, width: 2560 });
  await waitUi('bounded matrix centered at wide widths', () => {
    const box = document.querySelector('.trend-matrix').getBoundingClientRect();
    return innerWidth === 2560 && box.width <= 1524 && Math.abs(box.left + box.right - innerWidth) <= 2;
  });
  await screenshot('fleet-matrix-wide');
  await cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  await waitUi('compact matrix scrolls within its own panel', width => {
    const panel = document.querySelector('.trend-matrix-scroll');
    panel.scrollLeft = panel.scrollWidth;
    return innerWidth === width && panel.scrollLeft > 0 && document.scrollingElement.scrollWidth <= width + 1;
  }, compactMetrics.width);
  await cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  await waitUi('matrix viewport restored', width => innerWidth === width, desktopMetrics.width);
  const regular = await dom(cellMetrics, cell);
  await select(matrixSize, 'compact');
  const compact = await dom(cellMetrics, cell);
  assert(compact.font < regular.font && compact.height < regular.height, 'Compact text fits more aircraft on screen');
  await select(matrixSeverity, 'critical');
  await waitUi('no critical findings', () => !document.querySelector('[data-cell]'));
  await select(matrixSeverity, 'investigate');
  await waitUi('matching servo finding', showing, cell + '[data-match=investigate]');
  await dom(enter, '[data-matrix-search]', 'absent');
  await waitUi('matrix no match', () => !document.querySelector('[data-cell]'));
  await dom(enter, '[data-matrix-search]', 'Kest');
  await click(cell);
  await waitUi('servos opened from matrix', showing, '[data-trend-group=servos]');
  await click('[data-matrix]');
  await waitUi('matrix search, severity and focus restored', s =>
    document.querySelector('[data-matrix-search]')?.value === 'Kest' &&
    document.querySelector('[data-matrix-severity]')?.value === 'investigate' && document.activeElement.matches(s), cell);
  await screenshot('fleet-matrix');
  await select(matrixSeverity, 'all');
  await click('[data-matrix-back]');
  return { regular, compact };
}

async function checkInbox(browser, options, last) {
  const { click, dom, select, screenshot, cdp } = browser;
  const { waitUi, pressKey, compactMetrics, desktopMetrics } = options;
  await click('[data-trend-shortcut]');
  await waitUi('default Unread tab', showing, '[data-tab=unread][aria-pressed=true]');
  await waitUi('collapsed aircraft in the inbox', showing, kestrel + '[aria-expanded=false]');
  assert(!await dom(showing, current));
  await dom(s => document.querySelector(s).focus(), kestrel);
  const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await cdp('Input.dispatchKeyEvent', { ...enterKey, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
  await cdp('Input.dispatchKeyEvent', { ...enterKey, type: 'keyUp' });
  await waitUi('unread Kestrel finding', showing, current + '[data-read=false]');
  assert(await dom(showing, kestrel + '[aria-expanded=true]:focus'));
  await screenshot('fleet-inbox');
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
  await select('select[data-grouping]', 'flat');
  await waitUi('flat fleet list', s => !document.querySelector('[data-aircraft-fold]') &&
    !!document.querySelector(s), current);
  const finding = await dom(s => document.querySelector(s).innerText, current);
  assert.match(finding, /Investigate/i);
  await select('select[data-grouping]', 'aircraft');
  const matrix = await checkMatrix(browser, options);
  await dom(enter, search, 'absent');
  await waitUi('queue no match', s => !document.querySelector(s), kestrel);
  await dom(enter, search, 'ELE L');
  await waitUi('aircraft expansion retained after filter', showing, kestrel + '[aria-expanded=true]');
  await click(current);
  await waitUi('ten flights on the chart', showing, chart + '[aria-valuemax="10"]');
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('End', 35);
  await waitUi('latest finding pinned', selected, 10, 10);
  await checkDialogRoutes(browser, waitUi, last);
  await click('[data-trend-range=last20]');
  assert.equal(await dom(() => document.querySelectorAll('[data-trend-chart] .te-hit').length), 3);
  await click('[data-trend-anchor=raw]');
  await click('[data-trend-readings]');
  const earlier = 'dialog[data-trend-flights][open] tr[data-index="3"]';
  await waitUi('reference flight seven in readings', showing, earlier);
  assert.match(await dom(s => document.querySelector(s).textContent, earlier), /09:01/);
  assert.deepEqual(await dom(() => [...document.querySelectorAll('dialog[data-trend-flights] tr[data-trend-hit=true]')]
    .map(row => [row.cells[1].textContent, row.cells[2].textContent])), Array(3).fill(['1.6 A', '2 A']));
  await screenshot('fleet-readings');
  await checkTrendSource(browser, waitUi, {
    trigger: () => click(earlier + ' [data-trend-inspect]'), flight: 7, row: 120, interval: '01:00–03:00 elapsed',
  });
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('ArrowRight', 39);
  await waitUi('first scored flight', selected, 8, 10);
  assert.equal(await dom(() => document.querySelectorAll('[data-trend-chart] .te-member').length), 7);
  await click('[data-trend-anchor=raw]');
  await checkTrendSource(browser, waitUi, {
    trigger: () => click('.trend-evidence [data-trend-inspect]'), flight: 8, row: 420, interval: '06:00–08:00 elapsed',
  });
  await click('[data-trend-anchor=raw]');
  await checkTrendSource(browser, waitUi, {
    trigger: () => click('[data-trend-compare]'), flight: 8, row: 420, interval: '06:00–08:00 elapsed', comparison: true,
  });
  await click('[data-trend-anchor=sustained]');
  // The earliest tied five-second window starts on row 360, which also
  // carries its median. Enter should pin that row instead of the raw peak.
  await dom(s => document.querySelector(s).focus(), chart);
  await checkTrendSource(browser, waitUi, {
    trigger: () => pressKey('Enter', 13), flight: 8, row: 360, interval: '06:00–08:00 elapsed', sustained: true,
  });
  const screens = await checkLayout(browser, options);
  await click('[data-trend-range=all]');
  // Only the Fahrenheit source was recorded on this flight. The Celsius
  // source must show a gap without falling forward to the next flight.
  for (const unit of ['°C', '°F']) {
    await click('[data-trend-chooser]');
    await dom(enter, 'dialog[open] [data-trend-search]', 'ELE L temp ' + unit);
    await click('dialog[open] [data-trend-sensor]');
    await waitUi('pinned temperature for flight eight in ' + unit, selected, 8, 10);
    assert.match(await dom(() => document.querySelector('[data-trend-chooser]').textContent), /ELE L temp/);
    assert.equal(await dom(() => document.querySelector('.trend-evidence [data-trend-inspect]').disabled), unit === '°C');
    if (unit === '°C') assert(await dom(showing, '[data-trend-compare]:disabled'));
  }
  await click(current);
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('End', 35);
  await waitUi('last flight selected', selected, 10, 10);
  await cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  const point = await dom(reachable, '[data-trend-equip]', true);
  assert(point, 'Equipment action is reachable at 150% scale');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
  await waitUi('compact equipment drawer', showing, control + ' [name=firstFlightId]');
  await click(cancel);
  await cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  await waitUi('cancel retained selected flight', selected, 10, 10);
  return { finding, screens, matrix, sameFileComparison: { primaryRow: 420, referenceRow: 120 } };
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
    document.querySelector('[data-file-title]')?.textContent === 'day9.csv' &&
    !document.querySelector('dialog[data-trend-flights][open]'));
  // Use the ordinary viewer to save a real preset before opening any traces.
  await click('[data-clear]');
  await click('[data-channel-list] input[aria-label="Show Rx VFR (%)"]');
  assert.deepEqual(await dom(savedChannels), ['Rx VFR(%)']);
  await click('[data-nav=trends]');
  await click('[data-trend-rule]');
  await waitUi('rule editor before Back', showing, control);
  await dom(() => history.back());
  await waitUi('Back closed the rule editor', () =>
    !!document.querySelector('[data-nav=telemetry][aria-current=page]') && !document.querySelector('dialog.trend-controls[open]'));
  await click('[data-nav=trends]');
  await waitUi('returned to the same reading', selected, 10, 10);
}

async function commitDrawer({ click }, waitUi) {
  await waitUi('preview ready for apply', showing, apply);
  await click(apply);
  await waitUi('applied edit closed drawer', s => !document.querySelector(s), control);
}

async function checkControls(browser, { waitUi, pressKey }) {
  const { click, dom, screenshot } = browser;
  const rowAction = '.trend-incident:has(' + current + ') [data-attention-action=';
  // Repeated change and Possible setup change share an incident and sensor.
  // Reading affects one member, while muting affects both.
  const { trend, setup } = await dom(s => {
    const row = document.querySelector(s);
    const peers = row.closest('.trend-incident').querySelectorAll('[data-member]');
    return { trend: row.dataset.finding, setup: [...peers].find(b => b.textContent === 'Setup?')?.dataset.member };
  }, current);
  assert(trend && setup && trend !== setup);
  const unreadFinding = findingRow(trend) + '[data-read=false]';
  const readFinding = findingRow(trend) + '[data-read=true]';
  assert(await dom(showing, unreadFinding + ' [data-state=investigate]'));
  await click(rowAction + 'markRead][aria-label^="Mark read"]');
  await waitUi('unread setup Watch remains', showing, findingRow(setup) + '[data-read=false] [data-state=watch]');
  assert(await dom(showing, '[data-tab=unread][aria-pressed=true]'));
  assert(await dom(s => !document.querySelector(s), findingRow(trend) + ', ' + member(trend)));
  assert(!await dom(showing, '[data-trend-badge]'));
  await click('.trend-inbox [data-undo]');
  await waitUi('undo returns finding to Unread', showing, unreadFinding);
  assert(await dom(showing, member(setup)));
  assert(await dom(oneUnread));

  await click(rowAction + 'mute][aria-label^="Mute sensor"]');
  await waitUi('muted sensor leaves Unread', s => !document.querySelector(s), kestrel);
  assert(!await dom(showing, '[data-trend-badge]'));
  await click('[data-tab=active]');
  await click('[data-muted-fold][aria-expanded=false]');
  await click('[data-muted-results] ' + kestrel + '[aria-expanded=false]');
  const muted = '[data-muted-results] ' + current + '[data-muted=true]';
  await waitUi('muted sensor grouped by aircraft', showing, muted);
  assert(await dom(showing, member(trend)) && await dom(showing, member(setup)));
  await browser.select('select[data-grouping]', 'flat');
  if (await dom(showing, '[data-muted-fold][aria-expanded=false]')) await click('[data-muted-fold]');
  await waitUi('muted sensor in flat list', showing, muted);
  await click(rowAction + 'unmute][aria-label^="Unmute sensor"]');
  await waitUi('unmute restores unread badge', oneUnread);
  await browser.select('select[data-grouping]', 'aircraft');
  if (await dom(showing, kestrel + '[aria-expanded=false]')) await click(kestrel);
  await click(current);
  await click('.trend-evidence [data-attention-action=markRead]');
  await waitUi('read finding remains active', showing, readFinding);
  await click(rowAction + 'markUnread][aria-label^="Mark unread"]');
  await waitUi('mark unread restores badge', oneUnread);
  await click(rowAction + 'markRead]');
  await waitUi('finding marked read again', showing, readFinding);
  assert(!await dom(showing, '[data-trend-badge]'));
  assert(await dom(showing, '[data-trend-range=since]:disabled'));

  await click('[data-trend-equip]');
  const first = control + ' select[name=firstFlightId]';
  await waitUi('equipment boundary options', showing, first);
  await dom(s => {
    const field = document.querySelector(s);
    const option = [...field.options].find(item => item.textContent.includes('09:06'));
    if (!option) throw Error('Missing second interval in equipment picker');
    field.value = option.value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }, first);
  await dom(enter, control + ' [name=note]', 'Replaced elevator servo');
  await waitUi('new period preview', showing, apply);
  await screenshot('fleet-equipment');
  await commitDrawer(browser, waitUi);
  await click('[data-trend-range=since]:enabled');
  await waitUi('new period starts at flight eight', showing, '[data-trend-range=since][aria-pressed=true]');
  assert.equal(await dom(() => document.querySelector('[data-trend-bounds]').textContent), '8–10 of 10');
  await click('[data-trend-range=all]');
  await waitUi('all ten flights retained', showing, chart + '[aria-valuemax="10"]');
  await click('.trend-inbox [data-undo]');
  await waitUi('undo restored read finding', showing, readFinding);
  await waitUi('equipment boundary removed', showing, '[data-trend-range=since]:disabled');
  await click(current);
  await dom(s => document.querySelector(s).focus(), chart);
  await pressKey('End', 35);
  await waitUi('ordinary reading selected', selected, 10, 10);

  // Exclude a qualified reading. Delay a real preview to ensure a previous
  // proposal cannot authorize a write while the new reason is being checked.
  await click('[data-trend-quality]');
  await dom(enter, control + ' [name=decision]', 'exclude');
  await waitUi('ordinary exclusion preview ready', showing, apply);
  const reason = control + ' [name=reason]';
  const before = await dom(reachable, reason, true);
  assert(before);
  await holdCommand(browser, 'trend_edit', () => dom(enter, reason, 'Servo test on flight ten'), async () => {
    assert(!await dom(showing, apply), 'Apply is blocked during recalculation');
    await screenshot('fleet-quality-pending');
  });
  await waitUi('replacement preview ready', showing, apply);
  assert.equal(await dom(s => document.querySelector(s).value, reason), 'Servo test on flight ten');
  const preview = await dom(s => document.querySelector(s + ' [data-trend-preview]').innerText, control);
  assert.match(preview, /10 → 9/, 'One fewer qualified flight');
  assert.match(preview, /3 → 2/, 'One fewer hit');
  await screenshot('fleet-quality-ready');
  await commitDrawer(browser, waitUi);
  await waitUi('selection retained after exclusion', selected, 10, 10);
  await click('[data-trend-quality]');
  await waitUi('persisted exclusion and reason', (s, field) =>
    document.querySelector(s + ' [name=decision]')?.value === 'exclude' &&
    document.querySelector(field)?.value === 'Servo test on flight ten', control, reason);
  await click(cancel);
  await click('.trend-inbox [data-undo]');
  await waitUi('undo restored all three hits', () =>
    document.querySelectorAll('[data-trend-chart] .te-hit').length === 3);
  await waitUi('undo restored original finding', showing, readFinding);
  await waitUi('undo kept the selected flight', selected, 10, 10);

  await click('[data-trend-rule]');
  await waitUi('current sensor override', showing, absolute);
  assert.equal(await dom(s => document.querySelector(s + ' [name="critical.enabled"]').value, control), '',
    'No default hardware Critical limit');
  assert.deepEqual(await dom(s => [...document.querySelector(s + ' [name=scopeId]').options].map(o => o.text),
    control), ['Fleet', 'Aircraft', 'Sensor']);
  await dom(enter, absolute, '0.55');
  await waitUi('sensor rule preview ready', showing, apply);
  await screenshot('fleet-rules');
  await commitDrawer(browser, waitUi);
  await waitUi('applied rule retained pin', selected, 10, 10);
  await click('[data-trend-rule]');
  await waitUi('new sensor threshold', s => document.querySelector(s)?.valueAsNumber === 0.55, absolute);
  await click(cancel);
  await waitUi('still marked read', showing, readFinding);
  return { trend, setup, omittedFlight: 10, sensorOverride: 0.55 };
}

async function checkDecisions(browser, { waitUi }) {
  const { click, dom, select, button } = browser;
  await click('.trend-inbox [data-updates]');
  await click('[data-trend-report] [data-pending-id]');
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
  await waitUi('ten distinct automatic flights', () =>
    document.querySelectorAll('[data-history-row][data-history-state="In app"]').length === 10);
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
  for (let day = 1; day <= 6; day++) {
    await writeFile(join(root, 'Kestrel', 'day' + day + '.csv'),
      recording(template, day, 1));
  }
  await click('[data-nav=library]');
  await pick('Open library', root);
  await waitUi('initial fleet scan completed', (path, s) =>
    document.querySelector('[data-library-path]')?.textContent === path &&
    !document.querySelector('[data-library-refresh]').disabled && !!document.querySelector(s), root, ready);
  await click('[data-nav=telemetry]');
  await waitUi('Telemetry start screen', showing, '[data-trend-shortcut]');
  assert(!await dom(showing, '[data-trend-badge]'));

  const two = recording(template, 7, 1.6, { twice: true });
  const target = join(root, 'Kestrel', 'day7.csv');
  const last = join(root, 'Kestrel', 'day9.csv');
  // Leave one complete interval in the unfinished file until the watcher
  // detects it. Both intervals must then arrive in the same update.
  await writeFile(target, two.split('\r\n').slice(0, 330).join('\r\n'));
  await waitUi('copy settling before the remainder arrives', () =>
    document.querySelector('[data-library-monitor]')?.textContent.includes('Waiting for recordings'));
  await copyFile(uncertain, join(root, 'Moth', 'Moth-2026-07-06.csv'));
  const malformed = join(root, 'Raven', 'bad.csv');
  await writeFile(malformed, 'bad input\n');
  await writeFile(join(root, 'Kestrel', 'day8.csv'), recording(template, 8, 1.6));
  await writeFile(last, recording(template, 9, 1.6));
  await copyFile(last, join(root, 'Kestrel', 'copy.csv'));
  await writeFile(target, two);
  await waitUi('automatic alert before either feature opens', oneUnread);
  assert(await dom(showing, '[data-trend-shortcut]'));
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-trend-shortcut] small span')]
    .map(item => item.textContent)), ['0 Critical', '1 Investigate', '0 Watch']);
  await click('[data-trend-updates]');
  const update = await waitUi('latest update counts', () => {
    const report = document.querySelector('[data-trend-report]');
    const keys = ['automatic', 'duplicates', 'pending', 'errors'];
    const fields = keys.map(key => report?.querySelector('[data-trend-' + key + ']'));
    if (!fields.every(Boolean)) return null;
    return Object.fromEntries(fields.map((field, i) => [keys[i], Number(field.textContent)]));
  });
  assert.deepEqual(update, { automatic: 4, duplicates: 1, pending: 1, errors: 1 });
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
  await holdCommand(browser, 'trend_refresh', () => click('[data-report-retry]'), async () => {
    await click('[data-trend-updates]');
    assert(await dom(showing, '[data-trend-report] [data-pending-id]:disabled'),
      'A pending interval cannot be opened from a superseded flight list');
    await pressKey('Escape', 27);
  });
  await waitUi('repeat scan settled', showing, ready);
  // Six reference files, day7, day8, day9, its duplicate, pending Moth and repaired Raven.
  const fullReads = await checkReadCount(browser, 12);
  assert(await dom(showing, '[data-trend-report] [data-pending-id]:enabled'));
  assert.match(await dom(() => document.querySelector('[data-report-body]').innerText), /\b0 analyzed this scan/);
  await pressKey('Escape', 27);
  const inbox = await checkInbox(browser, options, last);
  const edits = await checkControls(browser, options);
  await checkDecisions(browser, options);
  assert.deepEqual(await hashTree(root), original, 'passive analysis and decisions preserved recordings');
  assert.deepEqual(await hashTree(books), {}, 'no books written without explicit approval');

  await click('[data-history-save]');
  await waitUi('selective Kestrel save', () =>
    document.querySelector('[data-refresh-summary]')?.textContent.includes('10 flights to add') &&
    !document.querySelector('[data-refresh-save]').matches(':disabled'));
  // Hold only the read after the save. Navigation must work during this
  // interval, without starting a preview against the preceding revision.
  await holdCommand(browser, 'trend_refresh', () => click('[data-refresh-save]'), async () => {
    await waitUi('ten saved Kestrel flights', () =>
      document.querySelectorAll('[data-history-row][data-history-state=Saved]').length === 10 &&
      document.querySelectorAll('[data-history-row]').length === 10);
    await click('[data-nav=trends]');
    await dom(enter, search, '');
    await waitUi('Moth receiver event after acceptance', showing, '[data-aircraft-fold=Moth]');
    await click('[data-aircraft-fold=Moth][aria-expanded=false]');
    await click('.trend-row[data-aircraft=Moth]');
    assert(await dom(showing, '[data-trend-review-event]:disabled'), 'Review waits for the saved flight list');
    assert(await dom(showing, '[data-trend-chart]'), 'The selected reading remains visible');
  });
  await waitUi('post-save Moth event ready for review', selector =>
    !!document.querySelector(selector) &&
    document.querySelector('.trend-evidence h2')?.textContent === 'Moth' &&
    !!document.querySelector('[data-trend-review-event]:enabled'), ready);
  const saved = await hashTree(books);
  assert.deepEqual(Object.keys(saved), ['Kestrel-flight-log.md']);
  const text = await readFile(join(books, 'Kestrel-flight-log.md'), 'utf8');
  assert.equal([...text.matchAll(/\| 2026-07-\d\d /g)].length, 10);
  await click('[data-trend-review-event]');
  await waitUi('separate event review', showing, control + '[data-kind=review]');
  await commitDrawer(browser, waitUi);
  await click('[data-tab=history]');
  await waitUi('reviewed event in History', showing, '[data-aircraft-fold=Moth]');
  await click('[data-tab=active]');
  await waitUi('read Kestrel still active', showing, findingRow(edits.trend) + '[data-read=true]');
  assert(!await dom(showing, '[data-trend-badge]'));
  assert.deepEqual(await hashTree(books), saved, 'event review preserved the logbook');
  assert.deepEqual(await hashTree(root), original, 'event review preserved the source library');
  return { inbox, edits, update, saved, fullReads };
}

async function checkScrolling(browser, { root, waitUi, compactMetrics, desktopMetrics }, template) {
  const { click, dom, cdp, screenshot } = browser;
  const channels = Array.from({ length: 18 }, (_, i) => 'Servo ' + (i + 1) + ' curr(A)');
  await mkdir(join(root, 'Swift'));
  async function addSwift(day) {
    const lines = recording(template, day, 1).trimEnd().split('\r\n');
    const level = day >= 8 && day <= 10 ? 1.6 : 1;
    const csv = lines.map((line, i) => line + ',' + (i
      ? channels.map(() => (level - (i % 8 ? 0 : .01)).toFixed(2)).join(',') : channels.join(',')));
    await writeFile(join(root, 'Swift', 'day' + day + '.csv'), csv.join('\r\n') + '\r\n');
  }
  for (let day = 1; day <= 10; day++) await addSwift(day);
  await waitUi('new aircraft collapsed', showing, '[data-aircraft-fold=Swift][aria-expanded=false]');
  await click('[data-aircraft-fold=Swift]');
  await waitUi('all Swift findings visible', count =>
    document.querySelectorAll('.trend-row[data-aircraft=Swift]').length === count, channels.length);
  await cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  assert(await dom(() => {
    const list = document.querySelector('.trend-groups');
    const filters = document.querySelector('.trend-filters');
    const before = filters.getBoundingClientRect().top;
    list.scrollTop = list.scrollHeight;
    const bounds = list.getBoundingClientRect();
    return list.scrollTop > 0 && list.clientHeight > 0 && bounds.bottom <= innerHeight + 1 &&
      filters.getBoundingClientRect().top === before && filters.getBoundingClientRect().bottom <= bounds.top + 1;
  }), 'Fleet findings scroll within the viewport while filters stay put');
  await screenshot('fleet-scrolled');
  await click('[data-trend-readings]');
  await waitUi('compact flight list', showing, 'dialog[data-trend-flights][open]');
  assert(await dom(() => {
    const body = document.querySelector('dialog[data-trend-flights][open] section');
    body.scrollTop = body.scrollHeight;
    const bounds = body.getBoundingClientRect();
    const headings = [...body.querySelectorAll('th')];
    return body.scrollTop > 0 && bounds.bottom <= innerHeight + 1 && headings.length === 5 &&
      headings.every(th => Math.abs(th.getBoundingClientRect().top - bounds.top) <= 2);
  }), 'Flight list headings remain pinned above scrolled readings');
  await screenshot('fleet-list-scrolled');
  await click('dialog[data-trend-flights][open] [data-trend-close]');
  await dom(() => {
    const rows = document.querySelectorAll('.trend-row[data-aircraft=Swift]');
    rows[rows.length - 1].focus();
    document.querySelector('.trend-groups').scrollTop = 0;
  });
  await addSwift(11);
  await waitUi('new Swift reading', showing, chart + '[aria-valuemax="11"]');
  assert(await dom(() => document.activeElement.matches('.trend-row[data-aircraft=Swift]') &&
    document.querySelector('.trend-groups').scrollTop === 0), 'Background refresh respects focus and deliberate scroll');
  await cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
}

async function checkLockedBook(browser, { waitUi, hashTree, root }, readFinding) {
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
    assert(await dom(showing, readFinding));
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
  assert(await dom(showing, readFinding));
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

async function checkSourceConflict(browser, waitUi, other, template, hashTree) {
  const { click, dom, screenshot } = browser;
  await mkdir(join(other, 'Osprey'));
  for (const level of [1, 2]) {
    await writeFile(join(other, 'Osprey', 'source' + level + '.csv'), recording(template, 1, level));
  }
  const before = await hashTree(other);
  await click('[data-nav=trends]');
  await click('.trend-inbox [data-updates]');
  await click('[data-review-sources]:enabled');
  const source = control + ' [name=flightId]';
  await waitUi('both conflicting sources available', s =>
    document.querySelector(s)?.options.length === 3, source);
  await dom(s => {
    const choice = document.querySelector(s);
    choice.selectedIndex = 1;
    choice.dispatchEvent(new Event('input', { bubbles: true }));
  }, source);
  await waitUi('source preview ready', showing, apply);
  await screenshot('fleet-sources');
  await commitDrawer(browser, waitUi);
  await waitUi('one accepted interval after choosing a source', () =>
    /\b1 flight\b/.test(document.querySelector('.trend-queue [data-totals]')?.textContent));
  await click('.trend-inbox [data-undo]');
  await waitUi('undo restored conflict', () =>
    /\b0 flights\b/.test(document.querySelector('.trend-queue [data-totals]')?.textContent));
  assert.deepEqual(await hashTree(other), before, 'Source review left both recordings unchanged');
  await click('[data-nav=library]');
}

async function checkCachedReopen(browser, { root, waitUi, ground, pressKey, hashTree }, template, trend) {
  const { click, pick, dom, screenshot } = browser;
  const other = join(root, '..', 'Other Fleet');
  await mkdir(join(other, 'Raven'), { recursive: true });
  await copyFile(ground, join(other, 'Raven', 'ground.csv'));
  await click('[data-nav=library]');
  const midScan = await switchDuringScan(browser, waitUi, join(root, '..', 'Cold Fleet'), other, template);
  assert(!await dom(s => !!document.querySelector(s), kestrel), 'No Kestrel alert in the other library');

  await checkSourceConflict(browser, waitUi, other, template, hashTree);

  // Add a flight while this library is inactive, outside the watcher.
  await writeFile(join(root, 'Kestrel', 'day10.csv'), recording(template, 10, 1));
  const cachedFlights = await holdCommand(browser, 'trend_refresh', () => pick('Open library', root), async () => {
    await click('[data-nav=trends]');
    await waitUi('cached fleet available', () => !!document.querySelector('[data-trend-updates][data-cached=true]'));
    await click('[data-tab=active]');
    await waitUi('cached Kestrel before refresh', showing, kestrel);
    await click(kestrel + '[aria-expanded=false]');
    await click(member(trend));
    await waitUi('cached trend is read', showing, findingRow(trend) + '[data-read=true]');
    await waitUi('ten cached Kestrel flights', showing, chart + '[aria-valuemax="10"]');
    assert(await dom(showing, '.trend-inbox [data-status]'));
    assert(await dom(() =>
      document.querySelector('.trend-inbox [data-status]').innerText.includes('Cached') &&
      !!document.querySelector('[data-trend-updates][data-cached=true]:not([data-ready=true])') &&
      document.querySelector('.trend-inbox [data-customize]').disabled), 'Cached history is labelled and read-only');
    await screenshot('fleet-cached');
    return Number(await dom(s => document.querySelector(s).getAttribute('aria-valuemax'), chart));
  });
  await waitUi('reconciled fleet', showing, ready);
  await waitUi('new Kestrel flight', showing, chart + '[aria-valuemax="11"]');
  assert(await dom(showing, '.trend-inbox [data-customize]:enabled'));
  const addedReads = await checkReadCount(browser, 1);
  await pressKey('Escape', 27);
  if (await dom(showing, kestrel + '[aria-expanded=false]')) await click(kestrel);
  await waitUi('Kestrel open after reconciliation', showing, kestrel + '[aria-expanded=true]');
  return { midScan, cachedFlights, addedReads };
}

async function checkDriftAndExplanation(browser, { root, waitUi, hashTree }, template) {
  const { click, dom, select, pick, screenshot } = browser;
  // Keep these flights out of the cache and read-count checks. Seven seeds
  // give a 1.30 A median and 1.95 A trigger. Flights 11–13 hit it. Both
  // twelve-flight windows rise by 1.10 A, opening a separate Watch on #13.
  const library = join(root, '..', 'Drift Fleet');
  await mkdir(join(library, 'Kite'), { recursive: true });
  for (let day = 1; day <= 13; day++) {
    await writeFile(join(library, 'Kite', 'day' + day + '.csv'), recording(template, day, 1 + (day - 1) / 10));
  }
  const original = await hashTree(library);
  await click('[data-nav=library]');
  await pick('Open library', library);
  await waitUi('drift library ready', (path, s) =>
    document.querySelector('[data-library-path]')?.textContent === path && !!document.querySelector(s) &&
    !!document.querySelector('[data-aircraft-fold=Kite]'), library, ready);
  await click('[data-nav=trends]');
  await select('select[data-grouping]', 'flat');
  const kite = '.trend-row[data-aircraft=Kite]';
  await waitUi('Kite repeated change and drift in Unread', s =>
    !!document.querySelector('[data-tab=unread][aria-pressed=true]') && document.querySelectorAll(s).length === 2, kite);
  assert(await dom(oneUnread), 'The Watch finding does not increase the navigation badge');
  await click('[data-matrix]');
  await select(matrixSeverity, 'watch');
  // The same sensor has a higher-severity finding. Watch must still find
  // this aircraft and open the drift evidence, not the repeated change.
  const match = '[data-cell=servos][data-aircraft=Kite][data-state=investigate][data-match=watch]';
  await waitUi('Watch behind Investigate in the same group', showing, match);
  await screenshot('fleet-matrix-watch');
  await click(match);
  await waitUi('drift selected at the latest flight', selected, 13, 13);
  const fit = chart + ' path[data-trend-drift]';
  await waitUi('rising drift line over flights 2–13', s => {
    const path = document.querySelector(s);
    if (!path?.getClientRects().length || getComputedStyle(path).stroke === 'none') return false;
    const start = path.getPointAtLength(0);
    const end = path.getPointAtLength(path.getTotalLength());
    return Math.abs(start.x - 100 / 12) < 0.1 && Math.abs(end.x - 100) < 0.1 && start.y > end.y;
  }, fit);
  const label = await dom(() => document.querySelector('[data-trend-drift-label]').innerText);
  assert.match(label, /Drift fit.*\+0\.10* A/);
  await screenshot('fleet-drift');

  await click('[data-trend-explain]');
  await waitUi('explain pinned reading', s =>
    document.querySelector(s + '[data-kind=explain] [name=decision]')?.value === 'explainable', control);
  const reason = 'Elevator load test';
  await dom(enter, control + ' [name=reason]', reason);
  await waitUi('explanation preview', showing, apply);
  const preview = await dom(s => document.querySelector(s + ' [data-trend-preview]').innerText, control);
  assert.match(preview, /13 → 12/);
  assert.match(preview, /3 → 2/);
  await commitDrawer(browser, waitUi);
  await waitUi('explained flight still pinned', selected, 13, 13);
  assert(await dom(showing, chart + ' .te-dot.te-explained'));
  assert(await dom((s, note) => document.querySelector(s).getAttribute('aria-valuetext').includes(note), chart, reason),
    'The pinned chart reading announces the explanation');
  assert(!await dom(showing, fit), 'Twelve comparable flights cannot open drift');
  assert.equal(await dom(() => document.querySelectorAll('[data-trend-chart] .te-hit').length), 2);
  assert.deepEqual(await dom(s => [...document.querySelectorAll(s + ' .trend-badge')].map(b => b.dataset.state), kite),
    ['watch'], 'Only the two-hit Watch remains');
  await screenshot('fleet-explained');
  await click('[data-trend-readings]');
  const row = 'dialog[data-trend-flights][open] tr[aria-current=true][data-trend-hit=false]';
  await waitUi('explanation in flight list', (s, note) => {
    const status = document.querySelector(s)?.cells[3].innerText;
    return status?.includes('Explained') && status.includes(note);
  }, row, reason);
  assert.deepEqual(await dom(s => [...document.querySelector(s).cells].slice(1, 3).map(td => td.textContent), row),
    ['2.2 A', '2.6 A'], 'Explaining a reading preserves both sustained and raw values');
  assert(await dom(showing, row + ' [data-trend-inspect]:enabled'));
  await click('dialog[data-trend-flights][open] [data-trend-close]');
  await click('.trend-inbox [data-undo]');
  await waitUi('undo restored three hits and both findings', s =>
    document.querySelectorAll('[data-trend-chart] .te-hit').length === 3 &&
    !document.querySelector('[data-trend-chart] .te-explained') && document.querySelectorAll(s).length === 2, kite);
  assert(await dom(selected, 13, 13));
  assert.deepEqual(await hashTree(library), original, 'Explaining and undoing left the recordings unchanged');
  return { label, explainedFlight: 13, preview };
}

export async function verifyFleetRestart(browser, options, evidence) {
  const { root, waitUi, hashTree, flight } = options;
  const { click, dom } = browser;
  await waitUi('restored fleet', showing, ready);
  evidence.restartReads = await checkReadCount(browser, 0);
  await options.pressKey('Escape', 27);
  await click('[data-nav=trends]');
  await click('[data-matrix]');
  await waitUi('compact matrix restored after restart', s => document.querySelector(s)?.value === 'compact', matrixSize);
  assert.equal((await dom(cellMetrics, '[data-cell=servos][data-aircraft=Kestrel]')).font,
    evidence.inbox.matrix.compact.font);
  await click('[data-matrix-back]');
  const { trend, setup } = evidence.edits;
  const readFinding = findingRow(trend) + '[data-read=true]';
  await click(kestrel + '[aria-expanded=false]');
  await waitUi('setup remains unread after restart', showing, findingRow(setup) + '[data-read=false]');
  await click('[data-tab=active]');
  await click(kestrel + '[aria-expanded=false]');
  // Active initially shows the selected unread setup member of the incident.
  await click(member(trend));
  await waitUi('read status after restart', showing, readFinding);
  assert(!await dom(showing, '[data-trend-badge]'));
  await click(current);
  await waitUi('saved and in-app records still represent ten flights', () =>
    document.querySelector('[data-trend-chart]')?.getAttribute('aria-valuemax') === '10');
  await click('[data-trend-rule]');
  await waitUi('persisted sensor override', s => document.querySelector(s)?.valueAsNumber === 0.55, absolute);
  await click(cancel);
  await checkLockedBook(browser, options, readFinding);
  evidence.externalLogbookRecovered = true;
  const template = await readFile(flight, 'utf8');
  evidence.reopen = await checkCachedReopen(browser, options, template, trend);
  for (const day of [11, 12]) {
    await writeFile(join(root, 'Kestrel', 'day' + day + '.csv'), recording(template, day, 1));
  }
  await waitUi('three clean readings after three hits', showing, chart + '[aria-valuemax="13"]');
  await click('[data-tab=history]');
  await click(kestrel + '[aria-expanded=false]');
  await waitUi('recovered Kestrel finding', s => document.querySelector(s)?.textContent.includes('Recovered'), findingRow(trend));
  assert(!await dom(showing, '[data-trend-badge]'), 'Recovery does not add to unread active findings');
  await browser.screenshot('fleet-recovered');
  await click('[data-tab=active]');
  await checkScrolling(browser, options, template);
  evidence.drift = await checkDriftAndExplanation(browser, options, template);
  assert.deepEqual(await hashTree(books), evidence.saved, 'recovery left the saved book unchanged');
}
