// Run the native picker and validate original samples in both packaged viewers.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { cpus, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';

const [rustyArg, sloppyArg, evidenceArg] = process.argv.slice(2);
assert(rustyArg && sloppyArg && evidenceArg, 'Usage: node tools/qa/benchmarks/dense-log.mjs RUSTY_EXE SLOPPY_EXE EVIDENCE_DIR');
assert(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted', 'Use an isolated GitHub-hosted Windows runner');
const [rusty, sloppy, output] = [rustyArg, sloppyArg, evidenceArg].map(value => resolve(value));
const run = promisify(execFile);
const local = file => fileURLToPath(new URL(file, import.meta.url));
const ps = (file, ...args) => run('powershell.exe', ['-NoProfile', '-Sta', '-File', local(file), ...args.map(String)], { timeout: 50000 });
const witness = (pid, action, ...args) => ps('./dense-log-window.ps1', '-AppPid', pid, '-Action', action, ...args)
  .then(({ stdout }) => action === 'open' ? null : JSON.parse(stdout));
const scratch = await mkdtemp(join(tmpdir(), 'dense-log-benchmark-'));
const file = join(scratch, 'dense-85343.csv');
const viewport = [992, 728];
const graphicsArguments = '--use-gl=angle --use-angle=d3d11-warp';
await mkdir(output, { recursive: true });
await run(process.execPath, [local('../../make-qa-log.mjs'), file, '85343']);
const bytes = await readFile(file); // Give each loaded process the same warm file.
const evidence = {
  builds: JSON.parse(await readFile(join(output, 'installed-size.json'), 'utf8')),
  host: { windows: release(), cpu: cpus()[0]?.model, runnerImage: process.env.ImageVersion },
  fixture: { rows: 85343, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    channels: ['Voltage(V)', 'Current(A)', 'RSSI(dB)'] },
  settings: { client: viewport, dpi: 96, graphicsArguments, cache: 'Fresh processes and profiles; same pre-read file, OS cache warm' },
  boundary: 'Native picker item activation to browser rendering with the cursor controls ready, followed by verification of three exact source readings. App launch is timed separately.',
  limitations: 'Chart clients have matched native window bounds. Internal chart areas differ with each app layout. Browser draw callbacks are readiness signals. The exact sample confirmation observation includes different automation overhead in the two apps.',
  pairs: [],
};
const persist = () => writeFile(join(output, 'dense-open.json'), JSON.stringify(evidence, null, 2) + '\n');
const confirmationMs = stdout => Number(stdout.match(/^ConfirmMs: (\d+)\s*$/m)?.[1]);

async function sizeWindow(leg, pid) {
  leg.geometry = await witness(pid, 'size', '-Width', viewport[0], '-Height', viewport[1]);
  console.log('Geometry', JSON.stringify(leg.geometry));
  assert.deepEqual(leg.geometry.client, viewport);
  assert.equal(leg.geometry.dpi, 96);
  const [left, top, right, bottom] = leg.geometry.frame;
  const [screenLeft, screenTop, screenRight, screenBottom] = leg.geometry.screen;
  assert(left >= screenLeft && top >= screenTop && right <= screenRight && bottom <= screenBottom, 'Window frame must fit the runner display');
}

async function rustyLeg(directory, leg) {
  const browser = await createPackagedSession({ executable: rusty, profile: join(directory, 'webview'), output, evidence: leg, graphicsArguments });
  try {
    const started = Date.now();
    await browser.start();
    await waitFor(() => browser.dom(() => document.querySelector('[data-open-label]')?.getClientRects().length), 'Rusty Open log control');
    leg.launchMs = Date.now() - started;
    await sizeWindow(leg, browser.pid);
    leg.confirmMs = confirmationMs(await browser.pick('Open log', file, true));
    await waitFor(() => browser.dom(() => document.querySelector('[data-file-samples]')?.textContent.replace(/\D/g, '') === '85343' &&
      document.querySelector('[data-next]')?.disabled === false && document.querySelector('.uplot canvas')), 'populated Rusty canvas', 30);
    leg.chart = await browser.dom(async () => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const plot = document.querySelector('.u-over');
      const box = plot.getBoundingClientRect();
      return { channels: [...document.querySelectorAll('.channel-visibility input:checked')].map(input => input.getAttribute('aria-label')),
        width: box.width, height: box.height, dpr: devicePixelRatio, visible: document.visibilityState, observedMs: Date.now() };
    });
    assert.deepEqual(leg.chart.channels, ['Show Voltage (V)', 'Show Current (A)', 'Show RSSI (dB)']);
    await browser.button('Min 4.2');
    leg.samples = [];
    for (const [row, time, readings] of [[12001, '600.05', ['4.2 V', '8.103 A']],
      [12002, '600.1', ['Missing', '8.249 A']], [12003, '600.15', ['16.443 V', '130 A']]]) {
      if (row !== 12001) await browser.click('[data-next]');
      leg.samples.push(await waitFor(() => browser.dom((row, time, readings) => {
        const source = document.querySelector('[data-inspector-row]').textContent;
        const position = document.querySelector('[data-inspector-time]').textContent;
        const values = [...document.querySelectorAll('[data-inspector-values] dd')].map(node => node.textContent);
        return source.replace(/\D/g, '') === String(row) && position === `${Number(time).toFixed(2)} · ${time} s elapsed` &&
          JSON.stringify(values.slice(0, 2)) === JSON.stringify(readings) && { row, position, values, observedMs: Date.now() };
      }, row, time, readings), 'Rusty original source row ' + row));
    }
  } finally {
    await browser.close();
  }
  assert.deepEqual(leg.webviewExceptions, []);
}

async function debugPort() {
  const server = createServer();
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}

async function connectSloppy(port) {
  const url = 'http://127.0.0.1:' + port;
  const target = await waitFor(async () => {
    const targets = await fetch(url + '/json/list', { signal: AbortSignal.timeout(1000) }).then(response => response.json()).catch(() => []);
    return targets.find(target => target.type === 'page' && target.url.includes('telemetry-plot-'));
  }, 'Sloppy telemetry WebEngine page', 60);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener('open', done, { once: true });
    socket.addEventListener('error', fail, { once: true });
  });
  let sequence = 0;
  async function evaluate(operation, ...args) {
    const id = ++sequence;
    const expression = `(${operation})(${args.map(arg => JSON.stringify(arg)).join(',')})`;
    const reply = await new Promise((done, fail) => {
      function receive({ data }) {
        const reply = JSON.parse(data);
        if (reply.id !== id) return;
        clearTimeout(timer);
        socket.removeEventListener('message', receive);
        done(reply);
      }
      const timer = setTimeout(() => {
        socket.removeEventListener('message', receive);
        fail(Error('Sloppy browser evaluation timed out'));
      }, 6000);
      socket.addEventListener('message', receive);
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    });
    if (reply.error || reply.result.exceptionDetails) throw Error(JSON.stringify(reply.error ?? reply.result.exceptionDetails));
    return reply.result.result.value;
  }
  return { evaluate, close: () => socket.close() };
}

async function sloppyLeg(directory, leg) {
  const port = await debugPort();
  const appdata = join(directory, 'profile');
  await mkdir(appdata, { recursive: true });
  const started = Date.now();
  const processHandle = spawn(sloppy, [], { cwd: dirname(sloppy), stdio: 'ignore', env: { ...process.env,
    APPDATA: appdata, LOCALAPPDATA: appdata, QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${port}`,
    QTWEBENGINE_CHROMIUM_FLAGS: `${graphicsArguments} --remote-allow-origins=http://127.0.0.1:${port}` } });
  let browser;
  try {
    browser = await connectSloppy(port);
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command',
      "(Get-Process -Name SloppyLogExplorer | Where-Object { $_.MainWindowHandle -ne 0 }).Id"], { timeout: 10000 });
    const pid = Number(stdout.trim());
    assert(Number.isInteger(pid) && pid > 0, 'Expected one Sloppy window owner');
    leg.launchMs = Date.now() - started;
    await sizeWindow(leg, pid);
    await witness(pid, 'open');
    leg.confirmMs = confirmationMs((await ps('../shared/native-picker.ps1', '-ProcessId', pid, '-Selection', file, '-MeasureConfirmation')).stdout);
    leg.chart = await waitFor(() => browser.evaluate(async () => {
      const plot = document.querySelector('.plotly-graph-div');
      const traces = plot?._fullData?.filter(trace => trace.customdata?.length > 2) ?? [];
      if (traces.length !== 3 || typeof bridge === 'undefined' || !bridge || !plot._ev?.listenerCount('plotly_click')) return null;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const box = plot.querySelector('.nsewdrag').getBoundingClientRect();
      return { channels: traces.map(trace => trace.name), width: box.width, height: box.height,
        dpr: devicePixelRatio, visible: document.visibilityState, observedMs: Date.now() };
    }).catch(error => {
      if (String(error).includes('context') || String(error).includes('detached')) return null;
      throw error;
    }), 'populated and interactive Sloppy chart', 45);
    assert.deepEqual(leg.chart.channels, evidence.fixture.channels);
    leg.samples = [];
    for (const [row, expected] of [[12001, /Voltage\(V\)\s+4\.2/], [12002, /Voltage\(V\)\s+(?:nan|None)/i], [12003, /Current\(A\)\s+130/]]) {
      const cursor = witness(pid, 'cursor', '-Row', row + 1);
      if (row === 12001) {
        await browser.evaluate(row => {
          const plot = document.querySelector('.plotly-graph-div');
          const point = plot._fullData[0].customdata.indexOf(row);
          if (point < 0) throw Error('Voltage dip not present in rendered plot');
          plot.emit('plotly_click', { points: [{ customdata: row, pointIndex: point }] });
        }, row);
      } else {
        await browser.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
      }
      const sample = await cursor;
      // QTextEdit's UI Automation text uses noncharacters as table separators.
      sample.text = sample.text.replace(/[\ufdd0\ufdd1]/g, ' ').trim();
      assert.match(sample.text, expected);
      leg.samples.push({ row, ...sample });
    }
  } finally {
    browser?.close();
    if (processHandle.exitCode === null) {
      await run('taskkill.exe', ['/PID', String(processHandle.pid), '/T', '/F'], { timeout: 15000 });
    }
  }
}

try {
  for (const [index, order] of [['sloppy', 'rusty'], ['rusty', 'sloppy'], ['sloppy', 'rusty']].entries()) {
    const pair = { order };
    evidence.pairs.push(pair);
    for (const name of order) {
      const directory = join(scratch, String(index), name);
      await mkdir(directory, { recursive: true });
      const leg = pair[name] = {};
      console.log(`Pair ${index + 1} ${name}`);
      await (name === 'rusty' ? rustyLeg : sloppyLeg)(directory, leg);
      assert(leg.chart.visible === 'visible' && leg.chart.width > 0 && leg.chart.height > 0 && leg.chart.dpr === 1);
      leg.openToReadyMs = leg.chart.observedMs - leg.confirmMs;
      leg.openToMeasuredSampleMs = leg.samples[0].observedMs - leg.confirmMs;
      assert(leg.openToMeasuredSampleMs >= leg.openToReadyMs && leg.openToReadyMs > 0);
      console.log(`${name}: ${leg.openToReadyMs} ms until inspectable, ${leg.openToMeasuredSampleMs} ms to confirm the first sample`);
      await persist();
    }
  }
  evidence.medianMs = Object.fromEntries(['sloppy', 'rusty'].map(name => [name,
    Object.fromEntries(['launchMs', 'openToReadyMs', 'openToMeasuredSampleMs'].map(key => [key, evidence.pairs.map(pair => pair[name][key]).sort((a, b) => a - b)[1]]))]));
  console.log(JSON.stringify(evidence.medianMs));
} catch (error) {
  evidence.error = String(error.stack ?? error);
  throw error;
} finally {
  await persist();
}
