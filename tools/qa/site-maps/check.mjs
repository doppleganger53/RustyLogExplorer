// Check the NSIS-extracted app against recorded or freshly generated site-map expectations.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { cpus, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';
import { measureAggregate, observeIndex, readCombined, readHistory } from './queries.mjs';
import { readVisibleSiteMaps } from './interactions.mjs';
import { readVisibleSitePicker } from './picker.mjs';
import { checkPowerCorrection } from './power-correction.mjs';

const [executableArg, referenceArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && referenceArg && outputArg && revision,
  'Usage: node tools/qa/site-maps/check.mjs EXE REFERENCE_JSON OUTPUT REVISION');
const executable = resolve(executableArg);
const output = resolve(outputArg);
const reference = JSON.parse(await readFile(referenceArg, 'utf8'));
const executableHash = await hash(executable);
const base = dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);
const evidence = {
  revision, referenceRevision: reference.revision, installerExecutableSha256: executableHash,
  host: { windows: release(), cpu: cpus()[0]?.model, logicalCores: cpus().length, node: process.version },
  matchedSettings: reference.settings,
  packagedCommands: { scans: [], generation: {} },
  visibleWorkflow: {},
  errors: {},
};
await mkdir(output, { recursive: true });
const browser = await createPackagedSession({
  mapDiagnostics: true,
  executable, profile: join(output, '..', 'site-maps-webview2'), output, evidence,
});

async function hash(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function hashLibrary(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await hashLibrary(root, path));
    else if (entry.isFile()) files.push([path.slice(root.length + 1), await hash(path)]);
  }
  return files.sort(([left], [right]) => left.localeCompare(right));
}

function invokeTimed(command, args) {
  return browser.dom(async (command, args) => {
    const start = performance.now();
    const result = await window.__TAURI_INTERNALS__.invoke(command, args).catch(error => {
      throw Error(String(error));
    });
    return { result, elapsedMs: performance.now() - start };
  }, command, args);
}

async function invoke(command, args) {
  return (await invokeTimed(command, args)).result;
}

async function runCase(name, action) {
  try {
    await action();
    console.log('Verified ' + name + ' in NSIS build ' + revision);
  } catch (error) {
    evidence.errors[name] = error.stack ?? String(error);
    console.error(name, error);
    if (browser.isConnected()) {
      try {
        await browser.screenshot('failure-' + name);
        await writeFile(join(output, 'failure-' + name + '.txt'), await browser.dom(() => document.body.innerText));
      } catch (diagnosticError) {
        evidence.errors[name + ' diagnostic'] = String(diagnosticError);
      }
    }
  }
}

async function indexPhase(root, expected, name, trial) {
  const list = await invokeTimed('scan_library', { path: root });
  assert.equal(list.result.reduce((count, group) => count + group.files.length, 0), expected.libraryCount,
    name + ' browsable file count');
  const indexed = await invokeTimed('site_index', { path: root });
  const observation = {
    libraryMs: list.elapsedMs,
    siteIndexMs: list.elapsedMs + indexed.elapsedMs,
    indexAfterBrowseMs: indexed.elapsedMs,
    revision: indexed.result.revision,
    scanned: indexed.result.scanned,
    cached: indexed.result.cached,
    removed: indexed.result.removed,
    statuses: indexed.result.statusCounts,
    sites: [],
  };
  trial[name] = observation;
  observation.sites = observeIndex(indexed.result, expected, name);
  return indexed.result;
}

async function benchmarkCommands(snapshot, site) {
  const timings = evidence.packagedCommands.generation;
  const modes = [['2d', undefined], ['3d', 'gps']];
  for (const [mode] of modes) timings[mode] = [];
  for (let index = 0; index < reference.generation['2d'].length; index++) {
    for (const [mode, height] of modes) {
      const { result, elapsedMs } = await measureAggregate(invokeTimed, snapshot, site, height);
      const occupied = (height ? result.cubes : result.cells).length;
      assert.equal(occupied, reference.generation[mode][index].occupied, mode + ' benchmark workload occupied cells');
      assert.equal(result.cacheHit, false, 'Alternating 2D/3D runs measure query generation');
      timings[mode].push({ queryMs: elapsedMs, occupied, cacheHit: result.cacheHit });
    }
  }
  const repeated = await measureAggregate(invokeTimed, snapshot, site, 'gps');
  assert.equal(repeated.result.cacheHit, true, 'The identical 3D command uses the computed volume');
  timings.reusedVolume = { queryMs: repeated.elapsedMs, occupied: repeated.result.cubes.length, cacheHit: true };
}

async function fixtureInput(index) {
  const directory = join(output, '..', 'site-maps-inputs-' + index);
  const extras = String(reference.settings.extraNoGps);
  await exec('python', [join(base, 'fixtures.py'), directory, '--extras', extras]);
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  return { directory, manifest, root: join(directory, manifest.library), legacy: join(directory, manifest.legacy) };
}

async function runTrial(input, index) {
  const expected = reference.scans[index];
  const trial = {};
  evidence.packagedCommands.scans.push(trial);
  const originals = await hashLibrary(input.root);
  const legacyBefore = await hash(input.legacy);
  assert.equal((await invoke('import_legacy', { path: input.legacy })).sites, 1, 'Imported one named site');
  const initial = await indexPhase(input.root, expected.initial, 'initial', trial);
  const initialSite = initial.sites.find((site) => site.name === input.manifest.site.name);
  assert(initialSite, 'Imported site name was attached to the detected site');
  const unchanged = await indexPhase(input.root, expected.unchanged, 'unchanged', trial);
  if (index === 0) {
    await runCase('combined-commands', async () => {
      evidence.packagedCommands.combined = await readCombined(invoke, unchanged, initialSite, reference);
    });
    await runCase('history-commands', async () => {
      evidence.packagedCommands.history = await readHistory(invoke, unchanged, initialSite, reference);
    });
    await runCase('generation-timing', () => benchmarkCommands(unchanged, initialSite));
    await runCase('visible-site-workflow', async () => {
      await readVisibleSiteMaps({ browser, input, reference, siteId: initialSite.id, evidence: evidence.visibleWorkflow });
    });
  }
  assert.deepEqual(await hashLibrary(input.root), originals, 'Indexing and rendering preserved every recording');
  const { updatedName: name, updatedNotes: notes } = input.manifest.site;
  if (index !== 0 || !evidence.visibleWorkflow.savedSite) {
    const beforeSave = index === 0 ? await invoke('site_index', { path: input.root }) : unchanged;
    await invoke('site_save', { revision: beforeSave.revision, siteId: initialSite.id, name, notes });
  }
  await exec('python', [join(base, 'fixtures.py'), input.directory, '--change']);
  const changedFiles = await hashLibrary(input.root);
  const changed = await indexPhase(input.root, expected.changed, 'changed', trial);
  const refreshedSite = changed.sites.find((site) => site.name === name);
  assert(refreshedSite, 'Saved site remains visible after the library changes');
  assert.equal(refreshedSite.id, initialSite.id, 'Site identity remains stable across refreshes');
  assert.equal(refreshedSite.notes, notes, 'Saved multiline notes survived refresh');
  assert.deepEqual(refreshedSite.origin, initialSite.origin, 'History grid origin stayed fixed');
  assert.notDeepEqual(refreshedSite.center, initialSite.center, 'Changed recordings moved the live center');
  assert.deepEqual(await hashLibrary(input.root), changedFiles, 'Refresh preserved every recording');
  assert.equal(await hash(input.legacy), legacyBefore, 'Original legacy database remained byte-identical');
  if (index === 0 && evidence.visibleWorkflow.savedSite) {
    await runCase('visible-refresh', async () => {
      await browser.click('[data-site-refresh]');
      evidence.visibleWorkflow.refreshed = await waitFor(() => browser.dom((name, notes) => {
        const site = document.querySelector('[data-site-select]').selectedOptions[0];
        const status = document.querySelector('[data-site-scan]').textContent;
        const ready = document.querySelector('[data-site-refresh]').textContent === 'Refresh site index';
        const options = [...document.querySelector('[data-site-history-date]').options].map(({ value }) => value);
        const displayedNotes = document.querySelector('[data-site-notes]').value;
        const displayedName = document.querySelector('[data-site-name]').value;
        if (!ready || displayedName !== name || displayedNotes !== notes || !options.includes('2026-11-05')) return null;
        return { status, name: displayedName, label: site.text, notes: displayedNotes, dates: options.filter(Boolean) };
      }, name, notes), 'visible refresh retains notes and adds November to the timeline');
      assert.equal(evidence.visibleWorkflow.refreshed.label, name + ' — 11 recordings · latest 2026-11-05');
    });
  }
}

try {
  const trials = [];
  for (let index = 0; index < reference.scans.length; index++) trials.push(await fixtureInput(index));
  const started = performance.now();
  await browser.start();
  await waitFor(() => browser.dom(() => document.readyState === 'complete' &&
    Boolean(document.querySelector('[data-nav="sites"]')) &&
    typeof window.__TAURI_INTERNALS__?.invoke === 'function'), 'packaged site-map app and Tauri bridge');
  evidence.startupMs = performance.now() - started;
  const [width, height] = reference.browser.viewport;
  await browser.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  evidence.viewport = await browser.dom(() => [window.innerWidth, window.innerHeight, window.devicePixelRatio]);
  for (const [index, input] of trials.entries()) {
    await runCase('index-trial-' + index, () => runTrial(input, index));
  }
  await runCase('visible-site-picker', async () => {
    evidence.sitePicker = {};
    await readVisibleSitePicker({ browser, input: trials[0], evidence: evidence.sitePicker });
  });
  await runCase('power-correction', async () => {
    evidence.powerCorrection = await checkPowerCorrection(browser, invoke, join(output, '..', 'site-maps-power-correction'));
  });
  await runCase('sidebar-expansion-persistence', async () => {
    await browser.button('Site maps');
    const expanded = () => browser.dom(() => {
      const normalization = document.querySelector('[data-site-normalization-settings]');
      const display = document.querySelector('[data-site-display-settings]');
      return normalization && display ? { normalization: normalization.open, display: display.open } : null;
    });
    const before = await waitFor(expanded, 'mounted Site maps disclosures');
    for (const name of ['normalization', 'display']) {
      if (before[name]) continue;
      await browser.dom(name => new Promise(resolve => {
        const section = document.querySelector(`[data-site-${name}-settings]`);
        section.addEventListener('toggle', () => resolve(section.open), { once: true });
        section.querySelector('summary').click();
      }), name);
    }
    const bothExpanded = { normalization: true, display: true };
    assert.deepEqual(await expanded(), bothExpanded);
    const originalPage = await browser.dom(() => performance.timeOrigin);
    await browser.cdp('Page.reload');
    await waitFor(() => browser.dom(page => performance.timeOrigin !== page &&
      Boolean(document.querySelector('[data-nav="sites"]')), originalPage), 'reloaded app');
    await browser.button('Site maps');
    const restored = await waitFor(expanded, 'Site maps disclosures after a fresh mount');
    assert.deepEqual(restored, bothExpanded);
    evidence.sidebarExpansionAfterReload = restored;
  });
} catch (error) {
  evidence.errors.runner = error.stack ?? String(error);
  console.error(error);
} finally {
  try {
    await browser.close();
  } catch (error) {
    evidence.errors.cleanup = String(error);
  }
  await writeFile(join(output, 'site-maps.json'), JSON.stringify(evidence, null, 2) + '\n');
  if (Object.keys(evidence.errors).length) process.exitCode = 1;
}
