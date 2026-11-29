import assert from "node:assert/strict";
import { test } from "vitest";
import { partitionEligibilitySymbols } from "./eligibility-batch.js";
import type { SymbolOut } from "./run.js";

function symbol(id: string, testFiles: string[]): SymbolOut {
  return {
    id,
    stufe: "S2",
    afterFiles: [`src/${id}.ts`],
    beforeFiles: [`src/${id}.ts`],
    filePairs: [{ before: `src/${id}.ts`, after: `src/${id}.ts` }],
    testFiles,
    affected: true,
    neu: false,
    runnable: true,
    languageBefore: "ts",
    languageAfter: "ts",
    languageTransition: "ts->ts",
    languageClass: "ts",
    exportsExpected: [id],
    features: {
      schemaVersion: "symbol-features-v1",
      locEntry: 1,
      locBundle: 1,
      physicalLocBundle: 1,
      sourceFiles: 1,
      testLoc: 1,
      testFiles: testFiles.length,
      numTests: 1,
      numAssertions: 1,
      cyclomaticApprox: 1,
      closureDepth: 0,
      firstPartyDependencies: 0,
      thirdPartyDependencies: 0,
      frameworkCoupledDependencies: 0,
      mocksOnClosure: 0,
      markers: [],
      coverageStatementsPct: null,
      coverageBranchesPct: null,
      coverageStatus: "unavailable",
    },
  };
}

test("Batchpartition hält identische Gold-Testgruppen zusammen", () => {
  const symbols = [
    symbol("a", ["test/shared.test.ts"]),
    symbol("b", ["test/shared.test.ts"]),
    symbol("c", ["test/c.test.ts"]),
    symbol("d", ["test/d.test.ts"]),
  ];
  const chunks = partitionEligibilitySymbols(symbols, 3);
  assert.equal(chunks.length, 3);
  assert.equal(
    chunks.some(
      (chunk) => chunk.some(({ id }) => id === "a") && chunk.some(({ id }) => id === "b"),
    ),
    true,
  );
  assert.deepEqual(chunks.flatMap((chunk) => chunk.map(({ id }) => id)).sort(), [
    "a",
    "b",
    "c",
    "d",
  ]);
});

test("Batchpartition erzeugt höchstens so viele Worker wie Symbole", () => {
  const chunks = partitionEligibilitySymbols([symbol("a", ["a.test.ts"])], 4);
  assert.equal(chunks.length, 1);
});
