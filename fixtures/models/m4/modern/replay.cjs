'use strict';

// Input files were saved in the matching X20RS firmware. The later read
// exposes mix and function JSON missing from the native 26.1.x API.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkModel, digest, runFirmware } = require('../../simulator/runtime.cjs');

function runtime(directory, release, revision, outputFormat, js, wasm) {
  const jsFile = path.resolve(directory, 'X20RS_FCC.js');
  assert.equal(digest(fs.readFileSync(jsFile)), js);
  assert.equal(digest(fs.readFileSync(path.resolve(directory, 'X20RS_FCC.wasm'))), wasm);
  return { boardWord: 0x1581, jsFile, release, revision, outputFormat };
}

async function replay() {
  const [a, b, c] = process.argv.slice(2);
  const native = [
    runtime(a, '26.1.0', '76905fec', '0.2.20',
      'fd0176bf043549b11a8936c221dcd70d97a1df406560a4f10c13bbf07df20205',
      '47c643011b5a7869f75c663aedade88a1dd4dbd8ac020dccc776d499c32d9329'),
    runtime(b, '26.1.2', 'ca464ac3', '0.2.22',
      '8ccbecea40aa940d0b437a2c2a75f393c66afd1d120681524f357d5965bdd40e',
      '1aa6217fca2883f50ee26c8b2d9708af3edf37ec3e37e6b008754308477234af'),
  ];
  const later = runtime(c, '26.2.0', '0a6b337c', '0.2.29',
    '2ae1314b394836b80a132b4fb49be5450381f3224bf6fd8c36e7cfd2892c7c8b',
    'e3826fd2864952e454fc0d1e873688e6231c44411df57c23da62a0ffe1783591');

  for (const rt of native) {
    for (const suite of ['16', 'stock', 'trainer']) {
      const file = rt.release + '-' + suite + '.bin';
      const input = fs.readFileSync(path.join(__dirname, file));
      checkModel(input, rt.outputFormat, rt.boardWord);
      const read = await runFirmware(rt, { input, collectJson: true });
      assert.ok(!read.diagnostics.some(line => line.includes('will be converted')));
      assert.equal(read.snapshot.runTime, input.readUInt32LE(input.length - 4));
      assert.deepEqual(read.saved.subarray(16, -4), input.subarray(16, -4));
      if (suite === 'trainer') {
        assert.deepEqual(read.snapshot.trainer, ['bluetooth']);
        const block = read.snapshot.bluetooth.trainerIn;
        assert.equal(block.activeCondition.member, 2);
        assert.equal(block.channels.length, 16);
        for (let i = 0; i < 3; i++) {
          const row = block.channels[i];
          assert.equal(row.calculationMode, i);
          assert.equal(row.weight, 95);
          assert.equal(row.destination.member, i);
          assert.equal(row.activeCondition.member, 1);
        }
      }
      const { snapshot, diagnostics } = await runFirmware(later, { input, collectJson: true });
      assert.ok(diagnostics.some(line => line.includes('will be converted')));
      const { mixes, functions } = snapshot;
      assert.equal(snapshot.glassesScreen.widgets[0].source.category, 'timer');
      if (suite === '16') {
        assert.equal(mixes.length, 16);
        mixes.forEach((mix, i) => {
          assert.equal(mix.key, 'free');
          assert.equal(mix.input.category, 'analog');
          assert.equal(mix.input.member, 1);
          assert.equal(mix.channels.length, i + 1);
          mix.channels.forEach((ch, j) => {
            assert.equal(ch.index, j + 1);
            assert.equal(ch.invert, j % 8 === 0);
          });
          assert.equal(mix.actions[0].weight.defaultValue, 80);
        });
        assert.equal(functions[0].key, 'play_audio');
        assert.equal(functions[0].repeat, 4);
        assert.equal(functions[0].skipOnModelLoad, 1);
        assert.equal(functions[0].elements[0].source.member, 1);
      } else {
        assert.deepEqual(mixes.map(m => m.key), ['ailerons', 'elevators', 'rudders', 'ail_to_flaps']);
        for (const mix of mixes) {
          assert.deepEqual(mix.channels, [6, 5]);
          assert.equal(mix.activeCondition.member, 1);
          assert.equal(mix.curve.defaultCurve.expo, 35);
          assert.equal(mix.curve.multiCurves[0].curve.expo, 23);
          assert.equal(mix.curve.multiCurves[0].activeCondition.member, 2);
          assert.equal(mix.weight.defaultValue, 80);
          assert.equal(mix.weight.rates[0].condition.member, 3);
          assert.equal(mix.weight.rates[0].value, 55);
          assert.equal(mix.trim, false);
          assert.equal(mix.differential, 25);
        }
      }
      console.log(file, 'native payload and converted settings verified');
    }
  }
}

replay().catch(error => { console.error(error); process.exitCode = 1; });
