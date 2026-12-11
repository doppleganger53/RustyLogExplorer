import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createPackagedSession, waitFor } from '../qa/shared/packaged-session.mjs';

const exec = promisify(execFile);
const [executable, fixture, version, output, profile] = process.argv.slice(2);
assert(executable && fixture && version && output && profile, 'Usage: smoke.mjs EXE FIXTURE VERSION OUTPUT PROFILE');
const evidence = { version };
const browser = await createPackagedSession({ executable: resolve(executable), output, profile, evidence });
try {
  await browser.start();
  evidence.identity = await waitFor(() => browser.dom(() => {
    const picker = document.querySelector('[data-open-label]');
    if (document.readyState !== 'complete' || !picker?.getClientRects().length ||
        picker.textContent !== 'Open log') return null;
    return { title: document.title, userAgent: navigator.userAgent };
  }), 'visible telemetry viewer');
  assert.equal(evidence.identity.title, 'Rusty Log Explorer');
  assert.equal(evidence.identity.userAgent,
    `RustyLogExplorer/${version} (+https://github.com/doppleganger53/RustyLogExplorer)`);
  evidence.identity.windowTitle = await waitFor(async () => {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command',
      `(Get-Process -Id ${browser.pid} -ErrorAction Stop).MainWindowTitle`], { timeout: 5000 });
    return stdout.trim() || null;
  }, 'native Windows title bar');
  assert.equal(evidence.identity.windowTitle, `RustyLogExplorer v${version}`);

  evidence.recording = await browser.dom(async (path) => {
    const opened = await window.__TAURI_INTERNALS__.invoke('open_log', { path });
    const channelIds = opened.channels.map(({ id }) => id);
    const sample = await window.__TAURI_INTERNALS__.invoke('inspect_sample', { logId: opened.logId, sourceRow: 1, channelIds });
    return { file: opened.fileName, count: opened.sampleCount, axis: opened.axisKind, sample };
  }, resolve(fixture));
  const { file, count, axis, sample } = evidence.recording;
  assert.equal(file, 'midnight.csv');
  assert.equal(count, 3);
  assert.equal(axis, 'elapsedSeconds');
  assert.equal(sample.sourceRow, 1);
  assert.equal(sample.x, 1.5);
  assert.deepEqual(sample.values, [16.7, 11.3, null]);
  await browser.screenshot('startup');
  evidence.outcome = 'passed';
} catch (error) {
  evidence.error = error.stack;
  throw error;
} finally {
  try {
    await browser.close();
  } finally {
    await writeFile(resolve(output, 'smoke.json'), JSON.stringify(evidence, null, 2) + '\n');
  }
}
