// Drive the public site controls and send real pointer gestures to the packaged WebView.
import assert from 'node:assert/strict';
import { assertObservations } from './rusty-m3-queries.mjs';
import { waitFor } from './rusty-packaged-session.mjs';

const controls = {
  site: '[data-site-select]',
  view: '[data-site-view]',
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
};

const raster = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMZkAAAAASUVORK5CYII=';
const providers = [
  'https://tile.openstreetmap.org/*',
  'https://imagery.nationalmap.gov/*',
  'https://gibs.earthdata.nasa.gov/*',
];

async function isolateTiles(browser) {
  const counts = { openstreetmap: 0, imagery: 0, rejected: 0 };
  let imageryOnline = true;
  await browser.cdp('Network.enable');
  await browser.cdp('Network.setCacheDisabled', { cacheDisabled: true });
  browser.on('Fetch.requestPaused', async ({ request, requestId }) => {
    const host = new URL(request.url).hostname;
    const osm = host === 'tile.openstreetmap.org';
    if (osm) counts.openstreetmap++;
    else counts.imagery++;
    if (!imageryOnline && !osm) {
      counts.rejected++;
      await browser.cdp('Fetch.fulfillRequest', { requestId, responseCode: 503 });
      return;
    }
    await browser.cdp('Fetch.fulfillRequest', {
      requestId, responseCode: 200, body: raster,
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

export async function readVisibleSiteMaps({ browser, input, reference, evidence }) {
  const { button, click, select, dom, cdp, screenshot } = browser;
  const provider = await isolateTiles(browser);

  function snapshot() {
    return dom(() => window.__rustySitesQa?.getState());
  }

  function ready(description, matches) {
    return waitFor(async () => {
      const state = await snapshot();
      return state?.ready && matches(state) ? state : null;
    }, description);
  }

  async function setValue(selector, value) {
    await waitFor(() => dom((selector, value) => {
      const control = document.querySelector(selector);
      if (!control || control.disabled) return false;
      control.value = String(value);
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, selector, value), selector + ' enabled');
  }

  async function rangeFraction(selector, fraction) {
    const value = await dom((selector, fraction) => {
      const control = document.querySelector(selector);
      return Number(control.min) + fraction * (Number(control.max) - Number(control.min));
    }, selector, fraction);
    await setValue(selector, value);
  }

  async function pressPoint(point, button = 'left') {
    assert(point && Number.isFinite(point.x) && Number.isFinite(point.y), 'Map returned an inspectable screen position');
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button, clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, clickCount: 1 });
  }

  async function rotate(from, to) {
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'right', buttons: 2, clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, buttons: 2 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'right', buttons: 0, clickCount: 1 });
  }

  async function generate(expected) {
    const start = performance.now();
    await button('Generate Heatmap');
    const state = await ready('generated Combined ground cells', (state) =>
      state.view === 'combined' && state.displayMode === '2d' && state.cells.length === expected);
    return { state, readyMs: performance.now() - start };
  }

  await button('Library');
  await browser.pick('Open library', input.root);
  await button('Site maps');
  await select(controls.site, input.manifest.site.name);
  evidence.site = await dom((selector) => ({ notes: document.querySelector(selector)?.value }), controls.notes);
  assert.equal(evidence.site.notes, input.manifest.site.notes);
  await select(controls.view, 'combined');
  await select(controls.channel, input.manifest.channel);
  await select(controls.grid, '5');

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
    await select(controls.display, '2d');
    await ready('returned Combined data', (state) => state.displayMode === '2d');
  }

  await setValue(controls.from, '2026-01-01');
  await setValue(controls.to, '2026-01-01');
  const { state: weighted } = await generate(1);
  assertObservations(weighted.cells, reference.combined.weighted5.ground.cells, 'visible Combined weighted cells');
  await click(controls.normalize);
  await select(controls.reference, input.manifest.reference);
  await select(controls.normalizationMode, 'ratio');
  const { state: normalized } = await generate(1);
  assertObservations(normalized.cells, reference.combined.ratio5.ground.cells, 'visible normalized Combined cells');
  await select(controls.display, '3d');
  const normalized3d = await ready('normalized GPS volume', (state) => state.displayMode === '3d' && state.cubes.length === 2);
  assertObservations(normalized3d.cubes, reference.combined.ratio5.gps.cubes, 'visible normalized Combined volume');
  await select(controls.display, '2d');
  const restored = await ready('restored normalized Combined ground', (state) => state.displayMode === '2d');
  assertObservations(restored.camera, normalized.camera, 'Combined ground camera restored');
  assertObservations(restored.cells, normalized.cells, 'Combined ground cells restored');
  evidence.combined = { weighted, normalized, normalized3d, restored };

  await click(controls.normalize);
  await setValue(controls.to, '2026-02-02');
  await setValue(controls.from, '2026-02-01');
  await select(controls.grid, '2');
  await generate(reference.combined.altitude2.ground.cells.length);
  await select(controls.display, '3d');
  const trueScale = await ready('2 m GPS volume at true scale', (state) =>
    state.displayMode === '3d' && state.verticalScale === 1 && state.heightSource === 'gps');
  assertObservations(trueScale.cubes, reference.combined.altitude2.gps.cubes, 'visible irregular GPS height cubes');
  assertObservations(trueScale.coverage, reference.combined.altitude2.gps.coverage, 'visible GPS height coverage');
  const cube = trueScale.cubes.find((cell) => cell[2] === 15);
  assert(cube, '100 ft reading appears in the 30–32 m band');
  const point = await dom((cell) => window.__rustySitesQa.cubePoint(...cell.slice(0, 3)), cube);
  await pressPoint(point);
  const pick = await ready('true-size cuboid inspected at its projected center', (state) => state.pickedCube?.[2] === 15);
  assertObservations(pick.pickedBand, { base: 30, top: 32, renderedBase: 30, renderedTop: 32 }, '1× picked height band');
  await click(controls.verticalScale);
  const exaggerated = await ready('5× altitude scale', (state) => state.verticalScale === 5);
  const highPoint = await dom((cell) => window.__rustySitesQa.cubePoint(...cell.slice(0, 3)), cube);
  await pressPoint(highPoint);
  const highPick = await ready('exaggerated cuboid inspected', (state) => state.pickedCube?.[2] === 15);
  assertObservations(highPick.pickedBand, { base: 30, top: 32, renderedBase: 150, renderedTop: 160 }, '5× picked height band');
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
  evidence.altitude = { trueScale, pick, exaggerated, highPick, rawRise, barometric };
  await screenshot('combined-altitude');

  await select(controls.view, 'history');
  await select(controls.aircraft, 'Aether Glider');
  await select(controls.link, '2.4 GHz + 900 MHz');
  await select(controls.historyChannel, input.manifest.channel);
  await select(controls.historyGrid, '5');
  const initial = await ready('daily History data', (state) => state.view === 'history' && state.displayMode === '2d');
  assertObservations(initial.periods, reference.browser.historyVolume.periods, 'Daily periods');
  await rangeFraction(controls.scrub, 0.5 / (initial.periods.length - 1));
  const blend = await ready('fractional History scrub', (state) => state.position === 0.5);
  assert.equal(blend.periodLabel, reference.browser.blend.label);
  await select(controls.date, '2026-01-31');
  const pinAt = await dom(() => window.__rustySitesQa.groundPoint(0, 0));
  await pressPoint(pinAt);
  const pinned = await ready('History ground cell pinned', (state) => state.pin?.x === 0 && state.pin?.y === 0);
  assertObservations(pinned.trend.map(({ points }) => points), reference.browser.pinTrend.points, 'Pinned per-link trends');
  await click(controls.carry);
  await select(controls.halfLife, '30');
  const revisit = await ready('Half-life carry updates the pinned cell', (state) => state.revisit?.value === 37.5);
  assertObservations(revisit.revisit, reference.browser.historyCarry.revisit, 'Carried value at revisit');
  await select(controls.date, '2026-09-01');
  const carried = await ready('Retained History cell after September', (state) => state.revisit?.carried);
  assertObservations(carried.revisit, reference.browser.historyCarry.later, 'Carried cell last-seen date');
  await select(controls.grain, 'month');
  const monthly = await ready('Monthly History periods', (state) => state.periods[0] === '2026-01');
  assertObservations(monthly.periods, reference.browser.monthly.periods, 'Monthly periods');
  await select(controls.grain, 'day');
  await click(controls.carry);
  await select(controls.date, '2026-01-31');

  await select(controls.basemap, 'offline');
  await select(controls.height, 'gps');
  await select(controls.display, '3d');
  const history3d = await ready('History offline volume', (state) => state.displayMode === '3d' && state.cubes.length === 1);
  assertObservations(history3d.coverage, reference.browser.historyVolume.volumeCoverage, 'History usable height coverage');
  assertObservations(history3d.tileSources, [], 'History offline grid has no tile source');
  const mapCenter = await dom(() => {
    const bounds = document.querySelector('[data-sites] .maplibregl-canvas').getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  });
  await rotate(mapCenter, { x: mapCenter.x + 44, y: mapCenter.y + 31 });
  const rotated = await ready('Pointer drag rotates History', (state) =>
    Math.abs(state.camera.bearing - history3d.camera.bearing) >= 1);
  await select(controls.basemap, 'imagery');
  await rangeFraction(controls.imageryOpacity, 0.41);
  const warmed = await ready('History synthetic imagery warmed', (state) =>
    state.basemap === 'imagery' && state.imageryOpacity === 0.41 && state.imagery?.renderedTiles > 0);
  assert(provider.counts.imagery > 0, 'Synthetic imagery provider was contacted while warming');
  await select(controls.basemap, 'offline');
  await ready('History grid active', (state) => state.basemap === 'offline' && !state.tileSources.length);
  const onlineRequests = provider.counts.imagery;
  provider.setOffline();
  await select(controls.basemap, 'imagery');
  const cached = await ready('History cached imagery drawn with provider disabled', (state) =>
    state.basemap === 'imagery' && state.imagery?.renderedTiles > 0);
  assert.equal(provider.counts.imagery, onlineRequests, 'Cached tile draws caused no provider request');
  assertObservations(cached.camera, rotated.camera, 'Basemap switch preserves 3D camera', 1e-5);
  await select(controls.basemap, 'offline');
  await select(controls.date, '2026-10-01');
  const missing = await ready('No eligible GPS height in the October recording', (state) =>
    state.position === 3 && !state.cubes.length);
  assertObservations(missing.coverage, reference.browser.emptyHeightPeriod.coverage, 'History empty-height coverage');
  await select(controls.display, '2d');
  const roundTrip = await ready('History returned to ground without losing selection', (state) => state.displayMode === '2d');
  assertObservations(roundTrip.pin, pinned.pin, 'Pin retained across History dimensions');
  assert.equal(roundTrip.position, missing.position, 'Scrub position retained across History dimensions');
  evidence.history = { initial, blend, pinned, revisit, carried, monthly, history3d, rotated, warmed, cached, missing, roundTrip };
  evidence.imagery = { ...provider.counts, onlineRequests };
  await screenshot('history-round-trip');
}
