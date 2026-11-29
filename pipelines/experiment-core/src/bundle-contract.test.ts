import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  RESULT_BUNDLE_SCHEMA,
  RESULT_BUNDLE_SCHEMA_V3,
  RESULT_SUCCESS_SCHEMA,
  RUN_BUNDLE_SCHEMA,
  RUN_BUNDLE_SCHEMA_V3,
  experimentRunIdentitySha256,
  inventoryFiles,
  isQueueRunnerLiveFile,
  isResultControlFile,
  parseResultBundleManifest,
  parseRunBundleManifest,
  planIdentitySha256,
  runBundleContentSha256,
  sealRunBundle,
  validateResultBundle,
  validateRunBundle,
} from "./bundle-contract.js";
import { resumeSelectionSha256 } from "./experiment-resume.js";
import { hashFile } from "./fs.js";

const roots: string[] = [];

function temporary(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "experiment-bundle-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("Run-Bundle wird versiegelt und bei unveränderten Eingaben validiert", () => {
  const root = temporary();
  fs.mkdirSync(path.join(root, "inputs"));
  fs.writeFileSync(path.join(root, "inputs", "matrix.json"), "{}\n");
  const manifest = sealRunBundle(root, {
    schemaVersion: RUN_BUNDLE_SCHEMA,
    experimentId: "lokaler-smoke",
    createdAt: "2026-07-29T12:00:00.000Z",
    harnessGitSha: "a".repeat(40),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: { provider: "mock" },
  });
  assert.equal(manifest.files.length, 1);
  assert.equal(validateRunBundle(root).manifest.experimentId, "lokaler-smoke");
});

test("Run-Bundle lehnt nachträglich veränderte und unerwartete Dateien ab", () => {
  const root = temporary();
  fs.writeFileSync(path.join(root, "input.json"), "{}\n");
  sealRunBundle(root, {
    schemaVersion: RUN_BUNDLE_SCHEMA,
    experimentId: "tamper-test",
    createdAt: "2026-07-29T12:00:00.000Z",
    harnessGitSha: "b".repeat(40),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: {},
  });
  fs.appendFileSync(path.join(root, "input.json"), "manipuliert");
  assert.throws(() => validateRunBundle(root), /Veränderte Dateien/);
  fs.writeFileSync(path.join(root, "input.json"), "{}\n");
  fs.writeFileSync(path.join(root, "unerwartet.txt"), "x");
  assert.throws(() => validateRunBundle(root), /Unerwartete Dateien/);
});

test("Echter Lauf verlangt lokal geprüfte Seed-Artefakte", () => {
  const root = temporary();
  assert.throws(
    () =>
      sealRunBundle(root, {
        schemaVersion: RUN_BUNDLE_SCHEMA,
        experimentId: "ohne-plan",
        createdAt: "2026-07-29T12:00:00.000Z",
        harnessGitSha: "c".repeat(40),
        operation: {
          kind: "migration",
          mode: "run",
          planPath: "migration-plan.json",
        },
        execution: { concurrency: 1, replicate: 1 },
        configuration: {},
      }),
    /seedPath/,
  );
});

test("Result-Bundle benötigt hashgebundenen atomaren Erfolgsmarker", () => {
  const root = temporary();
  fs.mkdirSync(path.join(root, "runs", "a"), { recursive: true });
  fs.writeFileSync(path.join(root, "runs", "a", "run-result.json"), "{}\n");
  const manifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA,
    experimentId: "result-test",
    runBundleManifestSha256: "d".repeat(64),
    runBundleContentSha256: "e".repeat(64),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: {},
    status: "success",
    exitCode: 0,
    startedAt: "2026-07-29T12:00:00.000Z",
    finishedAt: "2026-07-29T12:00:01.000Z",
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
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    path.join(root, "_SUCCESS"),
    `${JSON.stringify({
      schemaVersion: RESULT_SUCCESS_SCHEMA,
      resultManifestSha256: hashFile(manifestPath),
    })}\n`,
  );
  assert.equal(validateResultBundle(root).manifest.experimentId, "result-test");
  fs.appendFileSync(path.join(root, "runs", "a", "run-result.json"), "manipuliert");
  assert.throws(() => validateResultBundle(root), /Veränderte Dateien/);
});

test("Runner-Dateien sind nur als oberste Einträge und nur unter ihrem genauen Namen ausgenommen", () => {
  const root = temporary();
  fs.mkdirSync(path.join(root, "runs"));
  for (const name of [
    "job-status.json",
    "job-events.jsonl",
    ".job-status-ab12cd34",
    "daten.json",
  ]) {
    fs.writeFileSync(path.join(root, name), "{}\n");
    fs.writeFileSync(path.join(root, "runs", name), "{}\n");
  }
  assert.deepEqual(
    inventoryFiles(root, isResultControlFile).map((entry) => entry.path),
    [
      "daten.json",
      "runs/.job-status-ab12cd34",
      "runs/daten.json",
      "runs/job-events.jsonl",
      "runs/job-status.json",
    ],
  );
  assert.equal(isQueueRunnerLiveFile(".vllm-archive-complete.json"), false);
  assert.equal(isResultControlFile(".vllm-archive-complete.json"), true);
  for (const name of ["job-status.json.bak", ".job-status-", ".job-status-a/b", "xjob.log"]) {
    assert.equal(isQueueRunnerLiveFile(name), false, name);
    assert.equal(isResultControlFile(name), false, name);
  }
});

test("Result-Bundle bleibt mit Prozessdumps im Laufverzeichnis gültig", () => {
  const root = temporary();
  const runDir = path.join(root, "runs", "a");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "run-result.json"), "{}\n");
  fs.writeFileSync(path.join(runDir, "run-log.txt"), "Prozessdump: proc-dump-1.txt\n");
  fs.writeFileSync(path.join(runDir, "proc-dump-1.txt"), "pid ppid state threads cwd cmdline\n");
  const manifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA,
    experimentId: "proc-dump-test",
    runBundleManifestSha256: "d".repeat(64),
    runBundleContentSha256: "e".repeat(64),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: {},
    status: "success",
    exitCode: 0,
    startedAt: "2026-09-11T12:00:00.000Z",
    finishedAt: "2026-09-11T12:00:01.000Z",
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
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    path.join(root, "_SUCCESS"),
    `${JSON.stringify({
      schemaVersion: RESULT_SUCCESS_SCHEMA,
      resultManifestSha256: hashFile(manifestPath),
    })}\n`,
  );

  assert.equal(
    manifest.files.some((entry) => entry.path === "runs/a/proc-dump-1.txt"),
    true,
  );
  assert.equal(validateResultBundle(root).manifest.experimentId, "proc-dump-test");
});

test("Symlinks sind weder in Run- noch Result-Bundles zulässig", () => {
  const root = temporary();
  fs.writeFileSync(path.join(root, "outside"), "x");
  fs.symlinkSync(path.join(root, "outside"), path.join(root, "link"));
  assert.throws(() => inventoryFiles(root), /Symlinks/);
});

test("Run-Manifest v3 trägt Provenienz und einen zeitfreien Content-Hash", () => {
  const plan = {
    schemaVersion: "migration-plan-v1",
    matrixId: "v3-test",
    createdAt: "2026-08-21T11:00:00.000Z",
    execution: { repetitions: 1, concurrency: 1, ordering: "cell-major", seed: "s" },
    tasks: [{ taskPath: "tasks/a/task.json" }],
    cells: [],
    provenance: { lifecycle: "migration-lifecycle-v2", compiledAt: "2026-08-21T11:00:00.000Z" },
  };
  const identity = planIdentitySha256(plan as never);
  const manifest = parseRunBundleManifest({
    schemaVersion: RUN_BUNDLE_SCHEMA_V3,
    experimentId: "v3-test",
    createdAt: "2026-08-21T11:00:00.000Z",
    harnessGitSha: "a".repeat(40),
    operation: { kind: "migration", mode: "run", planPath: "migration-plan.json" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: { provider: "mock" },
    seedPath: "seed",
    datasetId: "fixture-datensatz",
    datasetBundleSha256: "1".repeat(64),
    experimentConfigSha256: "2".repeat(64),
    promptSha256: "3".repeat(64),
    planIdentitySha256: identity,
    files: [],
  });
  assert.equal(manifest.schemaVersion, RUN_BUNDLE_SCHEMA_V3);
  assert.equal(
    runBundleContentSha256(manifest),
    experimentRunIdentitySha256({
      datasetBundleSha256: "1".repeat(64),
      experimentConfigSha256: "2".repeat(64),
      promptSha256: "3".repeat(64),
      harnessGitSha: "a".repeat(40),
      planIdentitySha256: identity,
    }),
  );
  // Späterer Zeitstempel, identischer Inhalt: dieselbe Laufidentität.
  const spaeter = { ...plan, createdAt: "2026-09-01T00:00:00.000Z" };
  assert.equal(planIdentitySha256(spaeter as never), identity);
  assert.equal(
    runBundleContentSha256({ ...manifest, createdAt: "2026-09-01T00:00:00.000Z" }),
    runBundleContentSha256(manifest),
  );
});

test("Run-Manifest v2 lehnt v3-Felder ab", () => {
  assert.throws(
    () =>
      parseRunBundleManifest({
        schemaVersion: RUN_BUNDLE_SCHEMA,
        experimentId: "alt",
        createdAt: "2026-07-29T12:00:00.000Z",
        harnessGitSha: "a".repeat(40),
        operation: { kind: "smoke", mode: "dry-run" },
        execution: { concurrency: 1, replicate: 1 },
        configuration: {},
        datasetBundleSha256: "1".repeat(64),
        files: [],
      }),
    /v3-Felder/,
  );
});

test("Result-Manifest v3 verlangt bundle/ mit gebundenem Plan", () => {
  const base = {
    schemaVersion: RESULT_BUNDLE_SCHEMA_V3,
    experimentId: "v3-result",
    runBundleManifestSha256: "d".repeat(64),
    runBundleContentSha256: "e".repeat(64),
    operation: { kind: "smoke", mode: "dry-run" },
    execution: { concurrency: 1, replicate: 1 },
    configuration: {},
    status: "success",
    exitCode: 0,
    startedAt: "2026-07-29T12:00:00.000Z",
    finishedAt: "2026-07-29T12:00:01.000Z",
    durationMs: 1000,
    runtime: {
      node: "v24",
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: "f".repeat(64).slice(0, 40),
      sourceSha256: null,
      sourceDirty: false,
      containerized: true,
    },
    datasetId: "fixture-datensatz",
    datasetBundleSha256: "1".repeat(64),
    experimentConfigSha256: "2".repeat(64),
    promptSha256: "3".repeat(64),
    bundlePlanSha256: "4".repeat(64),
    imageDigest: null,
    files: [],
  };
  const parsed = parseResultBundleManifest(base);
  assert.equal(parsed.schemaVersion, RESULT_BUNDLE_SCHEMA_V3);
  assert.equal(parsed.datasetId, "fixture-datensatz");
  assert.throws(
    () => parseResultBundleManifest({ ...base, schemaVersion: RESULT_BUNDLE_SCHEMA }),
    /v3-Felder/,
  );
  const refinalized = parseResultBundleManifest({
    ...base,
    notEvaluableRuns: 1,
    finalization: {
      refinalizedAt: "2026-08-21T13:00:00.000Z",
      originalExitCode: 1,
      reason: "Exit-Semantik vor Harness-Fix",
    },
  });
  assert.equal(refinalized.notEvaluableRuns, 1);
  assert.deepEqual(refinalized.finalization, {
    refinalizedAt: "2026-08-21T13:00:00.000Z",
    originalExitCode: 1,
    reason: "Exit-Semantik vor Harness-Fix",
  });
  assert.equal(parsed.notEvaluableRuns, undefined);
  assert.throws(
    () => parseResultBundleManifest({ ...base, finalization: { originalExitCode: 1 } }),
    /finalization.refinalizedAt/,
  );
  const partial = {
    mode: "partial",
    finalizedAt: "2026-10-01T12:00:00.000Z",
    reason: "job-aborted",
    plannedRuns: 15,
    completedRuns: 8,
    abortedRuns: 7,
    discardedRuns: 7,
  };
  assert.deepEqual(
    parseResultBundleManifest({ ...base, finalization: partial }).finalization,
    partial,
  );
  assert.throws(
    () => parseResultBundleManifest({ ...base, finalization: { ...partial, abortedRuns: 6 } }),
    /plannedRuns/,
  );
  assert.throws(
    () => parseResultBundleManifest({ ...base, finalization: { ...partial, originalExitCode: 1 } }),
    /unbekannte Felder: originalExitCode/,
  );

  const resumeRuns = [{ taskId: "acme__counter__useCounter", replicate: 2 }];
  const resume = {
    sourceExperimentId: "v3-result",
    sourceResultManifestSha256: "5".repeat(64),
    sourceRunBundleContentSha256: "e".repeat(64),
    selectionSha256: resumeSelectionSha256({ runs: resumeRuns }),
    runs: resumeRuns,
  };
  const fortsetzung = parseResultBundleManifest({ ...base, resume });
  assert.equal(fortsetzung.resume?.runs.length, 1);
  assert.equal(fortsetzung.resume?.sourceExperimentId, "v3-result");
  assert.equal(parsed.resume, undefined);
  assert.throws(
    () =>
      parseResultBundleManifest({
        ...base,
        resume: { ...resume, selectionSha256: "6".repeat(64) },
      }),
    /resume.selectionSha256 passt nicht/,
  );
  assert.throws(
    () => parseResultBundleManifest({ ...base, resume: { ...resume, runs: [] } }),
    /runs darf nicht leer sein/,
  );

  const executionOverride = { concurrency: { configured: 1, effective: 12, source: "env" } };
  assert.deepEqual(
    parseResultBundleManifest({ ...base, executionOverride }).executionOverride,
    executionOverride,
  );
  assert.equal(parsed.executionOverride, undefined);
  assert.throws(
    () =>
      parseResultBundleManifest({
        ...base,
        executionOverride: { concurrency: { ...executionOverride.concurrency, configured: 32 } },
      }),
    /widerspricht execution.concurrency=1/,
  );
  assert.throws(
    () =>
      parseResultBundleManifest({
        ...base,
        executionOverride: { concurrency: { ...executionOverride.concurrency, effective: 0 } },
      }),
    /effective/,
  );
  assert.throws(
    () =>
      parseResultBundleManifest({
        ...base,
        executionOverride: { concurrency: { ...executionOverride.concurrency, source: "queue" } },
      }),
    /source muss env oder flag/,
  );
  assert.throws(
    () => parseResultBundleManifest({ ...base, executionOverride: { ...executionOverride, x: 1 } }),
    /executionOverride enthält unbekannte Felder: x/,
  );
  assert.throws(
    () =>
      parseResultBundleManifest({
        ...base,
        schemaVersion: RESULT_BUNDLE_SCHEMA,
        datasetId: undefined,
        datasetBundleSha256: undefined,
        experimentConfigSha256: undefined,
        promptSha256: undefined,
        bundlePlanSha256: undefined,
        imageDigest: undefined,
        executionOverride,
      }),
    /executionOverride ist erst im Result-Manifest v3 zulässig/,
  );
});

test("Result-Manifest v2 kennt kein resume", () => {
  assert.throws(
    () =>
      parseResultBundleManifest({
        schemaVersion: RESULT_BUNDLE_SCHEMA,
        experimentId: "v2-result",
        runBundleManifestSha256: "d".repeat(64),
        runBundleContentSha256: "e".repeat(64),
        operation: { kind: "smoke", mode: "dry-run" },
        execution: { concurrency: 1, replicate: 1 },
        configuration: {},
        status: "success",
        exitCode: 0,
        startedAt: "2026-07-29T12:00:00.000Z",
        finishedAt: "2026-07-29T12:00:01.000Z",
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
        resume: {
          sourceExperimentId: "v2-result",
          sourceResultManifestSha256: "5".repeat(64),
          sourceRunBundleContentSha256: "e".repeat(64),
          selectionSha256: "6".repeat(64),
          runs: [{ taskId: "a", replicate: 1 }],
        },
        files: [],
      }),
    /resume ist erst im Result-Manifest v3 zulässig/,
  );
});
