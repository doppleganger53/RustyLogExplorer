// Run on an isolated GitHub-hosted Windows runner with Node 22+.
// Use the verified Windows CI installer payload and its evidence directory.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { qualifyDisplay } from './chart-m6-intervals.mjs';
import { createPackagedSession, waitFor } from './rusty-packaged-session.mjs';

const usage = 'node tools/qa/chart-m6.mjs EXTRACTED_RUSTY_EXE OUTPUT_DIRECTORY';
if (process.argv[2] === '--help') { console.log(usage); process.exit(0); }
const [appArg, outputArg] = process.argv.slice(2);
assert(appArg && outputArg, usage);
assert(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted', 'Use an isolated GitHub-hosted Windows runner');

const run = promisify(execFile);
const local = (name) => fileURLToPath(new URL(name, import.meta.url));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const executable = resolve(appArg), output = resolve(outputArg);
assert.deepEqual(await readdir(output), ['package-provenance.json'], 'Provide the verified package evidence directory');
const verifiedPackage = JSON.parse(await readFile(join(output, 'package-provenance.json'), 'utf8'));
const scratch = await mkdtemp(join(tmpdir(), 'chart-m6-'));
const profile = join(scratch, 'webview'), dense = join(scratch, 'dense-85343.csv');
const evidence = {
  qualified: false, workload: '85,343 synthetic rows, Voltage and Current in Tracks, two continuous Shift-drag pans',
  scope: 'Qualify hosted-runner display intervals. Grading the reference-PC target requires a separate matched run.',
  attribution: 'Use the single foreground window, private WebView2 process tree, and unique swapchain responding to both chart pans. The CSV has no HWND field.',
  intervalMethod: 'Use consecutive displayed events within each pan. Cross-check each delta against msBetweenDisplayChange.',
  package: verifiedPackage,
  monitor: { url: 'https://github.com/GameTechDev/PresentMon/releases/download/v2.6.1/PresentMon-2.6.1-x64.exe',
    sha256: '809c339627136cb618b1c702a330045614d90bed42a9a4c74f0d817d8142845a' },
  environment: { windows: release(), cpu: cpus()[0]?.model, node: process.version, image: process.env.ImageVersion,
    graphics: 'Default WebView2 graphics configuration' }, phases: [],
};
const session = await createPackagedSession({ executable, profile, output, evidence, graphicsArguments: '' });
const { dom, cdp, click, button } = session;

async function openChart() {
  await session.start();
  assert.equal(evidence.webviewDiscovery.targets.filter((t) => t.type === 'page').length, 1);
  evidence.webviewVersion = await cdp('Browser.getVersion');
  await session.pick('Open log', dense);
  await waitFor(() => dom(() => document.querySelector('[data-file-samples]')?.textContent.replace(/\D/g, '') === '85343' &&
    document.querySelector('[data-next]')?.disabled === false), '85,343-row packaged chart');
  await dom(() => {
    for (const input of document.querySelectorAll('.channel-visibility input')) {
      const wanted = ['Show Voltage (V)', 'Show Current (A)'].includes(input.getAttribute('aria-label'));
      if (input.checked !== wanted) input.click();
    }
  });
  await waitFor(() => dom(() => document.querySelector('select[aria-label="Chart layout"]')?.disabled === false),
    'updated chart selection');
  await session.select('select[aria-label="Chart layout"]', 'Tracks');
  evidence.channels = await waitFor(() => dom(() => {
    const names = [...document.querySelectorAll('.u-over')].map((e) => e.getAttribute('aria-label'));
    return names.length === 2 && names[0] === 'Voltage plot area' && names[1] === 'Current plot area' && names;
  }), 'two selected tracks');
  await button('Min 4.2');
  evidence.inspected = [];
  for (const [row, time, readings] of [[12001, '600.05', ['4.2 V', '8.103 A']],
    [12002, '600.1', ['Missing', '8.249 A']], [12003, '600.15', ['16.443 V', '130 A']]]) {
    if (row !== 12001) await click('[data-next]');
    const sample = await waitFor(() => dom((row, time, readings) => {
      const source = document.querySelector('[data-inspector-row]').textContent;
      const position = document.querySelector('[data-inspector-time]').textContent;
      const values = [...document.querySelectorAll('[data-inspector-values] dd')].map((e) => e.textContent);
      const expectedTime = Number(time).toFixed(2) + ' · ' + time + ' s elapsed';
      return source.replace(/\D/g, '') === String(row) && position === expectedTime &&
        JSON.stringify(values) === JSON.stringify(readings) && { source, position, values };
    }, row, time, readings), 'dense fixture source row ' + row);
    evidence.inspected.push(sample);
  }
  await button('Zoom in');
  await button('Zoom in');
  evidence.viewport = await dom(() => {
    const over = document.querySelector('.u-over');
    over.scrollIntoView({ block: 'nearest' });
    const r = over.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (document.elementFromPoint(x, y)?.closest('.u-over') !== over) throw Error('Chart is obscured');
    const range = document.querySelector('[data-range]');
    window.chartM6Ranges = 0;
    new MutationObserver(() => { window.chartM6Ranges++; }).observe(range, { childList: true });
    return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, x, y, plotWidth: r.width,
      plotHeight: r.height, screen: [screen.width, screen.height], initialRange: range.textContent };
  });
}

let witness, messages, monitor;
async function mark(command = 'boundary') {
  witness.stdin.write(command + '\n');
  const reply = await Promise.race([messages.next(), sleep(10000, null, { ref: false })]);
  assert(reply, 'Window/QPC witness timed out');
  const { done, value } = reply;
  assert(!done, 'Window/QPC witness exited');
  const state = JSON.parse(value);
  assert(state.hwnd > 0 && state.hwnd === state.foreground && state.visible && !state.minimized,
    'The packaged chart must own the visible foreground window at every phase boundary: ' + value);
  return state;
}
async function phase(name, duration) {
  const active = name.startsWith('pan');
  const { x, y, plotWidth } = evidence.viewport;
  const mouse = (type, point, held) => cdp('Input.dispatchMouseEvent', { type, x: point, y,
    button: type === 'mouseMoved' ? 'none' : 'left', buttons: held ? 1 : 0, clickCount: 1, modifiers: 8 });
  if (active) {
    await mouse('mouseMoved', x, false);
    await mouse('mousePressed', x, true);
  }
  const chartState = () => dom(() => ({ updates: window.chartM6Ranges,
    range: document.querySelector('[data-range]').textContent, visible: document.visibilityState }));
  const first = await chartState();
  const start = await mark();
  let moves = 0;
  let point = x;
  try {
    if (active) {
      const clock = performance.now();
      while (performance.now() - clock < duration) {
        point = x + plotWidth * 0.18 * Math.sin((performance.now() - clock) * 2 * Math.PI / 1400);
        await mouse('mouseMoved', point, true);
        moves++;
      }
    } else await sleep(duration);
    const end = await mark();
    const last = await chartState();
    const updates = last.updates - first.updates;
    evidence.phases.push({ name, start: start.qpc, end: end.qpc, moves, updates,
      initialRange: first.range, finalRange: last.range });
    assert(first.visible === 'visible' && last.visible === 'visible' && start.hwnd === end.hwnd);
    assert(active ? updates >= 8 : updates === 0, 'Unexpected chart range activity in ' + name + ': ' + updates);
  } finally {
    if (active) await mouse('mouseReleased', point, false);
  }
}
async function finishMonitor() {
  const result = await monitor;
  monitor = null;
  const csv = result.stdout ?? '';
  const log = String(result.stderr ?? '');
  evidence.monitor.exitCode = result.code;
  evidence.monitor.csvBytes = Buffer.byteLength(csv);
  await writeFile(join(output, 'presentmon.csv'), csv);
  await writeFile(join(output, 'presentmon.log'), 'PresentMon exit code ' + result.code + '\n' + log);
  assert.equal(result.code, 0, 'PresentMon failed. See presentmon.log');
  assert(!/(ETW (?:buffers|events) were lost|overflowed present events|error:)/i.test(log),
    'PresentMon reported loss or an error. See presentmon.log');
}
try {
  assert.equal(sha256(await readFile(executable)), verifiedPackage.extractedExecutable.sha256, 'Unexpected NSIS payload');
  const response = await fetch(evidence.monitor.url, { signal: AbortSignal.timeout(30000) });
  assert(response.ok, 'PresentMon release HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(sha256(bytes), evidence.monitor.sha256, 'Unexpected PresentMon release bytes');
  const tool = join(scratch, 'PresentMon.exe');
  await writeFile(tool, bytes);
  await run(process.execPath, [local('../make-qa-log.mjs'), dense, '85343']);
  evidence.fixtureSha256 = sha256(await readFile(dense));
  await openChart();
  witness = spawn('powershell.exe', ['-NoProfile', '-File', local('chart-m6-window.ps1'),
    '-Executable', executable, '-ProfilePath', profile], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  witness.on('error', (error) => { evidence.witnessError = String(error); });
  witness.stdin.on('error', (error) => { evidence.witnessError = String(error); });
  messages = createInterface({ input: witness.stdout })[Symbol.asyncIterator]();
  evidence.before = await mark('tree');
  const sessionName = 'RustyChartM6-' + process.pid;
  const csv = join(output, 'presentmon.csv');
  // Capture all images, then match the observed process tree. PresentMon opens
  // --output_file lazily and also silently skips a row on file-open failure.
  const args = ['--v1_metrics', '--qpc_time', '--write_display_time', '--output_stdout',
    '--session_name', sessionName, '--timed', '26', '--terminate_after_timed'];
  evidence.monitor.args = args;
  monitor = run(tool, args, { windowsHide: true, timeout: 40000, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 }).then(
    (result) => ({ ...result, code: 0 }), (error) => error);
  const live = () => run('logman.exe', ['query', sessionName, '-ets'], { windowsHide: true });
  const startTrace = await waitFor(() => live().catch(() => null), 'live PresentMon ETW session', 6);
  await writeFile(join(output, 'etw-session-before.txt'), startTrace.stdout);
  for (const name of ['idle1', 'pan1', 'idle2', 'pan2', 'idle3']) {
    await phase(name, name.startsWith('pan') ? 3500 : 2200);
  }
  await writeFile(join(output, 'etw-session-after.txt'), (await live()).stdout);
  evidence.after = await mark('tree');
  await finishMonitor();
  const result = qualifyDisplay(await readFile(csv, 'utf8'), evidence.before, evidence.after, evidence.phases);
  Object.assign(evidence, result);
  assert(result.qualified, result.reason);
} catch (error) {
  evidence.error = String(error);
  process.exitCode = 1;
} finally {
  witness?.kill();
  if (monitor) await finishMonitor().catch((e) => { evidence.monitorError = String(e); });
  await session.close().catch((e) => { evidence.cleanupError = String(e); process.exitCode = 1; });
  if (evidence.webviewExceptions?.length || evidence.cleanupError) {
    evidence.qualified = false;
    process.exitCode = 1;
  }
  await writeFile(join(output, 'qualification.json'), JSON.stringify(evidence, null, 2));
  console.log(evidence.error ?? evidence.reason ?? 'Qualification incomplete');
}
