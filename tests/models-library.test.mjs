import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultLibraryViewState,
  filterModels,
  groupModels,
  modelDisambiguator,
  sortModels,
} from "../test-results/js/models/library-model.js";

const sample = [
  {
    sourceKey: "aw::extra",
    modelKey: "extra::x20 pro aw",
    rootKey: "r1",
    rootPath: "RadioBackups\\X20ProAW",
    path: "RadioBackups\\X20ProAW\\extra.bin",
    archiveMember: null,
    modifiedMs: 2000,
    name: "Extra 330",
    board: "X20 Pro AW",
    ethosVersion: "1.5.19",
    format: "0.1.37",
    coveragePercent: 100,
    coverageLabel: "Full",
    editable: true,
    duplicateName: false,
    pinned: true,
    lastOpenedMs: 100,
    linkedAircraft: "Extra 330",
    suggestedAircraft: null,
    backupCount: 4,
    backups: [],
    brokenCount: 0,
    unusedCount: 0,
    unverifiedCount: 0,
  },
  {
    sourceKey: "rs::timber",
    modelKey: "timber::x20rs",
    rootKey: "r2",
    rootPath: "RadioBackups\\X20RS",
    path: "RadioBackups\\X20RS\\timber.bin",
    archiveMember: null,
    modifiedMs: 3000,
    name: "Timber X",
    board: "X20RS",
    ethosVersion: "1.6.2",
    format: "0.2.22",
    coveragePercent: 85,
    coverageLabel: "Partial",
    editable: false,
    duplicateName: true,
    pinned: false,
    lastOpenedMs: null,
    linkedAircraft: null,
    suggestedAircraft: "Timber X",
    backupCount: 2,
    backups: [],
    brokenCount: 1,
    unusedCount: 0,
    unverifiedCount: 1,
  },
  {
    sourceKey: "aw::timber",
    modelKey: "timber::x20 pro aw",
    rootKey: "r1",
    rootPath: "RadioBackups\\X20ProAW",
    path: "RadioBackups\\X20ProAW\\timber.bin",
    archiveMember: null,
    modifiedMs: 1000,
    name: "Timber X",
    board: "X20 Pro AW",
    ethosVersion: "1.5.19",
    format: "0.1.37",
    coveragePercent: 100,
    coverageLabel: "Full",
    editable: true,
    duplicateName: true,
    pinned: false,
    lastOpenedMs: 50,
    linkedAircraft: null,
    suggestedAircraft: null,
    backupCount: 1,
    backups: [],
    brokenCount: 0,
    unusedCount: 0,
    unverifiedCount: 0,
  },
];

test("filters by search, pinned, recent, linked, radio, and coverage", () => {
  const base = defaultLibraryViewState();
  assert.equal(filterModels(sample, base).length, 3);
  assert.equal(filterModels(sample, { ...base, quickFilter: "pinned" }).length, 1);
  assert.equal(filterModels(sample, { ...base, quickFilter: "recent" }).length, 2);
  assert.equal(filterModels(sample, { ...base, quickFilter: "linked" }).length, 1);
  assert.equal(filterModels(sample, { ...base, radio: "X20RS" }).length, 1);
  assert.equal(filterModels(sample, { ...base, coverage: "partial" }).length, 1);
  assert.equal(filterModels(sample, { ...base, search: "timber" }).length, 2);
});

test("sorts pinned first on modified sort and disambiguates duplicate names", () => {
  const sorted = sortModels(sample, "modified");
  assert.equal(sorted[0].sourceKey, "aw::extra");
  assert.equal(sorted[1].sourceKey, "rs::timber");

  const groups = groupModels(sample, "radio");
  assert.equal(groups.length, 2);
  assert.match(modelDisambiguator(sample[1]), /X20RS/);
  assert.doesNotMatch(modelDisambiguator(sample[0]), /X20 Pro AW/);
});
