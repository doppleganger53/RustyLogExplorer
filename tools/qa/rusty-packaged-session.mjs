// Browser and native picker for the NSIS-extracted app on a disposable Windows runner.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const nativePicker = fileURLToPath(new URL('./rusty-m2-native-picker.ps1', import.meta.url));

export async function waitFor(probe, description, seconds = 15) {
  const until = performance.now() + seconds * 1000;
  do {
    const value = await probe();
    if (value) return value;
    await sleep(80);
  } while (performance.now() < until);
  assert.fail('Timed out waiting for ' + description);
}

async function availablePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

export async function createPackagedSession({ executable, profile, output, evidence, mapDiagnostics = false,
  networkArguments = '',
  graphicsArguments = '--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader',
}) {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');
  const executableName = 'rusty-log-explorer.exe';
  assert.equal(basename(executable), executableName);
  const port = await availablePort();
  const browserArguments = [
    '--remote-debugging-port=' + port, '--remote-debugging-address=127.0.0.1', graphicsArguments, networkArguments,
  ].filter(Boolean).join(' ');
  const ownedPolicies = [];
  let app;
  let socket;
  let sequence = 0;
  const inflight = new Map();
  const exceptions = [];
  const listeners = new Map();

  async function configureWebView() {
    // WebView2 Runtime 150+ ignores environment overrides in elevated apps.
    // Scope each setting to this executable on the disposable runner.
    // https://github.com/MicrosoftEdge/WebView2Feedback/issues/5645
    const policies = { AdditionalBrowserArguments: browserArguments, UserDataFolder: profile };
    for (const [name, value] of Object.entries(policies)) {
      const key = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\' + name;
      const selectors = [key, '/v', executableName, '/reg:64'];
      const exists = await exec('reg.exe', ['query', ...selectors]).then(() => true, (error) => {
        if (error.code !== 1) throw error;
        return false;
      });
      assert(!exists, 'Runner already has a policy for ' + executableName + ' under ' + name);
      await exec('reg.exe', ['add', ...selectors, '/t', 'REG_SZ', '/d', value, '/f']);
      ownedPolicies.push({ selectors, value });
      const current = await exec('reg.exe', ['query', ...selectors]);
      assert(current.stdout.includes(value), 'Expected WebView2 policy under ' + name);
    }
  }

  async function connect() {
    const discovery = evidence.webviewDiscovery = { port };
    const target = await waitFor(async () => {
      try {
        const url = 'http://127.0.0.1:' + port + '/json/list';
        const response = await fetch(url, { signal: AbortSignal.timeout(500) });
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
      const listener = listeners.get(message.method);
      if (listener) {
        Promise.resolve(listener(message.params)).catch((error) => exceptions.push(String(error)));
      }
      const pending = inflight.get(message.id);
      if (!pending) return;
      inflight.delete(message.id);
      if (message.error) pending.reject(Error(message.error.message));
      else pending.resolve(message.result);
    });
    await cdp('Runtime.enable');
  }

  async function start() {
    await configureWebView();
    app = spawn(executable, mapDiagnostics ? ['--map-diagnostics'] : [], { cwd: dirname(executable), stdio: 'ignore' });
    app.once('error', (error) => { evidence.launchError = String(error); });
    await connect();
  }

  async function close() {
    socket?.close();
    app?.kill();
    evidence.webviewExceptions = exceptions;
    for (const { selectors, value } of ownedPolicies.reverse()) {
      const current = await exec('reg.exe', ['query', ...selectors]);
      assert(current.stdout.includes(value), 'The runner WebView2 policy changed while the test was running');
      await exec('reg.exe', ['delete', ...selectors, '/f']);
    }
  }

  function cdp(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(Error(method + ' timed out'));
      }, 10000);
      inflight.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async function dom(operation, ...args) {
    const expression = '(' + operation + ')(' + args.map((arg) => JSON.stringify(arg)).join(',') + ')';
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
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
    }, name, selector), 'button ' + name);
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
    }, selector, label), selector + ' option ' + label);
  }

  async function pick(name, path, measureConfirmation = false) {
    await button(name);
    const options = measureConfirmation ? ['-MeasureConfirmation'] : [];
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Sta', '-File', nativePicker,
      '-ProcessId', String(app.pid), '-Selection', path, ...options], { timeout: 45000 });
    console.log(stdout.trim());
    return stdout;
  }

  async function screenshot(name) {
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(output, name + '.png'), Buffer.from(data, 'base64'));
  }

  return {
    start, close, cdp, dom, button, click, select, pick, screenshot,
    get pid() { return app?.pid; },
    isConnected: () => socket?.readyState === WebSocket.OPEN,
    on: (event, listener) => listeners.set(event, listener),
  };
}
