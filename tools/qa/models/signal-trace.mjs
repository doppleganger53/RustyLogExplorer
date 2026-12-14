import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from '../shared/packaged-session.mjs';

const trace = '[data-model-signal]';
const status = `${trace} [data-signal-status]`;
const overview = `${trace} [data-signal-overview]`;
const node = id => `${trace} [data-signal-node="${id}"]`;
const aileronId = 'control:1381:analog:3';
const switchId = 'control:1381:switch:0';
const mixId = 'mixes[0]';
const ch1Id = 'channels[0]';
const ch2Id = 'channels[1]';
const aileron = node(aileronId);
const enablingSwitch = node(switchId);
const mix = node(mixId);
const ch1 = node(ch1Id);
const ch2 = node(ch2Id);
const branch = `${trace} [data-signal-branch="channels[0]"]`;
const condition = 'mixes[0].active_condition';
const setting = `${trace} [data-signal-setting="${condition}"]`;
const reverseNodes = [aileronId, switchId, mixId, ch1Id];
const wholeNodes = [...reverseNodes, 'mixes[1]', ch2Id];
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

  async function keyBack(key, virtualKey, modifiers = 0) {
    const event = { key, code: key, windowsVirtualKeyCode: virtualKey, modifiers };
    await cdp('Input.dispatchKeyEvent', { ...event, type: 'keyDown' });
    await cdp('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
  }

  async function mouseBack() {
    const point = await dom(status => {
      const { x, y, width, height } = document.querySelector(status).getBoundingClientRect();
      return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    }, status);
    const event = { ...point, button: 'back', clickCount: 1 };
    await cdp('Input.dispatchMouseEvent', { ...event, type: 'mousePressed', buttons: 8 });
    await cdp('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased', buttons: 0 });
  }

  async function view(expectedView) {
    await waitFor(() => dom((trace, expectedView) => {
      const panel = document.querySelector(trace);
      return panel?.getClientRects().length && panel.dataset.view === expectedView;
    }, trace, expectedView), `visible Signal flow ${expectedView}`);
  }

  async function openModel(path, name) {
    await choose('[data-model-open]', path);
    await visible('[data-model-summary]', name);
    await click('[data-model-tab=signal]');
    await view('overview');
  }

  async function graph(label, expectedView, expectedNodes, expectedLinks, selected = null) {
    await view(expectedView);
    const rendered = await dom(trace => {
      const panel = document.querySelector(trace);
      const nodes = [...panel.querySelectorAll('[data-signal-node]')];
      const links = [...panel.querySelectorAll('[data-signal-link]')];
      return {
        nodes: nodes.map(control => control.dataset.signalNode).sort(),
        links: links.map(link => [link.dataset.signalLink, link.dataset.role]).sort(),
        selected: nodes.filter(control => control.getAttribute('aria-pressed') === 'true')
          .map(control => control.dataset.signalNode),
        tones: [...new Set([...nodes, ...links].map(element => element.dataset.tone))],
        visibleNodes: nodes.every(control => control.getClientRects().length > 0),
      };
    }, trace);
    assert.deepEqual(rendered, {
      nodes: [...expectedNodes].sort(), links: Object.entries(expectedLinks).sort(),
      selected: selected ? [selected] : [], tones: [expectedView === 'overview' ? 'overview' : 'path'],
      visibleNodes: true,
    }, label);
    return { nodes: rendered.nodes, links: Object.fromEntries(rendered.links) };
  }

  async function outputCaption(label, control, channel, name) {
    const caption = await dom(control => {
      const button = document.querySelector(control);
      return {
        channel: button?.querySelector('strong')?.textContent,
        name: button?.querySelector('small')?.textContent.trim() ?? '',
      };
    }, control);
    assert.deepEqual(caption, { channel, name }, label);
    return caption;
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
    const wholeGraph = label => graph(size + ': ' + label, 'overview', wholeNodes, forward);
    evidence.overviewGraph = await wholeGraph('full graph before selection');
    evidence.unnamedOutputs = [
      await outputCaption(size + ': unnamed CH1', ch1, 'CH1', ''),
      await outputCaption(size + ': unnamed CH2', ch2, 'CH2', ''),
    ];
    assert.equal(await dom(trace => document.querySelector(trace).querySelectorAll(
      '[data-signal-back], [data-signal-forward], [aria-label="Back in trace"], [aria-label="Forward in trace"]',
    ).length, trace), 0, size + ': no trace-stepping controls');
    await visible(overview, 'Whole model');
    evidence.columns = await dom(selectors => selectors.map(selector => document.querySelector(selector).getBoundingClientRect().left),
      [aileron, mix, ch1]);
    assert(evidence.columns[0] < evidence.columns[1] && evidence.columns[1] < evidence.columns[2],
      size + ': source, mix and destination appear left to right');

    await activate(aileron);
    await visible(`${aileron}[aria-pressed=true]`, 'Aileron');
    evidence.forward = await visible(status, 'From Aileron · 2 destinations');
    const forwardGraph = label => graph(size + ': ' + label, 'trace', wholeNodes, forward, aileronId);
    evidence.forwardGraph = await forwardGraph('Aileron reaches both destinations');
    evidence.forwardScreenshot = await capture(`model-signal-${size}-forward`);

    await activate(branch);
    evidence.branchGraph = await graph(size + ': focused branch contains only CH1 contributors',
      'branch', reverseNodes, reverse, aileronId);
    await activate(`${trace} [data-signal-exit]`);
    await waitFor(() => dom(branch => document.activeElement.matches(branch), branch), 'focus on the original branch button');
    await visible(status, 'From Aileron · 2 destinations');
    await forwardGraph('branch exit restores the Aileron trace');

    await activate(mix);
    evidence.mixGraph = await graph(size + ': selected mix contains only its inputs and output',
      'trace', reverseNodes, reverse, mixId);

    await activate(ch1);
    await visible(`${ch1}[aria-pressed=true]`, 'CH1');
    evidence.reverse = await visible(status, 'Contributors to CH1');
    await visible(`${aileron}[data-tone=path]`, 'Aileron');
    await visible(`${enablingSwitch}[data-tone=path]`, 'middle');
    await visible(trace, 'SA middle');
    const reverseGraph = label => graph(size + ': ' + label, 'trace', reverseNodes, reverse, ch1Id);
    evidence.reverseGraph = await reverseGraph('CH1 shows only its contributors');
    assert(!await dom(trace => document.querySelector(trace).innerText.includes('Output channel'), trace),
      size + ': unnamed output has no generic caption');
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
    evidence.returnedGraph = await reverseGraph('return from settings restores the CH1 trace');
    evidence.returnScreenshot = await capture(`model-signal-${size}-returned`);

    await activate(overview);
    await wholeGraph('Whole model returns directly to the full diagram');

    await activate(enablingSwitch);
    evidence.switchGraph = await graph(size + ': selected switch shows only its activation path',
      'trace', [switchId, mixId, ch1Id], {
        [condition]: 'activation', 'mixes[0].channels[0].index': 'destination',
      }, switchId);
    await activate(overview);
    await wholeGraph('Whole model restores the full diagram from the switch');

    // Select successive nodes so one Back must leave the trace, even when its anchor has changed.
    const modelUrl = await dom(() => location.href);
    const reset = async (label, back) => {
      await activate(aileron);
      await activate(mix);
      await activate(ch1);
      await reverseGraph('CH1 before ' + label);
      await back();
      await wholeGraph(label + ' returns directly to the full diagram');
      assert.equal(await dom(() => location.href), modelUrl, label + ' stays on Model Explorer');
      return label;
    };
    evidence.backReturns = [
      await reset('Browser Back key', () => keyBack('BrowserBack', 0xa6)),
      await reset('Alt+Left', () => keyBack('ArrowLeft', 37, 1)),
      await reset('Mouse Back button', mouseBack),
      await reset('Browser history Back', () => dom(() => history.back())),
      await reset('Back after returning to Models', async () => {
        await click('[data-nav=telemetry]');
        await visible('[data-file-title]', 'midnight.csv');
        await click('[data-nav=models]');
        await view('trace');
        await dom(() => history.back());
      }),
    ];
  }

  await openModel(limited, 'category-multi.bin');
  results.limited = await visible(`${trace} [data-signal-coverage]`, '5 mix records decoded · Some mix links unavailable');
  await click(`${trace} [data-signal-coverage] summary`);
  results.limitedDetails = await visible(`${trace} [data-signal-coverage] p`, 'Only directly decoded links are shown for');
  await visible(`${trace} [data-signal-static]`, 'Saved configuration · Static view');
  await screenshot('model-signal-limited-coverage');
  results.namedOutputs = [
    await outputCaption('Multi wizard CH1 name', ch1, 'CH1', 'Roll'),
    await outputCaption('Multi wizard CH2 name', ch2, 'CH2', 'Pitch'),
  ];
  await activate(ch1);
  await view('trace');
  await outputCaption('Selected Multi wizard CH1 name', ch1, 'CH1', 'Roll');
  await activate(overview);
  await view('overview');
  results.after = await inputHashes();
  assert.deepEqual(results.after, results.before, 'Both signal trace inputs remain unchanged');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
}
