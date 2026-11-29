import { describe, expect, it } from "vitest";
import { normalizeRun } from "./normalize";

describe("Synthese-Normalisierung", () => {
  it("normalisiert Herkunft, OG/SYN/ALL und Symbol-Coverage separat", () => {
    const result = {
      schemaVersion: "version-run-result-v5",
      phase: "version-migration",
      repo: "owner/repo",
      symbol: { id: "S1:src/useThing.ts#useThing", stufe: "S1" },
      framework: "vue",
      versions: { from: "vue@2", to: "vue@3" },
      config: { model: "model", temperature: 0 },
      runtime: {
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      },
      outcome: { pass: false },
      testSuites: {
        og: { pass: true, evaluable: true, numTests: 2, numPassed: 2, numFailed: 0 },
        syn: { pass: false, evaluable: true, numTests: 1, numPassed: 0, numFailed: 1 },
        all: { pass: false, evaluable: true, numTests: 3, numPassed: 2, numFailed: 1 },
        synthOnlyFailure: true,
      },
      testSynthesis: {
        visibility: "visible",
        records: [
          {
            testId: "syn:1:target",
            lineageId: "syn:1",
            benchmarkId: "case",
            origin: "synthesized",
            side: "target",
            transformation: "identity",
            parentTestId: "syn:1:source",
            focalSymbolId: "symbol",
            executionPath: "tests/syn.test.ts",
            artifact: "target/syn.test.ts",
            testSha256: "abc",
            visibilityToMigration: "hidden",
          },
        ],
        coverageProfiles: [
          {
            benchmarkId: "case",
            symbolId: "symbol",
            side: "source",
            suite: "all",
            scope: "symbol",
            range: { file: "src/useThing.ts", startLine: 1, endLine: 10 },
            metrics: {
              statements: { covered: 9, total: 10, percentage: 90 },
              branches: { covered: 3, total: 4, percentage: 75 },
              functions: { covered: 1, total: 1, percentage: 100 },
              lines: { covered: 8, total: 9, percentage: 88.9 },
            },
            coveredPointIds: ["src/useThing.ts::s:0"],
            allPointIds: ["src/useThing.ts::s:0"],
          },
        ],
      },
    };
    const normalized = normalizeRun(
      result,
      {
        origin: "test",
        logicalPath: "runs/experiment/task/run-result.json",
        sourcePath: "/tmp/run-result.json",
      },
      "record",
      1,
      "2026-01-01T00:00:02.000Z",
    );

    expect(normalized.values).toMatchObject({
      synth_enabled: 1,
      synth_visibility: "visible",
      pass_og: 1,
      pass_syn: 0,
      pass_all: 0,
      synth_only_failure: 1,
    });
    expect(normalized.testArtifacts).toHaveLength(1);
    expect(normalized.testArtifacts[0]).toMatchObject({
      origin: "synthesized",
      side: "target",
      transformation: "identity",
    });
    expect(normalized.testSuiteOutcomes.map((entry) => entry.suite)).toEqual(["og", "syn", "all"]);
    expect(normalized.coverageProfiles[0]).toMatchObject({
      side: "source",
      suite: "all",
      statements_covered: 9,
      branches_pct: 75,
    });
  });
});
