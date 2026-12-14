'use strict';

// node replay.cjs <AW 1.6.8> <AW 26.2.0> <RS 1.6.8> <RS 26.2.0> <modules>
// Use extracted FCC WebSimulators and the pinned 1.6.8 lua/modules tree.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { crc16, digest, resolveRuntime, runFirmware } = require('../../simulator/runtime.cjs');
const manifest = require('./manifest.json');

function rsRuntime(directory, release) {
  const pin = manifest.rsPins[release];
  const jsFile = path.resolve(directory, 'X20RS_FCC.js');
  assert.equal(digest(fs.readFileSync(jsFile)), pin.js);
  assert.equal(digest(fs.readFileSync(path.resolve(directory, 'X20RS_FCC.wasm'))), pin.wasm);
  return { ...pin, release, jsFile, boardWord: 0x1581 };
}

function normalize(saved) {
  const bytes = Buffer.from(saved);
  bytes.writeUInt32LE(0, bytes.length - 4);
  bytes.writeUInt16LE(crc16(bytes.subarray(16)), 14);
  return bytes;
}

function multiScript(directory) {
  const main = path.join(directory, 'multi', 'main.lua');
  const source = fs.readFileSync(fs.existsSync(main) ? main : path.join(directory, 'multi.lua'));
  assert.equal(digest(source), manifest.modules.multi, 'ETHOS 1.6.8 multi module');
  return { name: 'multi', source };
}

const tap = (x, y) => ['tap', x, y];
const scroll = ['scroll'];
const cases = {
  multi: [tap(772,211), tap(715,265), tap(762,324), scroll, scroll, tap(310,315)],
  afhds: [tap(558,385), tap(310,239)],
  dsmx: [tap(762,385), tap(310,313)],
  flags: [scroll, scroll, tap(724,210), tap(723,326), tap(724,385), tap(723,442)],
  off: [tap(726,267)],
  mincount: [scroll, tap(750,275), tap(766,445), tap(320,238)],
  maxstart: [scroll, tap(652,275), tap(766,445), tap(320,287)],
};

async function replay(board, native, oracle, multi) {
  assert.equal(native.release, '1.6.8');
  assert.equal(oracle.release, '26.2.0');
  // Limit the menu to the two tested protocols without changing their definitions.
  const focused = multi.source.toString().split('\n').filter(line =>
    !line.includes('registerMultimoduleProtocol(') || /", (6|28),/.test(line)).join('\n');
  const save = async (input, actions, scripts = []) => normalize((await runFirmware(native, {
    input, fixture: { actions: [tap(706,391), tap(226,442), ...actions], modules: scripts },
  })).saved);
  // Under load a simulator touch can be missed. Retry from the same seed only
  // for a missed menu change, and always demand the exact expected digest.
  async function select(input, actions, scripts, expected, name) {
    let bytes;
    for (let attempt = 0; attempt < 3; ++attempt) {
      bytes = await save(input, [tap(652,342), ...actions], scripts);
      if (digest(bytes) === expected || !bytes.equals(input)) break;
      console.warn(name, 'no change after menu input', attempt + 1);
    }
    assert.equal(digest(bytes), expected, name);
    return bytes;
  }

  const modes = await save(undefined, [tap(484,169), tap(571,90)]);
  const markers = await save(modes, [tap(652,169), tap(400,270), tap(96,98)]);
  async function readback(bytes, name) {
    const request = { input: bytes, fixture: { modules: [multi] } };
    assert.equal(digest(normalize((await runFirmware(native, request)).saved)), digest(bytes), name);
    const { snapshot } = await runFirmware(oracle, { ...request, collectJson: true });
    assert.equal(snapshot.flightModes.length, 2, name);
    assert.deepEqual(snapshot.mixes.map(m => m.name), ['Free mix'], name);
    return snapshot.rf.modules[1];
  }

  let baseline, afhds;
  for (const [name, actions] of Object.entries(cases)) {
    const scripts = name === 'afhds' ? [{ name: 'multi', source: Buffer.from(focused) }] : [multi];
    const file = board + '-' + name + '.bin';
    const pin = manifest.fixtures.find(entry => entry.file === file);
    const bytes = await select(baseline || markers, actions, scripts, pin.sha256, file);
    if (name === 'multi') baseline = bytes;
    if (name === 'afhds') afhds = bytes;
    assert.deepEqual(bytes, fs.readFileSync(path.join(__dirname, file)), file);
    const rf = await readback(bytes, file);
    if (name === 'off') {
      // Conversion omits stored settings for disabled modules.
      assert.deepEqual(rf, { enable: false });
    } else {
      assert.deepEqual([rf.settingsType, rf.type, rf.enable, rf.protocol, rf.subprotocol, rf.options,
        rf.channelsStart, rf.channelsCount, rf.bands[0].antenna, rf.bands[0].power, rf.racingModeActiveCondition],
      ['multimodule', 15, true, name === 'afhds' ? 28 : 6, name === 'dsmx' ? 3 : 0,
        name === 'flags' ? 0x03008080 : 0, name === 'maxstart' ? 52 : 0,
        name === 'afhds' ? 16 : name === 'mincount' ? 3 : 12, 0, 10, null], file);
    }
    console.log(file, 'save, reopen and conversion verified');
  }

  // Also verify each native AFHDS failsafe selection against the captured default.
  assert.equal(afhds[0xf1], 0);
  for (const mode of [1, 2, 3, 4]) {
    const expected = Buffer.from(afhds);
    expected[0xf1] = mode;
    const bytes = await select(afhds, [scroll, tap(763,333), tap(310,162 + mode * 50)],
      [{ name: 'multi', source: Buffer.from(focused) }], digest(normalize(expected)), 'failsafe ' + mode);
    assert.equal((await readback(bytes, 'failsafe')).failsafeMode, mode);
  }
  console.log(board, 'AFHDS failsafe selections verified');

  // Constructed probes only. Vary one band or expand the racing condition by three bytes.
  const band = Buffer.from(baseline);
  band.set([1, 55], 0xf7);
  const racing = Buffer.concat([baseline.subarray(0, 0xf9), Buffer.from([10, 0, 1, 0]), baseline.subarray(0xfa)]);
  racing.writeUInt32LE(racing.length - 16, 8);
  for (const [name, bytes] of [['band', band], ['racing', racing]]) {
    const rf = await readback(normalize(bytes), name);
    assert.equal(rf.type, 15);
    assert.deepEqual([rf.bands[0].antenna, rf.bands[0].power], name === 'band' ? [1, 55] : [0, 10]);
    assert.deepEqual(rf.racingModeActiveCondition,
      name === 'racing' ? { category: 'switch_position', member: 1 } : null);
    console.log(board, name, 'constructed probe reopen and conversion verified');
  }
}

async function main([aw, awRead, rs, rsRead, directory]) {
  const multi = multiScript(directory);
  await replay('aw', resolveRuntime(aw), resolveRuntime(awRead), multi);
  await replay('rs', rsRuntime(rs, '1.6.8'), rsRuntime(rsRead, '26.2.0'), multi);
}

main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
