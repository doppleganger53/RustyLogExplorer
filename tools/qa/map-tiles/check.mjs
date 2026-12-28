// Exercise WebView2's normal HTTPS cache at the production OSM tile URL.
// The runner maps the hostname to a loopback-only synthetic tile server.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';
import { mapPixels, tileGray, tileMagenta } from '../shared/map-pixels.mjs';

const [executableArg, inputsArg, outputArg, revision] = process.argv.slice(2);
assert(executableArg && inputsArg && outputArg && revision, 'Usage: node tools/qa/map-tiles/check.mjs EXE LIBRARY_INPUTS OUTPUT REVISION');
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.platform === 'win32', 'Use an isolated GitHub-hosted Windows runner');

const host = 'tile.openstreetmap.org';
const tilePath = /^\/\d+\/\d+\/\d+\.png$/;
const naip = 'imagery.nationalmap.gov';
const gibs = 'gibs.earthdata.nasa.gov';
const providers = new Set([host, naip, gibs]);
const etag = '"rusty-osm-fixture"';
const executable = resolve(executableArg);
const library = join(resolve(inputsArg), 'Synthetic Library');
const output = resolve(outputArg);
const scratch = await mkdtemp(join(process.env.RUNNER_TEMP, 'rusty-osm-'));
const evidence = {
  revision,
  installerExecutableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
  originRequests: [],
};
await mkdir(output, { recursive: true });

async function createFixtureOrigin() {
  const certPath = join(scratch, 'tile.crt');
  const keyPath = join(scratch, 'tile.key');
  const openssl = join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe');
  await promisify(execFile)(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-sha256', '-days', '1', '-nodes', '-keyout', keyPath, '-out', certPath, '-subj', '/CN=' + host,
    '-addext', 'subjectAltName=DNS:' + host + ',DNS:' + gibs]);
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(spki).digest('base64');
  const tile = Buffer.from(tileMagenta, 'base64');
  const imageryTile = Buffer.from(tileGray, 'base64');
  let maxAge = 3600;
  let gibsAvailable = false;
  let releaseGibs;
  const gibsReady = new Promise(resolve => { releaseGibs = resolve; });
  const server = createHttpsServer({ cert, key }, async (request, response) => {
    const { headers, method, url } = request;
    const entry = { method, url, host: headers.host, userAgent: headers['user-agent'],
      referer: headers.referer, cacheControl: headers['cache-control'], pragma: headers.pragma,
      ifNoneMatch: headers['if-none-match'], maxAge };
    evidence.originRequests.push(entry);
    if (headers.host === gibs && url.endsWith('.jpeg')) {
      await gibsReady;
      if (response.destroyed) return;
      entry.status = 200;
      response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store',
        'Content-Type': 'image/png', 'Content-Length': imageryTile.length }).end(imageryTile);
      return;
    }
    if (headers.host !== host || !tilePath.test(url)) {
      entry.status = 404;
      response.writeHead(entry.status).end();
      return;
    }
    response.setHeader('Access-Control-Allow-Origin', '*');
    if (method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      response.setHeader('Access-Control-Allow-Private-Network', 'true');
      entry.status = 204;
      response.writeHead(entry.status).end();
      return;
    }
    response.setHeader('Cache-Control', 'public, max-age=' + maxAge);
    response.setHeader('ETag', etag);
    if (headers['if-none-match'] === etag) {
      entry.status = 304;
      response.writeHead(entry.status).end();
    } else {
      entry.status = 200;
      response.writeHead(entry.status, { 'Content-Type': 'image/png', 'Content-Length': tile.length }).end(tile);
    }
  });
  async function listen(service) {
    await new Promise((done, reject) => service.once('error', reject).listen(0, '127.0.0.1', done));
    return service.address().port;
  }
  const port = await listen(server);
  const tunnelHosts = evidence.tunnelHosts = [];
  const sockets = new Set();
  const proxy = createHttpServer((_request, response) => response.writeHead(403).end());
  proxy.on('connect', (request, client, head) => {
    if (request.url !== host + ':443' && !(gibsAvailable && request.url === gibs + ':443')) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    tunnelHosts.push(request.url);
    const target = connect(port, '127.0.0.1');
    sockets.add(client);
    sockets.add(target);
    client.on('error', () => target.destroy());
    target.on('error', () => client.destroy());
    client.on('close', () => { sockets.delete(client); target.destroy(); });
    target.on('close', () => { sockets.delete(target); client.destroy(); });
    target.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) target.write(head);
      client.pipe(target).pipe(client);
    });
  });
  function close(service) {
    return new Promise((done) => {
      service.close(done);
      service.closeAllConnections();
    });
  }
  let proxyPort;
  try {
    proxyPort = await listen(proxy);
  } catch (error) {
    await close(server);
    throw error;
  }
  return {
    networkArguments: '--proxy-server=http://127.0.0.1:' + proxyPort +
      ' --ignore-certificate-errors-spki-list=' + fingerprint,
    useStaleTiles: () => { maxAge = 0; },
    restoreGibs: () => { gibsAvailable = true; },
    releaseGibs,
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([close(proxy), close(server)]);
    },
  };
}

async function observeTiles(browser) {
  const requests = evidence.browserRequests = {};
  browser.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (!providers.has(new URL(request.url).hostname)) return;
    requests[requestId] = { url: request.url, phase: evidence.phase };
  });
  browser.on('Network.responseReceived', ({ requestId, response }) => {
    if (requests[requestId]) Object.assign(requests[requestId], {
      status: response.status, address: response.remoteIPAddress, fromDiskCache: Boolean(response.fromDiskCache),
    });
  });
  browser.on('Network.requestServedFromCache', ({ requestId }) => {
    if (requests[requestId]) requests[requestId].fromCache = true;
  });
  browser.on('Network.loadingFinished', ({ requestId }) => {
    if (requests[requestId]) requests[requestId].finished = true;
  });
  browser.on('Network.loadingFailed', ({ requestId, errorText }) => {
    if (requests[requestId]) Object.assign(requests[requestId], { finished: true, errorText });
  });
  await browser.cdp('Network.enable');
  return () => Object.values(requests);
}

const flight = {
  map: '[data-flight-page] .maplibregl-canvas', controls: '[data-flight-page]',
  attribution: '.flight-map-attribution', basemap: '[data-map-basemap]',
};
const sites = {
  map: '[data-sites] .maplibregl-canvas', controls: '[data-sites]',
  attribution: '[data-site-credits]', basemap: '[data-site-basemap]',
};

async function assertCredit(browser, view) {
  const credit = await waitFor(() => browser.dom((selector) => {
    const link = document.querySelector(selector + ' a');
    if (!link?.getClientRects().length) return null;
    const rect = link.getBoundingClientRect();
    if (rect.left < 0 || rect.top < 0 || rect.bottom > innerHeight || rect.right > innerWidth) return null;
    if (document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) !== link) return null;
    return { label: link.innerText, href: link.href };
  }, view.attribution), 'visible linked OpenStreetMap attribution');
  assert.deepEqual(credit, { label: 'OpenStreetMap contributors', href: 'https://www.openstreetmap.org/copyright' });
  return credit;
}

const fixturePixels = (pixels) => pixels.filter(([r, g, b]) => r - g > 135 && b - g > 135).length;

async function waitForPaint(browser, view) {
  return waitFor(async () => {
    const count = fixturePixels(await mapPixels(browser, view.map));
    return count >= 5 ? count : null;
  }, 'painted fixture tile on ' + view.controls, 20);
}

async function zoomIn(browser, view) {
  await browser.button('Zoom in', view.controls + ' button');
  await sleep(450);
}

async function selectOffline(browser, view) {
  await browser.select(view.basemap, 'Offline grid');
  await waitFor(() => browser.dom((selector) => {
    const credit = document.querySelector(selector);
    return credit?.getClientRects().length && credit.innerText === 'Offline grid';
  }, view.attribution), 'Offline grid credit');
  await waitFor(async () => {
    const pixels = await mapPixels(browser, view.map);
    return pixels.length && !fixturePixels(pixels);
  }, 'offline grid rendered without provider tiles');
}

async function checkImageryOutage(browser, origin, requests) {
  const filename = join(scratch, 'synthetic-imagery-flight.csv');
  await writeFile(filename, 'Date,Time,GPS,Alt(m),RSSI(dB)\n' +
    [[0, 39.5, -75.1, 100, 90], [4, 39.5002, -75.0998, 110, 80], [8, 39.5004, -75.0996, 105, 70]]
      .map(([time, lat, lon, altitude, rssi]) => `2026-01-12,12:00:0${time},${lat} ${lon},${altitude},${rssi}`).join('\n') + '\n');
  await browser.pick('Open log', filename);
  await waitFor(() => browser.dom(() =>
    document.querySelector('[data-file-title]')?.textContent === 'synthetic-imagery-flight.csv'), 'new recording opened');
  await browser.button('Flight Map');
  await browser.click('[data-camera-mode=top]');
  await waitFor(() => browser.dom(() => {
    const panel = document.querySelector('[data-flight-map]');
    return panel?.querySelector('[data-camera-mode=top][aria-pressed=true]') &&
      Number(panel.dataset.pitch) === 0;
  }), 'top view of the new recording');
  const notice = '[data-map-imagery-notice]';
  const loading = () => browser.dom(() => {
    const status = document.querySelector('[data-map-loading]');
    return status?.getClientRects().length ? status.textContent : null;
  });
  const visibleNotice = () => browser.dom(selector => {
    const status = document.querySelector(selector);
    return status && !status.hidden ? status.querySelector('[role=status]').textContent : null;
  }, notice);

  evidence.phase = 'flight-imagery-unavailable';
  await browser.select(flight.basemap, 'imagery');
  evidence.imageryUnavailable = await waitFor(visibleNotice, 'an actionable imagery outage message', 20);
  assert.match(evidence.imageryUnavailable, /Imagery unavailable/);
  for (const provider of [naip, gibs]) {
    assert(requests().some(({ phase, url, errorText, status }) => phase === evidence.phase &&
      new URL(url).hostname === provider && (errorText || status >= 400)), provider + ' really failed');
  }
  await browser.screenshot('flight-imagery-unavailable');
  assert.equal(await visibleNotice(), evidence.imageryUnavailable,
    'The outage action stays available after the map resizes');

  evidence.phase = 'flight-imagery-offline-fallback';
  await browser.button('Switch to Offline grid');
  await waitFor(() => browser.dom(selector => document.querySelector(selector)?.innerText === 'Offline grid', flight.attribution),
    'offline grid selected by the outage action');
  assert.equal(await visibleNotice(), null);
  assert.equal(await loading(), null, 'Offline grid has no pending tile status');
  await browser.select('[data-map-color]', 'RSSI(dB)');
  await waitFor(() => browser.dom(() => {
    const legend = document.querySelector('[data-map-legend]');
    return legend && !legend.hidden && legend.innerText.includes('RSSI(dB)');
  }), 'telemetry colors available on the fallback');
  await browser.click('[data-map-play]');
  evidence.offlineReplaySeconds = await waitFor(() => browser.dom(() => {
    const time = Number(document.querySelector('[data-map-elapsed]').dataset.seconds);
    return time > 0 ? time : null;
  }), 'replay advances on the fallback');
  await browser.click('[data-map-play]');
  await browser.button('Measure', '[data-flight-map] button');
  const points = await browser.dom(selector => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return [0.45, 0.60].map(fraction => ({ x: x + width * fraction, y: y + height * 0.55 }));
  }, flight.map);
  for (const point of points) {
    const mouse = { ...point, button: 'left', clickCount: 1 };
    await browser.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
    await browser.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
  }
  evidence.offlineMeasurement = await waitFor(() => browser.dom(() => {
    const measurement = document.querySelector('[data-map-measurement]').value;
    return parseFloat(measurement) > 0 ? measurement : null;
  }), 'map measurement remains usable on the fallback');
  assert(!requests().some(({ phase }) => phase === 'flight-imagery-offline-fallback'));
  await browser.screenshot('flight-imagery-fallback');

  evidence.phase = 'flight-imagery-gibs-available';
  origin.restoreGibs();
  try {
    await browser.select(flight.basemap, 'imagery');
    await waitFor(() => evidence.originRequests.some(entry => entry.host === gibs), 'held GIBS request');
    evidence.loadingStatus = await waitFor(async () => {
      const value = await loading();
      return value?.includes('NASA GIBS') && value;
    }, 'loading status identifies the delayed imagery source');
    assert.match(evidence.loadingStatus, /Loading map tiles/);
    assert.equal(await visibleNotice(), null, 'Pending imagery is not an outage');
    await browser.screenshot('flight-imagery-loading');
  } finally {
    origin.releaseGibs();
  }
  await waitFor(() => requests().some(({ phase, url, status, finished }) => phase === evidence.phase &&
    new URL(url).hostname === gibs && status === 200 && finished), 'GIBS provides imagery while NAIP is still down');
  await waitFor(async () => (await mapPixels(browser, flight.map))
    .filter(([r, g, b]) => r === 10 && g === 10 && b === 10).length >= 5, 'rendered GIBS imagery', 20);
  await waitFor(async () => !(await loading()), 'loading status clears when tiles settle');
  assert.equal(await visibleNotice(), null);
}

function routeSnapshot(browser) {
  return browser.dom(() => {
    const visible = (selector) => Boolean(document.querySelector(selector)?.getClientRects().length);
    return {
      hash: location.hash,
      title: document.title,
      documentReady: document.readyState,
      navigations: [...document.querySelectorAll('[data-nav]')].map(link => ({
        route: link.dataset.nav,
        current: link.getAttribute('aria-current') === 'page',
      })),
      libraryVisible: visible('[data-library]'),
      telemetryVisible: visible('[data-telemetry]'),
      mapCheckVisible: visible('[data-map]'),
      mapCheckMounted: Boolean(document.querySelector('[data-map] .map-check')),
      hasSiteDiagnostics: typeof window.__rustySitesQa !== 'undefined',
    };
  });
}

async function exercise(browser, origin) {
  const requests = await observeTiles(browser);
  const noDiagnostics = () => browser.dom(() => !document.querySelector('[data-nav="map-check"]') &&
    typeof window.__rustySitesQa === 'undefined');
  const quietTiles = async () => {
    await sleep(400);
    await waitFor(() => requests().every((request) => request.finished), 'all tile requests settled', 20);
  };
  const originGets = () => evidence.originRequests.filter((request) => request.method === 'GET');

  evidence.phase = 'normal-launch';
  const currentRoute = (state, route) => state.navigations.some(link => link.route === route && link.current);
  evidence.launchRoute = await waitFor(async () => {
    const state = await routeSnapshot(browser);
    return state.telemetryVisible && currentRoute(state, 'telemetry') ? state : null;
  }, 'normal launch shows Telemetry');
  await browser.button('Library');
  evidence.routeBeforeMapCheck = await waitFor(async () => {
    const state = await routeSnapshot(browser);
    return state.hash === '#library' && state.libraryVisible && currentRoute(state, 'library') ? state : null;
  }, 'Library navigation is active before trying Map check');
  assert(await noDiagnostics());
  await browser.dom(() => { location.hash = '#map-check'; });
  evidence.routeAfterMapCheck = await waitFor(async () => {
    const state = await routeSnapshot(browser);
    return state.hash === '#map-check' && state.telemetryVisible && currentRoute(state, 'telemetry') &&
      !state.mapCheckVisible && !state.mapCheckMounted ? state : null;
  }, 'Map check falls back to Telemetry on a normal launch');
  assert(await noDiagnostics());
  evidence.normalLaunchDiagnosticsAbsent = true;

  await browser.pick('Open log', join(library, 'Aether Glider', 'primary.csv'));
  evidence.phase = 'flight-cold';
  await browser.button('Flight Map');
  evidence.flightAttribution = await assertCredit(browser, flight);
  evidence.flightColdPaintedPixels = await waitForPaint(browser, flight);
  await quietTiles();
  const warmed = originGets().length;
  assert(warmed > 0, 'Cold Flight Map loaded OSM tiles from the loopback origin');
  assert(evidence.tunnelHosts.includes(host + ':443') &&
    requests().some((request) => request.url.startsWith('https://' + host + '/') && request.status === 200),
  'WebView reached the loopback origin through the fixture tunnel');
  await browser.screenshot('flight-osm');

  evidence.phase = 'flight-offline-switch';
  await selectOffline(browser, flight);
  evidence.phase = 'flight-fresh-revisit';
  await browser.select(flight.basemap, 'OpenStreetMap');
  evidence.flightWarmPaintedPixels = await waitForPaint(browser, flight);
  await quietTiles();
  assert.equal(originGets().length, warmed, 'Fresh Flight Map revisit used WebView HTTP cache');
  assert(requests().some((request) => request.phase === 'flight-fresh-revisit' &&
    (request.fromCache || request.fromDiskCache)), 'WebView reported a cache hit after source recreation');

  evidence.phase = 'flight-offline-zoom';
  await selectOffline(browser, flight);
  await zoomIn(browser, flight);
  await quietTiles();
  assert.equal(originGets().length, warmed, 'Offline Flight Map zoom did not contact the origin');
  assert(!requests().some(({ phase }) => phase === 'flight-offline-zoom'), 'Offline Flight Map had no provider request');
  await browser.screenshot('flight-offline-grid');

  evidence.phase = 'flight-stale-cold';
  origin.useStaleTiles();
  await browser.select(flight.basemap, 'OpenStreetMap');
  await waitForPaint(browser, flight);
  await quietTiles();
  const stale = new Set(originGets().filter(({ maxAge, status }) => maxAge === 0 && status === 200).map(({ url }) => url));
  assert(stale.size, 'New zoom loaded immediately stale tiles');
  const beforeValidation = originGets().length;
  evidence.phase = 'flight-stale-revisit';
  await selectOffline(browser, flight);
  await browser.select(flight.basemap, 'OpenStreetMap');
  await waitForPaint(browser, flight);
  await quietTiles();
  assert(originGets().slice(beforeValidation).some(({ status, url, ifNoneMatch }) =>
    status === 304 && stale.has(url) && ifNoneMatch === etag), 'Stale tile sent a validator and received HTTP 304');
  await selectOffline(browser, flight);

  evidence.phase = 'site-cold';
  await browser.button('Library');
  await browser.pick('Open library', library);
  await browser.button('Site maps');
  evidence.siteAttribution = await assertCredit(browser, sites);
  evidence.sitePaintedPixels = await waitForPaint(browser, sites);
  assert(await noDiagnostics(), 'Normal Site maps mounted without diagnostics');
  await quietTiles();
  const beforeOffline = evidence.originRequests.length;
  evidence.phase = 'site-offline-zoom';
  await browser.click('[data-site-display-settings] summary');
  await selectOffline(browser, sites);
  await zoomIn(browser, sites);
  await quietTiles();
  assert.equal(evidence.originRequests.length, beforeOffline, 'Offline Site maps zoom did not contact the origin');
  assert(!requests().some(({ phase }) => phase === 'site-offline-zoom'), 'Offline Site maps had no provider request');
  await browser.screenshot('site-offline-grid');

  await checkImageryOutage(browser, origin, requests);

  const osmGets = originGets().filter(({ host: requestHost }) => requestHost === host);
  const identities = [...new Set(osmGets.map(({ userAgent }) => userAgent))];
  assert.equal(identities.length, 1, 'Every tile sends a stable app identity');
  assert.match(identities[0] ?? '', /^RustyLogExplorer\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/doppleganger53\/RustyLogExplorer\)$/);
  assert(osmGets.every((request) => !/no-cache|no-store/i.test(request.cacheControl ?? '') &&
    !/no-cache/i.test(request.pragma ?? '')), 'Normal tile requests do not bypass HTTP caches');
  evidence.userAgent = identities[0];
  evidence.outcome = 'passed';
}

let origin;
let browser;
try {
  origin = await createFixtureOrigin();
  browser = await createPackagedSession({ executable, profile: join(scratch, 'webview2'), output, evidence,
    networkArguments: origin.networkArguments });
  await browser.start();
  await exercise(browser, origin);
} catch (error) {
  evidence.outcome = 'failed';
  evidence.error = error.stack;
  process.exitCode = 1;
  console.error(error);
  if (browser?.isConnected()) {
    await Promise.all([
      routeSnapshot(browser).then((state) => { evidence.failureRoute = state; })
        .catch((error) => { evidence.failureRouteError = String(error); }),
      browser.screenshot('osm-failure').catch((error) => { evidence.screenshotError = String(error); }),
    ]);
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await origin?.close();
    await writeFile(join(output, 'osm-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  }
}
