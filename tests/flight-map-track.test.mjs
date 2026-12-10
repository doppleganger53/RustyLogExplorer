import assert from "node:assert/strict";
import test from "node:test";

import {
  altitudePixels, altitudeRange, flightPosition, groundDistance, nearestRow, pathFor, playbackTimeline,
  renderedAltitude, scopeFor, segmentColors, sensorRange,
} from "../test-results/js/flight-map-track.js";

const track = {
  x: [0, 1, 2, 3, 4, 6],
  elapsedSeconds: [0, 1, 2, 3, 4, 6],
  fixes: [[0, 0.125, -140.25, 100], [1, 0.1252, -140.2498, 108], [2, 0.1254, -140.2496, 130],
    [4, 0.1256, -140.2492, 125], [5, 0.126, -140.249, 105]]
    .map(([sourceRow, latitude, longitude, altitudeMeters]) => ({ sourceRow, latitude, longitude, altitudeMeters })),
};

test("the visible height matches the reference projection at the same zoom and pitch", () => {
  const groundY = 222.324;
  const zoom = 16.784184138;
  const raisedY = groundY - altitudePixels(162, zoom, 54);
  assert.ok(Math.abs(raisedY - 160.256) < 0.001);
  assert.ok(Math.abs(altitudePixels(100, 17, 0) - 13.75) < 1e-10);
  assert.equal(altitudePixels(100, 0, 0), 3);
  assert.ok(Math.abs(altitudePixels(100, 25, 89.9) - 199.9997) < 0.001);
});

test("scope restricts fixes and playback keeps source-row identity across a missing GPS fix", () => {
  const timeline = playbackTimeline(track);
  const scope = scopeFor(timeline.rows, { min: 1, max: 4 });
  const parts = pathFor(track.fixes, timeline.x, scope);
  assert.deepEqual(parts[0].map(fix => fix.sourceRow), [1, 2, 4]);
  assert.equal(nearestRow(timeline.rows, 3, scope), 3);
  const point = flightPosition(parts, 3, timeline.monotonic, 3);
  assert.equal(point.altitude, 127.5);
  assert.ok(Math.abs(point.coordinate[0] - -140.2494) < 1e-9);
  assert.deepEqual(altitudeRange(parts), [108, 130]);
  assert.equal(renderedAltitude(point, 108, true), 109.5);
  assert.equal(renderedAltitude(point, 108, false), 31.5);
});

test("clock fallback uses recorded seconds without changing source row order", () => {
  const log = { ...track, x: [0, 1, 2, 3, 4, 5], elapsedSeconds: [0, 2, 6, null, 4, 8] };
  const timeline = playbackTimeline(log);
  assert.equal(timeline.monotonic, false);
  assert.deepEqual(timeline.x, [0, 2, 6, 6, 4, 8]);
  const full = scopeFor(timeline.rows, null);
  assert.equal(full.max, 8);
  assert.equal(nearestRow(timeline.rows, 5, full), 4);
  const parts = pathFor(track.fixes, timeline.x, full);
  assert.deepEqual(parts[0].map(point => point.sourceRow), [0, 1, 2, 4, 5]);
  assert.equal(flightPosition(parts, 4, timeline.monotonic, 4).sourceRow, 4);
  assert.equal(flightPosition(parts, 4, timeline.monotonic).altitude, 119);
});

test("antimeridian remains continuous and an isolated jump is ignored", () => {
  const coordinates = [179.999, 0, -179.999, -179.997];
  const fixes = coordinates.map((longitude, sourceRow) => ({
    sourceRow, longitude, latitude: 20, altitudeMeters: 100,
  }));
  const parts = pathFor(fixes, [0, 1, 2, 3], { min: 0, max: 3 });
  assert.deepEqual(parts[0].map(point => point.sourceRow), [0, 2, 3]);
  assert.ok(Math.abs(flightPosition(parts, 1, true).coordinate[0] - 180) < 1e-9);
  assert.ok(Math.abs(groundDistance([179.999, 20], [-179.999, 20]) - 209) < 1);
});

test("color range uses recorded route rows and colors segment averages", () => {
  const timeline = playbackTimeline(track);
  const parts = pathFor(track.fixes, timeline.x, { min: 1, max: 4 });
  const values = [100, 20, 60, 1000, 80, 10];
  assert.deepEqual(sensorRange(parts, values), [20, 80]);
  const color = segmentColors(values, [20, 80], 40, "#000000", "#ffffff", false);
  assert.deepEqual(color(parts[0][0], parts[0][1]), [0.5, 0.5, 0.5, 0.98]);
});
