'use strict';

// node fixtures/models/decoder/sport-conditions/replay.cjs SIMULATOR_ROOT
const { replayCases } = require('../sport/replay.cjs');
const cases = {};

// Application ID, sub-ID, physical ID, assigned name and native default name.
function group(id, targets) {
  const left = [0x0900, 0, 3, id === 'aes' ? 'Bracket ADC' : 'Known left', 'ADC3'];
  const right = [0x6803, 1, 6, id === 'aes' ? 'Bracket Servo' : 'Known right', 'SRV1 volt'];
  if (id === 'aes') cases['aes-known-forward.bin'] = [left, right];
  for (const target of targets) {
    const [app, sub] = target;
    cases[`${app.toString(16).padStart(4, '0')}-${sub}-alone.bin`] = [target];
  }
  const rows = [left, ...targets, right];
  cases[id + '-mixed-forward.bin'] = rows;
  cases[id + '-mixed-reverse.bin'] = rows.slice().reverse();
}

group('motion', [
  [0x0700, 0, 26, 'Sample 0700', 'AccX'],
  [0x0710, 0, 26, 'Sample 0710', 'AccY'],
  [0x0110, 0, 26, 'Sample 0110', 'VSpeed'],
  [0x0720, 0, 26, 'Sample 0720', 'AccZ'],
  [0x0730, 0, 26, 'Sample 0730 a', 'R.angle'],
  [0x0730, 1, 26, 'Sample 0730 b', 'P.angle'],
]);
group('rpm', [
  [0x0510, 0, 26, 'Sample 0510', 'RPM Adv.'],
  [0x0dd0, 0, 26, 'Sample 0DD0', 'AES temp. 4'],
]);
group('aes', [
  [0x0d9e, 1, 7, 'Probe D9E-1', 'AES temp. 1'],
  [0x0e68, 0, 8, 'Probe E68-0', 'H.pressure'],
  [0x0dbe, 0, 9, 'Probe DBE-0', 'AES RPM 1'],
  [0x0dbe, 1, 10, 'Probe DBE-1', 'AES RPM 2'],
  [0x0dee, 0, 11, 'Probe DEE-0', 'AES ADC 1'],
  [0x0dee, 1, 12, 'Probe DEE-1', 'AES ADC 2'],
]);

group('additional', [
  [0x0840, 0, 11, 'Sample 0840', 'GPS course'],
  [0x0200, 0, 12, 'Sample 0200', 'Current'],
  [0x0dc0, 1, 13, 'Sample 0DC0', 'AES temp. 3'],
]);

replayCases(__dirname, require('./manifest.json'), cases).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
