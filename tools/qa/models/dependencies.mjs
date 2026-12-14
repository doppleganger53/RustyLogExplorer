import assert from 'node:assert/strict';
import { waitFor } from '../shared/packaged-session.mjs';

const timer = 'timers[0]';
const widget = 'screens[0].widgets[1]';
const sensor = 'telemetry.sensors[1]';
const start = '[data-dep-field="timers[0].start_condition"]';
const reset = '[data-dep-field="timers[0].reset_condition"]';
const expandTimer = '[data-dep-toggle="outgoing/timers[0]"]';

export async function checkDependencies(session, { click, fill, visible, choose }, branches) {
  const { dom, cdp, screenshot, select } = session;
  const results = {};
  const center = () => dom(() => document.querySelector('[data-dep-node][aria-current=true]')?.dataset.depNode);
  const resize = (width, height, deviceScaleFactor = 1) =>
    cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  async function key(key, code, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode });
  }

  async function checkLayout(name, minimumArrows, width, height, scale = 1) {
    const metrics = await waitFor(() => dom((width, height, scale, minimumArrows) => {
      const connectors = document.querySelectorAll('.dep-lines g').length;
      // WebView2 can report 1.0000000149 for an emulated scale of 1.
      if (innerWidth !== width || innerHeight !== height ||
          Math.fround(devicePixelRatio) !== scale || connectors < minimumArrows) return null;
      const clipping = [...document.querySelectorAll('.dep-label, .dep-link, .dep-tools, .dep-foot, .dep-card, [data-dep-inspect]')]
        .filter(item => item.clientWidth && (item.scrollWidth > item.clientWidth + 1 || item.scrollHeight > item.clientHeight + 1))
        .map(item => item.textContent);
      const controls = [...document.querySelectorAll('.dep-tools button, .dep-foot button, .dep-card button, .dep-link')]
        .filter(item => {
          const r = item.getBoundingClientRect();
          return r.width && (r.left < 0 || r.top < 0 || r.bottom > height || r.right > width);
        }).map(item => item.textContent);
      return { width, height, scale, devicePixelRatio, connectors, clipping, controls };
    }, width, height, scale, minimumArrows), 'dependency layout at ' + name);
    results[name] = metrics;
    assert.deepEqual(metrics.clipping, [], name + ' labels fit');
    assert.deepEqual(metrics.controls, [], name + ' controls reachable');
    await screenshot('model-dependencies-' + name);
  }

  await resize(1280, 720);
  await click('[data-model-tab=dependencies]');
  assert.equal(await center(), timer);
  await visible('[data-dep-node="screens[0].widgets[1]"]', 'Screen 1 · Widget 2');
  await visible('[data-dep-node="telemetry.sensors[1]"]', 'Sensor · Slot 1');
  await visible(start, 'Start condition');
  await checkLayout('720p', 2, 1280, 720);
  await key('/', 'Slash', 191);
  assert(await dom(() => document.activeElement.matches('[data-dep-search]')));
  await fill('[data-dep-search]', 'Repeated');
  assert.deepEqual(await dom(() => [...document.querySelectorAll('[data-dep-object]')].map(x => x.dataset.depObject)),
    ['telemetry.sensors[0]', sensor]);
  await click('[data-dep-object="telemetry.sensors[0]"]');
  assert.equal(await center(), 'telemetry.sensors[0]');
  assert.equal(await dom(() => document.querySelectorAll('.dep-empty').length), 2);
  await visible('.dep-empty', 'No decoded references');
  // An exact screen path must come before widgets that share its prefix.
  for (const [query, expected] of [
    ['screens[0]', 'screens[0]'],
    ['timers[0].start_condition', timer],
    ['Sensor · Slot 1', sensor],
    [widget, widget],
  ]) {
    await key('/', 'Slash', 191);
    await fill('[data-dep-search]', query);
    const first = await dom(() => document.querySelector('[data-dep-object]')?.dataset.depObject);
    assert.equal(first, expected, 'First match for ' + query);
    await key('Enter', 'Enter', 13);
    assert.equal(await center(), expected, 'Enter centers the first match for ' + query);
  }
  assert(await dom(() => document.activeElement.matches('[data-dep-node]:focus-visible')));
  await click(expandTimer);
  await visible(start, 'Start condition');
  await click(expandTimer);
  assert(!await dom(selector => !!document.querySelector(selector), start));
  await click(expandTimer);
  for (const direction of ['outgoing', 'incoming']) {
    const toggle = '[data-dep-direction=' + direction + ']';
    await click(toggle);
    assert(await dom(selector => document.querySelector(selector).getAttribute('aria-expanded') === 'false', toggle));
    await click(toggle);
  }
  await click(start);
  assert.equal(await dom(() => document.querySelector('[data-dep-from]').dataset.depFrom), timer);
  assert.equal(await dom(() => document.querySelector('[data-dep-to]').dataset.depTo), sensor);
  await resize(1280, 640);
  await click('[data-dep-expand]');
  await checkLayout('short', 1, 1280, 640);
  await click('[data-dep-inspect]');
  results.inspected = await visible('[data-model-detail] h3', 'timers[0].start_condition');
  assert.equal(await dom(() => document.querySelector('[data-model-rows] tr.is-selected').cells[1].textContent), results.inspected);
  await click('[data-back-dependencies]');
  assert.equal(await center(), widget);
  assert(await dom(() => document.querySelector('[data-dep-expand]').getAttribute('aria-pressed') === 'true'));
  await click('[data-dep-node="telemetry.sensors[1]"]');
  assert.equal(await center(), sensor);
  await click('[data-dep-back]');
  assert.equal(await center(), widget);
  await visible(start, 'Start condition');
  await click('[data-dep-forward]');
  assert.equal(await center(), sensor);
  await click('[data-dep-back]');
  await key('Escape', 'Escape', 27);
  await resize(1920, 1080);
  await visible('[data-dep-object="telemetry.sensors[0]"]', 'Repeated');
  await fill('[data-dep-search]', 'Repeated');
  await visible('[data-dep-details]', 'Start condition');
  await checkLayout('1080p', 1, 1920, 1080);
  await fill('[data-dep-search]', '');
  await resize(2560, 1440, 1.5);
  await checkLayout('4k-150', 2, 2560, 1440, 1.5);
  await dom(() => document.querySelector('[data-dep-graph]').focus());
  await key('ArrowRight', 'ArrowRight', 39);
  assert(await dom(() => document.activeElement.matches('[data-dep-list][aria-pressed=true]')));
  assert.equal(await dom(() => document.querySelectorAll('.dep-table tbody tr').length), 1);
  await select('[data-dep-scope]', 'all');
  assert.equal(await dom(() => document.querySelectorAll('.dep-table tbody tr').length), 10);
  await click(start);
  await visible('[data-dep-details]', 'Sensor · Slot 1');
  await dom(() => document.querySelector('[data-dep-list]').focus());
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert.equal(await center(), widget);
  await click('[data-dep-settings]');
  await visible('[data-model-detail] h3', widget + '.key');
  await click('[data-open-dependencies]');
  assert.equal(await center(), widget);

  // A staged duplicate creates a third distinct graph identity without
  // writing the file. Discarding it must also retire its graph and history.
  await click('[data-model-tab=sensors]');
  await click('[data-sensor-slot="1"] input');
  await click('[data-sensor-copy]');
  await visible('[data-sensor-slot="2"]', 'Repeated');
  await click('[data-model-tab=dependencies]');
  await fill('[data-dep-search]', 'telemetry.sensors[2]');
  await click('[data-dep-object="telemetry.sensors[2]"]');
  assert.equal(await center(), 'telemetry.sensors[2]');
  await click('[data-model-tab=sensors]');
  await click('[data-sensor-discard]');
  await click('[data-sensor-discard-confirm]');
  await visible('[data-sensor-status]', 'Original settings restored');
  await click('[data-model-tab=dependencies]');
  assert.equal(await center(), timer);
  assert(await dom(() => document.querySelector('[data-dep-back]').disabled &&
    !document.querySelector('[data-dep-object="telemetry.sensors[2]"]')));

  await resize(1280, 720);
  await choose('[data-model-open]', branches);
  await visible('[data-model-summary]', 'branches.bin');
  await click('[data-model-tab=dependencies]');
  await visible('[data-dep-current]', 'WideMotorWindow');
  await visible(reset, 'Reset condition');
  await visible(start, 'Start condition');
  await visible('[data-dep-node="lua.sources[3]"]', 'Unresolved');
  await checkLayout('branches', 6, 1280, 720);
  assert(await dom(() => getComputedStyle(document.querySelector('.dep-lines g[data-status=unresolved] path')).strokeDasharray !== 'none'));
  await click('[data-dep-toggle="incoming/more"]');
  assert.equal(await dom(() => document.querySelectorAll('.dep-incoming [data-dep-node]').length), 7);
  await waitFor(() => dom(() => document.querySelector('.dep-incoming .dep-branch').scrollTop > 0), 'revealed last references');
  await click('[data-dep-node="screens[0].widgets[3]"]');
  await click('[data-dep-back]');
  assert(await dom(() => document.querySelector('.dep-incoming .dep-branch').scrollTop > 0), 'Back restores the visible branch');
  await click('[data-dep-toggle="incoming/more"]');
  await click('[data-dep-toggle="outgoing/telemetry.sensors[1]"]');
  await visible('[data-dep-cycle]', 'Back to');
  assert.equal(await dom(() => document.querySelector('[data-dep-cycle]').dataset.depNode), timer);
  await click('[data-dep-cycle]');
  assert.equal(await center(), timer);

  await resize(1280, 640);
  await click(start);
  await visible('[data-dep-info] .dep-caption', 'Start condition');
  await visible('[data-dep-to] .dep-label strong', 'Pack  Rx');
  await click('.dep-technical summary');
  assert(await dom(() => {
    const info = document.querySelector('[data-dep-info]');
    info.scrollTop = info.scrollHeight;
    return info.scrollTop > 0;
  }), 'Technical details scroll in the short window');
  await click(reset);
  await visible('[data-dep-info] .dep-caption', 'Reset condition');
  assert.equal(await dom(() => document.querySelector('[data-dep-info]').scrollTop), 0, 'New reference starts at the top');
  await click('[data-dep-close-details]');
  await resize(1280, 720);

  await click('[data-dep-unresolved]');
  assert.equal(await dom(() => document.querySelectorAll('.dep-table tbody tr').length), 1);
  await click('[data-dep-field="timers[0].counting_source"]');
  await visible('[data-dep-details]', 'Unresolved');
  await select('[data-dep-scope]', 'all');
  await click('[data-dep-field="timers[1].start_condition"]');
  await visible('[data-dep-details]', 'Confirmed missing');
  await click('[data-dep-coverage]');
  await visible('[data-dep-details]', 'Only decoded model references');
  await click('[data-model-tab=health]');
  await visible('[data-model-health]', 'Confirmed defects (1)');
  await visible('[data-model-health]', 'Unresolved references (1)');
  await resize(1100, 700);
  return results;
}
