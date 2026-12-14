'use strict';

// node fixtures/models/decoder/sport/replay.cjs SIMULATOR_ROOT
// See docs/models/FORMAT.md. Put each extracted runtime in its release subdirectory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tool } = require('../../cases.cjs');
const { checkModel, crc16, digest, resolveRuntime, runFirmware } = require('../../simulator/runtime.cjs');

function pinned(pin) {
  const runtime = resolveRuntime(path.join(process.argv[2], pin.release));
  const { jsFile, ...identity } = runtime;
  assert.deepEqual(identity, pin);
  return runtime;
}

function normalized(saved, native) {
  checkModel(saved, native.outputFormat);
  const bytes = Buffer.from(saved);
  bytes.fill(0, bytes.length - 4);
  bytes.writeUInt16LE(crc16(bytes.subarray(16)), 14);
  return bytes;
}

async function replay(directory, native, conversion, seed, entries, { file, bytes, sha256 }) {
  const input = fs.readFileSync(path.join(directory, file));
  assert.equal(input.length, bytes);
  assert.equal(digest(input), sha256);
  const rows = entries.map(([app, sub, phys, name]) =>
    `{${app},${sub},${phys},${JSON.stringify(name)}}`).join(',');
  const create = tool(`for i,row in ipairs({${rows}}) do
    local sensor = assert(model.createSensor({type=SENSOR_TYPE_SPORT,module=0,band=1,
      appId=row[1],subId=row[2],physId=row[3]}))
    print("FX", sensor:name())
    sensor:name(row[4])
  end`);
  const generated = await runFirmware(native, { input: seed, fixture: create });
  assert.deepEqual(generated.accepted, entries.map(row => [row[4]]));
  assert.deepEqual(normalized(generated.saved, native), input);

  // Query only by slot on a fresh boot. Conversion omits subId for LiPo.
  const read = tool(`for slot=0,${entries.length - 1} do
    local s = assert(system.getSource({category=CATEGORY_TELEMETRY_SENSOR,member=slot}))
    print("FX", s:member(), s:name(), s:module(), s:band(), s:subId(), s:physId(), s:appId())
  end`);
  const opened = await runFirmware(native, { input, fixture: read });
  assert.deepEqual(opened.accepted, entries.map(([app, sub, phys, name], slot) =>
    [slot, name, 0, 1, sub, phys, app].map(String)));
  assert.deepEqual(normalized(opened.saved, native), input);

  const { snapshot } = await runFirmware(conversion, { input, collectJson: true });
  const sensors = snapshot.telemetry.sensors;
  assert.equal(sensors.length, entries.length);
  entries.forEach(([appId, subId, physId, name], slot) => {
    const sensor = sensors[slot];
    assert.equal(sensor.name, name);
    assert.deepEqual(sensor.key, { type: 'sport', appId, physId, module: 0, band: 1, rx: 0,
      ...(subId === 255 ? {} : { subId }) });
    assert.equal(sensor.sensorLostWarningDelay, 10000);
  });
  assert.equal(snapshot.preflightChecks.throttleValue, -100);
  console.log(file, 'native slot/name/module/band/sub/physical/app', opened.accepted);
}

async function replayCases(directory, manifest, cases) {
  const native = pinned(manifest.native);
  const conversion = pinned(manifest.conversion);
  const seed = fs.readFileSync(path.resolve(directory, '../..', manifest.seed.name));
  assert.equal(digest(seed), manifest.seed.sha256);
  checkModel(seed, native.outputFormat);
  assert.deepEqual(manifest.fixtures.map(row => row.file).sort(), Object.keys(cases).sort());
  for (const fixture of manifest.fixtures) {
    await replay(directory, native, conversion, seed, cases[fixture.file], fixture);
  }
}

module.exports = { replayCases };

if (require.main === module) {
  const left = [0x0900, 0, 3, 'Known left', 'ADC3'];
  const right = [0x6803, 1, 6, 'Known right', 'SRV1 volt'];
  const vfas = [0x0210, 0, 4, 'Test VFAS', 'VFAS'];
  const cells = [0x0300, 255, 5, 'Test cells', 'LiPo'];
  const cases = {
    '0210-0-alone.bin': [vfas],
    '0210-0-bracketed.bin': [left, vfas, right],
    '0300-255-alone.bin': [cells],
    '0300-255-bracketed.bin': [left, cells, right],
    'known-brackets.bin': [left, right],
  };
  replayCases(__dirname, require('./manifest.json'), cases).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
