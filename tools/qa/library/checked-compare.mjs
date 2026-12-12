import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const first = 'Flight-A.csv';
const primary = 'Flight-B.csv';
const last = 'Flight-C.csv';
const invalid = 'Broken.csv';
const menuItems = '[data-library-menu]:popover-open [role="menuitem"]';

async function fixture(root) {
  const directory = join(root, 'Trainer');
  await mkdir(directory, { recursive: true });
  // No two clocks overlap. At 1 s the 500 ms primary is on row 2,
  // the 750 ms log is nearest row 1 and the 1 s log is exactly on row 1.
  for (const [name, day, period, base] of [[first, 1, 1000, 10], [primary, 2, 500, 20], [last, 3, 750, 30]]) {
    const rows = ['Date,Time,RxBatt(V)'];
    for (let i = 0; i * period <= 3000; i++) {
      const time = new Date(Date.UTC(2026, 6, day, 9, 0, 0, i * period)).toISOString();
      rows.push([time.slice(0, 10), time.slice(11, 23), base + i].join(','));
    }
    await writeFile(join(directory, name), rows.join('\n'));
  }
  await writeFile(join(directory, invalid), 'Label,Note\nBench,Text only\n');
}

export async function checkedComparisonChecks(session, inputs, evidence) {
  const { dom, button, click, pick, screenshot } = session;
  const root = join(inputs, 'Checked comparisons');
  const result = evidence.checks.checkedComparison = {};
  const row = name => `[data-library-file]:has([aria-label="Select ${name}"])`;
  const check = name => click(row(name) + ' [data-library-select]');
  const compare = name => click(row(name) + ' [data-library-compare]');
  const search = term => dom(term => {
    const field = document.querySelector('[data-library-search]');
    field.value = term;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }, term);
  const checked = () => dom(() => [...document.querySelectorAll('[data-library-select]:checked')]
    .map(box => box.closest('tr').querySelector('[data-library-filename]').textContent).sort());

  async function expectComparison(file, others) {
    const actual = await waitFor(() => dom(() => {
      const status = document.querySelector('[data-compare-status]').textContent;
      if (document.querySelector('[data-telemetry]').hidden || document.querySelector('[data-tracks]').inert ||
        !document.querySelector('[data-compare-toggle]').checked || !status.includes('Dashed')) return null;
      return {
        primary: document.querySelector('[data-file-title]').textContent,
        comparisons: [...document.querySelectorAll('[data-compare-file] [data-compare-name]')].map(el => el.textContent),
        alignment: document.querySelector('[data-compare-alignment]').value,
      };
    }), 'checked comparison opens in Telemetry');
    assert.deepEqual(actual, { primary: file, comparisons: others, alignment: 'relative' });
    return actual;
  }

  async function inspect(index) {
    await dom(index => {
      const chart = document.querySelector('[data-tracks]');
      for (let i = 0; i <= index; i++) chart.dispatchEvent(new KeyboardEvent('keydown', { key: i ? 'ArrowRight' : 'Home' }));
    }, index);
    return waitFor(() => dom(index => {
      if (document.querySelector('[data-inspector-row]').textContent !== 'Source row ' + index) return null;
      const channel = [...document.querySelectorAll('[data-inspector-values] .sample-value')]
        .find(cell => cell.querySelector('dt').textContent.trim() === 'RxBatt');
      if (!channel) return null;
      const number = cell => parseFloat(cell.textContent.replace('−', '-'));
      return {
        primary: number(channel.querySelector('dd')),
        comparisons: [...channel.querySelectorAll('.compare-readings[data-compare-index]')].map(cell =>
          [number(cell.querySelector('[data-compare-reading]')), number(cell.querySelector('[data-compare-delta]'))]),
      };
    }, index), 'paired values at row ' + index);
  }

  await fixture(root);
  await button('Library');
  await pick('Open library', root);
  await waitFor(() => dom(path => document.querySelector('[data-library-path]').textContent === path &&
    document.querySelector('[data-library-analysis]').hidden, root), 'checked fixture analyzed');
  await search('Trainer');
  for (const name of [last, invalid, first, primary]) await check(name);
  await search('Flight-');
  assert.deepEqual(await checked(), [first, primary, last], 'filter hides a checked unreadable file');
  const opening = await dom(selector => {
    document.querySelector(selector + ' [data-library-compare]').click();
    return ['pick', 'refresh'].map(field => document.querySelector('[data-library-' + field + ']').disabled);
  }, row(primary));
  assert.deepEqual(opening, [true, true], 'a pending comparison cannot be replaced by a library scan');
  result.opened = await expectComparison(primary, [last, first]);
  result.atOneSecond = await inspect(2);
  assert.deepEqual(result.atOneSecond, { primary: 22, comparisons: [[31, -9], [11, 11]] });
  await screenshot('checked-comparison');

  // Make the unreadable file visible again. The previous *data* must still
  // work after failure, so move the cursor and check another pair of deltas.
  await button('Library');
  await search('Trainer');
  assert.deepEqual(await checked(), [invalid, first, primary, last]);
  await compare(first);
  await waitFor(() => dom(name => location.hash === '#library' &&
    document.querySelector('[data-error]').innerText.includes(name), invalid), 'failed comparison names the bad file');
  await button('Dismiss error');
  await button('Telemetry');
  await expectComparison(primary, [last, first]);
  result.afterFailure = await inspect(3);
  assert.deepEqual(result.afterFailure, { primary: 23, comparisons: [[32, -9], [11, 12]] });

  await button('Library');
  const refresh = async count => {
    await click('[data-library-refresh]');
    await waitFor(() => dom(expected => document.querySelectorAll('[data-library-file]').length === expected &&
      document.querySelector('[data-library-analysis]').hidden && !document.querySelector('[data-library-refresh]').disabled,
    count), 'refreshed comparison files');
  };
  const path = join(root, 'Trainer', invalid);
  await rename(path, path + '.off');
  await refresh(3);
  await rename(path + '.off', path);
  await refresh(4);
  assert.deepEqual(await checked(), [first, primary, last], 'a returning file does not inherit stale selection');
  await click('[data-library-batch]');
  await button('Compare selected logs', menuItems);
  result.batch = await expectComparison(last, [first, primary]);
  await button('Library');
  await button('List');
  const point = await dom(selector => {
    const target = document.querySelector(selector + ' [data-library-filename]');
    target.scrollIntoView({ block: 'nearest' });
    const rect = target.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, row(primary));
  await session.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  for (const clickCount of [1, 2]) {
    await session.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount });
    await session.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount });
  }
  result.solo = await waitFor(() => dom(name => {
    if (document.querySelector('[data-telemetry]').hidden || document.querySelector('[data-tracks]').inert ||
      document.querySelector('[data-file-title]').textContent !== name || document.querySelector('[data-next]').disabled) return null;
    const toggle = document.querySelector('[data-compare-toggle]');
    return { enabled: !toggle.disabled, active: toggle.checked, otherFiles: document.querySelectorAll('[data-compare-name]').length,
      range: document.querySelector('[data-range]').textContent };
  }, primary), 'double-click opens the entire log by itself');
  assert.deepEqual(result.solo, { enabled: false, active: false, otherFiles: 0, range: '00:00 – 00:03 elapsed' });
  await button('Library');
  assert.deepEqual(await checked(), [first, primary, last], 'opening a log alone preserves the checked set');
  await click('[data-library-batch]');
  await button('Archive 3 recordings', menuItems);
  await waitFor(() => dom(() => document.querySelectorAll('[data-library-file]').length === 1 &&
    document.querySelector('[data-library-progress]').hidden), 'archive checked logs');
  await button('Archive', '[data-library-view]');
  for (const name of [primary, last, first]) await check(name);
  await compare(first);
  result.archived = await expectComparison(first, [primary, last]);
  assert.deepEqual(await inspect(1), { primary: 11, comparisons: [[22, -11], [31, -20]] });
}
