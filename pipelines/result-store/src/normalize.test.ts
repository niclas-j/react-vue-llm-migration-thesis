import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { normalizeRun, readBundleProvenance } from "./normalize.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function bundleWithPlan(provenance: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "normalize-bundle-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "bundle"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "bundle", "migration-plan.json"),
    `${JSON.stringify({ schemaVersion: "migration-plan-v1", provenance }, null, 2)}\n`,
  );
  return root;
}

test("universelles Migrationsergebnis wird ohne Harness-Typ normalisiert", () => {
  const normalized = normalizeRun(
    {
      schemaVersion: "migration-run-result-v1",
      taskId: "owner__repo__Unit",
      experiment: { id: "migration-unified" },
      matrix: { id: "matrix-unified", cellId: "default" },
      repetition: 2,
      stage: "S2",
      objective: {
        source: { name: "vue", version: "2" },
        target: { name: "vue", version: "3" },
      },
      provenance: { repo: "owner/repo" },
      config: {
        provider: "openai-compatible",
        model: "mock/model",
        budgetN: 2,
        budgetM: 1,
      },
      qualification: { kind: "eligibility" },
      outcome: { pass: true, assertionPhaseReached: true },
      terminal: {
        state: "finalized",
        resume: "complete",
        outcome: "pass",
        reason: "pass",
      },
      runtime: {
        startedAt: "2026-07-29T12:00:00.000Z",
        finishedAt: "2026-07-29T12:00:01.000Z",
      },
      llm: { calls: [] },
    },
    {
      origin: "result-bundle",
      logicalPath:
        "result-bundles/migration-unified/hash/runs/migration-unified/r2/owner__repo__Unit/run-result.json",
      sourcePath: "/tmp/run-result.json",
    },
    "a".repeat(64),
    1,
    "2026-07-29T12:01:00.000Z",
  );

  assert.equal(normalized.values.run_kind, "migration");
  assert.equal(normalized.values.repo, "owner/repo");
  assert.equal(normalized.values.rep, "r2");
  assert.equal(normalized.values.replicate, 2);
  assert.equal(normalized.values.source_framework, "vue");
  assert.equal(normalized.values.target_framework, "vue");
  assert.equal(normalized.values.source_version, "2");
  assert.equal(normalized.values.target_version, "3");
  assert.equal(normalized.values.stufe, "S2");
  assert.equal(normalized.values.eligibility_eligible, 1);
});

test("v3-Provenienz stammt aus dem mitgelieferten Plan", () => {
  const root = bundleWithPlan({
    datasetId: "fixture-bundle-version",
    datasetBundleSha256: "1".repeat(64),
    corpusSha256: "4".repeat(64),
    experimentConfigSha256: "2".repeat(64),
    promptSha256: "3".repeat(64),
    harnessGitSha: "c".repeat(40),
  });
  const provenance = readBundleProvenance(root, {
    datasetId: "fixture-bundle-version",
    datasetBundleSha256: "1".repeat(64),
    experimentConfigSha256: "2".repeat(64),
    promptSha256: "3".repeat(64),
    bundlePlanSha256: "8".repeat(64),
    imageDigest: `sha256:${"e".repeat(64)}`,
  });
  assert.equal(provenance.corpusSha256, "4".repeat(64));
  assert.equal(provenance.harnessGitSha, "c".repeat(40));
  assert.equal(provenance.bundlePlanSha256, "8".repeat(64));

  const normalized = normalizeRun(
    {
      schemaVersion: "framework-run-result-v1",
      experiment: { id: "bundle-v3" },
      config: { provider: "mock", model: "mock/model" },
      runtime: { startedAt: "2026-08-21T12:00:00.000Z" },
      outcome: { pass: true },
      llm: { calls: [] },
    },
    {
      origin: "result-bundle",
      logicalPath: "result-bundles/bundle-v3/runs/k1/symbol/run-result.json",
      sourcePath: "/tmp/bundle/runs/k1/symbol/run-result.json",
    },
    "f".repeat(64),
    1,
    "2026-08-21T13:00:00.000Z",
    provenance,
  );
  assert.equal(normalized.values.dataset_id, "fixture-bundle-version");
  assert.equal(normalized.values.corpus_sha256, "4".repeat(64));
  assert.equal(normalized.values.experiment_config_sha256, "2".repeat(64));
  assert.equal(normalized.values.prompt_sha256, "3".repeat(64));
  assert.equal(normalized.values.image_digest, `sha256:${"e".repeat(64)}`);
  assert.equal(normalized.values.harness_git_head, "c".repeat(40));
});

test("Plan-Provenienz, die dem Result-Manifest widerspricht, ist ein Fehler", () => {
  const root = bundleWithPlan({ experimentConfigSha256: "2".repeat(64) });
  assert.throws(
    () => readBundleProvenance(root, { experimentConfigSha256: "9".repeat(64) }),
    /widerspricht dem Result-Manifest bei experimentConfigSha256/,
  );
});

test("reasoning_effort_effective stammt nur aus dem wirksamen Wert, nie aus dem angeforderten", () => {
  const normalizeWith = (config: Record<string, unknown>) =>
    normalizeRun(
      {
        schemaVersion: "migration-run-result-v1",
        taskId: "owner__repo__Unit",
        experiment: { id: "migration-unified" },
        matrix: { id: "matrix-unified", cellId: "default" },
        stage: "S2",
        objective: { source: { name: "vue", version: "2" }, target: { name: "vue", version: "3" } },
        provenance: { repo: "owner/repo" },
        config: { provider: "openai-compatible", model: "mock/model", ...config },
        outcome: { pass: true },
        llm: { calls: [] },
      },
      {
        origin: "result-bundle",
        logicalPath:
          "result-bundles/migration-unified/hash/runs/migration-unified/r1/owner__repo__Unit/run-result.json",
        sourcePath: "/tmp/run-result.json",
      },
      "b".repeat(64),
      1,
      "2026-07-29T12:01:00.000Z",
    ).values.reasoning_effort_effective;
  assert.equal(normalizeWith({ reasoningEffort: "low" }), null);
  assert.equal(normalizeWith({ reasoningEffort: "low", reasoningEffortEffective: null }), null);
  assert.equal(normalizeWith({ reasoningEffort: "low", reasoningEffortEffective: "high" }), "high");
});
