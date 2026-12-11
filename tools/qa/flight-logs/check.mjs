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

function readCandidates() {
  return browser.dom(() => [...document.querySelectorAll('[data-review-candidates] tbody tr')].map((row) => ({
    aircraft: row.cells[0].textContent,
    file: row.cells[1].textContent,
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
  return '[data-review-candidates] select[aria-label^="Decision for ' + basename(file) + ' at "]';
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
  await browser.cdp('Emulation.setDeviceMetricsOverride', {
    width: 1400, height: 850, deviceScaleFactor: 1, mobile: false,
  });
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
  await browser.select(decisionByFilename(paths.accept), 'Accept');
  await ready();
  assert(await browser.dom(() => document.querySelector('[data-save-flights]').disabled));
  await browser.select(decisionByFilename(paths.reject), 'Reject');
  await ready();
  assert(await browser.dom(() => !document.querySelector('[data-save-flights]').disabled));
  evidence.reviewed = await readCandidates();
  assert.deepEqual(evidence.reviewed, expectedCandidates(expected.reviewed));
  complete();

  phase = 'cancel a rebuild and keep the previous review';
  const large = join(library, 'Falcon', 'Falcon-2026-06-30-large.csv');
  const [header, row] = (await readFile(join(library, paths.unchecked), 'utf8')).split(/\r?\n/, 2);
  await writeFile(large, header + '\n' + (row + '\n').repeat(300_000));
  await displayedBook('Falcon');
  await browser.button('Edit notes for flight 7', '[data-logbook-table] button');
  const draft = 'Unsaved pilot note retained during cancellation';
  await browser.dom((note) => {
    const input = document.querySelector('[data-pilot-notes]');
    input.value = note;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, draft);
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
  assert.match(evidence.reviewCancellation.progress, /Analyzing recording \d+ of \d+/);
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

  phase = 'append';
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
  assert.equal(appended.replace(change[0], ''), original, 'Only the appended row changed');
  evidence.append = {
    falcon: await displayedBook('Falcon'),
    quill: await displayedBook('Quill'),
    preservedExistingBytes: true,
  };
  assert.deepEqual(evidence.append, expected.append);
  complete();

  phase = 'notes and CSV export';
  await displayedBook('Falcon');
  await browser.button('Edit notes for flight 7', '[data-logbook-table] button');
  assert(await browser.dom((note) => {
    const input = document.querySelector('[data-pilot-notes]');
    if (input.value !== 'Original pilot note | keep' || input.closest('form').hidden) return false;
    input.value = note;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, manifest.pilotNote));
  await browser.click('[data-save-notes]');
  await ready();
  const edited = await readFile(falcon, 'utf8');
  const previousRow = lines(appended).find((line) => line.includes('| 7 |'));
  const editedRow = lines(edited).find((line) => line.includes('| 7 |'));
  assert(editedRow && editedRow !== previousRow);
  assert.equal(edited.replace(editedRow, previousRow), appended, 'Only the selected notes row changed');
  assert.deepEqual(await displayedBook('Falcon'), expected.csv, 'Visible table shows the saved note');
  const defaultExport = join(dirname(falcon), basename(falcon, '.md') + '.csv');
  const csvPath = join(output, 'flight-logs-export.csv');
  await browser.click('[data-logbook-export]');
  await exec('powershell.exe', ['-NoProfile', '-Sta', '-File', join(tools, '../shared/save-dialog.ps1'),
    '-Executable', executable, '-ExpectedDestination', defaultExport, '-EvidenceDirectory', output],
  { timeout: 30000 });
  await ready();
  evidence.exportNotice = await browser.dom(() => document.querySelector('[data-log-status]').textContent);
  assert.equal(evidence.exportNotice, 'Exported ' + basename(defaultExport) + '.');
  await rename(defaultExport, csvPath);
  const csvRows = await exec('python', ['-c',
    'import csv,json,sys; print(json.dumps(list(csv.reader(open(sys.argv[1],encoding="utf-8-sig",newline="")))))', csvPath]);
  evidence.csv = JSON.parse(csvRows.stdout);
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

  phase = 'remembered decisions after restart';
  await browser.close();
  browser = undefined;
  await waitFor(async () => {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command',
      '@(Get-Process -Name rusty-log-explorer -ErrorAction SilentlyContinue).Id; exit 0']);
    return !stdout.trim();
  }, 'the first packaged process to exit', 15);
  await startSession('restart', profile);
  await browser.click('[data-nav="flight-logs"]');
  await waitUi('restored library and output directory', (libraryName, outputName) =>
    document.querySelector('[data-log-library]')?.textContent.endsWith(libraryName) &&
    document.querySelector('[data-log-output-path]').textContent.endsWith(outputName),
  manifest.library, manifest.logbooks);
  await selectAircraft(['Falcon', 'Quill']);
  await review();
  evidence.restartReview = await readCandidates();
  assert.deepEqual(evidence.restartReview, expectedCandidates(expected.restartReview));
  assert.equal(await readFile(falcon, 'utf8'), edited, 'Restart and preview made no logbook changes');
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
  const rebuildSelector = '[data-approve-rebuild]';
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
    .some((row) => row.cells[0].textContent.trim() === 'Alias' && row.cells[1].textContent === '3'));
  await browser.button('Alias', '.library-model-row button');
  evidence.junction = {
    libraryRecordings: await browser.dom(() => [...document.querySelectorAll('.library-file-row button[title]')]
      .filter((button) => button.title.split('\\').at(-2) === 'Alias')
      .map((button) => button.textContent.trim()).sort()),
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

  phase = 'source compatibility';
  evidence.sourceCompatibility = await verifyOpenSource({ browser, waitUi, directory: run });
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
  } catch (error) {
    evidence.cleanupError = String(error);
  }
  await writeFile(join(output, 'flight-logs.json'), JSON.stringify(evidence, null, 2) + '\n');
  if (evidence.error || evidence.cleanupError) process.exitCode = 1;
  else console.log('Verified packaged flight logbook and archive cases');
}
