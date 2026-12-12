import assert from 'node:assert/strict';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const fixture = {
  pinned: ['Falcon/bench/pinned.csv', '01'],
  flight: ['Falcon/pass.csv', '02', true],
  solo: ['Kestrel/bench/solo.csv', '03'],
  first: ['Kestrel/bench/batch-a.csv', '04'],
  second: ['Kestrel/batch-b.csv', '05'],
  active: ['Kestrel/active.csv', '06'],
};
const { pinned, flight, solo, first, second, active } = fixture;
const moveAction = 'Move to non-flight telemetry…';
const moveDialog = '[data-library-move-dialog]';
const menuItems = '[data-library-menu]:popover-open [role="menuitem"]';
const archiveDirectory = 'non-flight telemetry';
const name = ([path]) => basename(path);
const libraryPath = (inputs) => join(inputs, 'Archive Library');

// Match the detector inputs in library/state/tests.rs with a different recording date for each file.
function recording([, day, flight]) {
  const rows = ['Timestamp;Rudder;Elevator;Aileron;Throttle;Rx VFR(%);GPS speed(mph);GPS alt(m)'];
  for (let second = 0; second < 240; second++) {
    const airborne = flight && second >= 30 && second <= 170;
    const position = second % 20;
    const axis = airborne ? position * 50 - 500 : 0;
    const minute = String(Math.floor(second / 60)).padStart(2, '0');
    const seconds = String(second % 60).padStart(2, '0');
    rows.push([`2026-08-${day}T13:${minute}:${seconds}`, axis, axis, axis, airborne ? 200 : -1024,
      airborne ? 80 + position : 98, airborne ? 30 : 0, airborne ? 10 + position * 2 : 0].join(';'));
  }
  return rows.join('\n') + '\n';
}

function files(library) {
  const source = ([relative]) => join(library, relative);
  const destination = ([relative]) => join(library, archiveDirectory, relative);
  const expectSource = async (file) => assert.equal(await readFile(source(file), 'utf8'), recording(file));
  async function expectMoved(file) {
    await assert.rejects(readFile(source(file)), { code: 'ENOENT' });
    assert.equal(await readFile(destination(file), 'utf8'), recording(file));
  }
  async function expectRestored(file) {
    await expectSource(file);
    await assert.rejects(readFile(destination(file)), { code: 'ENOENT' });
  }
  return { source, destination, expectSource, expectMoved, expectRestored };
}

function libraryUi({ button, click, dom }) {
  const layout = (value) => click(`[data-library-layout="${value}"]`);
  const view = (value) => click(`[data-library-view="${value}"]`);
  const group = (aircraft) => `[data-library-model="${aircraft}"]`;
  const input = (file) => `[aria-label="Select ${name(file)}"]`;
  const row = (file) => `[data-library-file]:has(${input(file)})`;
  const action = (label) => button(label, menuItems);

  async function expectRows(...expected) {
    const names = expected.map(name).sort();
    return waitFor(() => dom((names) => {
      const rows = [...document.querySelectorAll('[data-library-filename]')]
        .map((element) => element.textContent.trim()).sort();
      return rows.length === names.length && rows.every((entry, index) => entry === names[index]) && rows;
    }, names), `library rows ${names.join(', ') || '(empty)'}`);
  }

  async function expectType(file, ...labels) {
    return waitFor(() => dom((selector, labels) => {
      const label = document.querySelector(selector)?.cells[2]?.textContent;
      return labels.includes(label) && label;
    }, row(file), labels), `${name(file)} classification (${labels.join(' or ')})`);
  }

  async function expectBranch(file, label) {
    await waitFor(() => dom((selector, label) => {
      let previous = document.querySelector(selector)?.previousElementSibling;
      while (previous?.matches('[data-library-file], .library-day-row')) previous = previous.previousElementSibling;
      return previous?.querySelector('[data-library-branch]')?.textContent.trim() === label;
    }, row(file), label), `${name(file)} under ${label}`);
  }

  async function context(selector) {
    await waitFor(() => dom((selector) => {
      const element = document.querySelector(selector);
      if (!element?.getClientRects().length) return false;
      const { x, y } = element.getBoundingClientRect();
      element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
        button: 2, clientX: x + 8, clientY: y + 8 }));
      return document.querySelector('[data-library-menu]:popover-open') !== null;
    }, selector), `context menu for ${selector}`);
  }

  async function closeMenu() {
    await dom(() => document.querySelector('[data-library-menu]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  }

  async function assertMoveUnavailable(file) {
    await context(row(file));
    const move = await dom((selector, label) => {
      const item = [...document.querySelectorAll(selector)].find((element) => element.textContent.trim() === label);
      return item ? { disabled: item.disabled, title: item.title } : null;
    }, menuItems, moveAction);
    assert(move === null || move.disabled, `${name(file)} cannot be moved from this selection`);
    await closeMenu();
    return move === null ? 'hidden' : move;
  }

  async function search(value) {
    await dom((value) => {
      const search = document.querySelector('[data-library-search]');
      search.value = value;
      search.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
  }

  async function select(...files) {
    if (await dom(() => document.querySelector('[data-library-selection]').getAttribute('aria-pressed') === 'false')) {
      await click('[data-library-selection]');
    }
    for (const file of files) {
      await waitFor(() => dom((selector) => {
        const element = document.querySelector(selector);
        if (!element?.getClientRects().length) return false;
        if (!element.checked) element.click();
        return element.checked;
      }, input(file)), `checked selection for ${name(file)}`);
    }
    await selectionCount(files.length);
  }

  async function selectionCount(count) {
    await waitFor(() => dom((expected) => {
      const batch = document.querySelector('[data-library-batch]');
      return !batch.hidden && batch.textContent.trim() === expected;
    }, `${count} selected · Actions`), `${count} selected recordings`);
  }

  async function plan(...expected) {
    await action(moveAction);
    const proposals = await waitFor(() => dom(() => {
      const dialog = document.querySelector('[data-library-move-dialog]');
      if (!dialog.open) return null;
      const paths = [...dialog.querySelectorAll('[data-move-proposed] li')].map((entry) =>
        [entry.querySelector('span').textContent, entry.querySelector('strong').textContent]
          .map((path) => path.replaceAll('\\', '/')));
      const skipped = [...dialog.querySelectorAll('[data-move-exclusions] li')].map((entry) => entry.textContent);
      return { paths, skipped };
    }), 'move confirmation and proposed paths');
    assert.deepEqual(proposals.paths.sort(), expected.map(([relative]) =>
      [relative, `→ ${archiveDirectory}/${relative}`]).sort());
    return proposals;
  }

  async function result(pattern) {
    return waitFor(() => dom((pattern) => {
      const host = document.querySelector('[data-library-result]');
      const summary = host.querySelector('[data-library-result-text]').textContent;
      if (host.hidden || !document.querySelector('[data-library-progress]').hidden || !new RegExp(pattern).test(summary)) return null;
      const details = [...host.querySelectorAll('li')].map((entry) => entry.textContent);
      return { summary, details };
    }, pattern.source), `library operation result ${pattern}`);
  }

  async function expectMovedRow(file) {
    return waitFor(() => dom((selector, suffix) => {
      const row = document.querySelector(selector);
      const path = row?.querySelector('[data-library-preview-file]').title.replaceAll('\\', '/');
      return path?.endsWith(suffix) && row.querySelector('.library-file-note')?.textContent.includes('Moved');
    }, row(file), `/${archiveDirectory}/${file[0]}`), `${name(file)} shown at its archived path`);
  }

  return { layout, view, group, row, action, expectRows, expectType, expectBranch,
    context, assertMoveUnavailable, search, select, selectionCount, plan, result, expectMovedRow };
}

export async function archiveChecks(session, inputs, evidence) {
  const library = libraryPath(inputs);
  const disk = files(library);
  await Promise.all(Object.values(fixture).map(async (file) => {
    await mkdir(dirname(disk.source(file)), { recursive: true });
    await writeFile(disk.source(file), recording(file), { flag: 'wx' });
  }));
  const { button, click, dom, pick } = session;
  const ui = libraryUi(session);
  const checks = evidence.checks.archive = {};
  await button('Library');
  await pick('Open library', library);
  await waitFor(() => dom(() => document.querySelector('[data-library-analysis]').hidden), 'archive metadata');
  await click(`${ui.group('Falcon')} [data-library-model-toggle]`);
  await button('Non-flights', '[data-library-branch]');
  await ui.expectBranch(pinned, 'Non-flights');
  await ui.expectBranch(flight, 'Flights');

  await ui.context(ui.row(pinned));
  await ui.action('Mark as flight');
  await waitFor(() => dom(() => [...document.querySelectorAll('[data-library-day]')].some(button =>
    button.textContent.trim() === '2026-08-01' && button.getAttribute('aria-expanded') === 'false')), 'older flight day');
  await button('2026-08-01', '[data-library-day]');
  await ui.expectBranch(pinned, 'Flights');
  await click(`${ui.row(pinned)} [data-library-filename]`);
  await waitFor(() => dom(() => document.querySelector('[data-preview-none]').getClientRects().length &&
    document.querySelector('[data-preview-heading]').textContent === 'Recording preview'), 'manual grouping cannot invent a flight');
  await ui.context(ui.row(pinned));
  await ui.action('Archive recording');
  await ui.expectRows(flight);
  await ui.context(ui.group('Falcon'));
  await ui.action('Archive aircraft');
  await ui.expectRows();
  await ui.view('archive');
  await ui.context(ui.group('Falcon'));
  await ui.action('Restore aircraft');
  await ui.layout('list');
  checks.individualMembership = await ui.expectRows(pinned);
  await ui.expectType(pinned, 'Flight (manual)');
  await disk.expectSource(pinned);
  await disk.expectSource(flight);

  await ui.view('active');
  await ui.expectRows(flight, solo, first, second, active);
  await ui.expectType(active, 'Non-flight');
  checks.activeMoveAction = await ui.assertMoveUnavailable(active);
  await ui.select(first, second, active);
  await ui.search('batch-');
  await ui.selectionCount(2);
  await click('[data-library-batch]');
  await ui.action('Archive 2 recordings');
  await ui.expectRows();
  await ui.search('');
  checks.filteredBatchLeavesActive = await ui.expectRows(flight, solo, active);
  await ui.context(ui.row(solo));
  await ui.action('Archive recording');
  await ui.expectRows(flight, active);

  await ui.layout('grouped');
  await ui.context(ui.group('Falcon'));
  await ui.action('Archive aircraft');
  await ui.view('archive');
  await ui.layout('list');
  await ui.expectRows(pinned, flight, solo, first, second);
  await ui.expectType(flight, 'Flight', 'Tentative flight');
  checks.archivedFlightMoveAction = await ui.assertMoveUnavailable(flight);
  await ui.context(ui.row(flight));
  await ui.action('Mark as non-flight');
  await ui.expectType(flight, 'Non-flight (manual)');
  checks.manualNonFlightMoveAction = await ui.assertMoveUnavailable(flight);

  await ui.context(ui.row(solo));
  checks.singleMovePlan = await ui.plan(solo);
  assert.deepEqual(checks.singleMovePlan.skipped, []);
  await button('Cancel', `${moveDialog}[open] button`);
  await disk.expectRestored(solo);
  await ui.context(ui.row(solo));
  await ui.plan(solo);
  await button('Move recordings', `${moveDialog}[open] button`);
  checks.singleMove = await ui.result(/1 moved/);
  await disk.expectMoved(solo);

  await ui.view('active');
  await ui.view('archive');
  await ui.select(first, second);
  await ui.context(ui.row(first));
  await ui.action('Mark as non-flight');
  await ui.expectType(first, 'Non-flight (manual)');
  await ui.expectType(second, 'Non-flight (manual)');
  await ui.view('active');
  await ui.view('archive');
  await ui.select(first, second, flight);
  await ui.context(ui.row(first));
  checks.batchMovePlan = await ui.plan(first, second);
  assert.equal(checks.batchMovePlan.skipped.length, 1);
  assert.match(checks.batchMovePlan.skipped[0], /pass\.csv .*ground evidence/i);
  await button('Move recordings', `${moveDialog}[open] button`);
  checks.batchMove = await ui.result(/2 moved/);
  assert.match(checks.batchMove.summary, /1 skipped/);
  assert.match(checks.batchMove.details.join('\n'), /pass\.csv .*ground evidence/i);
  await Promise.all([disk.expectMoved(first), disk.expectMoved(second), disk.expectSource(flight), disk.expectSource(active)]);

  await ui.view('active');
  await ui.view('archive');
  await ui.context(ui.row(flight));
  await ui.action('Use automatic detection');
  checks.resetFlightType = await ui.expectType(flight, 'Flight', 'Tentative flight');
  await click('[data-library-refresh]');
  await waitFor(() => dom(() => document.querySelector('[data-library-progress]').hidden), 'archive refresh complete');
  await ui.expectRows(pinned, flight, solo, first, second);
  for (const file of [solo, first, second]) await ui.expectMovedRow(file);
  await ui.expectType(pinned, 'Flight (manual)');
  await ui.expectType(first, 'Non-flight (manual)');
  await button('Open recording ' + name(solo), '[data-library-open]');
  await waitFor(() => dom((expected) => document.querySelector('[data-file-title]')?.innerText === expected &&
    document.querySelector('[data-file-title]').getClientRects().length > 0, name(solo)), 'moved recording open in Telemetry');
  await button('Library');
  await button(`Compare ${name(first)}`, '[data-library-compare]');
  checks.compared = await waitFor(() => dom((expected) => document.querySelector('[data-compare-file]')?.innerText === expected &&
    document.querySelector('[data-file-title]').getClientRects().length > 0 && expected, name(first)), 'compare archived recordings');
}

export async function archiveRestartChecks(session, inputs, evidence) {
  const disk = files(libraryPath(inputs));
  const { button, click, dom } = session;
  const ui = libraryUi(session);
  const checks = evidence.checks.archiveRestart = {};
  await button('Library');
  await ui.layout('list');
  checks.active = await ui.expectRows(active);
  await ui.view('archive');
  checks.archive = await ui.expectRows(pinned, flight, solo, first, second);
  for (const file of [solo, first, second]) {
    await ui.expectMovedRow(file);
    await disk.expectMoved(file);
  }
  checks.pinnedClassification = await ui.expectType(pinned, 'Flight (manual)');
  checks.movedClassification = await ui.expectType(first, 'Non-flight (manual)');

  await ui.layout('grouped');
  await ui.context(ui.group('Falcon'));
  await ui.action('Restore aircraft');
  await ui.layout('list');
  await ui.expectRows(pinned, solo, first, second);

  // A manual move back to the library must leave the archive path reusable.
  await rename(disk.destination(solo), disk.source(solo));
  await click('[data-library-refresh]');
  await ui.expectRows(pinned, first, second);
  await ui.view('active');
  await ui.expectRows(flight, solo, active);
  await ui.context(ui.row(solo));
  await ui.action('Archive recording');
  await ui.expectRows(flight, active);
  await ui.view('archive');
  await ui.expectType(solo, 'Non-flight');
  await ui.context(ui.row(solo));
  await ui.plan(solo);
  await button('Move recordings', `${moveDialog}[open] button`);
  checks.reusedPath = await ui.result(/1 moved/);
  await disk.expectMoved(solo);

  // Only the last selection can be restored. Keep the blocked one selected and previewed.
  const occupant = 'Synthetic file occupying the original location\n';
  await writeFile(disk.source(solo), occupant, { flag: 'wx' });
  await ui.select(solo, second);
  await click('[data-library-batch]');
  await ui.action('Restore 2 recordings');
  checks.restoreConflict = await ui.result(/1 failed/);
  assert.match(checks.restoreConflict.summary, /1 restored/);
  assert.match(checks.restoreConflict.details.join('\n'), /solo\.csv.*Destination already exists/i);
  await disk.expectRestored(second);
  await ui.selectionCount(1);
  checks.remainingPreview = await waitFor(() => dom(expected => {
    const preview = document.querySelector('[data-preview-name]');
    return preview.getClientRects().length && preview.textContent === expected &&
      document.querySelector('.is-previewing [data-library-filename]')?.textContent === expected && expected;
  }, name(solo)), 'preview of the remaining selection');
  assert.equal(await readFile(disk.source(solo), 'utf8'), occupant);
  assert.equal(await readFile(disk.destination(solo), 'utf8'), recording(solo));
  await ui.expectMovedRow(solo);
  await unlink(disk.source(solo));

  await ui.context(ui.row(solo));
  await ui.action('Restore recording');
  await ui.expectRows(pinned, first);
  await disk.expectRestored(solo);
  await ui.view('active');
  await ui.view('archive');
  await ui.select(pinned, first);
  await ui.context(ui.row(first));
  await ui.action('Restore 2 recordings');
  await ui.expectRows();
  await ui.view('active');
  checks.restoredActive = await ui.expectRows(pinned, flight, solo, first, second, active);
  await Promise.all([disk.expectSource(pinned), disk.expectRestored(first), disk.expectRestored(second)]);
  await ui.expectType(first, 'Non-flight (manual)');
  await ui.select(pinned, first, second);
  await ui.context(ui.row(first));
  await ui.action('Use automatic detection');
  checks.resetTypes = [];
  for (const file of [pinned, first, second]) checks.resetTypes.push(await ui.expectType(file, 'Non-flight'));
}
