import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const trace = '[data-model-signal]';
const status = `${trace} [data-signal-status]`;
const node = id => `${trace} [data-signal-node="${id}"]`;
const aileron = node('control:1381:analog:3');
const enablingSwitch = node('control:1381:switch:0');
const mix = node('mixes[0]');
const ch1 = node('channels[0]');
const ch2 = node('channels[1]');
const branch = `${trace} [data-signal-branch="channels[0]"]`;
const condition = 'mixes[0].active_condition';
const setting = `${trace} [data-signal-setting="${condition}"]`;
const forward = {
  'mixes[0].input': 'value',
  [condition]: 'activation',
  'mixes[0].channels[0].index': 'destination',
  'mixes[1].input': 'value',
  'mixes[1].channels[0].index': 'destination',
};
const reverse = {
  'mixes[0].input': 'value',
  [condition]: 'activation',
  'mixes[0].channels[0].index': 'destination',
};

export async function checkSignalTrace(session, { click, choose, visible, sha256 }, fixtures, scratch, results) {
  const { dom, cdp, screenshot } = session;
  const model = join(scratch, 'controls-trace.bin');
  const limited = join(scratch, 'category-multi.bin');
  await Promise.all([
    copyFile(join(fixtures, 'models/controls/controls-trace.bin'), model),
    copyFile(join(fixtures, 'models/category-multi.bin'), limited),
  ]);
  const inputHashes = async () => ({ trace: await sha256(model), limited: await sha256(limited) });
  results.before = await inputHashes();
  assert.deepEqual(results.before, {
    trace: 'a1656b4bdf4b1995711bce73ee98dcfea1155d6de475d6eaa6f1177e77a6f784',
    limited: '68edbe969498671d17922ab740781ccd09ab2d2a55d108996f272b8170f3fe15',
  }, 'Use the recorded ETHOS simulator fixtures');

  async function activate(selector) {
    assert(await dom(selector => {
      const button = document.querySelector(selector);
      if (!button?.getClientRects().length || button.disabled) return false;
      button.focus();
      return document.activeElement === button;
    }, selector), 'Focusable action ' + selector);
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    // Include the character event so Enter activates a native button in WebView2.
    await cdp('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
    await cdp('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
  }

  async function openModel(path, name) {
    await choose('[data-model-open]', path);
    await visible('[data-model-summary]', name);
    await click('[data-model-tab=signal]');
    await waitFor(() => dom(trace => document.querySelector(trace).dataset.view === 'overview', trace), 'signal overview');
  }

  async function highlighted(expected) {
    const links = await dom(trace => Object.fromEntries(
      [...document.querySelectorAll(`${trace} [data-signal-link][data-tone=path]`)]
        .map(link => [link.dataset.signalLink, link.dataset.role])), trace);
    for (const [field, role] of Object.entries(expected)) assert.equal(links[field], role, field);
    return links;
  }

  async function capture(name) {
    await dom(() => { document.querySelector('[data-models]').scrollTop = 0; });
    await screenshot(name);
    return name;
  }

  for (const [size, width, height] of [['short', 1280, 650], ['wide', 1920, 980]]) {
    const evidence = results[size] = { width, height };
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => dom((width, height) => innerWidth === width && innerHeight === height, width, height),
      `trace viewport ${width}×${height}`);
    await openModel(model, 'controls-trace.bin');
    evidence.static = await visible(`${trace} [data-signal-static]`, 'Saved configuration · Static view');
    evidence.coverage = await visible(`${trace} [data-signal-coverage]`, '2 mix records decoded');
    await visible(aileron, 'Aileron');
    await visible(ch1, 'CH1');
    await visible(ch2, 'CH2');
    evidence.columns = await dom(selectors => selectors.map(selector => document.querySelector(selector).getBoundingClientRect().left),
      [aileron, mix, ch1]);
    assert(evidence.columns[0] < evidence.columns[1] && evidence.columns[1] < evidence.columns[2],
      size + ': source, mix and destination appear left to right');

    await activate(aileron);
    await visible(`${aileron}[aria-pressed=true]`, 'Aileron');
    evidence.forward = await visible(status, 'From Aileron · 2 destinations');
    evidence.forwardLinks = await highlighted(forward);
    evidence.forwardScreenshot = await capture(`model-signal-${size}-forward`);

    await activate(branch);
    await waitFor(() => dom(trace => document.querySelector(trace).dataset.view === 'branch', trace), 'focused CH1 branch');
    await visible(`${ch1}[data-tone=path]`, 'CH1');
    await visible(`${ch2}[data-tone=context]`, 'CH2');
    await activate(`${trace} [data-signal-exit]`);
    await waitFor(() => dom(branch => document.activeElement.matches(branch), branch), 'focus on the original branch button');
    await visible(status, 'From Aileron · 2 destinations');

    await activate(ch1);
    await visible(`${ch1}[aria-pressed=true]`, 'CH1');
    evidence.reverse = await visible(status, 'Contributors to CH1');
    await visible(`${aileron}[data-tone=path]`, 'Aileron');
    await visible(`${enablingSwitch}[data-tone=path]`, 'middle');
    await visible(trace, 'SA middle');
    evidence.reverseLinks = await highlighted(reverse);
    assert.deepEqual(evidence.reverseLinks, reverse, size + ': reverse trace excludes the CH2 branch');
    evidence.connectors = await waitFor(() => dom((trace, fields) => {
      const connectors = fields.map(field => {
        const link = document.querySelector(`${trace} [data-signal-link="${field}"]`);
        const line = link?.querySelector('path[data-line]');
        if (!line?.getAttribute('d')) return null;
        return { dash: getComputedStyle(line).strokeDasharray,
          terminal: link.querySelector('path[data-terminal]')?.dataset.terminal };
      });
      return connectors.every(Boolean) && connectors;
    }, trace, ['mixes[0].input', condition]), 'rendered value and condition connectors');
    const [value, activation] = evidence.connectors;
    assert.deepEqual(value, { dash: 'none', terminal: 'arrow' }, size + ': solid value arrow');
    assert(activation.dash && activation.dash !== 'none' && activation.terminal === 'diamond', size + ': dashed condition diamond');
    evidence.reverseScreenshot = await capture(`model-signal-${size}-reverse`);

    await activate(setting);
    evidence.field = await visible('[data-model-detail] h3', condition);
    assert.equal(evidence.field, condition, size + ': exact condition setting');
    assert.equal(await dom(() => document.querySelector('[data-model-rows] tr.is-selected').cells[1].textContent), condition);
    evidence.settingBytes = await visible('[data-model-detail] pre', '0A 00 01 00');
    assert.equal(evidence.settingBytes, '0A 00 01 00', size + ': saved SA middle bytes');
    await activate('[data-back-signal]');
    await visible(`${ch1}[aria-pressed=true]`, 'CH1');
    await visible(status, 'Contributors to CH1');
    evidence.returnFocus = await waitFor(() => dom(setting => document.activeElement.matches(setting + ':focus-visible') &&
      document.activeElement.dataset.signalSetting, setting),
      'visible keyboard focus on the original condition setting');
    evidence.returnedLinks = await highlighted(reverse);
    assert.deepEqual(evidence.returnedLinks, evidence.reverseLinks, size + ': return restores the original trace');
    evidence.returnScreenshot = await capture(`model-signal-${size}-returned`);
  }

  await openModel(limited, 'category-multi.bin');
  results.limited = await visible(`${trace} [data-signal-coverage]`, '5 mix records decoded · Some mix links unavailable');
  await click(`${trace} [data-signal-coverage] summary`);
  results.limitedDetails = await visible(`${trace} [data-signal-coverage] p`, 'Only directly decoded links are shown for');
  await visible(`${trace} [data-signal-static]`, 'Saved configuration · Static view');
  await screenshot('model-signal-limited-coverage');
  results.after = await inputHashes();
  assert.deepEqual(results.after, results.before, 'Both signal trace inputs remain unchanged');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
}
