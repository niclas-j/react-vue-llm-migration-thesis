import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  RESULT_BUNDLE_SCHEMA,
  hashFile,
  inventoryFiles,
  validateResultBundle,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { refinalizeResult } from "./refinalize-result.js";

const roots: string[] = [];

function temporary(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "refinalize-result-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function failedBundle(summary: { notStarted: number; stoppedEarly?: boolean }): string {
  const root = temporary();
  fs.mkdirSync(path.join(root, "runs", "a"), { recursive: true });
  writeJsonAtomic(path.join(root, "runs", "a", "run-result.json"), {
    schemaVersion: "migration-run-result-v1",
    terminal: {
      state: "finalized",
      resume: "complete",
      outcome: "not-evaluable",
      reason: "Anbieterfehler",
    },
  });
  writeJsonAtomic(path.join(root, "migration-plan-summary.json"), {
    schemaVersion: "migration-plan-summary-v1",
    mode: "run",
    jobCount: 1,
    completed: 1,
    failed: 1,
    notStarted: summary.notStarted,
    stoppedEarly: summary.stoppedEarly ?? false,
  });
  const manifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA,
    experimentId: "refinalize-test",
    runBundleManifestSha256: "d".repeat(64),
    runBundleContentSha256: "e".repeat(64),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: {},
    status: "failed",
    exitCode: 1,
    startedAt: "2026-08-21T12:00:00.000Z",
    finishedAt: "2026-08-21T12:00:01.000Z",
    durationMs: 1000,
    runtime: {
      node: "v24",
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: "f".repeat(40),
      sourceSha256: null,
      sourceDirty: false,
      containerized: true,
    },
    files: inventoryFiles(root),
  };
  const manifestPath = path.join(root, "result-manifest.json");
  writeJsonAtomic(manifestPath, manifest);
  writeJsonAtomic(path.join(root, "_FAILED"), {
    schemaVersion: "experiment-result-failure-v1",
    resultManifestSha256: hashFile(manifestPath),
    exitCode: 1,
  });
  return root;
}

test("vollständiger Lauf mit not-evaluable-Runs wird auf _SUCCESS gehoben", () => {
  const root = failedBundle({ notStarted: 0 });

  const report = refinalizeResult({ root });

  assert.equal(report.notEvaluableRuns, 1);
  assert.equal(report.originalExitCode, 1);
  assert.equal(fs.existsSync(path.join(root, "_FAILED")), false);
  assert.equal(fs.existsSync(path.join(root, "_SUCCESS")), true);
  const manifest = validateResultBundle(root).manifest;
  assert.equal(manifest.status, "success");
  assert.equal(manifest.exitCode, 0);
  assert.equal(manifest.notEvaluableRuns, 1);
  const finalization = manifest.finalization;
  assert.ok(finalization && !("mode" in finalization));
  assert.equal(finalization.originalExitCode, 1);
  assert.match(finalization.reason, /stopOnFailure=false/);
});

test("unvollständiger Lauf bleibt unangetastet", () => {
  const root = failedBundle({ notStarted: 3 });
  const before = fs.readFileSync(path.join(root, "result-manifest.json"), "utf8");

  assert.throws(() => refinalizeResult({ root }), /notStarted=3/);

  assert.equal(fs.existsSync(path.join(root, "_FAILED")), true);
  assert.equal(fs.existsSync(path.join(root, "_SUCCESS")), false);
  assert.equal(fs.readFileSync(path.join(root, "result-manifest.json"), "utf8"), before);
});
