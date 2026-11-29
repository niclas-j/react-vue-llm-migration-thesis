import assert from "node:assert/strict";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { provenancePath, resolveResearchDataPath } from "./data-paths.js";

const ORIGINAL_ENV = {
  MA_DATA_ROOT: process.env.MA_DATA_ROOT,
  CANDIDATES_ROOT: process.env.CANDIDATES_ROOT,
  RESULT_OUTBOX_ROOT: process.env.RESULT_OUTBOX_ROOT,
  VERSION_HARNESS_WORK_ROOT: process.env.VERSION_HARNESS_WORK_ROOT,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("bildet historische Forschungsdatenpfade auf die externe Datenwurzel ab", () => {
  process.env.MA_DATA_ROOT = "/tmp/ma-data-test";
  const repo = "/tmp/repo-test";

  assert.equal(
    resolveResearchDataPath(repo, "decisions/candidates/sealed/fall"),
    "/tmp/ma-data-test/decisions/candidates/sealed/fall",
  );
  assert.equal(
    resolveResearchDataPath(repo, "pipelines/version-harness/work/repo"),
    "/tmp/ma-data-test/work/version-harness/repo",
  );
  assert.equal(resolveResearchDataPath(repo, "runs/batch"), "/tmp/ma-data-test/outbox/runs/batch");
  assert.equal(
    resolveResearchDataPath(repo, "pipelines/harness/config.json"),
    "/tmp/repo-test/pipelines/harness/config.json",
  );
});

test("schreibt Repo-Pfade relativ und Forschungsdatenpfade absolut in Provenienz", () => {
  assert.equal(
    provenancePath("/tmp/repo-test", "/tmp/repo-test/pipelines/config.json"),
    "pipelines/config.json",
  );
  assert.equal(
    provenancePath("/tmp/repo-test", "/tmp/ma-data-test/db/results.sqlite"),
    path.resolve("/tmp/ma-data-test/db/results.sqlite"),
  );
});
