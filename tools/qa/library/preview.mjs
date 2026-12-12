import assert from 'node:assert/strict';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const trainer = 'Trainer-2026-07-20.csv';
const second = 'Beacon-2026-07-20.csv';
const older = 'Trainer-2026-03-01.csv';
const generic = 'Bench.csv';
const voice = 'Prompts.csv';

async function fixtures(root) {
  const write = async (model, name, text) => {
    await mkdir(join(root, model), { recursive: true });
    const path = join(root, model, name);
    await writeFile(path, text);
    return (await stat(path)).size;
  };
  const rows = ['Date,Time,Rudder,Elevator,Aileron,Throttle,Rx VFR(%),RxBatt(V),TxBatt(V),VFAS(V),Pack(V),GPS speed(mph),GPS Alt(m),GPS Lat,GPS Lon'];
  for (let i = 0; i <= 660; i++) {
    const active = (i >= 60 && i <= 220) || (i >= 360 && i <= 520);
    const axis = active ? (i % 20) * 50 - 500 : 0;
    const time = new Date(Date.UTC(2026, 6, 20, 9, 0, i)).toISOString().slice(11, 19);
    rows.push(['2026-07-20', time, axis, axis, axis, active ? 200 : -1024,
      i === 464 ? 53 : i === 260 ? 3 : active ? 80 + i % 21 : 4,
      i === 465 ? 4.82 : 5.1, 7.37, i === 332 ? 11.2 : 11.8, 15.2,
      active ? 35 : 0, active ? 50 + i % 20 * 2 : 0, 0.125 + i / 100000, -140.25 + i / 100000].join(','));
  }
  const sizes = {
    [trainer]: await write('Trainer', trainer, rows.join('\n')),
    [second]: await write('Beacon', second, 'Date,Time,GPS Lat,GPS Lon,VFR(%),RxBatt(V)\n2026-07-20,10:05:01,0.3,-140.8,83,5.2\n2026-07-20,10:05:02,0.3,-140.8,91,5.1\n'),
    [older]: await write('Trainer', older, 'Date,Time,Rx VFR(%),TxBatt(V)\n2026-03-01,12:00:01,99,7.4\n2026-03-01,12:01:01,91,7.1\n'),
    [generic]: await write('Bench', generic, 'Bench temperature,Name\n23,A\n24,B\n26,C\n'),
    [voice]: await write('Bench', voice, 'File,Text\nready.wav,Ready\n'),
  };
  const copied = new Date('2026-12-01T12:00:00Z');
  await utimes(join(root, 'Trainer', older), copied, copied);
  await utimes(join(root, 'Trainer', trainer), copied, new Date('2026-07-21T10:00:00Z'));
  return sizes;
}

async function openPreviewLibrary(session, inputs) {
  const { button, pick, dom } = session;
  await button('Library');
  await pick('Open library', join(inputs, 'Preview Library'));
  await waitFor(() => dom(() => document.querySelector('[data-library-path]').textContent.endsWith('Preview Library')
    && !document.querySelector('[data-library-refresh]').disabled
    && document.querySelector('[data-library-analysis]').hidden), 'preview library metadata');
  await button('List');
  await waitFor(() => dom(() => document.querySelectorAll('[data-library-open]').length === 5 &&
    !document.querySelector('.library-table').innerText.includes('Checking…')), 'all recordings including unsupported files');
}

async function choose(session, name) {
  await session.dom(name => {
    const row = [...document.querySelectorAll('[data-library-file]')].find(row =>
      row.querySelector('[data-library-open]').textContent === name);
    row.cells[1].click();
  }, name);
  await waitFor(() => session.dom(name => !document.querySelector('[data-preview-details]').hidden &&
    document.querySelector('[data-preview-name]').textContent === name, name), 'preview ' + name);
}

const custom = ['min:VFAS(V)', 'min:Rx VFR(%)', 'min:TxBatt(V)'];
const displayed = session => session.dom(() =>
  [...document.querySelectorAll('[data-preview-metrics] button')].map(button => button.dataset.metric));

export async function previewChecks(session, inputs, evidence) {
  const { button, dom, click, select, screenshot } = session;
  const sizes = await fixtures(join(inputs, 'Preview Library'));
  await openPreviewLibrary(session, inputs);
  const names = () => dom(() => [...document.querySelectorAll('[data-library-open]')].map(item => item.textContent));
  const setInput = (field, value) => dom((field, value) => {
    const input = document.querySelector('[data-library-' + field + ']');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, field, value);
  const result = evidence.checks.preview = {};
  assert.match(await dom(() => document.querySelector('.library-table').innerText), /Generic numeric/);
  assert.match(await dom(() => document.querySelector('.library-table').innerText), /Unreadable/);
  const order = await names();
  assert(order.indexOf(older) < order.indexOf(trainer), 'Modified orders the March import ahead of July');
  for (const column of ['name', 'size', 'recorded']) {
    const ascending = column === 'recorded' ? [older, trainer, second] :
      Object.keys(sizes).sort((a, b) => column === 'size' ? sizes[a] - sizes[b] : a.localeCompare(b));
    for (const step of [0, 1]) {
      await click('[data-sort="' + column + '"] button');
      const sorted = await names();
      const direction = await dom(column => document.querySelector('[data-sort="' + column + '"]').ariaSort, column);
      assert.equal(direction, (column === 'name') === (step === 0) ? 'ascending' : 'descending');
      assert.deepEqual(sorted.slice(0, ascending.length), direction === 'ascending' ? ascending : ascending.toReversed());
      if (column === 'recorded') assert.deepEqual(sorted.slice(-2).sort(), [generic, voice]);
    }
  }
  result.recordedAscending = await names();
  await button('Grouped');
  await setInput('search', '2026-07-20');
  assert.deepEqual((await names()).sort(), [second, trainer]);
  await button('List');
  assert.deepEqual((await names()).sort(), [second, trainer]);
  await setInput('search', '');
  await click('[data-library-filters] summary');
  await click('[data-library-gps]');
  assert.deepEqual(await names(), [trainer, second]);
  await click('[data-library-gps]');
  await setInput('from', '2026-03-01');
  await setInput('to', '2026-03-01');
  assert.deepEqual(await names(), [older]);
  await setInput('from', '');
  await setInput('to', '');
  const sites = await waitFor(() => dom(() => {
    const options = [...document.querySelector('[data-library-site]').options].map(item => item.value).filter(Boolean);
    return options.length === 2 ? options : null;
  }), 'two indexed sites');
  const matches = [];
  for (const site of sites) {
    await select('[data-library-site]', site);
    const current = await names();
    assert.equal(current.length, 1);
    matches.push(current[0]);
  }
  assert.deepEqual(matches.sort(), [second, trainer]);
  const match = (await names())[0];
  await click('[data-library-gps]');
  await setInput('from', '2026-07-20');
  await setInput('to', '2026-07-20');
  await setInput('search', '2026-07-20');
  assert.deepEqual(await names(), [match]);
  result.siteMatches = matches;
  await button('Clear all', '[data-library-clear]');
  await setInput('search', '');
  assert.deepEqual(await names(), result.recordedAscending);
  await dom(() => { document.querySelector('[data-library-filters]').open = false; });
  await choose(session, second);
  assert.deepEqual(await displayed(session), ['min:RxBatt(V)', 'min:VFR(%)']);
  await choose(session, trainer);
  assert.deepEqual(await displayed(session), ['min:RxBatt(V)', 'min:Rx VFR(%)', 'min:TxBatt(V)', 'max:GPS Alt(m)']);
  await select('[data-preview-scope]', '2');
  result.durations = await dom(() => ['total', 'duration'].map(key => document.querySelector('[data-preview-' + key + ']').textContent));
  assert.deepEqual(result.durations, ['11:00', '02:40']);
  await screenshot('library-flight-preview');
  try {
    for (const width of [1120, 760]) {
      await session.cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
      const layout = await waitFor(() => dom(width => {
        if (innerWidth !== width) return null;
        const table = document.querySelector('.library-table');
        const compare = document.querySelector('.is-previewing [data-library-compare]');
        const text = document.createRange();
        text.selectNodeContents(compare);
        return { overflow: table.scrollWidth - table.clientWidth, compareLines: text.getClientRects().length };
      }, width), 'Library layout at ' + width);
      assert.deepEqual(layout, { overflow: 0, compareLines: 1 }, 'List fits with the preview at ' + width);
      await screenshot('library-flight-preview-' + width);
    }
  } finally {
    await session.cdp('Emulation.clearDeviceMetricsOverride');
  }
  await click('[data-preview-metrics] [data-metric="min:Rx VFR(%)"]');
  const pinned = row => waitFor(() => dom(row => document.querySelector('[data-inspector-row]').textContent === 'Source row ' + row &&
    !document.querySelector('[data-telemetry]').hidden, row), 'pinned source row ' + row);
  await pinned(464);
  assert.equal(await dom(() => document.querySelector('[data-range]').textContent), '06:00 – 08:40 elapsed');
  await click('[data-recording-summary]');
  assert.equal(await dom(() => document.querySelectorAll('[data-summary-readings] [data-metric$="(V)"]').length), 4);
  await screenshot('telemetry-recording-summary');
  await click('[data-summary-readings] [data-metric="min:VFAS(V)"]');
  await pinned(332);
  result.pinnedRows = [464, 332];
  await button('Back to Library');
  await click('[data-preview-map]');
  await waitFor(() => dom(() => {
    const map = document.querySelector('[data-flight-map]');
    return map?.getClientRects().length && map.dataset.rangeMin === '360' && map.dataset.rangeMax === '520';
  }), 'map scoped to second flight');
  result.mapSeconds = [360, 520];
  await button('Back to Library');
  await click('[data-edit-metrics]');
  await select('[data-metric-choices] select:first-child', custom[0]);
  await select('[data-metric-choices] select:last-child', '');
  await click('[data-save-metrics]');
  await waitFor(() => dom(() => document.querySelector('[data-preview-settings]').hidden), 'per-aircraft metric save');
  assert.deepEqual(await displayed(session), custom);
  await choose(session, second);
  assert.deepEqual(await displayed(session), ['min:RxBatt(V)', 'min:VFR(%)']);
  await button('Compare ' + second);
  await waitFor(() => dom(name => document.querySelector('[data-compare-file]').textContent === name &&
    document.querySelector('[data-compare-toggle]').checked, second), 'Library Compare action');
}

export async function previewRestartChecks(session, inputs, evidence) {
  await openPreviewLibrary(session, inputs);
  await choose(session, trainer);
  const keys = await displayed(session);
  assert.deepEqual(keys, custom);
  evidence.checks.preview.persisted = keys;
  await session.click('[data-edit-metrics]');
  await session.click('[data-reset-metrics]');
  await waitFor(() => session.dom(() => !!document.querySelector('[data-preview-metrics] [data-metric="min:RxBatt(V)"]')),
    'restore default measurements');
}
