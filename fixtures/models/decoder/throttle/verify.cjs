'use strict';

// Fresh wizard runs can differ in the high bits of the saved Sticky byte.
// These offsets apply only to the named synthetic captures, never to user models.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { verifyReplay } = require('../../verify-replay.cjs');

const offsets = {
  'k16-default.bin': 346, 'k16-input.bin': 346, 'k16-trim.bin': 346, 'k16-trim-none.bin': 346,
  'k16-low-trim.bin': 346, 'k16-cut.bin': 349, 'k16-trigger-value.bin': 346,
  'k16-idle-value.bin': 346, 'k16-hold.bin': 346, 'k16-hold-value.bin': 346,
  'k16-curve.bin': 346, 'k16-rate.bin': 351, 'k16-following-free.bin': 354,
};
const replay = process.argv[2];
assert.ok(replay, 'Usage: node verify.cjs REPLAY_DIR');
const files = ['k16-ls-seed.bin', ...Object.keys(offsets)];
for (const dir of [__dirname, replay]) {
  // Validate each inventory, snapshot hash and CRC before comparing fresh bytes.
  assert.equal(verifyReplay(dir, dir).files, files.length);
}
const variations = [];
for (const file of files) {
  const original = fs.readFileSync(path.join(__dirname, file));
  const fresh = fs.readFileSync(path.join(replay, file));
  if (original.equals(fresh)) continue;
  const offset = offsets[file];
  assert.ok(offset, file);
  assert.equal(fresh[offset] & 1, original[offset] & 1, file);
  variations.push({ file, offset, before: original[offset], after: fresh[offset] });
  // Compare in memory only. Preserve both saved files, including their full flag bytes.
  fresh[offset] = original[offset];
  original.copy(fresh, 14, 14, 16);
  assert.ok(fresh.equals(original), file + ': unexpected bytes outside Sticky and CRC');
}
console.log(JSON.stringify({ files: files.length, variations }, null, 2));
