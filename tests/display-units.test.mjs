import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { axisBounds, axisTicks, channelScale, defaults, displayScale, headerUnit, options, setDisplayUnits, validUnits } from '../test-results/js/display-units.js';

beforeEach(() => setDisplayUnits(defaults));
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' ≈ ' + b);

test('height and reception headers retain duplicate suffixes and explicit units', () => {
  assert.equal(headerUnit('RSSI[dB].1'), 'dB');
  assert.equal(headerUnit('RSSI(dB).1'), 'dB');
  assert.equal(headerUnit('Sensor ft'), '');
  for (const label of ['GPS Z(m)', 'GPS Alt[m].1']) {
    const scale = channelScale({ label, unit: headerUnit(label) });
    assert.equal(scale.label(label), label.replace('m', 'ft'));
    close(scale.convert(30.48), 100);
  }
  setDisplayUnits({ ...defaults, altitude: 'm' });
  const label = 'GPS Alt ft.1';
  const scale = channelScale({ label, unit: headerUnit(label) });
  assert.equal(scale.label(label), 'GPS Alt m.1');
  close(scale.convert(100), 30.48);
});

test('automatic distance uses unrounded magnitude and the selected scale applies to every point', () => {
  for (const [distance, unit, cases] of [
    ['auto-ft', 'ft', [[999.999, 'ft'], [1000, 'ft'], [1000.001, 'mi', '0.19'], [1001, 'mi', '0.19'], [5280, 'mi', '1.00']]],
    ['auto-m', 'm', [[999.999, 'm'], [1000, 'm'], [1000.001, 'km', '1.0'], [1001, 'km', '1.0'], [1250, 'km', '1.3']]],
  ]) {
    setDisplayUnits({ ...defaults, distance });
    for (const [value, target, expected] of cases) {
      const scale = displayScale('distance', unit, value);
      assert.equal(scale.unit, target);
      if (expected) assert.equal(scale.format(value), expected);
      close(scale.invert(scale.convert(value)), value);
    }
  }
  assert.equal(displayScale('distance', 'km', 1).unit, 'm');
  const scale = displayScale('distance', 'm', 2300);
  assert.equal(scale.format(310), '0.3');
  assert.equal(scale.format(2080), '2.1');
  assert.equal(scale.format(1450), '1.5');
  assert.equal(scale.format(1950), '2.0');
  setDisplayUnits(defaults);
  assert.equal(displayScale('distance', 'ft', 5940).format(5940), '1.13');
});

test('vertical speed follows height through climb, descent and recorded mode, independent of speed and distance', () => {
  const read = (label, unit) => channelScale({ label, unit }, 5000);
  close(read('GPS Alt(m)', 'm').convert(30.48), 100);
  close(read('VSpd(m/s)', 'm/s').convert(-30.48), -100);
  close(read('GPS speed(km/h)', 'km/h').convert(160.9344), 100);
  setDisplayUnits({ ...defaults, altitude: 'm' });
  assert.equal(read('Altitude(m)', 'm').format(1000), '1000');
  assert.equal(read('Altitude(m)', 'm').unit, 'm');
  close(read('Baro Alt(ft)', 'ft').convert(100), 30.48);
  close(read('Vertical speed(ft/s)', 'ft/s').convert(100), 30.48);
  close(read('Vario(ft/min)', 'ft/min').convert(-600), -3.048);
  assert.equal(read('Air speed(m/s)', 'm/s').unit, 'mph');
  setDisplayUnits({ ...defaults, altitude: 'recorded' });
  assert.equal(read('Vario(ft/min)', 'ft/min').unit, 'ft/min');
  assert.equal(read('Vario(m/s)', 'm/s').unit, 'm/s');
});

test('temperature offsets, pressure and duplicate channel suffixes', () => {
  const sensor = { label: 'Motor Temp[°C].1', unit: '°C' };
  const scale = channelScale(sensor);
  assert.equal(scale.label(sensor.label), 'Motor Temp[°F].1');
  assert.equal(scale.format(0), '32');
  close(scale.convert(-40), -40);
  close(scale.invert(-4), -20);
  assert.equal(channelScale({ label: 'T1(°C)', unit: '°C' }).format(10), '50');
  assert.equal(channelScale({ label: 'CHT Left(Celsius)', unit: 'Celsius' }).format(100), '212');
  close(channelScale({ label: 'Tank pressure(bar)', unit: 'bar' }).convert(1), 14.503773773);
  setDisplayUnits({ ...defaults, temperature: '°C', pressure: 'inHg' });
  close(channelScale({ label: 'Temp2(°F)', unit: '°F' }).convert(32), 0);
  assert.equal(channelScale({ label: 'EGT(Fahrenheit)', unit: 'Fahrenheit' }).format(212), '100');
  close(displayScale('pressure', 'hPa').convert(1013.25), 29.921252401895);
  assert.equal(sensor.label, 'Motor Temp[°C].1');
});

test('converted temperature labels round to tenths without changing readings or explicit precision', () => {
  assert.equal(displayScale('temperature', '°C').format(20.12), '68.2');
  setDisplayUnits({ ...defaults, temperature: '°C' });
  const scale = channelScale({ label: 'Motor Temp(°F)', unit: '°F' });
  assert.equal(scale.format(300), '148.9');
  assert.equal(scale.format(286), '141.1');
  assert.equal(scale.format(32), '0');
  assert.equal(scale.format(31.99), '0');
  assert.equal(scale.format(30), '-1.1');
  assert.equal(scale.format(300, 3), '148.889');
  assert.equal(scale.formatDisplay(scale.convert(286)), '141.1');
  assert.equal(scale.formatDisplay(10, 3), '10.000');
  assert.deepEqual(axisBounds(scale, 286, 300), ['141.1', '148.9']);
  assert.deepEqual(axisBounds(scale, 32, 32.02), ['0.00', '0.01']);
  assert.deepEqual(axisBounds(scale, 32, 32), ['0', '0']);
  close(scale.convert(300), 1340 / 9);
  close(scale.invert(scale.convert(286)), 286);
  assert.equal(displayScale('temperature', '°C').format(20.123456789), '20.123456789');
  setDisplayUnits({ ...defaults, temperature: 'recorded' });
  assert.equal(displayScale('temperature', '°F').format(300.123456789), '300.123456789');
});

test('converted speed labels round to tenths without changing readings or explicit precision', () => {
  setDisplayUnits({ ...defaults, speed: 'km/h' });
  const mphToKmh = channelScale({ label: 'GPS speed(mph)', unit: 'mph' });
  assert.equal(mphToKmh.format(65), '104.6');
  assert.equal(mphToKmh.format(100), '160.9');
  assert.equal(mphToKmh.format(10), '16.1');
  assert.equal(mphToKmh.format(0), '0');
  assert.equal(mphToKmh.format(-0.01), '0');
  assert.equal(mphToKmh.format(100, 3), '160.934');
  assert.equal(mphToKmh.formatDisplay(mphToKmh.convert(65)), '104.6');
  assert.equal(mphToKmh.formatDisplay(mphToKmh.convert(65), 3), '104.607');
  assert.deepEqual(axisBounds(mphToKmh, 0, 65), ['0', '104.6']);
  assert.deepEqual(axisBounds(mphToKmh, 10, 10.01), ['16.09', '16.11']);
  assert.deepEqual(axisBounds(mphToKmh, 65, 65), ['104.6', '104.6']);
  assert.deepEqual(axisTicks(mphToKmh, [0, 16.25, 32.5, 48.75, 65]), ['0', '26.2', '52.3', '78.5', '104.6']);
  assert.deepEqual(axisTicks(mphToKmh, [10, 10.01, 10.02]), ['16.09', '16.11', '16.13']);
  close(mphToKmh.convert(65), 65 * 1.609344);
  close(mphToKmh.invert(mphToKmh.convert(65)), 65);
  // Same-unit aliases normalize labels without rounding unconverted readings.
  assert.equal(channelScale({ label: 'GPS speed(kph)', unit: 'kph' }).format(12.345), '12.345');

  setDisplayUnits({ ...defaults, speed: 'knots' });
  assert.equal(displayScale('speed', 'mph').format(100), '86.9');
  setDisplayUnits({ ...defaults, speed: 'm/s' });
  assert.equal(displayScale('speed', 'mph').format(10), '4.5');
  assert.equal(displayScale('speed', 'mph').format(100), '44.7');
  setDisplayUnits({ ...defaults, speed: 'mph' });
  assert.equal(displayScale('speed', 'm/s').format(10), '22.4');
  assert.equal(displayScale('speed', 'km/h').format(160.9344), '100');
  assert.equal(displayScale('speed', 'km/h').format(100), '62.1');
  assert.equal(displayScale('speed', 'mph').format(65.123456789), '65.123456789');
  setDisplayUnits({ ...defaults, speed: 'recorded' });
  assert.equal(displayScale('speed', 'mph').format(65.123456789), '65.123456789');
});

test('converted altitude and vertical speed labels round to tenths without changing readings or explicit precision', () => {
  const mToFt = channelScale({ label: 'GPS alt(m)', unit: 'm' });
  assert.equal(mToFt.format(35.4), '116.1');
  assert.equal(mToFt.format(100), '328.1');
  assert.equal(mToFt.format(30.48), '100');
  assert.equal(mToFt.format(0.1), '0.3');
  assert.equal(mToFt.format(-0.01), '0');
  assert.equal(mToFt.format(35.4, 3), '116.142');
  assert.equal(mToFt.formatDisplay(mToFt.convert(35.4)), '116.1');
  assert.deepEqual(axisBounds(mToFt, 0, 35.4), ['0', '116.1']);
  assert.deepEqual(axisBounds(mToFt, 10, 10.01), ['32.81', '32.84']);
  assert.deepEqual(axisBounds(mToFt, -0.001, 0), ['-0.003', '0.000']);
  assert.deepEqual(axisBounds(mToFt, 35.4, 35.4), ['116.1', '116.1']);
  assert.deepEqual(axisTicks(mToFt, [0, 8.85, 17.7, 26.55, 35.4]), ['0', '29', '58.1', '87.1', '116.1']);
  close(mToFt.convert(35.4), 35.4 / 0.3048);
  close(mToFt.invert(mToFt.convert(35.4)), 35.4);

  const vspdToFps = channelScale({ label: 'VSpd(m/s)', unit: 'm/s' });
  assert.equal(vspdToFps.format(1.2), '3.9');
  assert.equal(vspdToFps.format(-3.048), '-10');
  close(vspdToFps.convert(1.2), 1.2 / 0.3048);

  setDisplayUnits({ ...defaults, altitude: 'm' });
  const ftToM = channelScale({ label: 'GPS alt(ft)', unit: 'ft' });
  assert.equal(ftToM.format(100), '30.5');
  assert.equal(ftToM.format(50), '15.2');
  assert.equal(ftToM.format(1000), '304.8');
  assert.equal(ftToM.format(100, 2), '30.48');
  close(ftToM.convert(100), 30.48);
  assert.equal(channelScale({ label: 'GPS alt(meters)', unit: 'meters' }).format(35.45), '35.45');
  assert.equal(channelScale({ label: 'VSpd(ft/s)', unit: 'ft/s' }).format(-10), '-3');
  assert.equal(channelScale({ label: 'Vario(ft/min)', unit: 'ft/min' }).format(-600), '-3');
  assert.equal(displayScale('altitude', 'm').format(35.4123456), '35.4123456');

  setDisplayUnits({ ...defaults, altitude: 'recorded' });
  assert.equal(displayScale('altitude', 'm').format(35.4123456), '35.4123456');
  assert.equal(displayScale('verticalSpeed', 'm/s').format(1.23456), '1.23456');
  // Pressure and explicit distance keep full significant-digit formatting.
  assert.equal(displayScale('pressure', 'hPa').format(1013.25), '14.6959');
  assert.deepEqual(axisTicks(displayScale('distance', 'ft', 5280), [1001, 1002], 5), ['0.18958', '0.18977']);
});

test('unknown, mismatched, missing, same-unit and as-recorded readings retain their source values', () => {
  for (const [label, unit] of [['GPS', 'm'], ['Temperature', null], ['Speed', 'm'], ['Altitude', 'steps'],
    ['Distance', 'toString'], ['Load', '°C'], ['Mystery', 'm/s'], ['Altitude', 'ft'], ['VFR', '%']]) {
    const scale = channelScale({ label, unit });
    assert.equal(scale.changed, false);
    assert.equal(scale.unit, unit ?? '');
    assert.equal(scale.format(1.234567890123), '1.234567890123');
  }
  const recorded = Object.fromEntries(Object.keys(defaults).map(key => [key, 'recorded']));
  setDisplayUnits(recorded);
  assert.ok(validUnits(recorded));
  assert.equal(validUnits({ ...defaults, distance: 'ft' }), false);
  assert.equal(validUnits(null), false);
  assert.equal(channelScale({ label: 'Distance(m)', unit: 'm' }, 12345).unit, 'm');
});

test('all selectors round-trip without mutating source readings', () => {
  for (const [quantity, choices] of Object.entries(options)) {
    for (const choice of choices) {
      setDisplayUnits({ ...defaults, [quantity]: choice });
      const source = { distance: 'm', altitude: 'ft', speed: 'knots', pressure: 'PSI', temperature: '°C' }[quantity];
      const scale = displayScale(quantity, source, 2500);
      close(scale.invert(scale.convert(-123.456)), -123.456);
    }
  }
});
