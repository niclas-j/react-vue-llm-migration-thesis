import assert from "node:assert/strict";
import { test } from "vitest";
import { createDatasetIndex } from "./dataset-index.js";

function input(framework: "vue" | "react", from: string, to: string): any {
  return {
    framework,
    from,
    to,
    path: `${framework}/corpus.json`,
    corpus: {
      aggregateSha256: framework.repeat(64).slice(0, 64),
      symbols: [{ repo: `${framework}/one`, stufe: "S2", languageClass: "ts" }],
    },
    pool: {
      symbols: [
        { repo: `${framework}/one`, stufe: "S2", languageClass: "ts", status: "qualified" },
        {
          repo: `${framework}/two`,
          stufe: "S1",
          languageClass: "js",
          status: "excluded",
          exclusionReasons: ["eligibility-excluded-baseline-passed"],
        },
        {
          repo: `${framework}/three`,
          stufe: "S3",
          languageClass: "mixed",
          status: "excluded",
          exclusionReasons: ["direkte-Tests-nicht-beidseitig"],
        },
      ],
    },
    eligibility: {
      counts: {
        eligible: 1,
        excludedBaselinePassed: 1,
        excludedGoldCanaryFailed: 0,
        setupErrors: 0,
        missing: 0,
      },
    },
  };
}

test("erzeugt den kombinierten Index aus Freeze, Pool und Eligibility", () => {
  const index = createDatasetIndex(
    [input("vue", "2", "3"), input("react", "17", "18")],
    "2026-07-25T00:00:00.000Z",
  );
  assert.equal(index.schemaVersion, "version-migration-dataset-index-v3");
  assert.deepEqual(index.counts, {
    symbols: 2,
    repositories: 2,
    languages: { ts: 2, js: 0, mixed: 0 },
    stages: { S1: 0, S2: 2, S3: 0, S4: 0 },
  });
  assert.deepEqual(index.structuralPools, {
    symbols: 4,
    repositories: 4,
    languages: { ts: 2, js: 2, mixed: 0 },
    stages: { S1: 2, S2: 2, S3: 0, S4: 0 },
  });
});

test("verweigert einen Index über offene oder unvollständig eingefrorene Pools", () => {
  const vue = input("vue", "2", "3");
  vue.pool.symbols[0].status = "pending_eligibility";
  assert.throws(
    () => createDatasetIndex([vue, input("react", "17", "18")], "2026-07-25T00:00:00.000Z"),
    /nicht vollständig konsistent/,
  );
});
