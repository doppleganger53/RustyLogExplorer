import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultFleetDiagnosticsViewState,
  filterFleetFindings,
  flattenFleetFindings,
  formatFleetDiagnosticsCsv,
  formatFleetDiagnosticsMarkdown,
} from "../test-results/js/models/fleet-diagnostics-model.js";

const snapshot = {
  totalModels: 2,
  brokenCount: 1,
  unusedCount: 1,
  unverifiedCount: 1,
  cleanCount: 0,
  models: [
    {
      sourceKey: "m1",
      path: "extra.bin",
      archiveMember: null,
      name: "Extra 330",
      board: "X20 Pro AW",
      format: "0.1.37",
      coveragePercent: 100,
      coverageLabel: "Full",
      report: {
        gaps: [],
        brokenCount: 1,
        unusedCount: 1,
        unverifiedCount: 0,
        findings: [
          {
            id: "f1",
            category: "missing_sensor",
            severity: "broken",
            confirmed: true,
            title: "SF4 references missing sensor",
            reason: "Slot 7 missing",
            objectIds: ["functions[3]"],
            fields: ["functions[3].elements[0].source"],
            signalPath: "SF4 → telemetry.sensors[7] [missing]",
          },
          {
            id: "f2",
            category: "override",
            severity: "warning",
            confirmed: true,
            title: "Mix 2 superseded",
            reason: "Later Replace covers all modes",
            objectIds: ["mixes[1]"],
            fields: [],
            signalPath: "mixes[1] → channels[0]",
          },
        ],
      },
    },
    {
      sourceKey: "m2",
      path: "cub.bin",
      archiveMember: null,
      name: "Carbon Cub",
      board: "X20RS",
      format: "0.2.22",
      coveragePercent: 85,
      coverageLabel: "Partial",
      report: {
        gaps: ["Mix decoding is incomplete."],
        brokenCount: 0,
        unusedCount: 0,
        unverifiedCount: 1,
        findings: [
          {
            id: "f3",
            category: "chain",
            severity: "unverified",
            confirmed: false,
            title: "Ineffective chain (L4)",
            reason: "Incomplete coverage may hide other uses.",
            objectIds: ["logic_switches[3]"],
            fields: [],
            signalPath: "L4",
          },
        ],
      },
    },
  ],
};

test("flattens, filters, and exports fleet diagnostic findings", () => {
  const flat = flattenFleetFindings(snapshot);
  assert.equal(flat.length, 3);

  const base = defaultFleetDiagnosticsViewState();
  assert.equal(filterFleetFindings(flat, { ...base, certainty: "confirmed" }).length, 2);
  assert.equal(filterFleetFindings(flat, { ...base, certainty: "unverified" }).length, 1);
  assert.equal(filterFleetFindings(flat, { ...base, category: "missing_sensor" }).length, 1);
  assert.equal(filterFleetFindings(flat, { ...base, modelKey: "m2" }).length, 1);

  const csv = formatFleetDiagnosticsCsv(flat);
  assert.match(csv, /Missing sensor/);
  assert.match(csv, /Extra 330/);

  const md = formatFleetDiagnosticsMarkdown(snapshot, flat);
  assert.match(md, /# Fleet Signal-Flow Diagnostics/);
  assert.match(md, /Carbon Cub/);
});
