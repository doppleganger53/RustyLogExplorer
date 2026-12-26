import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Extend a known synthetic flight in the disposable writer tree only. Keep
// the frozen comparison inputs and their source-unit expectations untouched.
export async function verifyLogbookUnits({
  browser, library, logbooks, template, waitUi, ready, selectAircraft, review, displayedBook, exportBook,
}) {
  const readings = {
    'Pressure(hPa)': '1013.252123456789', 'VSpd(m/s)': '-3.048', 'Speed(m/s)': '10.123456789',
    'Distance(ft)': '5280.000000001', Pressure: '954.987654321', 'Pressure(custom)': '103.456789',
    'Mystery(m)': '3.1415926535', 'Probe Temp(°C)': '20.123456789',
  };
  const lines = (await readFile(template, 'utf8')).trimEnd().split(/\r?\n/);
  const source = join(library, 'Precision', 'Precision-2026-07-03.csv');
  await mkdir(join(library, 'Precision'));
  const input = lines.map((line, i) => [line, ...i ? Object.values(readings) : Object.keys(readings)].join(',')).join('\n');
  await writeFile(source, input);
  await browser.click('[data-nav="library"]');
  await browser.click('[data-library-refresh]');
  await waitUi('Precision available for review', () => !document.querySelector('[data-library-refresh]').disabled &&
    [...document.querySelector('[data-metric-aircraft]').options].some(option => option.value === 'Precision'));
  await browser.click('[data-nav="settings"]');
  await browser.click('[data-restore-units]');
  await browser.click('[data-nav="flight-logs"]');
  await selectAircraft(['Precision']);
  if (!await browser.dom(() => document.querySelector('[data-metric-settings]').open)) {
    await browser.click('[data-metric-settings] summary');
    await waitUi('metric form opened', () => !document.querySelector('[data-metric-form]').hidden);
  }
  await ready();
  await browser.select('[data-metric-aircraft]', 'Precision');
  await ready();
  await browser.click('[data-metric-inherit]');
  assert(await browser.dom(headers => {
    const maximums = document.querySelector('[data-max-items]');
    if (maximums.matches(':disabled')) return false;
    maximums.value = headers.join('\n');
    return true;
  }, Object.keys(readings)));
  await browser.button('Save telemetry settings');
  await ready();
  await review();
  await browser.click('[data-save-flights]');
  await ready();

  const metrics = ([headings, values]) => Object.fromEntries(headings.map((heading, i) => [heading, values[i]]));
  const converted = metrics(await displayedBook('Precision'));
  assert.equal(converted['Maximum Pressure(PSI)'], '14.696');
  assert.equal(converted['Maximum VSpd(ft/s)'], '-10');
  assert.equal(converted['Maximum Speed(mph)'], '22.6455');
  assert.equal(converted['Maximum Distance(mi)'], '1.00');
  assert.equal(converted['Maximum Probe Temp(°F)'], '68.2');
  for (const key of ['Pressure', 'Pressure(custom)', 'Mystery(m)']) {
    assert.equal(converted['Maximum ' + key], readings[key]);
  }
  const path = join(logbooks, 'Precision-flight-log.md');
  const saved = await readFile(path, 'utf8');
  const destination = join(logbooks, 'Precision-flight-log.csv');
  const before = await exportBook(destination, 'units-default.csv');
  await browser.click('[data-nav="settings"]');
  for (const key of ['distance', 'altitude', 'temperature', 'pressure', 'speed']) {
    await browser.select(`[data-unit="${key}"]`, 'recorded');
  }
  await browser.click('[data-nav="flight-logs"]');
  await ready();
  const after = await exportBook(destination, 'units-recorded.csv');
  const recorded = await displayedBook('Precision');
  assert.deepEqual(recorded, before.rows);
  assert.equal(before.hash, after.hash, 'Unit preferences do not change exported bytes');
  const raw = metrics(before.rows);
  for (const [name, value] of Object.entries(readings)) {
    assert.equal(raw['Maximum ' + name], value, name + ' retained source precision');
    assert(saved.includes('Maximum ' + name) && saved.includes('| ' + value + ' |'));
  }
  assert.equal(await readFile(source, 'utf8'), input);
  assert.equal(await readFile(path, 'utf8'), saved);
  await browser.click('[data-nav="settings"]');
  await browser.click('[data-restore-units]');
  await browser.click('[data-nav="flight-logs"]');
  await ready();
  return { converted, raw, before: before.hash, after: after.hash };
}
