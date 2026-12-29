import assert from "node:assert/strict";
import test from "node:test";
import { defaults, setDisplayUnits } from "../test-results/js/display-units.js";
import {
  chartGeometry, chartWindow, contextValue, flightLabel, formatDelta, formatReading, pan, reading, zoom,
} from "../test-results/js/trends/chart-model.js";

const current = { label: "ELE L curr(A)", unit: "A", originalUnit: "A" };
const temperature = { label: "ELE L temp(°F)", unit: "°C", originalUnit: "°F" };
function point(value, extra = {}) {
  const window = value === null ? null : { value };
  return { period: "first", raw: window, sustained: window, absoluteRaw: null, runs: [],
    absoluteSustained: null, median: null, threshold: null, ...extra };
}

test("Last 20 counts gaps, Since change includes the latest marker and All keeps history", () => {
  const points = Array.from({ length: 23 }, (_, i) => point(i % 3 ? i : null, { flightId: String(i) }));
  const sensor = { points, markers: ["4", "10"] };
  assert.deepEqual(chartWindow(sensor, "last20"), { range: "last20", first: 3, count: 20, sinceAvailable: true });
  assert.deepEqual(chartWindow(sensor, "since"), { range: "since", first: 10, count: 13, sinceAvailable: true });
  assert.deepEqual(chartWindow(sensor, "all"), { range: "all", first: 0, count: 23, sinceAvailable: true });
  for (const markers of [[], ["4", "missing"]]) {
    assert.deepEqual(chartWindow({ points, markers }, "since"), {
      range: "all", first: 0, count: 23, sinceAvailable: false,
    });
  }
});

test("panning is bounded and zoom keeps the selected flight inside the span", () => {
  assert.deepEqual(pan(80, 20, -5), { first: 0, count: 20 });
  assert.deepEqual(pan(80, 20, 65), { first: 60, count: 20 });
  assert.deepEqual(pan(3, 20, 65), { first: 0, count: 3 });
  for (const anchor of [15, 22, 34]) {
    const span = zoom(80, { first: 15, count: 20 }, true, anchor);
    assert.ok(span.first <= anchor && span.first + span.count > anchor);
    assert.equal(span.count, 13);
    const wider = zoom(80, span, false, anchor);
    assert.ok(wider.first <= anchor && wider.first + wider.count > anchor);
    assert.equal(wider.count, 20);
  }
  assert.deepEqual(zoom(3, { first: 0, count: 3 }, true, 0), { first: 0, count: 3 });
  assert.deepEqual(zoom(30, { first: 29, count: 1 }, true, 29), { first: 29, count: 1 });
});

test("gaps and period boundaries break the line, raw extremes and per-flight guides set the scale", () => {
  const plot = chartGeometry([point(5, { threshold: 4, median: 6 }), point(6, { raw: { value: 13 } }),
    point(null), point(5), point(7, { period: "second", threshold: 3, median: 4 })], false);
  assert.equal(plot.path.replace(/[^ML]/g, ""), "MLMM");
  assert.deepEqual(plot.raw, [5, 13, null, 5, 7]);
  assert.equal(plot.guide("threshold"), `M0 ${plot.y(4)}H12.5M87.5 ${plot.y(3)}H100`);
  assert.ok(plot.lo > 0 && plot.lo < 3 && plot.hi > 13);
  const zero = chartGeometry([point(0)], false);
  assert.equal(zero.x(0), 50);
  assert.equal(zero.y(0), 50);
  assert.equal(chartGeometry([point(null)], false).empty, true);
});

test("reference, exposure and missing markers stay inside even a narrow voltage axis", () => {
  const plot = chartGeometry([point(4.5, { runs: [{}] }), point(4.501), point(null)], false);
  const marks = plot.marks(0, true, true);
  assert.ok(marks.every(m => m.top >= 0 && m.top <= 100));
  assert.equal(marks.find(m => m.kind === "te-member").top, 100);
  assert.equal(marks.find(m => m.kind === "te-event").top, 0);
  assert.equal(marks.find(m => m.kind === "te-picked").top, plot.y(4.5));
  assert.deepEqual(plot.marks(2, false, true), [{ kind: "te-missing", top: 95 }, { kind: "te-picked", top: 95 }]);
});

test("temperature rises and absolute values stay distinct across display preferences and missing baselines", () => {
  const measured = point(10, { absoluteRaw: 30, absoluteSustained: 30 });
  const noBase = point(100);
  const plot = chartGeometry([measured, noBase, measured], true);
  assert.deepEqual(plot.sustained, [10, null, 10]);
  assert.deepEqual(plot.raw, [10, null, 10]);
  assert.ok(plot.hi < 100);
  assert.equal(plot.path.replace(/[^ML]/g, ""), "MM");
  assert.equal(reading(temperature, measured, "raw"), "86 °F · ΔT +18 °F");
  assert.equal(reading(temperature, noBase, "sustained"), "212 °F");
  try {
    setDisplayUnits({ ...defaults, temperature: "°C" });
    assert.equal(reading(temperature, measured, "sustained"), "30 °C · ΔT +10 °C");
    setDisplayUnits({ ...defaults, temperature: "recorded" });
    assert.equal(reading(temperature, measured, "sustained"), "86 °F · ΔT +18 °F");
    assert.equal(reading({ ...temperature, originalUnit: "°C" }, measured, "raw"), "30 °C · ΔT +10 °C");
  } finally {
    setDisplayUnits(defaults);
  }
});

test("readings preserve current precision, zero, percentages, RF units and explicit gaps", () => {
  assert.equal(formatReading(current, 1.344), "1.344 A");
  assert.equal(formatDelta({ label: "VFR(%)", unit: "%" }, -8), "−8 pp");
  assert.equal(formatReading({ label: "RSSI", unit: "dB" }, 12), "12 dB");
  assert.equal(reading(current, point(0), "raw"), "0 A");
  assert.equal(reading(current, point(null), "raw"), "—");
  assert.equal(contextValue({ label: "Drive demand", value: null, unit: "%" }), "Unavailable");
  assert.equal(flightLabel({ displayStart: "Yesterday", number: null }), "In app · Yesterday");
  assert.equal(flightLabel({ number: 12 }), "Flight #12");
});
