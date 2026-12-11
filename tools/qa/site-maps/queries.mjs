// Compare the packaged Rust commands with results from the pinned reference.
import assert from 'node:assert/strict';

const metric = 'VFR 2.4G(%)';
const referenceChannel = 'Tx Power(mW)';
const availableCoordinates = ['center', 'origin'];

export function assertObservations(actual, expected, context, tolerance = 1e-7) {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', context);
    assert(Math.abs(actual - expected) <= tolerance,
      context + ' expected ' + expected + ', received ' + actual);
    return;
  }
  if (Array.isArray(expected)) {
    assert(Array.isArray(actual), context);
    assert.equal(actual.length, expected.length, context + ' length');
    expected.forEach((item, index) => assertObservations(actual[index], item, context + '[' + index + ']', tolerance));
    return;
  }
  if (expected && typeof expected === 'object') {
    assert(actual && typeof actual === 'object', context);
    for (const key of Object.keys(expected)) {
      assert(Object.hasOwn(actual, key), context + ' missing ' + key);
      assertObservations(actual[key], expected[key], context + '.' + key, tolerance);
    }
    return;
  }
  assert.equal(actual, expected, context);
}

export function observeIndex(actual, reference, context) {
  assert.deepEqual(actual.statusCounts, reference.statuses, context + ' source status counts');
  for (const field of ['scanned', 'cached', 'removed']) {
    assert.equal(actual[field], reference[field], context + ' ' + field);
  }
  assert.equal(actual.sites.length, reference.sites.length, context + ' site count');
  const actualSites = [...actual.sites].sort((left, right) => left.center[0] - right.center[0]);
  const referenceSites = [...reference.sites].sort((left, right) => left.center[0] - right.center[0]);
  return actualSites.map((site, index) => {
    const expected = referenceSites[index];
    for (const field of availableCoordinates) {
      assertObservations(site[field], expected[field], context + ' ' + field, 2e-7);
    }
    if (expected.name) assert.equal(site.name, expected.name, context + ' name');
    if (expected.notes) assert.equal(site.notes, expected.notes, context + ' notes');
    const normalize = (key) => key.replaceAll('\\', '/').toLowerCase();
    const actualKeys = site.records.map(({ key }) => normalize(key)).sort();
    const expectedKeys = expected.recordings.map(normalize).sort();
    assert.deepEqual(actualKeys, expectedKeys, context + ' exact archive/loose membership by source key');
    for (const record of site.records) {
      const key = normalize(record.key);
      const source = reference.sources[key];
      assert(source, context + ' unknown expected record ' + key);
      assert.equal(record.date, source.date, context + ' source date ' + key);
      assert.equal(record.inferred, source.inferred, context + ' date attribution ' + key);
      const member = key.match(/\/member-(\d+)\.(?:csv|log|tlm)$/);
      assert.equal(record.memberOrdinal, member ? Number(member[1]) : null, context + ' ZIP ordinal ' + key);
    }
    return { id: site.id, name: site.name, notes: site.notes, center: site.center, origin: site.origin,
      records: site.records.map(({ id, key, model, date, inferred, sourceName, memberOrdinal }) =>
        ({ id, key, model, date, inferred, sourceName, memberOrdinal })) };
  });
}

function numberedCells(result, center) {
  const [latitude, longitude] = center;
  const { cell_size_m: edge } = result;
  const metersPerDegree = 6371008.8 * Math.PI / 180;
  return result.cells.map((cell) => {
    const east = ((cell.longitude - longitude + 540) % 360 - 180) * Math.cos(latitude * Math.PI / 180) * metersPerDegree;
    const north = (cell.latitude - latitude) * metersPerDegree;
    return [Math.round(east / edge), Math.round(north / edge), cell.value, cell.sample_count, cell.flight_count];
  }).sort(([leftX, leftY], [rightX, rightY]) => leftX - rightX || leftY - rightY);
}

const weighted = { dateFrom: '2026-01-01', dateTo: '2026-01-01', channel: metric, edge: 5 };
const altitudes = { ...weighted, dateFrom: '2026-02-01', dateTo: '2026-02-02' };
const ratio = { ...weighted, reference: referenceChannel, mode: 'ratio' };
export const combinedCases = {
  weighted5: weighted,
  weighted2: { ...weighted, edge: 2 },
  altitude5: altitudes,
  altitude2: { ...altitudes, edge: 2 },
  ratio5: ratio,
  ratioClamped5: { ...ratio, bounds: [25, 40] },
  difference5: { ...ratio, mode: 'difference' },
  recordedFeet2: { ...weighted, channel: 'GPS alt(ft)', edge: 2 },
};

export async function readCombined(invoke, snapshot, site, reference) {
  const checks = {};
  const args = { revision: snapshot.revision, siteId: site.id };
  for (const [name, query] of Object.entries(combinedCases)) {
    const expected = reference.combined[name];
    const result = await invoke('site_combined', { ...args, query });
    const ground = {
      cells: numberedCells(result, site.center),
      labels: Object.fromEntries(Object.keys(expected.ground.labels).map((key) => [key, result[key]])),
      counts: Object.fromEntries(Object.keys(expected.ground.counts).map((key) => [key, result[key]])),
    };
    assertObservations(ground, expected.ground, 'Combined ' + name + ' ground');
    checks[name] = { ground };
    for (const heightSource of ['gps', 'altitude']) {
      const result = await invoke('site_combined', { ...args, query: { ...query, heightSource } });
      const volume = { cubes: result.cubes, origin: result.origin, coverage: result.coverage };
      assertObservations(volume, expected[heightSource], 'Combined ' + name + ' ' + heightSource);
      checks[name][heightSource] = volume;
    }
  }
  // Sloppy generated cells for this percentage input. Rusty now rejects it in both dimensions.
  for (const heightSource of [undefined, 'gps']) {
    await assert.rejects(() => invoke('site_combined', {
      ...args, query: { ...ratio, mode: 'db_power', heightSource },
    }), /source channel measured in dB or dBm/);
  }
  checks.incompatiblePowerCorrection = {
    referenceCells: reference.combined.power5.ground.cells.length, rejected: ['2d', '3d'],
  };
  return checks;
}

function compareByRecording(actual, expected, content, description) {
  const sorted = (rows) => rows.map(content).sort((left, right) => {
    const key = (row) => JSON.stringify([row.date, row.model, row.cubes, row.grids]);
    return key(left).localeCompare(key(right));
  });
  assertObservations(sorted(actual), sorted(expected), description);
}

export async function readHistory(invoke, snapshot, site, reference) {
  const args = { revision: snapshot.revision, siteId: site.id };
  const history = await invoke('site_history', args);
  const content = ({ date, model, inferred, dateSource, grids }) => ({ date, model, inferred, dateSource, grids });
  compareByRecording(history.logs, reference.history.logs, content, 'History source dates and ground grids');
  assertObservations(history.counts, reference.history.counts, 'History build counts');
  assertObservations(history.siteBounds, reference.history.siteBounds, 'History bounds');
  const ids = history.logs.map(({ id }) => id);
  const volumes = {};
  for (const edge of [2, 5]) {
    for (const heightSource of ['gps', 'altitude']) {
      const actual = await invoke('site_volume', { ...args, ids, channel: metric, edge, heightSource });
      const expected = reference.historyVolumes[edge + '-' + heightSource];
      const content = ({ date, model, inferred, dateSource, cubes, coverage }) =>
        ({ date, model, inferred, dateSource, cubes, coverage });
      compareByRecording(actual.logs, expected.logs, content, 'History volume ' + heightSource + '/' + edge);
      assertObservations(actual.counts, expected.counts, 'History volume counts');
      volumes[edge + '-' + heightSource] = actual;
    }
  }
  return { history, volumes };
}

export function measureAggregate(invokeTimed, snapshot, site, heightSource) {
  const query = { ...weighted, dateFrom: '2025-05-12', dateTo: '2026-10-01' };
  if (heightSource) query.heightSource = heightSource;
  return invokeTimed('site_combined', { revision: snapshot.revision, siteId: site.id, query });
}
