import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

async function createFixture(directory) {
  const root = await mkdtemp(join(directory, 'source-compatibility-'));
  const library = join(root, 'Synthetic source library');
  const aircraft = join(library, 'Compat');
  const logbooks = join(library, 'flight-logs');
  await mkdir(aircraft, { recursive: true });
  await mkdir(logbooks);

  const baseline = join(root, 'selection-baseline.csv');
  await writeFile(baseline, 'Time,RSSI,RSSI,RSSI.1\n0,81,51,21\n1,80,50,20\n');
  const source = join(aircraft, 'Compat-2026-07-19.log');
  const header = '\uFEFFDate;Time;Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);GPS speed(mph);GPS alt(m);RSSI;RSSI;RSSI.1;Temp';
  const rows = [];
  for (let row = 0; row < 260; row += 1) {
    const active = row >= 60 && row <= 180;
    const minute = String(Math.floor(row / 60)).padStart(2, '0');
    const second = String(row % 60).padStart(2, '0');
    // The flight falls entirely in a block of combined timestamps. The
    // surrounding recording uses compact split dates and times instead.
    const stamp = row === 0 || active
      ? ['', '', '2026-07-19T09:' + minute + ':' + second + '.250+05:30']
      : ['20260719', '09' + minute + second + ',250+0530', ''];
    const phase = row % 20;
    rows.push([...stamp,
      active ? -500 + phase * 50 : 0,
      active ? 400 - phase * 45 : 0,
      active ? -450 + phase * 48 : 0,
      active ? 200 : -1024,
      active ? 80 + phase : 0,
      active ? 35 : 0,
      active ? 50 + phase * 2 : 0,
      81, row === 61 ? '' : 51, 21, 10,
    ].join(';'));
  }
  await writeFile(source, Buffer.concat([
    Buffer.from(header), Buffer.from([0xe9]), Buffer.from('(V)\r\n' + rows.join('\r\n') + '\r\n'),
  ]));
  await writeFile(join(logbooks, 'compat-flight-log.md'), [
    '# Compat Flight Log',
    '',
    '| Flight number | Date/time | Flight duration | Notes |',
    '|---:|---|---:|---|',
    '| 1 | 2026-07-19 09:01:00 | 00:02:00 | Synthetic source |',
    '',
  ].join('\n'));
  return { library, logbooks, baseline, source };
}

function selections() {
  const inputs = [...document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]')];
  return {
    available: inputs.map((input) => input.getAttribute('aria-label').slice(5)),
    selected: inputs.filter((input) => input.checked).map((input) => input.getAttribute('aria-label').slice(5)),
  };
}

async function readSample(waitUi, row, timestamp) {
  return waitUi('inspect source row ' + row, (row, timestamp) => {
    const displayedRow = document.querySelector('[data-inspector-row]').textContent;
    const time = document.querySelector('[data-inspector-time]').textContent;
    if (displayedRow !== 'Source row ' + row || time !== timestamp) return null;
    return {
      sourceRow: row,
      timestamp: time,
      channels: Object.fromEntries([...document.querySelectorAll('[data-inspector-values] .sample-value')]
        .map((item) => [item.querySelector('dt').textContent, item.querySelector('dd').textContent])),
    };
  }, row, timestamp);
}

export async function verifyOpenSource({ browser, waitUi, directory }) {
  const { library, logbooks, baseline, source } = await createFixture(directory);
  const labels = ['RSSI.2', 'RSSI.1'];
  await browser.click('[data-nav="telemetry"]');
  await browser.pick('Open log', baseline);
  await waitUi('baseline duplicate columns', (file) =>
    document.querySelector('[data-file-title]').textContent === file &&
    document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]').length === 3,
  basename(baseline));
  await browser.dom((wanted) => {
    for (const input of document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]')) {
      if (input.checked !== wanted.includes(input.getAttribute('aria-label').slice(5))) input.click();
    }
  }, labels);
  assert.deepEqual((await browser.dom(selections)).selected, labels);

  await browser.click('[data-nav="library"]');
  await browser.pick('Open library', library);
  await waitUi('source compatibility library', (name) =>
    !document.querySelector('[data-library-refresh]').disabled &&
    document.querySelector('[data-library-path]').textContent.endsWith(name), basename(library));
  await browser.click('[data-nav="flight-logs"]');
  try {
    await browser.pick('Choose output folder…', logbooks);
  } catch (error) {
    if (!error.stderr?.includes('exact fixture directory in the native address field')) throw error;
    await waitUi('output dialog cancellation', () => !document.querySelector('[data-log-workspace]').disabled);
    await browser.pick('Choose output folder…', logbooks);
  }
  await waitUi('compatibility logbook catalog', () => [...document.querySelector('[data-logbook-select]').options]
    .some((option) => option.text === 'Compat'));
  await browser.select('[data-logbook-select]', 'Compat');
  await browser.button('Open source for flight 1', '[data-logbook-table] button');
  await waitUi('reopened source and elapsed chart', (file) => {
    const range = document.querySelector('[data-range]');
    return document.querySelector('[data-nav="telemetry"]').getAttribute('aria-current') === 'page' &&
      document.querySelector('[data-file-title]').textContent === file &&
      range.classList.contains('is-zoomed') &&
      document.querySelector('[data-file-axis]').textContent === 'Elapsed time';
  }, basename(source));
  const channels = await browser.dom(selections);
  assert.deepEqual(channels.selected, labels);
  assert.deepEqual(channels.available.filter((label) => label.startsWith('RSSI')), ['RSSI', ...labels]);
  assert(channels.available.includes('Temp� (V)'), 'Malformed UTF-8 leaves a readable channel');
  assert.equal(await browser.dom(() => document.querySelector('[data-file-samples]').textContent), '260');

  if (!await browser.dom(() => document.querySelector('[data-axis-ranges]').open)) {
    await browser.click('[data-axis-ranges] summary');
  }
  const range = await waitUi('source interval on the displayed elapsed axis', () =>
    document.querySelector('[data-axis-range-items] [aria-label^="Elapsed time (s):"]')?.getAttribute('aria-label'));
  assert.equal(range, 'Elapsed time (s): 60 to 180');
  await browser.click('[data-axis-ranges] summary');

  const position = await waitUi('left edge of the reopened flight plot', () => {
    const rect = document.querySelector('[data-tracks] .u-over')?.getBoundingClientRect();
    return rect?.width && rect.height ? { x: rect.left + 1, y: rect.top + rect.height / 2 } : null;
  });
  await browser.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...position });
  const start = await readSample(waitUi, 60, '2026-07-19T09:01:00.250+05:30 · 60 s elapsed');
  assert.deepEqual(start.channels, { 'RSSI.2': '51', 'RSSI.1': '21' });
  await browser.click('[data-next]');
  const next = await readSample(waitUi, 61, '2026-07-19T09:01:01.250+05:30 · 61 s elapsed');
  assert.deepEqual(next.channels, { 'RSSI.2': 'Missing', 'RSSI.1': '21' });
  await browser.screenshot('flight-logs-open-source-compatible');
  return { source: basename(source), range, channels, start, next };
}
