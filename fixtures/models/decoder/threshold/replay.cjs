'use strict';

// node replay.cjs <parent of 1.6.8 and 26.2.0>
const sim = process.argv[2];
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const fx = path.resolve(__dirname, '../..');
const { runFirmware, resolveRuntime, checkModel, crc16, digest } = require(path.join(fx, 'simulator/runtime.cjs'));
const { native, conversion, fixtures, seeds } = require('./manifest.json');
function pinned(pin) {
  const runtime = resolveRuntime(path.join(sim, pin.release));
  const { jsFile, ...identity } = runtime;
  assert.deepEqual(pin, identity);
  return runtime;
}
const legacy = pinned(native), modern = pinned(conversion);
function seed({ file, sha256 }) {
  const input = fs.readFileSync(path.join(fx, file));
  checkModel(input, native.outputFormat);
  assert.equal(digest(input), sha256);
  return input;
}
const pressure = seed(seeds[0]);
const and = seed(seeds[1]).subarray(288, 317);
assert.equal(and.toString('hex'), '0a01000000000000000002000a0000000a000300010000000000000000');
const tap = (x, y) => ['tap', x, y];
const page = [tap(706, 391), tap(226, 442), ['nextPage'], tap(486, 173)];
const plusOne = [...page, tap(400, 270), tap(760, 151), tap(325, 313), tap(760, 210),
  tap(306, 264), ['scroll'], ['scroll'], tap(306, 264), tap(35, 32), tap(705, 269), tap(657, 447)];
const maximum = [...page, tap(184, 144), tap(184, 144), tap(320, 163), tap(705, 269), tap(766, 447), tap(332, 287)];
const values = fixtures[2].numbers;
function header(data) {
  const bytes = Buffer.from(data);
  bytes.fill(0, bytes.length - 4);
  bytes.writeUInt32LE(bytes.length - 16, 8);
  bytes.writeUInt16LE(crc16(bytes.subarray(16)), 14);
  checkModel(bytes, native.outputFormat);
  return bytes;
}
async function save(input, actions) {
  const { saved } = await runFirmware(legacy, { input, fixture: actions && { actions } });
  checkModel(saved, native.outputFormat);
  return header(saved);
}
async function snapshotOf(input) {
  const { snapshot, saved } = await runFirmware(modern, { input, collectJson: true });
  checkModel(saved, conversion.outputFormat);
  return snapshot;
}
async function converted(input, numbers, mixed) {
  const { logicSwitches, telemetry, preflightChecks } = await snapshotOf(input);
  assert.equal(logicSwitches.length, numbers.length + Number(mixed));
  numbers.forEach((number, index) => {
    const row = logicSwitches[index];
    assert.equal(row.key, index % 2 ? 'gt' : 'lt');
    assert.deepEqual(row.values, [{category: 'telemetry_sensor', member: 0}, number]);
    assert.deepEqual(row.activeCondition, mixed ? {category: 'logic_switch', member: numbers.length} :
      {category: 'always_on', member: 0});
  });
  if (mixed) {
    const last = logicSwitches.at(-1);
    assert.equal(last.key, 'and');
    assert.deepEqual(last.values, [0, 3].map(member => ({category: 'switch_position', member})));
  }
  assert.equal(telemetry.sensors.length, 1);
  assert.equal(telemetry.sensors[0].key.appId, 0x0e68);
  assert.equal(telemetry.sensors[0].key.subId, 0);
  assert.equal(preflightChecks.throttleValue, -100);
}
async function verifySave(input, { file, sha256, bytes }) {
  assert.equal(input.length, bytes);
  assert.equal(digest(input), sha256);
  assert.deepEqual(input, fs.readFileSync(path.join(__dirname, file)));
  assert.deepEqual(await save(input), input);
  console.log(file, input.length, sha256);
}
async function verify(input, fixture, mixed = false) {
  const { numbers, encodings, followingOffset } = fixture;
  await verifySave(input, fixture);
  await converted(input, numbers, mixed);
  assert.equal(input.readUInt16LE(286), numbers.length + Number(mixed));
  let p = 288;
  for (const hex of encodings) {
    assert.equal(input.subarray(p + 12, p + 16).toString('hex'), '16000000');
    const end = p + 16 + hex.length / 2;
    assert.equal(input.subarray(p + 16, end).toString('hex'), hex);
    assert.equal(input.subarray(end, end + 4).toString('hex'), mixed ? '0d001000' : '01000000');
    p = end + 9;
  }
  if (mixed) {
    assert.deepEqual(input.subarray(p, p + and.length), and);
    p += and.length;
  }
  assert.deepEqual(input.subarray(p), pressure.subarray(288));
  assert.equal(p, followingOffset);
}

// Substitute wide literals in existing public records to test persistence across sections.
// The values do not establish menu limits.
async function contexts() {
  const [mix, eq, timer, variable] = seeds.slice(2).map(seed);
  function literal(n) {
    const bytes = Buffer.alloc(5);
    bytes[0] = 0x1e;
    bytes.writeInt32LE(n, 1);
    return bytes;
  }
  const input = header(Buffer.concat([
    mix.subarray(0, 318), literal(-40001), mix.subarray(320, 324), Buffer.from([2, 0]),
    eq.subarray(288, 304), literal(40002), eq.subarray(305, 314),
    timer.subarray(288, 300), literal(40003), literal(40004), timer.subarray(304, 313),
    variable.subarray(288, 293), literal(-40005), variable.subarray(294, 296),
    literal(-50006), literal(50007), variable.subarray(302),
  ]));
  await verifySave(input, fixtures[3]);
  const { mixes, logicSwitches, vars } = await snapshotOf(input);
  assert.equal(mixes.length, 1);
  assert.equal(mixes[0].actions[0].weight.defaultValue, -40001);
  assert.deepEqual(logicSwitches.map(row => row.key), ['eq', 'timer']);
  assert.deepEqual(logicSwitches[0].values, [{ category: 'analog', member: 0 }, 40002]);
  assert.deepEqual(logicSwitches[1].values, [40003, 40004]);
  assert.equal(vars.length, 1);
  assert.deepEqual([vars[0].values.defaultValue, vars[0].min, vars[0].max], [-40005, -50006, 50007]);
}
async function main() {
  const one = await save(pressure, plusOne);
  await verify(one, fixtures[0]);
  const max = await save(one, maximum);
  assert.deepEqual(one.subarray(16, 304), max.subarray(16, 304));
  assert.deepEqual(one.subarray(306), max.subarray(309));
  await verify(max, fixtures[1]);
  // Construct long-form signed operands, alternating LT and GT and gating on a following AND.
  // 1.6.8 re-encodes the shorter literals. Verify JSON independently before and after.
  const rows = values.map((number, i) => {
    const row = Buffer.from(max.subarray(288, 318));
    row[0] = i % 2 ? 3 : 4;
    row.writeInt32LE(number, 17);
    row.set([13, 0, values.length, 0], 21);
    return row;
  });
  const probe = header(Buffer.concat([max.subarray(0, 286), Buffer.from([rows.length + 1, 0]), ...rows, and, max.subarray(318)]));
  await converted(probe, values, true);
  await verify(await save(probe), fixtures[2], true);
  await contexts();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
