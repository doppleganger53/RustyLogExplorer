import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canMove, classificationLabel, compareGroups, compareRecordings, libraryComparison, libraryScanPlan, matchesRecording, noFilters,
  recordingBranch, recordingDays, summarizeGroup,
} from "../test-results/js/library-model.js";

import { sameLogPath } from "../test-results/js/flight-api.js";
import { clockLabel, durationLabel, intervalLabel, timestampLabel } from "../test-results/js/library-format.js";

function recording(model, name, { reported, modified, classification = "flight", hasGps = false } = {}) {
  const path = `Synthetic/${model}/${name}`;
  return {
    path, model, name, modifiedMs: modified ? Date.parse(modified) : null,
    sizeBytes: name.length, classificationOverride: null, archived: false, moved: false,
    metadata: {
      path, classification, recordedDate: reported?.slice(0, 10) ?? null, recordedStart: reported ?? null,
      recordedSortMs: reported ? Date.parse(reported) : null, hasGps, canMoveNonFlight: classification === "nonFlight",
    },
  };
}

test("Recorded uses source timestamps, with missing dates last and Modified available independently", () => {
  const march = recording("Cedar", "March.csv", { reported: "2026-03-01T12:00:00Z", modified: "2026-12-01" });
  const july = recording("Juniper", "July.csv", { reported: "2026-07-20T12:00:00Z", modified: "2026-07-21" });
  const unknownEarliest = recording("Cedar", "Bench.csv", { modified: "2026-04-01", classification: "generic" });
  const unknownLatest = recording("Juniper", "Prompts.csv", { modified: "2026-10-01", classification: "unreadable" });
  const files = [july, unknownEarliest, march, unknownLatest];
  const ordered = (column, direction) => files.toSorted((a, b) => compareRecordings(a, b, column, direction));
  assert.deepEqual(ordered("recorded", 1), [march, july, unknownEarliest, unknownLatest]);
  assert.deepEqual(ordered("recorded", -1), [july, march, unknownLatest, unknownEarliest]);
  assert.deepEqual(ordered("modified", -1), [march, unknownLatest, july, unknownEarliest]);
  const cedar = summarizeGroup({ model: "Cedar" }, [march, unknownEarliest]);
  const juniper = summarizeGroup({ model: "Juniper" }, [july, unknownLatest]);
  assert(compareGroups(cedar, juniper, "recorded", -1) > 0);
  assert(compareGroups(cedar, juniper, "modified", -1) < 0);
});

test("model, filename, and recorded date search combine with GPS, site, and inclusive date filters", () => {
  const cedar = recording("Cedar Trainer", "Cedar-12.csv", { reported: "2026-07-20T09:00:00Z", hasGps: true });
  const juniper = recording("Juniper Trainer", "Juniper-2026-07-20.csv",
    { reported: "2026-07-20T10:00:00Z", hasGps: true });
  const unknown = recording("Trainer", "Bench-2026-07-20.csv", { modified: "2026-07-20", classification: "generic" });
  const files = [cedar, juniper, unknown];
  const site = (_meta, file) => file.model === cedar.model ? 4 : 5;
  const search = (terms, filters = noFilters) => files.filter(file => matchesRecording(file, terms, filters, site));
  assert.deepEqual(search([]), files);
  assert.deepEqual(search(["2026-07-20"]), files);
  assert.deepEqual(search(["juniper", "trainer", "2026-07-20"]), [juniper]);
  assert.deepEqual(search([], { ...noFilters, hideOther: true }), [cedar, juniper]);
  const dated = { ...noFilters, from: "2026-07-20", to: "2026-07-20" };
  assert.deepEqual(search([], dated), [cedar, juniper]);
  assert.deepEqual(search(["trainer"], { ...dated, gps: true, site: "4" }), [cedar]);
});

test("manual labels change grouping without changing source-based eligibility", () => {
  const bench = recording("Cedar", "Bench.csv", { classification: "nonFlight" });
  assert.equal(recordingBranch(bench), "nonFlights");
  assert.equal(canMove(bench), false);
  assert.equal(canMove({ ...bench, archived: true }), true);
  assert.equal(canMove({ ...bench, archived: true, moved: true }), false);
  const override = { ...bench, archived: true, classificationOverride: "flight" };
  assert.equal(recordingBranch(override), "flights");
  assert.equal(classificationLabel(override), "Flight (manual)");
  assert.equal(canMove(override), false);
  const tentative = recording("Cedar", "Short.csv", { classification: "tentative" });
  assert.equal(recordingBranch(tentative), "flights");
  assert.equal(classificationLabel(tentative), "Tentative flight");
  assert.equal(canMove({ ...tentative, archived: true, classificationOverride: "nonFlight" }), false);
  assert.equal(recordingBranch(recording("Cedar", "Prompts.csv", { classification: "unreadable" })), "other");
});

test("recording days use source dates and keep unknown dates last in both directions", () => {
  const march = recording("Cedar", "Cedar.csv", { reported: "2026-03-01T23:58:00-04:00" });
  const june = recording("Cedar", "a.csv", { reported: "2026-06-15T12:01:50.150" });
  const later = recording("Cedar", "b.csv", { reported: "2026-06-15T12:01:50.151" });
  const unknown = recording("Cedar", "Cedar-2026-08-09.csv", { modified: "2026-09-10" });
  const files = [unknown, march, later, june];
  const groups = desc => recordingDays(files.toSorted((a, b) => compareRecordings(a, b, "recorded", desc ? -1 : 1)),
    "recorded", desc);
  assert.deepEqual(groups(true), [
    { date: "2026-06-15", files: [later, june], latest: true },
    { date: "2026-03-01", files: [march], latest: false },
    { date: "", files: [unknown], latest: false },
  ]);
  assert.deepEqual(groups(false).map(group => group.files), [[march], [june, later], [unknown]]);
  assert.deepEqual(recordingDays([unknown], "recorded", true), [{ date: "", files: [unknown], latest: true }]);
});

test("US clock labels never shift source zones or drop seconds from duration calculations", () => {
  assert.equal(clockLabel(0), "12:00 AM");
  assert.equal(clockLabel(720), "12:00 PM");
  assert.equal(timestampLabel("2026-11-21T16:03:10.912-04:00"), "2026-11-21 4:03 PM");
  assert.equal(timestampLabel("09:08:59.999"), "9:08 AM");
  const range = (startTimestamp, endTimestamp) => intervalLabel({ startTimestamp, endTimestamp });
  assert.equal(range("11:59:55", "12:00:59"), "11:59 AM – 12:00 PM");
  assert.equal(range("2026-11-21T23:59:59", "2026-11-22T00:01:00"), "2026-11-21 11:59 PM – 2026-11-22 12:01 AM");
  assert.equal(range("2026-11-21T16:03:10", "2026-11-21T16:12:52"), "4:03 PM – 4:12 PM");
  assert.equal(range("12:00:00.001", "12:00:00.002"), "12:00 PM");
  assert.equal(range("2026-11-21", "2026-11-21"), "2026-11-21");
  assert.equal(durationLabel(582), "9m 42s");
  assert.equal(durationLabel(3599.9), "1h 0m 00s");
  assert.equal(durationLabel(null), "Unknown");
  assert.equal(durationLabel(0.01), "<1s");
});

test("Compare uses the clicked recording as primary and all remaining checked logs in check order", () => {
  const checked = ["first", "second", "third", "fourth", "fifth"];
  assert.deepEqual(libraryComparison("third", checked), {
    role: "set", paths: ["third", "first", "second", "fourth", "fifth"],
  });
  assert.deepEqual(libraryComparison("sixth", checked), { role: "set", paths: ["sixth", ...checked] });
  assert.deepEqual(libraryComparison("second", ["first"]), { role: "set", paths: ["second", "first"] });
  assert.equal(libraryComparison("first", ["first"]), null);
  assert.deepEqual(libraryComparison("first", []), { role: "compare", path: "first" });
});

test("equivalent Windows log paths are distinct from same-named logs in different folders", () => {
  assert(sameLogPath("//?/C:/Library/Trainer.CSV", "c:\\library\\trainer.csv"));
  assert(sameLogPath("//?/UNC/Server/Logs/B.csv", "//server/logs/b.csv"));
  assert(!sameLogPath("A/flight.csv", "B/flight.csv"));
});

test("Library queues only active metadata misses and keeps uncached archive entries idle", () => {
  const active = recording("Cedar", "known.csv");
  const missing = { ...recording("Cedar", "added.csv"), metadata: null };
  const archived = { ...recording("Cedar", "parked.csv"), archived: true };
  const cold = { ...recording("Glider", "old.csv"), metadata: null, archived: true };
  const files = [{ files: [active, missing, archived] }, { files: [cold] }];
  const plan = libraryScanPlan(files);
  assert.deepEqual([...plan.pending.keys()], [missing.path]);
  assert.equal(plan.cached, 2);
  assert.equal(plan.archived, 2);
  assert.equal(classificationLabel(cold), "Not indexed");
  assert.equal(classificationLabel(missing), "Checking…");
  cold.archived = false;
  assert.deepEqual([...libraryScanPlan(files).pending.keys()], [cold.path, missing.path]);
});

test("Library schedules similar sizes together without reordering rows or breaking ties", () => {
  const files = [900, 42, 300, 42].map((sizeBytes, i) => ({
    ...recording("Cedar", i + ".csv"), sizeBytes, metadata: null,
  }));
  const before = files.slice();
  const plan = libraryScanPlan([{ files }]);
  assert.deepEqual([...plan.pending.values()], [before[1], before[3], before[2], before[0]]);
  assert.deepEqual(files, before);
});
