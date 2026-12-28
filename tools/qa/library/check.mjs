// Exercise the NSIS-extracted program on a disposable Windows test runner.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { tileGray } from '../shared/map-pixels.mjs';
import { appearanceChecks } from './appearance.mjs';
import { displayUnitChecks, displayUnitRestartChecks } from './display-units.mjs';
import { measurementChecks, previewChecks, previewRestartChecks } from './preview.mjs';
import { archiveChecks, archiveRestartChecks } from './archive.mjs';
import { checkedComparisonChecks } from './checked-compare.mjs';
import { catalogChecks, catalogRestartChecks } from './catalog.mjs';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';

const [executableArg, inputsArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && inputsArg && outputArg && revision, 'Usage: node tools/qa/library/check.mjs EXE INPUTS OUTPUT REVISION');
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');

const executable = resolve(executableArg);
const inputs = resolve(inputsArg);
const output = resolve(outputArg);
const base = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(base, '../../../fixtures/library');
const reference = JSON.parse(await readFile(join(base, 'expectations.json'), 'utf8'));
const library = join(inputs, 'Synthetic Library');
const legacy = join(inputs, 'legacy.sqlite3');
const legacyBefore = await readFile(legacy);
const evidence = {
  revision, referenceRevision: reference.revision,
  installerExecutableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
  checks: {},
};
await mkdir(output, { recursive: true });

const launchOptions = { mapDiagnostics: true, executable, profile: join(output, '..', 'library-webview2'), output };
const session = await createPackagedSession({ ...launchOptions, evidence });
const { cdp, dom, button, click, select, pick, screenshot } = session;

function sameNumber(actual, expected, description, tolerance = 1e-6) {
  if (expected === null) assert.equal(actual, null, description);
  else assert(actual !== null && Math.abs(actual - expected) <= tolerance, `${description}: expected ${expected}, got ${actual}`);
}

async function readGroups(groups) {
  return waitFor(() => dom((names) => {
    const result = [...document.querySelectorAll('tr')].flatMap((row) => {
      if (!row.getClientRects().length) return [];
      const cells = [...row.querySelectorAll('td, th')];
      const aircraft = cells[0]?.querySelector('button');
      const name = aircraft?.getAttribute('aria-label') ?? aircraft?.textContent.trim();
      if (!names.includes(name)) return [];
      return [{ aircraft: name, count: parseInt(cells[1].textContent, 10), expanded: aircraft.getAttribute('aria-expanded') === 'true' }];
    });
    return result.length === names.length ? result : null;
  }, groups.map(({ aircraft }) => aircraft)), 'all three aircraft groups');
}

async function textVisible(text) {
  return waitFor(() => dom((text) => document.body.innerText.includes(text), text), text);
}

async function ensurePrimary() {
  await button('Telemetry');
  // The previous comparison file, event-primary.csv, also contains "primary.csv".
  const ready = () => dom(() => document.querySelector('[data-file-title]')?.textContent === 'primary.csv' &&
    document.querySelector('[data-next]')?.disabled === false);
  if (await ready()) return;
  await pick('Open log', join(fixtures, 'primary.csv'));
  await waitFor(ready, 'primary chart');
}

async function libraryLayout() {
  const layout = await dom(() => {
    const panel = document.querySelector('.library-table');
    const table = panel.querySelector('table');
    const panelRect = panel.getBoundingClientRect();
    const rows = [...table.rows].map((row) => [...row.cells].map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      const { left, right, width } = range.getBoundingClientRect();
      const cellRect = cell.getBoundingClientRect();
      const text = cell.textContent.trim();
      return { text, left, right, fits: !text || (width > 0 && left >= Math.max(panelRect.left, cellRect.left) - 1 &&
        right <= Math.min(panelRect.right, cellRect.right) + 1) };
    }));
    const modelGaps = [...table.rows].flatMap((row, index) => row.matches('.library-model-row') ?
      [rows[index][1].left - rows[index][0].right] : []);
    return { width: table.getBoundingClientRect().width,
      namesToLogsGap: Math.min(...modelGaps), headers: rows[0].map(({ text }) => text),
      clipped: rows.flat().filter(({ fits }) => !fits).map(({ text }) => text) };
  });
  assert.deepEqual(layout.clipped, [], 'Library headers, model names, file actions and values fit in their visible cells');
  return layout;
}

async function libraryChecks() {
  await button('Library');
  await dom(() => {
    const progress = document.querySelector('[data-library-progress]');
    const status = document.getElementById(progress.getAttribute('aria-labelledby'));
    const activity = [];
    const observer = new MutationObserver(() => {
      if (!progress.hidden) activity.push({ status: status.textContent, visible: progress.getBoundingClientRect().width > 0,
        indeterminate: progress.position === -1 });
    });
    observer.observe(progress, { attributes: true, attributeFilter: ['hidden'] });
    window.readLibraryProgress = () => {
      observer.disconnect();
      delete window.readLibraryProgress;
      return { activity, idle: progress.hidden };
    };
  });
  const start = performance.now();
  await pick('Open library', library);
  await waitFor(() => dom(() => document.querySelector('[data-library-analysis]').hidden &&
    document.querySelectorAll('.library-model-row').length === 3), 'recording analysis');
  await waitFor(() => dom(() => document.querySelector('.library-model-row')?.dataset.libraryModel === 'Aether Glider'),
    'recorded order');
  const initial = await readGroups(reference.library.initial);
  // This duration includes automation of the native picker. It is evidence of
  // workflow completion only; it does not measure comparative scan performance.
  const workflowMs = Math.round(performance.now() - start);
  const withoutFiles = (groups) => groups.map(({ first_files, ...group }) => group);
  // Recorded now leads the tree. Check the legacy Modified order separately.
  assert.deepEqual(initial, withoutFiles(reference.library.model_sort));
  assert.equal(initial.reduce((count, group) => count + group.count, 0), reference.library.total);
  const collapsed = await libraryLayout();
  assert(collapsed.namesToLogsGap >= 12, 'Aircraft actions and counts remain separated');
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-library-sort] option')]
    .map(option => option.textContent)), ['Recorded', 'Modified', 'Model / Log', 'Logs', 'Size']);
  assert.equal(await dom(() => document.querySelector('[data-library-sort]').value), 'recorded');
  await select('[data-library-sort]', 'modified');
  assert.deepEqual(await readGroups(reference.library.initial), withoutFiles(reference.library.initial));
  await screenshot('library-collapsed');
  await select('[data-library-sort]', 'name');
  const modelSorted = await readGroups(reference.library.model_sort);
  assert.deepEqual(modelSorted, withoutFiles(reference.library.model_sort));
  await button('Aether Glider');
  await button('Unknown date', '[data-library-day]');
  const filenames = await waitFor(() => dom(() => {
    if (document.querySelector('.library-table').innerText.includes('Checking…')) return null;
    const names = [...document.querySelectorAll('[data-library-filename]')].map((item) => item.textContent.trim());
    const files = names.filter((name) => ['primary.csv', 'comparison.log', 'no-gps.csv'].includes(name));
    return files.length === 3 ? files : null;
  }), 'three expanded recordings');
  assert.deepEqual(filenames, ['comparison.log', 'primary.csv', 'no-gps.csv'], 'Unknown date comes last');
  const expanded = await libraryLayout();
  await screenshot('library');
  await button('Open recording primary.csv');
  await textVisible('primary.csv');
  await waitFor(() => dom(() => document.querySelector('[data-next]')?.disabled === false), 'primary chart');
  const progress = await dom(() => window.readLibraryProgress());
  assert.deepEqual(progress.activity, [
    { status: 'Scanning library…', visible: true, indeterminate: true },
    { status: 'Opening primary.csv…', visible: true, indeterminate: true },
  ]);
  assert.equal(progress.idle, true, 'Library activity cleared after opening the recording');
  evidence.checks.library = { initial, modelSorted, filenames, workflowMs, collapsed, expanded, progress };
}

const numberFrom = (value) => {
  const text = value?.replaceAll('−', '-').replaceAll(',', '');
  const match = text?.match(/[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?/i);
  return match ? Number(match[0]) : null;
};

async function inspectedSourceRow() {
  return numberFrom(await dom(() => document.querySelector('[data-inspector-row]')?.textContent));
}

async function compareChecks() {
  await ensurePrimary();
  const first = await dom(() => ({
    checked: document.querySelector('[data-compare-toggle]').checked,
    mode: document.querySelector('[data-compare-alignment]').selectedOptions[0].text,
  }));
  assert.equal(first.checked, reference.compare.default.enabled);
  assert.match(first.mode, /Absolute|Clock/i);

  const view = () => dom(() => ({
    axis: document.querySelector('[data-file-axis]').textContent,
    range: document.querySelector('[data-range]').textContent,
    zoomed: document.querySelector('[data-range]').classList.contains('is-zoomed'),
  }));
  const status = (expected) => waitFor(() => dom((expected) =>
    document.querySelector('[data-compare-status]').textContent === expected &&
    !document.querySelector('[data-chart-action="reset"]').disabled, expected), 'comparison status ' + expected);
  async function showChannels(wanted) {
    await dom((wanted) => {
      for (const input of document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]')) {
        const name = input.getAttribute('aria-label').slice('Show '.length).split('(')[0].trim();
        if (wanted.includes(name) !== input.checked) input.click();
      }
    }, wanted);
    await waitFor(() => dom((wanted) => {
      const names = [...document.querySelectorAll('[data-tracks] .track-header h3')].map((label) => label.textContent);
      return names.length === wanted.length && names.every((name) => wanted.includes(name)) &&
        !document.querySelector('[data-chart-action="reset"]').disabled;
    }, wanted), 'plotted channels ' + wanted.join(', '));
  }

  await showChannels(['Primary Only']);
  await click('[data-chart-action="in"]');
  const beforeNoMatch = await view();
  assert.equal(beforeNoMatch.axis, 'Elapsed time');
  assert.equal(beforeNoMatch.zoomed, true);
  await pick('Load Compare', join(library, 'Aether Glider', 'Nested', 'comparison.log'));
  await status('No matching selected channels');
  assert.deepEqual(await view(), beforeNoMatch, 'Unmatched comparison preserves the primary axis and zoom');

  const comparisonChannels = ['Voltage', 'Current', 'RSSI', 'Primary Only'];
  await showChannels(comparisonChannels);
  await status('Dashed');
  async function goToRow(referenceRow) {
    // Sloppy numbers the first recording row 1. Rusty displays its source ID 0.
    const desired = referenceRow - 1;
    let row = await inspectedSourceRow();
    while (row !== desired) {
      const previous = row;
      await click(row === null || row < desired ? '[data-next]' : '[data-prev]');
      row = await waitFor(async () => {
        const next = await inspectedSourceRow();
        // Return an object so source row 0 satisfies the wait as well.
        return next !== null && next !== previous ? { next } : null;
      }, `moving sample selection from source row ${previous ?? 'unselected'}`).then(({ next }) => next);
    }
  }

  async function readExpected(expected, description) {
    let last;
    await waitFor(async () => {
      const readings = await dom(() => Object.fromEntries([...document.querySelectorAll('[data-inspector-values] .sample-value')].map((item) => {
        const name = item.querySelector('dt').textContent.trim();
        return [name, [item.querySelector('dd')?.innerText,
          item.querySelector('[data-compare-reading]')?.innerText,
          item.querySelector('[data-compare-delta]')?.innerText]];
      })));
      last = Object.fromEntries(Object.entries(readings).map(([key, values]) => [key, values.map(numberFrom)]));
      return Object.entries(expected).every(([name, values]) => {
        const actual = last[name] ?? last[name.split('(')[0]];
        return actual && values.every((value, index) => value === null ? actual[index] === null :
          actual[index] !== null && Math.abs(value - actual[index]) < 0.001);
      });
    }, `${description} paired values`).catch((error) => {
      throw Error(`${error.message}. Observed ${JSON.stringify(last)}`);
    });
    return last;
  }

  const combined = { default: first, unmatched: beforeNoMatch, preservedView: {} };
  for (const mode of ['Absolute', 'Relative']) {
    if (mode === 'Relative') {
      const label = await dom(() => [...document.querySelector('[data-compare-alignment]').options].find((option) => /Relative|Elapsed/i.test(option.text)).text);
      await select('[data-compare-alignment]', label);
    }
    await click('[data-chart-action="reset"]');
    await click('[data-chart-action="in"]');
    const zoom = await view();
    assert.equal(zoom.zoomed, true);
    assert.equal(zoom.axis, mode === 'Absolute' ? 'Clock time' : 'Elapsed time');
    await showChannels(comparisonChannels.filter((channel) => channel !== 'Current'));
    await status('Dashed');
    assert.deepEqual(await view(), zoom, mode + ' range survives removing a matched channel');
    await showChannels(comparisonChannels);
    await status('Dashed');
    assert.deepEqual(await view(), zoom, mode + ' range survives adding a matched channel');
    combined.preservedView[mode] = zoom;
    await click('[data-chart-action="reset"]');
    if (mode === 'Absolute') {
      for (let i = 0; i < 4; i++) await click('[data-chart-action="in"]');
      for (let i = 0; i < 12; i++) await click('[data-chart-action="left"]');
      await status('No overlap in visible range');
      combined.outsideComparison = await view();
      await click('[data-chart-action="reset"]');
    }
    combined[mode] = {};
    for (const [key, expected] of Object.entries(reference.compare[mode].readings)) {
      const row = Number(key);
      await goToRow(row);
      combined[mode][key] = await readExpected(expected, `${mode}, row ${row}`);
      if (mode === 'Absolute' && row === 3) {
        const sample = await dom(() => document.querySelector('[data-inspector-comparison]').textContent);
        assert.match(sample, /Source row 0.*2026-01-12 12:00:01\.250.*Offset -0\.75 s/);
        await screenshot('compare-clock');
      }
    }
  }
  await click('[data-compare-toggle]');
  await goToRow(1);
  combined.sampleProvenance = await checkSparseComparison();
  combined.displayUnits = await checkComparisonUnits();
  await ensurePrimary();
  await goToRow(1);
  evidence.checks.compare = combined;

  async function checkComparisonUnits() {
    const primary = join(output, 'units-primary.csv');
    const comparison = join(output, 'units-comparison.csv');
    await writeFile(primary, [
      'Time,Motor Temp(°C),GPS Alt(ft),Distance(ft)',
      '12:00:00,-40,10,0', '12:00:01,20,100,5280', '12:00:02,0,80,590', '',
    ].join('\n'));
    await writeFile(comparison, [
      'Time,GPS Alt(m),Motor Temp(°F),Distance(m)',
      '12:00:00,3,0,0', '12:00:01,15.24,50,804.672', '12:00:02,28,40,300', '',
    ].join('\n'));
    await pick('Open log', primary);
    await textVisible('units-primary.csv');
    await showChannels(['Motor Temp', 'GPS Alt', 'Distance']);
    await pick('Load Compare', comparison);
    await status('Dashed');
    await goToRow(2);
    const readings = () => dom(() => Object.fromEntries(
      [...document.querySelectorAll('[data-inspector-values] .sample-value')].map(item => [
        item.querySelector('dt').textContent, ['dd', '[data-compare-reading]', '[data-compare-delta]']
          .map(selector => item.querySelector(selector)?.textContent),
      ]),
    ));
    const before = await readings();
    assert.deepEqual(before, {
      'Motor Temp': ['68 °F', '50 °F', '+18.000 °F'],
      'GPS Alt': ['100 ft', '50 ft', '+50.000 ft'],
      Distance: ['1.00 mi', '0.50 mi', '+0.50 mi'],
    });
    await button('Settings');
    try {
      await select('[data-unit=temperature]', '°C');
      await select('[data-unit=altitude]', 'm');
      await select('[data-unit=distance]', 'auto-m');
      await button('Telemetry');
      await status('Dashed');
      assert.equal(await inspectedSourceRow(), 1, 'Changing display units preserves the pinned primary row');
      assert.match(await dom(() => document.querySelector('[data-inspector-comparison]').textContent), /Source row 1\b/);
      const after = await readings();
      assert.deepEqual(after, {
        'Motor Temp': ['20 °C', '10 °C', '+10.000 °C'],
        'GPS Alt': ['30.5 m', '15.24 m', '+15.240 m'],
        Distance: ['1.6 km', '0.8 km', '+0.8 km'],
      });
      await screenshot('compare-display-units');
      return { before, after };
    } finally {
      await button('Settings');
      await click('[data-restore-units]');
      await button('Telemetry');
      await click('[data-compare-toggle]');
    }
  }

  async function checkSparseComparison() {
    const primary = join(output, 'event-primary.csv');
    const comparison = join(output, 'event-comparison.csv');
    await writeFile(primary, [
      'Date,Time,VFR(%)',
      '2026-01-12,12:00:00,40',
      '2026-01-12,12:00:10,70',
      '2026-01-12,12:00:20,80',
      '2026-01-12,12:00:30,85',
      '2026-01-12,12:00:40,90',
      '',
    ].join('\n'));
    await writeFile(comparison, [
      'Date,Time,VFR(%)',
      '2026-01-13,12:00:00,61',
      '2026-01-13,12:00:38,33',
      '2026-01-13,12:00:40,89',
      '',
    ].join('\n'));
    await pick('Open log', primary);
    await textVisible('event-primary.csv');
    await showChannels(['VFR']);
    await select('[data-compare-alignment]', 'absolute');
    await pick('Load Compare', comparison);
    await status('No overlapping samples');
    const absolute = await view();
    assert.equal(absolute.axis, 'Clock time');
    await select('[data-compare-alignment]', 'relative');
    await status('Dashed');
    await goToRow(3);
    await readExpected({ VFR: [80, 33, 47] }, 'distant elapsed match');
    const metadata = await dom(() => ({
      text: document.querySelector('[data-inspector-comparison]').textContent,
      distant: document.querySelector('[data-inspector-comparison]').classList.contains('is-distant'),
    }));
    assert.match(metadata.text, /Source row 1.*00:38 elapsed.*Offset \+18 s.*Distant match/);
    assert.equal(metadata.distant, true);
    await click('[data-compare-toggle]');
    await click('[data-chart-action="reset"]');
    await click('[data-chart-action="in"]');
    const zoom = await view();
    const min = '[data-tracks] [data-extreme="min"]';
    const max = '[data-tracks] [data-extreme="max"]';
    const extrema = () => dom((min, max) => ({
      min: document.querySelector(min).textContent,
      minTitle: document.querySelector(min).title,
      max: document.querySelector(max).textContent,
    }), min, max);
    const recording = await extrema();
    assert.equal(recording.min, 'Min 40 · pan');
    assert.match(recording.minTitle, /Whole recording.*Off-screen/);
    await select('[data-extrema-scope]', 'visible');
    const visible = await extrema();
    assert.equal(visible.min, 'Min 70');
    assert.equal(visible.max, 'Max 85');
    await click(min);
    assert.equal(await inspectedSourceRow(), 1);
    assert.deepEqual(await view(), zoom, 'Visible minimum stays in the selected view');
    await select('[data-extrema-scope]', 'recording');
    await click(min);
    assert.equal(await inspectedSourceRow(), 0);
    assert.notDeepEqual(await view(), zoom, 'Selecting an off-screen recording minimum pans to its source row');
    return { absolute, metadata, recording, visible };
  }
}

const mapSelector = '.flight-map[data-flight-map]';
const timeline = '[data-map-time]';
const markerSelect = (index) => `[data-map-marker][aria-label="Marker value ${index}"]`;

async function rangeAt(selector, fraction) {
  await dom((selector, fraction) => {
    const input = document.querySelector(selector);
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    input.value = String(min + (max - min) * fraction);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, fraction);
}

async function mapPosition(row) {
  return waitFor(() => dom((row) => {
    const marker = document.querySelector('[data-map-position]');
    if (!marker?.getClientRects().length || Number(marker.dataset.sourceRow) !== row - 1) return null;
    const position = Object.fromEntries(Object.entries(marker.dataset).filter(([, value]) => value !== '').map(([key, value]) => [key, Number(value)]));
    return { ...position, sourceRow: row };
  }, row), `Flight Map source row ${row}`);
}

async function mapCamera(mode) {
  await click(`${mapSelector} [data-camera-mode=${mode}]`);
  const expected = reference.map.runtime.cameras[mode];
  return waitFor(() => dom((selector, expected) => {
    const map = document.querySelector(selector);
    if (!map) return null;
    const pitch = Number(map.dataset.pitch);
    const bearing = Number(map.dataset.bearing);
    return Math.abs(pitch - expected.pitch) < 0.06 && Math.abs(bearing - expected.bearing) < 0.15 ? { pitch, bearing } : null;
  }, mapSelector, expected), `${mode} camera at ${expected.pitch}° pitch and ${expected.bearing}° bearing`);
}

async function settleFrames() {
  await dom(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function matchMapViewport([width, height]) {
  // A fractional desktop scale and wrapping replay controls make page size
  // an unreliable proxy for the canvas. Size only the reference stage and
  // let the app's ResizeObserver resize MapLibre, as in an ordinary window.
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: width + 120, height: height + 450, deviceScaleFactor: 1, mobile: false,
  });
  await dom((w, h) => {
    const style = document.createElement('style');
    style.id = 'qa-reference-stage';
    style.textContent = `.flight-map-stage { box-sizing: content-box; width: ${w}px; height: ${h}px; }`;
    document.head.append(style);
  }, width, height);
  await waitFor(() => dom((w, h) => {
    const viewport = document.querySelector('.flight-map-viewport');
    const canvas = viewport?.querySelector('.maplibregl-canvas');
    return viewport?.clientWidth === w && viewport.clientHeight === h &&
      canvas?.clientWidth === w && canvas.clientHeight === h;
  }, width, height), `reference Flight Map viewport ${width}×${height}`);
  await settleFrames();
}

async function matchedMapPresentation() {
  const expected = reference.map.runtime.settled_presentation;
  const pixelTolerance = 1.5;
  let observed;
  try {
    await matchMapViewport(expected.viewport);
    await mapCamera('orbit');
    await rangeAt(timeline, 2 / reference.map.timeline.durationSeconds);
    await waitFor(async () => {
      observed = await dom((selector) => {
        const map = document.querySelector(selector);
        const canvas = map.querySelector('.maplibregl-canvas');
        const marker = map.querySelector('[data-map-position]');
        const readout = map.querySelector('[data-map-readout]');
        const stageRect = canvas.getBoundingClientRect();
        const markerRect = marker.getBoundingClientRect();
        const readoutRect = readout.getBoundingClientRect();
        const readoutLabels = [...readout.querySelectorAll('dt')];
        const fields = Object.fromEntries(readoutLabels.map((label) => [label.textContent, label.nextElementSibling.textContent]));
        return {
          viewport: [canvas.clientWidth, canvas.clientHeight], zoom: Number(map.dataset.zoom),
          center: [Number(map.dataset.centerLon), Number(map.dataset.centerLat)],
          pitch: Number(map.dataset.pitch), bearing: Number(map.dataset.bearing),
          bounds: ['pathMinX', 'pathMinY', 'pathMaxX', 'pathMaxY'].map((key) => Number(map.dataset[key])),
          marker: [markerRect.left + markerRect.width / 2 - stageRect.left, markerRect.top + markerRect.height / 2 - stageRect.top],
          projectedMarker: [Number(marker.dataset.screenX), Number(marker.dataset.screenY)],
          sourceRow: Number(marker.dataset.sourceRow), exaggerated: map.querySelector('[data-map-altitude]').checked,
          readoutVisible: !readout.hidden && readoutRect.width > 0 && readoutRect.height > 0,
          readoutBox: [readoutRect.left - stageRect.left, readoutRect.top - stageRect.top, readoutRect.width, readoutRect.height],
          fields,
        };
      }, mapSelector);
      const close = (values, targets, tolerance) => values.every((value, index) => Math.abs(value - targets[index]) <= tolerance);
      return observed.sourceRow === expected.row3.row - 1 && observed.readoutVisible && observed.exaggerated &&
        close(observed.viewport, expected.viewport, 0) && close(observed.center, expected.center, 1e-6) &&
        close([observed.zoom, observed.pitch, observed.bearing], [expected.zoom, expected.pitch, expected.bearing], 0.01) &&
        close(observed.bounds, expected.bounds.visiblePath, pixelTolerance) && close(observed.marker, expected.marker, pixelTolerance) &&
        close(observed.projectedMarker, observed.marker, 0.75);
    }, 'settled 3D 5× camera, visible path bounds, and matching row-3 marker placement').catch((error) => {
      throw Error(`${error.message}. Observed: ${JSON.stringify(observed)}`);
    });
    const labels = { 'Source row': '2', Elapsed: '2 s', Altitude: '426.5 ft', 'GPS Alt(ft)': '426.5', 'Voltage(V)': '16.6', 'RSSI(dB)': '75' };
    for (const [label, value] of Object.entries(labels)) assert.equal(observed.fields[label], value, `3D readout ${label}`);
    const [x, y, width, height] = observed.readoutBox;
    assert(x >= 0 && y >= 0 && x + width <= expected.viewport[0] && y + height <= expected.viewport[1],
      'The 3D readout stays wholly inside the map stage');
    await screenshot('flight-map-3d-matched');
    return observed;
  } finally {
    await dom(() => document.getElementById('qa-reference-stage')?.remove());
    await cdp('Emulation.clearDeviceMetricsOverride');
    await settleFrames();
  }
}

async function clickGround(x, y) {
  const rect = await dom((selector) => {
    const { x, y, width, height } = document.querySelector(`${selector} .maplibregl-canvas`).getBoundingClientRect();
    return { x, y, width, height };
  }, mapSelector);
  assert(Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < rect.width && y < rect.height,
    `Projected ground point ${x},${y} should be inside the visible map ${rect.width} × ${rect.height}`);
  const position = { x: rect.x + x, y: rect.y + y, button: 'left', clickCount: 1 };
  await cdp('Input.dispatchMouseEvent', { ...position, type: 'mousePressed', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { ...position, type: 'mouseReleased', buttons: 0 });
}

async function flightMapChecks() {
  await ensurePrimary();
  await button('Flight Map');
  await waitFor(() => dom((selector) => document.querySelector(`${selector} .maplibregl-canvas`)?.getClientRects().length, mapSelector), 'visible MapLibre canvas');
  const color = '[data-map-color]';
  const basemap = '[data-map-basemap]';
  const speed = '[data-map-speed]';
  const opacity = '[data-map-opacity]';
  const initial = await dom((color, basemap, speed, opacity) => ({
    color: document.querySelector(color).selectedOptions[0].text,
    basemap: document.querySelector(basemap).selectedOptions[0].text,
    speed: Number(document.querySelector(speed).value),
    opacity: Number(document.querySelector(opacity).value),
    altitude: document.querySelector('[data-map-altitude]').checked,
    autoRange: [...document.querySelectorAll('[data-flight-map] input[type=checkbox]')].find((checkbox) =>
      [...checkbox.labels].some((label) => label.textContent.trim() === 'Auto range'))?.checked,
  }), color, basemap, speed, opacity);
  assert.match(initial.color, /^(\(?none\)?)$/i);
  assert.equal(initial.basemap, reference.map.default.basemap);
  assert.equal(initial.speed, reference.map.runtime.initial_playback_speed);
  assert.equal(initial.opacity, reference.map.default.opacity);
  assert.equal(initial.autoRange, reference.map.default.auto_range);
  assert.equal(initial.altitude, true);
  const cameras = {};
  for (const mode of ['top', 'ground', 'orbit']) cameras[mode] = await mapCamera(mode);

  await select(color, 'RSSI(dB)');
  await waitFor(() => dom((min, max) => {
    const text = document.querySelector('[data-map-legend]')?.innerText;
    return text?.includes(min) && text.includes(max);
  }, reference.map.legend.minLabel, reference.map.legend.maxLabel), 'RSSI auto range legend');
  for (const [index, channel] of ['Voltage(V)', 'RSSI(dB)', 'GPS Alt(ft)'].entries()) {
    await select(markerSelect(index + 1), channel);
  }
  await rangeAt(timeline, 2 / reference.map.timeline.durationSeconds);
  const third = await mapPosition(3);
  const expected = reference.map.points.find(({ row }) => row === 3);
  sameNumber(third.lat, expected.lat, 'Latitude at 2 s');
  sameNumber(third.lon, expected.lon, 'Longitude at 2 s');
  sameNumber(third.altitude, expected.alt, 'Source altitude at 2 s');
  const height = expected.alt - reference.map.altitude.baseMeters;
  sameNumber(third.renderedAltitude, height * reference.map.altitude_scale + reference.map.altitude_floor, 'Rendered 5× altitude at 2 s');
  const readout = await waitFor(() => dom(() => {
    const text = document.querySelector('[data-map-readout]')?.innerText;
    return text && ['16.6', '75', '426.5 ft'].every((value) => text.includes(value)) ? text : null;
  }), 'three map marker readings at 2 s');
  await click('[data-map-altitude]');
  const trueAltitude = await waitFor(async () => {
    const sample = await mapPosition(3);
    return Math.abs(sample.renderedAltitude - (height + reference.map.altitude_floor)) < 1e-6 ? sample.renderedAltitude : null;
  }, 'true 1× altitude at 2 s');
  await mapCamera('top');
  sameNumber((await mapPosition(3)).renderedAltitude, trueAltitude, 'True-scale height is retained across cameras');
  await mapCamera('orbit');
  await click('[data-map-altitude]');
  const settledPresentation = await matchedMapPresentation();

  await button('Telemetry');
  const expectedSourceRow = reference.map.runtime.cursor.row - 1;
  await waitFor(async () => await inspectedSourceRow() === expectedSourceRow,
    `map scrub synchronizing telemetry source row ${expectedSourceRow}`);
  await button('Flight Map');
  await select(speed, '10');
  await click('[data-map-play]');
  await mapPosition(reference.map.runtime.final_row);
  await waitFor(() => dom(() => document.querySelector('[data-map-play]')?.textContent.trim() === 'Play'), 'playback stopping after final row');

  await mapCamera('top');
  const ground = [];
  for (const row of [1, 3, 5]) {
    const point = reference.map.points.find((candidate) => candidate.row === row);
    await rangeAt(timeline, point.elapsedSeconds / reference.map.timeline.durationSeconds);
    await settleFrames();
    const position = await mapPosition(row);
    ground.push([position.groundX, position.groundY]);
  }
  await button('Measure');
  for (const [x, y] of ground) await clickGround(x, y);
  const distance = await waitFor(() => dom(() => {
    const measurement = document.querySelector('[data-map-measurement]');
    return Number(measurement.dataset.pointCount) === 3 ? Number(measurement.dataset.meters) : null;
  }), 'three-point ground distance');
  sameNumber(distance, reference.map.runtime.measurement.meters, 'Matching ground measurement (includes pointer rounding)', 1.0);
  await screenshot('ground-measurement');
  const mapUnits = () => dom(() => {
    const measurement = document.querySelector('[data-map-measurement]');
    const readout = document.querySelector('[data-map-readout]');
    const fields = Object.fromEntries([...readout.querySelectorAll('dt')].map(el => [el.textContent, el.nextElementSibling.textContent]));
    return { distance: measurement.value, meters: Number(measurement.dataset.meters), fields,
      scale: document.querySelector('[data-flight-map] .maplibregl-ctrl-scale').textContent };
  });
  const imperial = await mapUnits();
  assert.equal(imperial.distance, (distance / 0.3048).toFixed(1) + ' ft');
  assert.match(imperial.scale, / ft$/);
  await click('[data-nav="settings"]');
  await select('[data-unit="distance"]', 'auto-m');
  await select('[data-unit="altitude"]', 'm');
  await button('Flight Map');
  await waitFor(() => dom(() => document.querySelector('[data-map-measurement]')?.getClientRects().length), 'measurement visible on return');
  const metric = await mapUnits();
  assert.equal(metric.meters, distance, 'Changing distance preserves all measurement points');
  assert.equal(metric.distance, distance.toFixed(1) + ' m');
  assert.match(metric.scale, / m$/);
  assert.equal(metric.fields['Source row'], imperial.fields['Source row']);
  assert.equal(metric.fields.Altitude, '125 m');
  assert.equal(metric.fields['GPS Alt(m)'], '125');
  evidence.checks.mapUnits = { imperial, metric };
  await button('Undo', `${mapSelector} button`);
  await waitFor(() => dom(() => /\b6[23]\.\d\s*m\b/.test(document.querySelector('[data-map-measurement]')?.innerText)), 'shorter measurement after Undo');
  await button('Clear', `${mapSelector} button`);
  await waitFor(() => dom(() => /\b0\.0\s*m\b/.test(document.querySelector('[data-map-measurement]')?.innerText)), 'empty measurement after Clear');
  await click('[data-nav="settings"]');
  await click('[data-restore-units]');
  await button('Flight Map');
  await waitFor(() => dom(() => document.querySelector('[data-map-measurement]')?.innerText === '0.0 ft'), 'distance default restored');
  await select(basemap, 'imagery');
  await rangeAt(opacity, 0.45);
  const afterBasemap = await mapPosition(5);
  sameNumber(afterBasemap.lat, reference.map.points.find(({ row }) => row === 5).lat, 'Cursor remains after basemap switch');
  assert.equal(await dom((selector) => Number(document.querySelector(selector).dataset.pitch), mapSelector), 0);

  evidence.checks.flightMap = { initial, cameras, third, trueAltitude, readout, distance,
    measurementReference: reference.map.runtime.measurement.meters, afterBasemap, settledPresentation };

  await button('Telemetry');
  await waitFor(() => dom(() => document.querySelector('[data-tracks] .u-over')?.getClientRects().length),
    'visible telemetry plot after leaving the map');
  await settleFrames();
  const chart = await waitFor(() => dom(() => {
    const element = document.querySelector('[data-tracks] .u-over');
    if (!element?.getClientRects().length) return null;
    const { x, y, width, height } = element.getBoundingClientRect();
    if (document.elementFromPoint(x + width / 4, y + height / 2) !== element) return null;
    return { x, y, width, height };
  }), 'visible telemetry plot for the matched chart zoom');
  const y = chart.y + chart.height / 2;
  const start = chart.x + chart.width * 0.25;
  const end = chart.x + chart.width * 0.75;
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: start, y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: end, y, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end, y, button: 'left', buttons: 0, clickCount: 1 });
  await waitFor(() => dom(() => document.querySelector('[data-range]')?.classList.contains('is-zoomed')),
    'chart zoom before opening Flight Map');
  await button('Flight Map');
  const oldScope = reference.map.runtime.chart_scope;
  const afterZoom = await waitFor(() => dom((range, expected) => {
    const map = document.querySelector(range);
    const actual = [Number(map.dataset.rangeMin), Number(map.dataset.rangeMax)];
    return actual.every((value, index) => Math.abs(value - expected[index]) < 0.06) ? actual : null;
  }, mapSelector, oldScope), 'Flight Map using the chart zoom bounds');
  evidence.checks.flightMap.chartScope = afterZoom;
}

async function packedGpsAltitudeChecks() {
  await button('Flight Map');
  await pick('Open log', join(fixtures, 'packed-gps-altitude.csv'));
  await textVisible('packed-gps-altitude.csv');
  const orbit = `${mapSelector} [data-camera-mode=orbit]`;
  await click(orbit);
  await waitFor(() => dom((selector, orbit) => {
    const map = document.querySelector(selector);
    return document.querySelector(orbit)?.getAttribute('aria-pressed') === 'true' &&
      Math.abs(Number(map.dataset.pitch) - 54) < 0.06;
  }, mapSelector, orbit), '3D camera for the packed GPS recording');
  if (await dom(() => document.querySelector('[data-map-altitude]').checked)) await click('[data-map-altitude]');
  await rangeAt(timeline, 0);
  await settleFrames();
  const low = await mapPosition(1);
  await rangeAt(timeline, 0.5);
  await settleFrames();
  const high = await mapPosition(2);
  sameNumber(low.altitude, 100.584, 'GPS altitude at 330 ft');
  sameNumber(high.altitude, 131.064, 'GPS altitude at 430 ft');
  sameNumber(high.renderedAltitude - low.renderedAltitude, 30.48, '1× altitude rise in meters');
  const screenRise = (high.groundY - high.screenY) - (low.groundY - low.screenY);
  assert(screenRise > 8, `1× path should rise visibly in 3D, got ${screenRise} pixels`);
  const peakPixel = await dom((screenX, screenY) => {
    const canvas = document.querySelector('.flight-map-path');
    const x = Math.round(screenX * canvas.width / canvas.clientWidth);
    const y = Math.round(screenY * canvas.height / canvas.clientHeight);
    return Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data);
  }, high.screenX, high.screenY);
  assert(peakPixel[1] > 180 && peakPixel[3] > 210, 'The 1× path canvas paints the elevated point');
  await screenshot('flight-map-3d-1x-packed-gps-altitude');
  evidence.checks.packedGpsAltitude = { low, high, screenRise, peakPixel };
}

async function flightMapRangeChecks() {
  async function openRecording(filename) {
    await pick('Open log', join(fixtures, filename));
    await waitFor(() => dom((name) => document.querySelector('[data-flight-map] h2')?.textContent === name, filename),
      `Flight Map showing ${filename}`);
  }

  async function readScale(channel) {
    return waitFor(() => dom((channel) => {
      const legend = document.querySelector('[data-map-legend]');
      if (!legend?.getClientRects().length || legend.querySelector('strong').textContent !== channel) return null;
      return {
        auto: document.querySelector('[data-map-auto]').checked,
        fields: ['min', 'max'].map((name) => document.querySelector(`[data-map-${name}]`).valueAsNumber),
        legend: [...legend.querySelectorAll('span')].map((item) => item.textContent).filter(Boolean).map(Number),
      };
    }, channel), `${channel} color legend`);
  }

  await button('Flight Map');
  await openRecording('feet-altitude.csv');
  await select('[data-map-color]', 'GPS Alt(ft)');
  const initial = await readScale('GPS Alt(ft)');
  assert.equal(initial.auto, true);
  assert.deepEqual(initial.legend, [330, 340]);
  await rangeAt(timeline, 0);
  await click('[data-map-auto]');
  await click('[data-map-midpoint-enabled]');
  await dom(() => {
    for (const [name, value] of [['min', 300], ['max', 500], ['midpoint', 380]]) {
      const input = document.querySelector(`[data-map-${name}]`);
      input.valueAsNumber = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  const fixed = await readScale('GPS Alt(ft)');
  assert.deepEqual(fixed, { auto: false, fields: [300, 500], legend: [300, 380, 500] });
  await click('[data-nav="settings"]');
  await select('[data-unit="altitude"]', 'm');
  await button('Flight Map');
  const converted = await readScale('GPS Alt(m)');
  assert.deepEqual(converted, { auto: false, fields: [91.4, 152.4], legend: [91.4, 115.8, 152.4] });
  await click('[data-nav="settings"]');
  await select('[data-unit="altitude"]', 'recorded');
  await button('Flight Map');
  assert.deepEqual(await readScale('GPS Alt(ft)'), fixed, 'As recorded restores the source feet without losing any bounds');
  assert.match(await dom(() => document.querySelector('[data-map-readout]').innerText), /330 ft/);
  await click('[data-nav="settings"]');
  await click('[data-restore-units]');
  await button('Flight Map');

  // The second recording moves GPS Alt(ft) to a different column and reaches 430 ft.
  await openRecording('packed-gps-altitude.csv');
  const reopened = await readScale('GPS Alt(ft)');
  assert.deepEqual(reopened, fixed, 'Same sensor and units retain the fixed scale and midpoint');

  // The third recording has GPS Alt(m) only.
  await openRecording('primary.csv');
  const reset = await waitFor(() => dom(() => {
    const notice = document.querySelector('[data-map-range-notice]');
    if (!notice?.getClientRects().length || !notice.innerText) return null;
    return { message: notice.innerText, auto: document.querySelector('[data-map-auto]').checked,
      midpoint: document.querySelector('[data-map-midpoint-enabled]').checked };
  }), 'visible range reset notice after switching altitude units');
  assert.match(reset.message, /GPS Alt\(ft\)/);
  assert.match(reset.message, /Auto range/i);
  assert.equal(reset.auto, true);
  assert.equal(reset.midpoint, false);
  await select('[data-map-color]', 'GPS Alt(ft)');
  const meters = await readScale('GPS Alt(ft)');
  assert.equal(meters.auto, true);
  assert.deepEqual(meters.legend, [328.1, 426.5]);
  await click('[data-map-auto]');
  await select('[data-map-color]', 'Voltage(V)');
  const volts = await readScale('Voltage(V)');
  assert.equal(volts.auto, true, 'Switching channels in the same recording restores Auto');
  assert.deepEqual(volts.legend, [15.9, 17]);
  assert.match(await dom(() => document.querySelector('[data-map-range-notice]').innerText), /Auto range/i);
  evidence.checks.flightMapRange = { initial, fixed, converted, reopened, reset, meters, volts };
}

async function mapObservationChecks() {
  await pick('Open log', join(fixtures, 'replay-gps-gaps.csv'));
  await button('Flight Map');
  await waitFor(() => dom(() => {
    const map = document.querySelector('[data-flight-map]');
    const time = map?.querySelector('[data-map-time]');
    return map?.querySelector('h2')?.textContent === 'replay-gps-gaps.csv'
      && time?.max === '7' && !time.disabled;
  }), 'GPS gap recording ready to scrub');
  await select('[data-map-basemap]', 'offline');
  await select(markerSelect(1), 'RSSI(dB)');
  const observations = [];
  for (const [row, gps, altitude, hasMarker] of [
    [0, 'Before first GPS fix', 'Unavailable', false],
    [1, 'Recorded fix', '328.1 ft', true],
    [3, 'Estimated between GPS fixes', '393.7 ft', true],
    [4, 'Estimated between GPS fixes', '426.5 ft (estimated)', true],
    [6, 'Recorded fix', 'Unavailable', true],
    [7, 'After last GPS fix', 'Unavailable', false],
  ]) {
    await rangeAt(timeline, row / 7);
    const observation = await waitFor(() => dom((row, hasMarker) => {
      const readout = document.querySelector('[data-map-readout]');
      const marker = document.querySelector('[data-map-position]');
      if (!marker || !readout?.getClientRects().length || Number(marker.dataset.sourceRow) !== row
        || marker.hidden === hasMarker) return null;
      const values = Object.fromEntries([...readout.querySelectorAll('dt')].map(label =>
        [label.textContent, label.nextElementSibling.textContent]));
      if (!values['RSSI(dB)'] || values['RSSI(dB)'] === '—') return null;
      return { values, hasMarker: !marker.hidden, estimated: marker.hasAttribute('data-estimated') };
    }, row, hasMarker), 'readout for replay row ' + row);
    assert.equal(observation.values['Source row'], String(row));
    assert.equal(observation.values.Elapsed, row + ' s');
    assert.equal(observation.values['GPS position'], gps);
    assert.equal(observation.values.Altitude, altitude);
    assert.equal(observation.values['RSSI(dB)'], String(90 - row));
    assert.equal(observation.hasMarker, hasMarker);
    assert.equal(observation.estimated, gps.startsWith('Estimated'));
    observations.push(observation);
  }
  evidence.checks.mapObservations = observations;
}

async function mapPauseChecks() {
  await rangeAt(timeline, 3 / 7);
  await select('[data-map-speed]', '0.25');
  await click('[data-map-play]');
  const readPlayback = () => dom(() => ({
    elapsed: Number(document.querySelector('[data-map-elapsed]').dataset.seconds),
    row: Number(document.querySelector('[data-map-position]').dataset.sourceRow),
    control: document.querySelector('[data-map-play]').textContent,
  }));
  await waitFor(async () => {
    const playback = await readPlayback();
    return playback.control === 'Pause' && playback.elapsed > 3.025;
  }, 'slow Flight Map replay advances');
  await button('Telemetry');
  const paused = await waitFor(async () => {
    const playback = await readPlayback();
    return playback.control === 'Play' ? playback : null;
  }, 'replay pauses on leaving Flight Map');
  await waitFor(async () => await inspectedSourceRow() === paused.row, 'Telemetry retains the last replay sample');
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(await inspectedSourceRow(), paused.row);
  await button('Flight Map');
  await settleFrames();
  assert.deepEqual(await readPlayback(), paused);
  await button('Telemetry');
  await click('[data-next]');
  await waitFor(async () => await inspectedSourceRow() === paused.row + 1, 'pilot can select another sample');
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(await inspectedSourceRow(), paused.row + 1);
  assert.deepEqual(await readPlayback(), paused);
  await button('Flight Map');
  await waitFor(async () => (await readPlayback()).row === paused.row + 1, 'map follows the newly inspected sample');
  const returned = await readPlayback();
  assert.equal(returned.control, 'Play');
  evidence.checks.mapPause = { paused, returned };
}

async function feetAndEmptyMapChecks() {
  await button('Flight Map');
  await pick('Open log', join(fixtures, 'feet-altitude.csv'));
  await textVisible('feet-altitude.csv');
  await mapCamera('top');
  if (!await dom(() => document.querySelector('[data-map-altitude]').checked)) await click('[data-map-altitude]');
  await rangeAt(timeline, 0);
  const below = await mapPosition(1);
  await rangeAt(timeline, 0.5);
  await settleFrames();
  const above = await mapPosition(2);
  const exaggeratedRise = above.renderedAltitude - below.renderedAltitude;
  sameNumber(exaggeratedRise, 15.24, '10 ft rise normalized to meters and exaggerated 5×');

  async function checkScreenHeight(sample, description) {
    const [zoom, pitch] = await dom((selector) => {
      const map = document.querySelector(selector);
      return [Number(map.dataset.zoom), Number(map.dataset.pitch)];
    }, mapSelector);
    const pixelsPerMeter = Math.max(0.12, Math.min(2, 2 ** (zoom - 17) * 0.55)) * Math.max(0.25, Math.sin(pitch * Math.PI / 180));
    const actual = sample.groundY - sample.screenY;
    sameNumber(actual, sample.renderedAltitude * pixelsPerMeter, description, 0.75);
    return actual;
  }
  const exaggeratedScreenHeight = await checkScreenHeight(above, '5× screen height uses meters after converting the source feet');
  await select(markerSelect(1), 'GPS Alt(ft)');
  await waitFor(() => dom(() => {
    const readout = document.querySelector('[data-map-readout]');
    const feet = [...readout.querySelectorAll('dt')].find((label) => label.textContent === 'GPS Alt(ft)');
    return !readout.hidden && feet?.nextElementSibling.textContent === '340';
  }), 'original feet in the map readout');
  await click('[data-map-altitude]');
  await settleFrames();
  const trueRise = await waitFor(async () => {
    const sample = await mapPosition(2);
    const rise = sample.renderedAltitude - below.renderedAltitude;
    return Math.abs(rise - 3.048) < 1e-6 ? rise : null;
  }, '10 ft rise normalized to meters at true scale');
  const trueScreenHeight = await checkScreenHeight(await mapPosition(2), '1× screen height uses meters after converting the source feet');
  evidence.checks.feet = { rawValues: reference.map.feet.points, rustyExaggeratedRiseMeters: exaggeratedRise,
    rustyTrueRiseMeters: trueRise, sloppyExaggeratedRiseMeters: reference.map.feet.exaggerated10ft_rise_render_meters,
    exaggeratedScreenHeight, trueScreenHeight };

  await pick('Open log', join(library, 'Beacon Trainer', 'no-gps.csv'));
  await textVisible('no-gps.csv');
  await waitFor(() => dom((selector) => {
    const map = document.querySelector(selector);
    return map && !map.querySelector('.maplibregl-canvas') && /GPS|location/i.test(map.innerText);
  }, mapSelector), 'empty map for a log without GPS');
  evidence.checks.noGps = true;
}

async function migrationChecks() {
  await button('Library');
  await pick('Import Sloppy database', legacy);
  await waitFor(() => dom(() => /2\s+(?:flying\s+)?sites?\b/i.test(document.body.innerText) &&
    /2\s+(?:saved\s+|review\s+|remembered\s+)*decisions?\b/i.test(document.body.innerText)), 'initial database import status');
  await pick('Import Sloppy database', legacy);
  await waitFor(() => dom(() => /4\s+(?:already\s+|previously\s+)?(?:existed|exist|existing|imported|skipped)\b/i.test(document.body.innerText)), 'repeat database import status');
  assert.deepEqual(await readFile(legacy), legacyBefore, 'Legacy database remained byte-for-byte unchanged');
  const path = join(process.env.APPDATA, 'io.github.doppleganger53.rustylogexplorer.portable', 'rusty-state.sqlite3');
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const sites = db.prepare('select name, notes, active from flying_sites order by legacy_id').all().map(Object.values);
    assert.deepEqual(sites, [
      ['Synthetic Practice Field', 'Ask before setting up flags.\nSynthetic note.', 1],
      ['Retired Field', 'Retained site note.', 0],
    ]);
    const decisions = db.prepare('select candidate_id, decision from review_decisions order by candidate_id').all().map(Object.values);
    assert.deepEqual(decisions, [['accept-id', 'accept'], ['reject-id', 'reject']]);
    evidence.checks.migration = { sites, decisions, repeatWasIdempotent: true, sourceUnchanged: true };
  } finally {
    db.close();
  }
}

try {
  await session.start();
  session.on('Fetch.requestPaused', async ({ requestId }) => {
    try {
      await cdp('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body: tileGray,
        responseHeaders: [
          { name: 'Content-Type', value: 'image/png' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ],
      });
    } catch (error) {
      if (!String(error.message).includes('Invalid InterceptionId')) throw error;
    }
  });
  await cdp('Fetch.enable', { patterns: ['tile.openstreetmap.org', 'imagery.nationalmap.gov', 'gibs.earthdata.nasa.gov']
    .map((host) => ({ urlPattern: 'https://' + host + '/*' })) });
  evidence.errors = {};
  const cases = { library: libraryChecks, compare: compareChecks, flightMap: flightMapChecks,
    packedGpsAltitude: packedGpsAltitudeChecks, feetAndEmptyMap: feetAndEmptyMapChecks, flightMapRange: flightMapRangeChecks,
    mapObservations: mapObservationChecks, mapPause: mapPauseChecks,
    migration: migrationChecks,
    appearance: () => appearanceChecks({ cdp, dom, button, waitFor, screenshot, evidence }),
    preview: () => previewChecks(session, inputs, evidence),
    measurements: () => measurementChecks(session, inputs, evidence),
    checkedComparison: () => checkedComparisonChecks(session, inputs, evidence),
    units: () => displayUnitChecks(session, inputs, evidence),
    catalog: () => catalogChecks(session, inputs, evidence),
    archive: () => archiveChecks(session, inputs, evidence) };
  for (const [name, check] of Object.entries(cases)) {
    try {
      await check();
      console.log(`Verified ${name} in NSIS build ${revision}`);
    } catch (error) {
      evidence.errors[name] = error.stack;
      console.error(name, error);
      try {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 });
        await screenshot(`failure-${name}`);
        await writeFile(join(output, `failure-${name}.txt`), await dom(() => document.body.innerText), 'utf8');
      } catch (diagnosticError) {
        evidence.errors[`${name} diagnostics`] = String(diagnosticError);
      }
    }
  }
  if (Object.keys(evidence.errors).length) process.exitCode = 1;
} catch (error) {
  evidence.error = error.stack;
  if (session.isConnected()) {
    try {
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(output, 'failure.png'), Buffer.from(data, 'base64'));
      await writeFile(join(output, 'failure-content.txt'), await dom(() => document.body.innerText), 'utf8');
    } catch (diagnosticError) {
      evidence.diagnosticError = String(diagnosticError);
    }
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  try {
    await session.close();
  } catch (error) {
    evidence.policyCleanupError = String(error);
    console.error(error);
    process.exitCode = 1;
  }
  await writeFile(join(output, 'library.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
}

if (!evidence.error && !evidence.errors.archive && !evidence.policyCleanupError) {
  await waitFor(() => {
    try { process.kill(session.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  }, 'first Library process to exit');
  evidence.restart = {};
  const next = await createPackagedSession({ ...launchOptions, evidence: evidence.restart });
  try {
    await next.start();
    if (!evidence.errors.units) await displayUnitRestartChecks(next, evidence);
    await archiveRestartChecks(next, inputs, evidence);
    if (!evidence.errors.preview) await previewRestartChecks(next, inputs, evidence);
    if (!evidence.errors.catalog) await catalogRestartChecks(next, inputs, evidence);
    console.log('Verified Library state after restarting the packaged app');
  } catch (error) {
    evidence.errors.restart = error.stack;
    if (next.isConnected()) {
      await next.screenshot('failure-restart');
      await writeFile(join(output, 'failure-restart.txt'), await next.dom(() => document.body.innerText));
    }
    throw error;
  } finally {
    await next.close();
    await writeFile(join(output, 'library.json'), JSON.stringify(evidence, null, 2) + '\n');
  }
}
