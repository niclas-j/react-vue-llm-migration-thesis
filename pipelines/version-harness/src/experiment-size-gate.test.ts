import assert from "node:assert/strict";
import { test } from "vitest";
import {
  symbolFeaturesSha256,
  type SymbolFeatures,
} from "../../experiment-core/src/symbol-features.js";
import {
  DEFAULT_EXPERIMENT_SIZE_LIMITS,
  applyExperimentSizeGate,
  assertFrozenExperimentSizePlan,
  freezeExperimentSizeGateProvenance,
  resolveExperimentTaskSelection,
} from "./experiment-size-gate.js";

function task(symbolId: string, sourceFiles: number, locBundle: number) {
  const features: SymbolFeatures = {
    schemaVersion: "symbol-features-v1",
    locEntry: 10,
    locBundle,
    physicalLocBundle: locBundle,
    sourceFiles,
    testLoc: 10,
    testFiles: 1,
    numTests: 1,
    numAssertions: 1,
    cyclomaticApprox: 1,
    closureDepth: 1,
    firstPartyDependencies: Math.max(0, sourceFiles - 1),
    thirdPartyDependencies: 0,
    frameworkCoupledDependencies: 0,
    mocksOnClosure: 0,
    markers: [],
    coverageStatementsPct: null,
    coverageBranchesPct: null,
    coverageStatus: "unavailable",
  };
  return {
    repo: "owner/repo",
    symbolId,
    eligibility: { status: "eligible" as const },
    features,
    featureSha256: symbolFeaturesSha256(features),
  };
}

test("lässt Eligibility unangetastet und schließt nur übergroße Experimenttasks aus", () => {
  const small = task("S2:small.ts#small", 4, 800);
  const tooManyFiles = task(
    "S2:wide.ts#wide",
    DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles + 1,
    900,
  );
  const tooMuchCode = task(
    "S2:large.ts#large",
    10,
    DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle + 1,
  );

  const result = applyExperimentSizeGate([small, tooManyFiles, tooMuchCode]);

  assert.deepEqual(result.included, [small]);
  assert.equal(small.eligibility.status, "eligible");
  assert.deepEqual(
    result.excluded.map((entry) => ({
      symbolId: entry.task.symbolId,
      reasons: entry.reasons.map((reason) => reason.metric),
    })),
    [
      { symbolId: tooManyFiles.symbolId, reasons: ["sourceFiles"] },
      { symbolId: tooMuchCode.symbolId, reasons: ["locBundle"] },
    ],
  );
});

test("nimmt Tasks exakt auf den inklusiven Grenzen auf", () => {
  const boundary = task(
    "S2:boundary.ts#boundary",
    DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles,
    DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle,
  );
  const result = applyExperimentSizeGate([boundary]);
  assert.deepEqual(result.included, [boundary]);
  assert.deepEqual(result.excluded, []);
});

test("verweigert Experimentplanung ohne belastbare Größenfeatures", () => {
  assert.throws(
    () =>
      applyExperimentSizeGate([
        {
          repo: "owner/repo",
          symbolId: "S2:missing.ts#missing",
          eligibility: { status: "eligible" },
          features: { sourceFiles: 1 },
        },
      ]),
    /ungültige Größenfeatures/,
  );
});

test("verweigert Experimentplanung bei nicht hashgebundenen Größenfeatures", () => {
  const stale = task("S2:stale.ts#stale", 2, 100);
  stale.features.locBundle = 101;
  assert.throws(() => applyExperimentSizeGate([stale]), /Feature-Hash/);
});

test("erhält die Taskliste eines bereits eingefrorenen Batchplans unverändert", () => {
  const oversized = task(
    "S2:historic.ts#historic",
    DEFAULT_EXPERIMENT_SIZE_LIMITS.maxSourceFiles + 1,
    DEFAULT_EXPERIMENT_SIZE_LIMITS.maxLocBundle + 1,
  );
  const selection = resolveExperimentTaskSelection(
    [oversized],
    [{ repo: oversized.repo, symbolId: oversized.symbolId }],
  );
  assert.equal(selection.source, "frozen-plan");
  assert.deepEqual(selection.tasks, [oversized]);
  assert.equal(selection.gate, null);
});

test("validiert nur konsistente Frozen-v1/v2-Pläne als Grandfathering-Ausnahme", () => {
  const small = task("S2:small.ts#small", 4, 800);
  const large = task("S2:large.ts#large", 129, 10_001);
  const selection = applyExperimentSizeGate([small, large]);
  const v1 = {
    schemaVersion: "version-run-batch-plan-v1",
    tasks: [small, large],
  };
  const v2 = {
    schemaVersion: "version-run-batch-plan-v2",
    sourceTaskCount: 2,
    taskCount: 1,
    experimentSizeGate: freezeExperimentSizeGateProvenance(selection),
    tasks: selection.included,
  };

  assert.doesNotThrow(() => assertFrozenExperimentSizePlan(v1, { expectedPlanKind: "batch" }));
  assert.doesNotThrow(() => assertFrozenExperimentSizePlan(v2, { expectedPlanKind: "batch" }));
  assert.throws(
    () => assertFrozenExperimentSizePlan(v2, { expectedSourceTaskCount: 3 }),
    /Korpus-Taskzählung/,
  );
  assert.throws(
    () => assertFrozenExperimentSizePlan({ ...v1, schemaVersion: "version-run-batch-plan-v99" }),
    /Planschema/,
  );
  assert.throws(() => assertFrozenExperimentSizePlan({ ...v2, taskCount: 2 }), /Taskzählung/);
  assert.throws(
    () => assertFrozenExperimentSizePlan({ ...v2, experimentSizeGate: null }),
    /Gate-Provenienz/,
  );
  const incompleteReasons = structuredClone(v2);
  incompleteReasons.experimentSizeGate.excludedTasks[0].reasons =
    incompleteReasons.experimentSizeGate.excludedTasks[0].reasons.slice(0, 1);
  assert.throws(() => assertFrozenExperimentSizePlan(incompleteReasons), /Ausschlussgrund/);

  const matrixV2 = {
    ...v2,
    schemaVersion: "version-experiment-matrix-plan-v2",
    cells: [{ id: "a" }, { id: "b" }],
    taskCellCount: 2,
  };
  assert.doesNotThrow(() =>
    assertFrozenExperimentSizePlan(matrixV2, { expectedPlanKind: "matrix" }),
  );
  assert.throws(
    () => assertFrozenExperimentSizePlan(matrixV2, { expectedPlanKind: "batch" }),
    /Batch-Planschema/,
  );
  assert.throws(
    () => assertFrozenExperimentSizePlan(v2, { expectedPlanKind: "matrix" }),
    /Matrix-Planschema/,
  );
  assert.throws(
    () => assertFrozenExperimentSizePlan({ ...matrixV2, taskCellCount: 3 }),
    /Zellzählung/,
  );
});
