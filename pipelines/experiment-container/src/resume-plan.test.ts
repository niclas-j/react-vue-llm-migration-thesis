import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  RESULT_BUNDLE_SCHEMA_V3,
  RESULT_SUCCESS_SCHEMA,
  hashFile,
  inventoryFiles,
  loadExperimentResumeFile,
  resumeSelectionSha256,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { planResume } from "./resume-plan.js";

const roots: string[] = [];

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const EXPERIMENT_ID = "fixture-resume-0123456789ab";

/** Ein abgeschlossenes Result-Bundle mit einem Pass, einem Fail und einem Infrastrukturabsturz. */
function resultBundle(
  root: string,
  options: { resume?: unknown; alleAbgeschlossen?: boolean } = {},
): void {
  const laeufe = [
    { taskId: "acme__counter__useCounter", repetition: 1, resume: "complete", outcome: "pass" },
    { taskId: "acme__counter__useCounter", repetition: 2, resume: "complete", outcome: "fail" },
    options.alleAbgeschlossen
      ? { taskId: "acme__timer__useTimer", repetition: 2, resume: "complete", outcome: "fail" }
      : {
          taskId: "acme__timer__useTimer",
          repetition: 2,
          resume: "retryable",
          outcome: "not-evaluable",
        },
  ];
  for (const lauf of laeufe) {
    writeJsonAtomic(
      path.join(root, "runs", EXPERIMENT_ID, `r${lauf.repetition}`, lauf.taskId, "run-result.json"),
      {
        schemaVersion: "migration-run-result-v1",
        taskId: lauf.taskId,
        experiment: { id: EXPERIMENT_ID },
        matrix: { id: EXPERIMENT_ID, cellId: "treatment" },
        repetition: lauf.repetition,
        config: { provider: "mock", model: "mock/model" },
        runtime: {
          startedAt: "2026-09-10T12:00:00.000Z",
          finishedAt: "2026-09-10T12:00:01.000Z",
          durationMs: 1000,
        },
        terminal: {
          state: "finalized",
          resume: lauf.resume,
          outcome: lauf.outcome,
          reason: "fixture",
        },
        outcome: { pass: lauf.outcome === "pass" },
        llm: { calls: [], usage: { calls: 0, totalTokens: 0 } },
      },
    );
  }
  const manifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA_V3,
    experimentId: EXPERIMENT_ID,
    runBundleManifestSha256: "a".repeat(64),
    runBundleContentSha256: "b".repeat(64),
    operation: { kind: "migration", mode: "run", planPath: "migration-plan.json" },
    execution: { concurrency: 1, replicate: 2 },
    configuration: { provider: "mock" },
    status: "success",
    exitCode: 0,
    startedAt: "2026-09-10T12:00:00.000Z",
    finishedAt: "2026-09-10T12:00:02.000Z",
    durationMs: 2000,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: "c".repeat(40),
      sourceSha256: "d".repeat(64),
      sourceDirty: false,
      containerized: true,
    },
    datasetId: "fixture-datensatz",
    datasetBundleSha256: "1".repeat(64),
    experimentConfigSha256: "2".repeat(64),
    promptSha256: "3".repeat(64),
    bundlePlanSha256: "4".repeat(64),
    imageDigest: null,
    notEvaluableRuns: 1,
    ...(options.resume ? { resume: options.resume } : {}),
    files: inventoryFiles(root),
  };
  const manifestPath = path.join(root, "result-manifest.json");
  writeJsonAtomic(manifestPath, manifest);
  writeJsonAtomic(path.join(root, "_SUCCESS"), {
    schemaVersion: RESULT_SUCCESS_SCHEMA,
    resultManifestSha256: hashFile(manifestPath),
  });
}

test("resume-plan wählt genau die wiederholbaren Läufe des Quellbundles", () => {
  const bundleRoot = temporary("resume-plan-bundle");
  resultBundle(bundleRoot);
  const outputPath = path.join(temporary("resume-plan-output"), "resume.json");

  const report = planResume({ bundleRoot, outputPath });

  assert.equal(report.totalRuns, 3);
  assert.deepEqual(report.selection.runs, [{ taskId: "acme__timer__useTimer", replicate: 2 }]);
  assert.equal(report.selection.sourceExperimentId, EXPERIMENT_ID);
  assert.equal(report.selection.sourceRunBundleContentSha256, "b".repeat(64));
  assert.equal(
    report.selection.sourceResultManifestSha256,
    hashFile(path.join(bundleRoot, "result-manifest.json")),
  );
  assert.deepEqual(loadExperimentResumeFile(outputPath), report.selection);
});

test("ein Bundle ohne wiederholbaren Lauf liefert keine Auswahl", () => {
  const bundleRoot = temporary("resume-plan-vollstaendig");
  resultBundle(bundleRoot, { alleAbgeschlossen: true });

  assert.throws(
    () => planResume({ bundleRoot, outputPath: path.join(temporary("leer"), "resume.json") }),
    /Kein wiederholbarer Lauf/,
  );
});

test("ein Fortsetzungsbundle ist Quelle der nächsten Auswahl (Kette)", () => {
  const bundleRoot = temporary("resume-plan-kette");
  const runs = [
    { taskId: "acme__counter__useCounter", replicate: 1 },
    { taskId: "acme__counter__useCounter", replicate: 2 },
    { taskId: "acme__timer__useTimer", replicate: 2 },
  ];
  resultBundle(bundleRoot, {
    resume: {
      sourceExperimentId: EXPERIMENT_ID,
      sourceResultManifestSha256: "5".repeat(64),
      sourceRunBundleContentSha256: "b".repeat(64),
      selectionSha256: resumeSelectionSha256({ runs }),
      runs,
    },
  });
  const outputPath = path.join(temporary("kette"), "resume.json");

  const report = planResume({ bundleRoot, outputPath });

  assert.deepEqual(report.selection.runs, [{ taskId: "acme__timer__useTimer", replicate: 2 }]);
  assert.equal(report.selection.sourceExperimentId, EXPERIMENT_ID);
  assert.equal(
    report.selection.sourceResultManifestSha256,
    hashFile(path.join(bundleRoot, "result-manifest.json")),
  );
  assert.equal(report.selection.sourceRunBundleContentSha256, "b".repeat(64));
});

test("ein Fortsetzungsbundle mit Läufen außerhalb seiner Auswahl ist keine Quelle", () => {
  const bundleRoot = temporary("resume-plan-kette-fremd");
  const runs = [{ taskId: "acme__counter__useCounter", replicate: 1 }];
  resultBundle(bundleRoot, {
    resume: {
      sourceExperimentId: EXPERIMENT_ID,
      sourceResultManifestSha256: "5".repeat(64),
      sourceRunBundleContentSha256: "b".repeat(64),
      selectionSha256: resumeSelectionSha256({ runs }),
      runs,
    },
  });

  assert.throws(
    () => planResume({ bundleRoot, outputPath: path.join(temporary("kette"), "resume.json") }),
    /außerhalb seiner Auswahl: acme__timer__useTimer#2/,
  );
});
