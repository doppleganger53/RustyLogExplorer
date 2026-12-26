import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

// Preserve the frozen comparison fixture. Add a sensor absent on the first
// flight and give it a larger ground reading than either airborne peak.
async function createHistoryFixture(directory, flight, uncertain) {
  const library = join(directory, 'History Library');
  const logbooks = join(library, 'flight-logs');
  await mkdir(logbooks, { recursive: true });
  const template = await readFile(flight, 'utf8');
  for (const [name, day] of [['Kite', 21], ['Kite', 22], ['Kite', 23], ['Moth', 24], ['Swift', 25]]) {
    const date = '2026-07-' + day;
    let input = (name === 'Moth' ? await readFile(uncertain, 'utf8') : template)
      .replaceAll(/2026-07-\d\d/g, date);
    if (day === 22 || day === 23) {
      // A 90 s and a 120 s flight peak at the same progress but different rows.
      const end = day === 22 ? 150 : 180;
      const lines = input.trimEnd().split(/\r?\n/);
      const ground = lines[1].split(',').slice(2);
      input = lines.map((line, index) => {
        const second = index - 1;
        if (second > end) line = [...line.split(',').slice(0, 2), ...ground].join(',');
        const value = second < 60 || second > end ? 999 : second === (60 + end) / 2 ? day + 50 : 10;
        return line + ',' + (index ? value : 'Probe(A)');
      }).join('\r\n') + '\r\n';
    }
    if (name === 'Kite') {
      const controls = ['Pot1', 'Pot2', 'Pot3', 'Slider left', 'Slider right', 'SA', 'SB', 'LS1'];
      if (day !== 21) controls.push(...Array.from({ length: 64 }, (_, i) => 'CH' + (i + 1)));
      input = input.trimEnd().split(/\r?\n/).map((line, index) => {
        const fields = line.split(',');
        const sticks = fields.splice(4, 4);
        return [...fields, ...sticks, ...controls.map(label => index ? 1 : label)].join(',');
      }).join('\r\n') + '\r\n';
    }
    await mkdir(join(library, name), { recursive: true });
    await writeFile(join(library, name, name + '-' + date + '.csv'), input);
  }
  return { library, logbooks };
}

export async function verifyHistory({
  browser, waitUi, chooseOutput, hashTree, compactMetrics, desktopMetrics, directory, flight, uncertain,
  exportCsv, openDialog, closeDialog, staged,
}) {
  const { library, logbooks } = await createHistoryFixture(directory, flight, uncertain);
  const original = await hashTree(library);
  await browser.click('[data-nav="library"]');
  await browser.pick('Open library', library);
  await waitUi('history library scan', (name) => !document.querySelector('[data-library-refresh]').disabled &&
    document.querySelector('[data-library-path]').textContent.endsWith(name), basename(library));
  await browser.click('[data-nav="flight-logs"]');
  await chooseOutput(logbooks);
  await browser.click('[data-history-home]');
  await browser.click('[data-history-aircraft="Kite"]');
  await waitUi('unlogged Kite preview', () => document.querySelector('[data-history-preview]')?.checked &&
    document.querySelectorAll('[data-history-row][data-history-state="In app"]').length === 3);
  await browser.click('[data-history-preview]');
  assert.equal(await browser.dom(() => document.querySelectorAll('[data-history-row]').length), 0);

  async function refresh() {
    await browser.click('[data-history-refresh]');
    await waitUi('all three aircraft in refresh preview', () =>
      document.querySelector('[data-refresh-panel]')?.getClientRects().length &&
      document.querySelectorAll('[data-refresh-check]').length === 3);
  }
  async function selectOnly(name) {
    for (const aircraft of ['Kite', 'Moth', 'Swift']) {
      const selector = '[data-refresh-check="' + aircraft + '"]';
      if (await browser.dom(s => document.querySelector(s).checked, selector) !== (name === aircraft)) {
        await browser.click(selector);
      }
    }
  }
  // Capture the synchronous response even when the tiny catalog finishes
  // before WebDriver can make another round trip.
  await browser.dom(() => {
    document.addEventListener('click', () => {
      const bar = document.querySelector('[data-review-progress]');
      const elapsed = document.querySelector('[data-log-elapsed]');
      if (bar.getClientRects().length && !bar.hasAttribute('value') && elapsed.getClientRects().length) {
        bar.dataset.discovery = document.querySelector('[data-log-status]').textContent;
      }
    }, { once: true });
  });
  await refresh();
  const discovery = await browser.dom(() => {
    const bar = document.querySelector('[data-review-progress]');
    return bar.hidden && document.querySelector('[data-log-elapsed]').hidden && bar.dataset.discovery;
  });
  assert.match(discovery, /Finding aircraft/);
  await browser.click('[data-refresh-aircraft="Moth"]');
  await waitUi('pending Moth decision', () => [...document.querySelectorAll('[data-review-candidates] tbody tr')]
    .some(row => row.textContent.includes('Moth') && row.querySelector('select')?.value === 'pending'));
  await selectOnly('Moth');
  assert(await browser.dom(() => document.querySelector('[data-refresh-save]').disabled));
  await selectOnly('Kite');
  await browser.screenshot('flight-history-refresh');
  assert.deepEqual(await hashTree(library), original, 'Preview preserved all sources and wrote no books');
  const changed = join(library, 'Kite', 'Kite-2026-07-21.csv');
  const originalBytes = await readFile(changed);
  await writeFile(changed, Buffer.concat([originalBytes, Buffer.from('\r\n')]));
  await browser.click('[data-refresh-save]');
  await waitUi('stale selected append refreshed for explicit approval', () =>
    document.querySelector('[data-log-status]').textContent.includes('Check the updated preview') &&
    !document.querySelector('[data-refresh-save]').matches(':disabled'));
  assert.deepEqual(await browser.dom(() => [...document.querySelectorAll('[data-refresh-check]:checked')]
    .map(box => box.dataset.refreshCheck)), ['Kite'], 'Retry does not enable unchecked books');
  assert.deepEqual(await hashTree(logbooks), {}, 'A stale save cannot write the reviewed books');
  await browser.click('[data-history-home]');
  await writeFile(changed, originalBytes);
  await refresh();
  await selectOnly('Kite');
  await browser.click('[data-refresh-save]');
  await browser.click('[data-history-aircraft="Kite"]');
  const book = join(logbooks, 'Kite-flight-log.md');
  const saved = await readFile(book, 'utf8');
  await waitUi('Kite rows became Saved without duplicates', () =>
    document.querySelectorAll('[data-history-row]').length === 3 &&
    document.querySelectorAll('[data-history-row][data-history-state="Saved"]').length === 3);
  assert.deepEqual([...saved.matchAll(/\| (2026-07-\d\d) /g)].map(match => match[1]),
    ['2026-07-21', '2026-07-22', '2026-07-23']);
  assert.deepEqual(Object.keys(await hashTree(logbooks)), ['Kite-flight-log.md'],
    'Pending Moth and unchecked ready Swift stayed unwritten');

  const sensor = await waitUi('Probe discovered outside the maintained columns', () =>
    [...document.querySelectorAll('[data-history-sensor] option')].find(option => option.text.includes('Probe'))?.text);
  assert(!saved.includes('Probe'));
  const inputPattern = /\b(?:Rudder|Elevator|Throttle|Aileron|Pot\d+|Slider|SA|SB|LS\d+|CH\d+)\b/i;
  assert.doesNotMatch(await browser.dom(() => document.querySelector('[data-history-sensor]').textContent), inputPattern);
  await browser.select('[data-history-sensor]', sensor);
  await browser.click('[data-history-stat="max"]');
  const coverage = await waitUi('two flights with readings', () => {
    const text = document.querySelector('[data-history-coverage]')?.textContent;
    return text?.includes('2 of 3') && text;
  });
  const rows = await browser.dom(() => [...document.querySelectorAll('[data-history-row]')].map(row =>
    row.querySelector('[data-history-sample="max"]')?.textContent ?? null));
  assert.deepEqual(rows, ['73', '72', null]);
  await browser.cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  await browser.screenshot('flight-history-compact');
  await browser.click('[data-history-row] [data-history-sample="max"]');
  const cursor = row => waitUi('selected source row ' + row, expected =>
    document.querySelector('[data-inspector] [data-inspector-row]')?.dataset.inspectorRow === String(expected), row);
  await cursor(120);
  assert.doesNotMatch(await browser.dom(() => document.querySelector('[data-inspector-sensor]').textContent), inputPattern);
  await browser.click('[data-inspector-step="1"]');
  await cursor(121);
  await browser.screenshot('flight-history-sample');
  await browser.cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  await browser.dom(() => {
    for (const [selector, text] of [['[data-inspector-notes]', 'Check trim'], ['[data-inspector-event]', 'New prop']]) {
      const input = document.querySelector(selector);
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await browser.click('[data-inspector-save]');
  await waitUi('inspector saved both annotations', () => !document.querySelector('[data-inspector]')?.getClientRects().length &&
    [...document.querySelectorAll('[data-history-row]')].some(row =>
      row.textContent.includes('Check trim') && row.textContent.includes('New prop')));
  const edited = await readFile(book, 'utf8');
  assert.match(edited, /2026-07-23.*Check trim/);
  assert(!edited.includes('New prop'), 'Local event marker stayed outside Markdown');

  await browser.click('[data-history-row] [data-history-pair]');
  await browser.click('[data-history-row] [data-history-pair]:not(:checked)');
  await browser.click('[data-history-compare]');
  await waitUi('paired flight traces', () => document.querySelectorAll('[data-inspector] [data-inspector-row]').length === 2);
  await browser.click('[data-inspector-jump="max"]');
  const paired = await browser.dom(() => [...document.querySelectorAll('[data-inspector] [data-inspector-row]')]
    .map(row => Number(row.dataset.inspectorRow)).sort((a, b) => a - b));
  assert.deepEqual(paired, [105, 120], 'Both traces point to the midpoint of their own flight');
  await browser.screenshot('flight-history-comparison');
  await browser.click('[data-inspector-close]');
  await browser.click('[data-history-tab="Trends"]');
  await browser.click('[data-history-pivot="2026-07-23"]');
  const periods = await waitUi('period comparison', () => document.querySelector('[data-history-periods]')?.innerText);
  assert.match(periods, /Before.*72 A.*On and after.*73 A/s);
  await browser.screenshot('flight-history-trends');
  await browser.click('[data-history-tab="Statistics"]');
  const statistics = await waitUi('recorded sensor statistics', () =>
    [...document.querySelectorAll('[data-history-statistics] tbody tr')].find(row => row.textContent.includes('Probe'))?.innerText);
  assert.match(statistics, /2\/3.*10 A.*73 A/s);
  await browser.screenshot('flight-history-statistics');
  await browser.click('[data-history-tab="History"]');
  assert.equal(await browser.dom(() => document.querySelector('[data-history-sensor]').selectedOptions[0].text), sensor);
  await browser.click('[data-history-favorite]');
  await browser.select('[data-history-op]', 'gt');
  await browser.dom(() => {
    const threshold = document.querySelector('[data-history-threshold]');
    threshold.value = '72';
    threshold.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitUi('threshold filters out missing and equal readings', () =>
    document.querySelectorAll('[data-history-row]').length === 1 &&
    document.querySelector('[data-history-row]').textContent.includes('Check trim'));
  await browser.click('[data-history-export]');
  const csv = await exportCsv(join(logbooks, 'Kite-flight-log history.csv'), 'flight-history.csv',
    'Export filtered flight history', '[data-history-notice]');
  assert.equal(csv.rows.length, 2, 'Only the matching flight and header were exported');
  const record = Object.fromEntries(csv.rows[0].map((key, i) => [key, csv.rows[1][i]]));
  assert.equal(record.Aircraft, 'Kite');
  assert.equal(record.Max, '73');
  assert.equal(record.Unit, 'A');
  assert.equal(record.Notes, 'Check trim');
  assert.equal(record.Event, 'New prop');

  const beforeRepeat = await hashTree(library);
  await refresh();
  await selectOnly('Kite');
  assert(await browser.dom(() => document.querySelector('[data-refresh-save]').disabled),
    'Already appended Kite flights cannot be saved again');
  await selectOnly('Swift');
  assert(await browser.dom(() => !document.querySelector('[data-refresh-save]').disabled),
    'Unchecked Swift still has a ready flight');
  await browser.click('[data-history-home]');
  await waitUi('favorite restored after refresh', () =>
    document.querySelector('[data-history-favorite]')?.getAttribute('aria-pressed') === 'true' &&
    document.querySelector('[data-history-sensor]').selectedOptions[0].text.includes('Probe'));
  assert.deepEqual(await hashTree(library), beforeRepeat);
  const { 'flight-logs/Kite-flight-log.md': noteHash, ...sources } = beforeRepeat;
  assert.deepEqual(sources, original, 'Only the selected book changed');

  // Copy in a new sensor after the library scan. Refresh must discover it
  // and require separate approval before changing the existing book schema.
  await writeFile(join(library, 'Kite', 'Kite-2026-07-26.csv'),
    (await readFile(staged, 'utf8')).replaceAll('2026-07-18', '2026-07-26'));
  const beforeRebuild = await hashTree(library);
  await refresh();
  await selectOnly('Kite');
  assert(await browser.dom(() => document.querySelector('[data-refresh-save]').disabled));
  await browser.click('[data-refresh-rebuild]');
  await openDialog('[data-approve-rebuild]', 'Review flight-log rebuild', 'Approve and rebuild');
  const schema = await browser.dom(() => document.querySelector('[data-logbook-dialog-body]').innerText);
  assert.match(schema, /Maximum ELE L curr\(A\)/);
  await browser.screenshot('flight-history-schema-review');
  await closeDialog('[data-logbook-dialog-cancel]');
  assert.deepEqual(await hashTree(library), beforeRebuild, 'Cancelling the rebuild preserved the annotated book and recordings');
  return { discovery, sensor, coverage, rows, paired, periods, statistics, noteHash, record, schema };
}
