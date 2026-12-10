// Exercise the NSIS-extracted program on a disposable Windows test runner.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { appearanceChecks } from './rusty-m2-appearance.mjs';

const [executableArg, inputsArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && inputsArg && outputArg && revision, 'Usage: rusty-m2-packaged.mjs EXE INPUTS OUTPUT REVISION');
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');

const executable = resolve(executableArg);
const inputs = resolve(inputsArg);
const output = resolve(outputArg);
const base = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(base, '../../fixtures/m2');
const reference = JSON.parse(await readFile(join(base, 'sloppy-m2-reference.json'), 'utf8'));
const library = join(inputs, 'Synthetic Library');
const legacy = join(inputs, 'legacy.sqlite3');
const legacyBefore = await readFile(legacy);
const exec = promisify(execFile);
const evidence = {
  revision, referenceRevision: reference.revision,
  installerExecutableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
  checks: {},
};
await mkdir(output, { recursive: true });

async function waitFor(probe, description, seconds = 15) {
  const until = performance.now() + seconds * 1000;
  do {
    const value = await probe();
    if (value) return value;
    await sleep(80);
  } while (performance.now() < until);
  assert.fail(`Timed out waiting for ${description}`);
}

async function availablePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

function sameNumber(actual, expected, description, tolerance = 1e-6) {
  if (expected === null) assert.equal(actual, null, description);
  else assert(actual !== null && Math.abs(actual - expected) <= tolerance, `${description}: expected ${expected}, got ${actual}`);
}

const port = await availablePort();
const profile = join(output, '..', 'm2-webview2');
const browserArguments = `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`;
const executableName = 'rusty-log-explorer.exe';
const ownedPolicies = [];
let app;

async function configureWebView() {
  assert.equal(basename(executable), executableName);
  // WebView2 Runtime 150+ ignores environment overrides in elevated apps.
  // Scope these policies to this executable on the disposable runner.
  // https://github.com/MicrosoftEdge/WebView2Feedback/issues/5645
  for (const [name, value] of Object.entries({ AdditionalBrowserArguments: browserArguments, UserDataFolder: profile })) {
    const key = `HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\${name}`;
    const selectors = [key, '/v', executableName, '/reg:64'];
    const exists = await exec('reg.exe', ['query', ...selectors]).then(() => true, (error) => {
      if (error.code !== 1) throw error;
      return false;
    });
    assert(!exists, `Runner already has a policy for ${executableName} under ${name}`);
    await exec('reg.exe', ['add', ...selectors, '/t', 'REG_SZ', '/d', value, '/f']);
    ownedPolicies.push({ selectors, value });
    const current = await exec('reg.exe', ['query', ...selectors]);
    assert(current.stdout.includes(value), `Expected WebView2 policy under ${name}`);
  }
}

async function releaseWebViewPolicies() {
  for (const { selectors, value } of ownedPolicies.reverse()) {
    const current = await exec('reg.exe', ['query', ...selectors]);
    assert(current.stdout.includes(value), 'The runner WebView2 policy changed while the test was running');
    await exec('reg.exe', ['delete', ...selectors, '/f']);
  }
}

let socket;
let sequence = 0;
const inflight = new Map();
const exceptions = [];

async function connect() {
  const discovery = evidence.webviewDiscovery = { port };
  const target = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) });
      discovery.status = response.status;
      const pages = await response.json();
      discovery.targets = pages.map(({ type, url }) => ({ type, url }));
      delete discovery.lastError;
      return pages.find(({ type, url }) => type === 'page' && /\/\/tauri\.localhost\//.test(url));
    } catch (error) {
      discovery.lastError = String(error.cause ?? error);
      assert.equal(app.exitCode, null, 'Packaged application exited during startup');
      return null;
    }
  }, 'the isolated WebView2 target', 25);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, reject) => {
    socket.addEventListener('open', done, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
    const pending = inflight.get(message.id);
    if (pending) {
      inflight.delete(message.id);
      if (message.error) pending.reject(Error(message.error.message));
      else pending.resolve(message.result);
    }
  });
  await cdp('Runtime.enable');
}

function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      inflight.delete(id);
      reject(Error(`${method} timed out`));
    }, 10000);
    inflight.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function dom(operation, ...args) {
  const result = await cdp('Runtime.evaluate', {
    expression: `(${operation})(${args.map((arg) => JSON.stringify(arg)).join(',')})`,
    returnByValue: true, awaitPromise: true,
  });
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function button(name, selector = 'button, a[data-nav], [role=button], [role=tab]') {
  await waitFor(() => dom((name, selector) => {
    const element = [...document.querySelectorAll(selector)].find((candidate) => {
      const label = candidate.getAttribute('aria-label') ?? candidate.querySelector('[data-open-label]')?.textContent ?? candidate.textContent.trim();
      return candidate.getClientRects().length && !candidate.disabled && label === name;
    });
    if (!element) return false;
    element.click();
    return true;
  }, name, selector), `button ${name}`);
}

async function click(selector) {
  await waitFor(() => dom((selector) => {
    const element = document.querySelector(selector);
    if (!element || !element.getClientRects().length || element.disabled) return false;
    element.click();
    return true;
  }, selector), selector);
}

async function select(selector, label) {
  await waitFor(() => dom((selector, label) => {
    const element = document.querySelector(selector);
    if (!element) return false;
    const option = [...element.options].find(({ text, value }) => text === label || value === label);
    if (!option) return false;
    element.value = option.value;
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, label), `${selector} option ${label}`);
}

async function pick(name, path) {
  await button(name);
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Sta', '-File', join(base, 'rusty-m2-native-picker.ps1'),
    '-ProcessId', String(app.pid), '-Selection', path], { timeout: 45000 });
  console.log(stdout.trim());
}

async function readGroups(groups) {
  return waitFor(() => dom((names) => {
    const result = [...document.querySelectorAll('tr')].flatMap((row) => {
      if (!row.getClientRects().length) return [];
      const cells = [...row.querySelectorAll('td, th')];
      const aircraft = cells[0]?.querySelector('button');
      const name = aircraft?.getAttribute('aria-label') ?? aircraft?.textContent.trim();
      if (!names.includes(name)) return [];
      return [{ aircraft: name, count: Number(cells[1].textContent.trim()), expanded: aircraft.getAttribute('aria-expanded') === 'true' }];
    });
    return result.length === names.length ? result : null;
  }, groups.map(({ aircraft }) => aircraft)), 'all three aircraft groups');
}

async function textVisible(text) {
  return waitFor(() => dom((text) => document.body.innerText.includes(text), text), text);
}

async function screenshot(name) {
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(output, `${name}.png`), Buffer.from(data, 'base64'));
}

async function ensurePrimary() {
  await button('Telemetry');
  const ready = await dom(() => document.body.innerText.includes('primary.csv') && document.querySelector('[data-next]')?.disabled === false);
  if (ready) return;
  await pick('Open log', join(fixtures, 'primary.csv'));
  await textVisible('primary.csv');
  await waitFor(() => dom(() => document.querySelector('[data-next]')?.disabled === false), 'primary chart');
}

async function libraryChecks() {
  await button('Library');
  const start = performance.now();
  await pick('Open library', library);
  const initial = await readGroups(reference.library.initial);
  // This duration includes automation of the native picker. It is evidence of
  // workflow completion only; it does not measure comparative scan performance.
  const workflowMs = Math.round(performance.now() - start);
  const withoutFiles = (groups) => groups.map(({ first_files, ...group }) => group);
  assert.deepEqual(initial, withoutFiles(reference.library.initial));
  assert.equal(initial.reduce((count, group) => count + group.count, 0), reference.library.total);
  await button('Model / Log');
  const modelSorted = await readGroups(reference.library.model_sort);
  assert.deepEqual(modelSorted, withoutFiles(reference.library.model_sort));
  await button('Aether Glider');
  const filenames = await waitFor(() => dom(() => {
    const names = [...document.querySelectorAll('tr button')].map((item) => item.textContent.trim());
    const files = names.filter((name) => ['primary.csv', 'comparison.log', 'no-gps.csv'].includes(name));
    return files.length === 3 ? files : null;
  }), 'three expanded recordings');
  assert.deepEqual(filenames, reference.library.model_sort[0].first_files);
  evidence.checks.library = { initial, modelSorted, filenames, workflowMs };
  await screenshot('library');
  await button('primary.csv');
  await textVisible('primary.csv');
  await waitFor(() => dom(() => document.querySelector('[data-next]')?.disabled === false), 'primary chart');
}

const numberFrom = (value) => {
  const text = value?.replaceAll('−', '-').replaceAll(',', '');
  const match = text?.match(/[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?/i);
  return match ? Number(match[0]) : null;
};

async function inspectedSourceRow() {
  return numberFrom(await dom(() => document.querySelector('[data-inspector-row]')?.textContent));
}

async function compareChecks() {
  await ensurePrimary();
  const first = await dom(() => ({
    checked: document.querySelector('[data-compare-toggle]').checked,
    mode: document.querySelector('[data-compare-alignment]').selectedOptions[0].text,
  }));
  assert.equal(first.checked, reference.compare.default.enabled);
  assert.match(first.mode, /Absolute|Clock/i);
  await pick('Load Compare', join(library, 'Aether Glider', 'Nested', 'comparison.log'));
  await waitFor(() => dom(() => document.querySelector('[data-compare-toggle]')?.checked), 'active comparison');

  await dom(() => {
    const wanted = new Set(['Voltage', 'Current', 'RSSI', 'Primary Only']);
    for (const input of document.querySelectorAll('[data-channel-list] input[aria-label^="Show "]')) {
      const name = input.getAttribute('aria-label').slice('Show '.length);
      if (wanted.has(name.split('(')[0].trim()) !== input.checked) input.click();
    }
  });
  async function goToRow(referenceRow) {
    // Sloppy numbers the first recording row 1. Rusty displays its source ID 0.
    const desired = referenceRow - 1;
    let row = await inspectedSourceRow();
    while (row !== desired) {
      const previous = row;
      await click(row === null || row < desired ? '[data-next]' : '[data-prev]');
      row = await waitFor(async () => {
        const next = await inspectedSourceRow();
        // Return an object so source row 0 satisfies the wait as well.
        return next !== null && next !== previous ? { next } : null;
      }, `moving sample selection from source row ${previous ?? 'unselected'}`).then(({ next }) => next);
    }
  }

  async function readExpected(expected, description) {
    let last;
    await waitFor(async () => {
      const readings = await dom(() => Object.fromEntries([...document.querySelectorAll('[data-inspector-values] .sample-value')].map((item) => {
        const name = item.querySelector('dt').textContent.trim();
        return [name, [item.querySelector('dd')?.innerText,
          item.querySelector('[data-compare-reading]')?.innerText,
          item.querySelector('[data-compare-delta]')?.innerText]];
      })));
      last = Object.fromEntries(Object.entries(readings).map(([key, values]) => [key, values.map(numberFrom)]));
      return Object.entries(expected).every(([name, values]) => {
        const actual = last[name] ?? last[name.split('(')[0]];
        return actual && values.every((value, index) => value === null ? actual[index] === null :
          actual[index] !== null && Math.abs(value - actual[index]) < 0.001);
      });
    }, `${description} paired values`).catch((error) => {
      throw Error(`${error.message}. Observed ${JSON.stringify(last)}`);
    });
    return last;
  }

  const combined = { default: first };
  for (const mode of ['Absolute', 'Relative']) {
    if (mode === 'Relative') {
      const label = await dom(() => [...document.querySelector('[data-compare-alignment]').options].find((option) => /Relative|Elapsed/i.test(option.text)).text);
      await select('[data-compare-alignment]', label);
    }
    combined[mode] = {};
    for (const [key, expected] of Object.entries(reference.compare[mode].readings)) {
      const row = Number(key);
      await goToRow(row);
      combined[mode][key] = await readExpected(expected, `${mode}, row ${row}`);
      if (mode === 'Absolute' && row === 3) await screenshot('compare-clock');
    }
  }
  await click('[data-compare-toggle]');
  await goToRow(1);
  evidence.checks.compare = combined;
}

const mapSelector = '.flight-map[data-flight-map]';
const timeline = '[data-map-time]';
const markerSelect = (index) => `[data-map-marker][aria-label="Marker value ${index}"]`;

async function rangeAt(selector, fraction) {
  await dom((selector, fraction) => {
    const input = document.querySelector(selector);
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    input.value = String(min + (max - min) * fraction);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, fraction);
}

async function mapPosition(row) {
  return waitFor(() => dom((row) => {
    const marker = document.querySelector('[data-map-position]');
    if (!marker?.getClientRects().length || Number(marker.dataset.sourceRow) !== row - 1) return null;
    const position = Object.fromEntries(Object.entries(marker.dataset).filter(([, value]) => value !== '').map(([key, value]) => [key, Number(value)]));
    return { ...position, sourceRow: row };
  }, row), `Flight Map source row ${row}`);
}

async function mapCamera(mode) {
  await click(`${mapSelector} [data-camera-mode=${mode}]`);
  const expected = reference.map.runtime.cameras[mode];
  return waitFor(() => dom((selector, expected) => {
    const map = document.querySelector(selector);
    const pitch = Number(map.dataset.pitch);
    const bearing = Number(map.dataset.bearing);
    return Math.abs(pitch - expected.pitch) < 0.06 && Math.abs(bearing - expected.bearing) < 0.15 ? { pitch, bearing } : null;
  }, mapSelector, expected), `${mode} camera at ${expected.pitch}° pitch and ${expected.bearing}° bearing`);
}

async function settleFrames() {
  await dom(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function matchMapViewport([width, height]) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const size = await dom(() => {
      const canvas = document.querySelector('.flight-map-viewport .maplibregl-canvas');
      return { pageWidth: innerWidth, pageHeight: innerHeight, width: canvas.clientWidth, height: canvas.clientHeight };
    });
    if (size.width === width && size.height === height) return;
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: size.pageWidth + width - size.width, height: size.pageHeight + height - size.height,
      deviceScaleFactor: 1, mobile: false,
    });
    await settleFrames();
  }
  assert.fail(`Could not establish the reference Flight Map viewport ${width}×${height}`);
}

async function matchedMapPresentation() {
  const expected = reference.map.runtime.settled_presentation;
  const pixelTolerance = 1.5;
  let observed;
  try {
    await matchMapViewport(expected.viewport);
    await mapCamera('orbit');
    await rangeAt(timeline, 2 / reference.map.timeline.durationSeconds);
    await waitFor(async () => {
      observed = await dom((selector) => {
        const map = document.querySelector(selector);
        const canvas = map.querySelector('.maplibregl-canvas');
        const marker = map.querySelector('[data-map-position]');
        const readout = map.querySelector('[data-map-readout]');
        const stageRect = canvas.getBoundingClientRect();
        const markerRect = marker.getBoundingClientRect();
        const readoutRect = readout.getBoundingClientRect();
        const readoutLabels = [...readout.querySelectorAll('dt')];
        const fields = Object.fromEntries(readoutLabels.map((label) => [label.textContent, label.nextElementSibling.textContent]));
        return {
          viewport: [canvas.clientWidth, canvas.clientHeight], zoom: Number(map.dataset.zoom),
          center: [Number(map.dataset.centerLon), Number(map.dataset.centerLat)],
          pitch: Number(map.dataset.pitch), bearing: Number(map.dataset.bearing),
          bounds: ['pathMinX', 'pathMinY', 'pathMaxX', 'pathMaxY'].map((key) => Number(map.dataset[key])),
          marker: [markerRect.left + markerRect.width / 2 - stageRect.left, markerRect.top + markerRect.height / 2 - stageRect.top],
          projectedMarker: [Number(marker.dataset.screenX), Number(marker.dataset.screenY)],
          sourceRow: Number(marker.dataset.sourceRow), exaggerated: map.querySelector('[data-map-altitude]').checked,
          readoutVisible: !readout.hidden && readoutRect.width > 0 && readoutRect.height > 0,
          readoutBox: [readoutRect.left - stageRect.left, readoutRect.top - stageRect.top, readoutRect.width, readoutRect.height],
          fields,
        };
      }, mapSelector);
      const close = (values, targets, tolerance) => values.every((value, index) => Math.abs(value - targets[index]) <= tolerance);
      return observed.sourceRow === expected.row3.row - 1 && observed.readoutVisible && observed.exaggerated &&
        close(observed.viewport, expected.viewport, 0) && close(observed.center, expected.center, 1e-6) &&
        close([observed.zoom, observed.pitch, observed.bearing], [expected.zoom, expected.pitch, expected.bearing], 0.01) &&
        close(observed.bounds, expected.bounds.visiblePath, pixelTolerance) && close(observed.marker, expected.marker, pixelTolerance) &&
        close(observed.projectedMarker, observed.marker, 0.75);
    }, 'settled 3D 5× camera, visible path bounds, and matching row-3 marker placement').catch((error) => {
      throw Error(`${error.message}. Observed: ${JSON.stringify(observed)}`);
    });
    const labels = { 'Source row': '2', Elapsed: '2 s', Altitude: '130 m', 'GPS Alt(m)': '130', 'Voltage(V)': '16.6', 'RSSI(dB)': '75' };
    for (const [label, value] of Object.entries(labels)) assert.equal(observed.fields[label], value, `3D readout ${label}`);
    const [x, y, width, height] = observed.readoutBox;
    assert(x >= 0 && y >= 0 && x + width <= expected.viewport[0] && y + height <= expected.viewport[1],
      'The 3D readout stays wholly inside the map stage');
    await screenshot('flight-map-3d-matched');
    return observed;
  } finally {
    await cdp('Emulation.clearDeviceMetricsOverride');
    await settleFrames();
  }
}

async function clickGround(x, y) {
  const rect = await dom((selector) => {
    const { x, y, width, height } = document.querySelector(`${selector} .maplibregl-canvas`).getBoundingClientRect();
    return { x, y, width, height };
  }, mapSelector);
  assert(Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < rect.width && y < rect.height,
    `Projected ground point ${x},${y} should be inside the visible map ${rect.width} × ${rect.height}`);
  const position = { x: rect.x + x, y: rect.y + y, button: 'left', clickCount: 1 };
  await cdp('Input.dispatchMouseEvent', { ...position, type: 'mousePressed', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { ...position, type: 'mouseReleased', buttons: 0 });
}

async function flightMapChecks() {
  await ensurePrimary();
  await button('Flight Map');
  await waitFor(() => dom((selector) => document.querySelector(`${selector} .maplibregl-canvas`)?.getClientRects().length, mapSelector), 'visible MapLibre canvas');
  const color = '[data-map-color]';
  const basemap = '[data-map-basemap]';
  const speed = '[data-map-speed]';
  const opacity = '[data-map-opacity]';
  const initial = await dom((color, basemap, speed, opacity) => ({
    color: document.querySelector(color).selectedOptions[0].text,
    basemap: document.querySelector(basemap).selectedOptions[0].text,
    speed: Number(document.querySelector(speed).value),
    opacity: Number(document.querySelector(opacity).value),
    altitude: document.querySelector('[data-map-altitude]').checked,
    autoRange: [...document.querySelectorAll('[data-flight-map] input[type=checkbox]')].find((checkbox) =>
      [...checkbox.labels].some((label) => label.textContent.trim() === 'Auto range'))?.checked,
  }), color, basemap, speed, opacity);
  assert.match(initial.color, /^(\(?none\)?)$/i);
  assert.equal(initial.basemap, reference.map.default.basemap);
  assert.equal(initial.speed, reference.map.runtime.initial_playback_speed);
  assert.equal(initial.opacity, reference.map.default.opacity);
  assert.equal(initial.autoRange, reference.map.default.auto_range);
  assert.equal(initial.altitude, true);
  const cameras = {};
  for (const mode of ['top', 'ground', 'orbit']) cameras[mode] = await mapCamera(mode);

  await select(color, 'RSSI(dB)');
  await waitFor(() => dom((min, max) => {
    const text = document.querySelector('[data-map-legend]')?.innerText;
    return text?.includes(min) && text.includes(max);
  }, reference.map.legend.minLabel, reference.map.legend.maxLabel), 'RSSI auto range legend');
  for (const [index, channel] of ['Voltage(V)', 'RSSI(dB)', 'GPS Alt(m)'].entries()) {
    await select(markerSelect(index + 1), channel);
  }
  await rangeAt(timeline, 2 / reference.map.timeline.durationSeconds);
  const third = await mapPosition(3);
  const expected = reference.map.points.find(({ row }) => row === 3);
  sameNumber(third.lat, expected.lat, 'Latitude at 2 s');
  sameNumber(third.lon, expected.lon, 'Longitude at 2 s');
  sameNumber(third.altitude, expected.alt, 'Source altitude at 2 s');
  const height = expected.alt - reference.map.altitude.baseMeters;
  sameNumber(third.renderedAltitude, height * reference.map.altitude_scale + reference.map.altitude_floor, 'Rendered 5× altitude at 2 s');
  const readout = await waitFor(() => dom(() => {
    const text = document.querySelector('[data-map-readout]')?.innerText;
    return text && ['16.6', '75', '130'].every((value) => text.includes(value)) ? text : null;
  }), 'three map marker readings at 2 s');
  await click('[data-map-altitude]');
  const trueAltitude = await waitFor(async () => {
    const sample = await mapPosition(3);
    return Math.abs(sample.renderedAltitude - (height + reference.map.altitude_floor)) < 1e-6 ? sample.renderedAltitude : null;
  }, 'true 1× altitude at 2 s');
  await mapCamera('top');
  sameNumber((await mapPosition(3)).renderedAltitude, trueAltitude, 'True-scale height is retained across cameras');
  await mapCamera('orbit');
  await click('[data-map-altitude]');
  const settledPresentation = await matchedMapPresentation();

  await button('Telemetry');
  const expectedSourceRow = reference.map.runtime.cursor.row - 1;
  await waitFor(async () => await inspectedSourceRow() === expectedSourceRow,
    `map scrub synchronizing telemetry source row ${expectedSourceRow}`);
  await button('Flight Map');
  await select(speed, '10');
  await click('[data-map-play]');
  await mapPosition(reference.map.runtime.final_row);
  await waitFor(() => dom(() => document.querySelector('[data-map-play]')?.textContent.trim() === 'Play'), 'playback stopping after final row');

  await mapCamera('top');
  const ground = [];
  for (const row of [1, 3, 5]) {
    const point = reference.map.points.find((candidate) => candidate.row === row);
    await rangeAt(timeline, point.elapsedSeconds / reference.map.timeline.durationSeconds);
    await settleFrames();
    const position = await mapPosition(row);
    ground.push([position.groundX, position.groundY]);
  }
  await button('Measure');
  for (const [x, y] of ground) await clickGround(x, y);
  const distance = await waitFor(() => dom(() => {
    const measurement = document.querySelector('[data-map-measurement]');
    return Number(measurement.dataset.pointCount) === 3 ? Number(measurement.dataset.meters) : null;
  }), 'three-point ground distance');
  sameNumber(distance, reference.map.runtime.measurement.meters, 'Matching ground measurement (includes pointer rounding)', 1.0);
  await screenshot('ground-measurement');
  await button('Undo', `${mapSelector} button`);
  await waitFor(() => dom(() => /\b6[23]\.\d\s*m\b/.test(document.querySelector('[data-map-measurement]')?.innerText)), 'shorter measurement after Undo');
  await button('Clear', `${mapSelector} button`);
  await waitFor(() => dom(() => /\b0\.0\s*m\b/.test(document.querySelector('[data-map-measurement]')?.innerText)), 'empty measurement after Clear');
  await select(basemap, 'imagery');
  await rangeAt(opacity, 0.45);
  const afterBasemap = await mapPosition(5);
  sameNumber(afterBasemap.lat, reference.map.points.find(({ row }) => row === 5).lat, 'Cursor remains after basemap switch');
  assert.equal(await dom((selector) => Number(document.querySelector(selector).dataset.pitch), mapSelector), 0);

  evidence.checks.flightMap = { initial, cameras, third, trueAltitude, readout, distance,
    measurementReference: reference.map.runtime.measurement.meters, afterBasemap, settledPresentation };

  await button('Telemetry');
  const chart = await waitFor(() => dom(() => {
    const element = document.querySelector('[data-tracks] .u-over');
    if (!element?.getClientRects().length) return null;
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  }), 'visible telemetry plot for the matched chart zoom');
  const y = chart.y + chart.height / 2;
  const start = chart.x + chart.width * 0.25;
  const end = chart.x + chart.width * 0.75;
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: start, y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: end, y, button: 'left', buttons: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end, y, button: 'left', buttons: 0, clickCount: 1 });
  await button('Flight Map');
  const oldScope = reference.map.runtime.chart_scope;
  const afterZoom = await waitFor(() => dom((range, expected) => {
    const map = document.querySelector(range);
    const actual = [Number(map.dataset.rangeMin), Number(map.dataset.rangeMax)];
    return actual.every((value, index) => Math.abs(value - expected[index]) < 0.06) ? actual : null;
  }, mapSelector, oldScope), 'Flight Map using the chart zoom bounds');
  evidence.checks.flightMap.chartScope = afterZoom;
}

async function feetAndEmptyMapChecks() {
  await button('Flight Map');
  await pick('Open log', join(fixtures, 'feet-altitude.csv'));
  await textVisible('feet-altitude.csv');
  await mapCamera('top');
  await rangeAt(timeline, 0);
  const below = await mapPosition(1);
  await rangeAt(timeline, 0.5);
  await settleFrames();
  const above = await mapPosition(2);
  const exaggeratedRise = above.renderedAltitude - below.renderedAltitude;
  sameNumber(exaggeratedRise, 15.24, '10 ft rise normalized to meters and exaggerated 5×');

  async function checkScreenHeight(sample, description) {
    const [zoom, pitch] = await dom((selector) => {
      const map = document.querySelector(selector);
      return [Number(map.dataset.zoom), Number(map.dataset.pitch)];
    }, mapSelector);
    const pixelsPerMeter = Math.max(0.12, Math.min(2, 2 ** (zoom - 17) * 0.55)) * Math.max(0.25, Math.sin(pitch * Math.PI / 180));
    const actual = sample.groundY - sample.screenY;
    sameNumber(actual, sample.renderedAltitude * pixelsPerMeter, description, 0.75);
    return actual;
  }
  const exaggeratedScreenHeight = await checkScreenHeight(above, '5× screen height uses meters after converting the source feet');
  await select(markerSelect(1), 'GPS Alt(ft)');
  await waitFor(() => dom(() => {
    const readout = document.querySelector('[data-map-readout]');
    const feet = [...readout.querySelectorAll('dt')].find((label) => label.textContent === 'GPS Alt(ft)');
    return !readout.hidden && feet?.nextElementSibling.textContent === '340';
  }), 'original feet in the map readout');
  await click('[data-map-altitude]');
  await settleFrames();
  const trueRise = await waitFor(async () => {
    const sample = await mapPosition(2);
    const rise = sample.renderedAltitude - below.renderedAltitude;
    return Math.abs(rise - 3.048) < 1e-6 ? rise : null;
  }, '10 ft rise normalized to meters at true scale');
  const trueScreenHeight = await checkScreenHeight(await mapPosition(2), '1× screen height uses meters after converting the source feet');
  evidence.checks.feet = { rawValues: reference.map.feet.points, rustyExaggeratedRiseMeters: exaggeratedRise,
    rustyTrueRiseMeters: trueRise, sloppyExaggeratedRiseMeters: reference.map.feet.exaggerated10ft_rise_render_meters,
    exaggeratedScreenHeight, trueScreenHeight };

  await pick('Open log', join(library, 'Beacon Trainer', 'no-gps.csv'));
  await textVisible('no-gps.csv');
  await waitFor(() => dom((selector) => {
    const map = document.querySelector(selector);
    return map && !map.querySelector('.maplibregl-canvas') && /GPS|location/i.test(map.innerText);
  }, mapSelector), 'empty map for a log without GPS');
  evidence.checks.noGps = true;
}

async function migrationChecks() {
  await button('Library');
  await pick('Import Sloppy database', legacy);
  await waitFor(() => dom(() => /2\s+(?:flying\s+)?sites?\b/i.test(document.body.innerText) &&
    /2\s+(?:saved\s+|review\s+|remembered\s+)*decisions?\b/i.test(document.body.innerText)), 'initial database import status');
  await pick('Import Sloppy database', legacy);
  await waitFor(() => dom(() => /4\s+(?:already\s+|previously\s+)?(?:existed|exist|existing|imported|skipped)\b/i.test(document.body.innerText)), 'repeat database import status');
  assert.deepEqual(await readFile(legacy), legacyBefore, 'Legacy database remained byte-for-byte unchanged');
  const path = join(process.env.APPDATA, 'io.github.doppleganger53.rustylogexplorer', 'rusty-state.sqlite3');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const sites = db.prepare('select name, notes, active from flying_sites order by legacy_id').all().map(Object.values);
    assert.deepEqual(sites, [
      ['Synthetic Practice Field', 'Ask before setting up flags.\nSynthetic note.', 1],
      ['Retired Field', 'Retained site note.', 0],
    ]);
    const decisions = db.prepare('select candidate_id, decision from review_decisions order by candidate_id').all().map(Object.values);
    assert.deepEqual(decisions, [['accept-id', 'accept'], ['reject-id', 'reject']]);
    evidence.checks.migration = { sites, decisions, repeatWasIdempotent: true, sourceUnchanged: true };
  } finally {
    db.close();
  }
}

try {
  await configureWebView();
  app = spawn(executable, [], { cwd: dirname(executable), stdio: 'ignore' });
  app.once('error', (error) => { evidence.launchError = String(error); });
  await connect();
  evidence.errors = {};
  const cases = { library: libraryChecks, compare: compareChecks, flightMap: flightMapChecks,
    feetAndEmptyMap: feetAndEmptyMapChecks, migration: migrationChecks,
    appearance: () => appearanceChecks({ cdp, dom, button, waitFor, screenshot, evidence }) };
  for (const [name, check] of Object.entries(cases)) {
    try {
      await check();
      console.log(`Verified ${name} in NSIS build ${revision}`);
    } catch (error) {
      evidence.errors[name] = error.stack;
      console.error(name, error);
      try {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 });
        await screenshot(`failure-${name}`);
        await writeFile(join(output, `failure-${name}.txt`), await dom(() => document.body.innerText), 'utf8');
      } catch (diagnosticError) {
        evidence.errors[`${name} diagnostics`] = String(diagnosticError);
      }
    }
  }
  if (Object.keys(evidence.errors).length) process.exitCode = 1;
} catch (error) {
  evidence.error = error.stack;
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(output, 'failure.png'), Buffer.from(data, 'base64'));
      await writeFile(join(output, 'failure-content.txt'), await dom(() => document.body.innerText), 'utf8');
    } catch (diagnosticError) {
      evidence.diagnosticError = String(diagnosticError);
    }
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  socket?.close();
  app?.kill();
  try {
    await releaseWebViewPolicies();
  } catch (error) {
    evidence.policyCleanupError = String(error);
    console.error(error);
    process.exitCode = 1;
  }
  evidence.webviewExceptions = exceptions;
  await writeFile(join(output, 'packaged-m2.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
}
