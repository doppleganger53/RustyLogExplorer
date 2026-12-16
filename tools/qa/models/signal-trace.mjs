import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
const back = '[data-model-back]';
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

export async function checkSignalTrace(session, { click, choose, visible, sha256, fill }, fixtures, scratch, results) {
  const { dom, cdp, screenshot } = session;
  const model = join(scratch, 'controls-trace.bin');
  const stock = join(scratch, 'category-multi.bin');
  await Promise.all([
    copyFile(join(fixtures, 'models/controls/controls-trace.bin'), model),
    copyFile(join(fixtures, 'models/category-multi.bin'), stock),
  ]);
  const inputHashes = async () => ({ trace: await sha256(model), stock: await sha256(stock) });
  results.before = await inputHashes();
  assert.deepEqual(results.before, {
    trace: 'a1656b4bdf4b1995711bce73ee98dcfea1155d6de475d6eaa6f1177e77a6f784',
    stock: '68edbe969498671d17922ab740781ccd09ab2d2a55d108996f272b8170f3fe15',
  }, 'Use the recorded ETHOS simulator fixtures');

  async function activate(selector, modifiers = 0) {
    assert(await dom(selector => {
      const button = document.querySelector(selector);
      if (!button?.getClientRects().length || button.disabled) return false;
      button.focus();
      return document.activeElement === button;
    }, selector), 'Focusable action ' + selector);
    const enter = { modifiers, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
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

  const drive = join(scratch, 'drive.bin');
  const incomplete = join(scratch, 'incomplete.bin');
  const directOnly = join(scratch, 'direct-only.bin');
  const rejected = join(scratch, 'rejected.bin');
  const reversed = join(fixtures, 'models/m4/trims/X20S-1.6.3-reversed.bin');
  const paired = join(fixtures, 'models/m4/trims/X20RS-1.6.3-paired-reversed.bin');
  const readOnly = ['matrix/X20S', 'later/X20RS', 'modern/26.1.2-stock']
    .map(name => join(fixtures, 'models/m4', name + '.bin'));
  readOnly.push(reversed, paired);
  const extraHashes = async () => Object.fromEntries(await Promise.all([drive, incomplete, directOnly, rejected, ...readOnly]
    .map(async path => [basename(path), await sha256(path)])));
  results.additionalInputs = await extraHashes();

  async function openModel(path) {
    await choose('[data-model-open]', path);
    await visible('[data-model-summary]', basename(path));
    await visible('.overview-line', 'ETHOS format');
  }

  async function action(label, parent = '.signal-toolbar') {
    await waitFor(() => dom((label, parent) => {
      const button = [...document.querySelectorAll(parent + ' button')]
        .find(b => b.innerText === label && b.getClientRects().length && !b.matches(':disabled'));
      if (!button) return false;
      button.click();
      return true;
    }, label, parent), label);
  }

  async function retraceFromDetails(area) {
    await action('Full page', '.signal-detail .model-details');
    await action('Diagram', '[data-model-browser] .model-details');
    await view('trace');
    assert.equal(await dom(() => document.querySelector('.signal-toolbar [aria-pressed=true]').innerText), area);
  }

  // Keep repeated links in the evidence. A map keyed by owner or field loses parallel uses.
  async function graph(preview = false) {
    const result = await dom((trace, preview) => {
      const panel = document.querySelector(trace);
      const list = selector => [...panel.querySelectorAll(selector + (preview ? '.on-path' : ''))];
      return {
        nodes: list('[data-signal-node]').map(n => n.dataset.signalNode).sort(),
        links: list('[data-signal-link]').map(l => [l.dataset.signalLink, l.dataset.role]).sort(),
      };
    }, trace, preview);
    assert.equal(new Set(result.nodes).size, result.nodes.length, 'one box per object');
    return result;
  }

  async function expectGraph(ids, fields) {
    const actual = await graph();
    assert.deepEqual(actual, { nodes: [...ids].sort(), links: Object.entries(fields).sort() });
    return actual;
  }

  async function hoverTrace(selector) {
    const point = await dom(selector => {
      const button = document.querySelector(selector);
      button.scrollIntoView({ block: 'center', inline: 'center' });
      const box = button.getBoundingClientRect();
      return { x: Math.floor(box.left + box.width / 2), y: Math.floor(box.top + box.height / 2) };
    }, selector);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await visible(selector + '.on-path:hover', '');
    const highlighted = await graph(true);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
    await view('trace');
    // Mix-only curves are hidden on the overview and appear in the drill-down.
    const full = await graph();
    assert(highlighted.links.length, 'preview includes links');
    assert.deepEqual(full.nodes.filter(id => id !== 'curves[0]'), highlighted.nodes);
    assert.deepEqual(full.links.filter(([field]) => !/\.curve\.(default|rates\[\d+\]\.curve)$/.test(field)),
      highlighted.links, 'default drill-down preserves every previewed route');
    return highlighted;
  }

  async function capture(name) {
    await screenshot(name);
    return name;
  }

  const summary = '[data-model-tab=summary]';
  const whole = '[data-route=whole]';
  const object = id => '.overview-cards [data-object="' + id + '"]';
  const selected = selector => visible(selector + '[aria-current=true]', '');
  const scale = () => dom(() => document.querySelector('.diagram-scale').innerText);
  const pairedNodes = () => dom(() => [...document.querySelectorAll('.diagram-card[aria-pressed=true]')]
    .map(card => card.dataset.signalNode).sort());

  for (const [size, width, height, deviceScaleFactor] of [
    ['short', 1280, 640, 1], ['720p', 1280, 720, 1], ['wide', 1920, 1080, 1], ['4k-150', 2560, 1440, 1.5],
  ]) {
    const evidence = results[size] = { width, height, deviceScaleFactor };
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    await waitFor(async () => {
      // Keep the raw reading even on timeout. As in Dependencies, WebView2
      // can report 1.0000000149011612 for a requested scale of 1.
      const actual = evidence.viewport = await dom(() => ({ innerWidth, innerHeight, devicePixelRatio }));
      return actual.innerWidth === width && actual.innerHeight === height &&
        Math.fround(actual.devicePixelRatio) === deviceScaleFactor;
    }, 'trace viewport ' + size);
    await openModel(model);
    assert.deepEqual(await dom(() => [...document.querySelectorAll('.overview-routes strong')].map(el => el.innerText)),
      ['Control', 'Sensors', 'Special functions']);
    await visible('[data-model-tab=signal]', 'Diagrams');
    await activate(whole);
    await activate(aileron);
    await expectGraph(wholeNodes, forward);
    await click(summary);
    await activate('[data-model-tab=signal]');
    await activate(ch1);
    if (size === 'short') {
      evidence.focusedOutput = await waitFor(() => dom(() => document.activeElement.dataset.signalNode === 'channels[0]' &&
        document.activeElement.dataset.signalNode), 'keyboard focus on selected output');
    }
    await expectGraph(reverseNodes, reverse);
    await click(summary);
    await activate(whole);
    await view('overview');
    evidence.static = await visible(trace + ' [data-signal-static]', 'Saved configuration · Static view');
    evidence.coverage = await visible(trace + ' [data-signal-coverage]', '2 mix records decoded');
    await visible(aileron, 'Aileron');
    await visible(ch1 + ' strong', 'CH1');
    await visible(ch2 + ' strong', 'CH2');
    const original = evidence.overviewGraph = await graph();
    for (const id of wholeNodes) assert(original.nodes.includes(id), id);
    evidence.columns = await dom(selectors => selectors.map(selector => document.querySelector(selector).getBoundingClientRect().left),
      [aileron, mix, ch1]);
    assert(evidence.columns[0] < evidence.columns[1] && evidence.columns[1] < evidence.columns[2]);
    evidence.forwardGraph = await hoverTrace(aileron);
    await expectGraph(wholeNodes, forward);
    evidence.forwardScreenshot = await capture('model-signal-' + size + '-forward');

    await activate('[data-expand=direct]');
    await expectGraph([aileronId, mixId, 'mixes[1]'], { 'mixes[0].input': 'value', 'mixes[1].input': 'value' });
    await activate('[data-expand="mixes[0]"]');
    await visible(ch1, 'CH1');
    await activate('[data-expand=direct]');
    await expectGraph(wholeNodes, forward);
    await action('Trace to…');
    await fill('.trace-picker input', ch1Id);
    await activate('.trace-picker input');
    await view('connections');
    const pair = await graph();
    assert.deepEqual(pair.nodes, [aileronId, ch1Id, mixId].sort());
    await activate('[data-expand="' + condition + '"]');
    await expectGraph(reverseNodes, reverse);
    await activate(overview);
    await view('overview');
    if (size === 'short') {
      const before = await scale();
      await activate(trace + ' [aria-label="Zoom in"]');
      evidence.overviewZoom = await scale();
      assert.notEqual(evidence.overviewZoom, before);
    }
    await activate(aileron, 8);
    await activate(ch1, 8);
    if (size === 'short') {
      evidence.paired = await dom(() => {
        const cards = [...document.querySelectorAll('.diagram-card')];
        const pressed = cards.filter(card => card.getAttribute('aria-pressed') === 'true');
        const highlighted = getComputedStyle(pressed[0]).boxShadow;
        return highlighted === 'none' ? [] : cards.filter(card => getComputedStyle(card).boxShadow === highlighted)
          .map(card => card.dataset.signalNode).sort();
      });
      assert.deepEqual(evidence.paired, [ch1Id, aileronId], 'only paired cards carry the selection ring');
    }
    await action('Show connections');
    await view('connections');
    assert.deepEqual(await graph(), pair, 'both endpoint methods select the same route');

    await activate(overview);
    await view('overview');
    assert.deepEqual(await pairedNodes(), [ch1Id, aileronId], 'Control restores the selected pair');
    await action('Clear pair');
    assert.deepEqual(await pairedNodes(), []);
    if (size === 'short') {
      evidence.restoredZoom = await scale();
      assert.equal(evidence.restoredZoom, evidence.overviewZoom);
      await activate(back);
      await view('connections');
      await activate(back);
      await view('overview');
      assert.deepEqual(await pairedNodes(), evidence.paired, 'Back restores the original pair after clearing the copy');
      await action('Clear pair');
    }
    evidence.reverseGraph = await hoverTrace(ch1);
    await expectGraph(reverseNodes, reverse);
    await visible(enablingSwitch + ' strong', 'SA middle');
    assert(await dom(selector => {
      const card = document.querySelector(selector);
      return /middle/i.test(card.title) && card.getAttribute('aria-label') === card.title;
    }, enablingSwitch), 'compact control exposes the switch position');
    await visible(trace, 'SA middle');
    evidence.connectors = await dom(() => [...document.querySelectorAll('[data-signal-link]')].map(l =>
      ({ role: l.dataset.role, dash: getComputedStyle(l).strokeDasharray, arrow: l.hasAttribute('marker-end'), length: l.getTotalLength() })));
    assert(evidence.connectors.every(l => l.arrow && l.length > 0 && (l.dash !== 'none') === (l.role === 'activation')));
    evidence.reverseScreenshot = await capture('model-signal-' + size + '-reverse');
    await activate(trace + ' [aria-label="Zoom in"]');
    const zoom = await scale();
    await activate(setting);
    evidence.field = await visible('[data-model-detail] h3', condition);
    assert.equal(evidence.field, condition);
    assert.equal(await dom(() => document.querySelector('[data-model-rows] tr.is-selected').cells[1].textContent), condition);
    evidence.settingBytes = await visible('[data-model-detail] pre', '0A 00 01 00');
    await activate('[data-back-signal]');
    await selected(ch1);
    evidence.returnFocus = await waitFor(() => dom(setting => document.activeElement.matches(setting + ':focus-visible'), setting),
      'keyboard focus restored to exact setting');
    assert.equal(await scale(), zoom);
    evidence.returnedGraph = await expectGraph(reverseNodes, reverse);
    evidence.returnScreenshot = await capture('model-signal-' + size + '-returned');

    await activate(overview);
    await activate(enablingSwitch);
    await expectGraph([switchId, mixId, ch1Id], { [condition]: 'activation', 'mixes[0].channels[0].index': 'destination' });
    await activate(overview);
    await activate(aileron);
    await activate(mix);
    await activate(ch1);
    await keyBack('BrowserBack', 0xa6);
    await selected(mix);
    await keyBack('ArrowLeft', 37, 1);
    await selected(aileron);
    await mouseBack();
    await view('overview');
    assert.deepEqual(await graph(), original);
    await activate(aileron);
    await activate(mix);
    await click('[data-nav=telemetry]');
    await visible('[data-file-title]', 'midnight.csv');
    await click('[data-nav=models]');
    await selected(mix);
    await dom(() => history.back());
    await selected(aileron);
    await activate(overview);
    assert.deepEqual(await graph(), original);
    if (size === 'short') {
      await click('[data-model-tab=settings]');
      await fill('[data-model-filter]', 'mixes[1].');
      await click('[data-model-rows] tr:nth-child(2)');
      const selection = () => dom(() => ({
        filter: document.querySelector('[data-model-filter]').value,
        field: document.querySelector('[data-model-rows] tr.is-selected').cells[1].textContent,
      }));
      const before = await selection();
      assert(before.field.startsWith('mixes[1].'));
      await action('Trace', '[data-model-detail]');
      await selected(node('mixes[1]'));
      await activate(back);
      await visible('[data-model-detail] h3', before.field);
      evidence.restoredSelection = await selection();
      assert.deepEqual(evidence.restoredSelection, before);
    }
    await checkDrive(size, evidence);
  }

  async function checkDrive(size, evidence) {
    await openModel(drive);
    await activate('[data-route=mixes]');
    const list = '[data-section=Mixes][open]';
    await visible(list, 'Drive 18');
    await activate(list + ' [data-object="mixes[0]"]');
    await visible('[data-model-browser] .model-details', 'Mix 1 in saved order');
    await activate(back);
    await visible(list, 'Drive 01');
    await fill('[data-model-search]', 'Drive 01');
    await visible('.model-overview', 'Settings');
    await activate(object(mixId));
    await selected(mix);
    await action('Full page', '.signal-detail .model-details');
    await visible('[data-model-browser] .model-details', 'Mix 1 in saved order');
    await activate('[data-model-crumbs] button:first-child');
    await visible(whole, 'Control');
    await activate(whole);
    const all = evidence.dense = await graph();
    evidence.cards = await dom(() => {
      const cards = [...document.querySelectorAll('.diagram-card')];
      return {
        heights: [...new Set(cards.map(card => card.offsetHeight))],
        singleLine: cards.every(card => {
          const label = card.querySelector(':scope > strong');
          return label?.innerText.trim() && getComputedStyle(label).whiteSpace === 'nowrap' &&
            label.offsetHeight <= card.clientHeight && card.innerText.trim() === label.innerText.trim();
        }),
      };
    });
    assert.deepEqual(evidence.cards, { heights: [32], singleLine: true });
    assert(!all.nodes.some(id => id.startsWith('functions[')), 'Control omits action boxes');
    assert(all.nodes.includes('curves[1]') && !all.nodes.includes('curves[0]'), 'only direct output curve in overview');
    assert(all.links.some(([field, role]) => field === 'channels[0].curve' && role === 'modifier'));
    await visible(ch1, 'Drive');
    const ordered = evidence.mixOrder = await dom(() => [...document.querySelectorAll('.diagram-card[data-kind=mix]')]
      .sort((a, b) => a.offsetTop - b.offsetTop).map(b => b.dataset.signalNode));
    assert.deepEqual(ordered, Array.from({ length: 18 }, (_, i) => 'mixes[' + i + ']'));
    assert(await dom(() => document.querySelector('.diagram-map').getBoundingClientRect().width > 0));
    await activate(trace + ' [aria-label="Fit all"]');
    await capture('model-drive-' + size);
    const order = '.diagram-order select';
    assert.equal(await dom(s => document.querySelector(s).value, order), 'mixes');
    for (const choice of ['inputs', 'channels', 'mixes']) {
      await fill(order, choice);
      assert.equal(await dom(s => document.querySelector(s).value, order), choice);
      assert.deepEqual(await graph(), all, 'changing order preserves nodes and edges');
      if (choice === 'channels') {
        const slots = await dom(() => [...document.querySelectorAll('.diagram-card[data-kind=output]')]
          .sort((a, b) => a.offsetTop - b.offsetTop).map(b => Number(b.dataset.signalNode.match(/\d+/)[0])));
        assert.deepEqual(slots, [...slots].sort((a, b) => a - b));
      }
    }
    const values = '.diagram-legend button[data-role=value]';
    const checkValues = async shown => assert(await dom((selector, shown) => {
      const lines = [...document.querySelectorAll('[data-signal-link]')];
      return document.querySelector(selector).getAttribute('aria-pressed') === String(shown) &&
        lines.some(line => line.dataset.role === 'value') === shown &&
        !!document.querySelector('[data-signal-node="control:1381:analog:2"]') === shown &&
        lines.some(line => line.dataset.role === 'destination');
    }, values, shown), 'value links and their isolated input toggle together');
    await checkValues(true);
    await activate(values);
    await checkValues(false);
    await activate(ch1);
    await view('trace');
    const beforeFilter = await graph();
    const traceScale = await scale();
    for (const role of ['value', 'activation', 'modifier', 'destination']) {
      await activate('.diagram-legend button[data-role=' + role + ']');
    }
    await visible('.diagram-empty', 'No visible connections');
    await visible('.signal-detail', 'Mix stack');
    assert.deepEqual(await graph(), { nodes: [], links: [] });
    await activate('.diagram-legend [aria-label="Show all connectors"]');
    assert.deepEqual(await graph(), beforeFilter);
    assert.equal(await scale(), traceScale);
    await activate(back);
    await view('overview');
    await checkValues(false);
    if (size === 'short') {
      const context = () => dom(() => {
        const pane = document.querySelector('.diagram-pane');
        return {
          mode: document.querySelector('[data-model-mode]').value,
          order: document.querySelector('.diagram-order select').value,
          zoom: document.querySelector('.diagram-scale').innerText,
          focus: document.activeElement.dataset.signalNode,
          left: pane.scrollLeft, top: pane.scrollTop,
        };
      });
      await fill(order, 'channels');
      await activate(trace + ' [aria-label="Fit width"]');
      await activate(trace + ' [aria-label="Zoom in"]');
      await dom(selector => {
        document.querySelector(selector).focus();
        document.querySelector('.diagram-pane').scrollTo(80, 110);
      }, ch1);
      const origin = await context();
      assert(origin.left || origin.top, 'exercise a scrolled overview');
      assert.equal(origin.focus, ch1Id);
      await activate(ch1);
      await view('trace');
      await fill('[data-model-mode]', 'flight_modes[1]');
      await retraceFromDetails('Control');
      await activate(overview);
      await view('overview');
      evidence.modeReturn = await context();
      assert.deepEqual(evidence.modeReturn, origin, 'Control restores the originating overview across mode changes');
      await checkValues(false);
      await dom(() => history.back());
      await view('trace');
      await selected(ch1);
      assert.equal(await dom(() => document.querySelector('[data-model-mode]').value), 'flight_modes[1]');
      await dom(() => history.forward());
      await view('overview');
      assert.deepEqual(await context(), origin, 'Forward recovers the returned overview');
      for (const fullPage of [false, true]) {
        await activate(ch1);
        await fill('[data-model-mode]', 'flight_modes[1]');
        if (fullPage) await action('Full page', '.signal-detail .model-details');
        await activate(fullPage ? '[data-model-browser] [data-setting="channels[0].curve"]'
          : trace + ' [data-signal-setting="channels[0].curve"]');
        await visible('[data-model-detail] h3', 'channels[0].curve');
        await action('Trace', '[data-model-detail]');
        await selected(ch1);
        await activate(overview);
        await view('overview');
        assert.deepEqual(await context(), origin, 'Trace from an exact setting preserves the originating overview');
        await checkValues(false);
      }
    }
    await activate(values);
    await checkValues(true);
    await openModel(join(scratch, 'branches.bin'));
    await activate('[data-route=sensorGraph]');
    await view('sensors');
    await action('Icon key');
    await visible('.object-key', 'Function switch');
    await capture('model-sensors-' + size);
    await action('Icon key');
    if (size === 'short') {
      await activate('.diagram-card[data-kind=sensor]:not([aria-expanded=false])');
      await retraceFromDetails('Sensors');
      await action('Sensors');
      await view('sensors');
    }
    await openModel(drive);
    await activate(whole);
    await view('overview');
    await activate(trace + ' [aria-label="Fit width"]');
    await hoverTrace(aileron);
    await activate(overview);
    await hoverTrace(ch1);
    const upstream = await graph();
    assert(upstream.nodes.includes('curves[0]'));
    assert.equal(upstream.links.filter(([field, role]) =>
      field.startsWith('mixes[0].actions[1].curve.') && role === 'modifier').length, 4);
    const stack = '[data-stack="channels[0]"]';
    assert.deepEqual(await dom(stack => [...document.querySelectorAll(stack + ' [data-mix]')].map(b => b.dataset.mix), stack),
      ['mixes[0]', 'mixes[1]', 'mixes[2]']);
    await activate(stack + ' summary');
    assert.match(await visible(stack, 'Replace'), /Add[\s\S]*Multiply[\s\S]*Replace[\s\S]*Overrides/);
    const curve = 'mixes[0].actions[1].curve.';
    const rows = evidence.assignments = await dom(() => [...document.querySelectorAll('.signal-detail [data-assignment]')]
      .map(el => [el.dataset.assignment, el.querySelector('summary').innerText]));
    const repeated = rows.filter(([path]) => path.startsWith(curve));
    assert.deepEqual(repeated.map(([path]) => path), ['default', 'rates[0].curve', 'rates[1].curve', 'rates[2].curve'].map(s => curve + s));
    assert(repeated.every(([, text]) => text.includes('CV1')));
    assert.match(repeated[1][1], /SA up/i);
    assert.match(repeated[2][1], /SA middle/i);
    assert.match(repeated[3][1], /Condition · Unset/);
    assert(rows.some(([path, text]) => path === 'channels[0].curve' && text.includes('CV2')));
    const inspected = '.signal-detail [data-assignment="' + repeated[2][0] + '"]';
    await activate(inspected + ' summary');
    await visible(inspected + ' .curve-settings', 'SA middle');
    assert.equal(await dom(s => document.querySelectorAll(s + ' .curve-settings svg circle').length, inspected), 3);
    await capture('model-curves-' + size);
    const smooth = inspected + ' [data-setting="curves[0].smooth"]';
    const scroll = await dom(selector => {
      document.querySelector(selector).focus();
      return document.querySelector('.signal-detail').scrollTop;
    }, smooth);
    await activate(smooth);
    await visible('[data-model-detail] h3', 'curves[0].smooth');
    await activate(back);
    await visible(inspected + '[open] .curve-settings', 'SA middle');
    assert.deepEqual(await graph(), upstream);
    assert.equal(await dom(() => document.querySelector('.signal-detail').scrollTop), scroll);
    await activate(overview);
    await action('Special functions');
    await view('functions');
    await activate('.diagram-card[data-kind=logic][aria-expanded=false]');
    const expanded = evidence.sharedLogic = await graph();
    await activate(node('logic_switches[0]'));
    await view('trace');
    evidence.actionTrace = (await graph()).nodes.filter(id => id.startsWith('functions['));
    assert.deepEqual(evidence.actionTrace, ['functions[0]', 'functions[1]']);
    if (size === 'short') {
      await fill('[data-model-mode]', 'flight_modes[1]');
      await retraceFromDetails('Special functions');
      await action('Special functions');
      assert.equal(await dom(() => document.querySelector('[data-model-mode]').value), '');
      assert.deepEqual(await graph(), expanded, 'Special functions restores the expanded chain across mode changes');
    } else await activate(back);
    await view('functions');
    for (const slot of [0, 1]) {
      const id = 'functions[' + slot + ']';
      assert(expanded.links.some(([field]) => field === id + '.active_condition'));
      await activate(node(id));
      const branch = await graph();
      assert(branch.nodes.includes('logic_switches[0]') && branch.nodes.includes('logic_switches[1]'));
      assert(branch.nodes.includes(id) && !branch.nodes.includes('functions[' + (1 - slot) + ']'));
      await activate(back);
      await view('functions');
      assert.deepEqual(await graph(), expanded, 'Back restores the expanded chain');
    }
    await activate(overview);
    await fill('[data-model-mode]', 'flight_modes[1]');
    const filtered = await graph();
    evidence.modeFunctions = filtered.nodes.filter(id => id.startsWith('functions['));
    assert.deepEqual(evidence.modeFunctions, [], 'filtered Control also omits action boxes');
    evidence.modeMixes = filtered.nodes.filter(id => id.startsWith('mixes['));
    assert(!filtered.nodes.includes('mixes[1]') && filtered.nodes.includes(mixId));
    await action('Availability');
    await visible('[data-group=global] [data-control]', '');
    await visible('[data-group=partial] [data-control="' + switchId + '"]', 'Potential positions');
    evidence.modeAvailable = await visible('[data-group=mode] [data-control="control:1381:analog:2"]', 'mixes[1].input');
    assert(!await dom(() => !!document.querySelector('[data-group=global] [data-control="control:1381:analog:2"]')));
    await capture('model-availability-' + size);
    await activate(back);
    await view('overview');
    await action('Diagnostics');
    evidence.override = await visible('[data-finding=override]', 'Replace');
    assert(!await dom(() => !!document.querySelector('[data-finding=unused] [data-trace^="logic_switches"]')),
      'logic feeding enabled audio is used in every mode');
    await capture('model-diagnostics-' + size);
    await activate('[data-finding=override] summary');
    await activate('[data-finding=override] [data-setting="mixes[2].operation"]');
    await visible('[data-model-detail] h3', 'mixes[2].operation');
    await activate(back);
    await visible('[data-finding=override] details[open]', 'mixes[2].operation');
    await activate(back);
    await view('overview');
    await activate(overview);
    assert.deepEqual(await graph(), all);
  }

  await openModel(directOnly);
  await activate(whole);
  const directGraph = results.directOnly = await graph();
  assert.deepEqual(directGraph.nodes, [ch1Id, 'curves[1]']);
  assert.deepEqual(directGraph.links, [['channels[0].curve', 'modifier']]);
  for (const mode of ['flight_modes[0]', 'flight_modes[1]']) {
    await fill('[data-model-mode]', mode);
    assert.deepEqual(await graph(), directGraph, 'direct output curve survives ' + mode);
  }

  await openModel(rejected);
  await activate(whole);
  const rejectedMix = node('mixes[15]');
  const lastTarget = node('channels[23]');
  results.unverifiedWrites = await dom(() => document.querySelectorAll(
    'path[data-signal-link^="mixes[15].channels["][data-role=destination][data-status=unresolved]').length);
  assert.equal(results.unverifiedWrites, 24);
  for (const [start, end] of [[rejectedMix, lastTarget], [lastTarget, rejectedMix]]) {
    await activate(start, 8);
    await activate(end, 8);
    await action('Show connections');
    await view('connections');
    await visible('.signal-detail', 'No verified path between these objects.');
    assert.deepEqual((await graph()).links, []);
    await activate(overview);
    await view('overview');
    assert.deepEqual(await pairedNodes(), ['channels[23]', 'mixes[15]']);
    await action('Clear pair');
  }

  // Reuse the reference graph case from Dependencies. The two sensor uses
  // must survive the feedback cycle without duplicating either endpoint.
  await openModel(join(scratch, 'branches.bin'));
  await activate(whole);
  await activate('[data-sensor-graph]');
  await view('sensors');
  const missing = '[data-signal-link="timers[1].start_condition"][data-status=missing]';
  assert(await dom(selector => !!document.querySelector(selector), missing));
  assert(await dom(selector => {
    const icon = document.querySelector(selector + ' .object-icon[data-icon=sensor] svg');
    return icon?.clientWidth === 22 && icon.clientHeight === 22 && icon.getBBox().width > 0;
  }, node('telemetry.sensors[1]')), 'visible sensor symbol');
  await action('Icon key');
  await visible('.object-key', 'Calculated sensor');
  await action('Icon key');
  const sensorScale = await scale();
  await activate(trace + ' [aria-label="Zoom in"]');
  const zoomed = await scale();
  assert.notEqual(sensorScale, zoomed);
  await action('Control');
  await action('Sensors');
  assert.equal(await scale(), zoomed);
  await activate(node('timers[0]'));
  const feedback = results.feedback = await graph();
  for (const field of ['timers[0].start_condition', 'timers[0].reset_condition', 'telemetry.sensors[1].reset_source']) {
    assert.equal(feedback.links.filter(([path]) => path === field).length, 1, field);
  }
  assert(await dom(() => !!document.querySelector('[data-signal-link="timers[0].counting_source"][data-status=unresolved]')));

  await openModel(incomplete);
  await activate(whole);
  results.limited = await visible(trace + ' [data-signal-coverage]', '0 of 18 mix records decoded');
  assert(results.limited.includes('1 mix needs review'));
  await click(trace + ' [data-signal-coverage] summary');
  results.limitedDetails = await visible(trace + ' [data-signal-coverage] p', 'mixes[0].actions[1].curve.rates');
  assert(results.limitedDetails.includes('Mix record incomplete'));
  await screenshot('model-signal-limited-coverage');
  await action('Availability');
  results.candidates = await visible('[data-group=candidates]', 'to verify');
  await visible('[data-group=candidates] [data-control="control:1381:switch:1"]', 'SB');
  assert(!await dom(() => !!document.querySelector('[data-group=candidates] [data-control="control:1381:switch:0"]')),
    'SA has a decoded curve assignment');
  assert(!await dom(() => !!document.querySelector('[data-group=global] [data-control]')));
  await click(summary);
  await activate('[data-route=mixes]');
  await activate('[data-section=Mixes] [data-object="mixes[0]"]');
  results.unread = await visible('[data-model-browser] [data-assignment="mixes[0].actions[1].curve.rates[2].curve"]', 'Condition · Unread');
  results.readOnly = [];
  for (const path of readOnly) {
    await openModel(path);
    await visible('.overview-line', 'Read only');
    if (path === reversed) {
      const profile = await visible('.overview-line', 'ETHOS format 0.1.34');
      assert(profile.includes('X20S'));
      await activate(whole);
      const trim = node('trims[3]');
      await visible(trim, 'Aileron trim');
      await activate(trim, 8);
      await activate(mix, 8);
      await action('Show connections');
      await view('connections');
      results.reversedTrim = await expectGraph(['trims[3]', mixId], { 'mixes[0].trim': 'modifier' });
      assert.equal(await dom(() => document.querySelector('[data-signal-link="mixes[0].trim"]').dataset.status), 'resolved');

      // The saved button assignment still points to the opposite trim.
      await click('[data-model-tab=dependencies]');
      await fill('[data-dep-search]', 'cross_trims[3]');
      await click('[data-dep-object="cross_trims[3]"]');
      const assignment = '[data-dep-field="cross_trims[3]"]';
      await visible(assignment, 'Trim assignment');
      await click(assignment);
      results.reversedAssignment = await dom(() => document.querySelector('[data-dep-to]').dataset.depTo);
      assert.equal(results.reversedAssignment, 'trims[0]');
    }
    if (path === paired) {
      const profile = await visible('.overview-line', 'ETHOS format 0.1.34');
      assert(profile.includes('X20RS'));
      await activate(whole);
      const stick = 'control:1581:analog:3';
      const flapMix = 'mixes[4]';
      await activate(node(stick), 8);
      await activate(node(flapMix), 8);
      await action('Show connections');
      await view('connections');
      await activate('[data-expand="mixes[4].trim"]');
      results.pairedFlaps = await expectGraph([stick, flapMix, 'trims[3]'], {
        'mixes[4].key': 'value', 'mixes[4].trim': 'modifier',
      });
      results.pairedCoverage = await visible(trace + ' [data-signal-coverage]', '5 mix records decoded');
      assert.equal(results.pairedCoverage, '5 mix records decoded');
    }
    if (basename(path) === '26.1.2-stock.bin') {
      await activate('[data-route=mixes]');
      const row = '[data-section=Mixes] tbody tr:first-child';
      results.weightRates = await visible(row, 'Default 80%');
      assert(results.weightRates.includes('FS4 → 55%'));
      await fill('[data-model-search]', 'SA down');
      await visible('[data-field="mixes[0].curve.rates[0].condition"]', 'SA down');
      await activate('[data-field="mixes[0].curve.rates[0].condition"]');
      await visible('[data-model-detail] h3', 'mixes[0].curve.rates[0].condition');
    }
    await click('[data-model-tab=sensors]');
    assert(await dom(() => !document.querySelector('[data-sensor-tools]').getClientRects().length &&
      !document.querySelector('[data-sensor-stage]').getClientRects().length && !document.querySelector('[data-sensor-slot] input')));
    results.readOnly.push(basename(path));
  }

  await openModel(stock);
  await activate('[data-route=flight_modes]');
  await visible('[data-section="Flight modes"] tbody tr:first-child', 'FM0');
  await activate(back);
  await visible(whole, 'Control');
  await activate(whole);
  results.stockCoverage = await visible(trace + ' [data-signal-coverage]', '5 mix records decoded');
  assert.equal(results.stockCoverage, '5 mix records decoded', 'stock wizard mixes have verified links');
  await visible(ch1, 'CH1 Roll');
  await visible(ch2, 'CH2 Pitch');
  results.trimValue = await visible(node('trims[3]'), 'Aileron trim');
  await screenshot('model-signal-stock');
  await action('Availability');
  results.stockAvailable = await visible('[data-group=global] [data-control="' + switchId + '"]', 'SA');
  assert(!await dom(() => !!document.querySelector('[data-group=global] [data-control="control:1381:analog:3"]')),
    'implicit Roll stick is in use');
  await activate(back);
  await view('overview');
  await activate(ch1);
  await selected(ch1);
  await visible(ch1, 'CH1 Roll');
  results.after = await inputHashes();
  assert.deepEqual(results.after, results.before);
  results.additionalAfter = await extraHashes();
  assert.deepEqual(results.additionalAfter, results.additionalInputs);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
}
