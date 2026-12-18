import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPackagedSession, waitFor } from './tools/qa/shared/packaged-session.mjs';

const [executable, inputs, output, revision] = process.argv.slice(2);
const evidence = { revision, environment: 'Windows Sandbox', nodeVersion: process.version };
const session = await createPackagedSession({
  executable, output, evidence, profile: join(inputs, 'smoke-profile')
});
const { dom, button, pick, screenshot } = session;
try {
  const root = join(inputs, 'Smoke');
  const dir = join(root, 'Trainer');
  await mkdir(dir, { recursive: true });
  const name = 'Trainer-2026-07-20.csv';
  await writeFile(join(dir, name), [
    'Date,Time,VFR(%),RxBatt(V),TxBatt(V)',
    '2026-07-20,10:05:01,89,5.20,7.33',
    '2026-07-20,10:05:02,83,4.82,7.35',
    '2026-07-20,10:05:03,97,5.10,7.34'
  ].join('\r\n'));
  await session.start();
  await button('Library');
  await screenshot('startup');
  await pick('Open library', root);
  await waitFor(() => dom(path => document.querySelector('[data-library-path]')?.textContent === path &&
    document.querySelector('[data-library-analysis]')?.hidden, root), 'synthetic library scan', 30);
  await button('List');
  await waitFor(() => dom(name => {
    const row = [...document.querySelectorAll('[data-library-file]')].find(row =>
      row.querySelector('[data-library-filename]')?.textContent === name);
    if (!row) return false;
    row.querySelector('[data-library-filename]').click();
    return true;
  }, name), 'synthetic file');
  evidence.preview = await waitFor(() => dom(name => {
    const panel = document.querySelector('[data-preview-details]');
    if (!panel?.getClientRects().length || panel.querySelector('[data-preview-name]')?.textContent !== name) return;
    return { name, readings: panel.querySelector('[data-preview-metrics]').innerText,
      mapDisabled: panel.querySelector('[data-preview-map]').disabled };
  }, name), 'visible flight preview');
  assert.match(evidence.preview.readings, /4\.82\s*V/);
  assert.match(evidence.preview.readings, /83\s*%/);
  assert.equal(evidence.preview.mapDisabled, true);
  await screenshot('preview');
  await session.click('[data-preview-metrics] [data-open-extreme="min:RxBatt(V)"]');
  await waitFor(() => dom(() => document.querySelector('[data-inspector-row]')?.textContent === 'Source row 1'
    && !document.querySelector('[data-telemetry]').hidden), 'exact receiver minimum');
  evidence.sourceRow = 1;
  await screenshot('sample');
} catch (error) {
  evidence.error = error.stack;
  if (session.isConnected()) await screenshot('failure').catch(() => {});
  throw error;
} finally {
  try { await session.close(); }
  finally { await writeFile(join(output, 'smoke.json'), JSON.stringify(evidence, null, 2)); }
}
assert.deepEqual(evidence.webviewExceptions, []);
