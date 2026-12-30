import assert from "node:assert/strict";
import test from "node:test";
import { defaults, setDisplayUnits } from "../test-results/js/display-units.js";
import { cancelInspection, inspect, ruleSummary, selectedContext } from "../test-results/js/trends/readings.js";
import {
  chartGeometry, chartWindow, contextValue, coveragePercent, driftWindow, exposureLabel, findingSummary, flightLabel, formatDelta,
  formatReading, pan, reading, zoom,
} from "../test-results/js/trends/chart-model.js";

const current = { label: "ELE L curr(A)", unit: "A", originalUnit: "A" };
test("drift evidence shows the fitted span and margin in the pilot's display units", () => {
  const points = Array.from({length: 15}, () => ({margin: 5}));
  const drift = {indices: [0, 1, 3, 4, 5, 6, 7, 8, 10, 12, 13, 14], slope: 0.5, intercept: 20};
  assert.match(findingSummary({...temperature, points}, {drift}), /12 comparable flights was \+9\.9 °F.*9 °F/);
  assert.match(findingSummary({label: "VFR(%)", unit: "%", points}, {drift}), /\+5\.5 pp.*5 pp/);
});
test("coverage labels distinguish the qualification and complete-coverage boundaries", () => {
  assert.deepEqual([0, .74999, .75, .99999, 1].map(coveragePercent), ["0%", "74.9%", "75%", "99.9%", "100%"]);
});
test("summaries distinguish verified portions from the original unverified RF stretch", () => {
  const runs = [{rule: "Path VFR low (unverified)"}, {rule: "Path VFR low"}];
  assert.equal(exposureLabel({runs}), "1 verified · 1 unverified");
  assert.equal(exposureLabel({runs: runs.slice(1)}), "1 continuous run");
  assert.equal(exposureLabel({runs: []}), "");
});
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

test("the drift fit follows native qualified ordinals across gaps, skipped flights and a distant history window", () => {
  const indices = [3, 4, 6, 8, 9, 10, 12, 24, 25, 26, 27, 28];
  const drift = { indices, intercept: 30, slope: -.5 };
  const points = Array.from({ length: 100 }, (_, i) => point(indices.includes(i) ? 27 : null));
  points[7] = point(28, { explained: true });
  const { first, count } = driftWindow(points.length, drift);
  assert.equal(first, 3);
  assert.equal(count, 26);
  const plot = chartGeometry(points.slice(first, first + count), false, drift, first);
  assert.equal(plot.driftPath, indices.map((index, i) =>
    (i ? "L" : "M") + plot.x(index - first) + " " + plot.y(30 - .5 * i)).join(""));
  assert.ok(plot.hi > 30 && plot.lo < 24.5);
  assert.equal(plot.sustained[4], 28);
  assert.equal(plot.sustained[2], null);
  assert.equal(chartGeometry(points.slice(-20), false, drift, 80).driftPath, "");
  assert.equal(chartGeometry(points, false).driftPath, "");
  assert.equal(formatDelta(temperature, drift.slope), "−0.9 °F");
});

test("zoom clips the fit inside a gap without inventing readings or extrapolating past the final flight", () => {
  const drift = { indices: [3, 13, 14], intercept: 1, slope: 10 };
  const gap = chartGeometry(Array.from({ length: 5 }, () => point(null)), false, drift, 5);
  assert.equal(gap.driftPath, `M0 ${gap.y(3)}L100 ${gap.y(7)}`);
  assert.equal(gap.path, "");
  assert.ok(gap.raw.every(v => v === null));
  const end = chartGeometry([point(11), point(21), point(22)], false, drift, 13);
  assert.equal(end.driftPath, `M0 ${end.y(11)}L50 ${end.y(21)}`);
});

test("explained readings retain raw, sustained, event and pin evidence, including raw-only flights", () => {
  const p = point(4, { raw: { value: 9 }, explained: true, qualified: false, runs: [{}] });
  const plot = chartGeometry([p, { ...p, sustained: null }, point(4, { qualified: false })], false);
  for (const i of [0, 1]) {
    const marks = plot.marks(i, false, true);
    assert.equal(marks.find(m => m.kind === "te-raw").top, plot.y(9));
    assert.equal(marks.find(m => m.kind === "te-event").top, 0);
    assert.equal(marks.find(m => m.kind === "te-explained").top, plot.y(i ? 9 : 4));
    assert.equal(marks.find(m => m.kind === "te-picked").top, plot.y(i ? 9 : 4));
  }
  assert.ok(!plot.marks(2, false, false).some(m => m.kind === "te-explained"));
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

test("context and rules follow the selected sample and equipment period", () => {
  const p = point(1, {
    raw: { row: 80 }, sustained: { row: 40 },
    context: [{ label: "Throttle", value: 50, unit: "%" }],
    rawContext: [{ label: "Throttle", value: 90, unit: "%" }],
  });
  assert.deepEqual(selectedContext(p, "raw"), { label: "Raw · row 80", values: p.rawContext });
  assert.deepEqual(selectedContext(p, "sustained"), { label: "Sustained · row 40", values: p.context });
  assert.equal(selectedContext({ ...p, rawContext: [] }, "raw").values, p.context);
  assert.equal(selectedContext(point(null), "raw"), null);
  const sensor = { rule: { eventEnabled: false }, periodRules: { first: { eventEnabled: true } } };
  assert.match(ruleSummary(sensor, p), /Continuous exposure/);
  assert.match(ruleSummary(sensor, { ...p, period: "replacement" }), /Context only/);
});

function delayedReading() {
  const calls = [];
  const ctx = {
    snapshot: { revision: 1 }, sensor: { ...current, id: "servo" }, finding: null, isCurrent: () => true,
    actions: { openReading(request) {
      const deferred = Promise.withResolvers();
      calls.push({ ...deferred, request });
      return deferred.promise;
    } },
  };
  const cell = { value: "Cell 1" };
  const anchor = { pressed: true, getAttribute() { return String(this.pressed); } };
  const scope = { querySelector: selector => selector.includes("contributor") ? cell : anchor };
  const button = {
    disabled: false, ownerDocument: { querySelector: () => null },
    closest: selector => selector === "dialog" ? null : scope,
  };
  const warning = { textContent: "" };
  const open = () => inspect(ctx, point(1), "raw", button, warning);
  return { calls, open, cell, anchor, warning, button };
}

test("changing anchor or cell while opening clears pending state on stale failure or return", async () => {
  for (const reason of ["anchor", "contributor"]) {
    const { calls, open, cell, anchor, warning, button } = delayedReading();
    const pending = open();
    assert.ok(button.disabled);
    assert.equal(calls[0].request.isCurrent(), true);
    if (reason === "anchor") anchor.pressed = false;
    else cell.value = "Cell 2";
    assert.equal(calls[0].request.isCurrent(), false);
    if (reason === "anchor") calls[0].reject(new Error("stale failure"));
    else calls[0].resolve(false);
    await pending;
    assert.equal(warning.textContent, "");
    assert.equal(button.disabled, false);
  }
});

test("a late success or rejection never clears a newer open or its error", async () => {
  const { calls, open, warning, button } = delayedReading();
  const old = open();
  cancelInspection(warning);
  assert.equal(warning.textContent, "");
  const newer = open();
  assert.equal(calls[0].request.isCurrent(), false);
  calls[0].resolve(true);
  await old;
  assert.match(warning.textContent, /Opening/);
  assert.ok(button.disabled);
  cancelInspection(warning);
  const latest = open();
  calls[2].reject(new Error("Current recording unavailable"));
  await latest;
  calls[1].reject(new Error("Earlier failure"));
  await newer;
  assert.equal(warning.textContent, "Current recording unavailable");
  assert.equal(button.disabled, false);
});
