// Check the packaged WebView2 chart at native 150% renderer scale.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackagedSession, waitFor } from '../shared/packaged-session.mjs';

const fixture = fileURLToPath(new URL('../../../fixtures/overlay-layout.csv', import.meta.url));
const layout = 'select[aria-label="Chart layout"]';

export async function checkOverlayLayout({ button, cdp, click, dom, pick, select }, evidence) {
  async function resize(width, height) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1.5, mobile: false });
  }

  async function showChannels(all) {
    await dom((all) => {
      for (const control of document.querySelectorAll('[data-channel-list] .channel-visibility input')) {
        const wanted = all || control.getAttribute('aria-label') === 'Show VFR 2.4G (%)';
        if (control.checked !== wanted) control.click();
      }
    }, all);
    await waitFor(() => dom((count) => {
      const axes = document.querySelectorAll('.overlay-legend .overlay-axis');
      return document.querySelector('[data-chart-status]').hidden && axes.length === count;
    }, all ? 8 : 1), all ? 'all eight Overlay axes' : 'single Overlay axis');
  }

  async function geometry(name) {
    await waitFor(() => dom(() => document.querySelector('[data-tracks] .track-cursor.is-pinned:not([hidden])') !== null),
      'pinned chart cursor');
    const frames = evidence[name] = await dom(async () => {
      const box = (element) => {
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height];
      };
      const frames = [];
      for (let i = 0; i < 15; i++) {
        await new Promise(requestAnimationFrame);
        if (i < 3) continue;
        const area = document.querySelector('[data-tracks]');
        const chart = area.querySelector('.uplot');
        const canvas = chart.querySelector('canvas');
        frames.push({
          viewport: [area.clientWidth, area.clientHeight, area.scrollWidth, area.scrollHeight],
          chart: box(chart),
          plot: box(chart.querySelector('.u-over')),
          canvas: [canvas.width, canvas.height],
          cursor: box(chart.querySelector('.track-cursor.is-pinned:not([hidden])')),
        });
      }
      return frames;
    });
    const [first, ...later] = frames;
    assert(first.plot[2] > 0 && first.plot[3] > 0, `${name} has a visible plot`);
    assert(first.cursor?.[3] > 0, `${name} has a visible pinned cursor`);
    for (const frame of later) assert.deepEqual(frame, first, `${name} geometry stays fixed across consecutive frames`);
    return first;
  }

  const nativeScale = evidence.nativeScale = await dom(() => devicePixelRatio);
  assert.equal(nativeScale, 1.5, 'WebView2 starts with the native renderer scale used to reproduce the issue');
  await resize(1280, 800);
  await button('Telemetry');
  await pick('Open log', fixture);
  await waitFor(() => dom(() => document.querySelector('[data-file-title]')?.textContent === 'overlay-layout.csv'),
    'synthetic Overlay recording');
  await select(layout, 'Overlay');
  await showChannels(false);
  await click('[data-tracks] .track-extreme');

  await select(layout, 'Tracks');
  await geometry('tracks');
  await select(layout, 'Overlay');
  const normal = await geometry('overlay');

  await resize(760, 530);
  const narrow = await geometry('narrowOverlay');
  assert(narrow.chart[2] < normal.chart[2], 'Overlay resizes when the viewport narrows');
  await showChannels(true);
  await geometry('crowdedOverlay');
  const scroll = evidence.scroll = await dom(() => {
    const tracks = document.querySelector('[data-tracks]');
    const legend = tracks.querySelector('.overlay-legend');
    tracks.scrollLeft = tracks.scrollWidth;
    tracks.scrollTop = tracks.scrollHeight;
    legend.scrollTop = legend.scrollHeight;
    return {
      axes: { overflow: getComputedStyle(tracks).overflowX, offset: tracks.scrollLeft },
      plot: { overflow: getComputedStyle(tracks).overflowY, offset: tracks.scrollTop },
      legend: { overflow: getComputedStyle(legend).overflowY, offset: legend.scrollTop },
    };
  });
  for (const [name, { overflow, offset }] of Object.entries(scroll)) {
    assert(['auto', 'scroll'].includes(overflow) && offset > 0, `Overflowing Overlay ${name} can be scrolled`);
  }
}

async function main() {
  const [executableArg, outputArg, revision] = process.argv.slice(2);
  assert(executableArg && outputArg && revision, 'Usage: node tools/qa/chart/overlay-layout.mjs EXE OUTPUT REVISION');
  const output = resolve(outputArg);
  const evidence = { revision, observations: {} };
  await mkdir(output, { recursive: true });
  const session = await createPackagedSession({
    executable: resolve(executableArg), output, evidence, profile: join(output, '..', 'overlay-webview2'),
    graphicsArguments: '--force-device-scale-factor=1.5 --disable-features=OverlayScrollbar',
  });
  try {
    await session.start();
    await checkOverlayLayout(session, evidence.observations);
    console.log(`Verified Overlay frame geometry and scrolling in NSIS build ${revision}`);
  } catch (error) {
    evidence.error = error.stack;
    if (session.isConnected()) {
      await session.screenshot('overlay-layout-failure').catch((error) => { evidence.screenshotError = String(error); });
    }
    throw error;
  } finally {
    try {
      await session.close();
    } finally {
      await writeFile(join(output, 'overlay-layout.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    }
  }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
