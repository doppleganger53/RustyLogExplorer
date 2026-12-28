// Match the visible library workflow on one disposable Windows runner.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertObservations } from '../site-maps/queries.mjs';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';

const usage = 'Usage: node tools/qa/benchmarks/library.mjs EXTRACTED_RUSTY_EXE SLOPPY_CHECKOUT OUTPUT RUSTY_REVISION';
if (process.argv[2] === '--help') {
  console.log(usage);
  process.exit(0);
}
const [executableArg, referenceArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && referenceArg && outputArg && revision, usage);
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
  && process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');

const execute = promisify(execFile);
const local = name => fileURLToPath(new URL(name, import.meta.url));
const reference = resolve(referenceArg);
const executable = resolve(executableArg);
const output = resolve(outputArg);
const scratch = await mkdtemp(join(tmpdir(), 'library-benchmark-'));
const template = join(scratch, 'template');
const addition = join(template, 'added.csv');
const addedPath = 'Aether Glider/flight-2026-11-05.csv';
const pin = 'ba1659f4bf4568e3ec1cee118451005618ed55dc';
const extras = 1000;
const viewport = [992, 728, 1];
const [width, height] = viewport;
const phaseNames = ['initial', 'unchanged', 'added'];
const apps = ['sloppy', 'rusty'];
const graphicsArguments = '--use-gl=angle --use-angle=d3d11-warp';
const python = (...args) => execute('python', [local('./sloppy-library.py'), ...args], {
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', QT_QPA_PLATFORM: 'windows',
    QT_SCALE_FACTOR: '1', QTWEBENGINE_CHROMIUM_FLAGS: graphicsArguments },
  timeout: 180_000,
});

const evidence = {
  revision, referenceRevision: pin,
  host: { windows: release(), cpu: cpus()[0]?.model, logicalCores: cpus().length, node: process.version },
  settings: { viewport, extras, addedPath, workload: 'M3 mixture plus 1,000 small no-GPS CSVs. The deliberately broken ZIP is omitted.',
    cache: 'Fresh processes, app databases, WebView profiles and paths. Identical pre-read of each fixture. OS cache is not flushed. Refreshes reuse each process and its index.',
    raster: 'No upstream tile access. No heatmap is generated.',
    nativeBounds: 'Both native frames fit the desktop. The taskbar can overlap the bottom of each window. The exercised controls and collapsed model rows fit above it.' },
  boundaries: {
    initial: 'The same native folder picker helper marks the verified folder confirmation immediately before sending IDOK.',
    refresh: 'Immediately before the visible Refresh control activates.',
    browse: 'Populated collapsed aircraft groups and usable library controls. Qt records synchronous handler return. WebView records the completed DOM summary and re-enabled Refresh.',
    site: 'New site list published and scan controls ready. Qt records the finished scan callback. WebView records the new DOM state after Cancel scan returns to Refresh site index.',
  },
  limitations: [
    'This is a high-file-count corpus. Most recordings are one row, so it does not establish performance for a high-byte-count archive.',
    'Pinned Qt source and the NSIS release use different desktop runtimes. Qt keeps its library visible next to reception controls. Rusty has separate views and maintains site controls while Library is visible.',
    'Readiness is measured in application state. Initial timings use the common system clock across the picker and app, with millisecond resolution at confirmation.',
  ],
  pairs: [],
};

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function fingerprints(root, directory = '') {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await fingerprints(root, relative));
    else if (entry.isFile()) files.push([relative.replaceAll('\\', '/'), digest(await readFile(join(root, relative)))]);
  }
  return files.sort(([a], [b]) => a.localeCompare(b));
}

async function waitForWindowsExit() {
  const inspection = `$owned = Get-Process -Name 'rusty-log-explorer','QtWebEngineProcess' -ErrorAction SilentlyContinue
try { if ($owned) { $owned | Wait-Process -Timeout 15 -ErrorAction Stop } } catch { Write-Error $_; exit 1 }
exit 0`;
  await execute('powershell.exe', ['-NoProfile', '-Command', inspection], { timeout: 25_000 });
}

async function armRustyPhase(browser, initial) {
  await browser.dom(initial => {
    const status = document.querySelector('[data-library-status]');
    const refresh = document.querySelector('[data-library-refresh]');
    const siteButton = document.querySelector('[data-site-refresh]');
    const siteStatus = document.querySelector('[data-site-scan]');
    let started;
    let scanningLibrary = false;
    let scanningSites = false;
    let browseReady;
    window.libraryBenchmarkResult = null;
    const observer = new MutationObserver(() => {
      const now = initial ? Date.now() : performance.now();
      if (status.textContent === 'Scanning library…') {
        scanningLibrary = true;
        started ??= now;
      }
      if (started === undefined) return;
      if (scanningLibrary && !refresh.disabled && /\d+ logs? · \d+ models?/.test(status.textContent)) {
        browseReady ??= now;
      }
      if (siteButton.textContent === 'Cancel scan') scanningSites = true;
      if (browseReady === undefined || !scanningSites || siteButton.textContent !== 'Refresh site index') return;
      observer.disconnect();
      window.libraryBenchmarkResult = { started, browseReady, siteReady: now, browseStatus: status.textContent,
        siteStatus: siteStatus.textContent };
    });
    for (const target of [status, refresh, siteButton, siteStatus]) {
      observer.observe(target, { childList: true, attributes: true, attributeFilter: ['disabled'] });
    }
    if (!initial) {
      if (refresh.disabled || !refresh.getClientRects().length) throw Error('Library Refresh is unavailable');
      started = performance.now();
      refresh.click();
    }
  }, initial);
}

async function rustLeg(library, path, database, leg) {
  const browser = await createPackagedSession({ executable, profile: join(path, 'webview'), output,
    evidence: leg, graphicsArguments });
  leg.controls = ['Library', 'Open library', 'Refresh', 'Site maps'];
  leg.phases = {};
  try {
    await browser.start();
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-Command', `
      $apps = @(Get-Process -Name 'rusty-log-explorer')
      if ($apps.Count -ne 1 -or !$apps[0].MainWindowHandle) { throw 'Expected one visible Rusty app window' }
      $apps[0] | Select-Object Path, @{n='Handle';e={$_.MainWindowHandle.ToInt64()}} | ConvertTo-Json -Compress
    `]);
    const native = JSON.parse(stdout);
    assert.equal(native.Path.toLowerCase(), executable.toLowerCase());
    leg.geometry = JSON.parse((await python('rust-window', String(native.Handle), String(width), String(height))).stdout);
    assert(leg.geometry.visible && !leg.geometry.minimized, JSON.stringify(leg.geometry));
    assert.equal(leg.geometry.dpi, 96, JSON.stringify(leg.geometry));
    await browser.cdp('Network.enable');
    await browser.cdp('Network.setBlockedURLs', { urls: ['https://*'] });
    leg.engine = await browser.cdp('Browser.getVersion');
    const webViewport = () => browser.dom(() => [innerWidth, innerHeight, devicePixelRatio]);
    await waitFor(async () => {
      leg.viewport = await webViewport();
      return leg.viewport.every((value, index) => value === viewport[index]);
    }, 'matched native WebView client');
    leg.webScreen = await browser.dom(() => [screen.width, screen.height]);
    assert.deepEqual(leg.webScreen, leg.geometry.screen.slice(2));
    assert.equal(await browser.dom(() => document.visibilityState), 'visible');
    // Mount the site controls before timing. Their background updates avoid including route entry or map startup.
    await browser.button('Site maps');
    await waitFor(() => browser.dom(() => document.querySelector('[data-site-refresh]')?.textContent === 'Open library'),
      'empty site controls');
    await browser.button('Library');
    await waitFor(() => browser.dom(() => document.querySelector('[data-library-refresh]').getClientRects().length),
      'visible Library controls');
    const aboveTaskbar = leg.geometry.workArea[1] + leg.geometry.workArea[3] - leg.geometry.clientOrigin[1];
    assert(await browser.dom(bottom => [...document.querySelectorAll('[data-library-pick], [data-library-refresh]')]
      .every(element => {
        const rect = element.getBoundingClientRect();
        return rect.height > 0 && rect.top >= 0 && rect.bottom <= bottom;
      }), aboveTaskbar), 'Library controls fit above the taskbar');

    for (const phase of phaseNames) {
      if (phase === 'added') {
        const added = join(library, addedPath);
        const { atime, mtime } = await stat(addition);
        await copyFile(addition, added);
        await utimes(added, atime, mtime);
      }
      const initial = phase === 'initial';
      await armRustyPhase(browser, initial);
      let confirmation;
      if (initial) {
        const picker = await browser.pick('Open library', library, true);
        confirmation = Number(picker.match(/^ConfirmMs: (\d+)\s*$/m)?.[1]);
        assert(Number.isSafeInteger(confirmation), 'Expected the native folder confirmation marker');
      }
      const { started, browseReady, siteReady, ...result } = await waitFor(
        () => browser.dom(() => window.libraryBenchmarkResult), `${phase} UI ready`, 90);
      const timingStart = confirmation ?? started;
      result.browseMs = browseReady - timingStart;
      result.siteIndexMs = siteReady - timingStart;
      if (initial) {
        result.nativeConfirmToScanningMs = started - timingStart;
        assert(result.nativeConfirmToScanningMs >= 0, 'Native confirmation must precede the WebView scanning state');
      }
      leg.phases[phase] = result;
      const items = await browser.dom(bottom => ({
        groups: [...document.querySelectorAll('.library-model-row')].map(row => ({
          name: row.cells[0].querySelector('button').textContent.trim(), count: parseInt(row.cells[1].textContent, 10),
          collapsed: row.cells[0].querySelector('button').getAttribute('aria-expanded') === 'false',
          visible: !!row.getClientRects().length && row.getBoundingClientRect().bottom <= bottom,
        })),
        siteCount: document.querySelector('[data-site-select]').options.length,
        error: document.querySelector('[data-error]').textContent,
      }), aboveTaskbar);
      assert(!items.error, items.error);
      assert(items.groups.every(group => group.visible && group.collapsed), 'Collapsed visible model rows');
      result.groups = Object.fromEntries(items.groups.map(({ name, count }) => [name, count]));
      result.siteCount = items.siteCount;
      const match = result.siteStatus.replaceAll(',', '').match(/(\d+) scanned · (\d+) cached/);
      assert(match, result.siteStatus);
      [result.scanned, result.cached] = match.slice(1).map(Number);
      result.index = JSON.parse((await python('rust-index', database, library)).stdout);
      result.indexed = Object.keys(result.index.sources).length;
      assert.deepEqual(await webViewport(), viewport);
    }
    await browser.button('Aether Glider');
    const first = await waitFor(() => browser.dom(() => {
      if (!document.querySelector('[data-library-analysis]').hidden) return;
      return document.querySelector('[data-library-preview-file]')?.title;
    }), 'most recent recorded day', 90);
    // The runner's temp path can use an 8.3 alias that differs from the native picker result.
    leg.addedBrowsePath = relative(await realpath(library), await realpath(first)).replaceAll('\\', '/');
    assert.equal(leg.addedBrowsePath, addedPath, 'Newest added recording appears in its browsable aircraft');
  } finally {
    await browser.close();
  }
  assert.deepEqual(leg.webviewExceptions, []);
}

function verifyLeg(leg) {
  assert.deepEqual(leg.viewport, viewport);
  assert.deepEqual(leg.geometry.client, viewport.slice(0, 2));
  const [x, y, outerWidth, outerHeight] = leg.geometry.frame;
  const [left, top, areaWidth, areaHeight] = leg.geometry.screen;
  assert(x >= left && y >= top && x + outerWidth <= left + areaWidth && y + outerHeight <= top + areaHeight,
    'Window frame fits the desktop screen: ' + JSON.stringify(leg.geometry));
  assert.equal(leg.addedBrowsePath, addedPath);
  const phases = leg.phases;
  const { initial, unchanged, added } = phases;
  assert.deepEqual(unchanged.index, initial.index, 'Unchanged refresh retains each indexed source and site');
  assert.deepEqual(added.index.sources, { ...initial.index.sources, [addedPath.toLowerCase()]: 'ok' });
  const primary = index => index.sites.find(site => Math.abs(site.center[0] - 0.125) < 0.01);
  assert.deepEqual(primary(added.index).records, [...primary(initial.index).records, addedPath.toLowerCase()].sort());
  assert.equal(primary(added.index).id, primary(initial.index).id);
  assert.deepEqual(added.index.sites.filter(site => site !== primary(added.index)),
    initial.index.sites.filter(site => site !== primary(initial.index)), 'Remote site remains unchanged');

  for (const [name, phase] of Object.entries(phases)) {
    const addition = name === 'added' ? 1 : 0;
    assert(phase.browseMs > 0 && phase.siteIndexMs >= phase.browseMs, `${name}: browse and index times are ordered`);
    assert.deepEqual(phase.groups, { 'Aether Glider': 4 + addition, 'Altitude Case': 2,
      'Beacon Trainer': extras + 1, 'Opposite Field': 1 });
    assert.equal(phase.siteCount, 2);
    assert.equal(phase.indexed, extras + 14 + addition);
    assert.equal(phase.scanned, name === 'initial' ? extras + 14 : addition);
    assert.equal(phase.cached, name === 'initial' ? 0 : extras + 14);
    const statuses = {};
    for (const status of Object.values(phase.index.sources)) statuses[status] = (statuses[status] ?? 0) + 1;
    assert.deepEqual(statuses, { ok: 12 + addition, no_gps: extras + 1, duplicate: 1 });
    phase.statuses = statuses;
  }
}

function compare(pair) {
  for (const phase of phaseNames) {
    const referenceIndex = pair.sloppy.phases[phase].index;
    const rustIndex = pair.rusty.phases[phase].index;
    assert.deepEqual(rustIndex.sources, referenceIndex.sources, `${phase}: exact source keys and statuses`);
    const sorted = index => [...index.sites].sort((a, b) => a.center[0] - b.center[0]);
    assertObservations(sorted(rustIndex).map(({ center, records }) => ({ center, records })),
      sorted(referenceIndex).map(({ center, records }) => ({ center, records })), `${phase}: matched site assignments`, 2e-7);
    for (const app of apps) {
      const observation = pair[app].phases[phase];
      observation.index = {
        sourceStatusSha256: digest(JSON.stringify(Object.entries(observation.index.sources).sort())),
        sites: observation.index.sites,
      };
    }
  }
}

await mkdir(output, { recursive: true });
try {
  const git = (...args) => execute('git', ['-C', reference, ...args]).then(result => result.stdout.trim());
  assert.equal(await git('rev-parse', 'HEAD'), pin);
  assert.equal(await git('status', '--porcelain', '--untracked-files=no'), '', 'Pinned source checkout must be clean');
  const packageProof = JSON.parse(await readFile(join(output, 'package-provenance.json'), 'utf8'));
  evidence.executableSha256 = digest(await readFile(executable));
  assert.equal(revision, packageProof.buildSha, 'Expected the verified Windows build SHA');
  assert.equal(evidence.executableSha256, packageProof.extractedExecutable.sha256, 'Expected the verified NSIS package payload');
  const roaming = (await execute('powershell.exe', ['-NoProfile', '-Command',
    "[Environment]::GetFolderPath('ApplicationData')"])).stdout.trim();
  assert(roaming, 'Windows Roaming AppData is required');
  const stateDir = join(roaming, 'io.github.doppleganger53.rustylogexplorer.portable');
  const stateFiles = ['rusty-state.sqlite3', 'rusty-state.sqlite3-wal', 'rusty-state.sqlite3-shm', 'rusty-state.sqlite3-journal'];
  const database = join(stateDir, stateFiles[0]);
  await waitForWindowsExit();
  for (const name of stateFiles) {
    await stat(join(stateDir, name)).then(() => assert.fail('Run library QA before any other Rusty exercise on this runner'),
      error => { if (error.code !== 'ENOENT') throw error; });
  }
  await mkdir(stateDir, { recursive: true });
  await python('fixture', template, String(extras));
  const { library: libraryName } = JSON.parse(await readFile(join(template, 'manifest.json'), 'utf8'));
  const baseFingerprints = await fingerprints(join(template, libraryName));
  const addedHash = digest(await readFile(addition));
  evidence.settings.initialInputSha256 = digest(JSON.stringify(baseFingerprints));
  evidence.settings.addedInputSha256 = addedHash;

  for (const [index, order] of [apps, [...apps].reverse(), apps].entries()) {
    const pair = { order };
    evidence.pairs.push(pair);
    for (const app of order) {
      console.log(`Library trial ${index + 1}: ${app}`);
      const path = join(scratch, String(index + 1), app);
      const library = join(path, libraryName);
      await cp(join(template, libraryName), library, { recursive: true, preserveTimestamps: true });
      assert.deepEqual(await fingerprints(library), baseFingerprints, 'Equal input bytes pre-read before each leg');
      if (app === 'sloppy') {
        const resultPath = join(path, 'sloppy.json');
        try {
          await python('sloppy', reference, library, addition, resultPath, String(width), String(height));
        } finally {
          pair.sloppy = JSON.parse(await readFile(resultPath, 'utf8').catch(error => {
            if (error.code === 'ENOENT') return '{}';
            throw error;
          }));
        }
      } else {
        pair.rusty = {};
        try {
          await rustLeg(library, path, database, pair.rusty);
        } finally {
          await waitForWindowsExit();
          // Move only the app-state files created by this leg, on their original volume.
          const parked = await mkdtemp(join(stateDir, 'library-benchmark-'));
          for (const name of stateFiles) {
            await rename(join(stateDir, name), join(parked, name)).catch(error => {
              if (error.code !== 'ENOENT') throw error;
            });
          }
        }
      }
      await waitForWindowsExit();
      assert.deepEqual(await fingerprints(library), [...baseFingerprints, [addedPath, addedHash]]
        .sort(([a], [b]) => a.localeCompare(b)), 'Every recording survives all three actions with identical bytes');
      verifyLeg(pair[app]);
    }
    compare(pair);
  }
  const median = values => [...values].sort((a, b) => a - b)[1];
  evidence.medians = Object.fromEntries(phaseNames.map(phase => [phase, Object.fromEntries(apps.map(app => [app,
    Object.fromEntries(['browseMs', 'siteIndexMs'].map(field => [field,
      median(evidence.pairs.map(pair => pair[app].phases[phase][field]))]))]))]));
  console.log(JSON.stringify(evidence.medians, null, 2));
} catch (error) {
  evidence.error = error.stack ?? String(error);
  if (error.stderr) evidence.stderr = error.stderr;
  if (error.stdout) evidence.stdout = error.stdout;
  console.error(evidence.error, evidence.stderr ?? '');
  process.exitCode = 1;
} finally {
  await writeFile(join(output, 'library-m6.json'), JSON.stringify(evidence, null, 2) + '\n');
}
