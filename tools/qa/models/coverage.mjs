import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { waitFor } from '../shared/packaged-session.mjs';

const cases = [
  { name: 'empty', state: 'complete', label: '0 sensors', slots: [], editable: true },
  { name: 'unread', state: 'unread', label: 'Telemetry unread', slots: [], editable: false,
    stop: { name: 'Free mix', type: 'key 254', path: 'mixes[0]', offset: '0x132', reason: 'mix key 254' } },
  { name: 'partial', state: 'partial', label: 'Telemetry incomplete · 1 of 4 sensor records read',
    slots: [], editable: false, stop: { name: 'Throttle volts', type: 'S.Port', path: 'telemetry.sensors[1]',
      offset: '0x1AF', reason: 'S.Port Application ID FEEE, sub-ID 1' } },
  { name: 'later-warning', state: 'complete', label: '4 sensors · Decoder stopped after telemetry',
    slots: ['0', '1', '2', '3'], editable: true,
    stop: { type: 'Widget', path: 'screens[0].widgets[1].key', offset: '0x21D', reason: 'widget type 254' } },
];
const archive = 'telemetry-coverage.zip';
const open = '[data-model-open]';
const picker = '[data-archive]:modal select[data-member]';
const warning = '[data-model-warnings]';
const health = '[data-model-health] h2';

export async function checkCoverage(session, { click, choose, visible, sha256 }, fixtures, scratch, results) {
  const { dom, select, cdp, screenshot } = session;
  const folder = join(scratch, 'coverage');
  await mkdir(folder);
  await promisify(execFile)('python', [fileURLToPath(new URL('./coverage-fixtures.py', import.meta.url)),
    join(fixtures, 'models'), folder]);
  const hashInputs = async () => Object.fromEntries(await Promise.all(
    [...cases.map(({ name }) => name + '.bin'), archive].map(async name => [name, await sha256(join(folder, name))])));
  results.before = await hashInputs();

  const resize = async (width, height) => {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => dom((width, height) => innerWidth === width && innerHeight === height, width, height),
      `coverage viewport ${width}×${height}`);
  };

  for (const view of [
    { source: 'loose', screenshot: 'short', width: 1280, height: 640 },
    { source: 'zip', screenshot: 'wide', width: 1920, height: 1080 },
  ]) {
    await resize(view.width, view.height);
    const entries = results[view.source] = {};
    for (const fixture of cases) {
      const file = fixture.name + '.bin';
      const member = 'radio/models/' + file;
      const zipped = view.source === 'zip';
      const context = `${view.source} ${fixture.name}`;
      let source = file;
      if (zipped) {
        await choose(open, join(folder, archive));
        await select(picker, member);
        assert.equal(await dom(selector => document.querySelector(selector)?.value, picker), member);
        await click('[data-archive]:modal [data-member-open]');
        source = `${archive} › ${member}`;
      } else {
        await choose(open, join(folder, file));
      }
      const editable = fixture.editable && !zipped;
      const entry = entries[fixture.name] = {};
      entry.summary = await visible(`[data-model-summary][data-telemetry-coverage=${fixture.state}]`, source);
      assert(entry.summary.includes(fixture.label), context + ': summary coverage');
      assert(entry.summary.endsWith(editable ? 'Original' : 'Read only'), context + ': summary edit access');
      if (fixture.name !== 'empty') assert.doesNotMatch(entry.summary, /\b0 sensors?\b/, context + ': false zero');

      if (fixture.stop) {
        const { name, type, path, offset, reason } = fixture.stop;
        entry.warning = await visible(warning + ' summary', 'Decoder stopped');
        assert.equal(entry.warning, ['Decoder stopped', name, type, reason].filter(Boolean).join(' · '), context + ': warning');
        if (!await dom(selector => document.querySelector(selector).open, warning)) await click(warning + ' summary');
        entry.technical = await visible(warning + ' div', `unsupported ${path} at ${offset}: ${reason}`);
      } else {
        assert(await dom(selector => document.querySelector(selector).hidden, warning), context + ': no decoder warning');
      }

      await click('[data-model-tab=sensors]');
      entry.sensors = await visible(`[data-sensor-coverage=${fixture.state}]`, fixture.label);
      assert.equal(entry.sensors, fixture.label, context + ': Sensors coverage');
      if (fixture.state === 'partial') {
        entry.sensorExplanation = await visible('[data-sensor-coverage-note]',
          'The decoder could not verify the full list, so no sensor rows are shown.');
      } else if (fixture.name === 'later-warning') {
        entry.sensorExplanation = await visible('[data-sensor-coverage-note]',
          'Sensor parameter coverage is partial. Undecoded bytes are preserved.');
      } else {
        assert.equal(await dom(() => document.querySelector('[data-sensor-coverage-note]').textContent), '',
          context + ': no parameter note for unread or empty telemetry');
      }
      entry.slots = await dom(() => [...document.querySelectorAll('[data-sensor-slot]')].map(row => row.dataset.sensorSlot));
      assert.deepEqual(entry.slots, fixture.slots, context + ': sensor rows');
      entry.editTools = await dom(() => !!document.querySelector('[data-sensor-tools]').getClientRects().length);
      assert.equal(entry.editTools, editable, context + ': edit toolbar');
      if (!editable) {
        if (fixture.slots.length) await visible('[data-sensor-help]', 'Read only');
        assert(await dom(() => !document.querySelector('[data-sensor-stage]').getClientRects().length &&
          !document.querySelector('[data-sensor-slot] input')), context + ': no edit controls');
      }

      await dom(() => { document.querySelector('[data-models]').scrollTop = 0; });
      entry.screenshot = `model-coverage-${fixture.name}-${view.screenshot}`;
      await screenshot(entry.screenshot);

      if (!zipped && fixture.name === 'later-warning') {
        // A post-telemetry stop allows sensor editing but still guards deletion.
        await click('[data-sensor-slot="0"] input');
        await click('[data-sensor-delete]');
        entry.deleteBlocker = await visible('[data-sensor-blockers]', fixture.stop.path);
        assert(await dom(() => document.querySelector('[data-sensor-remove]').disabled &&
          !document.querySelector('[data-sensor-override]').checked &&
          document.querySelector('[data-sensor-override]').getClientRects().length),
        context + ': deletion requires explicit override');
        await click('[data-sensor-close]');
      }

      await click('[data-model-tab=health]');
      const heading = fixture.stop ? 'Health check has coverage limits' : 'No confirmed defects in decoded settings';
      assert.equal(await visible(health, heading), heading, context + ': health heading');
      entry.health = await visible(`[data-health-coverage=${fixture.state}]`, fixture.label);
      assert.equal(entry.health, fixture.label, context + ': Health coverage');
      if (fixture.stop) await visible('[data-model-health]', 'No confirmed defects in decoded settings.');
      if (fixture.name === 'partial') {
        await dom(() => { document.querySelector('[data-models]').scrollTop = 0; });
        entry.healthScreenshot = `model-coverage-health-${view.screenshot}`;
        await screenshot(entry.healthScreenshot);
      }
    }
  }

  // Compare with a fully decoded peer to distinguish unread settings from removals.
  await choose(open, join(folder, 'partial.bin'));
  await visible('[data-model-summary][data-telemetry-coverage=partial]', 'partial.bin');
  await choose('[data-model-compare]', join(fixtures, 'models', 'throttle-before.bin'));
  results.comparison = await visible('[data-model-comparison-coverage]',
    'Telemetry comparison unavailable because one or both sensor sections are unread or incomplete.');
  assert.match(results.comparison, /Some settings could not be compared because a decoder stopped/);
  assert(await dom(() => {
    const sections = [...document.querySelector('[data-model-section]').options].map(option => option.value);
    const rows = [...document.querySelectorAll('[data-model-rows] tr')];
    return ['Telemetry', 'Screens', 'Checklist', 'Lua'].every(section => !sections.includes(section)) &&
      rows.every(row => row.cells[1].textContent !== 'model.additional_controls');
  }), 'Unread sections produce no false removals');

  // A stop after telemetry still allows comparing all verified sensor IDs.
  await choose(open, join(folder, 'later-warning.bin'));
  await visible('[data-model-summary][data-telemetry-coverage=complete]', 'later-warning.bin');
  await choose('[data-model-compare]', join(fixtures, 'models', 'throttle-after.bin'));
  results.laterComparison = await visible('[data-model-comparison-coverage]',
    'Some settings could not be compared because a decoder stopped.');
  assert.doesNotMatch(results.laterComparison, /Telemetry comparison unavailable/);
  await waitFor(() => dom(() => {
    const idRows = [...document.querySelectorAll('[data-model-rows] tr')]
      .filter(row => row.cells[1].textContent.endsWith('.application_id'));
    return idRows.length === 4 && idRows.every(row => row.cells[2].textContent === '6802' &&
      row.cells[3].textContent === '6803' && row.cells[4].textContent === 'changed');
  }), 'four verified Application IDs remain comparable after a later stop');

  await click('[data-model-tab=find]');
  await choose('[data-model-fleet-folder]', folder);
  await dom(() => {
    const form = document.querySelector('[data-fleet-query]');
    form.reset();
    form.elements.application_id.value = '6803';
  });
  await click('[data-model-find]');
  const fleet = '[data-model-fleet-results]';
  await visible(fleet + ' h3', 'Matched models (2)');
  const unsupported = fleet + ' > details:last-of-type';
  const unaffected = fleet + ' > details:nth-last-of-type(2)';
  assert.equal(await visible(unaffected + ' summary', 'Unaffected models'), 'Unaffected models (2)');
  assert.equal(await visible(unsupported + ' summary', 'Unreadable or unsupported files'), 'Unreadable or unsupported files (4)');
  await click(unaffected + ' summary');
  await click(unsupported + ' summary');
  const groupItems = selector => dom(selector => [...document.querySelectorAll(`${selector} > p`)]
    .map(item => item.textContent), selector);
  results.fleet = { unaffected: await groupItems(unaffected), unsupported: await groupItems(unsupported) };
  assert.equal(results.fleet.unaffected.length, 2);
  assert(results.fleet.unaffected.every(entry => entry.endsWith('empty.bin')));
  for (const file of ['partial.bin', `${archive} · radio/models/partial.bin`]) {
    assert(results.fleet.unsupported.some(entry => entry.startsWith(file + ' · unsupported · Telemetry incomplete') &&
      entry.includes('1 of 4 sensor records read') && entry.includes('S.Port Application ID FEEE, sub-ID 1')),
    `${file} is unsupported despite the known 6803 record`);
  }

  results.after = await hashInputs();
  assert.deepEqual(results.after, results.before, 'Coverage models and archive remain unchanged');
}
