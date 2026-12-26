import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, setDisplayUnits } from '../test-results/js/display-units.js';
import { coverageChange, equipmentOptions, equipmentPoints, limitText, qualitySummary, readLimit, ruleDirection, ruleScale, setupPoints } from '../test-results/js/trends/forms.js';

beforeEach(() => setDisplayUnits(defaults));

test('suspect readings count until omitted, independently of missing flights and excluded samples', () => {
  const before = Array.from({ length: 31 }, (_, i) => ({
    flightId: String(i), value: i < 2 ? null : i, suspect: i === 30 ? 'Large step' : null,
  }));
  const flights = new Map(before.map(({ flightId }) => [flightId, {
    startSourceRow: 50, endSourceRow: 59, excludedRows: flightId === '30' ? 3 : 0,
    reason: flightId === '0' ? 'Archived flight' : null,
  }]));
  const rows = { rows: 300, excluded: 3, affected: 1 };
  assert.deepEqual(qualitySummary(before, flights, new Set()), {
    ...rows, valid: 29, includedSuspects: 1, omitted: 0, missing: 2,
  });
  const after = before.map(p => p.suspect ? { ...p, value: null } : p);
  assert.deepEqual(qualitySummary(after, flights, new Set(['30'])), {
    ...rows, valid: 28, includedSuspects: 0, omitted: 1, missing: 2,
  });
  assert.equal(coverageChange(before, after), '29/31 → 28/31 valid flights');
  const setup = points => setupPoints({ points, markers: ['10', '20'] });
  assert.equal(coverageChange(setup(before), setup(after)), '11/11 → 10/11 valid flights');
  assert.deepEqual(setupPoints({ points: before, markers: ['unavailable'] }), []);
});

test('equipment starts must follow the latest marker, even when an older marker is available', () => {
  const points = ['a', 'b', 'c', 'd'].map(flightId => ({ flightId, value: 1 }));
  assert.deepEqual(equipmentPoints({ points, markers: [] }), points);
  assert.deepEqual(equipmentPoints({ points, markers: ['a', 'c'] }), [points[3]]);
  assert.deepEqual(equipmentPoints({ points, markers: ['a', 'd'] }), []);
  assert.deepEqual(equipmentPoints({ points, markers: ['a', 'missing'] }), []);
});

test('only a rendered flight after the latest marker can replace the equipment chooser prompt', () => {
  const points = ['before', 'marker', 'after', 'unavailable', 'gap'].map(flightId => ({
    flightId, value: flightId === 'gap' ? null : 1,
  }));
  const flights = new Map(['before', 'marker', 'after', 'gap'].map(id => [id, { id }]));
  const options = id => equipmentOptions({ points, markers: ['marker'] }, flights, id);
  const selection = id => options(id).filter(option => option.selected).map(option => option.flight.id);
  assert.deepEqual(options(null).map(option => option.flight.id), ['after', 'gap']);
  for (const id of [null, 'before', 'marker', 'unavailable', 'unknown']) {
    assert.deepEqual(selection(id), []);
  }
  assert.deepEqual(selection('after'), ['after']);
  assert.deepEqual(selection('gap'), ['gap']);
});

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
