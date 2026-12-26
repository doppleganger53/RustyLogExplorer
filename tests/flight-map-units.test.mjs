import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { channelScale, defaults, setDisplayUnits } from "../test-results/js/display-units.js";
import { differenceScale, heightBand, mapChannelLabels, mapDistance, mapReading, replayAltitude } from "../test-results/js/flight-map-units.js";

afterEach(() => setDisplayUnits(defaults));

test("short replay samples retain both distance sensor identities on a long plotted scale", () => {
  const channels = ["m", "ft"].map((unit, id) => ({ id, label: `Distance(${unit})`, unit }));
  const label = mapChannelLabels(channels);
  for (const channel of channels) {
    assert.equal(label(channel, channelScale(channel, 5280)), `Distance(mi) · recorded ${channel.unit}`);
    assert.equal(label(channel, channelScale(channel, 100)), `Distance(ft) · recorded ${channel.unit}`);
  }
});

test("ground measurements use the unrounded fix distance and preserve automatic precision", () => {
  assert.equal(mapDistance(304.8, 1), "1000.0 ft");
  assert.equal(mapDistance(304.80001, 1), "0.19 mi");
  assert.equal(mapDistance(-1609.344), "-1.00 mi");
  setDisplayUnits({ ...defaults, distance: "auto-m" });
  assert.equal(mapDistance(1000, 1), "1000.0 m");
  assert.equal(mapDistance(1000.001, 1), "1.0 km");
  assert.equal(mapDistance(1250, 1), "1.3 km");
});

test("site grid distances and altitude bands follow separate preferences, including small fixed distances", () => {
  assert.equal(mapDistance(2), "6.56 ft");
  assert.equal(heightBand(16, 2), "104.99 to 111.55 ft");
  setDisplayUnits({ ...defaults, distance: "km", altitude: "m" });
  assert.equal(mapDistance(2), "0.002 km");
  assert.equal(heightBand(16, 2), "32 to 34 m");
  assert.equal(heightBand(200, 5, "–"), "1000–1005 m");
  setDisplayUnits({ ...defaults, distance: "mi" });
  assert.notEqual(mapDistance(2), mapDistance(5));
});

test("replay uses the selected source channel, including duplicate names, feet and missing or unknown units", () => {
  const channels = new Map([
    [1, { label: "GPS Alt(m)", unit: "m" }],
    [4, { label: "GPS Alt(ft).1", unit: "ft" }],
    [8, { label: "GPS Alt" }],
    [9, { label: "GPS Alt(custom)", unit: "custom" }],
    [10, { label: "GPS Z(m)", unit: "m" }],
    [11, { label: "GPS Alt ft", unit: "ft" }],
    [12, { label: "Aux GPS Alt(m)", unit: "m" }],
  ]);
  const altitude = (column, metersPerUnit) =>
    replayAltitude({ externalAltitudeSource: { column, metersPerUnit } }, channels, 0, 30.48);
  assert.equal(altitude(1, 1), "100 ft");
  assert.equal(altitude(4, 0.3048), "100 ft");
  assert.equal(altitude(8, 1), "30.48");
  assert.equal(altitude(9, 1), "30.48 custom");
  assert.equal(altitude(10, 1), "100 ft");
  assert.equal(altitude(12, 1), "100 ft");
  assert.equal(replayAltitude({ externalAltitudeSource: { column: 1, metersPerUnit: 1 } }, channels, 0, 35.4), "116.1 ft");
  setDisplayUnits({ ...defaults, altitude: "m" });
  assert.equal(altitude(11, 0.3048), "30.5 m");
  assert.equal(altitude(4, 0.3048), "30.5 m");
  setDisplayUnits({ ...defaults, altitude: "recorded" });
  assert.equal(altitude(1, 1), "30.48 m");
  assert.equal(altitude(4, 0.3048), "100 ft");
  setDisplayUnits({ ...defaults, speed: "km/h" });
  assert.equal(mapReading(channelScale({ label: "GPS speed(mph)", unit: "mph" }), 65), "104.6");
  setDisplayUnits({ ...defaults, speed: "recorded" });
  assert.equal(mapReading(channelScale({ label: "GPS speed(mph)", unit: "mph" }), 65), "65");
});

test("mixed packed GPS readings keep their own units and never assume a missing one", () => {
  const fixes = [{ sourceRow: 1, packedAltitudeUnit: "m" }, { sourceRow: 2, packedAltitudeUnit: "ft" }, { sourceRow: 3 }];
  const altitude = row => replayAltitude({ fixes }, new Map(), row, 30.48);
  assert.equal(altitude(1), "100 ft");
  assert.equal(altitude(2), "100 ft");
  assert.equal(altitude(3), "30.48");
  setDisplayUnits({ ...defaults, altitude: "recorded" });
  assert.equal(altitude(1), "30.48 m");
  assert.equal(altitude(2), "100 ft");
});

test("normalized values use temperature differences, not absolute readings, and preserve ambiguous units", () => {
  const scale = differenceScale("Temp1(°C)", "Temp2(°C)", "°C", 10);
  assert.equal(scale.unit, "°F");
  assert.equal(scale.format(10), "18");
  assert.ok(Math.abs(scale.invert(-18) + 10) < 1e-12);
  const mixed = differenceScale("Altitude(m)", "Distance(m)", "m", 100);
  assert.equal(mixed.unit, "m");
  assert.equal(mixed.convert(100), 100);
});
