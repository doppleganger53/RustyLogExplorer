import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';
import { choose, openPreviewLibrary } from './preview.mjs';

const defaults = ['auto-ft', 'ft', 'mph', 'PSI', '°F'];
const choices = ['auto-m', 'm', 'km/h', 'kPa', '°C'];
const selected = session => session.dom(() => [...document.querySelectorAll('[data-settings] select')].map(el => el.value));
const saved = session => waitFor(() => session.dom(() =>
  document.querySelector('[data-unit-status]').textContent === 'Saved'), 'units written to SQLite');

async function settings(session) {
  await session.button('Settings');
  await waitFor(() => session.dom(() => !document.querySelector('[data-settings]').hidden &&
    !document.querySelector('[data-unit-controls]').disabled), 'display preferences loaded');
}

async function pinned(session) {
  return waitFor(() => session.dom(() => {
    const text = selector => document.querySelector(selector)?.textContent;
    if (document.querySelector('[data-telemetry]').hidden || document.querySelector('[data-tracks]').inert ||
        text('[data-inspector-row]') !== 'Source row 1' || text('[data-inspector-status]') !== 'Pinned') return null;
    const values = Object.fromEntries([...document.querySelectorAll('[data-inspector-values] dt')]
      .map(dt => [dt.textContent, dt.nextElementSibling.textContent]));
    const channels = [...document.querySelectorAll('.channel-visibility input:checked')]
      .map(box => box.parentElement.querySelector('.channel-label').textContent);
    return Object.keys(values).length === 5 ? { channels, values } : null;
  }), 'five selected channels at the original pinned source row');
}

export async function displayUnitChecks(session, inputs, evidence) {
  const { button, dom, click, select, screenshot } = session;
  const fixture = [
    'Date,Time,Altitude(ft),VSpd(ft/s),GPS speed(mph),Tank pressure(bar),Motor Temp(°F)',
    '2026-08-01,12:00:00,0,0,0,1.1234567890123,-4',
    '2026-08-01,12:00:01,100,-10,10,1,286',
    '2026-08-01,12:00:02,50,10,20,2,300',
  ].join('\n');
  const folder = 'Unit fixtures';
  const create = async (folder, name) => {
    const path = join(inputs, folder, name);
    await mkdir(path, { recursive: true });
    const file = join(path, name + '.csv');
    await writeFile(file, fixture);
    return file;
  };
  const file = await create(folder, 'Trainer');
  await create('Another library', 'Glider');
  await openPreviewLibrary(session, inputs, folder, 1);
  await choose(session, 'Trainer.csv');
  const card = '[data-preview-metrics] [data-metric="max:Altitude(ft)"]';
  const preview = (key = 'max:Altitude(ft)') => dom(key => [
    document.querySelector(`[data-preview-metrics] [data-metric="${key}"] [data-value]`).textContent,
    document.querySelector(`[data-plot-markers] [data-extreme="${key}"]`).textContent,
    document.querySelector('[data-plot-reading]').textContent.trim(),
  ], key);
  await click(card);
  const result = evidence.checks.units = { original: await preview() };
  assert.deepEqual(result.original.slice(0, 2), ['100 ft', '100 ft']);
  await click('[data-preview-metrics] [data-open-extreme="max:Altitude(ft)"]');
  await waitFor(() => dom(() => document.querySelector('[data-inspector-row]').textContent === 'Source row 1' &&
    document.querySelector('[data-file-title]').textContent === 'Trainer.csv'), 'open altitude extreme');
  await dom(() => {
    for (const box of document.querySelectorAll('.channel-visibility input:not(:checked)')) box.click();
  });
  // Adding channels can reset the cursor. Pin again via the summary before testing settings.
  await click('[data-recording-summary]');
  await click('[data-summary-readings] [data-metric="max:Altitude(ft)"]');
  result.before = await pinned(session);
  assert.equal(result.before.values.Altitude, '100 ft');
  assert.equal(result.before.values.VSpd, '-10 ft/s');
  assert.equal(result.before.values['Motor Temp'], '286 °F');
  await settings(session);
  assert.deepEqual(await selected(session), defaults);
  for (const [i, key] of ['distance', 'altitude', 'speed', 'pressure', 'temperature'].entries()) {
    await select('[data-unit=' + key + ']', choices[i]);
  }
  await saved(session);
  assert.match(await dom(() => document.querySelector('#unit-altitude-hint').textContent), /m\/s/);
  await screenshot('settings-display-units');
  await button('Telemetry');
  result.after = await pinned(session);
  assert.deepEqual(result.after.channels, result.before.channels);
  assert.deepEqual(result.after.values, {
    Altitude: '30.48 m', VSpd: '-3.048 m/s', 'GPS speed': '16.0934 km/h',
    'Tank pressure': '100 kPa', 'Motor Temp': '141.1 °C',
  });
  await screenshot('telemetry-display-units');
  await button('Library');
  await click(card);
  result.converted = await preview();
  assert.deepEqual(result.converted.slice(0, 2), ['30.48 m', '30.48 m']);
  assert.match(result.converted[2], /30\.48 m$/);
  await click('[data-edit-metrics]');
  await select('[data-metric-choices] select:first-child', 'max:Motor Temp(°F)');
  await click('[data-save-metrics]');
  await waitFor(() => dom(() => document.querySelector('[data-preview-settings]').hidden &&
    document.querySelector('[data-plot-markers] [data-extreme="max:Motor Temp(°F)"]') !== null), 'temperature peak loaded');
  await click('[data-preview-metrics] [data-metric="max:Motor Temp(°F)"]');
  result.temperature = await preview('max:Motor Temp(°F)');
  assert.deepEqual(result.temperature.slice(0, 2), ['148.9 °C', '148.9 °C']);
  assert.match(result.temperature[2], /148\.9 °C$/);
  await openPreviewLibrary(session, inputs, 'Another library', 1);
  await choose(session, 'Glider.csv');
  await click(card);
  assert.deepEqual(await preview(), result.converted);
  assert.equal(await readFile(file, 'utf8'), fixture);
}

export async function displayUnitRestartChecks(session, evidence) {
  await settings(session);
  const result = evidence.checks.units;
  result.restarted = await selected(session);
  assert.deepEqual(result.restarted, choices);
  await session.click('[data-restore-units]');
  await saved(session);
  result.restored = await selected(session);
  assert.deepEqual(result.restored, defaults);
}
