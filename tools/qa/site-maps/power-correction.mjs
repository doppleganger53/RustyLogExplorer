import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const rssi = 'RSSI 2.4G(dB)';
const receivedPower = 'RSSI (dBm)';
const milliwatts = 'Tx Power(mW)';
const watts = 'Tx Power (W)';
const voltage = 'Voltage(V)';
const controls = [
  'Rudder', 'Elevator', 'Throttle', 'Aileron', 'Pot1', 'Pot2', 'Ext1', 'Ext2', 'Pot3',
  'Slider left', 'Slider right', 'SA', 'SB', 'SC', 'SD', 'SE', 'SF', 'SG', 'SH', 'SI', 'SJ', 'LS1',
  ...Array.from({ length: 64 }, (_, i) => 'CH' + (i + 1)),
];

async function makeRecording(root) {
  const aircraft = join(root, 'Power Correction Test');
  await mkdir(aircraft, { recursive: true });
  const header = ['Date', 'Time', 'GPS Lat', 'GPS Lon', 'GPS Alt(m)', rssi, receivedPower, milliwatts, watts, voltage, ...controls];
  const samples = [[-70, 10, 0.01], [-60, 100, 0.1], [-70, 0, 0], [-70, -1, -0.001], [-70, '', '']];
  const rows = samples.map(([signal, mw, w], i) =>
    ['2026-02-03', '10:00:0' + i, 0.125, -140.25, 8, signal, signal, mw, w, 12, ...controls.map(() => i % 2)]);
  await writeFile(join(aircraft, 'flight-2026-02-03.csv'), [header, ...rows].map(row => row.join(',')).join('\n') + '\n');
}

export async function checkPowerCorrection(browser, invoke, root) {
  await makeRecording(root);
  const snapshot = await invoke('site_index', { path: root });
  assert.equal(snapshot.sites.length, 1);
  const [site] = snapshot.sites;
  const indexed = site.records[0].channels;
  assert.deepEqual(indexed, ['GPS Alt(m)', rssi, receivedPower, milliwatts, watts, voltage]);
  const combined = (channel, reference, heightSource) => invoke('site_combined', {
    revision: snapshot.revision, siteId: site.id,
    query: { dateFrom: '2026-02-03', dateTo: '2026-02-03', channel, reference, mode: 'db_power', edge: 5, heightSource },
  });
  await assert.rejects(() => combined(rssi, voltage), /power reference measured in mW or W/);
  await assert.rejects(() => combined(rssi, receivedPower, 'gps'), /power reference measured in mW or W/);

  const native = [];
  for (const [channel, reference] of [[rssi, milliwatts], [rssi, watts], [receivedPower, watts]]) {
    const ground = await combined(channel, reference);
    assert.equal(ground.telemetry_unit, 'dB');
    assert.match(ground.telemetry_label, channel === rssi ? /\/ 1 mW/ : /gain in dB/);
    assert.deepEqual(ground.cells.map(cell => [cell.value, cell.sample_count, cell.flight_count]), [[-80, 3, 1]]);
    assert.equal(ground.invalid_reference_sample_count, 2);
    const volume = await combined(channel, reference, 'gps');
    assert.deepEqual(volume.cubes, [[0, 0, 1, -80, 3, 1]]);
    native.push({ channel, reference, label: ground.telemetry_label, unit: ground.telemetry_unit,
      ground: ground.cells, invalidReferences: ground.invalid_reference_sample_count, volume: volume.cubes });
  }

  const { button, click, select, dom, screenshot } = browser;
  await button('Library');
  await browser.pick('Open library', root);
  await button('Site maps');
  await click('[data-site-heatmap-view]');
  for (const name of ['normalization-settings', 'display-settings']) {
    const section = `[data-site-${name}]`;
    if (!await dom(selector => document.querySelector(selector).open, section)) {
      await click(section + ' summary');
    }
  }
  await select('[data-site-channel]', rssi);
  await select('[data-site-basemap]', 'offline');
  if (!await dom(() => document.querySelector('[data-site-normalize]').checked)) {
    await click('[data-site-normalize]');
  }
  await select('[data-site-reference]', voltage);
  const choices = await dom(() => ['[data-site-channel]', '[data-site-reference]'].map(selector =>
    [...document.querySelector(selector).options].map(option => option.value)));
  for (const options of choices) {
    assert(options.includes(milliwatts));
    assert.deepEqual(options.filter(name => controls.includes(name)), []);
  }
  await select('[data-site-normalization-mode]', 'db_power');
  await select('[data-site-grid]', '5');
  const invalidStatus = await dom(() => {
    const status = document.querySelector('[data-site-status]');
    return status.getClientRects().length && status.textContent;
  });
  assert.match(invalidStatus, /power reference measured in mW or W/);
  assert.equal(await dom(() => document.querySelector('[data-site-generate]').disabled), true);
  await screenshot('combined-power-correction-invalid-reference');

  await select('[data-site-reference]', milliwatts);
  await button('Generate heatmap');
  const legend = await waitFor(() => dom(() => {
    const state = window.__rustySitesQa.getState();
    const label = document.querySelector('[data-site-result-normalization]').textContent;
    if (!state.ready || state.cells.length !== 1 || !label.includes('/ 1 mW')) return null;
    return {
      cell: state.cells[0], label,
      low: document.querySelector('[data-site-low]').textContent,
      high: document.querySelector('[data-site-high]').textContent,
    };
  }), 'power-corrected cell and dB color scale');
  assert.deepEqual(legend.cell, [0, 0, -80, 3, 1]);
  assert.deepEqual([legend.low, legend.high], ['-81 dB', '-79 dB']);
  assert.match(legend.label, /^dB power correction · /);
  await click('[data-site-normalization-settings] summary');
  await click('[data-site-display-settings] summary');
  assert.equal(await dom(() => document.querySelector('[data-site-result-normalization]').innerText), legend.label);
  await screenshot('combined-power-corrected-db');
  return { indexed, native, visible: { choices, invalidStatus, legend } };
}
