import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { waitFor } from '../shared/packaged-session.mjs';

const rootOf = inputs => join(inputs, 'Catalog Library');
const database = () => join(process.env.APPDATA, 'io.github.doppleganger53.rustylogexplorer.portable', 'rusty-state.sqlite3');
const menuItems = '[data-library-menu]:popover-open [role="menuitem"]';
const fileRow = name => '[data-library-file]:has([aria-label="Select ' + name + '"])';

function recording(day, twoFlights = false, low = '4.82') {
  const rows = ['Date,Time,Rudder,Elevator,Aileron,Throttle,Rx VFR(%),RxBatt(V),GPS speed(mph),GPS Lat,GPS Lon'];
  for (let i = 0; i <= (twoFlights ? 660 : 270); i++) {
    const active = (i >= 60 && i <= 220) || (i >= 360 && i <= 520);
    const axis = active ? i % 20 * 50 - 500 : 0;
    const stamp = new Date(Date.UTC(2026, 6, day, 9, 0, i)).toISOString();
    rows.push([stamp.slice(0, 10), stamp.slice(11, 19), axis, axis, axis, active ? 200 : -1024,
      active ? 80 + i % 21 : 4, i === 108 ? low : 5.1, active ? 35 : 0, 0.125, -140.25].join(','));
  }
  return rows.join('\n');
}

async function write(root, relative, text) {
  const path = join(root, relative);
  const old = await stat(path).catch(() => null);
  await writeFile(path, text);
  // Force a different timestamp even on filesystems with coarse resolution.
  if (old) await utimes(path, old.atime, new Date(old.mtimeMs + 5000));
}

async function catalog(root) {
  const key = (await realpath(root)).toLowerCase();
  const db = new DatabaseSync(database(), { readOnly: true, timeout: 5000 });
  try {
    const rows = db.prepare('SELECT relative, summary FROM library_catalog WHERE library = ?').all(key);
    const parsed = Object.fromEntries(rows.map(row => [row.relative.replaceAll('\\', '/'), JSON.parse(row.summary)]));
    const sites = Object.fromEntries(db.prepare('SELECT source_key, fingerprint FROM site_sources WHERE library_root = ?')
      .all(key).map(row => [row.source_key, row.fingerprint]));
    return { parsed, sites };
  } finally {
    db.close();
  }
}

async function publishedSources({ dom }, root) {
  const index = await dom(async path => {
    const result = await window.__TAURI_INTERNALS__.invoke('site_index', { path, retryErrors: true });
    return { scanned: result.scanned, keys: result.sites.flatMap(site => site.records.map(record => record.key)).sort() };
  }, root);
  assert.equal(index.scanned, 0, 'repeat site refresh skips cached and archived data');
  return index.keys;
}

async function settled({ dom }, root) {
  return waitFor(() => dom(path => {
    const label = document.querySelector('[data-library-analysis]');
    if (document.querySelector('[data-library-path]').textContent !== path ||
      !document.querySelector('[data-library-progress]').hidden || !label.hidden ||
      document.querySelector('[data-library-refresh]').disabled ||
      document.querySelector('[data-site-refresh]')?.textContent !== 'Refresh site index') return null;
    return { inspected: Number(label.dataset.inspected), cached: Number(label.dataset.cached),
      archived: Number(label.dataset.archived), site: document.querySelector('[data-site-scan]').textContent };
  }, root), 'Library metadata and Site Maps index ready', 30);
}

async function verifyBooks(session, root) {
  const { dom, click, button, pick, screenshot } = session;
  const output = join(root, 'Books');
  await mkdir(output);
  const book = (model, day) => [
    '# ' + model + ' Flight Log', '', 'Keep this introduction.', '',
    '| Flight number | Date/time | Flight duration | Maximum OldTemp(°C) | Notes |',
    '|---:|---|---:|---:|---|',
    '| 1 | 2026-07-' + day + ' 09:01:00 | 00:02:40 | 73 | Pilot history \\| keep |',
    '', 'Keep this footer.', '',
  ].join('\r\n');
  const mixed = join(output, 'Glider-flight-log.md');
  const whole = join(output, 'Racer-flight-log.md');
  await writeFile(mixed, book('Glider', 19));
  await writeFile(whole, book('Racer', 18));
  await button('Flight Logs');
  const ready = () => waitFor(() => dom(() => !document.querySelector('[data-log-workspace]').disabled), 'idle Flight Logs');
  await ready();
  await click('[data-history-manage]');
  await pick('Choose output folder…', output);
  await waitFor(() => dom(path => document.querySelector('[data-log-output-path]').textContent === path, output), 'test books loaded');
  await ready();
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-log-aircraft] label')]
    .map(label => label.textContent.trim()).sort()), ['Glider', 'Trainer'], 'fully archived aircraft excluded from review');
  await click('[data-select-all]');
  for (const [selector, heading] of [['[data-review-flights]', 'Flight review'], ['[data-review-rebuild]', 'Rebuild review']]) {
    await click(selector);
    await ready();
    assert.equal(await dom(() => document.querySelector('[data-review-heading]').textContent), heading);
    const files = await dom(() => [...document.querySelectorAll('[data-source-reports] > li')]
      .map(row => row.textContent.split(' · ')[0]).sort());
    assert.deepEqual(files, ['active.csv', 'added.csv'], 'only active sources were read in ' + heading);
    assert.equal(await readFile(mixed, 'utf8'), book('Glider', 19));
  }
  await click('[data-approve-rebuild]');
  await screenshot('catalog-review-rebuild');
  await click('[data-logbook-dialog-confirm]');
  await ready();
  const text = await readFile(mixed, 'utf8');
  assert.match(text, /2026-07-21 09:01:00/, 'the first active flight was rebuilt');
  assert.match(text, /2026-07-21 09:06:00/, 'the second active flight was rebuilt');
  assert(text.includes('Keep this introduction.') && text.includes('Keep this footer.'));
  const lines = text.split(/\r?\n/);
  const header = lines.find(line => line.includes('Flight number')).split('|').map(value => value.trim());
  const archived = lines.find(line => line.includes('2026-07-19 09:01:00'));
  assert(archived.includes('00:02:40') && archived.includes('Pilot history \\| keep'));
  assert.equal(archived.split('|')[header.indexOf('Maximum OldTemp(°C)')].trim(), '73');
  assert.equal(await readFile(whole, 'utf8'), book('Racer', 18), 'fully archived book is byte-identical');
  await button('Library');
  return { activeFlights: 2, retainedMetric: '73', retainedPilotNote: true, archivedBookUnchanged: true };
}

export async function catalogChecks(session, inputs, evidence) {
  const { button, click, dom, pick } = session;
  const root = rootOf(inputs);
  const result = evidence.checks.catalog = {};
  const refresh = async () => {
    await click('[data-library-refresh]');
    return settled(session, root);
  };
  const rowAction = async (selector, name) => {
    await click(selector + ' [data-library-more]');
    await button(name, menuItems);
    return settled(session, root);
  };
  const aircraft = '[data-library-model="Racer"]';
  for (const model of ['Glider', 'Racer', 'Trainer']) await mkdir(join(root, model), { recursive: true });
  await write(root, 'Glider/active.csv', recording(20, true));
  await write(root, 'Glider/parked.csv', recording(19));
  await write(root, 'Racer/one.csv', recording(18));
  await write(root, 'Racer/two.csv', recording(17));
  await write(root, 'Trainer/removed.csv', recording(16));
  await button('Site maps');
  await waitFor(() => dom(() => !!document.querySelector('[data-site-scan]')), 'mount site scan readout');
  await button('Library');
  await pick('Open library', root);
  result.cold = await settled(session, root);
  assert.equal(result.cold.inspected, 5);
  const original = await catalog(root);
  assert.equal((await publishedSources(session, root)).length, 5);
  assert.deepEqual(original.parsed['glider/active.csv'].flights.map(f =>
    [f.startSourceRow, f.endSourceRow, f.durationSeconds]), [[60, 220, 160], [360, 520, 160]]);
  result.warm = await refresh();
  assert.equal(result.warm.cached, 5);
  assert.equal(result.warm.inspected, 0);
  const active = join(root, 'Glider', 'active.csv');
  const before = await stat(active);
  await utimes(active, before.atime, new Date(before.mtimeMs + 5000));
  result.touched = await refresh();
  assert.equal(result.touched.inspected, 1, 'only the active log with a changed timestamp was inspected');
  await write(root, 'Glider/active.csv', recording(21, true));
  assert.equal((await stat(active)).size, before.size);
  await rename(join(root, 'Trainer/removed.csv'), join(root, 'Trainer/removed.off'));
  await write(root, 'Trainer/added.csv', recording(15));
  result.changed = await refresh();
  assert.equal(result.changed.inspected, 2);
  const current = await catalog(root);
  assert.equal(current.parsed['glider/active.csv'].recordedDate, '2026-07-21');
  assert(!('trainer/removed.csv' in current.parsed));

  await button('List');
  await rowAction(fileRow('parked.csv'), 'Archive recording');
  await button('Grouped');
  await rowAction(aircraft, 'Archive aircraft');
  await write(root, 'Glider/parked.csv', recording(23, false, '4.15'));
  await write(root, 'Racer/one.csv', recording(26));
  await write(root, 'Racer/new.csv', recording(25));
  result.archived = await refresh();
  assert.equal(result.archived.inspected, 0);
  assert.equal(result.archived.archived, 3, 'whole-aircraft archive keeps the known inventory');
  assert.match(result.archived.site, /\b0 scanned · 2 cached\b/);
  const frozen = await catalog(root);
  assert.deepEqual(await publishedSources(session, root), ['glider/active.csv', 'trainer/added.csv']);
  for (const name of ['glider/parked.csv', 'racer/one.csv']) {
    assert(frozen.sites[name] && frozen.sites[name] === original.sites[name], 'archived site cache stays frozen');
  }
  assert.deepEqual(frozen.parsed['glider/parked.csv'], original.parsed['glider/parked.csv']);
  assert.deepEqual(frozen.parsed['racer/one.csv'], original.parsed['racer/one.csv']);
  assert(!('racer/new.csv' in frozen.parsed));
  result.rebuild = await verifyBooks(session, root);
  await button('Archive', '[data-library-view]');
  await button('List');
  await click(fileRow('parked.csv') + ' [data-library-filename]');
  await waitFor(() => dom(() => document.querySelector('[data-preview-metrics] [data-metric="min:RxBatt(V)"] [data-value]')
    ?.textContent === '4.15 V'), 'explicit archive preview reads current values');
  assert.deepEqual((await catalog(root)).parsed['glider/parked.csv'], frozen.parsed['glider/parked.csv'],
    'explicit preview leaves the known archived flight intervals frozen');
  result.restoredFile = await rowAction(fileRow('parked.csv'), 'Restore recording');
  assert.equal(result.restoredFile.inspected, 1, 'the individually restored log refetches changed data');
  assert.equal((await catalog(root)).parsed['glider/parked.csv'].recordedDate, '2026-07-23');
  await button('Grouped');
  result.restored = await rowAction(aircraft, 'Restore aircraft');
  assert.equal(result.restored.archived, 0);
  assert.equal(result.restored.inspected, 2, 'changed and new aircraft logs are read on restore');
  const restored = await catalog(root);
  assert.equal((await publishedSources(session, root)).length, 6);
  assert.equal(restored.parsed['racer/one.csv'].recordedDate, '2026-07-26');
  assert.equal(restored.parsed['racer/new.csv'].recordedDate, '2026-07-25');
}

export async function catalogRestartChecks(session, inputs, evidence) {
  const root = rootOf(inputs);
  await session.button('Site maps');
  await waitFor(() => session.dom(() => !!document.querySelector('[data-site-scan]')), 'mount site readout after restart');
  await session.button('Library');
  await session.pick('Open library', root);
  const scan = evidence.checks.catalog.restart = await settled(session, root);
  assert.equal(scan.cached, 6);
  assert.equal(scan.inspected, 0);
  assert.match(scan.site, /\b0 scanned · 6 cached\b/);

  // No Refresh button or site-index invocation. The open list and the
  // persisted catalog must follow both arrival and in-place replacement.
  await session.button('List');
  const arrival = 'Trainer/arrival.csv';
  await write(root, arrival, recording(27, true));
  await waitFor(() => session.dom(selector => document.querySelector(selector)?.getClientRects().length,
    fileRow('arrival.csv')), 'new recording appears in the open Library list', 30);
  const added = await settled(session, root);
  const previous = (await catalog(root)).parsed[arrival.toLowerCase()];
  assert.equal(previous.flights.length, 2);
  await write(root, arrival, recording(28, true));
  const replaced = await waitFor(async () => {
    const current = (await catalog(root)).parsed[arrival.toLowerCase()];
    return current?.recordedDate === '2026-07-28' && current;
  }, 'replacement with the same name and size reanalyzed automatically', 30);
  assert.equal(replaced.flights.length, 2);
  evidence.checks.catalog.passive = { added, before: previous.recordedDate, after: replaced.recordedDate };
}
