import assert from "node:assert/strict";
import { test } from "vitest";
import { resolveBatchGitProvenance } from "./batch-provenance.js";

const clean = (sha: string) => ({ sha, dirty: false, dirtyFiles: [] });

test("trennt geplanten Git-Stand vom später committierten Ausführungsstand", () => {
  assert.deepEqual(
    resolveBatchGitProvenance({
      dryRun: false,
      current: clean("execution"),
      existingPlan: { plannedFromGitSha: "planning" },
    }),
    {
      plannedFromGitSha: "planning",
      executionGitSha: "execution",
    },
  );
});

test("übernimmt bei alten Batchplänen den eingefrorenen Harness-SHA", () => {
  assert.equal(
    resolveBatchGitProvenance({
      dryRun: false,
      current: clean("execution"),
      existingPlan: { configuration: { harnessGitSha: "legacy-plan" } },
    }).plannedFromGitSha,
    "legacy-plan",
  );
});

test("erfasst Dirty-Ausführungen ohne Git-Gate", () => {
  assert.deepEqual(
    resolveBatchGitProvenance({
      dryRun: false,
      current: { sha: "execution", dirty: true, dirtyFiles: ["runs/pilot/batch-plan.json"] },
      existingPlan: { plannedFromGitSha: "planning" },
    }),
    { plannedFromGitSha: "planning", executionGitSha: "execution" },
  );
});
