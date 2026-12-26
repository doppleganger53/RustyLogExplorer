import assert from "node:assert/strict";
import test from "node:test";
import { defaults, setDisplayUnits } from "../test-results/js/display-units.js";
import {
  chartGeometry, chartWindow, formatDelta, formatReading, relatedSeries, sourceFor,
} from "../test-results/js/trends/chart-model.js";

const current = {
  aircraft: "Trainer", metric: "servoCurrent", label: "ELE L curr(A)",
  component: "device:elel", unit: "A", peak: true, relative: true,
};
const temperature = {
  ...current, metric: "servoTemperature", label: "ELE L temp(°C)", unit: "°C", relative: false,
  points: [{ flightId: "old", value: 0 }, { flightId: "new", value: null }],
};
const fahrenheit = {
  ...temperature, label: "ELE L temp(°F)", unit: "°F",
  points: [{ flightId: "old", value: null }, { flightId: "new", value: 68 }],
};

test("historical links choose the paired channel actually present, retaining gaps", () => {
  const fleet = [fahrenheit, temperature, { ...temperature, aircraft: "Other" },
    { ...temperature, component: "device:eler" }];
  assert.deepEqual(relatedSeries(current, fleet, "old"), [temperature]);
  assert.deepEqual(relatedSeries(current, fleet, "new"), [fahrenheit]);
  assert.deepEqual(relatedSeries(current, [fahrenheit], "old"), [fahrenheit]);
  assert.deepEqual(relatedSeries(current, fleet, "absent"), []);
});

test("Since change follows the latest marker or resets to Lifetime with all points", () => {
  const points = Array.from({ length: 18 }, (_, i) => ({ flightId: String(i) }));
  const series = { points, markers: ["4", "10"] };
  assert.deepEqual(chartWindow(series, "since"), {
    range: "since", points: points.slice(10), sinceAvailable: true,
  });
  for (const markers of [[], ["4", "missing"]]) {
    assert.deepEqual(chartWindow({ points, markers }, "since"), {
      range: "lifetime", points, sinceAvailable: false,
    });
    assert.deepEqual(chartWindow({ points, markers }, "last15"), {
      range: "last15", points: points.slice(-15), sinceAvailable: false,
    });
  }
});

test("current threshold precision and temperature changes use different display operations", () => {
  assert.equal(formatReading(current, 1.344), "1.344 A");
  assert.equal(formatReading(current, 1.34), "1.34 A");
  assert.equal(formatDelta(current, 20), "+20%");
  assert.equal(formatDelta({ metric: "vfr" }, -8), "−8 pp");
  assert.equal(formatReading(temperature, 0), "32 °F");
  assert.equal(formatDelta(temperature, 10), "+18 °F");
  try {
    setDisplayUnits({ ...defaults, temperature: "°C" });
    assert.equal(formatReading(fahrenheit, 68), "20 °C");
    assert.equal(formatDelta(fahrenheit, -18), "−10 °C");
  } finally {
    setDisplayUnits(defaults);
  }
});

test("gaps break the path without skewing the numeric scale, and guides remain visible", () => {
  const points = [5, 6, null, 5].map(value => ({ value }));
  const plot = chartGeometry(points, 6, 4);
  assert.equal(plot.path.replace(/[^ML]/g, ""), "MLM");
  assert.ok(plot.lo > 0 && plot.lo < 4 && plot.hi > 6);
  const zero = chartGeometry([{ value: 0 }], null, null);
  assert.equal(zero.x(0), 50);
  assert.equal(zero.y(0), 50);
  assert.equal(chartGeometry([{ value: null }], null, null).empty, true);
});

test("inspection requires the exact recording, flight bounds, sensor and extremum", () => {
  const flight = { id: "second", digest: "source", aircraft: "Trainer", startSourceRow: 30, endSourceRow: 45 };
  const point = { flightId: "second", value: 1.34 };
  const metric = { channelId: 9, label: current.label, unit: "A", max: { value: 1.34, sourceRow: 41 } };
  const source = { digest: "source", candidate: flight, decision: "accept", interval: { metrics: [metric] } };
  const invalid = [
    { ...source, digest: "replaced" },
    { ...source, candidate: { ...flight, startSourceRow: 1, endSourceRow: 20 } },
    { ...source, interval: { metrics: [metric, metric] } },
    { ...source, interval: { metrics: [{ ...metric, unit: "mA" }] } },
    { ...source, interval: { metrics: [{ ...metric, duplicateHeader: true }] } },
    { ...source, interval: { metrics: [{ ...metric, max: { value: 1.34, sourceRow: 46 } }] } },
    { ...source, interval: { metrics: [{ ...metric, max: { value: 1.344, sourceRow: 41 } }] } },
    { ...source, decision: "reject" },
    { ...source, decision: "pending" },
  ];
  assert.equal(sourceFor(current, flight, point, invalid), undefined);
  assert.deepEqual(sourceFor(current, flight, point, [...invalid, source]), {
    candidate: flight, target: { channelId: 9, sourceRow: 41 },
  });
});

test("Telemetry inspection targets the original minimum row and never substitutes another flight for a gap", () => {
  const series = { aircraft: "Trainer", label: "Rx VFR(%)", unit: "%", peak: false };
  const flight = { id: "first", digest: "source", aircraft: "Trainer", startSourceRow: 0, endSourceRow: 12 };
  const point = { flightId: flight.id, value: 0 };
  const metric = { channelId: 4, label: series.label, unit: series.unit,
    min: { value: 0, sourceRow: 0 }, max: { value: 96, sourceRow: 7 } };
  const sources = [{ digest: flight.digest, candidate: flight, decision: "accept", interval: { metrics: [metric] } }];
  assert.deepEqual(sourceFor(series, flight, point, sources)?.target, { channelId: 4, sourceRow: 0 });
  assert.equal(sourceFor(series, flight, { ...point, value: null }, sources), undefined);
  assert.equal(sourceFor(series, flight, { ...point, flightId: "second" }, sources), undefined);
});
