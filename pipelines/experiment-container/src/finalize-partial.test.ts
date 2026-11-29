import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  RESULT_CONTROL_FILE_NAMES,
  hashFile,
  inventoryFiles,
  readJsonFile,
  validateResultBundle,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { copyEntries, copyDirectory } from "./copy-tree.js";
import { catalogPath, datasetBundle, experimentConfig } from "./experiment-fixtures.js";
import { prepareExperimentRun, runExperimentContainer } from "./experiment-runner.js";
import { finalizePartialResult } from "./finalize-partial.js";
import {
  abortedJobResult,
  jobRunPath,
  plannedMigrationJobs,
  type MigrationJob,
} from "./migration-task-runner.js";
import { planResume } from "./resume-plan.js";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporary(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  roots.push(root);
  return root;
}

const HARNESS_SHA = "0".repeat(40);
const CLEAN_ENV = {
  HARNESS_GIT_SHA: HARNESS_SHA,
  HARNESS_SOURCE_DIRTY: "false",
  MODEL_PARAMETER_CATALOG: catalogPath,
  MIGRATION_PREWARMED_ARCHIVE: undefined,
  MIGRATION_DEPENDENCY_ROOT: undefined,
  VLLM_MANAGER_LEASE: undefined,
};
const NOW = "2026-10-01T12:00:00.000Z";

/** Run-Bundle mit drei Replikaten und ein Teilergebnis, das nur den Seed trägt. */
async function abortedFixture(name: string) {
  const root = temporary(name);
  datasetBundle(path.join(root, "dataset"));
  experimentConfig(path.join(root, "experiment"), { repetitions: 3 });
  const prepared = await prepareExperimentRun({
    experimentRoot: path.join(root, "experiment"),
    datasetRoot: path.join(root, "dataset"),
    workRoot: path.join(root, "work"),
    env: CLEAN_ENV,
    now: "2026-10-01T10:00:00.000Z",
    progress: () => {},
  });
  const resultsRoot = path.join(root, "results");
  copyEntries(path.join(prepared.bundleRoot, "seed"), resultsRoot, {
    directory: copyDirectory,
    label: "Seed",
  });
  const { jobs } = plannedMigrationJobs(prepared.bundleRoot, "migration-plan.json");
  return { root, prepared, resultsRoot, jobs, outputRoot: path.join(root, "partial") };
}

/** Schreibt einen abgeschlossenen Einzellauf samt Artefaktmanifest, wie der Runner ihn hinterlässt. */
function completeRun(resultsRoot: string, job: MigrationJob, harnessGitSha = HARNESS_SHA): string {
  const runDir = path.join(resultsRoot, ...jobRunPath(job).split("/"));
  const artifactFile = path.join(runDir, "artifacts", "code", "result", "src", "x.ts");
  fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
  fs.writeFileSync(artifactFile, "export const x = 1;\n");
  const files = [{ path: "code/result/src/x.ts", sha256: hashFile(artifactFile), bytes: 20 }];
  writeJsonAtomic(path.join(runDir, "artifacts", "manifest.json"), {
    schemaVersion: "migration-run-artifacts-v1",
    files,
  });
  fs.writeFileSync(path.join(runDir, "prompt.txt"), "gerendertes Prompt des Laufs\n");
  fs.writeFileSync(path.join(runDir, "run-log.txt"), "log\n");
  const result = abortedJobResult(job, {
    reason: "unused",
    detail: "unused",
    startedAt: "2026-10-01T10:05:00.000Z",
    finishedAt: "2026-10-01T10:15:00.000Z",
    harness: { gitSha: harnessGitSha, sourceSha256: "c".repeat(64), dirty: false },
  });
  writeJsonAtomic(path.join(runDir, "run-result.json"), {
    ...result,
    outcome: { pass: false, assertionPhaseReached: true },
    terminal: {
      state: "finalized",
      resume: "complete",
      outcome: "fail",
      reason: "typecheck-failed",
    },
    failure: null,
    artifacts: {
      manifestPath: "artifacts/manifest.json",
      manifestSha256: hashFile(path.join(runDir, "artifacts", "manifest.json")),
      files,
    },
  });
  return runDir;
}

function treeHashes(root: string): string {
  return JSON.stringify(inventoryFiles(root));
}

function runEntries(files: Array<{ path: string; sha256: string }>) {
  return files
    .filter((entry) => entry.path.startsWith("runs/"))
    .map((entry) => `${entry.path} ${entry.sha256}`)
    .sort();
}

test("vollständiger Lauf: partielle Finalisierung entspricht der normalen", async () => {
  const root = temporary("finalize-partial-voll");
  datasetBundle(path.join(root, "dataset"));
  experimentConfig(path.join(root, "experiment"));
  const normalRoot = path.join(root, "normal");
  const workRoot = path.join(root, "work");
  await runExperimentContainer({
    experimentRoot: path.join(root, "experiment"),
    datasetRoot: path.join(root, "dataset"),
    outputRoot: normalRoot,
    workRoot,
    env: CLEAN_ENV,
    now: NOW,
    progress: () => {},
  });
  const normal = readJsonFile<Record<string, any>>(path.join(normalRoot, "result-manifest.json"));
  // Abbruch nach dem letzten Lauf, aber vor der Finalisierung: Manifest, Marker und bundle/ fehlen.
  const abortedRoot = path.join(root, "aborted");
  copyEntries(normalRoot, abortedRoot, {
    skip: new Set([...RESULT_CONTROL_FILE_NAMES, "bundle"]),
    directory: copyDirectory,
    label: "Ergebnis",
  });

  const report = finalizePartialResult({
    resultsRoot: abortedRoot,
    bundleRoot: path.join(workRoot, "bundle"),
    outputRoot: path.join(root, "partial"),
    now: NOW,
  });

  expect(report.abortedRuns).toEqual([]);
  expect(report.completedRuns).toBe(report.plannedRuns);
  const partial = validateResultBundle(path.join(root, "partial")).manifest;
  expect(runEntries(partial.files)).toEqual(runEntries(normal.files));
  expect(partial.runBundleManifestSha256).toBe(normal.runBundleManifestSha256);
  expect(partial.runBundleContentSha256).toBe(normal.runBundleContentSha256);
  expect(partial.bundlePlanSha256).toBe(normal.bundlePlanSha256);
  expect(partial.notEvaluableRuns).toBe(normal.notEvaluableRuns);
  expect(partial.files.map((entry) => entry.path).sort()).toEqual(
    normal.files.map((entry: { path: string }) => entry.path).sort(),
  );
  expect(partial.finalization).toMatchObject({ mode: "partial", abortedRuns: 0 });

  // Ein bereits finalisiertes Bundle bleibt unangetastet.
  const again = finalizePartialResult({
    resultsRoot: path.join(root, "partial"),
    bundleRoot: path.join(workRoot, "bundle"),
    outputRoot: path.join(root, "partial-2"),
  });
  expect(again.alreadyFinalized).toBe(true);
  expect(fs.existsSync(path.join(root, "partial-2"))).toBe(false);
});

test("Teilabbruch: fertige Läufe bleiben, offene werden retryable und resume-plan findet sie", async () => {
  const { root, prepared, resultsRoot, jobs, outputRoot } =
    await abortedFixture("finalize-partial-teil");
  const [fertig, ...offen] = jobs;
  const fertigDir = completeRun(resultsRoot, fertig!);
  const quelle = treeHashes(resultsRoot);

  const report = finalizePartialResult({
    resultsRoot,
    bundleRoot: prepared.bundleRoot,
    outputRoot,
    now: NOW,
  });

  expect(treeHashes(resultsRoot)).toBe(quelle);
  expect(report.plannedRuns).toBe(3);
  expect(report.completedRuns).toBe(1);
  expect(report.abortedRuns).toEqual(
    offen.map((job) => ({ taskId: job.task.taskId, replicate: job.repetition })),
  );
  expect(report.discardedRuns).toEqual([]);
  const checked = validateResultBundle(outputRoot);
  expect(checked.manifest.finalization).toEqual({
    mode: "partial",
    finalizedAt: NOW,
    reason: "job-aborted",
    plannedRuns: 3,
    completedRuns: 1,
    abortedRuns: 2,
    discardedRuns: 0,
  });
  expect(checked.manifest.notEvaluableRuns).toBe(2);
  expect(checked.manifest.runBundleContentSha256).toBe(prepared.contentSha256);
  for (const file of ["run-result.json", "run-log.txt", "prompt.txt", "artifacts/manifest.json"]) {
    expect(hashFile(path.join(outputRoot, jobRunPath(fertig!), file))).toBe(
      hashFile(path.join(fertigDir, file)),
    );
  }
  const offenResult = readJsonFile<Record<string, any>>(
    path.join(outputRoot, jobRunPath(offen[0]!), "run-result.json"),
  );
  expect(offenResult.terminal).toEqual({
    state: "finalized",
    resume: "retryable",
    outcome: "not-evaluable",
    reason: "job-aborted",
  });
  expect(offenResult.runtime.harnessGitSha).toBe(HARNESS_SHA);
  const summary = readJsonFile<Record<string, any>>(
    path.join(outputRoot, "migration-plan-summary.json"),
  );
  expect(summary).toMatchObject({ mode: "run", completed: 1, notStarted: 2, stoppedEarly: true });

  const resume = planResume({ bundleRoot: outputRoot, outputPath: path.join(root, "resume.json") });
  expect(resume.totalRuns).toBe(3);
  expect(resume.selection.runs).toEqual(report.abortedRuns);
  expect(resume.selection.sourceExperimentId).toBe(prepared.manifest.experimentId);
});

test("Teilabbruch mit concurrency-Override trägt den Override ins Manifest", async () => {
  const { prepared, resultsRoot, jobs, outputRoot } = await abortedFixture(
    "finalize-partial-override",
  );
  completeRun(resultsRoot, jobs[0]!);
  const executionOverride = {
    concurrency: {
      configured: prepared.manifest.execution.concurrency,
      effective: 2,
      source: "env",
    },
  };
  writeJsonAtomic(path.join(resultsRoot, "execution-override.json"), {
    schemaVersion: "execution-override-v1",
    ...executionOverride,
  });
  finalizePartialResult({ resultsRoot, bundleRoot: prepared.bundleRoot, outputRoot, now: NOW });
  const checked = validateResultBundle(outputRoot);
  expect(checked.manifest.executionOverride).toEqual(executionOverride);
  expect(checked.manifest.runBundleContentSha256).toBe(prepared.contentSha256);
});

test("halbfertige Einzelläufe werden verworfen und als retryable nachgetragen", async () => {
  const { prepared, resultsRoot, jobs, outputRoot } = await abortedFixture("finalize-partial-halb");
  const [fertig, ohneErgebnis, kaputt] = jobs;
  completeRun(resultsRoot, fertig!);
  const raw = path.join(resultsRoot, jobRunPath(ohneErgebnis!), "raw", "llm", "01.json");
  fs.mkdirSync(path.dirname(raw), { recursive: true });
  fs.writeFileSync(raw, "{}\n");
  const kaputtDir = completeRun(resultsRoot, kaputt!);
  fs.writeFileSync(path.join(kaputtDir, "artifacts", "code", "result", "src", "x.ts"), "anders\n");

  const report = finalizePartialResult({
    resultsRoot,
    bundleRoot: prepared.bundleRoot,
    outputRoot,
    now: NOW,
  });

  expect(report.completedRuns).toBe(1);
  expect(report.discardedRuns.map((run) => run.taskId + "#" + run.replicate)).toEqual(
    [ohneErgebnis!, kaputt!].map((job) => `${job.task.taskId}#${job.repetition}`),
  );
  expect(report.discardedRuns[1]!.detail).toMatch(/Artefakt-Hash weicht ab/);
  for (const job of [ohneErgebnis!, kaputt!]) {
    const runDir = path.join(outputRoot, jobRunPath(job));
    expect(fs.readdirSync(runDir).sort()).toEqual(["prompt.txt", "run-result.json"]);
    expect(
      readJsonFile<Record<string, any>>(path.join(runDir, "run-result.json")).terminal.resume,
    ).toBe("retryable");
    expect(hashFile(path.join(runDir, "prompt.txt"))).toBe(
      hashFile(path.join(prepared.bundleRoot, "seed", jobRunPath(job), "prompt.txt")),
    );
  }
  expect(validateResultBundle(outputRoot).manifest.finalization).toMatchObject({
    abortedRuns: 2,
    discardedRuns: 2,
  });
});

test("Plan-Mismatch bricht ab, ohne eine Ausgabe anzulegen", async () => {
  const fremd = await abortedFixture("finalize-partial-fremd");
  const fremderLauf = path.join(
    fremd.resultsRoot,
    "runs",
    fremd.prepared.manifest.experimentId,
    "r1",
    "fremde-aufgabe",
  );
  fs.mkdirSync(fremderLauf, { recursive: true });
  expect(() =>
    finalizePartialResult({
      resultsRoot: fremd.resultsRoot,
      bundleRoot: fremd.prepared.bundleRoot,
      outputRoot: fremd.outputRoot,
    }),
  ).toThrow(/Läufe außerhalb des Plans/);
  expect(fs.existsSync(fremd.outputRoot)).toBe(false);

  const harness = await abortedFixture("finalize-partial-harness");
  completeRun(harness.resultsRoot, harness.jobs[0]!, "1".repeat(40));
  expect(() =>
    finalizePartialResult({
      resultsRoot: harness.resultsRoot,
      bundleRoot: harness.prepared.bundleRoot,
      outputRoot: harness.outputRoot,
    }),
  ).toThrow(/runtime.harnessGitSha/);
  expect(fs.existsSync(harness.outputRoot)).toBe(false);

  const matrix = await abortedFixture("finalize-partial-matrix");
  const summaryPath = path.join(matrix.resultsRoot, "migration-plan-summary.json");
  writeJsonAtomic(summaryPath, {
    ...readJsonFile<Record<string, unknown>>(summaryPath),
    matrixId: "anderer-lauf",
  });
  expect(() =>
    finalizePartialResult({
      resultsRoot: matrix.resultsRoot,
      bundleRoot: matrix.prepared.bundleRoot,
      outputRoot: matrix.outputRoot,
    }),
  ).toThrow(/matrixId anderer-lauf/);

  const prompt = await abortedFixture("finalize-partial-prompt");
  fs.writeFileSync(
    path.join(prompt.resultsRoot, jobRunPath(prompt.jobs[1]!), "prompt.txt"),
    "anderes Prompt\n",
  );
  expect(() =>
    finalizePartialResult({
      resultsRoot: prompt.resultsRoot,
      bundleRoot: prompt.prepared.bundleRoot,
      outputRoot: prompt.outputRoot,
    }),
  ).toThrow(/weicht vom Seed des Run-Bundles ab/);
});

/**
 * Kette Ursprung → Fortsetzung: der Ursprungslauf wird partiell finalisiert, seine Auswahl liegt
 * als `resume.json` im Experimentverzeichnis und der Fortsetzungslauf ist vorbereitet, aber nur
 * mit Seed — wie nach einem Abbruch durch den Kostenwächter.
 */
async function resumeChainFixture(name: string) {
  const origin = await abortedFixture(name);
  completeRun(origin.resultsRoot, origin.jobs[0]!);
  finalizePartialResult({
    resultsRoot: origin.resultsRoot,
    bundleRoot: origin.prepared.bundleRoot,
    outputRoot: origin.outputRoot,
    reason: "cost-cap",
    now: NOW,
  });
  const resumePath = path.join(origin.root, "experiment", "resume.json");
  const firstSelection = planResume({ bundleRoot: origin.outputRoot, outputPath: resumePath });
  const prepared = await prepareExperimentRun({
    experimentRoot: path.join(origin.root, "experiment"),
    datasetRoot: path.join(origin.root, "dataset"),
    workRoot: path.join(origin.root, "work-resume1"),
    env: CLEAN_ENV,
    now: "2026-10-01T13:00:00.000Z",
    progress: () => {},
  });
  const resultsRoot = path.join(origin.root, "results-resume1");
  copyEntries(path.join(prepared.bundleRoot, "seed"), resultsRoot, {
    directory: copyDirectory,
    label: "Seed",
  });
  return {
    origin,
    firstSelection,
    resumePath,
    prepared,
    resultsRoot,
    outputRoot: path.join(origin.root, "partial-resume1"),
  };
}

test("abgebrochener Fortsetzungslauf: geplant ist die Auswahl, resume-plan setzt die Kette fort", async () => {
  const { origin, firstSelection, resumePath, prepared, resultsRoot, outputRoot } =
    await resumeChainFixture("finalize-partial-kette");
  const [, fertig, offen] = origin.jobs;
  expect(firstSelection.selection.runs).toEqual([fertig!, offen!].map(runKeyOf));
  completeRun(resultsRoot, fertig!);
  const quelle = treeHashes(resultsRoot);

  const report = finalizePartialResult({
    resultsRoot,
    bundleRoot: prepared.bundleRoot,
    outputRoot,
    reason: "cost-cap",
    resumePath,
    now: NOW,
  });

  expect(treeHashes(resultsRoot)).toBe(quelle);
  expect(report.resumeSelectionPath).toBe(resumePath);
  expect(report.plannedRuns).toBe(2);
  expect(report.completedRuns).toBe(1);
  expect(report.abortedRuns).toEqual([runKeyOf(offen!)]);
  const checked = validateResultBundle(outputRoot);
  expect(checked.manifest.finalization).toMatchObject({
    mode: "partial",
    reason: "cost-cap",
    plannedRuns: 2,
    completedRuns: 1,
    abortedRuns: 1,
  });
  expect(checked.manifest.resume).toEqual({
    sourceExperimentId: firstSelection.selection.sourceExperimentId,
    sourceResultManifestSha256: firstSelection.selection.sourceResultManifestSha256,
    sourceRunBundleContentSha256: firstSelection.selection.sourceRunBundleContentSha256,
    selectionSha256: prepared.resume!.selectionSha256,
    runs: firstSelection.selection.runs,
  });
  expect(checked.manifest.notEvaluableRuns).toBe(1);
  const runFiles = checked.manifest.files
    .map((entry) => entry.path)
    .filter((file) => file.startsWith("runs/") && file.endsWith("/run-result.json"));
  expect(runFiles.sort()).toEqual(
    [fertig!, offen!].map((job) => `${jobRunPath(job)}/run-result.json`).sort(),
  );
  const summary = readJsonFile<Record<string, any>>(
    path.join(outputRoot, "migration-plan-summary.json"),
  );
  expect(summary).toMatchObject({
    mode: "run",
    jobCount: 2,
    completed: 1,
    notStarted: 1,
    resume: {
      plannedJobCount: 3,
      sourceExperimentId: firstSelection.selection.sourceExperimentId,
      sourceResultManifestSha256: firstSelection.selection.sourceResultManifestSha256,
    },
  });

  // Kette: das Fortsetzungsbundle ist Quelle der nächsten Auswahl.
  const resume2Path = path.join(origin.root, "resume2.json");
  const second = planResume({ bundleRoot: outputRoot, outputPath: resume2Path });
  expect(second.totalRuns).toBe(2);
  expect(second.selection).toEqual({
    schemaVersion: "experiment-resume-v1",
    sourceExperimentId: origin.prepared.manifest.experimentId,
    sourceResultManifestSha256: checked.manifestSha256,
    sourceRunBundleContentSha256: prepared.contentSha256,
    runs: [runKeyOf(offen!)],
  });

  // Der Runner akzeptiert die Kettenauswahl wie eine erste Auswahl.
  fs.copyFileSync(resume2Path, resumePath);
  const resume2 = await prepareExperimentRun({
    experimentRoot: path.join(origin.root, "experiment"),
    datasetRoot: path.join(origin.root, "dataset"),
    workRoot: path.join(origin.root, "work-resume2"),
    env: CLEAN_ENV,
    now: "2026-10-01T14:00:00.000Z",
    progress: () => {},
  });
  expect(resume2.resume?.runs).toBe(1);
  expect(resume2.resume?.sourceResultManifestSha256).toBe(checked.manifestSha256);
  expect(resume2.manifest.experimentId).toBe(origin.prepared.manifest.experimentId);
});

test("vollständiger Fortsetzungslauf: partielle Finalisierung entspricht der normalen", async () => {
  const root = temporary("finalize-partial-resume-voll");
  datasetBundle(path.join(root, "dataset"));
  experimentConfig(path.join(root, "experiment"), { repetitions: 3 });
  const vorab = await prepareExperimentRun({
    experimentRoot: path.join(root, "experiment"),
    datasetRoot: path.join(root, "dataset"),
    workRoot: path.join(root, "work-voll"),
    env: CLEAN_ENV,
    now: NOW,
    progress: () => {},
  });
  const { jobs } = plannedMigrationJobs(vorab.bundleRoot, "migration-plan.json");
  const resumePath = path.join(root, "experiment", "resume.json");
  writeJsonAtomic(resumePath, {
    schemaVersion: "experiment-resume-v1",
    sourceExperimentId: vorab.manifest.experimentId,
    sourceResultManifestSha256: "a".repeat(64),
    sourceRunBundleContentSha256: vorab.contentSha256,
    runs: jobs.slice(1).map(runKeyOf),
  });
  const normalRoot = path.join(root, "normal");
  const workRoot = path.join(root, "work");
  await runExperimentContainer({
    experimentRoot: path.join(root, "experiment"),
    datasetRoot: path.join(root, "dataset"),
    outputRoot: normalRoot,
    workRoot,
    env: CLEAN_ENV,
    now: NOW,
    progress: () => {},
  });
  const normal = readJsonFile<Record<string, any>>(path.join(normalRoot, "result-manifest.json"));
  const abortedRoot = path.join(root, "aborted");
  copyEntries(normalRoot, abortedRoot, {
    skip: new Set([...RESULT_CONTROL_FILE_NAMES, "bundle"]),
    directory: copyDirectory,
    label: "Ergebnis",
  });

  const report = finalizePartialResult({
    resultsRoot: abortedRoot,
    bundleRoot: path.join(workRoot, "bundle"),
    outputRoot: path.join(root, "partial"),
    resumePath,
    now: NOW,
  });

  expect(report.plannedRuns).toBe(2);
  expect(report.abortedRuns).toEqual([]);
  const partial = validateResultBundle(path.join(root, "partial")).manifest;
  expect(partial.resume).toEqual(normal.resume);
  expect(runEntries(partial.files)).toEqual(runEntries(normal.files));
  expect(partial.files.map((entry) => entry.path).sort()).toEqual(
    normal.files.map((entry: { path: string }) => entry.path).sort(),
  );
  expect(partial.runBundleContentSha256).toBe(normal.runBundleContentSha256);
  expect(partial.notEvaluableRuns).toBe(normal.notEvaluableRuns);
  expect(partial.finalization).toMatchObject({ mode: "partial", plannedRuns: 2, abortedRuns: 0 });
});

test("ohne --resume greift die Ablage von experiment:run neben dem Run-Bundle", async () => {
  const { origin, resumePath, prepared, resultsRoot, outputRoot } = await resumeChainFixture(
    "finalize-partial-kette-ablage",
  );
  expect(() =>
    finalizePartialResult({ resultsRoot, bundleRoot: prepared.bundleRoot, outputRoot }),
  ).toThrow(/--resume=/);
  expect(fs.existsSync(outputRoot)).toBe(false);

  const ablage = path.join(origin.root, "work-resume1", "experiment-context", "experiment");
  fs.mkdirSync(ablage, { recursive: true });
  fs.copyFileSync(resumePath, path.join(ablage, "resume.json"));
  const report = finalizePartialResult({
    resultsRoot,
    bundleRoot: prepared.bundleRoot,
    outputRoot,
    now: NOW,
  });
  expect(report.resumeSelectionPath).toBe(path.join(ablage, "resume.json"));
  expect(report.plannedRuns).toBe(2);
  expect(report.completedRuns).toBe(0);
  expect(validateResultBundle(outputRoot).manifest.resume?.runs).toHaveLength(2);
});

test("Fortsetzungslauf: fremde Läufe und abweichende Auswahl brechen ab", async () => {
  const fremd = await resumeChainFixture("finalize-partial-kette-fremd");
  // Der bereits fertige Ursprungslauf gehört nicht zur Auswahl.
  completeRun(fremd.resultsRoot, fremd.origin.jobs[0]!);
  expect(() =>
    finalizePartialResult({
      resultsRoot: fremd.resultsRoot,
      bundleRoot: fremd.prepared.bundleRoot,
      outputRoot: fremd.outputRoot,
      resumePath: fremd.resumePath,
    }),
  ).toThrow(/Läufe außerhalb der Fortsetzungsauswahl/);
  expect(fs.existsSync(fremd.outputRoot)).toBe(false);

  const quelle = await resumeChainFixture("finalize-partial-kette-quelle");
  const anders = path.join(quelle.origin.root, "resume-anders.json");
  writeJsonAtomic(anders, {
    ...readJsonFile<Record<string, unknown>>(quelle.resumePath),
    sourceResultManifestSha256: "9".repeat(64),
  });
  expect(() =>
    finalizePartialResult({
      resultsRoot: quelle.resultsRoot,
      bundleRoot: quelle.prepared.bundleRoot,
      outputRoot: quelle.outputRoot,
      resumePath: anders,
    }),
  ).toThrow(/sourceResultManifestSha256/);

  const teil = await resumeChainFixture("finalize-partial-kette-teil");
  const kleiner = path.join(teil.origin.root, "resume-kleiner.json");
  const selection = readJsonFile<Record<string, any>>(teil.resumePath);
  writeJsonAtomic(kleiner, { ...selection, runs: selection.runs.slice(0, 1) });
  expect(() =>
    finalizePartialResult({
      resultsRoot: teil.resultsRoot,
      bundleRoot: teil.prepared.bundleRoot,
      outputRoot: teil.outputRoot,
      resumePath: kleiner,
    }),
  ).toThrow(/jobCount 2 statt 1/);

  // Ein Vollauf mit fremder resume.json ist kein Fortsetzungslauf.
  const voll = await abortedFixture("finalize-partial-kein-resume");
  expect(() =>
    finalizePartialResult({
      resultsRoot: voll.resultsRoot,
      bundleRoot: voll.prepared.bundleRoot,
      outputRoot: voll.outputRoot,
      resumePath: teil.resumePath,
    }),
  ).toThrow(/trägt kein resume/);
});

function runKeyOf(job: MigrationJob) {
  return { taskId: job.task.taskId, replicate: job.repetition };
}
