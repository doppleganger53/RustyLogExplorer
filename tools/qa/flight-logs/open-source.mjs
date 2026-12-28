import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

async function writeDebriefRecording(path, intervals, marker, gps) {
  await mkdir(dirname(path), { recursive: true });
  const header = 'Date,Time,Current(A),Rx VFR(%),Rudder,Elevator,Aileron,Throttle,Synthetic marker';
  const rows = [header + (gps ? ',GPS speed(mph),GPS Alt(m),GPS Lat,GPS Lon' : '')];
  const length = gps ? 661 : 350;
  for (let second = 0; second < length; second++) {
    const minute = String(Math.floor(second / 60)).padStart(2, '0');
    const clock = String(second % 60).padStart(2, '0');
    const active = intervals.some(([start, end]) => second >= start && second <= end);
    const phase = second % 20;
    const [start, end] = intervals[0];
    const progress = (second - start) / (end - start);
    const flightLink = gps ? (second === 464 ? 53 : 80 + second % 21) : 100 - 70 * Math.min(progress, 1 - progress);
    const groundLink = gps ? (second === 260 ? 3 : 4) : 0;
    const values = ['2026-07-20', '09:' + minute + ':' + clock,
      active ? 10 + phase : 0, active ? flightLink : groundLink, active ? -500 + phase * 50 : 0,
      active ? 400 - phase * 45 : 0, active ? -450 + phase * 48 : 0, active ? 200 : -1024, marker];
    if (gps) values.push(active ? 35 : 0, active ? 50 + phase * 2 : 0,
      0.125 + second / 100000, -140.25 + second / 100000);
    rows.push(values.join(','));
  }
  await writeFile(path, rows.join('\n') + '\n');
}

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
  const duplicates = ['Twin/First card/flight-recording.csv', 'Twin/Second card/flight-recording.csv'];
  for (const [index, relative] of duplicates.entries()) {
    await writeDebriefRecording(join(library, relative), [[30, 270]], 111 * (index + 1), false);
  }
  await writeDebriefRecording(join(library, 'Debrief', 'Debrief-2026-07-20.csv'), [[60, 220], [360, 520]], 333, true);
  await writeFile(join(logbooks, 'debrief-flight-log.md'), [
    '# Debrief Flight Log',
    '',
    '| Flight number | Date/time | Flight duration | Notes |',
    '|---:|---|---:|---|',
    '| 1 | 2026-07-20 09:01:00 | 00:02:40 | First synthetic flight |',
    '| 2 | 2026-07-20 09:06:00 | 00:02:40 | Second synthetic flight |',
    '',
  ].join('\n'));
  return { library, logbooks, baseline, source, duplicates };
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

export async function verifyOpenSource({ browser, waitUi, directory, chooseOutput }) {
  const { library, logbooks, baseline, source, duplicates } = await createFixture(directory);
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
  await chooseOutput(logbooks);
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
  const origins = await verifyFlightOrigins(browser, waitUi, duplicates);
  const activeRecording = await verifyActiveRecording(browser, waitUi, directory);
  return { source: basename(source), range, channels, start, next, origins, activeRecording };
}

async function verifyActiveRecording(browser, waitUi, directory) {
  const root = await mkdtemp(join(directory, 'active-recording-'));
  const file = 'flight-2026-01-01.csv';
  const alpha = join(root, 'Alpha', 'Trainer', file);
  const bravo = join(root, 'Bravo', 'Glider', file);
  await writeDebriefRecording(alpha, [[60, 220]], 111, true);
  await writeDebriefRecording(bravo, [[360, 520]], 222, true);
  async function browse(library) {
    await browser.click('[data-nav="library"]');
    await browser.pick('Open library', join(root, library));
    await waitUi('browsing ' + library, name => !document.querySelector('[data-library-refresh]').disabled &&
      document.querySelector('[data-library-path]').textContent.endsWith(name), library);
  }
  async function checkSource(folder) {
    for (const [view, selector] of [['telemetry', '[data-telemetry]'], ['flight-map', '[data-flight-map]']]) {
      await browser.click(`[data-nav="${view}"]`);
      await waitUi(view + ' active recording ' + folder, (selector, folder, file) => {
        const page = document.querySelector(selector);
        const title = page?.querySelector('.recording-title :is(h1,h2)');
        const source = page?.querySelector('[data-recording-folder]');
        return title?.getClientRects().length && title.textContent === file &&
          source?.getClientRects().length && source.textContent === folder && title.title === source.title &&
          source.title.replaceAll('\\', '/').endsWith('/' + folder.replace(' / ', '/') + '/' + file);
      }, selector, folder, file);
      assert(await browser.dom(selector => {
        const page = document.querySelector(selector);
        const button = page.querySelector('[data-recording-folder]');
        const path = page.querySelector('[data-recording-path]');
        button.click();
        const visible = path.matches(':popover-open') && path.textContent === button.title;
        button.click();
        const warning = page.querySelector('[data-map-outside]');
        return visible && document.querySelector('[data-flight-origin]').hidden && (!warning || warning.hidden);
      }, selector), 'Full path is available on demand without a flight origin');
    }
  }
  await browse('Alpha');
  await browser.pick('Open log', alpha);
  await checkSource('Alpha / Trainer');
  await browse('Bravo');
  await checkSource('Alpha / Trainer');
  await browser.pick('Open log', bravo);
  await checkSource('Bravo / Glider');
  return { file, afterBrowsing: 'Alpha / Trainer', afterOpening: 'Bravo / Glider' };
}

async function verifyFlightOrigins(browser, waitUi, duplicates) {
  const reviewRows = () => [...document.querySelectorAll('[data-review-candidates] tbody tr')].map(row => ({
    path: row.querySelector('[data-review-source-path]').textContent.replaceAll('\\', '/'),
    decision: row.querySelector('select').value,
    label: row.querySelector('select').getAttribute('aria-label').replaceAll('\\', '/'),
    inspect: row.querySelector('button').getAttribute('aria-label').replaceAll('\\', '/'),
  }));
  const elapsed = (expected, file, zoomed = true) => waitUi(expected + ' in ' + file, (expected, file, zoomed) => {
    const range = document.querySelector('[data-range]');
    return document.querySelector('[data-nav="telemetry"]')?.getAttribute('aria-current') === 'page' &&
      document.querySelector('[data-file-title]')?.textContent === file &&
      !document.querySelector('[data-chart-action="reset"]').disabled &&
      range?.getClientRects().length && range.textContent === expected &&
      range.classList.contains('is-zoomed') === zoomed;
  }, expected, file, zoomed);
  const debriefFile = 'Debrief-2026-07-20.csv';
  const flight2Range = '06:00 – 08:40 elapsed';
  await browser.click('[data-flight-origin-return]');
  await waitUi('returned to Compat source row', () =>
    document.activeElement?.getAttribute('aria-label') === 'Open source for flight 1');
  await browser.click('[data-select-none]');
  assert(await browser.dom(() => {
    const twin = [...document.querySelectorAll('[data-log-aircraft] label')].find(label => label.textContent === 'Twin');
    twin?.querySelector('input').click();
    return !!twin;
  }));
  await browser.click('[data-review-flights]');
  await waitUi('two duplicate-basename candidates', () => !document.querySelector('[data-log-workspace]').disabled &&
    document.querySelectorAll('[data-review-candidates] tbody tr').length === 2);
  const before = await browser.dom(reviewRows);
  assert.deepEqual(before.map(row => row.path).sort(), duplicates);
  assert(before.every(row => row.decision === 'pending' && row.label.includes(row.path) && row.inspect.includes(row.path)));
  const viewport = await browser.dom(() => ({
    width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio, mobile: false,
  }));
  await browser.cdp('Emulation.setDeviceMetricsOverride', { width: 800, height: 700, deviceScaleFactor: 1, mobile: false });
  const narrowReview = await waitUi('candidate layout at 800px', () => {
    if (innerWidth !== 800) return null;
    const review = document.querySelector('[data-review-candidates]');
    const { left } = review.getBoundingClientRect();
    const right = left + review.clientWidth;
    const contained = bounds => bounds.left >= left && bounds.right <= right;
    return {
      scrollWidth: review.scrollWidth,
      clientWidth: review.clientWidth,
      rows: [...review.querySelectorAll('tbody tr')].map(row => {
        const path = document.createRange();
        path.selectNodeContents(row.querySelector('[data-review-source-path]'));
        const lines = [...path.getClientRects()];
        const inspect = row.querySelector('[data-review-open-source]').getBoundingClientRect();
        return { lines: lines.length, pathContained: lines.every(contained), inspectContained: contained(inspect) };
      }),
    };
  });
  assert.equal(narrowReview.scrollWidth, narrowReview.clientWidth);
  assert(narrowReview.rows.every(row => row.lines > 0 && row.lines <= 2 && row.pathContained && row.inspectContained));
  await browser.screenshot('flight-review-narrow-source-paths');
  await browser.cdp('Emulation.setDeviceMetricsOverride', viewport);
  await browser.click('[data-pending-only]');
  await browser.select('[data-review-candidates] tbody tr:first-child select', 'Accept');
  await waitUi('one accepted and one pending candidate', () =>
    !document.querySelector('[data-log-workspace]').disabled &&
    [...document.querySelectorAll('[data-review-candidates] select')].some(select => select.value === 'accept'));
  const previousDecisions = await browser.dom(reviewRows);
  const pending = previousDecisions.find(row => row.decision === 'pending');
  assert(pending);
  assert(await browser.dom(path => {
    const row = [...document.querySelectorAll('[data-review-candidates] tbody tr')]
      .find(row => row.querySelector('[data-review-source-path]').textContent.replaceAll('\\', '/') === path);
    row?.querySelector('button').click();
    return !!row;
  }, pending.path));
  await elapsed('00:30 – 04:30 elapsed', 'flight-recording.csv');
  assert(await browser.dom(() => {
    const marker = document.querySelector('[data-channel-list] input[aria-label="Show Synthetic marker"]');
    if (marker && !marker.checked) marker.click();
    return !!marker;
  }));
  await browser.click('[data-next]');
  const value = pending.path === duplicates[0] ? '111' : '222';
  await waitUi('source-specific sample marker', value =>
    [...document.querySelectorAll('[data-inspector-values] .sample-value')].some(item =>
      item.querySelector('dt').textContent === 'Synthetic marker' && item.querySelector('dd').textContent === value), value);
  await browser.screenshot('flight-review-candidate-source');
  await browser.button('Back to review');
  const focused = await waitUi('return to inspected candidate', () => {
    const active = document.activeElement;
    const row = active.closest('[data-review-candidates] tbody tr');
    return active.hasAttribute('data-review-open-source') && row?.querySelector('[data-review-source-path]').textContent.replaceAll('\\', '/');
  });
  assert.equal(focused, pending.path);
  assert.deepEqual(await browser.dom(reviewRows), previousDecisions);

  await browser.select('[data-logbook-select]', 'Debrief');
  await browser.button('Open source for flight 2', '[data-logbook-table] button');
  await elapsed(flight2Range, debriefFile);
  const expectOrigin = async () => assert.deepEqual(await browser.dom(() => {
    const bar = document.querySelector('[data-flight-origin]');
    return [bar.hidden, bar.querySelector('[data-flight-origin-aircraft]').textContent,
      bar.querySelector('[data-flight-origin-label]').textContent,
      bar.querySelector('[data-flight-origin-interval]').textContent];
  }), [false, 'Debrief', 'Flight 2', '06:00–08:40 elapsed']);
  await expectOrigin();
  assert.deepEqual(await browser.dom(() => {
    const scope = document.querySelector('[data-extrema-scope]');
    return [scope.value, scope.selectedOptions[0].textContent];
  }), ['flight', 'Flight 2']);
  async function inspectMinimum(text, row, value) {
    await waitUi('Rx VFR ' + text, text => {
      const header = [...document.querySelectorAll('[data-tracks] .track-header')].find(header =>
        header.querySelector('h3').textContent === 'Rx VFR');
      const button = header?.querySelector('[data-extreme="min"]');
      if (!button?.getClientRects().length || button.disabled || button.textContent !== text) return false;
      button.click();
      return true;
    }, text);
    await waitUi('VFR minimum at source row ' + row, (row, value) =>
      document.querySelector('[data-inspector-row]').textContent === 'Source row ' + row &&
      [...document.querySelectorAll('[data-inspector-values] .sample-value')].some(item =>
        item.querySelector('dt').textContent === 'Rx VFR' && item.querySelector('dd').textContent === value), row, value);
  }
  await inspectMinimum('Min 53', 464, '53 %');
  await elapsed(flight2Range, debriefFile);
  await browser.select('[data-extrema-scope]', 'Whole recording');
  await inspectMinimum('Min 3 · pan', 260, '3 %');
  await elapsed('03:00 – 05:40 elapsed', debriefFile);
  await expectOrigin();
  await browser.click('[data-nav="flight-map"]');
  const mapRange = (min, max) => waitUi('Flight Map range ' + min + '–' + max, (min, max) => {
    const map = document.querySelector('[data-flight-map]');
    return document.querySelector('[data-nav="flight-map"]')?.getAttribute('aria-current') === 'page' &&
      map?.getClientRects().length && map.dataset.rangeMin === String(min) && map.dataset.rangeMax === String(max);
  }, min, max);
  await mapRange(180, 340);
  await expectOrigin();
  const replay = () => browser.dom(() => ({
    interval: document.querySelector('[data-map-interval]').textContent,
    cursor: document.querySelector('[data-map-elapsed]').value,
    duration: document.querySelector('[data-map-duration]').value,
    warning: document.querySelector('[data-map-outside]:not([hidden])')?.textContent ?? '',
    outside: !!document.querySelector('[data-map-outside]').getClientRects().length,
  }));
  const ground = await replay();
  assert.deepEqual(ground, { interval: '03:00–05:40 elapsed', cursor: '04:20', duration: '02:40',
    warning: 'Cursor outside Flight 2', outside: true });
  await browser.screenshot('flight-map-outside-flight');
  await browser.button('Restore Flight 2 interval');
  await mapRange(360, 520);
  const restored = await replay();
  assert.equal(restored.interval, '06:00–08:40 elapsed');
  assert.equal(restored.duration, ground.duration);
  assert.equal(restored.warning, '');
  assert.equal(restored.outside, false);
  assert(await browser.dom(() => {
    const cursor = Number(document.querySelector('[data-map-elapsed]').dataset.seconds);
    return cursor >= 360 && cursor <= 520;
  }));
  await browser.screenshot('flight-map-maintained-flight-origin');
  await browser.click('[data-nav="telemetry"]');
  await elapsed(flight2Range, debriefFile);
  await browser.button('Reset view');
  await elapsed('00:00 – 11:00 elapsed', debriefFile, false);
  await browser.click('[data-nav="flight-map"]');
  await mapRange(0, 660);
  for (const [second, outside] of [[260, true], [360, false], [520, false], [521, true], [464, false]]) {
    await browser.dom(second => {
      const slider = document.querySelector('[data-map-time]');
      slider.valueAsNumber = second;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, second);
    assert.equal((await replay()).outside, outside, 'Flight 2 membership at ' + second + ' seconds');
  }
  await browser.click('[data-nav="telemetry"]');
  await browser.button('Restore Flight 2 interval');
  await elapsed(flight2Range, debriefFile);
  await browser.click('[data-nav="flight-map"]');
  await mapRange(360, 520);
  await browser.button('Back to logbook');
  const returnedRow = await waitUi('return to maintained flight 2 row', () => {
    const active = document.activeElement;
    const row = active.closest('[data-logbook-table] tbody tr');
    return active.getAttribute('aria-label') === 'Open source for flight 2' && row?.cells[3].textContent;
  });
  assert.equal(returnedRow, 'Second synthetic flight');
  return { narrowReview, inspected: pending.path, sample: value, decisions: previousDecisions, returnedReview: focused,
    flight: 2, flightMinimum: { row: 464, value: 53 }, recordingMinimum: { row: 260, value: 3 },
    ground, restored, restoredSeconds: [360, 520], fullRecordingSeconds: [0, 660], returnedRow };
}
