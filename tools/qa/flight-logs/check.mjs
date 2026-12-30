// Exercise the NSIS-extracted app against recorded or freshly generated expectations.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';
import { verifyOpenSource } from './open-source.mjs';
import { verifyLogbookUnits } from './display-units.mjs';
import { verifyHistory } from './history.mjs';
import { verifyFleet, verifyFleetRestart } from './fleet.mjs';

const [executableArg, frozenArg, outputArg, revision, expectationsArg] = process.argv.slice(2);
assert(executableArg && frozenArg && outputArg && revision,
  'Usage: node tools/qa/flight-logs/check.mjs EXE FROZEN OUTPUT REVISION [EXPECTATIONS_JSON]');
const executable = resolve(executableArg);
const frozen = resolve(frozenArg);
const output = resolve(outputArg);
const exec = promisify(execFile);
const tools = dirname(fileURLToPath(import.meta.url));
const toSlash = (file) => file.replaceAll('\\', '/');
const workspace = '[data-log-workspace]';
const dialog = '[data-logbook-dialog]';
const desktopMetrics = { width: 1400, height: 850, deviceScaleFactor: 1, mobile: false };
const compactMetrics = { width: 910, height: 480, deviceScaleFactor: 1.5, mobile: false };
const evidence = { revision, completed: [], sessions: {} };
await mkdir(output, { recursive: true });

async function hash(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function hashTree(root, directory = root) {
  const files = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, await hashTree(root, path));
    else if (entry.isFile()) files[toSlash(relative(root, path))] = await hash(path);
  }
  return files;
}

let browser;
let phase = 'fixture';
const complete = () => { evidence.completed.push(phase); };

function waitUi(description, operation, ...args) {
  return waitFor(() => browser.dom(operation, ...args), description, 25);
}

function ready() {
  return waitUi('idle Flight Logs workspace', (selector) => {
    const panel = document.querySelector(selector);
    return panel && !panel.disabled && panel.getClientRects().length;
  }, workspace);
}

async function chooseOutput(logbooks) {
  await ready();
  try {
    await browser.pick('Choose output folder…', logbooks);
  } catch (error) {
    // The native helper cancels this dialog if its address does not read back
    // exactly. Wait for that cancellation before opening it once more.
    if (!error.stderr?.includes('exact fixture directory in the native address field')) throw error;
    evidence.outputPickerRetried = true;
    await ready();
    await browser.pick('Choose output folder…', logbooks);
  }
  await ready();
}

async function selectAircraft(names) {
  await ready();
  await browser.click('[data-select-none]');
  assert(await browser.dom((names) => {
    const labels = [...document.querySelectorAll('[data-log-aircraft] label')];
    for (const name of names) {
      const label = labels.find((row) => row.textContent.trim() === name);
      if (!label) return false;
      label.querySelector('input').click();
    }
    return true;
  }, names), 'Aircraft in the frozen library were offered for selection');
}

async function review(selector = '[data-review-flights]') {
  await ready();
  await browser.click(selector);
  await waitUi('review returned', () => !document.querySelector('[data-flight-review]').hidden);
  await ready();
}

async function openDialog(selector, title, confirmation) {
  await browser.click(selector);
  await waitUi(title, (dialog, title, confirmation) =>
    document.querySelector(dialog).open &&
    document.querySelector('#logbook-dialog-heading').textContent === title &&
    document.querySelector('[data-logbook-dialog-confirm]').textContent === confirmation,
  dialog, title, confirmation);
}

async function closeDialog(selector) {
  await browser.click(selector);
  await waitUi('closed confirmation dialog', (dialog) => !document.querySelector(dialog).open, dialog);
  await ready();
}

async function displayedBook(aircraft) {
  const table = 'table[aria-label="' + aircraft + ' logbook"]';
  await browser.select('[data-logbook-select]', aircraft);
  await ready();
  return waitUi(aircraft + ' maintained table', (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    return [...node.rows].map((row) => [...row.cells].slice(0, -1).map((cell) => cell.textContent));
  }, table);
}

async function exportCsv(defaultExport, filename, title, status) {
  const csvPath = join(output, filename);
  await exec('powershell.exe', ['-NoProfile', '-Sta', '-File', join(tools, '../shared/save-dialog.ps1'),
    '-Executable', executable, '-ExpectedDestination', defaultExport, '-EvidenceDirectory', output, '-Title', title],
  { timeout: 30000 });
  const notice = await waitUi('CSV export completed', selector => {
    if (document.querySelector('[data-log-workspace]').disabled) return false;
    const text = document.querySelector(selector).textContent;
    return text.startsWith('Exported ') && text;
  }, status);
  await rename(defaultExport, csvPath);
  const csvRows = await exec('python', ['-c',
    'import csv,json,sys; print(json.dumps(list(csv.reader(open(sys.argv[1],encoding="utf-8-sig",newline="")))))', csvPath]);
  return { rows: JSON.parse(csvRows.stdout), notice, hash: await hash(csvPath) };
}

async function exportBook(defaultExport, filename) {
  await browser.click('[data-logbook-export]');
  const csv = await exportCsv(defaultExport, filename, 'Export flight log to CSV', '[data-log-status]');
  await ready();
  assert.equal(csv.notice, 'Exported ' + basename(defaultExport) + '.');
  return csv;
}

function readCandidates() {
  return browser.dom(() => [...document.querySelectorAll('[data-review-candidates] tbody tr')].map((row) => ({
    aircraft: row.cells[0].textContent,
    file: row.querySelector('[data-review-source-path]').textContent.split(/[/\\]/).at(-1),
    start: row.cells[2].textContent,
    duration: row.cells[3].textContent,
    confidence: row.cells[4].textContent,
    decision: row.querySelector('select').value,
  })).sort((first, second) => first.file.localeCompare(second.file) || first.start.localeCompare(second.start)));
}

function expectedCandidates(referenceRows) {
  return referenceRows.map(({ path, start, duration, confidence, decision }) => ({
    aircraft: path.split('/')[0], file: basename(path), start, duration, confidence, decision,
  })).sort((first, second) => first.file.localeCompare(second.file) || first.start.localeCompare(second.start));
}

async function showAllCandidates() {
  if (await browser.dom(() => document.querySelector('[data-pending-only]').checked)) {
    await browser.click('[data-pending-only]');
  }
}

function decisionByFilename(file) {
  return '[data-review-candidates] select[aria-label*="' + basename(file) + ' at "]';
}

async function pressKey(key, windowsVirtualKeyCode) {
  for (const type of ['keyDown', 'keyUp']) {
    await browser.cdp('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  }
}

async function assertReviewFocus(selector, step) {
  await ready();
  const observed = await browser.dom((selector) => {
    const active = document.activeElement;
    const bounds = active.getBoundingClientRect();
    return {
      matched: active.matches(selector),
      control: active.getAttribute('aria-label') ?? active.textContent.trim().slice(0, 120),
      inViewport: bounds.width > 0 && bounds.height > 0
        && bounds.top >= 0 && bounds.bottom <= window.innerHeight,
    };
  }, selector);
  evidence.keyboardReview.steps.push({ step, ...observed });
  assert(observed.matched && observed.inViewport, step + ' moved focus to the visible target');
}

function appendControls() {
  return browser.dom(() => {
    const preview = document.querySelector('[data-flight-review]');
    const save = document.querySelector('[data-save-flights]');
    const reviewAgain = document.querySelector('[data-review-flights]');
    return {
      conflictNotice: /logbook changed since review/i.test(document.querySelector('[data-log-status]').textContent),
      previewVisible: Boolean(preview.getClientRects().length),
      saveAvailable: Boolean(save.getClientRects().length) && !save.matches(':disabled'),
      reviewAction: reviewAgain.textContent.trim(),
      reviewAvailable: Boolean(reviewAgain.getClientRects().length) && !reviewAgain.matches(':disabled'),
    };
  });
}

function rebuildControls() {
  return browser.dom(() => ({
    notice: document.querySelector('[data-rebuild-notice]').innerText,
    available: !document.querySelector('[data-approve-rebuild]').matches(':disabled'),
    proposedBooks: document.querySelectorAll('[data-review-plans] details').length,
    dialogOpen: document.querySelector('[data-logbook-dialog]').open,
  }));
}

function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

async function startSession(label, profile) {
  const details = evidence.sessions[label] = {};
  browser = await createPackagedSession({ executable, profile, output, evidence: details });
  await browser.start();
  await waitUi('packaged app ready', () => document.readyState === 'complete' &&
    Boolean(document.querySelector('[data-nav="flight-logs"]')));
  await browser.cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
}

async function restartSession(label, profile) {
  const pid = browser.pid;
  await browser.close();
  browser = undefined;
  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  }, 'previous packaged process to exit');
  await startSession(label, profile);
}

try {
  const manifestPath = join(frozen, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const expected = JSON.parse(await readFile(expectationsArg ?? join(tools, 'expectations.json'), 'utf8'));
  const fixtureHash = await hash(manifestPath);
  assert.equal(expected.error, undefined, 'Expectation capture completed');
  assert.equal(expected.revision, manifest.referenceRevision);
  if (expected.fixtureManifestSha256) assert.equal(expected.fixtureManifestSha256, fixtureHash);
  evidence.referenceRevision = expected.revision;
  evidence.fixtureManifestSha256 = fixtureHash;
  evidence.executableSha256 = await hash(executable);
  const run = await mkdtemp(join(dirname(output), 'flight-logs-writer-'));
  const writer = join(run, 'fixture');
  await exec('python', [join(tools, 'fixtures.py'), writer, '--copy-from', frozen, '--bind-legacy-scope']);
  const library = join(writer, manifest.library);
  const logbooks = join(library, manifest.logbooks);
  const legacy = join(writer, manifest.legacy);
  const falcon = join(library, manifest.falconBook);
  const paths = manifest.paths;
  const original = await readFile(falcon, 'utf8');
  const profile = join(run, 'webview');
  const beforeReview = await hashTree(library);
  complete();

  phase = 'library and imported decisions';
  await startSession('initial', profile);
  await browser.click('[data-nav="library"]');
  await browser.pick('Open library', library);
  await waitUi('selected library loaded', (name) =>
    !document.querySelector('[data-library-refresh]').disabled &&
    document.querySelector('[data-library-path]').textContent.endsWith(name), manifest.library);
  const legacyBefore = await hash(legacy);
  await browser.pick('Import Sloppy database', legacy);
  evidence.import = await waitUi('two migrated decisions', () => {
    const text = document.querySelector('[data-import] output').textContent;
    return text.includes('Imported 0 sites and 2 review decisions') ? text : null;
  });
  assert.equal(await hash(legacy), legacyBefore, 'Import preserved its source database');
  await browser.click('[data-nav="flight-logs"]');
  await browser.click('[data-history-manage]');
  await chooseOutput(logbooks);
  evidence.defaults = await browser.dom(() => [...document.querySelectorAll('[data-log-aircraft] label')]
    .filter((label) => label.querySelector('input').checked).map((label) => label.textContent.trim()).sort());
  assert.deepEqual(evidence.defaults, expected.controls.defaultAircraft.slice().sort());
  await browser.click('[data-metric-settings] summary');
  await waitUi('default telemetry policy', () => !document.querySelector('[data-metric-form]').hidden);
  await ready();
  evidence.metricDefaults = await browser.dom(() => ({
    autoVfr: document.querySelector('[data-auto-vfr]').checked,
    autoTemperatures: document.querySelector('[data-auto-temperatures]').checked,
    autoServoCurrents: document.querySelector('[data-auto-servo]').checked,
    maxSensors: document.querySelector('[data-max-items]').value.split('\n').filter(Boolean),
    exclusions: document.querySelector('[data-exclude-items]').value.split('\n').filter(Boolean),
  }));
  assert.deepEqual(evidence.metricDefaults, expected.controls.metricDefaults);
  await browser.click('[data-metric-settings] summary');
  complete();

  phase = 'flight decisions and default pending filter';
  await selectAircraft(['Falcon', 'Quill']);
  await review();
  assert(await browser.dom(() => document.querySelector('[data-pending-only]').checked &&
    document.querySelector('[data-save-flights]').disabled));
  assert.deepEqual(await readCandidates(), expectedCandidates(expected.initialReview.filter((row) => row.decision === 'pending')));
  await showAllCandidates();
  evidence.initialReview = await readCandidates();
  assert.deepEqual(evidence.initialReview, expectedCandidates(expected.initialReview));
  assert.deepEqual(await hashTree(library), beforeReview, 'Review and import wrote no library files');
  await browser.screenshot('flight-logs-review');
  complete();

  phase = 'keyboard decisions keep review focus';
  const accept = decisionByFilename(paths.accept);
  const reject = decisionByFilename(paths.reject);
  const pending = '[data-pending-only]';
  const summary = '[data-review-count]';
  evidence.keyboardReview = { metrics: compactMetrics, steps: [] };
  await browser.cdp('Emulation.setDeviceMetricsOverride', compactMetrics);
  await browser.click(pending);
  await browser.dom((selector) => document.querySelector(selector).focus(), pending);
  await pressKey('Tab', 9);
  await assertReviewFocus(accept, 'Tab from the pending-only filter');
  await pressKey('ArrowDown', 40);
  await assertReviewFocus(reject, 'Accept advances to the next pending candidate');
  assert(await browser.dom(() => document.querySelector('[data-save-flights]').disabled));
  await pressKey('End', 35);
  await assertReviewFocus(summary, 'Reject the last pending candidate');
  assert(await browser.dom(() => !document.querySelector('[data-save-flights]').disabled));

  await showAllCandidates();
  assert.deepEqual(await readCandidates(), expectedCandidates(expected.reviewed));
  await browser.dom((selector) => document.querySelector(selector).focus(), reject);
  await pressKey('Home', 36);
  await assertReviewFocus(reject, 'Keep focus on a changed decision when all rows are shown');
  await browser.dom((selector) => document.querySelector(selector).focus(), accept);
  await pressKey('Home', 36);
  await assertReviewFocus(accept, 'Keep focus on the second changed decision when all rows are shown');
  await browser.click(pending);
  assert.deepEqual(await readCandidates(), expectedCandidates(expected.initialReview.filter((row) => row.decision === 'pending')));

  await browser.dom((selector) => document.querySelector(selector).focus(), pending);
  await pressKey('Tab', 9);
  await pressKey('Tab', 9);
  await assertReviewFocus('[data-review-open-source]', 'Inspect telemetry is reachable after the first decision');
  await pressKey('Tab', 9);
  await assertReviewFocus(reject, 'Tab to the last displayed candidate');
  await pressKey('End', 35);
  await assertReviewFocus(accept, 'Reject moves back to the previous pending candidate');
  await pressKey('ArrowDown', 40);
  await assertReviewFocus(summary, 'Accept the last pending candidate');
  await browser.screenshot('flight-logs-keyboard-summary');
  await browser.cdp('Emulation.setDeviceMetricsOverride', desktopMetrics);
  await showAllCandidates();
  evidence.reviewed = await readCandidates();
  assert.deepEqual(evidence.reviewed, expectedCandidates(expected.reviewed));
  complete();

  phase = 'change display units with an open review and unsaved notes';
  await displayedBook('Falcon');
  await browser.button('Edit notes for flight 7', '[data-logbook-table] button');
  const draft = 'Unsaved pilot note retained during cancellation';
  await browser.dom((note) => {
    const input = document.querySelector('[data-pilot-notes]');
    input.value = note;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, draft);
  const temperatures = () => browser.dom(() => ['[data-logbook-table]', '[data-review-plans]'].map(selector => {
    const table = document.querySelector(selector + ' table');
    const index = [...table.rows[0].cells].findIndex(cell => cell.textContent.startsWith('Maximum Temp2'));
    return [table.rows[0].cells[index].textContent, table.rows[1].cells[index].textContent];
  }));
  evidence.reviewUnits = { defaults: await temperatures() };
  assert.deepEqual(evidence.reviewUnits.defaults, Array(2).fill(['Maximum Temp2(°F)', '138.2']));
  await browser.click('[data-nav="settings"]');
  await browser.select('[data-unit="temperature"]', 'recorded');
  await waitUi('As recorded saved', () => document.querySelector('[data-unit-status]').textContent === 'Saved');
  await browser.click('[data-nav="flight-logs"]');
  await ready();
  evidence.reviewUnits.recorded = await temperatures();
  assert.deepEqual(evidence.reviewUnits.recorded, Array(2).fill(['Maximum Temp2(°C)', '59']));
  assert.equal(await browser.dom(() => document.querySelector('[data-pilot-notes]').value), draft);
  assert.deepEqual(await readCandidates(), evidence.reviewed);
  assert.equal(await readFile(falcon, 'utf8'), original);
  complete();

  phase = 'passive arrival preserves draft notes and the active Flight Logs review';
  const arrival = join(library, 'Quill', 'Quill-2026-07-19.csv');
  const uncertain = await readFile(join(library, paths.accept), 'utf8');
  const pendingCount = count => waitUi('Flight Logs received ' + count + ' pending flights', n =>
    !!document.querySelector('[data-trend-updates][data-ready=true]') &&
    document.querySelector('[data-log-pending]').textContent === 'Needs review (' + n + ')', count);
  await pendingCount(0);
  await writeFile(arrival, uncertain.replaceAll('2026-07-06', '2026-07-19'));
  await pendingCount(1);
  evidence.passiveReview = await browser.dom(() => ({
    draft: document.querySelector('[data-pilot-notes]').value,
    flight: document.querySelector('[data-note-flight]').textContent,
    editing: !!document.querySelector('[data-pilot-notes]').getClientRects().length,
    review: document.querySelector('[data-review-heading]').textContent,
    canSave: !!document.querySelector('[data-save-flights]:enabled')?.getClientRects().length,
  }));
  assert.deepEqual(evidence.passiveReview, { draft, flight: '7', editing: true, review: 'Flight review', canSave: true });
  assert.deepEqual(await readCandidates(), evidence.reviewed);
  assert.equal(await readFile(falcon, 'utf8'), original);
  await unlink(arrival);
  await pendingCount(0);
  complete();

  phase = 'cancel a rebuild and keep the previous review';
  const large = join(library, 'Falcon', 'Falcon-2026-06-30-large.csv');
  const [header, row] = (await readFile(join(library, paths.unchecked), 'utf8')).split(/\r?\n/, 2);
  await writeFile(large, header + '\n' + (row + '\n').repeat(300_000));
  // Click as soon as the packaged app shows analysis progress, without adding a
  // test-only delay to the production review or interrupting its native worker.
  await browser.dom(() => {
    const status = document.querySelector('[data-log-status]');
    const cancel = document.querySelector('[data-cancel-review]');
    const observe = new MutationObserver(() => {
      if (!cancel.hidden && !cancel.disabled && /^Analyzing recording \d+ of \d+/.test(status.textContent)) {
        observe.disconnect();
        status.dataset.cancelledAt = status.textContent;
        const bar = document.querySelector('[data-review-progress]');
        status.dataset.progressCount = bar.getClientRects().length ? `${bar.value + 1} of ${bar.max}` : 'hidden';
        cancel.click();
      }
    });
    observe.observe(status, { childList: true });
  });
  await browser.click('[data-review-rebuild]');
  await ready();
  evidence.reviewCancellation = await browser.dom(() => {
    const status = document.querySelector('[data-log-status]');
    return {
      progress: status.dataset.cancelledAt,
      count: status.dataset.progressCount,
      progressHidden: document.querySelector('[data-review-progress]').hidden,
      result: status.textContent,
      review: document.querySelector('[data-review-heading]').textContent,
      draft: document.querySelector('[data-pilot-notes]').value,
      cancelledControlHidden: document.querySelector('[data-cancel-review]').hidden,
    };
  });
  assert.match(evidence.reviewCancellation.progress, /Analyzing recording \d+ of \d+ · Falcon · .+/);
  assert(evidence.reviewCancellation.progress.startsWith('Analyzing recording ' + evidence.reviewCancellation.count + ' ·'));
  assert(evidence.reviewCancellation.progressHidden);
  assert.match(evidence.reviewCancellation.result, /cancelled.*previous review is still open/i);
  assert.equal(evidence.reviewCancellation.review, 'Flight review');
  assert.equal(evidence.reviewCancellation.draft, draft);
  assert(evidence.reviewCancellation.cancelledControlHidden);
  evidence.reviewCancellation.candidates = await readCandidates();
  assert.deepEqual(evidence.reviewCancellation.candidates, evidence.reviewed);
  evidence.reviewCancellation.logbookHashes = { before: beforeReview[manifest.falconBook], after: await hash(falcon) };
  assert.equal(evidence.reviewCancellation.logbookHashes.after, evidence.reviewCancellation.logbookHashes.before,
    'Cancellation wrote no logbook changes');
  await unlink(large);
  await browser.select(decisionByFilename(paths.reject), 'Pending');
  await ready();
  assert.equal((await readCandidates()).find((candidate) => candidate.file === basename(paths.reject)).decision, 'pending',
    'The previous review revision still accepts decisions');
  await browser.select(decisionByFilename(paths.reject), 'Reject');
  await ready();
  await review('[data-review-rebuild]');
  assert.equal(await browser.dom(() => document.querySelector('[data-review-heading]').textContent), 'Rebuild review');
  assert.equal(await browser.dom(() => document.querySelector('[data-pilot-notes]').value), draft);
  await browser.click('[data-cancel-notes]');
  await review();
  evidence.reviewCancellation.retryCandidates = await readCandidates();
  assert.deepEqual(evidence.reviewCancellation.retryCandidates, evidence.reviewed, 'Retry retained saved and imported decisions');
  assert.deepEqual(await hashTree(library), beforeReview, 'Cancellation and retry wrote no library files');
  complete();

  phase = 'empty rebuild explains how to recover';
  const rebuildSelector = '[data-approve-rebuild]';
  evidence.emptyRebuild = {};
  await selectAircraft(['Skylark']);
  await review('[data-review-rebuild]');
  evidence.emptyRebuild.noCandidates = await rebuildControls();
  assert.equal(evidence.emptyRebuild.noCandidates.available, false);
  assert.match(evidence.emptyRebuild.noCandidates.notice, /No flight candidates.*Recording analysis/);

  await selectAircraft(['Falcon']);
  await review('[data-review-rebuild]');
  const lastAccepted = decisionByFilename(paths.existing);
  for (const path of [paths.late, paths.append]) {
    await browser.select(decisionByFilename(path), 'Reject');
    await ready();
  }
  assert.equal((await readCandidates()).filter(({ decision }) => decision === 'accept').length, 1);
  await browser.select(lastAccepted, 'Pending');
  await ready();
  await browser.click(pending);
  evidence.emptyRebuild.pending = await rebuildControls();
  assert.equal(evidence.emptyRebuild.pending.available, false);
  assert.match(evidence.emptyRebuild.pending.notice, /^Resolve all pending decisions/);

  await browser.select(lastAccepted, 'Reject');
  await ready();
  assert.deepEqual(await readCandidates(), [], 'Pending-only view hides the rejected rows');
  evidence.emptyRebuild.rejected = await rebuildControls();
  assert.deepEqual(evidence.emptyRebuild.rejected, {
    notice: 'No flights are accepted. Clear Pending decisions only, then choose Accept for a flight to include.',
    available: false, proposedBooks: 0, dialogOpen: false,
  });
  assert.equal(await hash(falcon), beforeReview[manifest.falconBook], 'Rejecting the final flight preserved the one-row book');
  await browser.screenshot('flight-logs-empty-rebuild');

  await showAllCandidates();
  assert((await readCandidates()).every(({ decision }) => decision === 'reject'));
  assert.match((await rebuildControls()).notice, /^No flights are accepted\. Choose Accept/);
  await browser.select(lastAccepted, 'Accept');
  await ready();
  evidence.emptyRebuild.recovered = await rebuildControls();
  assert.deepEqual(evidence.emptyRebuild.recovered, { notice: '', available: true, proposedBooks: 1, dialogOpen: false });
  await openDialog(rebuildSelector, 'Review flight-log rebuild', 'Approve and rebuild');
  await closeDialog('[data-logbook-dialog-cancel]');
  for (const path of [paths.late, paths.append]) {
    await browser.select(decisionByFilename(path), 'Accept');
    await ready();
  }
  await selectAircraft(['Falcon', 'Quill']);
  await review();
  assert.deepEqual(await readCandidates(), expectedCandidates(expected.reviewed));
  assert.deepEqual(await hashTree(library), beforeReview, 'Empty rebuild recovery and cancelled approval made no library changes');
  complete();

  phase = 'external note invalidates the append review';
  const externalNote = 'Pilot note entered in an external editor';
  const externalEdit = original.replace('Original pilot note \\| keep', externalNote);
  assert.notEqual(externalEdit, original, 'The disposable book has the expected original note');
  evidence.appendConflict = { before: await appendControls() };
  assert(evidence.appendConflict.before.saveAvailable, 'Fixture has an actionable append preview');
  await writeFile(falcon, externalEdit);
  const externalBytes = Buffer.from(externalEdit);
  const externalTree = await hashTree(library);
  evidence.appendConflict.externalHash = externalTree[manifest.falconBook];
  await browser.click('[data-save-flights]');
  await ready();
  evidence.appendConflict.rejected = { ...await appendControls(), hash: await hash(falcon) };
  assert(evidence.appendConflict.rejected.conflictNotice, 'The stale save explains the change on disk');
  assert(!evidence.appendConflict.rejected.previewVisible && !evidence.appendConflict.rejected.saveAvailable,
    'The stale preview is dismissed and cannot be saved again');
  assert.deepEqual(await hashTree(library), externalTree, 'The rejected save preserved all library files, including the external edit');

  await browser.click('[data-logbook-refresh]');
  await ready();
  evidence.appendConflict.refreshed = {
    ...await appendControls(),
    showsExternalNote: await browser.dom((note) =>
      document.querySelector('[data-logbook-table]').textContent.includes(note), externalNote),
    hash: await hash(falcon),
  };
  assert(evidence.appendConflict.refreshed.showsExternalNote, 'Refresh displays the externally edited note');
  assert(evidence.appendConflict.refreshed.conflictNotice, 'Refresh retains the reason an explicit review is needed');
  assert(!evidence.appendConflict.refreshed.previewVisible && !evidence.appendConflict.refreshed.saveAvailable,
    'Refresh leaves Save unavailable until a fresh review');
  assert.equal(evidence.appendConflict.refreshed.reviewAction, 'Review flights again');
  assert(evidence.appendConflict.refreshed.reviewAvailable);
  assert.deepEqual(await readFile(falcon), externalBytes, 'Refresh preserved the exact external bytes');
  await browser.screenshot('flight-logs-conflict-recovery');
  await review();
  evidence.appendConflict.reReviewed = { ...await appendControls(), hash: await hash(falcon) };
  assert(evidence.appendConflict.reReviewed.saveAvailable, 'Explicit re-review enables a fresh append');
  assert(!evidence.appendConflict.reReviewed.conflictNotice, 'The fresh review clears the conflict notice');
  assert.deepEqual(await readFile(falcon), externalBytes, 'Re-review preserved the exact external bytes');
  complete();

  phase = 'append after explicit re-review';
  evidence.appendPlan = await browser.dom(() => {
    const plans = [...document.querySelectorAll('[data-review-plans] summary')];
    const report = { rows_added: 0, duplicates: 0, late_conflicts: 0 };
    for (const plan of plans) {
      const [, additions, duplicates, deferred] = plan.textContent.match(/(\d+) added .* (\d+) duplicates .* (\d+) deferred/);
      report.rows_added += Number(additions);
      report.duplicates += Number(duplicates);
      report.late_conflicts += Number(deferred);
    }
    return report;
  });
  assert.deepEqual(evidence.appendPlan, expected.appendPlan);
  await browser.click('[data-save-flights]');
  await ready();
  const appended = await readFile(falcon, 'utf8');
  const change = lines(appended).filter((line) => line.includes('| 8 | 2026-07-04'));
  assert.equal(change.length, 1);
  assert.equal(appended.replace(change[0], ''), externalEdit, 'Only the appended row changed after the external edit');
  evidence.append = {
    falcon: await displayedBook('Falcon'),
    quill: await displayedBook('Quill'),
    preservedExistingBytes: true,
  };
  assert.deepEqual(evidence.append, {
    ...expected.append,
    falcon: expected.append.falcon.map((row) => row.map((cell) => cell === 'Original pilot note | keep' ? externalNote : cell)),
  });
  complete();

  phase = 'remembered decisions and duplicates after restart';
  await restartSession('restart', profile);
  await browser.click('[data-nav="flight-logs"]');
  await browser.click('[data-history-manage]');
  await waitUi('restored library and output directory', (libraryName, outputName) =>
    document.querySelector('[data-log-library]')?.textContent.endsWith(libraryName) &&
    document.querySelector('[data-log-output-path]').textContent.endsWith(outputName),
  manifest.library, manifest.logbooks);
  await selectAircraft(['Falcon', 'Quill']);
  await review();
  evidence.restartReview = await readCandidates();
  assert.deepEqual(evidence.restartReview, expectedCandidates(expected.restartReview));
  evidence.restartFalconPlan = await browser.dom(() => [...document.querySelectorAll('[data-review-plans] summary')]
    .map((plan) => plan.textContent).find((text) => text.startsWith('Falcon ·')));
  assert.match(evidence.restartFalconPlan, /0 added · 2 retained · 2 duplicates/,
    'Restart sees the maintained and newly appended flights as duplicates');
  assert(!(await appendControls()).saveAvailable, 'Duplicate-only review cannot save');
  assert.equal(await readFile(falcon, 'utf8'), appended, 'Restart and duplicate review preserved the external edit and append');
  assert.deepEqual(await displayedBook('Falcon'), evidence.append.falcon, 'Restart displays the preserved note');
  complete();

  phase = 'notes and CSV export';
  await displayedBook('Falcon');
  await browser.button('Edit notes for flight 7', '[data-logbook-table] button');
  assert(await browser.dom((note, previous) => {
    const input = document.querySelector('[data-pilot-notes]');
    if (input.value !== previous || input.closest('form').hidden) return false;
    input.value = note;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, manifest.pilotNote, externalNote));
  await browser.click('[data-save-notes]');
  await ready();
  const edited = await readFile(falcon, 'utf8');
  const previousRow = lines(appended).find((line) => line.includes('| 7 |'));
  const editedRow = lines(edited).find((line) => line.includes('| 7 |'));
  assert(editedRow && editedRow !== previousRow);
  assert.equal(edited.replace(editedRow, previousRow), appended, 'Only the selected notes row changed');
  assert.deepEqual(await displayedBook('Falcon'), expected.csv, 'Visible table shows the saved note');
  const defaultExport = join(dirname(falcon), basename(falcon, '.md') + '.csv');
  const exported = await exportBook(defaultExport, 'flight-logs-export.csv');
  evidence.exportNotice = exported.notice;
  evidence.csv = exported.rows;
  assert.deepEqual(evidence.csv, expected.csv);
  complete();

  phase = 'reopen maintained flight';
  await browser.button('Open source for flight 8', '[data-logbook-table] button');
  const sourceName = basename(paths.append);
  const reopenedRange = await waitUi('reopened recording with the maintained flight range', (file) => {
    const range = document.querySelector('[data-range]');
    const title = document.querySelector('[data-file-title]');
    const nav = document.querySelector('[data-nav="telemetry"]');
    if (nav.getAttribute('aria-current') !== 'page' || title.textContent !== file ||
        range.hidden || !range.classList.contains('is-zoomed')) return null;
    return range.textContent;
  }, sourceName);
  await browser.click('[data-axis-ranges] summary');
  const chartRange = await waitUi('exact chart elapsed range', () =>
    document.querySelector('[data-axis-range-items] [aria-label^="Elapsed time (s):"]')?.getAttribute('aria-label'));
  assert.equal(chartRange, 'Elapsed time (s): ' + expected.reopen.elapsedSeconds.join(' to '));
  assert.equal(paths.append, expected.reopen.source[0]);
  evidence.reopen = { recording: paths.append, displayedRange: reopenedRange, elapsedSeconds: expected.reopen.elapsedSeconds };
  await browser.screenshot('flight-logs-reopen');
  complete();

  phase = 'schema gate and reviewed rebuild';
  await copyFile(join(writer, manifest.staged), join(library, paths.newMetric));
  await browser.click('[data-nav="library"]');
  await browser.click('[data-library-refresh]');
  await waitUi('library refresh', () => !document.querySelector('[data-library-refresh]').disabled);
  await browser.click('[data-nav="flight-logs"]');
  await selectAircraft(['Falcon']);
  await review();
  evidence.schemaGate = await browser.dom(() => [...document.querySelectorAll('[data-review-plans] .logbook-blocker')]
    .map((blocker) => blocker.textContent));
  assert(evidence.schemaGate.some((error) => expected.schemaGate.some((reference) => error.includes(reference))));
  assert(await browser.dom(() => document.querySelector('[data-save-flights]').disabled));
  assert.equal(await readFile(falcon, 'utf8'), edited);
  await review('[data-review-rebuild]');
  assert.equal(await readFile(falcon, 'utf8'), edited);
  await openDialog(rebuildSelector, 'Review flight-log rebuild', 'Approve and rebuild');
  evidence.proposedSchema = await browser.dom(() => document.querySelector('[data-logbook-dialog-body]').innerText);
  for (const header of expected.proposedSchema.added) assert(evidence.proposedSchema.includes(header));
  await browser.screenshot('flight-logs-rebuild');
  await closeDialog('[data-logbook-dialog-cancel]');
  assert.equal(await readFile(falcon, 'utf8'), edited, 'Cancelled rebuild preserved the original file');
  await openDialog(rebuildSelector, 'Review flight-log rebuild', 'Approve and rebuild');
  await closeDialog('[data-logbook-dialog-confirm]');
  evidence.rebuild = await displayedBook('Falcon');
  assert.deepEqual(evidence.rebuild, expected.rebuild);
  const rebuilt = await readFile(falcon, 'utf8');
  assert(rebuilt.includes(manifest.maintainedProse.replaceAll('\n', '\r\n')));
  complete();

  phase = 'review and archive checked subset';
  await review();
  const archiveAction = '[data-review-archive]';
  const archiveHeading = 'Review non-flight archive';
  const archiveConfirmation = 'Archive checked logs';
  await openDialog(archiveAction, archiveHeading, archiveConfirmation);
  const archiveInput = await hashTree(library);
  evidence.archive = await browser.dom(() => {
    const labels = [...document.querySelectorAll('[data-logbook-dialog-body] label')];
    const path = (label) => label.textContent.trim().replaceAll('\\', '/');
    return { eligible: labels.map(path).sort(),
      checkedByDefault: labels.filter((label) => label.querySelector('input').checked).map(path).sort() };
  });
  assert.deepEqual(evidence.archive.eligible, expected.archive.eligible.slice().sort());
  assert.deepEqual(evidence.archive.checkedByDefault, expected.archive.checkedByDefault.slice().sort());
  const selectOnly = async () => {
    assert(await browser.dom((selected) => {
      let selectedCount = 0;
      for (const label of document.querySelectorAll('[data-logbook-dialog-body] label')) {
        const input = label.querySelector('input');
        const keep = label.textContent.trim().replaceAll('\\', '/') === selected;
        if (keep) selectedCount++;
        if (input.checked !== keep) input.click();
      }
      return selectedCount === 1;
    }, paths.archive));
  };
  await selectOnly();
  await closeDialog('[data-logbook-dialog-cancel]');
  assert.deepEqual(await hashTree(library), archiveInput, 'Archive Cancel moved nothing');
  await openDialog(archiveAction, archiveHeading, archiveConfirmation);
  await selectOnly();
  await browser.screenshot('flight-logs-archive');
  await closeDialog('[data-logbook-dialog-confirm]');
  const archiveOutput = await hashTree(library);
  assert.equal(archiveOutput[expected.archive.moved], archiveInput[paths.archive], 'Moved data is byte-identical');
  delete archiveInput[paths.archive];
  delete archiveOutput[expected.archive.moved];
  assert.deepEqual(archiveOutput, archiveInput, 'Only the selected active source moved');
  evidence.archive.moved = expected.archive.moved;
  evidence.archive.retainedAndUnmodified = Object.keys(archiveOutput).sort();
  assert.deepEqual(evidence.archive.retainedAndUnmodified.map((path) => path.toLowerCase()).sort(),
    expected.archive.retainedAndUnmodified.map((path) => path.toLowerCase()).sort());
  await browser.click('[data-nav="library"]');
  const retainedActiveRecordings = Object.keys(archiveOutput).filter((path) =>
    /\.(csv|log)$/i.test(path) && !path.startsWith(manifest.archiveFolder + '/')).length;
  await waitUi('refreshed active library excludes archived recording', (count) =>
    document.querySelector('[data-library-status]').textContent.startsWith(count + ' logs'), retainedActiveRecordings);
  assert.deepEqual(await hashTree(frozen), { ...manifest.sha256, 'manifest.json': fixtureHash });
  complete();

  phase = 'junction review identity and archive exclusion';
  const external = join(run, 'External');
  const alias = join(library, 'Alias');
  const dated = 'Falcon-2026-07-11-bench.csv';
  await mkdir(external);
  await copyFile(join(library, paths.unchecked), join(external, dated));
  await copyFile(join(library, paths.unchecked), join(external, 'bench.csv'));
  await copyFile(join(library, paths.existing), join(external, 'flight.csv'));
  await symlink(external, alias, 'junction');
  await writeFile(join(logbooks, 'Alias-flight-log.md'), original.replace('Falcon Flight Log', 'Alias Flight Log'));
  const externalBefore = await hashTree(external);
  const libraryBefore = await hashTree(library);
  await browser.click('[data-library-refresh]');
  await waitUi('junction browsable under Alias', () => [...document.querySelectorAll('.library-model-row')]
    .some((row) => row.dataset.libraryModel === 'Alias' && row.cells[1].textContent === '3 logs'));
  await browser.button('Alias', '.library-model-row button');
  // Search exposes all matching days and branches, including Unknown date.
  await browser.dom(() => {
    const input = document.querySelector('[data-library-search]');
    input.value = 'Alias';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  evidence.junction = {
    libraryRecordings: await browser.dom(() => [...document.querySelectorAll('[data-library-file]')]
      .filter(row => row.dataset.libraryFile.split('\\').at(-2) === 'Alias')
      .map(row => row.querySelector('[data-library-filename]').textContent).sort()),
  };
  assert.deepEqual(evidence.junction.libraryRecordings, [dated, 'bench.csv', 'flight.csv'].sort(),
    'Library uses the alias folder for both dated and undated filenames');
  await browser.click('[data-nav="flight-logs"]');
  await selectAircraft(['Alias']);
  await displayedBook('Alias');
  await review();
  evidence.junction.candidates = await readCandidates();
  assert.deepEqual(evidence.junction.candidates.map(({ file, aircraft }) => [file, aircraft]), [['flight.csv', 'Alias']]);
  await openDialog(archiveAction, archiveHeading, archiveConfirmation);
  evidence.junction.excludedOnly = await browser.dom(() => ({
    paths: [...document.querySelectorAll('[data-archive-excluded] li')].map((item) => item.textContent),
    explanation: document.querySelector('[data-archive-excluded] p').textContent,
    checkboxes: document.querySelectorAll('[data-logbook-dialog-body] input[type=checkbox]').length,
    confirmHidden: document.querySelector('[data-logbook-dialog-confirm]').hidden,
  }));
  assert.deepEqual(evidence.junction.excludedOnly.paths.map(toSlash), ['Alias/bench.csv']);
  assert.match(evidence.junction.excludedOnly.explanation, /junction/);
  assert.equal(evidence.junction.excludedOnly.checkboxes, 0);
  assert(evidence.junction.excludedOnly.confirmHidden);
  await closeDialog('[data-logbook-dialog-cancel]');

  await selectAircraft(['Falcon']);
  await review();
  await openDialog(archiveAction, archiveHeading, archiveConfirmation);
  evidence.junction.filenamePrecedence = await browser.dom(() => ({
    paths: [...document.querySelectorAll('[data-archive-excluded] li')].map((item) => item.textContent),
    checkboxes: document.querySelectorAll('[data-logbook-dialog-body] input[type=checkbox]').length,
  }));
  assert.deepEqual(evidence.junction.filenamePrecedence.paths.map(toSlash), ['Alias/' + dated],
    'Flight Logs uses the dated filename aircraft before its folder');
  assert(evidence.junction.filenamePrecedence.checkboxes > 0);
  await browser.screenshot('flight-logs-junction-archive');
  await closeDialog('[data-logbook-dialog-cancel]');
  evidence.junction.linkStillPresent = (await lstat(alias)).isSymbolicLink();
  assert(evidence.junction.linkStillPresent, 'The Windows junction was retained');
  evidence.junction.targetHashes = { before: externalBefore, after: await hashTree(external) };
  assert.deepEqual(evidence.junction.targetHashes.after, evidence.junction.targetHashes.before,
    'Junction target files stayed in place and byte-identical');
  assert.deepEqual(await hashTree(library), libraryBefore, 'Junction review and preview made no library changes');
  complete();

  phase = 'generated logbook and exports retain full recorded precision';
  evidence.precision = await verifyLogbookUnits({
    browser, library, logbooks, template: join(library, paths.existing),
    waitUi, ready, selectAircraft, review, displayedBook, exportBook,
  });
  complete();

  phase = 'source compatibility';
  evidence.sourceCompatibility = await verifyOpenSource({ browser, waitUi, directory: run, chooseOutput });
  complete();

  phase = 'aircraft history, selected refresh and exact flight samples';
  evidence.history = await verifyHistory({
    browser, waitUi, chooseOutput, hashTree, compactMetrics, desktopMetrics, exportCsv,
    openDialog, closeDialog, staged: join(frozen, manifest.staged),
    directory: run, flight: join(frozen, manifest.library, paths.existing),
    uncertain: join(frozen, manifest.library, paths.accept),
  });
  complete();

  phase = 'passive fleet updates, flight evidence, decisions and equipment periods';
  const fleetProfile = join(run, 'fleet-webview');
  await restartSession('fleet', fleetProfile);
  const fleet = {
    waitUi, pressKey, hashTree, compactMetrics, desktopMetrics, root: join(run, 'Fleet Library'),
    flight: join(frozen, manifest.library, paths.existing), uncertain: join(frozen, manifest.library, paths.accept),
    ground: join(frozen, manifest.library, paths.archive),
  };
  evidence.fleet = await verifyFleet(browser, fleet);
  complete();

  phase = 'acknowledged fleet finding and reference survive restart';
  await restartSession('fleetRestart', fleetProfile);
  assert.deepEqual(evidence.sessions.fleet.webviewExceptions, [], 'Fleet WebView exceptions');
  await verifyFleetRestart(browser, fleet, evidence.fleet);
  complete();
} catch (error) {
  evidence.error = { phase, message: error.stack ?? String(error) };
  console.error(error);
  if (browser?.isConnected()) {
    try {
      await browser.screenshot('flight-logs-failure');
      await writeFile(join(output, 'flight-logs-failure.txt'), await browser.dom(() => document.body.innerText));
    } catch (diagnosticError) {
      evidence.diagnosticError = String(diagnosticError);
    }
  }
} finally {
  try {
    await browser?.close();
    if (evidence.sessions.fleetRestart) {
      assert.deepEqual(evidence.sessions.fleetRestart.webviewExceptions, [], 'Fleet restart WebView exceptions');
    }
  } catch (error) {
    evidence.cleanupError = String(error);
  }
  await writeFile(join(output, 'flight-logs.json'), JSON.stringify(evidence, null, 2) + '\n');
  if (evidence.error || evidence.cleanupError) process.exitCode = 1;
  else console.log('Verified packaged flight logbook and archive cases');
}
