import assert from 'node:assert/strict';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const trainer = 'Trainer-2026-07-20.csv';
const second = 'Beacon-2026-07-20.csv';
const older = 'Trainer-2026-03-01.csv';
const generic = 'Bench.csv';
const voice = 'Prompts.csv';
const receiverPair = 'Receiver Pair-2026-07-21.csv';
const misaligned = 'Misaligned-2026-07-21.csv';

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

export async function openPreviewLibrary(session, inputs, library = 'Preview Library', count = 5) {
  const { button, pick, dom } = session;
  await button('Library');
  await pick('Open library', join(inputs, library));
  await waitFor(() => dom(library => document.querySelector('[data-library-path]').textContent.endsWith(library)
    && !document.querySelector('[data-library-refresh]').disabled
    && document.querySelector('[data-library-analysis]').hidden, library), library + ' metadata');
  await button('List');
  await waitFor(() => dom(count => document.querySelectorAll('[data-library-filename]').length === count &&
    !document.querySelector('.library-table').innerText.includes('Checking…'), count), library + ' recordings');
}

export async function choose(session, name) {
  await session.dom(name => {
    const row = [...document.querySelectorAll('[data-library-file]')].find(row =>
      row.querySelector('[data-library-filename]').textContent === name);
    row.querySelector('[data-library-filename]').click();
  }, name);
  await waitFor(() => session.dom(name => !document.querySelector('[data-preview-details]').hidden &&
    document.querySelector('[data-preview-name]').textContent === name, name), 'preview ' + name);
}

const custom = ['min:VFAS(V)', 'min:Rx VFR(%)', 'min:TxBatt(V)'];
const displayed = session => session.dom(() =>
  [...document.querySelectorAll('[data-preview-metrics] [data-metric]')].map(button => button.dataset.metric));

// Test the normal case independently of the multi-flight recording and List fixture.
async function groupedChecks(session, inputs, evidence) {
  const { button, click, dom, pick, screenshot } = session;
  const folder = join(inputs, 'Recorded days');
  const model = 'Beacon';
  const latest = 'Very-long-name-' + 'Trainer-'.repeat(12) + 'a.csv';
  const second = 'Shorter-flight.csv';
  const previous = 'Earlier-day.csv';
  const tentative = 'Tentative.csv';
  const dir = join(folder, model);
  await mkdir(dir, { recursive: true });
  for (const [name, date, offset] of [[latest, '2026-11-21', 0], [second, '2026-11-21', -3600],
    [previous, '2026-11-08', 0], [tentative, '2026-10-01', 0]]) {
    const speed = name !== tentative;
    const rows = ['Date,Time,Rudder,Elevator,Aileron,Throttle,Rx VFR(%),RxBatt(V),TxBatt(V)' + (speed ? ',GPS speed(mph)' : '')];
    for (let i = 0; i <= 300; i++) {
      const flying = i >= 30 && i <= 240;
      const axis = flying ? (i % 20) * 50 - 500 : 0;
      const time = new Date(Date.UTC(2026, 10, 21, 11, 58, offset + i)).toISOString().slice(11, 19);
      rows.push([date, time, axis, axis, axis, flying ? 200 : -1024, i === 5 ? 4 : i === 100 ? 55 : flying ? 95 + i % 5 : 99,
        i === 112 ? 4.75 : 5, 7.6, ...(speed ? [flying ? 35 : 0] : [])].join(','));
    }
    await writeFile(join(dir, name), rows.join('\n'));
  }
  await button('Library');
  await pick('Open library', folder);
  await waitFor(() => dom(() => document.querySelector('[data-library-path]').textContent.endsWith('Recorded days') &&
    document.querySelector('[data-library-analysis]').hidden), 'recorded day analysis');
  await button(model, '[data-library-model-toggle]');
  const days = () => dom(() => [...document.querySelectorAll('[data-library-day]')]
    .map(el => [el.textContent.trim(), el.getAttribute('aria-expanded')]));
  const names = () => dom(() => [...document.querySelectorAll('[data-library-filename]')].map(el => el.textContent));
  const expected = [['2026-11-21', 'true'], ['2026-11-08', 'false'], ['2026-10-01', 'false']];
  assert.deepEqual(await days(), expected);
  assert.deepEqual(await names(), [latest, second]);
  await choose(session, latest);
  await waitFor(() => dom(() => document.querySelector('[data-plot-markers] button')?.getClientRects().length), 'single-flight plot');
  const result = evidence.checks.singleFlight = await dom(() => {
    const text = s => document.querySelector(s).textContent;
    const card = '[data-preview-metrics] [data-metric="min:RxBatt(V)"]';
    return {
      heading: text('[data-preview-heading]'), flights: document.querySelectorAll('[data-flight-index]').length,
      tree: text('.is-previewing .library-file-summary span:first-child'), preview: text('[data-preview-time]'),
      treeDuration: text('.is-previewing .library-duration'), duration: text('[data-preview-duration]'),
      total: text('[data-preview-total]'), average: text(card + ' [data-average]'),
      vfr: text('[data-preview-metrics] [data-metric="min:Rx VFR(%)"] [data-value]'),
      mapDisabled: document.querySelector('[data-preview-map]').disabled,
      oneFile: document.querySelectorAll('.is-previewing').length,
      tabs: document.querySelectorAll('[data-plot-toggles] input').length,
    };
  });
  assert.deepEqual(result, { heading: 'Flight preview', flights: 0,
    tree: '11:58 AM', preview: '11:58 AM – 12:02 PM', treeDuration: '3m 30s', duration: '3m 30s',
    total: '5m 00s', average: 'Avg 5 V', vfr: '55 %', mapDisabled: true, oneFile: 1, tabs: 3 });
  await screenshot('library-single-flight');
  await click('[data-preview-scope]');
  assert.equal(await dom(() => document.querySelector('[data-preview-metrics] [data-metric="min:Rx VFR(%)"] [data-value]').textContent), '4 %');
  await click('[data-preview-scope]');
  assert.equal(await dom(() => document.querySelector('[data-library-batch]').hidden), true);
  await dom(() => document.querySelector('[data-library-select]').focus());
  assert.equal(await dom(() => getComputedStyle(document.querySelector('[data-library-select]')).opacity), '1');
  await click('[data-library-select]');
  assert.equal(await dom(() => document.querySelector('[data-library-batch]').textContent), '1 selected · Actions ▾');
  // Capture the first layout with cards, even when the native series request
  // returns faster than the packaged driver's polling interval.
  await dom(() => {
    const details = document.querySelector('[data-preview-details]');
    const plot = details.querySelector('[data-preview-plot]');
    const geometry = () => ({
      cards: details.querySelector('[data-preview-metrics]').offsetHeight,
      plot: plot.offsetHeight,
      open: details.querySelector('[data-preview-open]').getBoundingClientRect().top,
    });
    const observer = new MutationObserver(() => {
      if (details.hidden) return;
      observer.disconnect();
      const loading = geometry();
      const busy = plot.getAttribute('aria-busy') === 'true' && !plot.querySelector('[data-plot-status]').hidden;
      window.readPreviewLayout = () => {
        delete window.readPreviewLayout;
        return { loading, busy, ready: geometry() };
      };
    });
    observer.observe(details, { attributes: true, attributeFilter: ['hidden'] });
  });
  await choose(session, second);
  await waitFor(() => dom(() => !!document.querySelector('[data-preview-plot]:not([aria-busy]) [data-plot-markers] button')),
    'second flight chart ready');
  const layout = await dom(() => window.readPreviewLayout());
  assert(layout.busy && layout.loading.plot > 180, 'chart space reserved as soon as the cards appear');
  assert.deepEqual(layout.loading, layout.ready, 'loading the chart keeps the readings and Open action stationary');
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-library-select]')].map(el => el.checked)), [true,false],
    'browsing a different log leaves the batch unchanged');
  await click('[data-clear-selection]');
  assert.equal(await dom(() => document.querySelectorAll('[data-library-select]:checked').length), 0);
  assert.equal(await dom(() => document.querySelector('.is-previewing [data-library-filename]').textContent), second);
  await button('2026-11-21', '[data-library-day]');
  await button('2026-10-01', '[data-library-day]');
  await choose(session, tentative);
  assert.match(await dom(() => document.querySelector('[data-preview-evidence]').innerText), /Tentative flight/);
  const before = await days();
  for (const term of ['Beacon', '']) {
    await dom(term => {
      const input = document.querySelector('[data-library-search]');
      input.value = term;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, term);
    if (term) assert.equal((await names()).length, 4);
  }
  assert.deepEqual(await days(), before);
  assert.deepEqual(await names(), [tentative]);
  await click('[data-preview-open]');
  await waitFor(() => dom(() => !document.querySelector('[data-telemetry]').hidden &&
    document.querySelector('[data-range]').textContent === '00:30 – 04:00 elapsed'), 'Telemetry uses the flight range');
  await button('Back to Library');
  await button('Open recording ' + tentative);
  await waitFor(() => dom(() => !document.querySelector('[data-telemetry]').hidden &&
    document.querySelector('[data-range]').textContent === '00:00 – 05:00 elapsed'), 'direct Open uses the recording range');
}

export async function previewChecks(session, inputs, evidence) {
  const { button, dom, click, select, screenshot } = session;
  await groupedChecks(session, inputs, evidence);
  const sizes = await fixtures(join(inputs, 'Preview Library'));
  await openPreviewLibrary(session, inputs);
  assert.equal(await dom(() => !!document.querySelector('.library-actions a[href="#trends"]')), false);
  const names = () => dom(() => [...document.querySelectorAll('[data-library-filename]')].map(item => item.textContent));
  const setInput = (field, value) => dom((field, value) => {
    const input = document.querySelector('[data-library-' + field + ']');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, field, value);
  const result = evidence.checks.preview = {};
  assert.match(await dom(() => document.querySelector('.library-table').innerText), /Generic numeric/);
  assert.match(await dom(() => document.querySelector('.library-table').innerText), /Unreadable/);
  assert.deepEqual((await names()).slice(0, 3), [second, trainer, older], 'Recorded starts newest first');
  await click('[data-sort="modified"] button');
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
  const heading = () => dom(() => document.querySelector('[data-preview-heading]').textContent);
  const flight = () => dom(() => document.querySelector('[data-preview-period]').textContent);
  const vfr = () => dom(() => {
    const card = document.querySelector('[data-preview-metrics] [data-metric="min:Rx VFR(%)"]');
    return [card.querySelector('[data-value]').textContent, card.dataset.sourceRow, card.querySelector('.preview-metric-time').textContent];
  });
  assert.equal(await flight(), 'Flight 1 of 2');
  assert.equal(await heading(), 'Flight preview');
  try {
    for (const width of [1120, 760]) {
      await session.cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
      await waitFor(() => dom(width => {
        const table = document.querySelector('.library-table');
        return innerWidth === width && table.scrollWidth <= table.clientWidth &&
          document.querySelector('.is-previewing [data-library-compare]').getBoundingClientRect().width > 0;
      }, width), 'List and Compare fit at ' + width);
    }
  } finally {
    await session.cdp('Emulation.clearDeviceMetricsOverride');
  }
  await button('Grouped');
  await button('Trainer', '[data-library-model-toggle]');
  assert.equal(await dom(() => document.querySelectorAll('.library-flight-count').length), 1);
  assert.equal(await dom(() => document.querySelector('.library-flight-count').textContent), '2 flights');
  await click('[data-flight-index="1"]');
  assert.equal(await flight(), 'Flight 2 of 2');
  assert.deepEqual(await vfr(), ['53 %', '464', '9:07 AM']);
  await click('[data-preview-scope]');
  assert.equal(await heading(), 'Recording preview');
  assert.deepEqual(await vfr(), ['3 %', '260', '9:04 AM']);
  assert.match(await dom(() => document.querySelector('[data-preview-scope]').textContent), /Back to flight 2/);
  await screenshot('library-whole-recording');
  await click('[data-preview-scope]');
  assert.equal(await flight(), 'Flight 2 of 2');
  assert.deepEqual(await vfr(), ['53 %', '464', '9:07 AM']);
  assert.equal(await dom(() => document.querySelector('.is-previewing [data-library-filename]').textContent), trainer);
  result.durations = await dom(() => ['total', 'duration'].map(key => document.querySelector('[data-preview-' + key + ']').textContent));
  assert.deepEqual(result.durations, ['11m 00s', '2m 40s']);
  const marker = '[data-extreme="min:Rx VFR(%)"]';
  await waitFor(() => dom(selector => document.querySelector(selector)?.dataset.sourceRow === '464', marker), 'source VFR marker');
  const toggle = '[data-plot-toggles] label:last-child input';
  await click(toggle);
  assert.equal(await dom(() => document.querySelectorAll('[data-plot-markers] button:not([hidden])').length), 3);
  await click('[data-metric="max:GPS Alt(m)"]');
  assert.equal(await dom(() => document.querySelector('[data-plot-toggles] label:last-child input').checked), true,
    'marking a hidden metric restores its trace');
  await click('[data-preview-metrics] [data-metric="min:RxBatt(V)"]');
  await dom(() => {
    const canvas = document.querySelector('.preview-plot-area canvas');
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
  });
  assert.equal(await dom(() => document.querySelector('[data-plot-row]').textContent), 'Row 464');
  await screenshot('library-flight-preview');
  try {
    for (const width of [1920, 1280, 1120, 760]) {
      await session.cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
      const layout = await waitFor(() => dom(width => {
        if (innerWidth !== width) return null;
        const table = document.querySelector('.library-table');
        const compare = document.querySelector('.is-previewing [data-library-compare]');
        const nav = document.querySelector('.library-browser').getBoundingClientRect();
        const preview = document.querySelector('[data-library-preview]');
        const plot = document.querySelector('.preview-plot-area canvas').getBoundingClientRect();
        return { tableOverflow: table.scrollWidth - table.clientWidth, previewOverflow: preview.scrollWidth - preview.clientWidth,
          compare: compare.getBoundingClientRect().width > 0, ratio: nav.width / width, plot: [plot.width, plot.height] };
      }, width), 'Library layout at ' + width);
      assert.equal(layout.tableOverflow, 0);
      assert.equal(layout.previewOverflow, 0);
      assert(layout.compare && layout.plot[0] > 400 && layout.plot[1] > 180);
      if (width >= 1120) assert(layout.ratio > 0.24 && layout.ratio < 0.39);
      await screenshot('library-flight-preview-' + width);
    }
  } finally {
    await session.cdp('Emulation.clearDeviceMetricsOverride');
  }
  await click('[data-inspect-sample]');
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
  await click('[data-preview-metrics] [data-metric="min:Rx VFR(%)"]');
  assert.deepEqual(await dom(() => [
    location.hash, document.querySelector('[data-plot-row]').textContent,
    document.querySelector('[data-plot-markers] button.is-active')?.dataset.extreme,
    document.querySelector('.preview-mark[aria-pressed="true"]')?.dataset.hint,
    document.querySelector('[data-open-extreme="min:Rx VFR(%)"]').dataset.hint,
  ]), ['#library', 'Row 464', 'min:Rx VFR(%)', 'Show minimum on chart', 'Open in Telemetry']);
  await click('[data-open-extreme="min:Rx VFR(%)"]');
  await pinned(464);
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
  await button('List');
  await choose(session, second);
  assert.deepEqual(await displayed(session), ['min:RxBatt(V)', 'min:VFR(%)']);
  const saveChoices = async keys => {
    await click('[data-edit-metrics]');
    await click('[data-clear-metrics]');
    for (const [index, key] of keys.entries()) {
      await select('[data-metric-choices] select:nth-child(' + (index + 1) + ')', key);
    }
    await click('[data-save-metrics]');
    await waitFor(() => dom(() => document.querySelector('[data-preview-settings]').hidden), 'save ' + keys.length + ' readings');
    assert.deepEqual(await displayed(session), keys);
  };
  await saveChoices(['min:VFR(%)']);
  await saveChoices(['min:VFR(%)', 'max:VFR(%)']);
  await saveChoices(['min:VFR(%)', 'max:VFR(%)', 'min:RxBatt(V)', 'max:RxBatt(V)']);
  await saveChoices([]);
  assert.equal(await dom(() => document.querySelector('[data-preview-plot]').hidden), true);
  await button('Compare ' + second);
  await waitFor(() => dom(name => document.querySelector('[data-compare-file]').textContent === name &&
    document.querySelector('[data-compare-toggle]').checked, second), 'Library Compare action');
}

export async function previewRestartChecks(session, inputs, evidence) {
  await openPreviewLibrary(session, inputs);
  await choose(session, second);
  assert.deepEqual(await displayed(session), [], 'zero readings survive restart independently of defaults');
  await session.click('[data-edit-metrics]');
  await session.click('[data-reset-metrics]');
  await waitFor(() => session.dom(() => !!document.querySelector('[data-plot-markers] button')), 'reset hidden readings');
  assert.deepEqual(await displayed(session), ['min:RxBatt(V)', 'min:VFR(%)']);
  await choose(session, trainer);
  const keys = await displayed(session);
  assert.deepEqual(keys, custom);
  evidence.checks.preview.persisted = keys;
  await session.click('[data-edit-metrics]');
  await session.click('[data-reset-metrics]');
  await waitFor(() => session.dom(() => !!document.querySelector('[data-preview-metrics] [data-metric="min:RxBatt(V)"]')),
    'restore default measurements');
}

export async function measurementChecks(session, inputs, evidence) {
  const { button, click, dom, screenshot } = session;
  const library = 'Measurement Library';
  const root = join(inputs, library);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, receiverPair), [
    'Date,Time,TxBatt(V),RxBatt Left(V),RxBatt Right(V),Rx VFR(%)',
    '2026-07-21,09:00:00,7.5,8.12,8.21,94',
    '2026-07-21,09:00:01,7.3,7.61,8.12,91',
    '2026-07-21,09:00:02,7.4,8.01,7.84,86',
  ].join('\n') + '\n');
  await writeFile(join(root, misaligned), [
    'Date,Time,TxBat(V),RxBatt Left(V),RxBatt Right(V),Rx VFR(%),Rudder,Elevator,Throttle,Aileron,CH1,CH2,',
    '2026-07-21,10:00:00,7.4,8.12,8.22,96,0,0,100,0,0,0,',
    // Three missing sensors shift Rudder, Elevator, and Throttle into their slots.
    '2026-07-21,10:00:01,6.84,5,4,-1024,0,0,0,',
    // One extra field shifts the right battery reading into the VFR slot.
    '2026-07-21,10:00:02,6.91,8.11,1.05,8.24,95,0,0,-1024,0,0,0,',
    '2026-07-21,10:00:03,7.35,-1,8.3,101,0,0,-1024,0,0,0,',
    '2026-07-21,10:00:04,7.2,7.71,8.17,81,0,0,100,0,0,0,',
    '2026-07-21,10:00:05,7.3,8.04,7.72,88,0,0,100,0,0,0,',
  ].join('\n') + '\n');
  const intervals = [
    ['Date.csv', 'Date', '2026-07-21', '2026-07-21', '2026-07-21'],
    ['Clock.csv', 'Time', '12:00:00', '12:00:00', '12:00 PM'],
    ['Fractional.csv', 'Time', '12:00:00.001', '12:00:00.002', '12:00 PM'],
    ['Midnight.csv', 'Time', '23:59:45', '00:00:05', '11:59 PM – 12:00 AM'],
    ['Noon.csv', 'Time', '11:59:59', '12:01:01', '11:59 AM – 12:01 PM'],
  ];
  for (const [name, field, start, end] of intervals) {
    await writeFile(join(root, name), `${field},RxBatt(V)\n${start},5.1\n${end},5.2\n`);
  }
  await openPreviewLibrary(session, inputs, library, 2 + intervals.length);

  const preview = '[data-preview-metrics]';
  const summary = '[data-summary-readings]';
  const openSummary = () => click('[data-recording-summary]');
  const inspectMetric = (section, name) => click(`${section} [${section === preview ? 'data-open-extreme' : 'data-metric'}="min:${name}"]`);
  const readings = section => dom(section => Object.fromEntries(
    [...document.querySelectorAll(`${section} [data-metric]`)].map(button => [button.dataset.metric, {
      source: button.querySelector('[data-source], span:first-child > small')?.textContent,
      value: button.querySelector('[data-value], span:last-child > strong')?.textContent,
      row: button.dataset.sourceRow ? 'Row ' + button.dataset.sourceRow : button.lastElementChild.querySelector('small')?.textContent,
    }]),
  ), section);
  const minimum = (source, value, row) => ({ source, value, row: `Row ${row}` });
  const pinned = async (name, row, expected) => {
    const values = await waitFor(() => dom((name, row, labels) => {
      if (document.querySelector('[data-telemetry]').hidden ||
          document.querySelector('[data-tracks]').inert ||
          document.querySelector('[data-file-title]').textContent !== name ||
          document.querySelector('[data-inspector-status]').textContent !== 'Pinned' ||
          document.querySelector('[data-inspector-row]').textContent !== `Source row ${row}`) return null;
      const values = Object.fromEntries([...document.querySelectorAll('[data-inspector-values] dt')].map(label =>
        [label.textContent, label.nextElementSibling.textContent]));
      if (labels.some(label => !(label in values))) return null;
      return Object.fromEntries(labels.map(label => [label, values[label]]));
    }, name, row, Object.keys(expected)), `${name} pinned at source row ${row}`);
    assert.deepEqual(values, expected, `${name} readings at pinned row ${row}`);
    return values;
  };
  const checkWarning = async selector => {
    const message = await dom(selector => {
      const warning = document.querySelector(selector);
      return warning?.getClientRects().length ? warning.innerText : '';
    }, selector);
    assert.match(message, /\b3\b/, `Affected row count in ${selector}`);
    assert.match(message, /excluded/i, `Visible exclusion warning in ${selector}`);
    return message;
  };

  const result = evidence.checks.measurements = {};
  result.intervals = {};
  for (const [name, , , , expected] of intervals) {
    await choose(session, name);
    result.intervals[name] = await dom(() => document.querySelector('[data-preview-time]').textContent);
    assert.equal(result.intervals[name], expected);
  }
  await choose(session, receiverPair);
  assert.equal(await dom(() => document.querySelector('[data-preview-time]').textContent),
    '9:00 AM');
  assert.equal(await dom(() => document.querySelector('[data-preview-total]').textContent), '0m 02s');
  assert.equal(await dom(() => document.querySelector('[data-preview-date]').textContent), '2026-07-21');
  const receiverMinima = {
    'min:RxBatt Left(V)': minimum('RxBatt Left(V)', '7.61 V', 1),
    'min:RxBatt Right(V)': minimum('RxBatt Right(V)', '7.84 V', 2),
    'min:Rx VFR(%)': minimum('Rx VFR(%)', '86 %', 2),
    'min:TxBatt(V)': minimum('TxBatt(V)', '7.3 V', 1),
  };
  assert.deepEqual(await readings(preview), receiverMinima);
  await inspectMetric(preview, 'RxBatt Right(V)');
  const right = await pinned(receiverPair, 2, { 'RxBatt Right': '7.84 V' });
  await openSummary();
  assert.deepEqual(await readings(summary), receiverMinima);
  await screenshot('telemetry-receiver-pair-summary');
  await inspectMetric(summary, 'RxBatt Left(V)');
  const left = await pinned(receiverPair, 1, { 'RxBatt Left': '7.61 V' });
  result.receiverPair = { minima: receiverMinima, pinned: { 1: left, 2: right } };

  await button('Library');
  await choose(session, misaligned);
  const trustedMinima = {
    'min:RxBatt Left(V)': minimum('RxBatt Left(V)', '7.71 V', 4),
    'min:RxBatt Right(V)': minimum('RxBatt Right(V)', '7.72 V', 5),
    'min:Rx VFR(%)': minimum('Rx VFR(%)', '81 %', 4),
    'min:TxBat(V)': minimum('TxBat(V)', '6.84 V', 1),
  };
  assert.deepEqual(await readings(preview), trustedMinima);
  const previewWarning = await checkWarning('[data-preview-quality]');
  await screenshot('library-misaligned-preview');
  await inspectMetric(preview, 'TxBat(V)');
  await pinned(misaligned, 1, { TxBat: '6.84 V' });
  await openSummary();
  assert.deepEqual(await readings(summary), trustedMinima);
  const summaryWarning = await checkWarning('[data-summary-quality]');
  await screenshot('telemetry-misaligned-summary');

  await inspectMetric(summary, 'RxBatt Right(V)');
  await pinned(misaligned, 5, { 'RxBatt Right': '7.72 V' });
  await openSummary();
  await inspectMetric(summary, 'Rx VFR(%)');
  await pinned(misaligned, 4, { 'Rx VFR': '81 %' });
  await openSummary();
  await inspectMetric(summary, 'RxBatt Left(V)');
  await pinned(misaligned, 4, { 'RxBatt Left': '7.71 V' });

  const expectedExtrema = {
    'RxBatt Left': ['7.71', '8.12'],
    'RxBatt Right': ['7.72', '8.3'],
    'Rx VFR': ['81', '96'],
    TxBat: ['6.84', '7.4'],
  };
  const chartExtrema = await dom(labels => {
    const headings = [...document.querySelectorAll('[data-tracks] .track-header')];
    return Object.fromEntries(labels.map(label => {
      const heading = headings.find(header => header.querySelector('h3').textContent === label);
      const bounds = ['min', 'max'].map(bound =>
        heading?.querySelector(`[data-extreme="${bound}"]`).title.match(/\bvalue (\S+)/)?.[1]);
      return [label, bounds];
    }));
  }, Object.keys(expectedExtrema));
  assert.deepEqual(chartExtrema, expectedExtrema);
  const samples = {};
  const excluded = { 'RxBatt Left': 'Missing', 'RxBatt Right': 'Missing', 'Rx VFR': 'Missing' };
  for (const [row, expected] of [
    [3, { ...excluded, 'RxBatt Right': '8.3 V', TxBat: '7.35 V' }],
    [2, { ...excluded, TxBat: '6.91 V' }],
    [1, { ...excluded, TxBat: '6.84 V' }],
  ]) {
    await click('[data-prev]');
    samples[row] = await pinned(misaligned, row, expected);
  }
  result.misaligned = { trustedMinima, previewWarning, summaryWarning, chartExtrema, samples };
}
