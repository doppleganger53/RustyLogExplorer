import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [binary, version, zip] = process.argv.slice(2);
const sha256 = createHash('sha256').update(readFileSync(zip)).digest('hex');
console.log('App ZIP SHA-256', sha256);
const app = spawnSync(resolve(binary), ['--release-smoke'], {
  cwd: resolve('fixtures'), timeout: 60000, killSignal: 'SIGKILL', encoding: 'utf8'
});
if (app.stderr) process.stderr.write(app.stderr);
if (app.error) throw app.error;
assert.equal(app.status, 0, `App exited with ${app.signal ?? app.status}`);
const prefix = 'RLE_SMOKE=';
const lines = app.stdout.split(/\r?\n/).filter(line => line.startsWith(prefix));
assert.equal(lines.length, 1, 'Expected one packaged app receipt');
const receipt = JSON.parse(lines[0].slice(prefix.length));
assert.deepEqual(receipt, {
  visible: true, windowTitle: `RustyLogExplorer v${version}`, title: 'Rusty Log Explorer',
  file: 'midnight.csv', count: 3, axis: 'elapsedSeconds', sourceRow: 1, x: 1.5,
  values: [16.7, 11.3, null]
});
const evidence = JSON.stringify({ sha256, ...receipt });
console.log('Smoke receipt', evidence);
writeFileSync(join(process.env.RUNNER_TEMP, 'mac-smoke.json'), evidence);
