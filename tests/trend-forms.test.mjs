import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, setDisplayUnits } from '../test-results/js/display-units.js';
import { limitText, readLimit, ruleDirection, ruleScale } from '../test-results/js/trends/forms.js';

beforeEach(() => setDisplayUnits(defaults));

test('rule edits convert temperature differences and preserve untouched precision', () => {
  setDisplayUnits({ ...defaults, temperature: '°C' });
  for (const metric of ['servoTemperature', 'escTemperature']) {
    const { unit, factor } = ruleScale(metric, '°F');
    assert.equal(unit, '°C');
    assert.equal(limitText(18, factor), '10');
    assert.equal(readLimit(10, 20, factor), 18);
    for (const value of [20, 25, 17.12345678901234]) {
      assert.equal(readLimit(Number(limitText(value, factor)), value, factor), value);
    }
  }
});

test('recorded mode distinguishes a fleet temperature limit from a recorded Celsius channel', () => {
  setDisplayUnits({ ...defaults, temperature: 'recorded' });
  assert.equal(ruleScale('servoTemperature').unit, '°F');
  assert.equal(ruleScale('servoTemperature', '°C').factor, 5 / 9);
  assert.equal(ruleScale('escTemperature', '°F').factor, 1);
});

test('fleet rule controls distinguish percentage points and relative percentages', () => {
  assert.equal(ruleScale('vfr').unit, 'pp');
  assert.equal(ruleScale('packVoltage').unit, '%');
  assert.equal(ruleScale('cellVoltage').unit, 'V');
  assert.equal(ruleDirection('servoCurrent'), 'Peak rises by');
  assert.equal(ruleDirection('rpm'), 'Peak falls by');
  assert.equal(ruleDirection('rssi'), 'Minimum falls by');
});
