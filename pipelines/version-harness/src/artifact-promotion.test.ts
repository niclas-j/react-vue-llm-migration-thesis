import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  applyPromotionPlan,
  buildPromotionPlan,
  promotionIndexPath,
} from "./artifact-promotion.js";
import { SYMBOL_POLICY_VERSION } from "./symbol-policy.js";

const ORIGINAL_MA_DATA_ROOT = process.env.MA_DATA_ROOT;

afterEach(() => {
  if (ORIGINAL_MA_DATA_ROOT === undefined) delete process.env.MA_DATA_ROOT;
  else process.env.MA_DATA_ROOT = ORIGINAL_MA_DATA_ROOT;
});

function fixture(): { repoRoot: string; workRoot: string; repoWorkDir: string; runDir: string } {
  // Der Promotion-Index landet in der Datenwurzel; jeder Test braucht eine eigene.
  process.env.MA_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "vh-promote-data-"));
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-promote-repo-"));
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vh-promote-work-"));
  const repoWorkDir = path.join(workRoot, "owner__repo");
  const runDir = path.join(repoWorkDir, "runs", "old-run-name");
  fs.mkdirSync(path.join(runDir, "tree", "src"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "tree", "test"), { recursive: true });
  fs.mkdirSync(path.join(repoWorkDir, "before", "src"), { recursive: true });
  fs.writeFileSync(path.join(repoWorkDir, "before", "src", "unit.ts"), "before\n");
  fs.writeFileSync(path.join(runDir, "tree", "src", "unit.ts"), "after\n");
  fs.writeFileSync(path.join(runDir, "tree", "test", "unit.test.ts"), "test\n");
  fs.writeFileSync(path.join(runDir, "prompt.txt"), "prompt\n");
  fs.writeFileSync(path.join(runDir, "run-log.txt"), "log\n");
  fs.writeFileSync(
    path.join(repoWorkDir, "symbols.json"),
    JSON.stringify({
      schemaVersion: "version-symbols-v4",
      policyVersion: SYMBOL_POLICY_VERSION,
      repo: "owner/repo",
      framework: "vue",
      pair: { beforeSha: "a".repeat(40), afterSha: "b".repeat(40) },
      symbols: [
        {
          id: "S2:src/unit.ts#Unit",
          filePairs: [{ before: "src/unit.ts", after: "src/unit.ts" }],
          testFiles: ["test/unit.test.ts"],
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(runDir, "run-result.json"),
    JSON.stringify({
      schemaVersion: "version-run-result-v5",
      experiment: { id: "experiment-1" },
      repo: "owner/repo",
      symbol: { id: "S2:src/unit.ts#Unit" },
      config: { replicate: 1 },
      runtime: { testFiles: ["test/unit.test.ts"] },
    }),
  );
  fs.mkdirSync(path.join(repoRoot, "runs", "experiment-1"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "runs", "experiment-1", "experiment.json"),
    JSON.stringify({ id: "experiment-1" }),
  );
  return { repoRoot, workRoot, repoWorkDir, runDir };
}

test("promotet Legacy-Runs mit rekonstruiertem kompaktem Snapshot", () => {
  const { repoRoot, workRoot } = fixture();
  const plan = buildPromotionPlan({ repoRoot, workRoots: [workRoot] });
  assert.equal(plan.counts.experimentTasks, 1);
  assert.equal(plan.counts.recoveredLegacySnapshots, 1);
  const result = applyPromotionPlan(plan);
  assert.equal(result.created.length, 2); // Task und Qualification-Evidenz aus symbols.json
  const task = result.created.find((entry) => entry.startsWith("runs/"))!;
  assert.equal(
    fs.readFileSync(path.join(repoRoot, task, "artifacts/code/after/src/unit.ts"), "utf8"),
    "after\n",
  );
  assert.equal(fs.existsSync(path.join(repoRoot, task, "tree")), false);
  assert.equal(fs.existsSync(promotionIndexPath()), true);

  const second = applyPromotionPlan(buildPromotionPlan({ repoRoot, workRoots: [workRoot] }));
  assert.equal(second.created.length, 0);
  assert.equal(second.unchanged.length, 2);
});

test("abweichende Task-Artefakte kollidieren vor dem Schreiben", () => {
  const first = fixture();
  const secondWork = fs.mkdtempSync(path.join(os.tmpdir(), "vh-promote-work-"));
  fs.cpSync(first.repoWorkDir, path.join(secondWork, "owner__repo"), { recursive: true });
  fs.writeFileSync(
    path.join(secondWork, "owner__repo", "runs", "old-run-name", "run-log.txt"),
    "different\n",
  );
  assert.throws(
    () => buildPromotionPlan({ repoRoot: first.repoRoot, workRoots: [first.workRoot, secondWork] }),
    /kollidieren/,
  );
  assert.equal(fs.existsSync(promotionIndexPath()), false);
});

test("promotet Qualification-Reports unter SHA- und Policy-Bindung", () => {
  const { repoRoot, workRoot, repoWorkDir } = fixture();
  fs.mkdirSync(path.join(repoWorkDir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(repoWorkDir, "logs", "before-r1-test.log"), "green\n");
  fs.writeFileSync(
    path.join(repoWorkDir, "validation.json"),
    JSON.stringify({
      schemaVersion: "version-validation-v2",
      repo: "owner/repo",
      framework: "vue",
      before: { sha: "a".repeat(40) },
      after: { sha: "b".repeat(40) },
    }),
  );
  const plan = buildPromotionPlan({ repoRoot, workRoots: [workRoot] });
  const evidence = plan.units.find((unit) =>
    unit.targetRelative.includes(
      `${"a".repeat(40)}--${"b".repeat(40)}--policy-v${SYMBOL_POLICY_VERSION}`,
    ),
  );
  assert.ok(evidence);
  applyPromotionPlan(plan);
  assert.equal(
    fs.readFileSync(path.join(evidence.targetDir, "reports", "before-r1-test.log"), "utf8"),
    "green\n",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(evidence.targetDir, "promotion-manifest.json"), "utf8"))
      .provenance.reports,
    "unverified-workdir-association",
  );
});

test("run-result.json gilt nur zusammen mit dem finalen Log als Abschlussmarker", () => {
  const { repoRoot, workRoot, runDir } = fixture();
  fs.rmSync(path.join(runDir, "run-log.txt"));
  assert.throws(() => buildPromotionPlan({ repoRoot, workRoots: [workRoot] }), /kein run-log\.txt/);
});

test("abweichende Resultate derselben Basisidentitaet erhalten getrennte Ziele", () => {
  const first = fixture();
  const secondRun = path.join(first.repoWorkDir, "runs", "second-run");
  fs.cpSync(first.runDir, secondRun, { recursive: true });
  const resultPath = path.join(secondRun, "run-result.json");
  const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
  result.runtime.finishedAt = "2026-07-19T12:00:00.000Z";
  fs.writeFileSync(resultPath, JSON.stringify(result));
  const plan = buildPromotionPlan({ repoRoot: first.repoRoot, workRoots: [first.workRoot] });
  assert.equal(plan.counts.experimentTasks, 2);
  assert.equal(
    new Set(
      plan.units
        .filter((unit) => unit.kind === "experiment-task")
        .map((unit) => unit.targetRelative),
    ).size,
    2,
  );
});

test("aktualisiert ausschliesslich ein abweichendes Promotion-Manifest", () => {
  const { repoRoot, workRoot } = fixture();
  const first = buildPromotionPlan({ repoRoot, workRoots: [workRoot] });
  const created = applyPromotionPlan(first);
  const task = created.created.find((entry) => entry.startsWith("runs/"))!;
  const manifest = path.join(repoRoot, task, "promotion-manifest.json");
  fs.writeFileSync(manifest, "{}\n");

  const refreshed = applyPromotionPlan(buildPromotionPlan({ repoRoot, workRoots: [workRoot] }));
  assert.deepEqual(refreshed.refreshedManifests, [task]);
  assert.equal(
    JSON.parse(fs.readFileSync(manifest, "utf8")).schemaVersion,
    "version-artifact-promotion-v1",
  );
});
