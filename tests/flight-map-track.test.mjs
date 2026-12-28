import assert from "node:assert/strict";
import test from "node:test";

import {
  altitudePixels, altitudeRange, flightPosition, groundDistance, nearestRow, pathFor, playbackTimeline,
  outsideFlight, recordedAltitude, renderedAltitude, scopeFor, segmentColors, sensorRange,
} from "../test-results/js/flight-map-track.js";

const track = {
  x: [0, 1, 2, 3, 4, 6],
  elapsedSeconds: [0, 1, 2, 3, 4, 6],
  fixes: [[0, 0.125, -140.25, 100], [1, 0.1252, -140.2498, 108], [2, 0.1254, -140.2496, 130],
    [4, 0.1256, -140.2492, 125], [5, 0.126, -140.249, 105]]
    .map(([sourceRow, latitude, longitude, altitudeMeters]) => ({ sourceRow, latitude, longitude, altitudeMeters })),
};

test("replay compares both the actual source row and the recording clock with the selected flight", () => {
  const flight = { startSourceRow: 2, endSourceRow: 4 };
  const timeline = playbackTimeline({ ...track, elapsedSeconds: [260, 360, 360, 420, 520, 660] });
  assert.equal(outsideFlight(undefined, 0, 260, timeline), false, "direct opens have no flight warning");
  assert.equal(outsideFlight(flight, 0, 260, timeline), true);
  assert.equal(outsideFlight(flight, 2, 360, timeline), false, "start is included");
  assert.equal(outsideFlight(flight, 4, 520, timeline), false, "end is included");
  assert.equal(outsideFlight(flight, 4, 520.01, timeline), true, "cursor has passed the last sample");
  assert.equal(outsideFlight(flight, 1, 360, timeline), true, "timestamp shared by another row");
  const reset = playbackTimeline({ ...track, elapsedSeconds: [0, 1, 2, 9, 4, 5] });
  assert.equal(outsideFlight(flight, 3, 9, reset), false, "clock resets require using the actual row");
  assert.equal(outsideFlight(flight, 5, 5, reset), true);
  const untimed = playbackTimeline({ ...track, elapsedSeconds: track.x.map(() => null) });
  assert.equal(outsideFlight(flight, 3, 3, untimed), false, "untimed playback uses row bounds");
  assert.equal(outsideFlight(flight, 1, 1, untimed), true);
});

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
  const { point, status } = flightPosition(parts, track.fixes, 3, timeline.x[3]);
  assert.equal(status, "estimated");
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
  assert.equal(flightPosition(parts, track.fixes, 4, timeline.x[4]).point.sourceRow, 4);
  assert.equal(flightPosition(parts, track.fixes, 3, timeline.x[3]).status, "between-fixes");
});

test("antimeridian remains continuous and an isolated jump is ignored", () => {
  const coordinates = [179.999, 0, -179.999, -179.997];
  const fixes = coordinates.map((longitude, sourceRow) => ({
    sourceRow, longitude, latitude: 20, altitudeMeters: 100,
  }));
  const parts = pathFor(fixes, [0, 1, 2, 3], { min: 0, max: 3 });
  assert.deepEqual(parts[0].map(point => point.sourceRow), [0, 2, 3]);
  assert.ok(Math.abs(flightPosition(parts, fixes, 1, 1).point.coordinate[0] - 180) < 1e-9);
  assert.ok(Math.abs(groundDistance([179.999, 20], [-179.999, 20]) - 209) < 1);
});

test("missing fixes and altitude remain distinct from observations at the selected source row", () => {
  const log = {
    ...track,
    x: [0, 1, 1, 2, 3, 4],
    externalAltitudes: [80, 100, null, null, null, 0],
    fixes: [
      { ...track.fixes[0], sourceRow: 1 },
      { ...track.fixes[2], sourceRow: 3, altitudeMeters: null },
      { ...track.fixes[3], sourceRow: 4, altitudeMeters: null },
    ],
  };
  const parts = pathFor(log.fixes, log.x, { min: 0, max: 4 });
  assert.deepEqual(flightPosition(parts, log.fixes, 0, 0), { status: "before-first" });
  assert.deepEqual(flightPosition(parts, log.fixes, 5, 4), { status: "after-last" });
  assert.equal(flightPosition(parts, log.fixes, 1, 1).status, "recorded");
  const duplicateTime = flightPosition(parts, log.fixes, 2, 1);
  assert.equal(duplicateTime.status, "estimated", "another row's fix at the same time is an estimate");
  assert.equal(duplicateTime.point.altitude, null, "an endpoint with no altitude supplies no height");
  assert.equal(recordedAltitude(log, 0), 80, "numeric altitude can exist outside the recorded GPS interval");
  assert.equal(recordedAltitude(log, 2), null);
  assert.equal(recordedAltitude(log, 5), 0, "a recorded zero remains an observation");
  assert.equal(recordedAltitude({ ...log, externalAltitudes: null }, 1), 100, "packed altitude is retained");
  assert.deepEqual(altitudeRange(parts), [100, 100]);
});

test("color range uses recorded route rows and colors segment averages", () => {
  const timeline = playbackTimeline(track);
  const parts = pathFor(track.fixes, timeline.x, { min: 1, max: 4 });
  const values = [100, 20, 60, 1000, 80, 10];
  assert.deepEqual(sensorRange(parts, values), [20, 80]);
  const color = segmentColors(values, [20, 80], 40, "#000000", "#ffffff", false);
  assert.deepEqual(color(parts[0][0], parts[0][1]), [0.5, 0.5, 0.5, 0.98]);
});
