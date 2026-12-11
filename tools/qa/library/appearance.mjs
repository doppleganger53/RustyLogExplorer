// Additional evidence from the isolated packaged WebView2 session.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

export async function appearanceChecks({ cdp, dom, button, waitFor, screenshot, evidence }) {
  const result = { viewports: {}, limitations: [
    'Device metrics emulate CSS viewport and pixel ratio; they do not change Windows display scaling.',
    'Paired screenshots require visual review for track, cells and camera; camera state is not exposed to this harness.',
  ] };
  evidence.checks.appearance = result;
  try {
    await button('Map check');
    await waitFor(() => dom(() => {
      const control = document.querySelector('[data-altitude-scale]');
      return control && !control.disabled && document.querySelector('.map-check-viewport canvas');
    }), 'synthetic map ready', 30);

    for (const viewport of [
      { name: 'normal', width: 1280, height: 900, deviceScaleFactor: 1 },
      { name: 'narrow-high-dpi-equivalent', width: 800, height: 700, deviceScaleFactor: 1.5 },
    ]) {
      await cdp('Emulation.setDeviceMetricsOverride', { ...viewport, name: undefined, mobile: false });
      await sleep(500);
      const layout = await dom(() => {
        const selectors = ['.map-check-toolbar', '[data-altitude-scale]', '.map-check-viewport', '[data-map-telemetry]'];
        return Object.fromEntries(selectors.map((selector) => {
          const element = document.querySelector(selector);
          const rect = element.getBoundingClientRect();
          return [selector, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }];
        }));
      });
      assert(layout['.map-check-viewport'].width > 0 && layout['.map-check-viewport'].height > 0, 'Map viewport has visible area');
      assert(layout['[data-altitude-scale]'].width > 0, 'Altitude control has visible area');
      result.viewports[viewport.name] = { ...viewport, layout };
      await screenshot(`appearance-${viewport.name}`);
    }

    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const before = await dom(() => {
      const time = document.querySelector('.map-check [data-map-time]');
      time.value = '7';
      time.dispatchEvent(new Event('input', { bubbles: true }));
      const scale = document.querySelector('[data-altitude-scale]');
      if (scale.checked) scale.click();
      scale.focus();
      return { checked: scale.checked, focused: document.activeElement === scale,
        time: time.value, telemetry: document.querySelector('[data-map-telemetry]').textContent };
    });
    assert.equal(before.focused, true, 'Altitude checkbox receives focus');
    assert.equal(before.checked, false);
    await sleep(400);
    await screenshot('map-check-true-scale');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await waitFor(() => dom(() => document.querySelector('[data-altitude-scale]').checked), 'keyboard altitude toggle');
    await sleep(400);
    const after = await dom(() => ({ checked: document.querySelector('[data-altitude-scale]').checked,
      focused: document.activeElement === document.querySelector('[data-altitude-scale]'),
      time: document.querySelector('.map-check [data-map-time]').value,
      telemetry: document.querySelector('[data-map-telemetry]').textContent }));
    assert.equal(after.focused, true, 'Focus remains on altitude checkbox');
    assert.equal(after.time, before.time, 'Recorded time remains fixed');
    assert.equal(after.telemetry, before.telemetry, 'Recorded telemetry remains fixed');
    await screenshot('map-check-exaggerated');
    result.altitude = { before, after, visualReviewRequired: true };
  } finally {
    await cdp('Emulation.clearDeviceMetricsOverride');
  }
}
