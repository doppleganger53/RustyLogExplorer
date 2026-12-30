// Exercise the NSIS-extracted app with disposable model files and a fresh WebView.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkSignalTrace } from './signal-trace.mjs';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';
import { checkDependencies } from './dependencies.mjs';
import { checkCoverage } from './coverage.mjs';
import { checkLibraryAndFleet } from './library-fleet.mjs';

const [exe, destination, revision] = process.argv.slice(2);
assert(exe && destination && revision, 'Usage: node tools/qa/models/check.mjs EXE OUTPUT REVISION');
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');
const executable = resolve(exe);
const output = resolve(destination);
const fixtures = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const evidence = { revision, pickers: 'Simulated picker responses, real packaged model and telemetry commands' };
const scratch = await mkdtemp(join(dirname(output), 'models-inputs-'));
const session = await createPackagedSession({ executable, output, profile: join(scratch, 'webview'), evidence });
const { select, dom, screenshot } = session;
const backups = join(scratch, 'backups');
const member = 'radio/models/throttle.bin';
const current = join(scratch, 'throttle-after.bin');
const latest = join(backups, '2026-05-07', member);
const earlier = join(scratch, member);
const zip = join(backups, 'ETHOS_20260506-1430.zip');
const layout = join(scratch, 'layout-references.bin');
const branches = join(scratch, 'branches.bin');
const broken = join(scratch, 'broken.bin');
const saved = join(scratch, 'saved.bin');

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function inputs() {
  return { current: await sha256(current), latest: await sha256(latest), zip: await sha256(zip),
    layout: await sha256(layout), branches: await sha256(branches), broken: await sha256(broken) };
}

// A panel stays inert during IPC even when individual controls appear enabled.
async function click(selector) {
  await waitFor(() => dom(selector => {
    const element = document.querySelector(selector);
    if (!element?.getClientRects().length || element.matches(':disabled') || element.closest('[inert]')) return false;
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    element.click();
    return true;
  }, selector), 'active control ' + selector);
}

// Stub only the next requested picker. The embedded UI still opens, compares,
// stages, verifies and saves through the same IPC commands as a pilot would.
async function choose(selector, path, mode = 'open') {
  await dom((path, mode) => {
    const endpoint = window.__TAURI_INTERNALS__.convertFileSrc('plugin:dialog|' + mode, 'ipc');
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (url !== endpoint) return original(url, options);
      window.fetch = original;
      return Promise.resolve(Response.json(path, { headers: { 'Tauri-Response': 'ok' } }));
    };
  }, path, mode);
  await click(selector);
}

async function fill(selector, value) {
  await waitFor(() => dom((selector, value) => {
    const input = document.querySelector(selector);
    if (!input?.getClientRects().length || input.matches(':disabled') || input.closest('[inert]')) return false;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, value), 'enabled input ' + selector);
}

async function visible(selector, text) {
  return waitFor(() => dom((selector, text) => {
    const node = document.querySelector(selector);
    return node?.getClientRects().length && node.innerText.includes(text) && node.innerText;
  }, selector, text), selector + ' showing ' + text);
}

async function differences() {
  return waitFor(() => dom(() => {
    const rows = [...document.querySelectorAll('[data-model-rows] tr')].filter(row => row.getClientRects().length)
      .map(row => [...row.cells].map(cell => cell.textContent));
    return rows.length === 4 && rows.every(([, field, before, after]) =>
      field.endsWith('.application_id') && before === '6803' && after === '6802') && rows;
  }), 'four decoded Application IDs from 6803 to 6802');
}

let phase = 'fixtures';
await mkdir(output, { recursive: true });
try {
  await mkdir(dirname(latest), { recursive: true });
  await mkdir(dirname(earlier), { recursive: true });
  await copyFile(join(fixtures, 'models/throttle-after.bin'), current);
  await copyFile(current, latest);
  await copyFile(join(fixtures, 'models/throttle-before.bin'), earlier);
  await copyFile(join(fixtures, 'models/layout-references.bin'), layout);
  await promisify(execFile)('python', [fileURLToPath(new URL('./branches.py', import.meta.url)), layout, branches]);
  await writeFile(broken, 'truncated');
  // A direct ZIP open offers both .bin members. Backup scans only use radio/models.
  await promisify(execFile)('python', ['-m', 'zipfile', '-c', zip, 'radio', 'layout-references.bin'], { cwd: scratch });
  evidence.executable = await sha256(executable);
  evidence.before = await inputs();
  evidence.notices = {};
  for (const file of ['NOTICE.md', 'licenses/zip.txt', 'licenses/typed-path.txt']) {
    evidence.notices[file] = await sha256(join(dirname(executable), file));
    assert.equal(evidence.notices[file], await sha256(join(fixtures, '..', file)), file + ' bundled unchanged');
  }

  phase = 'open and pin telemetry';
  await session.start();
  await waitFor(() => dom(() => !!document.querySelector('[data-open]') &&
    typeof window.__TAURI_INTERNALS__?.convertFileSrc === 'function'), 'packaged app and Tauri bridge');
  for (const width of [760, 1024, 1100]) {
    await session.cdp('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => dom(width => {
      const nav = document.querySelector('.app-nav');
      const models = document.querySelector('[data-nav=models]').getBoundingClientRect();
      const settings = document.querySelector('[data-nav=settings]').getBoundingClientRect();
      return innerWidth === width && nav.scrollWidth <= nav.clientWidth && models.width > 0 &&
        models.right <= settings.left && settings.right <= width;
    }, width), 'Models and Settings both visible at ' + width);
  }
  await choose('[data-open]', join(fixtures, 'midnight.csv'));
  await waitFor(() => dom(() => {
    const chart = document.querySelector('[data-tracks]');
    if (!chart?.getClientRects().length || chart.inert) return false;
    chart.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
    return document.querySelector('[data-inspector-status]').textContent === 'Pinned';
  }), 'first telemetry sample pinned');
  evidence.pinned = await visible('[data-inspector-time]', '23:59:59');

  phase = 'trace saved controls, mix conditions and destinations';
  await click('[data-nav=models]');
  evidence.signalTrace = {};
  await promisify(execFile)('python', [fileURLToPath(new URL('./drive.py', import.meta.url)), join(fixtures, 'models'), scratch]);
  await checkSignalTrace(session, { click, choose, visible, sha256, fill }, fixtures, scratch, evidence.signalTrace);

  phase = 'inspect references and recover from a broken file';
  await choose('[data-model-open]', layout);
  const initial = await visible('[data-model-summary]', 'layout-references.bin');
  await click('[data-model-tab=health]');
  await visible('[data-model-health]', 'No confirmed defects');
  evidence.references = await checkDependencies(session, { click, fill, visible, choose }, branches);
  await choose('[data-model-open]', layout);
  await visible('[data-model-summary]', 'layout-references.bin');
  await choose('[data-model-open]', broken);
  evidence.invalid = await visible('[data-model-error]', 'header');
  assert.equal(await visible('[data-model-summary]', 'layout-references.bin'), initial);

  phase = 'find a sensor and compare adjacent backups';
  await click('[data-model-tab=find]');
  await choose('[data-model-fleet-folder]', backups);
  await fill('[data-models] input[name=application_id]', '6802');
  await click('[data-model-find]');
  evidence.fleet = await visible('[data-model-fleet-results]', 'Open slot 3');
  assert.match(evidence.fleet, /Matched models \(1\)/);
  assert.match(evidence.fleet, /Unaffected models \(1\)/);
  await choose('[data-model-backups]', backups);
  await click('[data-model-trace]');
  await visible('[data-model-compare-pair]', 'Compare');
  await visible('[data-model-history-results]', '4 decoded differences');

  phase = 'recover from a missing file in scrolled backup results';
  const held = join(scratch, 'held.bin');
  await rename(latest, held);
  try {
    // A short viewport makes the outer Models page scroll as well as the results.
    await session.cdp('Emulation.setDeviceMetricsOverride', { width: 760, height: 360, deviceScaleFactor: 1, mobile: false });
    await dom(() => {
      const page = document.querySelector('[data-models]');
      page.scrollTop = page.scrollHeight;
    });
    await click('[data-model-compare-pair]');
    evidence.missingBackup = await waitFor(() => dom(() => {
      const error = document.querySelector('[data-model-error]');
      const panel = document.querySelector('[data-models]').getBoundingClientRect();
      const bounds = error.getBoundingClientRect();
      return !document.querySelector('.models-discovery').inert && error.innerText &&
        Math.round(bounds.top) >= panel.top && Math.round(bounds.bottom) <= panel.bottom && error.innerText;
    }), 'visible error after opening a missing backup');
  } finally {
    await rename(held, latest);
    await session.cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
  }
  assert.equal(await visible('[data-model-summary]', 'layout-references.bin'), initial);

  phase = 'retry comparison and inspect the matched sensor';
  await click('[data-model-compare-pair]');
  await visible('[data-model-summary]', 'throttle.bin');
  await fill('[data-model-filter]', '6803');
  evidence.timeline = await differences();
  const matched = await dom(() => document.querySelector('[data-open-dependencies]').dataset.openDependencies);
  assert.match(matched, /^telemetry\.sensors\[\d+\]$/);
  await click('[data-open-dependencies]');
  assert.equal(await dom(() => document.querySelector('[data-dep-node][aria-current=true]').dataset.depNode), matched);
  await click('[data-model-tab=sensors]');
  await visible('[data-sensor-help]', 'Read only');
  assert(await dom(() => !document.querySelector('[data-sensor-stage]').getClientRects().length),
    'The loose current model in a backup timeline stays read only');
  await click('[data-sensor-slot="1"] td:last-child button');
  evidence.inspected = await visible('[data-model-detail] h3', 'telemetry.sensors[1].name');

  phase = 'inspect settings, select a ZIP member and filter differences';
  await choose('[data-model-open]', current);
  await visible('[data-model-summary]', 'throttle-after.bin');
  await click('[data-model-tab=settings]');
  await fill('[data-model-filter]', 'telemetry.sensors[0].application_id');
  await visible('[data-model-rows]', '6802');
  await click('[data-model-rows] tr');
  await visible('[data-model-detail]', 'application_id');
  await visible('[data-model-detail] pre', '02 68');

  phase = 'leave Models while the archive picker is loading';
  await dom(() => {
    const endpoint = window.__TAURI_INTERNALS__.convertFileSrc('models_members', 'ipc');
    const original = window.fetch;
    window.fetch = async (url, options) => {
      if (url !== endpoint) return original(url, options);
      window.fetch = original;
      const reply = await original(url, options);
      await new Promise(resolve => { window.releaseMembers = resolve; });
      return reply;
    };
  });
  await choose('[data-model-compare]', zip);
  await waitFor(() => dom(() => !!window.releaseMembers), 'ZIP listing ready');
  await click('[data-nav=telemetry]');
  await visible('[data-file-title]', 'midnight.csv');
  await dom(() => { window.releaseMembers(); delete window.releaseMembers; });
  await waitFor(() => dom(() => !document.querySelector('[data-model-open]').disabled), 'ZIP listing handled');
  assert(await dom(() => !document.querySelector(':modal')), 'Hidden view must not open a blocking dialog');
  await click('[data-nav=models]');

  phase = 'cancel and reopen the archive picker';
  await choose('[data-model-compare]', zip);
  await waitFor(() => dom(() => !!document.querySelector('[data-archive]:modal')), 'ZIP picker');
  await session.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await session.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(() => dom(() => !document.querySelector(':modal')), 'Escape cancels ZIP selection');
  await choose('[data-model-compare]', zip);
  // The closed dialog still contains the last ZIP's options while the
  // next listing is in flight. Only select from the newly opened picker.
  await select('[data-archive]:modal select[data-member]', member);
  await click('[data-member-open]');
  await visible('[data-model-summary]', 'ETHOS_20260506-1430.zip › ' + member);
  await fill('[data-model-filter]', '6803');
  evidence.comparison = await differences();
  await screenshot('model-differences');

  phase = 'switch views and step the original recording';
  await click('[data-nav=telemetry]');
  await visible('[data-file-title]', 'midnight.csv');
  assert.equal(await visible('[data-inspector-time]', '23:59:59'), evidence.pinned);
  await click('[data-next]');
  evidence.next = await visible('[data-inspector-time]', '00:00:00.500');
  await click('[data-nav=models]');
  assert.deepEqual(await differences(), evidence.comparison);

  phase = 'stage matching sensors and export a verified copy';
  await click('[data-model-tab=sensors]');
  await click('[data-sensor-slot="0"] [data-match-ids]');
  await visible('[data-sensor-count]', '4 selected');
  await fill('[data-sensor-application]', '6803');
  await click('[data-sensor-stage]');
  await visible('[data-model-summary]', 'Staged changes');
  await click('[data-model-tab=summary]');
  evidence.staged = await visible('.overview-line', '4 staged');
  await click('[data-route=whole]');
  await visible('[data-model-signal][data-view=overview]', 'Control');
  await click('[data-model-tab=sensors]');
  await click('[data-sensor-preview]');
  evidence.preview = await dom(() => [...document.querySelectorAll('[data-sensor-panel] tbody tr')]
    .map(row => [...row.cells].map(cell => cell.textContent)).filter(([field]) => field.endsWith('.application_id')));
  assert.equal(evidence.preview.length, 4);
  for (const [, before, after] of evidence.preview) assert.deepEqual([before, after], ['6802', '6803']);
  await screenshot('model-preview');
  await choose('[data-sensor-save]', current, 'save');
  evidence.refusal = await visible('[data-sensor-status]', 'already exists');
  assert.equal(await sha256(current), evidence.before.current);
  await choose('[data-sensor-save]', saved, 'save');
  evidence.saved = await visible('[data-sensor-status]', 'Saved and verified');
  await click('[data-sensor-close]');
  await click('[data-sensor-discard]');
  await click('[data-sensor-discard-confirm]');
  await visible('[data-sensor-status]', 'Original settings restored');
  await visible('[data-sensor-slot="0"]', '6802');
  evidence.export = await sha256(saved);
  assert.equal(evidence.export, await sha256(join(fixtures, 'models/throttle-before.bin')),
    'Group repair exactly reproduces the original firmware fixture');
  evidence.after = await inputs();
  assert.deepEqual(evidence.after, evidence.before, 'All original models and the backup archive are unchanged');

  phase = 'verify telemetry coverage on loose files and ZIP members';
  evidence.coverage = {};
  await checkCoverage(session, { click, choose, visible, sha256 }, fixtures, scratch, evidence.coverage);

  phase = 'verify model library, fleet diagnostics, and standards';
  evidence.libraryFleet = {};
  await checkLibraryAndFleet(session, { click, choose, visible, fill }, fixtures, scratch, evidence.libraryFleet);
  console.log('Verified packaged models, telemetry coverage, search, comparisons, sensor export, model library, fleet diagnostics, standards, and telemetry isolation');
} catch (error) {
  evidence.failure = { phase, message: error.message };
  if (session.isConnected()) await screenshot('models-failure').catch(() => {});
  throw error;
} finally {
  await session.close();
  await writeFile(join(output, 'models.json'), JSON.stringify(evidence, null, 2) + '\n');
  assert.deepEqual(evidence.webviewExceptions, [], 'Unexpected WebView errors');
}
