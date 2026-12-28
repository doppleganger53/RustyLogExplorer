// Drive the public site controls and send real pointer gestures to the packaged WebView.
import assert from 'node:assert/strict';
import { mapPixels, tileGray, tileMagenta } from '../shared/map-pixels.mjs';
import { assertObservations } from './queries.mjs';
import { waitFor } from '../shared/packaged-session.mjs';

const controls = {
  site: '[data-site-select]',
  heatmapView: '[data-site-heatmap-view]',
  historyView: '[data-site-history-view]',
  normalizationSettings: '[data-site-normalization-settings]',
  displaySettings: '[data-site-display-settings]',
  from: '[data-site-from]',
  to: '[data-site-to]',
  channel: '[data-site-channel]',
  grid: '[data-site-grid]',
  height: '[data-site-height]',
  display: '[data-site-display]',
  verticalScale: '[data-site-vertical-scale]',
  basemap: '[data-site-basemap]',
  imageryOpacity: '[data-site-imagery-opacity]',
  normalize: '[data-site-normalize]',
  reference: '[data-site-reference]',
  normalizationMode: '[data-site-normalization-mode]',
  referenceAuto: '[data-site-reference-auto]',
  referenceMin: '[data-site-reference-min]',
  referenceMax: '[data-site-reference-max]',
  autoRange: '[data-site-auto]',
  colorMin: '[data-site-min]',
  colorMax: '[data-site-max]',
  reverse: '[data-site-reverse]',
  opacity: '[data-site-opacity]',
  notes: '[data-site-notes]',
  aircraft: '[data-site-history-aircraft]',
  link: '[data-site-history-link]',
  date: '[data-site-history-date]',
  historyGrid: '[data-site-history-grid]',
  historyChannel: '[data-site-history-channel]',
  scrub: '[data-site-history-scrub]',
  grain: '[data-site-history-granularity]',
  carry: '[data-site-history-carry]',
  halfLife: '[data-site-history-half-life]',
  play: '[data-site-history-play]',
  previous: '[data-site-history-prev]',
  next: '[data-site-history-next]',
};

const providers = [
  'https://tile.openstreetmap.org/*',
  'https://imagery.nationalmap.gov/*',
  'https://gibs.earthdata.nasa.gov/*',
];

async function isolateTiles(browser) {
  const counts = { openstreetmap: 0, imagery: 0, rejected: 0, cancelled: 0 };
  let imageryOnline = true;
  await browser.cdp('Network.enable');
  await browser.cdp('Network.setCacheDisabled', { cacheDisabled: true });
  async function fulfill(response) {
    try {
      await browser.cdp('Fetch.fulfillRequest', response);
    } catch (error) {
      // A source can be removed between the paused event and its reply.
      if (!String(error.message).includes('Invalid InterceptionId')) throw error;
      counts.cancelled++;
    }
  }
  browser.on('Fetch.requestPaused', async ({ request, requestId }) => {
    const host = new URL(request.url).hostname;
    const osm = host === 'tile.openstreetmap.org';
    if (osm) counts.openstreetmap++;
    else counts.imagery++;
    if (!imageryOnline && !osm) {
      counts.rejected++;
      await fulfill({ requestId, responseCode: 503 });
      return;
    }
    await fulfill({
      requestId, responseCode: 200, body: osm ? tileGray : tileMagenta,
      responseHeaders: [
        { name: 'Content-Type', value: 'image/png' },
        { name: 'Cache-Control', value: 'max-age=3600' },
        { name: 'Access-Control-Allow-Origin', value: '*' },
      ],
    });
  });
  await browser.cdp('Fetch.enable', { patterns: providers.map((urlPattern) => ({ urlPattern })) });
  return { counts, setOffline: () => { imageryOnline = false; } };
}

export async function readVisibleSiteMaps({ browser, input, reference, siteId, evidence }) {
  const { button, click, select, dom, cdp, screenshot } = browser;
  const provider = await isolateTiles(browser);

  function snapshot() {
    return dom(() => window.__rustySitesQa?.getState());
  }

  async function ready(description, matches) {
    try {
      return await waitFor(async () => {
        const state = await snapshot();
        return state?.ready && matches(state) ? state : null;
      }, description);
    } catch (error) {
      const state = await snapshot();
      console.error(description, state && {
        view: state.view, display: state.displayMode, ready: state.ready, camera: state.camera,
        cellCount: state.cells.length, cubeCount: state.cubes.length, pickedCube: state.pickedCube,
        period: state.periodLabel, pin: state.pin,
      });
      throw error;
    }
  }

  const visibleInspection = () => dom(() => document.querySelector('[data-site-inspected]').innerText);
  const playing = () => dom(() => document.querySelector('[data-site-history-play]').getAttribute('aria-pressed') === 'true');
  const checked = selector => dom(selector => document.querySelector(selector).checked, selector);
  const notice = selector => dom(selector => {
    const element = document.querySelector(selector);
    return element?.getClientRects().length ? element.textContent : '';
  }, selector);
  const legend = () => dom(() => ({
    low: document.querySelector('[data-site-low]').textContent,
    high: document.querySelector('[data-site-high]').textContent,
    ramp: document.querySelector('[data-site-ramp]').style.background,
    opacity: document.querySelector('[data-site-opacity-value]').textContent,
  }));
  const resultHeader = () => dom(() => ({
    site: document.querySelector('[data-site-title]').textContent,
    measurement: document.querySelector('[data-site-result]').textContent,
    normalization: document.querySelector('[data-site-result-normalization]').innerText,
    normalized: !document.querySelector('[data-site-result-normalization]').hidden,
    scale: ['low', 'high'].map(key => document.querySelector(`[data-site-${key}]`).textContent),
  }));

  async function setValue(selector, value, events = ['input', 'change']) {
    await waitFor(() => dom((selector, value, events) => {
      const control = document.querySelector(selector);
      if (!control?.getClientRects().length || control.matches(':disabled')) return false;
      control.value = String(value);
      for (const event of events) control.dispatchEvent(new Event(event, { bubbles: true }));
      return true;
    }, selector, value, events), selector + ' enabled');
  }

  async function rangeFraction(selector, fraction) {
    const value = await dom((selector, fraction) => {
      const control = document.querySelector(selector);
      return Number(control.min) + fraction * (Number(control.max) - Number(control.min));
    }, selector, fraction);
    await setValue(selector, value);
  }

  async function groundFill(cell, description, accepts = ([r, g, b]) => r - b > 45 && g - b > 14) {
    const point = await dom(([x, y]) => window.__rustySitesQa.groundPoint(x, y), cell);
    assert(point && Number.isFinite(point.x) && Number.isFinite(point.y), description + ' projected cell center');
    const clip = { x: Math.round(point.x) - 2, y: Math.round(point.y) - 2, width: 5, height: 5, scale: 1 };
    const { data } = await cdp('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: false });
    const samples = await dom(async (data) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const rgb = [];
      for (let offset = 0; offset < pixels.length; offset += 4) rgb.push([...pixels.slice(offset, offset + 3)]);
      return rgb;
    }, data);
    const colored = samples.filter(accepts);
    assert(colored.length >= 5,
      description + ' displays filled cell pixels at the projected center: ' + JSON.stringify(samples));
    return { point, samples, colored: colored.length };
  }

  async function pickPoint(project, matches, description) {
    const attempts = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      // The zoom control animates. Wait for the last camera frames before
      // projecting a small cell and sending the real pointer click.
      await dom(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
      const point = await project();
      assert(point && Number.isFinite(point.x) && Number.isFinite(point.y), description + ' has a projected point');
      const onCanvas = await dom(({ x, y }) => document.elementFromPoint(x, y)?.matches('.maplibregl-canvas'), point);
      assert(onCanvas, description + ' is visible inside the map canvas');
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, buttons: 0 });
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
      try {
        return await waitFor(async () => {
          const state = await snapshot();
          return state?.ready && matches(state) ? state : null;
        }, description, 0.75);
      } catch (error) {
        const state = await snapshot();
        attempts.push({ point, pickedCube: state.pickedCube, pin: state.pin, camera: state.camera });
        if (attempt === 2) {
          console.error(description, attempts);
          throw error;
        }
      }
    }
  }

  const cubePoint = (cube) => dom((cube) => window.__rustySitesQa.cubePoint(...cube.slice(0, 3)), cube);

  async function dragMap(from, to, button = 'right') {
    const buttons = button === 'right' ? 2 : 1;
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button, buttons, clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, buttons });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button, buttons: 0, clickCount: 1 });
  }

  // Both fixtures use percentage readings and a fixed 0�200 color scale here.
  async function checkVisibleRange() {
    const original = await ready('Unfiltered cells', state => state.visibleCount > 0);
    const drag = async (name, fraction) => {
      const { x, y, width } = await dom(name => {
        const track = document.querySelector('[data-site-track]').getBoundingClientRect();
        const rect = document.querySelector('[data-site-' + name + ']').getBoundingClientRect();
        const x = name === 'track' ? track.x + track.width * .8 : rect.x + rect.width / 2;
        return { x, y: rect.y + rect.height / 2, width: track.width };
      }, name);
      const mouse = (type, offset, buttons) => cdp('Input.dispatchMouseEvent', {
        type, x: x + offset, y, button: buttons || type === 'mouseReleased' ? 'left' : 'none', buttons, clickCount: 1,
      });
      await mouse('mouseMoved', 0, 0);
      await mouse('mousePressed', 0, 1);
      for (let i = 1; i <= 8; i++) await mouse('mouseMoved', width * fraction * i / 8, 1);
      await mouse('mouseReleased', width * fraction, 0);
      const { low, high, ramp } = await legend();
      return { low: parseFloat(low), high: parseFloat(high), ramp };
    };
    const lower = await drag('lower', .7);
    assert(Math.abs(lower.low - 140) < 2 && lower.high === 200);
    await ready('Lower threshold hides percentage cells', state => state.visibleCount === 0);
    const upper = await drag('upper', -.1);
    assert(Math.abs(upper.high - 180) < 2 && upper.low === lower.low);
    const band = await drag('track', -.55);
    assert(Math.abs(band.low - 30) < 2 && Math.abs(band.high - 70) < 2);
    assert.equal(band.ramp, lower.ramp);
    if (original.view === 'combined') await ready('Band includes the 55% cell', state => state.visibleCount === 1);
    await screenshot(original.view + '-visible-range');
    assert.equal((await drag('lower', -.2)).low, 0);
    assert.equal((await drag('upper', .7)).high, 200);
    const restored = await ready('Full range restores cells', state => state.visibleCount === original.visibleCount);
    assert.deepEqual(restored.cells, original.cells);
    assert.equal(restored.volumeQueryCount, original.volumeQueryCount);
    assertObservations(await legend(), { low: '0 %', high: '200 %' }, 'Full range');
    return { lower, upper, band, restored: restored.visibleCount };
  }

  const mapBounds = () => dom(() => {
    const canvas = document.querySelector('[data-sites] .maplibregl-canvas');
    const { x, y } = canvas.getBoundingClientRect();
    return { x, y, width: canvas.clientWidth, height: canvas.clientHeight };
  });

  async function checkFit(expected, description) {
    const { x, y, width, height } = await mapBounds();
    const center = { x: x + width / 2, y: y + height / 2 };
    await dragMap(center, { x: center.x + 55, y: center.y + 30 }, 'left');
    await ready(description + ' panned', (state) => Math.abs(state.camera.center[0] - expected.center[0]) > 1e-6);
    await click('[data-site-fit]');
    const fitted = await ready(description + ' fit restored', (state) =>
      Math.abs(state.camera.center[0] - expected.center[0]) <= 1e-7);
    assertObservations(fitted.camera, expected, description + ' camera after Fit site', 1e-6);
    return fitted.camera;
  }

  async function generate(expected) {
    const start = performance.now();
    await button('Generate heatmap');
    const state = await ready('generated Combined ground cells', (state) =>
      state.view === 'combined' && state.displayMode === '2d' && state.cells.length === expected);
    return { state, readyMs: performance.now() - start };
  }

  async function withHeldSiteResponse(command, exercise, invalidGrid = false) {
    // Let the packaged backend run. Hold delivery so the UI remains busy
    // across rendered frames even when a synthetic recording is tiny.
    await dom((command, invalidGrid) => {
      const endpoint = window.__TAURI_INTERNALS__.convertFileSrc(command, 'ipc');
      const fetch = window.fetch;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let claimed = false;
      const held = window.__heldSiteResponse = {
        finish() {
          window.fetch = fetch;
          release();
          delete window.__heldSiteResponse;
        },
      };
      window.fetch = (resource, init) => {
        if (resource !== endpoint || claimed) return fetch(resource, init);
        claimed = true;
        if (invalidGrid) {
          const body = JSON.parse(init.body);
          body.query.edge = 3;
          init = { ...init, body: JSON.stringify(body) };
        }
        return fetch(resource, init).then(async reply => {
          held.status = reply.headers.get('Tauri-Response');
          await gate;
          return reply;
        });
      };
    }, command, invalidGrid);
    try {
      const received = () => waitFor(() => dom(() => window.__heldSiteResponse.status),
        command + ' returned from the packaged backend');
      await exercise(received);
    } finally {
      await dom(() => window.__heldSiteResponse.finish());
    }
  }

  async function visibleProgress(expected) {
    const state = await dom(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      const bar = document.querySelector('[data-site-progress]');
      resolve({
        shown: bar.getBoundingClientRect().height > 0,
        indeterminate: bar.matches('progress:indeterminate'),
        name: document.getElementById(bar.getAttribute('aria-labelledby'))?.textContent,
        busy: document.querySelector('[data-site-map]').getAttribute('aria-busy'),
      });
    }))));
    assert.deepEqual(state, { shown: true, indeterminate: true, name: expected, busy: 'true' });
    return state;
  }

  async function progressCleared() {
    assert(await dom(() => document.querySelector('[data-site-progress]').hidden &&
      document.querySelector('[data-site-map]').getAttribute('aria-busy') === 'false'),
    'Task progress clears after completion or failure');
  }

  const filterStatus = () => dom(() => {
    const generate = document.querySelector('[data-site-generate]');
    return {
      disabled: generate.disabled,
      button: generate.textContent,
      status: document.querySelector('[data-site-status]').innerText,
      notice: document.querySelector('[data-site-notice]').hidden ? '' : document.querySelector('[data-site-message]').innerText,
    };
  });

  async function invalidFilters(reason, previousCells = []) {
    const state = await filterStatus();
    assert.equal(state.disabled, true, 'Invalid filters disable generation');
    assert.equal(state.button, 'Generate heatmap');
    assert.match(state.status, reason);
    assert.equal(state.status.includes('Showing the heatmap from the last valid run.'), previousCells.length > 0);
    assert.doesNotMatch(state.status + state.notice, /Generate Heatmap|generate a heatmap/i);
    assert.deepEqual((await snapshot()).cells, previousCells, 'Invalid filters preserve the last rendered cells');
    await progressCleared();
    return state.status;
  }

  async function readyGrid(edge, expectedCells) {
    const state = await ready(`generated Combined ${edge} m grid`, state =>
      state.view === 'combined' && state.displayMode === '2d' && state.cells.length === expectedCells.length);
    const feet = edge === 2 ? '6.56 ft' : '16.4 ft';
    assert((await dom(() => document.querySelector('[data-site-status]').textContent)).includes(`${feet} cell`));
    assertObservations(state.cells, expectedCells, `visible Combined ${edge} m cells`);
    await progressCleared();
    return state;
  }

  await button('Library');
  await browser.pick('Open library', input.root);
  await waitFor(() => dom(() => document.querySelector('[data-library-status]')?.textContent.match(/\d+ logs? ·/)),
    'native library picker returned and browsing is ready');
  await button('Site maps');
  await select(controls.site, String(siteId));
  evidence.site = await dom((selector) => ({ notes: document.querySelector(selector)?.value }), controls.notes);
  assert.equal(evidence.site.notes, input.manifest.site.notes);
  await click(controls.heatmapView);
  await select(controls.channel, input.manifest.channel);
  evidence.sidebar = await dom(() => {
    const control = name => document.querySelector(`[data-site-${name}]`);
    const order = ['heatmap-view', 'select', 'channel', 'from', 'grid', 'generate', 'normalization-settings', 'display-settings'];
    return {
      positions: order.map(name => control(name).getBoundingClientRect().top),
      heatmapActive: control('heatmap-view').getAttribute('aria-pressed'),
      historyActive: control('history-view').getAttribute('aria-pressed'),
      normalizationOpen: control('normalization-settings').open,
      displayOpen: control('display-settings').open,
    };
  });
  assert.deepEqual(evidence.sidebar.positions, [...evidence.sidebar.positions].sort((a, b) => a - b));
  assert.equal(evidence.sidebar.heatmapActive, 'true');
  assert.equal(evidence.sidebar.historyActive, 'false');
  assert.equal(evidence.sidebar.normalizationOpen, false);
  assert.equal(evidence.sidebar.displayOpen, false);
  await click(controls.displaySettings + ' summary');

  const validation = evidence.filterValidation = {};
  await setValue(controls.to, '2026-10-01', ['input']);
  await setValue(controls.from, '2026-10-02', ['input']);
  validation.beforeFirstResult = await invalidFilters(/From must be on or before To/);

  const timings = evidence.generation = { ground: [], volume: [] };
  const broadScope = reference.generation;
  for (let index = 0; index < broadScope['2d'].length; index++) {
    await setValue(controls.from, '2025-05-12');
    await setValue(controls.to, '2026-10-01');
    const ground = await generate(broadScope['2d'][index].occupied);
    timings.ground.push({ readyMs: ground.readyMs, occupied: ground.state.cells.length });
    const start = performance.now();
    await select(controls.display, '3d');
    const volume = await ready('generated Combined cubes', (state) =>
      state.displayMode === '3d' && state.cubes.length === broadScope['3d'][index].occupied);
    timings.volume.push({ readyMs: performance.now() - start, occupied: volume.cubes.length,
      queryCount: volume.volumeQueryCount, reused: volume.volumeReused });
    assert.equal(volume.volumeReused, index > 0, 'Repeated 3D requests reuse the same volume');
    assert.equal(volume.volumeQueryCount, timings.volume[0].queryCount, 'No extra volume query for a cached result');
    await select(controls.display, '2d');
    await ready('returned Combined data', (state) => state.displayMode === '2d');
  }

  await setValue(controls.from, '2026-01-01');
  await setValue(controls.to, '2026-01-01');
  const progressEvidence = evidence.progress = {};
  await withHeldSiteResponse('site_combined', async received => {
    await button('Generate heatmap');
    assert.equal(await received(), 'ok');
    progressEvidence.manual = await visibleProgress('Generating heatmap…');
    await screenshot('combined-progress');
    for (const edge of [2, 5, 2]) await setValue(controls.grid, edge);
    progressEvidence.replacement = await visibleProgress('Generating heatmap…');
  });
  const newest = await readyGrid(2, reference.combined.weighted2.ground.cells);
  progressEvidence.latestCells = newest.cells;
  await withHeldSiteResponse('site_combined', async received => {
    await setValue(controls.grid, 5);
    assert.equal(await received(), 'error');
    progressEvidence.failed = await visibleProgress('Generating heatmap…');
  }, true);
  progressEvidence.failureMessage = await waitFor(() => dom(() => {
    const message = document.querySelector('[data-site-message]').textContent;
    return message.includes('Choose a 2 m or 5 m grid.') && message;
  }), 'Combined generation failure');
  await progressCleared();
  assert.deepEqual((await snapshot()).cells, [], 'A failed grid change clears the obsolete grid');
  await button('Generate heatmap');
  const weighted = await readyGrid(5, reference.combined.weighted5.ground.cells);
  await setValue(controls.to, '2026-01-31');
  await withHeldSiteResponse('site_combined', async received => {
    await button('Generate heatmap');
    assert.equal(await received(), 'ok');
    await visibleProgress('Generating heatmap…');
    await setValue(controls.from, '2026-02-01', ['input']);
    validation.duringGeneration = await invalidFilters(/From must be on or before To/, weighted.cells);
    await screenshot('combined-invalid-date-last-run');
  });
  await dom(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  validation.afterCancelledResponse = await invalidFilters(/From must be on or before To/, weighted.cells);
  assert.equal(await dom(selector => document.querySelector(selector).value, controls.channel), input.manifest.channel);
  await setValue(controls.from, '2026-01-01', ['input']);
  await setValue(controls.to, '2026-01-01', ['input']);
  const corrected = await filterStatus();
  assert.equal(corrected.disabled, false);
  assert.match(corrected.status, /Generate heatmap to apply them\. Showing the heatmap from the last valid run\./);
  await button('Generate heatmap');
  await readyGrid(5, reference.combined.weighted5.ground.cells);
  const combinedCamera = reference.browser.combinedWeighted.camera;
  assertObservations(weighted.camera, combinedCamera, 'Combined default camera', 1e-6);
  const combinedFit = await checkFit(combinedCamera, 'Combined ground');
  const automatic = await legend();
  const basicHeader = await resultHeader();
  assert.equal(basicHeader.site, input.manifest.site.name);
  assert.equal(basicHeader.measurement, input.manifest.channel + ' · 2 recordings');
  assert.equal(basicHeader.normalized, false);
  assert(basicHeader.scale.every(value => value.endsWith(' %')));
  await click(controls.displaySettings + ' summary');
  await screenshot('combined-2d');
  await click(controls.displaySettings + ' summary');
  const weightedFill = await groundFill(weighted.cells[0], 'Combined 5 m cell');
  await click(controls.autoRange);
  await setValue(controls.colorMin, 0);
  await setValue(controls.colorMax, 200);
  await rangeFraction(controls.opacity, 0.54);
  const manual = await legend();
  assertObservations(manual, { low: '0 %', high: '200 %', opacity: '54%' }, 'visible manual scale and opacity');
  assert.notDeepEqual([manual.low, manual.high], [automatic.low, automatic.high], 'Manual limits update the legend');
  await ready('manual color range drawn', (state) => state.cells.length === 1);
  evidence.combinedRange = await checkVisibleRange();
  const manualFill = await groundFill(weighted.cells[0], 'Combined cell with manual range',
    ([r, g]) => r - g >= 30);
  await click(controls.reverse);
  const reversed = await legend();
  assert.notEqual(reversed.ramp, manual.ramp, 'Reverse changes the palette direction');
  await ready('reverse palette drawn', (state) => state.cells.length === 1);
  const reversedFill = await groundFill(weighted.cells[0], 'Combined cell with reversed palette',
    ([r, g]) => g - r >= 12);
  await setValue(controls.colorMax, -1);
  assert.equal(await dom(() => document.querySelector('[data-site-range-error]').hidden), false);
  assert.equal((await legend()).high, '200 %', 'An invalid range leaves the last valid range active');
  await setValue(controls.colorMax, 200);
  await click(controls.reverse);
  await rangeFraction(controls.opacity, 0.72);
  await setValue(controls.grid, 2);
  await readyGrid(2, reference.combined.weighted2.ground.cells);
  await setValue(controls.grid, 5);
  await readyGrid(5, reference.combined.weighted5.ground.cells);
  assert.equal(await checked(controls.autoRange), false);
  assertObservations(await legend(), { low: '0 %', high: '200 %' }, 'Fixed scale survives grid regeneration');
  await click(controls.normalizationSettings + ' summary');
  await click(controls.normalize);
  await select(controls.reference, input.manifest.reference);
  await select(controls.normalizationMode, 'ratio');
  assert.equal(await checked(controls.autoRange), false, 'Editing filters keeps the displayed result on its fixed scale');
  const { state: normalized } = await generate(1);
  assertObservations(normalized.cells, reference.combined.ratio5.ground.cells, 'visible normalized Combined cells');
  assert.equal(await checked(controls.autoRange), true, 'New normalized readings get their own scale');
  assert.match(await notice('[data-site-range-notice]'), /auto range/i);
  const ratioHeader = await resultHeader();
  assert.equal(ratioHeader.site, basicHeader.site);
  assert.equal(ratioHeader.measurement, basicHeader.measurement);
  assert.equal(ratioHeader.normalized, true);
  assert.match(ratioHeader.normalization, /^Ratio · .* ÷ clamp\(/);
  assert(ratioHeader.normalization.includes(input.manifest.reference));
  assert(ratioHeader.scale.every(value => value.endsWith(' %/mW')));
  await click(controls.normalizationSettings + ' summary');
  await click(controls.displaySettings + ' summary');
  await screenshot('combined-normalized-2d');
  await click(controls.displaySettings + ' summary');
  await click(controls.normalizationSettings + ' summary');
  await select(controls.display, '3d');
  const normalized3d = await ready('normalized GPS volume', (state) => state.displayMode === '3d' && state.cubes.length === reference.combined.ratio5.gps.cubes.length);
  assertObservations(normalized3d.cubes, reference.combined.ratio5.gps.cubes, 'visible normalized Combined volume');
  const { pitch, bearing } = reference.browser.volumeRepeat.camera;
  assertObservations(normalized3d.camera, { pitch, bearing }, 'Combined default 3D camera', 1e-6);
  await select(controls.display, '2d');
  const restored = await ready('restored normalized Combined ground', (state) => state.displayMode === '2d');
  assertObservations(restored.camera, normalized.camera, 'Combined ground camera restored');
  assertObservations(restored.cells, normalized.cells, 'Combined ground cells restored');
  await click(controls.referenceAuto);
  await setValue(controls.referenceMin, 25);
  await setValue(controls.referenceMax, 20, ['input']);
  validation.manualReference = await invalidFilters(/Reference max must be greater than Reference min/, normalized.cells);
  await setValue(controls.referenceMax, 40, ['input']);
  assert.equal((await filterStatus()).disabled, false);
  const { state: clamped } = await generate(1);
  assertObservations(clamped.cells, reference.combined.ratioClamped5.ground.cells, 'visible clamped ratio');
  await setValue(controls.to, '2026-01-31');
  await setValue(controls.to, '2026-01-01');
  assert.equal(await checked(controls.referenceAuto), false, 'Rebuilding options retained the fixed reference range');
  assert.deepEqual(await dom(() => ['min', 'max'].map(end =>
    document.querySelector(`[data-site-reference-${end}]`).valueAsNumber)), [25, 40]);
  await select(controls.reference, input.manifest.peer);
  assert.equal(await checked(controls.referenceAuto), true, 'A different reference gets automatic bounds');
  assert.match(await notice('[data-site-reference-notice]'), /auto reference range/i);
  await select(controls.reference, input.manifest.reference);
  await select(controls.normalizationMode, 'difference');
  const { state: difference } = await generate(1);
  assertObservations(difference.cells, reference.combined.difference5.ground.cells, 'visible difference');
  const differenceHeader = await resultHeader();
  await select(controls.normalizationMode, 'db_power');
  assert.equal(await dom(() => document.querySelector('[data-site-generate]').disabled), true);
  const incompatibleSource = await notice('[data-site-status]');
  assert.match(incompatibleSource, /source channel measured in dB or dBm/);
  assert.deepEqual((await snapshot()).cells, difference.cells, 'Invalid correction preserves the last generated cells');
  assert.deepEqual(await resultHeader(), differenceHeader, 'The result header keeps describing the previous map');
  await screenshot('combined-power-correction-invalid-source');
  evidence.combined = { weighted, combinedFit, normalized, normalized3d, restored, clamped, basicHeader, ratioHeader,
    transforms: { difference: difference.cells, incompatibleSource },
    color: { automatic, manual, reversed, weightedFill, manualFill, reversedFill } };

  await click(controls.normalize);
  await select(controls.channel, 'GPS alt(ft)');
  await setValue(controls.grid, 2);
  await readyGrid(2, reference.combined.recordedFeet2.ground.cells);
  await select(controls.display, '3d');
  const feetMetric = await ready('Raw feet readings plotted within the original metre bins', (state) =>
    state.displayMode === '3d' && state.cubes.length === reference.combined.recordedFeet2.gps.cubes.length);
  assertObservations(feetMetric.cubes, reference.combined.recordedFeet2.gps.cubes, 'Raw 100 ft and 110 ft cell values');
  await pickPoint(() => cubePoint(feetMetric.cubes[1]), (state) => state.pickedCube?.[3] === 110,
    'original feet unit shown in the inspected cube');
  const feetReadout = await visibleInspection();
  assert.match(feetReadout, /110 ft/);
  assert.match(feetReadout, /104\.99 to 111\.55 ft/);
  assert.match(feetReadout, /East .* ft · North .* ft/);
  await click('[data-nav="settings"]');
  await select('[data-unit="altitude"]', 'm');
  await select('[data-unit="distance"]', 'auto-m');
  await button('Site maps');
  const metric = await ready('Recovered the same inspected cube in metric units', state => state.pickedCube?.[3] === 110);
  const metricReadout = await visibleInspection();
  assert.match(metricReadout, /32 to 34 m/);
  assert.match(metricReadout, /33\.5 m/);
  assert.match(metricReadout, /GPS alt\(m\)/);
  assert.match(metricReadout, /East .* m · North .* m/);
  assert((await resultHeader()).scale.every(value => value.endsWith(' m')));
  assert.deepEqual(metric.cubes, feetMetric.cubes, 'Display units never move or re-bin the readings');
  assert.equal(metric.volumeQueryCount, feetMetric.volumeQueryCount);
  assert.equal(await dom(() => document.querySelector('[data-site-grid]').selectedOptions[0].text), '2 m');
  await click('[data-nav="settings"]');
  await click('[data-restore-units]');
  await button('Site maps');
  await ready('Original cube stays selected after restoring defaults', state => state.pickedCube?.[3] === 110);
  assert.equal(await visibleInspection(), feetReadout);
  await select(controls.display, '2d');
  await setValue(controls.to, '2026-02-02');
  await setValue(controls.from, '2026-02-01');
  await select(controls.channel, input.manifest.channel);
  await generate(reference.combined.altitude2.ground.cells.length);
  await select(controls.display, '3d');
  const initialScale = await ready('2 m GPS volume at true scale', (state) =>
    state.displayMode === '3d' && state.verticalScale === 1 && state.heightSource === 'gps');
  // Match the reference's inspection zoom and keep the raised 5x geometry inside the map.
  await button('Zoom out', '[data-site-map] button');
  const trueScale = await ready('zoomed Combined inspection volume', (state) =>
    Math.abs(state.camera.zoom - (initialScale.camera.zoom - 1)) <= 0.001);
  assertObservations(trueScale.cubes, reference.combined.altitude2.gps.cubes, 'visible irregular GPS height cubes');
  assertObservations(trueScale.coverage, reference.combined.altitude2.gps.coverage, 'visible GPS height coverage');
  const cube = trueScale.cubes.find((cell) => cell[2] === 16);
  assert(cube, '110 ft reading appears in the 32 to 34 m band');
  const pick = await pickPoint(() => cubePoint(cube), (state) => state.pickedCube?.[2] === 16,
    'true-size cuboid inspected at its projected center');
  assertObservations(pick.pickedBand, { base: 32, top: 34, renderedBase: 32, renderedTop: 34 }, '1× picked height band');
  await screenshot('combined-3d-true-scale');
  await click(controls.verticalScale);
  const exaggerated = await ready('5× altitude scale', (state) => state.verticalScale === 5);
  const highPick = await pickPoint(() => cubePoint(cube), (state) => state.pickedCube?.[2] === 16,
    'exaggerated cuboid inspected');
  assertObservations(highPick.pickedBand, { base: 32, top: 34, renderedBase: 160, renderedTop: 170 }, '5× picked height band');
  await screenshot('combined-3d-exaggerated');
  assertObservations(exaggerated.cubes, trueScale.cubes, 'Altitude toggle preserves numeric cube bins');
  const trueInterval = (input.manifest.splitFeet.recorded[1] - input.manifest.splitFeet.recorded[0]) * 0.3048;
  const renderedScale = (highPick.pickedBand.renderedTop - highPick.pickedBand.renderedBase) /
    (highPick.pickedBand.top - highPick.pickedBand.base);
  const rawRise = { true: trueInterval, exaggerated: trueInterval * renderedScale };
  assertObservations(rawRise, { true: input.manifest.splitFeet.trueMetres, exaggerated: input.manifest.splitFeet.fiveTimesMetres },
    '10 ft interval in the renderer transform, separate from grid quantization');
  await select(controls.height, 'altitude');
  const barometric = await ready('barometric height source', (state) => state.heightSource === 'altitude');
  assertObservations(barometric.cubes, reference.combined.altitude2.altitude.cubes, 'barometric height bands');
  evidence.altitude = { feetReadout, metricReadout, trueScale, pick, exaggerated, highPick, rawRise, barometric };
  await screenshot('combined-altitude');

  await select(controls.display, '2d');
  await setValue(controls.from, '2026-01-31');
  await setValue(controls.to, '2026-02-02');
  const { groupedChannel, groupedReference } = input.manifest;
  const groupOptions = (selector, name) => dom((selector, name) => [...document.querySelector(selector).options]
    .filter(option => option.value === name || option.value.startsWith(name + '.'))
    .map(option => [option.value, option.textContent]), selector, name);
  const sourceOptions = await groupOptions(controls.channel, groupedChannel);
  assert.deepEqual(sourceOptions, [[groupedChannel, `${groupedChannel} — 2/3 logs`]],
    'Combined channel lists a single option and counts the overlapping recording once');
  await select(controls.channel, groupedChannel);
  await setValue(controls.grid, 5);
  const readings = (cells) => cells.map(cell => cell.slice(2));
  const grouped = await ready('Combined grouped channels at 5 m', state => state.cells.length === 2);
  assert.deepEqual(readings(grouped.cells), [[20, 2, 1], [80, 3, 1]],
    'Combined cells include overlapping variants and the suffix-only recording');
  await click(controls.normalize);
  const referenceOptions = await groupOptions(controls.reference, groupedReference);
  assert.deepEqual(referenceOptions, [[groupedReference, `${groupedReference} — 2/2 source logs`]]);
  await select(controls.reference, groupedReference);
  await select(controls.normalizationMode, 'difference');
  const { state: groupedNormalized } = await generate(2);
  assert.deepEqual(readings(groupedNormalized.cells), [[14, 2, 1], [70, 3, 1]]);
  await select(controls.display, '3d');
  await select(controls.height, 'gps');
  const groupedVolume = await ready('normalized duplicate channel volume', (state) =>
    state.displayMode === '3d' && state.heightSource === 'gps' && state.cubes.length === 3);
  assert.deepEqual(groupedVolume.cubes.map(cube => cube.slice(3)), [[14, 2, 1], [70, 2, 1], [70, 1, 1]]);
  await select(controls.display, '2d');
  await click(controls.normalize);
  await setValue(controls.from, '2026-02-02');
  const suffixOnlyOptions = await groupOptions(controls.channel, groupedChannel);
  assert.deepEqual(suffixOnlyOptions, [[groupedChannel, `${groupedChannel} — 1/1 logs`]]);
  const { state: suffixOnly } = await generate(1);
  assert.deepEqual(readings(suffixOnly.cells), [[80, 3, 1]]);
  evidence.groupedChannels = { sourceOptions, referenceOptions, suffixOnlyOptions, cells: grouped.cells,
    normalizedCells: groupedNormalized.cells, normalizedCubes: groupedVolume.cubes, suffixOnlyCells: suffixOnly.cells };

  await withHeldSiteResponse('site_history', async received => {
    await click(controls.historyView);
    assert.equal(await received(), 'ok');
    progressEvidence.history = await visibleProgress('Preparing reception history…');
  });
  await select(controls.aircraft, 'Aether Glider');
  await select(controls.link, '2.4 GHz + 900 MHz');
  await select(controls.historyChannel, input.manifest.channel);
  await select(controls.historyGrid, '5');
  const initial = await ready('daily History data', (state) => state.view === 'history' && state.displayMode === '2d');
  assert(await dom(() => document.querySelector('[data-site-history-view]').getAttribute('aria-pressed') === 'true' &&
    document.querySelector('[data-site-normalization-settings]').hidden &&
    document.querySelector('[data-site-combined]').hidden &&
    document.querySelector('[data-site-display-settings]').open), 'History shows its filters and preserves Display settings expansion');
  await progressCleared();
  assertObservations(initial.periods, reference.browser.historyVolume.periods, 'Daily periods');
  const bounds = await mapBounds();
  const [west, east, south, north] = reference.history.siteBounds;
  const meters = Math.PI * 6371008.8 / 180;
  const [latitude, longitude] = reference.history.center;
  const metersLongitude = meters * Math.cos(latitude * Math.PI / 180);
  const centerX = (west + east) / 2;
  const centerY = (south + north) / 2;
  const scale = Math.min(bounds.width / Math.max(60, (east - west + 5) * 1.16),
    bounds.height / Math.max(60, (north - south + 5) * 1.16));
  const expectedFit = {
    center: [longitude + centerX / metersLongitude, latitude + centerY / meters],
    zoom: Math.log2(scale * metersLongitude * 360 / 512), pitch: 0, bearing: 0,
  };
  assertObservations(initial.camera, expectedFit, 'History default camera from reference fixed origin and extent', 1e-6);
  const historyFit = await checkFit(expectedFit, 'History ground');
  const expectedOrigin = {
    x: bounds.x + bounds.width / 2 - centerX * scale,
    y: bounds.y + bounds.height / 2 + centerY * scale,
  };
  const projectedOrigin = await waitFor(async () => {
    const point = await dom(() => window.__rustySitesQa.groundPoint(0, 0));
    return point && Math.abs(point.x - expectedOrigin.x) <= 0.5 && Math.abs(point.y - expectedOrigin.y) <= 0.5
      ? point : null;
  }, 'History renders the fixed grid origin after Fit site');
  await rangeFraction(controls.scrub, 0.5 / (initial.periods.length - 1));
  const blend = await ready('fractional History scrub', (state) => state.position === 0.5);
  assert.equal(blend.periodLabel, reference.browser.blend.label);
  await click(controls.next);
  assert.equal((await snapshot()).periodLabel, '2026-01-31');
  await click(controls.previous);
  assert.equal((await snapshot()).periodLabel, '2026-01-01');
  await select(controls.date, '2026-01-31');
  const pinned = await pickPoint(() => dom(() => window.__rustySitesQa.groundPoint(0, 0)),
    (state) => state.pin?.x === 0 && state.pin?.y === 0, 'History ground cell pinned');
  assertObservations(pinned.trend.map(({ points }) => points), reference.browser.pinTrend.points, 'Pinned per-link trends');
  await click(controls.carry);
  await select(controls.halfLife, '30');
  const revisit = await ready('Half-life carry updates the pinned cell', (state) => state.revisit?.value === 37.5);
  assertObservations(revisit.revisit, reference.browser.historyCarry.revisit, 'Carried value at revisit');
  await screenshot('history-pinned-january');
  const pinnedFill = await groundFill([0, 0], 'History January ground cell');
  const historyOpacity = await dom((selector) => document.querySelector(selector).valueAsNumber, controls.opacity);
  const meanPixel = async (name) => {
    const { samples } = await groundFill([0, 0], name, () => true);
    // The 5×5 clip starts two pixels above and left of the rounded projection.
    // The 2×2 straddling that point stays inside the pin's antialiased outline.
    assert.equal(samples.length, 25, name + ' 5×5 ground sample');
    const interior = [1, 2].flatMap(y => [1, 2].map(x => samples[y * 5 + x]));
    return [0, 1, 2].map(channel => interior.reduce((sum, pixel) => sum + pixel[channel], 0) / interior.length);
  };
  const shortFreshPixel = await meanPixel('January 31 with a 30-day half-life');
  await setValue(controls.opacity, 0);
  await ready('History transparent baseline', (state) => state.position === 1);
  const basePixel = await meanPixel('January 31 without overlay');
  await setValue(controls.opacity, historyOpacity);
  const seekQuarter = () => rangeFraction(controls.scrub, 1.25 / (initial.periods.length - 1));
  const elapsedDays = (Date.parse('2026-09-01') - Date.parse('2026-01-31')) / 86400000 / 4;
  const paintedAge = async (halfLife, direction, freshPixel) => {
    const state = await ready('History elapsed-time fade', (state) =>
      state.position === 1.25 && state.revisit?.lastSeen === '2026-01-31');
    assert.equal(state.periodLabel, '2026-03-25');
    const pixel = await meanPixel(halfLife + '-day half-life, ' + direction);
    // A different half-life also changes the weighted value and therefore the fresh color.
    const contrast = freshPixel.map((value, index) => value - basePixel[index]);
    const contrastSquared = contrast.reduce((sum, value) => sum + value ** 2, 0);
    assert(contrastSquared > 2500, 'The fresh overlay is measurable against the basemap');
    const opacity = pixel.reduce((sum, value, index) =>
      sum + (value - basePixel[index]) * contrast[index], 0) / contrastSquared;
    assert(Math.abs(opacity - 2 ** (-elapsedDays / halfLife)) < 0.04,
      `Expected ${halfLife}-day decay after ${elapsedDays} days, measured ${opacity}`);
    return { pixel, opacity };
  };
  await seekQuarter();
  const shortForward = await paintedAge(30, 'forward', shortFreshPixel);
  await select(controls.date, '2026-09-01');
  await seekQuarter();
  const shortBackward = await paintedAge(30, 'backward', shortFreshPixel);
  assertObservations(shortBackward, shortForward, 'Short decay agrees in both directions');
  await select(controls.halfLife, '365');
  await ready('Changing half-life retains the scrub date', (state) => state.position === 1.25);
  await select(controls.date, '2026-01-31');
  await ready('January 31 with a 365-day half-life', (state) => state.position === 1);
  const longFreshPixel = await meanPixel('January 31 with a 365-day half-life');
  await select(controls.date, '2026-09-01');
  await seekQuarter();
  const longBackward = await paintedAge(365, 'backward', longFreshPixel);
  await select(controls.date, '2026-01-31');
  await seekQuarter();
  const longForward = await paintedAge(365, 'forward', longFreshPixel);
  assertObservations(longForward, longBackward, 'Long decay agrees in both directions');
  const fade = { elapsedDays, shortFreshPixel, longFreshPixel, basePixel, shortForward, shortBackward, longForward, longBackward };
  await select(controls.halfLife, '30');
  await select(controls.date, '2026-09-01');
  const carried = await ready('Retained History cell after September', (state) => state.revisit?.carried);
  assertObservations(carried.revisit, reference.browser.historyCarry.later, 'Carried cell last-seen date');
  await screenshot('history-pinned-september');
  await select(controls.grain, 'month');
  const monthly = await ready('Monthly History periods', (state) => state.periods[0] === '2026-01');
  assertObservations(monthly.periods, reference.browser.monthly.periods, 'Monthly periods');
  await select(controls.grain, 'day');
  await click(controls.carry);
  await select(controls.date, '2026-01-31');

  await select(controls.basemap, 'offline');
  await select(controls.display, '3d');
  const history3d = await ready('History offline volume', (state) => state.displayMode === '3d' && state.cubes.length === 1);
  assertObservations(history3d.coverage, reference.browser.historyVolume.volumeCoverage, 'History usable height coverage');
  const historyCamera = reference.browser.historyVolume.volume.camera;
  assertObservations(history3d.camera, { pitch: historyCamera.pitch, bearing: historyCamera.bearing },
    'History default volume camera', 1e-6);
  assertObservations(history3d.tileSources, [], 'History offline grid has no tile source');
  await screenshot('history-volume');
  await click(controls.carry);
  const carried3d = await ready('History aged GPS cube after the revisit', (state) =>
    state.cubes.some((cell) => cell[2] === 6 && cell[3] === reference.browser.volumeCarry.revisit.value));
  assert.match(await visibleInspection(), /98\.43–114\.83 ft · 40 % · 2026-01-31/);
  await select(controls.date, '2026-09-01');
  const carried3dLater = await ready('History retains the aged cube after panning time', (state) =>
    state.position === 2 && state.cubes.some((cell) => cell[2] === 6 && cell[6] === '2026-01-31'));
  await click(controls.carry);
  await select(controls.date, '2026-01-31');
  const beforePlayback = await ready('January History volume before playback', (state) =>
    state.displayMode === '3d' && state.position === 1 && state.cubes.length === 1);
  const mapCenter = await dom(() => {
    const bounds = document.querySelector('[data-sites] .maplibregl-canvas').getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  });
  await dragMap(mapCenter, { x: mapCenter.x + 44, y: mapCenter.y + 31 });
  const rotated = await ready('Pointer drag rotates History', (state) =>
    Math.abs(state.camera.bearing - beforePlayback.camera.bearing) >= 1);
  await select(controls.basemap, 'imagery');
  await rangeFraction(controls.imageryOpacity, 0.41);
  const imageryPixels = async () => {
    const pixels = await mapPixels(browser, '[data-sites] .maplibregl-canvas');
    const count = pixels.filter(([r, g, b]) => r - g > 60 && b - g > 60).length;
    return count >= 5 ? count : null;
  };
  const warmed = await ready('History synthetic imagery selected', (state) =>
    state.basemap === 'imagery' && state.imageryOpacity === 0.41);
  const warmImageryPixels = await waitFor(imageryPixels, 'Visible synthetic imagery pixels');
  assert(provider.counts.imagery > 0, 'Synthetic imagery provider was contacted while warming');
  await select(controls.basemap, 'offline');
  await ready('History grid active', (state) => state.basemap === 'offline' && !state.tileSources.length);
  const onlineRequests = provider.counts.imagery;
  provider.setOffline();
  await select(controls.basemap, 'imagery');
  const cached = await ready('History cached imagery selected with provider disabled', (state) =>
    state.basemap === 'imagery');
  const cachedImageryPixels = await waitFor(imageryPixels, 'Visible cached imagery pixels');
  evidence.imageryPaint = { warmImageryPixels, cachedImageryPixels };
  assert.equal(provider.counts.imagery, onlineRequests, 'Cached tile draws caused no provider request');
  assertObservations(cached.camera, rotated.camera, 'Basemap switch preserves 3D camera', 1e-5);
  await select(controls.basemap, 'offline');
  await select(controls.display, '2d');
  await select(controls.date, '2026-01-01');
  await click(controls.play);
  const advancing = await waitFor(async () => {
    const state = await snapshot();
    return await playing() && state.position >= 0.2 && state.position < 1.5 ? state : null;
  }, 'live History playback advancing from January 1');
  await select(controls.display, '3d');
  const duringVolume = await waitFor(async () => {
    const state = await snapshot();
    return await playing() && state.displayMode === '3d' && state.position >= advancing.position + 0.15 ? state : null;
  }, 'History playback continues in 3D');
  await select(controls.display, '2d');
  const afterGround = await waitFor(async () => {
    const state = await snapshot();
    return await playing() && state.displayMode === '2d' && state.position >= duringVolume.position + 0.1 ? state : null;
  }, 'History playback continues after return to 2D');
  await click(controls.play);
  assert.equal(await playing(), false);
  const referencePlayback = reference.browser.historyPlayback;
  assert(referencePlayback.before < referencePlayback.in3d && referencePlayback.in3d < referencePlayback.backIn2d,
    'Reference playback also advances while switching dimensions');
  const pausedPosition = (await snapshot()).position;
  await ready('paused History frame settles', (state) => state.position === pausedPosition);
  await select(controls.display, '3d');
  await select(controls.date, '2026-10-01');
  const missing = await ready('No eligible GPS height in the October recording', (state) =>
    state.position === 3 && !state.cubes.length);
  assertObservations(missing.coverage, reference.browser.emptyHeightPeriod.coverage, 'History empty-height coverage');
  await select(controls.display, '2d');
  const roundTrip = await ready('History returned to ground without losing selection', (state) => state.displayMode === '2d');
  assertObservations(roundTrip.pin, pinned.pin, 'Pin retained across History dimensions');
  assert.equal(roundTrip.position, missing.position, 'Scrub position retained across History dimensions');
  evidence.history = { initial, historyFit, projectedOrigin, blend, pinned, revisit, pinnedFill, fade, carried, monthly, history3d,
    carried3d, carried3dLater,
    rotated, warmed, cached, missing, roundTrip,
    playback: { before: advancing.position, in3d: duringVolume.position, backIn2d: afterGround.position, pausedPosition } };
  evidence.imagery = { ...provider.counts, onlineRequests };
  await screenshot('history-round-trip');
  const [originalWidth, originalHeight, originalScale] = await dom(() => [innerWidth, innerHeight, devicePixelRatio]);
  try {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 800, height: 700, deviceScaleFactor: 1, mobile: false });
    const focused = await dom((selector) => {
      const control = document.querySelector(selector);
      control.focus();
      return document.activeElement === control;
    }, controls.scrub);
    assert(focused, 'History scrub can receive keyboard focus');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    const keyboard = await ready('keyboard navigates to the preceding History observation', (state) =>
      state.periodLabel === '2026-09-01');
    evidence.compact = { viewport: await dom(() => [innerWidth, innerHeight, devicePixelRatio]), focused, keyboard };
    assert.deepEqual(evidence.compact.viewport, [800, 700, 1]);
    await screenshot('history-compact-keyboard-focus');
  } finally {
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: originalWidth, height: originalHeight, deviceScaleFactor: originalScale, mobile: false,
    });
  }
  await click(controls.heatmapView);
  const backInHeatmap = await ready('the previous Heatmap after visiting History', state => state.view === 'combined');
  assert.deepEqual(backInHeatmap.cells, suffixOnly.cells);
  evidence.sidebar.heatmapAfterHistory = await dom(() => ({
    mode: document.querySelector('[data-site-heatmap-view]').getAttribute('aria-pressed'),
    normalizationOpen: document.querySelector('[data-site-normalization-settings]').open,
    displayOpen: document.querySelector('[data-site-display-settings]').open,
  }));
  assert.deepEqual(evidence.sidebar.heatmapAfterHistory, { mode: 'true', normalizationOpen: true, displayOpen: true });
  await setValue(controls.from, '2026-01-01');
  await setValue(controls.to, '2026-01-01');
  await select(controls.channel, input.manifest.channel);
  await setValue(controls.grid, 2);
  await readyGrid(2, reference.combined.weighted2.ground.cells);
  await withHeldSiteResponse('site_combined', async received => {
    await setValue(controls.grid, 5);
    assert.equal(await received(), 'ok');
    await click(controls.historyView);
    await click(controls.heatmapView);
    progressEvidence.resumed = await visibleProgress('Generating heatmap…');
    assert.deepEqual((await snapshot()).cells, [], 'The interrupted 5 m request does not show the old 2 m result');
  });
  const resumed = await readyGrid(5, reference.combined.weighted5.ground.cells);
  progressEvidence.resumedCells = resumed.cells;
  await click(controls.historyView);
  await select(controls.aircraft, 'All aircraft');
  await select(controls.link, 'All links');
  await select(controls.historyChannel, input.manifest.channel);
  await click(controls.autoRange);
  await setValue(controls.colorMin, 0);
  await setValue(controls.colorMax, 200);
  evidence.historyRange = await checkVisibleRange();
  const secondSite = await dom(() => [...document.querySelector('[data-site-select]').options]
    .find(option => !option.selected).value);
  await select(controls.site, secondSite);
  await ready('History for the second site', state => state.periods.includes('2026-04-05'));
  assert.equal(await checked(controls.autoRange), false, 'History retained the same sensor scale at another site');
  assertObservations(await legend(), { low: '0 %', high: '200 %' }, 'Fixed History scale after changing sites');
  await select(controls.site, String(siteId));
  await ready('History for the original site', state => state.periods.includes('2026-01-01'));
  assert.equal(await checked(controls.autoRange), false);
  await select(controls.historyChannel, 'Spektrum RSSI (dBm)');
  assert.equal(await checked(controls.autoRange), true, 'An incompatible History measurement gets automatic bounds');
  assert.match(await notice('[data-site-range-notice]'), /auto range/i);
  await select(controls.aircraft, 'Aether Glider');
  await select(controls.historyChannel, input.manifest.channel);
  await click('[data-site-metadata] summary');
  await setValue('[data-site-name]', input.manifest.site.updatedName);
  await setValue(controls.notes, input.manifest.site.updatedNotes);
  await click('[data-site-save]');
  evidence.savedSite = await waitFor(() => dom(() => {
    if (document.querySelector('[data-site-save-status]').textContent !== 'Saved') return null;
    return {
      name: document.querySelector('[data-site-name]').value,
      notes: document.querySelector('[data-site-notes]').value,
      label: document.querySelector('[data-site-select]').selectedOptions[0].text,
    };
  }), 'saved site name and notes');
  assert.equal(evidence.savedSite.name, input.manifest.site.updatedName);
  assert.equal(evidence.savedSite.notes, input.manifest.site.updatedNotes);
  assert.equal(evidence.savedSite.label, input.manifest.site.updatedName + ' — 10 recordings · latest 2026-10-01');
}
