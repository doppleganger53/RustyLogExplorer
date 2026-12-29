import test from "node:test";
import assert from "node:assert/strict";
import {
  formatEthosChecklistMarkdown,
  formatStandardsMarkdown,
  validateStandardDraft,
} from "../test-results/js/models/standards-model.js";

test("validates standard drafts and formats markdown/ETHOS reports", () => {
  assert.match(validateStandardDraft("", ["throttle_cut"]), /Enter a name/);
  assert.match(validateStandardDraft("Test", []), /at least one function/);
  assert.equal(validateStandardDraft("Core", ["throttle_cut"]), null);

  const report = {
    standard: {
      id: "core",
      name: "Core Safety",
      description: "Desc",
      builtin: true,
      roles: ["throttle_cut", "failsafe"],
    },
    referenceKey: "ref",
    referenceName: "Extra 330",
    referenceBoard: "X20 Pro AW",
    referenceSummaries: { throttle_cut: "M1 · SF up → -100", failsafe: "Hold" },
    sameCount: 1,
    differentCount: 1,
    missingCount: 0,
    cannotDetermineCount: 1,
    targets: [
      {
        sourceKey: "t1",
        name: "Timber X",
        board: "X20RS",
        referenceSummaries: { throttle_cut: "M1 · SF up → -100", failsafe: "Hold" },
        cells: {
          throttle_cut: {
            role: "throttle_cut",
            status: "different",
            targetSummary: "M4 · SG up → -100",
            matchNote: "Matched by role: M1 (Throttle) ↔ M4 (Motor Safe).",
            diffs: [{ setting: "Active condition", reference: "SF up", target: "SG up", differs: true }],
            ethosSteps: ["Open Throttle Cut → M4 on Timber X.", "Change Active condition from 'SG up' to 'SF up'."],
            targetSettingPath: null,
          },
          failsafe: {
            role: "failsafe",
            status: "cannot_determine",
            targetSummary: "Decoder limit",
            matchNote: "RF module 2 failsafe mode is outside verified coverage.",
            diffs: [],
            ethosSteps: ["Verify Failsafe Policy manually on Timber X in ETHOS."],
            targetSettingPath: null,
          },
        },
      },
    ],
  };

  const md = formatStandardsMarkdown(report);
  assert.match(md, /# Model Standards Report · Core Safety/);
  assert.match(md, /Different \(M4 · SG up → -100\)/);
  assert.match(md, /Cannot determine/);

  const checklist = formatEthosChecklistMarkdown(report);
  assert.match(checklist, /## Timber X \(X20RS\)/);
  assert.match(checklist, /Change Active condition from 'SG up' to 'SF up'/);
});
