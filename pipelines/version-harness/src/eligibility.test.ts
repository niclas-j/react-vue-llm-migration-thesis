import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { hashFile } from "../../experiment-core/src/fs.js";
import {
  ELIGIBILITY_POLICY,
  ELIGIBILITY_SCHEMA,
  LEGACY_ELIGIBILITY_SCHEMA,
  applyStaticGatesToArtifact,
  assertEligibleArtifact,
  buildEligibilityInput,
  canReuseEligibilityArtifact,
  freezeAdmitsArtifact,
  canReuseExecutionEvidence,
  classifyEligibilityRuns,
  classifyGoldFailure,
  eligibilityArtifactPath,
  eligibilityInputsCompatible,
  evaluateEligibility,
  goldCanaryCacheKey,
  hashQualificationTree,
  readEligibilityArtifact,
  type EligibilityArtifact,
} from "./eligibility.js";
import { PREVIOUS_ELIGIBILITY_POLICY_VERSION } from "./harness-policy.js";
import { STATIC_GATES_VERSION, staticGateRulesSha256 } from "./static-gate-rules.js";
import {
  failureLocation,
  formatCollectionDiagnostic,
  materializeTree,
  resetMaterializedTree,
  runScoped,
  safeQualificationWorkerCount,
  scopedExecutionPlan,
  type SymbolOut,
} from "./run.js";
import {
  extractSymbolFeatures,
  symbolFeaturesSha256,
} from "../../experiment-core/src/symbol-features.js";

function fixture(): {
  root: string;
  beforeDir: string;
  afterDir: string;
  symbol: SymbolOut;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-eligibility-"));
  const beforeDir = path.join(root, "before");
  const afterDir = path.join(root, "after");
  fs.mkdirSync(path.join(beforeDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(beforeDir, "src/unit.ts"), "export const value = 1;\n");
  fs.writeFileSync(path.join(afterDir, "src/unit.ts"), "export const value = 2;\n");
  fs.writeFileSync(path.join(afterDir, "test/unit.test.ts"), "test('unit', () => {});\n");
  fs.writeFileSync(
    path.join(afterDir, "package.json"),
    JSON.stringify({
      scripts: { test: "vitest" },
      devDependencies: { vitest: "1.0.0" },
    }),
  );
  const features = extractSymbolFeatures({
    entryContent: "export const value = 1;\n",
    sourceFiles: [{ path: "src/unit.ts", content: "export const value = 1;\n" }],
    testFiles: [{ path: "test/unit.test.ts", content: "test('unit', () => {});\n" }],
    closureDepth: 0,
  });
  return {
    root,
    beforeDir,
    afterDir,
    symbol: {
      id: "S2:src/unit.ts#unit",
      stufe: "S2",
      afterFiles: ["src/unit.ts"],
      beforeFiles: ["src/unit.ts"],
      filePairs: [
        {
          before: "src/unit.ts",
          after: "src/unit.ts",
          matchMethod: "exact-path",
          ambiguous: false,
        },
      ],
      testFiles: ["test/unit.test.ts"],
      affected: true,
      neu: false,
      runnable: true,
      languageBefore: "ts",
      languageAfter: "ts",
      languageTransition: "ts->ts",
      languageClass: "ts",
      exportsExpected: ["value"],
      features,
    },
  };
}

test("Eligibility-Fingerprint bindet Zielbaum, Vorher-Code und Symbol", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const first = buildEligibilityInput({ beforeDir, afterDir, symbol });
  fs.mkdirSync(path.join(afterDir, "runs", "ignored"), { recursive: true });
  fs.writeFileSync(path.join(afterDir, "runs", "ignored", "result.json"), "changed");
  assert.equal(hashQualificationTree(afterDir), first.afterTreeSha256);

  fs.writeFileSync(path.join(beforeDir, "src/unit.ts"), "export const value = 3;\n");
  const second = buildEligibilityInput({
    beforeDir,
    afterDir,
    symbol,
    afterTreeSha256: first.afterTreeSha256,
  });
  assert.notEqual(second.fingerprintSha256, first.fingerprintSha256);
});

test("ambient Node ist Provenienz und keine fachliche Eligibility-Identität", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const otherNode = { ...input, nodeVersion: "v99.0.0" };

  assert.equal(eligibilityInputsCompatible(input, otherNode), true);
  assert.equal(
    goldCanaryCacheKey(input, symbol.testFiles, "."),
    goldCanaryCacheKey(otherNode, symbol.testFiles, "."),
  );
});

test("akzeptiert nachträglich aufgelöste Runner-Version, aber keinen bekannten Wechsel", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const unresolved = { ...input, runnerPackageVersion: null };
  const resolved = { ...input, runnerPackageVersion: "1.0.0" };
  const changed = { ...input, runnerPackageVersion: "99.0.0" };

  assert.equal(eligibilityInputsCompatible(unresolved, resolved), true);
  assert.equal(eligibilityInputsCompatible(resolved, changed), false);
});

test("Gold-Canary-Cache ist an Zielbaum und identische Testselektion gebunden", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const first = goldCanaryCacheKey(input, ["b.test.ts", "a.test.ts"], ".");
  const reordered = goldCanaryCacheKey(input, ["a.test.ts", "b.test.ts"], ".");
  const otherTests = goldCanaryCacheKey(input, ["a.test.ts"], ".");
  const otherTree = goldCanaryCacheKey(
    { ...input, afterTreeSha256: "anderer-baum" },
    ["a.test.ts", "b.test.ts"],
    ".",
  );

  assert.equal(first, reordered);
  assert.notEqual(first, otherTests);
  assert.notEqual(first, otherTree);
});

test("scoped Jest läuft ohne verschachtelte Workerparallelität", () => {
  const plan = scopedExecutionPlan({ runner: "jest", runnerArgs: ["--coverage"] });
  assert.deepEqual(plan.runnerArgs, ["--coverage", "--runInBand"]);
  assert.deepEqual(scopedExecutionPlan(plan).runnerArgs, plan.runnerArgs);
  assert.equal(scopedExecutionPlan({ runner: "vitest" }).runnerArgs, undefined);
});

test("scoped Eligibility umgeht bereits validierte Repository-Skripte", () => {
  const plan = scopedExecutionPlan({
    runner: "jest",
    scriptName: "test",
    directScoped: true,
    requiresNativeTest: true,
    runnerArgs: ["src", "--config", "jest.config.js"],
  });
  assert.equal(plan.scriptName, undefined);
  assert.equal(plan.requiresNativeTest, undefined);
  assert.deepEqual(plan.runnerArgs, ["src", "--config", "jest.config.js", "--runInBand"]);
});

test("scoped Eligibility behält einfache Jest-Skripte als Laufzeitvertrag", () => {
  const plan = scopedExecutionPlan({
    runner: "jest",
    scriptName: "test",
    directScoped: true,
    reportScriptName: "test",
    runnerArgs: ["--config", "./scripts/jest/jest.config.js"],
  });
  assert.equal(plan.scriptName, "test");
  assert.deepEqual(plan.runnerArgs, ["--config", "./scripts/jest/jest.config.js", "--runInBand"]);
});

test("scoped Jest umgeht Skripte mit Worker-Angabe auch in Gleichheitsform", () => {
  const plan = scopedExecutionPlan({
    runner: "jest",
    scriptName: "test",
    directScoped: true,
    reportScriptName: "test",
    runnerArgs: ["--maxWorkers=4"],
  });
  assert.equal(plan.scriptName, undefined);
  assert.deepEqual(plan.runnerArgs, ["--maxWorkers=4", "--runInBand"]);
});

test("materialisierter Arbeitsbaum bleibt vom After-Baum isoliert", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-materialize-"));
  const afterDir = path.join(root, "after");
  const treeDir = path.join(root, "tree");
  fs.mkdirSync(path.join(afterDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "node_modules", "fixture"), { recursive: true });
  fs.mkdirSync(path.join(afterDir, "samples", "app", "node_modules", "nested-fixture"), {
    recursive: true,
  });
  fs.writeFileSync(path.join(afterDir, "src/unit.ts"), "export const value = 1;\n");
  fs.writeFileSync(path.join(afterDir, ".git"), "gitdir: ../repo/.git/worktrees/after\n");
  fs.writeFileSync(path.join(afterDir, ".vh-report.json"), "{}\n");

  materializeTree(afterDir, treeDir);
  assert.equal(fs.existsSync(path.join(treeDir, ".git")), false);
  assert.equal(fs.existsSync(path.join(treeDir, ".vh-report.json")), false);
  assert.equal(fs.lstatSync(path.join(treeDir, "node_modules")).isSymbolicLink(), true);
  assert.equal(
    fs.lstatSync(path.join(treeDir, "samples", "app", "node_modules")).isSymbolicLink(),
    true,
  );
  fs.writeFileSync(path.join(treeDir, "src/unit.ts"), "export const value = 2;\n");
  assert.equal(
    fs.readFileSync(path.join(afterDir, "src/unit.ts"), "utf8"),
    "export const value = 1;\n",
  );
  fs.writeFileSync(path.join(treeDir, "generated.tmp"), "delete me");
  fs.mkdirSync(path.join(treeDir, ".vh-jest-cache"), { recursive: true });
  fs.writeFileSync(path.join(treeDir, ".vh-jest-cache", "transform-cache"), "reuse me");
  fs.mkdirSync(path.join(treeDir, "samples", "app", ".vh-jest-cache"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(treeDir, "samples", "app", ".vh-jest-cache", "nested-transform-cache"),
    "reuse nested cache",
  );
  const sourceStat = fs.statSync(path.join(afterDir, "src/unit.ts"));
  fs.utimesSync(path.join(treeDir, "src/unit.ts"), sourceStat.atime, sourceStat.mtime);
  resetMaterializedTree(afterDir, treeDir, ["src/unit.ts"]);
  assert.equal(
    fs.readFileSync(path.join(treeDir, "src/unit.ts"), "utf8"),
    "export const value = 1;\n",
  );
  assert.equal(fs.existsSync(path.join(treeDir, "generated.tmp")), false);
  assert.equal(
    fs.readFileSync(path.join(treeDir, ".vh-jest-cache", "transform-cache"), "utf8"),
    "reuse me",
  );
  assert.equal(
    fs.readFileSync(
      path.join(treeDir, "samples", "app", ".vh-jest-cache", "nested-transform-cache"),
      "utf8",
    ),
    "reuse nested cache",
  );
  assert.equal(fs.lstatSync(path.join(treeDir, "node_modules")).isSymbolicLink(), true);
});

test("Plattenschutz reduziert Worker und wahrt die Reserve", () => {
  const gib = 1024 ** 3;
  assert.equal(
    safeQualificationWorkerCount({
      availableBytes: 24 * gib,
      materializedTreeBytes: 3 * gib,
      requestedWorkers: 6,
      reserveBytes: 5 * gib,
    }),
    6,
  );
  assert.equal(
    safeQualificationWorkerCount({
      availableBytes: 12 * gib,
      materializedTreeBytes: 3 * gib,
      requestedWorkers: 6,
      reserveBytes: 5 * gib,
    }),
    2,
  );
  assert.equal(
    safeQualificationWorkerCount({
      availableBytes: 7 * gib,
      materializedTreeBytes: 3 * gib,
      requestedWorkers: 2,
      reserveBytes: 5 * gib,
    }),
    0,
  );
});

test("trennt deterministische Gold-Ausschlüsse von Infrastrukturabbrüchen", () => {
  assert.equal(classifyGoldFailure(undefined), "excluded-gold-canary-failed");
  assert.equal(classifyGoldFailure("test-selection-empty"), "excluded-gold-canary-failed");
  assert.equal(classifyGoldFailure("runner-process-error"), "setup-error");
  assert.equal(classifyGoldFailure("collection"), "setup-error");
  assert.equal(classifyGoldFailure("pretest-failed"), "excluded-gold-canary-failed");
  assert.equal(classifyGoldFailure("test-timeout"), "setup-error");
  assert.equal(classifyGoldFailure("process-signal"), "setup-error");
});

test("ergänzt bei Collection-Fehlern die konkrete Compilerdiagnose aus der Runnerausgabe", () => {
  const diagnostic = formatCollectionDiagnostic(
    "/tmp/tree/shell/edit/__tests__/nodeDriver.test.ts",
    "  ● Test suite failed to run\n\n    [vue-jest] Error: Vue template compilation failed",
    "SyntaxError: <template v-for> key should be placed on the <template> tag.\n\nFAIL shell/edit/__tests__/nodeDriver.test.ts",
  );

  assert.match(
    diagnostic,
    /SyntaxError: <template v-for> key should be placed on the <template> tag\./,
  );
  assert.match(diagnostic, /Vue template compilation failed/);
});

test("Baseline-Collection qualifiziert bei grüner Gold-Canary, Infrastrukturfehler pausieren", () => {
  const assertionFail = {
    ok: false,
    execError: false,
    execErrorKind: undefined,
    numPassed: 2,
  };
  const selectionError = {
    ok: false,
    execError: true,
    execErrorKind: "test-selection-empty" as const,
    numPassed: 0,
  };
  const green = { ok: true, execError: false, execErrorKind: undefined, numPassed: 3 };
  const skippedSuite = { ok: true, execError: false, execErrorKind: undefined, numPassed: 0 };
  const runnerError = {
    ok: false,
    execError: true,
    execErrorKind: "runner-process-error" as const,
    numPassed: 0,
  };
  const collectionError = {
    ok: false,
    execError: true,
    execErrorKind: "collection" as const,
    numPassed: 0,
  };
  const pretestError = {
    ok: false,
    execError: true,
    execErrorKind: "pretest-failed" as const,
    numPassed: 0,
  };

  assert.equal(classifyEligibilityRuns(assertionFail, null), "excluded-gold-canary-failed");
  assert.equal(classifyEligibilityRuns(selectionError, null), "excluded-gold-canary-failed");
  assert.equal(classifyEligibilityRuns(pretestError, null), "excluded-gold-canary-failed");
  assert.equal(classifyEligibilityRuns(green, runnerError), "setup-error");
  assert.equal(classifyEligibilityRuns(green, collectionError), "eligible");
  assert.equal(classifyEligibilityRuns(green, pretestError), "eligible");
  assert.equal(classifyEligibilityRuns(green, assertionFail), "eligible");
  assert.equal(classifyEligibilityRuns(green, green), "excluded-baseline-passed");
  assert.equal(classifyEligibilityRuns(skippedSuite, null), "excluded-gold-canary-failed");
});

test("vollständig übersprungene Gold-Suite gilt als terminaler Gold-Ausschluss", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const task = { framework: "vue", repo: "o/r", symbolId: symbol.id };

  assert.equal(
    canReuseExecutionEvidence(
      {
        task,
        input,
        status: "excluded-gold-canary-failed",
        eligibility: { eligible: null, reason: "gold-canary-failed" },
        goldCanary: { pass: false, execError: false, failureReason: "no-executed-tests" },
        baseline: null,
      } as unknown as EligibilityArtifact,
      input,
      task,
    ),
    true,
  );
  assert.equal(classifyGoldFailure("no-executed-tests"), "excluded-gold-canary-failed");
  // Altartefakt (Policy v5): vakuose Gold-Canary als "pass" mit numPassed 0 → keine Wiederverwendung.
  assert.equal(
    canReuseExecutionEvidence(
      {
        task,
        input,
        status: "eligible",
        eligibility: { eligible: true, reason: "baseline-failed" },
        goldCanary: { pass: true, execError: false, numPassed: 0, failureReason: null },
        baseline: { pass: false, execError: true, failureReason: "collection" },
      } as unknown as EligibilityArtifact,
      input,
      task,
    ),
    false,
  );
});

test("erkennt Schreibfehler trotz formal grünem strukturiertem Null-Test-Report", () => {
  const { afterDir } = fixture();
  fs.writeFileSync(
    path.join(afterDir, "fake-runner.cjs"),
    `const fs = require('fs');
const output = process.argv.find((arg) => arg.startsWith('--outputFile=')).split('=')[1];
fs.writeFileSync(output, JSON.stringify({
  success: true,
  numTotalTests: 0,
  numPassedTests: 0,
  numFailedTests: 0,
  testResults: []
}));
console.error('Error: Unknown system error -122: Unknown system error -122, write');
`,
  );
  const binDir = path.join(afterDir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeVitest = path.join(binDir, "vitest");
  fs.writeFileSync(
    fakeVitest,
    '#!/bin/sh\nexec node "$(dirname "$0")/../../fake-runner.cjs" "$@"\n',
  );
  fs.chmodSync(fakeVitest, 0o755);

  const result = runScoped(
    afterDir,
    { runner: "vitest", scriptName: "test" },
    ["test/unit.test.ts"],
    10_000,
  );

  assert.equal(result.execError, true);
  assert.equal(result.execErrorKind, "filesystem-write-error");
  assert.equal(result.numTests, 0);
});

test("nur hashgebundene eligible Artefakte werden für Experimente akzeptiert", () => {
  const { root, beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const historicalInput = {
    ...input,
    policy: "corpus-gold-pass-baseline-must-fail-v4",
    nodeVersion: "v26.5.0",
    fingerprintSha256: "historischer-fingerprint",
  } as unknown as typeof input;
  const artifact: EligibilityArtifact = {
    schemaVersion: ELIGIBILITY_SCHEMA,
    generatedAt: "2026-07-15T00:00:00.000Z",
    task: { framework: "vue", repo: "o/r", symbolId: symbol.id },
    status: "eligible",
    eligibility: { eligible: true, reason: "baseline-failed" },
    input: historicalInput,
    provenance: { qualificationGitSha: "abc", qualificationGitDirty: false },
    runtime: {
      runner: "vitest",
      testFiles: symbol.testFiles,
      nodeVersion: process.version,
      runnerPackageVersion: null,
    },
    goldCanary: {
      pass: true,
      numTests: 1,
      numPassed: 1,
      numFailed: 0,
      execError: false,
      failureReason: null,
      diagnostic: null,
      testExecution: {} as any,
    },
    baseline: {
      pass: false,
      numTests: 1,
      numPassed: 0,
      numFailed: 1,
      execError: false,
      failureReason: "assertion-fail",
      diagnostic: "fail",
      testExecution: {} as any,
    },
    staticGates: {
      version: STATIC_GATES_VERSION,
      rulesSha256: staticGateRulesSha256(),
      outcome: "flag",
      checks: [],
      trees: { beforeSha: null, afterSha: null },
    },
    features: symbol.features,
    featureSha256: symbolFeaturesSha256(symbol.features),
  };
  const artifactPath = path.join(root, "eligibility.json");
  fs.writeFileSync(artifactPath, `${JSON.stringify(artifact)}\n`);
  assert.equal(
    assertEligibleArtifact({
      artifactPath,
      expectedSha256: hashFile(artifactPath),
      repo: "o/r",
      symbolId: symbol.id,
      expectedInput: input,
    }).status,
    "eligible",
  );
  const collectionArtifact = {
    ...artifact,
    baseline: {
      ...artifact.baseline!,
      execError: true,
      failureReason: "collection",
    },
  };
  fs.writeFileSync(artifactPath, `${JSON.stringify(collectionArtifact)}\n`);
  assert.equal(
    assertEligibleArtifact({
      artifactPath,
      expectedSha256: hashFile(artifactPath),
      repo: "o/r",
      symbolId: symbol.id,
      expectedInput: input,
    }).status,
    "eligible",
  );
  const pretestArtifact = {
    ...artifact,
    baseline: {
      ...artifact.baseline!,
      execError: true,
      failureReason: "pretest-failed",
    },
  };
  fs.writeFileSync(artifactPath, `${JSON.stringify(pretestArtifact)}\n`);
  assert.equal(
    assertEligibleArtifact({
      artifactPath,
      expectedSha256: hashFile(artifactPath),
      repo: "o/r",
      symbolId: symbol.id,
      expectedInput: input,
    }).status,
    "eligible",
  );
  assert.throws(() =>
    assertEligibleArtifact({
      artifactPath,
      expectedSha256: "0".repeat(64),
      repo: "o/r",
      symbolId: symbol.id,
      expectedInput: input,
    }),
  );
  for (const [label, variant] of [
    ["without static gates (v2)", { ...artifact, staticGates: undefined }],
    ["stale rules", { ...artifact, staticGates: { ...artifact.staticGates!, rulesSha256: "alt" } }],
    ["rejected", { ...artifact, staticGates: { ...artifact.staticGates!, outcome: "reject" } }],
  ] as const) {
    fs.writeFileSync(artifactPath, `${JSON.stringify(variant)}\n`);
    assert.throws(
      () =>
        assertEligibleArtifact({
          artifactPath,
          expectedSha256: hashFile(artifactPath),
          repo: "o/r",
          symbolId: symbol.id,
          expectedInput: input,
        }),
      /Static Gates/,
      label,
    );
  }
});

test("Setupfehler sind nicht als terminaler Resume-Nachweis gültig", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const task = { framework: "vue", repo: "o/r", symbolId: symbol.id };
  const artifact = {
    task,
    input,
    status: "setup-error",
  } as EligibilityArtifact;
  assert.equal(canReuseExecutionEvidence(artifact, input, task), false);
  assert.equal(
    canReuseExecutionEvidence(
      {
        ...artifact,
        status: "eligible",
        eligibility: { eligible: true, reason: "baseline-failed" },
        goldCanary: { pass: true, execError: false, numPassed: 1 },
        baseline: { pass: false, execError: false },
      } as EligibilityArtifact,
      input,
      task,
    ),
    true,
  );
});

test("übernimmt erfolgreiche ältere Gates, aber keine alten Gold-Fehlschläge", () => {
  const { beforeDir, afterDir, symbol } = fixture();
  const input = buildEligibilityInput({ beforeDir, afterDir, symbol });
  const task = { framework: "vue", repo: "o/r", symbolId: symbol.id };
  const legacyInput = {
    ...input,
    policy: "corpus-gold-pass-baseline-must-fail-v4",
    nodeVersion: "v26.5.0",
    fingerprintSha256: "historischer-fingerprint",
  } as unknown as typeof input;
  const successful = {
    task,
    input: legacyInput,
    status: "eligible",
    eligibility: { eligible: true },
    goldCanary: { pass: true, execError: false, numPassed: 1 },
    baseline: { pass: false, execError: false },
  } as EligibilityArtifact;

  assert.equal(canReuseExecutionEvidence(successful, input, task), true);
  assert.equal(
    canReuseExecutionEvidence(
      {
        ...successful,
        baseline: {
          ...successful.baseline!,
          execError: true,
          failureReason: "collection",
        },
      },
      input,
      task,
    ),
    true,
  );
  assert.equal(
    canReuseExecutionEvidence(
      {
        ...successful,
        status: "excluded-baseline-passed",
        eligibility: { eligible: false, reason: "baseline-passed" },
        baseline: { ...successful.baseline!, pass: true },
      },
      input,
      task,
    ),
    true,
  );
  assert.equal(
    canReuseExecutionEvidence(
      {
        ...successful,
        status: "excluded-gold-canary-failed",
        eligibility: { eligible: null, reason: "gold-canary-failed" },
        goldCanary: { ...successful.goldCanary!, pass: false },
        baseline: null,
      },
      input,
      task,
    ),
    false,
  );
  assert.equal(
    canReuseExecutionEvidence(
      {
        ...successful,
        input,
        status: "excluded-gold-canary-failed",
        eligibility: { eligible: null, reason: "gold-canary-failed" },
        goldCanary: {
          ...successful.goldCanary!,
          pass: false,
          execError: true,
          failureReason: "test-selection-empty",
        },
        baseline: null,
      },
      input,
      task,
    ),
    true,
  );
  assert.equal(
    canReuseExecutionEvidence(
      {
        ...successful,
        input: { ...legacyInput, symbolDefinitionSha256: "anderes-symbol" },
      },
      input,
      task,
    ),
    false,
  );
});

function qualificationFixture() {
  const { root, beforeDir, afterDir, symbol } = fixture();
  const invocationLog = path.join(root, "runner-invocations.jsonl");
  // Ten code lines keep the entry above the G7 size gate.
  const padding = Array.from(
    { length: 9 },
    (_, index) => `export const line${index} = ${index};\n`,
  );
  fs.writeFileSync(
    path.join(beforeDir, "src/unit.ts"),
    ["export const state = 'before';\n", ...padding].join(""),
  );
  fs.writeFileSync(
    path.join(afterDir, "src/unit.ts"),
    ["export const state = 'after';\n", ...padding].join(""),
  );
  fs.writeFileSync(
    path.join(afterDir, "fake-runner.cjs"),
    `const fs = require('fs');
const path = require('path');
fs.appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const output = process.argv.find((arg) => arg.startsWith('--outputFile=')).split('=')[1];
const pass = fs.readFileSync(path.join(process.cwd(), 'src/unit.ts'), 'utf8').includes("'after'");
const coverageDir = process.argv.find((arg) => arg.startsWith('--coverage.reportsDirectory='))?.split('=')[1];
if (coverageDir && pass) {
  fs.mkdirSync(coverageDir, { recursive: true });
  fs.writeFileSync(path.join(coverageDir, 'coverage-final.json'), JSON.stringify({
    [path.join(process.cwd(), 'src/unit.ts')]: { s: { 0: 1, 1: 0 }, b: { 0: [1, 0] } }
  }));
}
fs.writeFileSync(output, JSON.stringify({
  success: pass,
  numTotalTests: 1,
  numPassedTests: pass ? 1 : 0,
  numFailedTests: pass ? 0 : 1,
  testResults: [{ status: pass ? 'passed' : 'failed', assertionResults: pass ? [] : [{ status: 'failed', title: 'migration-sensitive', failureMessages: ['before'] }] }]
}));
process.exit(pass ? 0 : 1);
`,
  );
  fs.writeFileSync(
    path.join(afterDir, "package.json"),
    JSON.stringify({ scripts: { test: "vitest" } }),
  );
  const binDir = path.join(afterDir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeVitest = path.join(binDir, "vitest");
  fs.writeFileSync(
    fakeVitest,
    '#!/bin/sh\nexec node "$(dirname "$0")/../../fake-runner.cjs" "$@"\n',
  );
  fs.chmodSync(fakeVitest, 0o755);
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir);
  fs.renameSync(beforeDir, path.join(workDir, "before"));
  fs.renameSync(afterDir, path.join(workDir, "after"));
  return { root, workDir, symbol, invocationLog };
}

test("Gold-Canary und Baseline werden einmalig als Qualifikationsartefakt ausgeführt", () => {
  const { root, workDir, symbol, invocationLog } = qualificationFixture();
  const dataRoot = path.join(root, "data");
  const artifact = evaluateEligibility({
    repoRoot: process.cwd(),
    workDir,
    dataRoot,
    task: { framework: "vue", repo: "o/r", symbolId: symbol.id },
    symbol,
  });
  assert.equal(artifact.status, "eligible");
  assert.equal(artifact.schemaVersion, ELIGIBILITY_SCHEMA);
  assert.equal(artifact.staticGates?.outcome, "flag");
  assert.deepEqual(
    artifact.staticGates?.checks.filter((check) => check.result !== "pass").map((c) => c.reason),
    ["test-added"],
  );
  assert.equal(artifact.baseline?.redKind, "assertion");
  assert.equal(artifact.goldCanary?.pass, true);
  assert.equal(artifact.baseline?.pass, false);
  const invocations = fs
    .readFileSync(invocationLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(invocations.length, 2);
  assert.equal(
    invocations.every((args) => args.every((argument) => !argument.startsWith("--coverage"))),
    true,
  );
  assert.equal(artifact.features.coverageStatus, "unavailable");
  assert.equal(fs.existsSync(eligibilityArtifactPath(dataRoot, "o/r", symbol.id)), true);
  assert.equal(fs.existsSync(path.join(workDir, "qualification-runs")), true);
  assert.deepEqual(fs.readdirSync(path.join(workDir, "qualification-runs")), []);

  fs.writeFileSync(invocationLog, "");
  const enriched = evaluateEligibility({
    repoRoot: process.cwd(),
    workDir,
    dataRoot: path.join(root, "coverage-data"),
    task: { framework: "vue", repo: "o/r", symbolId: symbol.id },
    symbol,
    force: true,
    collectCoverage: true,
  });
  const enrichedInvocations = fs
    .readFileSync(invocationLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(enrichedInvocations.length, 3);
  assert.equal(
    enrichedInvocations
      .slice(0, 2)
      .every((args) => args.every((argument) => !argument.startsWith("--coverage"))),
    true,
  );
  assert.equal(enrichedInvocations[2].includes("--coverage.enabled"), true);
  assert.equal(enriched.features.coverageStatus, "measured");
  assert.equal(enriched.features.coverageStatementsPct, 50);
});

test("v3 artifacts: round trip, v2 upgrade without runs, stale rules, static-gate exclusion", () => {
  const { root, workDir, symbol, invocationLog } = qualificationFixture();
  const dataRoot = path.join(root, "data");
  const task = { framework: "vue", repo: "o/r", symbolId: symbol.id };
  const artifactPath = eligibilityArtifactPath(dataRoot, task.repo, task.symbolId);
  const invocations = (): number =>
    fs.readFileSync(invocationLog, "utf8").split("\n").filter(Boolean).length;
  const evaluate = (target = symbol) =>
    evaluateEligibility({
      repoRoot: process.cwd(),
      workDir,
      dataRoot,
      task: { ...task, symbolId: target.id },
      symbol: target,
    });

  const first = evaluate();
  assert.equal(first.status, "eligible");
  assert.equal(invocations(), 2);
  assert.deepEqual(readEligibilityArtifact(artifactPath), first);
  assert.deepEqual(evaluate(), first);
  assert.equal(invocations(), 2);

  const { staticGates: _gates, ...withoutGates } = first;
  const {
    staticGatesVersion: _version,
    staticGateRulesSha256: _rules,
    ...legacyInput
  } = first.input;
  const legacy = {
    ...withoutGates,
    schemaVersion: LEGACY_ELIGIBILITY_SCHEMA,
    input: { ...legacyInput, policy: PREVIOUS_ELIGIBILITY_POLICY_VERSION },
    baseline: { ...first.baseline!, redKind: undefined },
  } as EligibilityArtifact;
  fs.writeFileSync(artifactPath, JSON.stringify(legacy));
  assert.equal(readEligibilityArtifact(artifactPath)?.schemaVersion, LEGACY_ELIGIBILITY_SCHEMA);
  const upgraded = evaluate();
  assert.equal(invocations(), 2);
  assert.equal(upgraded.schemaVersion, ELIGIBILITY_SCHEMA);
  assert.equal(upgraded.input.policy, ELIGIBILITY_POLICY);
  assert.equal(upgraded.staticGates?.rulesSha256, staticGateRulesSha256());
  assert.equal(upgraded.baseline?.redKind, "assertion");
  assert.deepEqual(upgraded.goldCanary, first.goldCanary);

  fs.writeFileSync(
    artifactPath,
    JSON.stringify({ ...upgraded, staticGates: { ...upgraded.staticGates, rulesSha256: "stale" } }),
  );
  const recomputed = evaluate();
  assert.equal(invocations(), 2);
  assert.equal(recomputed.staticGates?.rulesSha256, staticGateRulesSha256());
  assert.doesNotThrow(() =>
    assertEligibleArtifact({
      artifactPath,
      repo: task.repo,
      symbolId: task.symbolId,
      expectedInput: recomputed.input,
    }),
  );

  const unpaired = {
    ...symbol,
    id: "S2:src/unit.ts#unpaired",
    filePairs: [{ ...symbol.filePairs[0], before: null }],
  };
  const excluded = evaluate(unpaired);
  assert.equal(invocations(), 2);
  assert.equal(excluded.status, "excluded-static-gate");
  assert.deepEqual(excluded.eligibility, {
    eligible: false,
    reason: "static-gate:closure-unpaired",
  });
  assert.equal(excluded.goldCanary, null);
  assert.deepEqual(evaluate(unpaired), excluded);

  const offline = applyStaticGatesToArtifact(legacy, {
    version: STATIC_GATES_VERSION,
    rulesSha256: staticGateRulesSha256(),
    outcome: "reject",
    checks: [{ gate: "G3", result: "reject", reason: "sibling-import-missing" }],
    trees: { beforeSha: null, afterSha: null },
    removedByG1: [],
    closureChangedByG1: false,
  });
  assert.equal(offline?.status, "excluded-static-gate");
  assert.deepEqual(offline?.eligibility, {
    eligible: false,
    reason: "static-gate:sibling-import-missing",
  });
  assert.deepEqual(offline?.goldCanary, first.goldCanary);
  assert.deepEqual(offline?.priorEvaluation, {
    status: "eligible",
    eligibility: first.eligibility,
  });

  // A later rules version that passes the task restores the prior evaluation without runs.
  const restoredOffline = applyStaticGatesToArtifact(offline!, {
    version: STATIC_GATES_VERSION,
    rulesSha256: staticGateRulesSha256(),
    outcome: "flag",
    checks: [{ gate: "G6", result: "flag", reason: "test-added" }],
    trees: { beforeSha: null, afterSha: null },
    removedByG1: [],
    closureChangedByG1: false,
  });
  assert.equal(restoredOffline?.status, "eligible");
  assert.deepEqual(restoredOffline?.eligibility, first.eligibility);
  assert.equal(restoredOffline?.priorEvaluation, undefined);
  fs.writeFileSync(
    artifactPath,
    JSON.stringify({
      ...offline,
      staticGates: { ...offline!.staticGates, rulesSha256: "older" },
      input: { ...offline!.input, staticGateRulesSha256: "older" },
    }),
  );
  const restored = evaluate();
  assert.equal(invocations(), 2);
  assert.equal(restored.status, "eligible");
  assert.equal(restored.priorEvaluation, undefined);
  assert.deepEqual(restored.goldCanary, first.goldCanary);
  assert.equal(restored.staticGates?.rulesSha256, staticGateRulesSha256());

  // v2 artifacts (policy v6) stay valid for host runs; v3 mismatches name both rules hashes.
  fs.writeFileSync(artifactPath, JSON.stringify(legacy));
  assert.equal(
    assertEligibleArtifact({
      artifactPath,
      repo: task.repo,
      symbolId: task.symbolId,
      expectedInput: restored.input,
    }).schemaVersion,
    LEGACY_ELIGIBILITY_SCHEMA,
  );
  fs.writeFileSync(
    artifactPath,
    JSON.stringify({ ...restored, staticGates: { ...restored.staticGates, rulesSha256: "older" } }),
  );
  assert.throws(
    () =>
      assertEligibleArtifact({
        artifactPath,
        repo: task.repo,
        symbolId: task.symbolId,
        expectedInput: restored.input,
      }),
    new RegExp(`rules older in the artifact, ${staticGateRulesSha256()} current`),
  );
  assert.equal(
    applyStaticGatesToArtifact(legacy, {
      version: STATIC_GATES_VERSION,
      rulesSha256: staticGateRulesSha256(),
      trees: { beforeSha: null, afterSha: null },
      outcome: "pass",
      checks: [],
      removedByG1: ["src/setupTests.ts"],
      closureChangedByG1: true,
    }),
    null,
  );
});

test("failureLocation nennt Zeile und Code des innersten Testdatei-Frames", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failure-location-"));
  const testFile = path.join(dir, "navlink.test.ts");
  fs.writeFileSync(
    testFile,
    "a\nconst rg = wrapper.find('x');\n  rg.findAll('.radio-label').at(1).trigger('click');\n",
  );
  const message = [
    "Error: Cannot call find on an empty DOMWrapper.",
    "    at DOMWrapper.find (/work/node_modules/@vue/test-utils/dist/vue-test-utils.cjs.js:100:5)",
    `    at Object.<anonymous> (${testFile}:3:9)`,
    `    at Object.<anonymous> (${testFile}:2:1)`,
  ].join("\n");
  assert.equal(
    failureLocation([message], testFile),
    "Fehlerort: navlink.test.ts:3: rg.findAll('.radio-label').at(1).trigger('click');",
  );
  assert.equal(failureLocation(["Error: ohne Stack"], testFile), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a v7 freeze admits only artifacts with current passed or flagged static gates", () => {
  const gates = (outcome: string, rulesSha256 = staticGateRulesSha256()) =>
    ({
      staticGates: { version: STATIC_GATES_VERSION, rulesSha256, outcome },
    }) as unknown as Pick<EligibilityArtifact, "staticGates">;
  assert.equal(freezeAdmitsArtifact(ELIGIBILITY_POLICY, gates("pass")), true);
  assert.equal(freezeAdmitsArtifact(ELIGIBILITY_POLICY, gates("flag")), true);
  assert.equal(freezeAdmitsArtifact(ELIGIBILITY_POLICY, gates("reject")), false);
  assert.equal(freezeAdmitsArtifact(ELIGIBILITY_POLICY, gates("pass", "f".repeat(64))), false);
  assert.equal(freezeAdmitsArtifact(ELIGIBILITY_POLICY, { staticGates: undefined }), false);
  assert.equal(
    freezeAdmitsArtifact(PREVIOUS_ELIGIBILITY_POLICY_VERSION, { staticGates: undefined }),
    true,
  );
});
