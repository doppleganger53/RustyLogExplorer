'use strict';

// The converted firmware did not confirm opening these 64-slot models.
// Verify the legacy editor, native resave and complete canonical bytes separately.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalFixture } = require('../../generate.cjs');
const { resolveRuntime, runFirmware, digest } = require('../../simulator/runtime.cjs');
const taps = (...points) => points.map(([x, y]) => ['tap', x, y]);
const library = taps([706, 391], [226, 442], [652, 169], [400, 270]);
const probes = [
  [31, [...library, ...taps([294, 410]), ['scroll'], ...taps([500, 392], [760, 445], [350, 289])],
    303, 376, '3f55d45f18f2f48cef38cf3c8705be9c4e13380005f1ddd1f6bc666e92e3601a'],
  [32, [...library, ...taps([490, 413], [500, 258], [760, 445], [350, 290], [630, 302])],
    304, 378, '0793c74b07ae385f96a64b5202550e7909fa3541744ac094e45b5dad49ad86e8'],
];

async function verify() {
  const runtime = resolveRuntime(process.argv[2]);
  assert.equal(runtime.release, '1.6.8');
  const seed = fs.readFileSync(path.join(__dirname, '../../curve-custom.bin'));
  for (const [key, actions, countAt, end, hash] of probes) {
    const captured = await runFirmware(runtime, { input: seed, fixture: { actions } });
    const bytes = canonicalFixture(captured.saved);
    assert.equal(bytes.readUInt32LE(284), key);
    assert.equal(bytes[countAt], 64);
    assert.deepEqual(bytes.subarray(end), seed.subarray(284));
    assert.equal(digest(bytes), hash);
    const reopened = await runFirmware(runtime, { input: bytes });
    assert.deepEqual(canonicalFixture(reopened.saved), bytes);
    console.log('Native 64-slot resave', key, hash);
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
