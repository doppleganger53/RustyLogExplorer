import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, setDisplayUnits } from '../test-results/js/display-units.js';
import { assessmentReason } from '../test-results/js/trends/readings.js';
import {
  criticalLimit, diffPatch, emptyPatch, equipmentOptions, limitText, periodBound, qualityEdit, readLimit, ruleScale,
} from '../test-results/js/trends/forms.js';

beforeEach(() => setDisplayUnits(defaults));

test('ordinary qualified readings can be excluded, while flight-wide exceptions only include or reset', () => {
  const sensor = { id: 'servo-2', aircraft: 'Trainer' };
  const point = { flightId: 'F8', raw: { value: 0.65 }, qualified: true };
  assert.deepEqual(qualityEdit(sensor, point, false, 'exclude', ' bad connection '), {
    kind: 'quality', sensorId: 'servo-2', flightId: 'F8', decision: 'exclude', reason: 'bad connection',
  });
  for (const decision of ['inherit', 'include']) {
    assert.deepEqual(qualityEdit(sensor, point, true, decision, ''), {
      kind: 'qualify', aircraftId: 'Trainer', flightId: 'F8', decision, reason: '',
    });
  }
  assert.throws(() => qualityEdit(sensor, point, true, 'exclude', ''), /one sensor/);
});

test('explanations stay scoped to the reading and Automatic clears the previous reason', () => {
  const sensor = { id: 'servo-2', aircraft: 'Trainer' };
  const point = { id: 'point-8', flightId: 'F8', raw: { value: 1.8 }, qualified: true };
  const note = ' Expected high load ';
  const target = { kind: 'quality', sensorId: sensor.id, flightId: point.flightId };
  assert.deepEqual(qualityEdit(sensor, point, false, 'explainable', note), {
    ...target, decision: 'explainable', reason: note.trim(),
  });
  assert.deepEqual(qualityEdit(sensor, point, false, 'explainable', '  '), {
    ...target, decision: 'explainable', reason: '',
  });
  assert.throws(() => qualityEdit(sensor, point, true, 'explainable', note), /one sensor/);
  assert.deepEqual(qualityEdit(sensor, point, false, 'inherit', note), {
    ...target, decision: 'inherit', reason: '',
  });
});

test('explained readings show the pilot note alongside independent warnings', () => {
  const point = { id: 'point-8', explained: true, reason: 'Equipment change flight unavailable' };
  const settings = { quality: { 'point-8': { decision: 'explainable', reason: 'Expected high load' } } };
  assert.equal(assessmentReason(point, settings), 'Explained · Expected high load · Equipment change flight unavailable');
  assert.equal(assessmentReason({ ...point, reason: null }, { quality: {} }), 'Explained');
  assert.equal(assessmentReason({ ...point, explained: false }, settings), point.reason);
});

test('sparse patches distinguish blank, explicit zero and disabled without overwriting hidden fields', () => {
  const saved = { ...emptyPatch(), absolute: 0.5, minimumDuration: 45, enabled: true, eventSeconds: 2 };
  const patch = diffPatch(saved, { absolute: 0, minimumDuration: null, enabled: false });
  assert.deepEqual(patch, { ...emptyPatch(), absolute: 0, enabled: false, reset: ['minimumDuration'] });
  assert.equal(diffPatch(saved, { absolute: 0.5, enabled: true, minimumScale: null }), null);
  assert.equal(diffPatch(undefined, { absolute: null, critical: null }), null);
  assert.deepEqual(diffPatch(undefined, { absolute: 0, enabled: false }), {
    ...emptyPatch(), absolute: 0, enabled: false,
  });
});

test('equipment choices follow the latest boundary, retain sensor gaps and reject missing intervals', () => {
  const points = ['before', 'marker', 'after', 'unavailable', 'gap', 'archived'].map(flightId => ({
    flightId, raw: flightId === 'gap' ? null : { value: 1 },
  }));
  const flights = new Map(points.filter(p => p.flightId !== 'unavailable')
    .map(({ flightId: id }) => [id, { id, reason: id === 'archived' ? 'Archived' : null }]));
  const options = id => equipmentOptions({ points, markers: ['before', 'marker'] }, flights, id);
  assert.deepEqual(options(null).map(o => [o.flight.id, o.gap]), [['after', false], ['gap', true]]);
  for (const id of [null, 'before', 'marker', 'archived', 'unavailable', 'unknown']) {
    assert.ok(options(id).every(option => !option.selected));
  }
  assert.equal(options('gap').find(option => option.selected).flight.id, 'gap');
  assert.deepEqual(equipmentOptions({ points, markers: ['marker', 'missing'] }, flights, 'after'), []);
});

test('hardware limits bind to the current sensor units, period and documented source', () => {
  const sensor = { unit: '°C', points: [{ period: 'initial' }, { period: 'F8' }] };
  const draft = { enabled: true, direction: 'above', threshold: 800, hardware: ' Turbine A ',
    seconds: 0.5, provenance: 'pilot', note: '' };
  const limit = criticalLimit(sensor, draft);
  assert.deepEqual(limit, { ...draft, hardware: 'Turbine A', unit: '°C', period: 'F8' });
  const reordered = Object.fromEntries(Object.entries(limit).reverse());
  assert.equal(diffPatch({ ...emptyPatch(), critical: reordered }, { critical: criticalLimit(sensor, draft) }), null);
  assert.deepEqual(diffPatch({ ...emptyPatch(), critical: limit }, { critical: null }).reset, ['critical']);
  assert.equal(criticalLimit(sensor, { ...draft, enabled: false }).enabled, false);
  assert.throws(() => criticalLimit(sensor, { ...draft, hardware: '' }), /hardware/);
  assert.throws(() => criticalLimit(sensor, { ...draft, provenance: 'manufacturer' }), /reference/);
  assert.throws(() => criticalLimit(sensor, { ...draft, seconds: 0 }), /exposure/);
  assert.throws(() => criticalLimit(sensor, { ...draft, threshold: NaN }), /limit/);
});

test('turbine and generic single-path confirmation must be bound to a setup', () => {
  assert.equal(periodBound({ role: 'turbineEgt' }), true);
  assert.equal(periodBound({ role: 'pathVfr', device: 'Unspecified path 1' }), true);
  assert.equal(periodBound({ role: 'pathVfr', device: '900 MHz' }), false);
  assert.equal(periodBound({ role: 'receiverVfr' }), false);
});

test('hardware temperatures use offsets, trend differences use factors and precision survives unrelated edits', () => {
  const sensor = { unit: '°C', originalUnit: '°F' };
  const absolute = ruleScale(sensor, false);
  const delta = ruleScale(sensor, true);
  assert.equal(limitText(800, absolute), '1472');
  assert.equal(readLimit(1472, null, absolute), 800);
  assert.equal(limitText(10, delta), '18');
  for (const scale of [absolute, delta]) {
    const original = 17.12345678901234;
    assert.equal(readLimit(Number(limitText(original, scale)), original, scale), original);
  }
  setDisplayUnits({ ...defaults, temperature: 'recorded' });
  assert.equal(ruleScale(sensor, false).unit, '°F');
  assert.equal(ruleScale({ ...sensor, originalUnit: '°C' }, false).unit, '°C');
  setDisplayUnits({ ...defaults, temperature: '°C' });
  assert.equal(ruleScale(sensor, false).offset, 0);
  assert.equal(ruleScale({ unit: '%' }, true).unit, 'percentage points');
  assert.equal(ruleScale({ unit: '%' }, false).unit, '%');
});
