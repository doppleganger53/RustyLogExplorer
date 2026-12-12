// Alternate the visible benchmark legs sequentially on one disposable Windows runner.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';

const usage = 'Usage: node tools/qa/benchmarks/heatmap.mjs EXTRACTED_RUSTY_EXE SLOPPY_CHECKOUT OUTPUT RUSTY_REVISION';
if (process.argv[2] === '--help') {
  console.log(usage);
  process.exit(0);
}
const [executableArg, referenceArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && referenceArg && outputArg && revision, usage);
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
  && process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');

const execute = promisify(execFile);
const local = (name) => fileURLToPath(new URL(name, import.meta.url));
const reference = resolve(referenceArg);
const executable = resolve(executableArg);
const output = resolve(outputArg);
const scratch = await mkdtemp(join(tmpdir(), 'heatmap-benchmark-'));
const input = join(scratch, 'fixture');
const pin = 'ba1659f4bf4568e3ec1cee118451005618ed55dc';
const mapViewport = [1100, 700];
const summaryMinHeight = 72;
const initialMetrics = { width: mapViewport[0], height: mapViewport[1], deviceScaleFactor: 1, mobile: false };
const scope = { from: '2025-05-12', to: '2026-10-01', channel: 'VFR 2.4G(%)', edge: 5, height: 'gps' };
// Same opaque synthetic tile as the packaged site-map check.
const raster = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPw8g0AAAHMAOhFkB6DAAAAAElFTkSuQmCC';
const tile = Buffer.from(raster, 'base64');
const tileHeaders = { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };
// Qt 6.11 WebEngine builds without SwiftShader. Use the runner's D3D11 software rasterizer in both apps.
const gpuFlags = '--use-gl=angle --use-angle=d3d11-warp';
const tileRequests = [];
const tileServer = createServer((request, response) => {
  if (!/^\/sloppy\/\d+\/\d+\/\d+\.png$/.test(request.url)) {
    response.writeHead(404).end();
    return;
  }
  tileRequests.push(request.url);
  response.writeHead(200, tileHeaders).end(tile);
});

const evidence = {
  revision, referenceRevision: pin,
  host: { windows: release(), cpu: cpus()[0]?.model, logicalCores: cpus().length, node: process.version },
  settings: { ...scope, mapViewport, devicePixelRatio: 1, gpsScale: 1, opacity: 0.72, basemap: 'OpenStreetMap',
    distance: 'm', altitude: 'm', rustySummaryMinHeightCssPx: summaryMinHeight,
    tileMode: 'identical synthetic replay, no upstream basemap traffic', gpuFlags,
    index: 'warm, 0 read/scanned and 135 cached per leg', groundStart: 'no generated result in either app',
    volumeStart: 'painted and settled 2D heatmap',
    cache: 'fresh process and first GPS request each leg, followed by a 2D round trip in the same process' },
  boundaries: {
    ground: {
      start: 'Activate the visible Generate heatmap button after selecting the same filters',
      draw: 'First ground-layer draw with cells (Rusty) or completed MapLibre render with the central cell (Sloppy)',
      paintAndPick: 'First following animation callback with a matching hover readout at the same central cell',
    },
    start: 'Dispatch normal Display 3D change to visible app (native Qt combo or web select)',
    draw: 'First instanced WebGL draw for all eight cubes after selection',
    paintAndPick: 'First following animation callback with a ready overlay and a matching MapLibre hover readout',
    resultDelivered: { sloppy: 'Qt main thread submits the successful query result to its WebEngine map',
      rusty: 'WebView2 DOM observer sees the query result staged by the site view' },
  },
  limitations: [
    'Before timing, Rusty reserves room for the two-line coverage summary so status changes do not resize the map.',
    'Visible pinned Qt source and NSIS release use different distributions and embedded browsers.',
    'Overlay draw and hover prove in-app rendering and interaction. Browser frames do not establish Windows presentation times.',
    'Both WebGL canvases and drawing buffers are 1100×700 at DPR 1. Browser document and outer-window sizes are recorded separately.',
    'Tile bytes match. Qt reads from a loopback HTTP server. WebView2 reads from a local CDP response.',
    'The first Generate activation loads a new Qt map document. The Rusty app draws into an already mounted map.',
    'Ground raster request counts are sampled when the host retrieves the browser timing result.',
    'Qt browser/host clock alignment is bounded by half the best local callback round trip. Rusty uses one browser clock.',
    'Result delivery is observed at two app-specific handoff points. A cached transition executes no query.',
  ],
  pairs: [],
};

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function libraryDigest(folder, relative = '') {
  const entries = await readdir(join(folder, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await libraryDigest(folder, path));
    else if (entry.isFile()) files.push([path.replaceAll('\\', '/'), hash(await readFile(join(folder, path)))]);
  }
  return files;
}

async function rustLeg(trial, fixture, screenshots) {
  const leg = {};
  const browser = await createPackagedSession({ mapDiagnostics: true, executable, profile: join(scratch, trial + '-webview2'), output,
    evidence: leg, graphicsArguments: gpuFlags });
  try {
    await browser.start();
    await waitFor(() => browser.dom(() => document.readyState === 'complete'
      && typeof window.__TAURI_INTERNALS__?.invoke === 'function'
      && Boolean(document.querySelector('[data-nav="library"]'))), 'Rusty app and native invoke bridge', 25);
    leg.outerWindow = await browser.cdp('Browser.getWindowForTarget').then(({ bounds }) => bounds, () => browser.dom(() => ({
      width: outerWidth, height: outerHeight, source: 'browser-reported outer dimensions',
    })));
    await browser.cdp('Emulation.setDeviceMetricsOverride', initialMetrics);
    leg.engine = await browser.cdp('Browser.getVersion');
    const rasterRequests = [];
    await browser.cdp('Network.enable');
    await browser.cdp('Network.setCacheDisabled', { cacheDisabled: true });
    browser.on('Fetch.requestPaused', async ({ request, requestId }) => {
      try {
        const url = new URL(request.url);
        if (url.hostname !== 'tile.openstreetmap.org') {
          await browser.cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          return;
        }
        rasterRequests.push(url.pathname);
        await browser.cdp('Fetch.fulfillRequest', {
          requestId, responseCode: 200, body: raster,
          responseHeaders: Object.entries(tileHeaders).map(([name, value]) => ({ name, value })),
        });
      } catch (error) {
        // The renderer can cancel a tile request before its synthetic response arrives.
        if (!String(error.message).includes('Invalid InterceptionId')) throw error;
      }
    });
    const providers = ['tile.openstreetmap.org', 'imagery.nationalmap.gov', 'gibs.earthdata.nasa.gov'];
    await browser.cdp('Fetch.enable', { patterns: providers.map(host => ({ urlPattern: `https://${host}/*` })) });

    const invoke = (command, args) => browser.dom((command, args) => window.__TAURI_INTERNALS__.invoke(command, args), command, args);
    await invoke('import_legacy', { path: fixture.legacy });
    const index = await invoke('site_index', { path: fixture.library });
    const site = index.sites.find(site => site.name === fixture.manifest.site.name);
    assert(site, 'Expected named benchmark site in the index');
    // Match Sloppy's metre-based tooltips. Earlier builds displayed metres
    // unconditionally. Keep the same strict hover checks for both versions.
    if (await browser.dom(() => Boolean(document.querySelector('[data-nav="settings"]')))) {
      await browser.click('[data-nav="settings"]');
      await waitFor(() => browser.dom(() => document.querySelector('[data-unit-controls]:enabled')?.getClientRects().length),
        'Rusty display units ready');
      await browser.select('[data-unit="distance"]', 'auto-m');
      await browser.select('[data-unit="altitude"]', 'm');
      leg.displayUnits = await waitFor(() => browser.dom(() => {
        if (document.querySelector('[data-unit-status]').textContent !== 'Saved') return null;
        return { distance: document.querySelector('[data-unit="distance"]').value,
          altitude: document.querySelector('[data-unit="altitude"]').value };
      }), 'metric distance and altitude saved before timing');
      assert.deepEqual(leg.displayUnits, { distance: 'auto-m', altitude: 'm' });
    }
    await browser.button('Library');
    await browser.pick('Open library', fixture.library);
    await browser.button('Site maps');
    leg.warmIndex = await waitFor(() => browser.dom(() => {
      const text = document.querySelector('[data-site-scan]')?.textContent;
      return /\b0 scanned · 135 cached\b/.test(text) && text;
    }), 'warm Rusty site index', 25);
    await browser.select('[data-site-select]', String(site.id));
    await browser.click('[data-site-heatmap-view]');
    await browser.click('[data-site-display-settings] summary');
    await browser.select('[data-site-basemap]', 'osm');
    await browser.select('[data-site-channel]', scope.channel);
    assert.equal(await browser.dom(() => Number(document.querySelector('[data-site-grid]').value)), scope.edge,
      'The manual generation benchmark starts with the default 5 m grid');
    await browser.select('[data-site-height]', scope.height);
    await browser.dom(({ from, to }) => {
      for (const [field, value] of [['from', from], ['to', to]]) {
        const input = document.querySelector(`[data-site-${field}]`);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, scope);
    assert.equal(await browser.dom(() => document.querySelector('[data-site-normalize]').checked), false);

    const ground = () => browser.dom(() => {
      const state = window.__rustySitesQa?.getState();
      return state?.ready && state.view === 'combined' && state.displayMode === '2d' && state.cells.length && state;
    });
    const settle = (delay) => browser.dom((ms) => new Promise((done) => {
      setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => done(true))), ms);
    }), delay);
    // Allow for the later coverage summary before fitting the outer document.
    // Keep all controls and text visible without resizing during either timed leg.
    await browser.dom(height => {
      document.querySelector('[data-sites] .sites-summary').style.minHeight = height + 'px';
    }, summaryMinHeight);
    // Adjust the outer web document to compensate for Rusty's actual toolbars and sidebar.
    const metrics = { ...initialMetrics };
    await waitFor(() => browser.dom(() => Boolean(document.querySelector('[data-sites] .maplibregl-canvas'))),
      'Rusty base map before first Generate');
    for (let attempt = 0; attempt < 5; attempt++) {
      const actual = await browser.dom(() => {
        const canvas = document.querySelector('[data-sites] .maplibregl-canvas');
        return [canvas.clientWidth, canvas.clientHeight];
      });
      if (actual[0] === mapViewport[0] && actual[1] === mapViewport[1]) break;
      assert(attempt < 4, 'Could not size the live Rusty map canvas: ' + actual.join('×'));
      metrics.width += mapViewport[0] - actual[0];
      metrics.height += mapViewport[1] - actual[1];
      await browser.cdp('Emulation.setDeviceMetricsOverride', metrics);
      await settle(120);
    }
    await settle(250);
    await browser.cdp('Runtime.evaluate', { expression: await readFile(local('./heatmap-paint.js'), 'utf8') });

    const paintResult = (name) => waitFor(async () => {
      const status = await browser.dom(() => window.heatmapBenchmark.status());
      assert(!status.error, status.error);
      return status.result;
    }, name, 25);

    const groundRequestsBefore = rasterRequests.length;
    const groundStart = await browser.dom(() => {
      const button = document.querySelector('[data-site-generate]');
      const state = window.__rustySitesQa.getState();
      if (!button?.getClientRects().length || button.disabled || button.textContent !== 'Generate heatmap'
        || state.displayMode !== '2d' || state.cells.length) throw new Error('Expected first visible 2D Generate');
      const start = window.heatmapBenchmark.armGround();
      button.click();
      return start;
    });
    const groundResult = await paintResult('painted and pickable Rusty Combined ground heatmap');
    const groundRequests = rasterRequests.length - groundRequestsBefore;
    const recordings = await browser.dom(() => {
      const result = document.querySelector('[data-site-result]').textContent;
      const match = result.match(/ · ([\d,]+)(?: of ([\d,]+))? recordings?$/);
      return match && [match[1], match[2] ?? match[1]].map(value => Number(value.replaceAll(',', '')));
    });
    assert.equal(groundResult.volumeQueryCount, 0);
    leg.groundCount = groundResult.cells.length;
    leg.ground = {
      drawMs: groundResult.drawEpoch - groundStart, paintAndPickMs: groundResult.epoch - groundStart,
      pick: groundResult.pick, camera: groundResult.camera, renderSettings: groundResult.renderSettings,
      cells: groundResult.cells, recordings, rasterRequests: groundRequests,
      rasterRequestsBeforeGenerate: groundRequestsBefore,
    };
    await settle(1100);

    async function transition(phase, fresh) {
      const requestsBefore = rasterRequests.length;
      const start = await browser.dom(() => {
        const display = document.querySelector('[data-site-display]');
        if (display.value !== '2d' || display.disabled) throw new Error('Expected enabled 2D display control');
        display.value = '3d';
        const start = window.heatmapBenchmark.arm(8);
        display.dispatchEvent(new Event('change', { bubbles: true }));
        return start;
      });
      const result = await paintResult(`${phase} painted and pickable WebView2 overlay`);
      const transitionRequests = rasterRequests.length - requestsBefore;
      assert.equal(result.queryCount, 1, 'One 3D query across both passes');
      assert.equal(result.reused, !fresh, 'Rusty 3D cache behavior');
      if (screenshots) {
        await settle(250);
        await browser.screenshot('rusty-' + phase);
      }
      const picks = await browser.dom(() => window.heatmapBenchmark.visiblePicks());
      return {
        drawMs: result.drawEpoch - start, paintAndPickMs: result.epoch - start,
        resultDeliveredMs: result.resultEpoch === null ? null : result.resultEpoch - start,
        queryCount: result.queryCount, reused: result.reused, cubes: result.cubes,
        camera: result.camera, pick: result.picked, visiblePicks: picks,
        rasterRequests: transitionRequests,
        renderSettings: await browser.dom(() => window.heatmapBenchmark.settings()),
      };
    }

    leg.fresh = await transition('fresh', true);
    await browser.select('[data-site-display]', '2d');
    assert.equal((await waitFor(ground, 'painted Rusty return to ground')).cells.length, leg.groundCount);
    await settle(250);
    leg.reused = await transition('reused', false);
    leg.totalSyntheticTileRequests = rasterRequests.length;
    assert(leg.totalSyntheticTileRequests > 0, 'Expected Rusty to use the synthetic raster');
    return leg;
  } catch (error) {
    if (browser.isConnected()) {
      await browser.screenshot(trial + '-rusty-failure').catch(() => {});
      const snapshot = await browser.dom(() => ({ status: window.heatmapBenchmark?.status(), text: document.body.innerText,
        url: location.href, nativeInvokeType: typeof window.__TAURI_INTERNALS__?.invoke }))
        .catch(diagnostic => ({ error: String(diagnostic) }));
      await writeFile(join(output, trial + '-rusty-failure.json'), JSON.stringify({ ...leg, snapshot }, null, 2));
    }
    throw error;
  } finally {
    await browser.close();
  }
}

async function sloppyLeg(trial, screenshots) {
  const before = tileRequests.length;
  const folder = join(scratch, trial);
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', QT_QPA_PLATFORM: 'windows',
    QTWEBENGINE_CHROMIUM_FLAGS: gpuFlags, QT_SCALE_FACTOR: '1' };
  const result = await execute('python', [local('./sloppy-heatmap.py'), reference, input, folder, output,
    String(tileServer.address().port), String(screenshots)], { env, timeout: 180_000 });
  if (result.stderr.trim()) console.log(result.stderr.trim());
  const leg = JSON.parse(await readFile(join(output, trial + '-sloppy.json'), 'utf8'));
  leg.totalSyntheticTileRequests = tileRequests.length - before;
  assert(leg.totalSyntheticTileRequests > 0, 'Expected Sloppy to use the synthetic raster');
  return leg;
}

async function waitForDesktopExit() {
  const inspection = `$owned = Get-Process -Name 'rusty-log-explorer','QtWebEngineProcess' -ErrorAction SilentlyContinue
try { if ($owned) { $owned | Wait-Process -Timeout 10 -ErrorAction Stop } } catch { Write-Error $_; exit 1 }
exit 0`;
  await execute('powershell.exe', ['-NoProfile', '-Command', inspection], { timeout: 20_000 });
}

function cubeValues(cubes) {
  return cubes.map(cube => cube.slice(0, 6)).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

function verifyRenderer({ mapViewport: actual, drawingBuffer, dpr, visibility, gpu }) {
  assert.deepEqual(actual, mapViewport, 'Map viewport in CSS pixels');
  assert.deepEqual(drawingBuffer, mapViewport, 'WebGL drawing buffer in pixels');
  assert.equal(dpr, initialMetrics.deviceScaleFactor);
  assert.equal(visibility, 'visible');
  assert.match(gpu ?? '', /ANGLE.*Microsoft Basic Render Driver.*D3D11/i);
}

function verify(pair) {
  assert.equal(pair.sloppy.groundCount, pair.rusty.groundCount, 'Same number of ground cells');
  for (const app of ['sloppy', 'rusty']) {
    const ground = pair[app].ground;
    verifyRenderer(ground.renderSettings);
    assert(ground.drawMs > 0 && ground.paintAndPickMs >= ground.drawMs, 'Ground draw and pick occur after Generate');
    assert.deepEqual(ground.pick.cell, [0, 0, 66, 2, 1], 'Hover reads the same central ground cell');
    assert.deepEqual(ground.recordings, [7, 10], 'Same used and eligible recording counts');
    assert.deepEqual(ground.camera.pitch, 0);
    assert.deepEqual(ground.camera.bearing, 0);
    assert.deepEqual([...ground.cells].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
      [[-2, 0, 37.5, 112, 4], [-1, 0, 88, 2, 1], [0, 0, 66, 2, 1], [2, 0, 20, 3, 1]],
      'Same ground cells, aggregate values and sample/recording counts');
    for (const phase of ['fresh', 'reused']) {
      const result = pair[app][phase];
      assert.equal(result.cubes.length, 8);
      assert(result.pick && result.visiblePicks.length === 8, 'All eight cubes have matching ray-hit tooltips');
      assert.equal(result.reused, phase === 'reused');
      assert(result.drawMs > 0 && result.paintAndPickMs >= result.drawMs, 'Draw and pick occur after selection');
      if (phase === 'fresh') {
        assert(result.resultDeliveredMs > 0 && result.resultDeliveredMs <= result.paintAndPickMs,
          'Fresh delivery occurs after selection and before the matching pick');
      } else assert.equal(result.resultDeliveredMs, null);
      verifyRenderer(result.renderSettings);
      assert.deepEqual(cubeValues(result.cubes), cubeValues(evidence.pairs[0].sloppy.fresh.cubes),
        'All eight GPS bands, signal values and sample/recording counts agree across applications and trials');
    }
  }
  assert.deepEqual(pair.rusty.webviewExceptions, []);
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

await mkdir(output, { recursive: true });
try {
  const git = (...args) => execute('git', ['-C', reference, ...args]).then(result => result.stdout.trim());
  assert.equal(await git('rev-parse', 'HEAD'), pin);
  assert.equal(await git('status', '--porcelain', '--untracked-files=no'), '', 'Pinned source checkout must be clean');
  evidence.referenceTree = await git('rev-parse', 'HEAD^{tree}');
  evidence.executableSha256 = hash(await readFile(executable));
  evidence.tileSha256 = hash(tile);
  await execute('python', [local('../site-maps/fixtures.py'), input]);
  const manifest = JSON.parse(await readFile(join(input, 'manifest.json'), 'utf8'));
  const fixture = { manifest, library: join(input, manifest.library), legacy: join(input, manifest.legacy) };
  const digest = await libraryDigest(fixture.library);
  evidence.settings.librarySha256 = hash(JSON.stringify(digest));
  const legacyHash = hash(await readFile(fixture.legacy));
  await new Promise((done, fail) => tileServer.once('error', fail).listen(0, '127.0.0.1', done));

  for (const [index, order] of [['sloppy', 'rusty'], ['rusty', 'sloppy'], ['sloppy', 'rusty']].entries()) {
    const trial = 'pair-' + (index + 1);
    const pair = { trial, order };
    evidence.pairs.push(pair);
    for (const app of order) {
      console.log(`${trial}: running ${app} 2D Generate and fresh and cached 3D transitions`);
      pair[app] = app === 'sloppy' ? await sloppyLeg(trial, index === 0) : await rustLeg(trial, fixture, index === 0);
      await waitForDesktopExit();
    }
    verify(pair);
    const describe = (app) => `${app} ${pair[app].ground.paintAndPickMs.toFixed(2)} ms ground, `
      + `${pair[app].fresh.paintAndPickMs.toFixed(2)} ms fresh, `
      + `${pair[app].reused.paintAndPickMs.toFixed(2)} ms reused`;
    console.log(`${trial}: ${describe('sloppy')} | ${describe('rusty')}`);
  }
  assert.equal(hash(await readFile(fixture.legacy)), legacyHash, 'Original metadata remained unchanged');
  assert.deepEqual(await libraryDigest(fixture.library), digest, 'Every original fixture file remained unchanged');
  evidence.medians = Object.fromEntries(['sloppy', 'rusty'].map((app) => [app, {
    groundPaintAndPickMs: median(evidence.pairs.map(pair => pair[app].ground.paintAndPickMs)),
    freshDrawMs: median(evidence.pairs.map(pair => pair[app].fresh.drawMs)),
    freshPaintAndPickMs: median(evidence.pairs.map(pair => pair[app].fresh.paintAndPickMs)),
    freshResultDeliveredMs: median(evidence.pairs.map(pair => pair[app].fresh.resultDeliveredMs)),
    reusedPaintAndPickMs: median(evidence.pairs.map(pair => pair[app].reused.paintAndPickMs)),
  }]));
  console.log(JSON.stringify(evidence.medians, null, 2));
} catch (error) {
  evidence.error = error.stack ?? String(error);
  if (error.stderr) evidence.stderr = error.stderr;
  if (error.stdout) evidence.stdout = error.stdout;
  console.error(evidence.error);
  if (evidence.stderr) console.error(evidence.stderr);
  process.exitCode = 1;
} finally {
  await new Promise((done) => tileServer.close(done));
  await writeFile(join(output, 'heatmap-m6.json'), JSON.stringify(evidence, null, 2) + '\n');
}
