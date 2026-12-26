import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { createGroupingOverrides, groupChannels, resolveChannelGroups } from '../test-results/js/channel-grouping.js';
import { defaults, setDisplayUnits } from '../test-results/js/display-units.js';
import { createComparisonSet, matchChannels, readingDelta } from '../test-results/js/log-comparison.js';
import { displayPlot, telemetryUnits } from '../test-results/js/telemetry-units.js';

beforeEach(() => setDisplayUnits(defaults));

function recording(...entries) {
  const channels = entries.map(([label, unit], i) => ({ label, unit, id: i + 7 }));
  const metrics = entries.map(([, , values], i) => {
    const data = values.filter(value => value != null);
    return { channelId: i + 7, min: { value: Math.min(...data) }, max: { value: Math.max(...data) } };
  });
  const data = { x: [0, 5, 10], elapsedSeconds: [0, 5, 10], sourceRows: [2, 9, 11],
    series: entries.map(([, , values], i) => ({ channelId: i + 7, values: Object.freeze(values) })) };
  return { channels, recording: { metrics }, data };
}

const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-9, value + ' ≈ ' + expected);

test('scales change together without touching alignment, selection keys, gaps or raw samples', () => {
  const log = recording(['Motor Temp(°C)', '°C', [-40, 44.5, null]], ['ESC Temp(°F)', '°F', [-40, 110, 113]],
    ['Unknown(ft)', 'ft', [1, 2, 3]], ['GPS Alt(ft)', 'ft', [0, 100, 75]]);
  const { scales } = telemetryUnits(log);
  const converted = displayPlot(log.data, scales);
  assert.deepEqual(converted.series[0].values, [-40, 112.1, null]);
  assert.equal(converted.series[1], log.data.series[1]);
  assert.equal(converted.series[2], log.data.series[2]);
  assert.equal(converted.sourceRows, log.data.sourceRows);
  const overrides = createGroupingOverrides();
  const groups = resolveChannelGroups(log.channels, converted.series, overrides, scales);
  assert.equal(groups[0].title, '°F group');
  assert.deepEqual(groups[0].channelIds, [7, 8]);
  groupChannels(overrides, log.channels.slice(0, 2));
  setDisplayUnits({ ...defaults, altitude: 'm', temperature: '°C' });
  const metric = telemetryUnits(log).scales;
  const replotted = displayPlot(log.data, metric);
  assert.equal(replotted.series[0], log.data.series[0]);
  near(replotted.series[3].values[1], 30.48);
  const regrouped = resolveChannelGroups(log.channels, replotted.series, overrides, metric);
  assert.equal(regrouped[0].title, '°C group');
  assert.equal(regrouped[0].kind, 'manual');
  assert.deepEqual(overrides.manualGroups, [['Motor Temp(°C)', 'ESC Temp(°F)']]);
  assert.deepEqual(log.data.series[0].values, [-40, 44.5, null]);
});

test('mixed unit comparisons align by the same sensor and subtract transformed readings, not temperature offsets', () => {
  const log = recording(['Motor Temp(°C)', '°C', [40, 20, -40]], ['GPS Alt(ft)', 'ft', [20, 100, 70]]);
  const other = recording(['GPS Alt(m)', 'm', [0, 30.48, 20]], ['Motor Temp(°F)', '°F', [32, 50, null]]);
  const matches = matchChannels(log.channels, other.channels);
  assert.deepEqual(matches, new Map([[7, 8], [8, 7]]));
  const input = { matches, data: other.data };
  for (const temperature of ['°C', '°F']) {
    setDisplayUnits({ ...defaults, temperature });
    const { scales, files } = telemetryUnits(log, [other], [input]);
    const plot = displayPlot(log.data, scales);
    const [pair] = createComparisonSet(plot, files, 'relative').files;
    assert.deepEqual(pair.compareSourceRows, [2, 9, 11]);
    const row = pair.compareRows[1];
    near(readingDelta(plot.series[0].values[1], pair.values.get(7)[row]), temperature === '°C' ? 10 : 18);
    near(readingDelta(plot.series[1].values[1], pair.values.get(8)[row]), 0);
    assert.equal(readingDelta(plot.series[0].values[2], pair.values.get(7)[2]), null);
  }
  setDisplayUnits({ ...defaults, altitude: 'recorded', temperature: 'recorded' });
  assert.equal(matchChannels(log.channels, other.channels).size, 0);
  assert.equal(telemetryUnits(log, [other], [input]).files[0], null);
  assert.deepEqual(input.data.series[0].values, [0, 30.48, 20]);
});

test('matching rejects ambiguous, unsupported, or unrelated units even if labels would coincide on screen', () => {
  const channels = (...pairs) => pairs.map(([label, unit], id) => ({ label, unit, id }));
  const primary = channels(['Alt(m)', 'm'], ['Alt(ft)', 'ft'], ['Aux(m)', 'm'], ['Temp(°C)', '°C'], ['GPS speed(km/h)', 'km/h']);
  const other = channels(['Alt(yd)', 'yd'], ['Aux(ft)', 'ft'], ['Temp(%)', '%'], ['Air speed(mph)', 'mph']);
  assert.equal(matchChannels(primary, other).size, 0);
  assert.deepEqual(matchChannels(primary, channels(['Alt(ft)', 'ft'])), new Map([[1, 0]]));
  assert.equal(matchChannels(channels(['Alt(m)', 'm'], ['Alt(m).1', 'm']), channels(['Alt(ft)', 'ft'])).size, 0);
});

test('a longer comparison promotes every matched distance trace to the same large unit', () => {
  const primary = recording(['Distance(ft)', 'ft', [0, 990, 1000]]);
  const comparison = recording(['Distance(m)', 'm', [0, 3.048, 30.48]]);
  const far = recording(['Distance(m)', 'm', [0, 304.801, 1609.344]]);
  const others = [comparison, far];
  const inputs = others.map(file => ({ data: file.data, matches: matchChannels(primary.channels, file.channels) }));
  assert.equal(telemetryUnits(primary).scales.get(7).unit, 'ft');
  const { scales, files } = telemetryUnits(primary, others, inputs);
  assert.equal(scales.get(7).unit, 'mi');
  assert.equal(scales.get(7).format(1000), '0.19');
  near(files[0].data.series[0].values[2], 100 / 5280);
  assert.equal(scales.get(7).formatDisplay(files[1].data.series[0].values[2]), '1.00');
});

test('manual distance groups use one unit without changing unrelated charts', () => {
  const log = recording(['Distance(ft)', 'ft', [0, 990, 1000]], ['Home dist(m)', 'm', [0, 304.801, 1609.344]],
    ['GPS Alt(ft)', 'ft', [0, 500, 5280]]);
  const { scales } = telemetryUnits(log, [], [], [['Distance(ft)', 'Home dist(m)']]);
  assert.deepEqual([...scales.values()].map(scale => scale.unit), ['mi', 'mi', 'ft']);
  assert.equal(scales.get(7).format(1000), '0.19');
  assert.equal(scales.get(8).format(1609.344), '1.00');
});

test('converted speed and altitude round display labels while preserving plot geometry and raw samples', () => {
  setDisplayUnits({ ...defaults, speed: 'km/h', altitude: 'ft' });
  const log = recording(['GPS speed(mph)', 'mph', [0, 65, 100]], ['GPS alt(m)', 'm', [0, 35.4, 100]]);
  const { scales } = telemetryUnits(log);
  const plot = displayPlot(log.data, scales);
  near(plot.series[0].values[1], 65 * 1.609344);
  near(plot.series[1].values[1], 35.4 / 0.3048);
  assert.equal(scales.get(7).formatDisplay(plot.series[0].values[1]), '104.6');
  assert.equal(scales.get(7).formatDisplay(plot.series[0].values[2]), '160.9');
  assert.equal(scales.get(8).formatDisplay(plot.series[1].values[1]), '116.1');
  assert.equal(scales.get(8).formatDisplay(plot.series[1].values[2]), '328.1');
  assert.deepEqual(log.data.series[0].values, [0, 65, 100]);
  assert.deepEqual(log.data.series[1].values, [0, 35.4, 100]);
});
