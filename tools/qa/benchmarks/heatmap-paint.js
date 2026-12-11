// Installed in each visible map to time the draw and the matching hover readout.
(() => {
  const rusty = Boolean(window.__rustySitesQa);
  const map = () => window.__sloppyReceptionDebugMap;
  const canvas = () => document.querySelector('.maplibregl-canvas');
  const time = () => performance.timeOrigin + performance.now();
  const state = () => rusty ? window.__rustySitesQa.getState() : window.sloppyReceptionMap.getState();
  const layer = () => map()?.getLayer('reception-cubes')?.implementation;
  const overlay = (s) => rusty ? s.cubes : layer()?.frame?.layers[0]?.cubes;
  const tooltip = () => canvas()?.closest('.maplibregl-map')?.querySelector('[role=status]');
  const groundCell = [0, 0, 66, 2, 1]; // Shared fixture's cell at the site center.
  let active;

  function point(cube, offset) {
    const [x, y, z] = cube;
    if (rusty) return window.__rustySitesQa.cubePoint(x + offset[0], y + offset[1], z + offset[2]);

    const { matrix } = layer();
    const { left, top, width, height } = canvas().getBoundingClientRect();
    const local = [5 * (x + offset[0]), -5 * (y + offset[1]), 5 * (z + .5 + offset[2]), 1];
    const dot = row => local.reduce((sum, value, column) => sum + value * matrix[column * 4 + row], 0);
    const w = dot(3);
    return w > 0 ? { x: left + width * (1 + dot(0) / w) / 2, y: top + height * (1 - dot(1) / w) / 2 } : null;
  }

  function movePointer(location) {
    const target = canvas();
    if (!target || !location || document.elementFromPoint(location.x, location.y) !== target) return false;
    target.dispatchEvent(new MouseEvent('mousemove', {
      view: window, bubbles: true, clientX: location.x, clientY: location.y,
    }));
    return true;
  }

  function hover(location) {
    const tip = tooltip();
    if (!tip) return null;
    tip.hidden = true;
    if (!movePointer(location)) return null;
    return tip.hidden ? null : tip.textContent;
  }

  function groundPick(trial, snapshot) {
    const [x, y, value, samples, recordings] = groundCell;
    if (rusty) {
      const cell = snapshot.cells.find(cell => cell[0] === x && cell[1] === y);
      if (!cell?.every((field, i) => field === groundCell[i])) return null;
      const location = window.__rustySitesQa.groundPoint(x, y);
      const readout = hover(location);
      if (readout?.split('\n').includes(`${value} %`) && readout.includes(`${samples} samples · ${recordings} recording`)) {
        return { cell, location, readout };
      }
      return null;
    }
    const projected = map().project(trial.center);
    const { left, top } = canvas().getBoundingClientRect();
    const location = { x: left + projected.x, y: top + projected.y };
    if (!movePointer(location)) return null;
    const readout = map().getContainer().querySelector('.maplibregl-popup-content')?.innerText;
    if (readout?.includes(`Value: ${value} %`) && readout.includes(`Samples: ${samples}`)
      && readout.includes(`Flights: ${recordings}`)) return { cell: groundCell, location, readout };
    return null;
  }

  function afterGroundDraw(trial) {
    if (trial !== active || trial.result || trial.error) return;
    try {
      const snapshot = state();
      if (snapshot.ready && snapshot.displayMode === '2d' && (!rusty || snapshot.view === 'combined')) {
        const pick = groundPick(trial, snapshot);
        if (pick) {
          trial.result = {
            epoch: time(), drawEpoch: trial.draw, pick, camera: snapshot.camera,
            cells: snapshot.cells, volumeQueryCount: snapshot.volumeQueryCount,
            renderSettings: window.heatmapBenchmark.settings(),
          };
          return;
        }
      }
      requestAnimationFrame(() => afterGroundDraw(trial));
    } catch (error) {
      trial.error = String(error.stack || error);
    }
  }

  function readoutMatches(cube, readout) {
    const [x, y, z, value] = cube;
    return readout?.includes(`East ${x * 5} m · North ${y * 5} m`)
      && readout.includes(`Height ${z * 5} to ${(z + 1) * 5} m`)
      && new RegExp(`(?:^|\\n)${value}\\s*%`, 'm').test(readout);
  }

  function findPick(cubes, offsets = [[0, 0, 0]]) {
    for (const cube of cubes) {
      for (const offset of offsets) {
        const location = point(cube, offset);
        const readout = hover(location);
        if (readoutMatches(cube, readout)) return { cube, location, readout };
      }
    }
    return null;
  }

  function afterDraw(trial) {
    if (trial !== active || trial.result || trial.error) return;
    try {
      const snapshot = state();
      const cubes = overlay(snapshot);
      if (snapshot.ready && snapshot.displayMode === '3d' && cubes?.length === trial.count) {
        const picked = findPick(cubes);
        if (picked) {
          trial.result = {
            epoch: time(), drawEpoch: trial.draw, cubes, picked, camera: snapshot.camera,
            resultEpoch: trial.delivery || null, queryCount: snapshot.volumeQueryCount ?? null,
            reused: snapshot.volumeReused ?? null,
          };
          return;
        }
      }
      requestAnimationFrame(() => afterDraw(trial));
    } catch (error) {
      trial.error = String(error.stack || error);
    }
  }

  const originalDraw = WebGL2RenderingContext.prototype.drawArraysInstanced;
  WebGL2RenderingContext.prototype.drawArraysInstanced = function(mode, start, vertices, count) {
    originalDraw.call(this, mode, start, vertices, count);
    if (!active || active.draw || this.canvas !== canvas() || mode !== this.TRIANGLES) return;
    const trial = active;
    // Rusty's flattened ground layer draws one six-vertex quad per occupied cell.
    if (trial.ground) {
      if (!rusty || start !== 6 || vertices !== 6 || !count) return;
      trial.draw = time();
      requestAnimationFrame(() => afterGroundDraw(trial));
      return;
    }
    // Eight cubes issue a 36-vertex triangle draw. The basemap uses regular tile draws.
    if (start !== 0 || vertices !== 36 || count !== trial.count) return;
    trial.draw = time();
    requestAnimationFrame(() => afterDraw(trial));
  };

  if (rusty) {
    // The message is rewritten synchronously when the query result becomes available to the UI.
    const message = document.querySelector('[data-site-message]');
    new MutationObserver(() => {
      if (!active || active.ground || active.delivery) return;
      const snapshot = state();
      if (snapshot.displayMode === '3d' && snapshot.cubes.length === active.count && !snapshot.volumeReused) {
        active.delivery = time();
      }
    }).observe(message, { attributes: true, childList: true });
  }

  window.heatmapBenchmark = {
    armGround(center) {
      const trial = active = { ground: true, center, draw: 0 };
      if (!rusty) {
        // The native button creates a new document. Subscribe as its renderer publishes the map.
        Object.defineProperty(window, '__sloppyReceptionDebugMap', {
          configurable: true,
          set(instance) {
            Object.defineProperty(window, '__sloppyReceptionDebugMap',
              { configurable: true, enumerable: true, writable: true, value: instance });
            const rendered = () => {
              if (!state().ready || !instance.queryRenderedFeatures(instance.project(center), {
                layers: ['reception-cells-fill'],
              }).length) return;
              instance.off('render', rendered);
              trial.draw = time();
              requestAnimationFrame(() => afterGroundDraw(trial));
            };
            instance.on('render', rendered);
          },
        });
      }
      return time();
    },
    arm(count) {
      active = { count, draw: 0, delivery: 0 };
      return time();
    },
    status: () => ({ draw: active?.draw, result: active?.result, error: active?.error }),
    settings() {
      const target = canvas();
      const gl = target.getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return {
        viewport: [innerWidth, innerHeight], dpr: devicePixelRatio, visibility: document.visibilityState,
        mapViewport: [target.clientWidth, target.clientHeight], drawingBuffer: [target.width, target.height],
        gpu: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null,
        userAgent: navigator.userAgent,
      };
    },
    visiblePicks() {
      const offsets = [[0, 0, 0]];
      for (const x of [-.3, .3]) {
        for (const y of [-.3, .3]) {
          for (const z of [-.3, .3]) offsets.push([x, y, z]);
        }
      }
      // Some centres can be occluded by another cube. Timing uses only the first valid centre.
      return overlay(state()).map(cube => findPick([cube], offsets)).filter(Boolean);
    },
  };
})();
