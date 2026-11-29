import assert from "node:assert/strict";
import { test } from "vitest";
import { relevantDirtyPaths } from "./provenance.js";

test("nur experimentrelevante Pfade zählen als dirty", () => {
  const porcelain = [
    " M docs/konzepte/result-store.md",
    " M docs/glossar.md",
    " M README.md",
    "?? decisions/notizen/arbeitsstand.md",
  ].join("\n");
  assert.deepEqual(relevantDirtyPaths(porcelain), []);
});

test("Harness-, Core- und Extraktoränderungen blocken weiterhin", () => {
  const porcelain = [
    " M pipelines/experiment-core/src/llm.ts",
    " M pipelines/version-harness/src/matrix.ts",
    "?? pipelines/version-harness/contexts/x/context.json",
    " M pipelines/harness/shared/migrate.ts",
    " M pipelines/extractor/src/b.ts",
  ].join("\n");
  assert.equal(relevantDirtyPaths(porcelain).length, 5);
});
