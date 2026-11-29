import * as fs from "node:fs";
import * as path from "node:path";
import {
  RESULT_BUNDLE_SCHEMA_V3,
  RESULT_CONTROL_FILE_NAMES,
  RUN_BUNDLE_SCHEMA_V3,
  EXPERIMENT_RESUME_FILE,
  type ExperimentResultBundleManifest,
  type ExperimentResumeSelection,
  type ResultExecutionOverride,
  type ResultPartialFinalization,
  hashFile,
  inventoryFiles,
  isResultControlFile,
  isRunTerminal,
  loadExperimentResumeFile,
  parseExecutionOverride,
  readHarnessEnvironment,
  readJsonFile,
  resolveInside,
  resumeRunKey,
  resumeSelectionKeys,
  resumeSelectionSha256,
  validateMigrationRunResultFile,
  validateResultBundle,
  validateRunBundle,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { copyEntries, linkDirectory } from "./copy-tree.js";
import { EXECUTION_OVERRIDE_FILE } from "./container-contract.js";
import { copyProvenanceBundle } from "./experiment-runner.js";
import {
  abortedJobResult,
  jobRunPath,
  plannedMigrationJobs,
  type MigrationJob,
} from "./migration-task-runner.js";
import { countNotEvaluableRuns } from "./not-evaluable-runs.js";
import { assertOutputStartsClean, finalizeResult } from "./run-support.js";

export const PARTIAL_ABORT_REASON = "job-aborted";
const SUMMARY_FILE = "migration-plan-summary.json";
const PLAN_PATH = "migration-plan.json";
const SEED_PROMPT = "prompt.txt";
const CONTROL_FILES = new Set<string>(RESULT_CONTROL_FILE_NAMES);

export interface FinalizePartialOptions {
  /** Ausgabeverzeichnis des abgebrochenen Laufs; wird nur gelesen. */
  resultsRoot: string;
  /** Versiegeltes Run-Bundle desselben Laufs (`/work/bundle` bzw. `validate-experiment --work`). */
  bundleRoot: string;
  outputRoot: string;
  /** `terminal.reason` der nachgetragenen Läufe. */
  reason?: string;
  /**
   * `resume.json` eines abgebrochenen Fortsetzungslaufs. Ohne Angabe gilt bei Fortsetzungsläufen
   * die Ablage des lokalen `experiment:run` (`<bundle>/../experiment-context/experiment/`).
   */
  resumePath?: string;
  now?: string;
}

export interface FinalizePartialRun {
  taskId: string;
  replicate: number;
}

export interface FinalizePartialReport {
  experimentId: string;
  outputRoot: string;
  alreadyFinalized: boolean;
  plannedRuns: number;
  completedRuns: number;
  abortedRuns: FinalizePartialRun[];
  /** Halbfertige Laufverzeichnisse, deren Reste nicht übernommen wurden. */
  discardedRuns: Array<FinalizePartialRun & { detail: string }>;
  notEvaluableRuns: number;
  resultManifestSha256: string;
  /** Gelesene `resume.json`, falls das Teilergebnis ein Fortsetzungslauf ist. */
  resumeSelectionPath: string | null;
}

interface CompletedRun {
  job: MigrationJob;
  result: Record<string, any>;
}

interface AbortedRun {
  job: MigrationJob;
  discarded: string | null;
}

function runKey(job: MigrationJob): FinalizePartialRun {
  return { taskId: job.task.taskId, replicate: job.repetition };
}

function planMismatch(detail: string): Error {
  return new Error(`Teilergebnis passt nicht zum Run-Bundle: ${detail}`);
}

/** Alle Laufverzeichnisse `runs/<experimentId>/r<n>/<taskId>` des Teilergebnisses. */
function listRunDirectories(resultsRoot: string): string[] {
  const runsRoot = path.join(resultsRoot, "runs");
  if (!fs.existsSync(runsRoot)) return [];
  const found: string[] = [];
  const directories = (relative: string) =>
    fs
      .readdirSync(path.join(resultsRoot, ...relative.split("/")), { withFileTypes: true })
      .map((entry) => {
        const child = path.posix.join(relative, entry.name);
        if (!entry.isDirectory()) throw planMismatch(`unerwarteter Eintrag ${child}`);
        return child;
      });
  for (const experiment of directories("runs")) {
    for (const replicate of directories(experiment)) found.push(...directories(replicate));
  }
  return found.sort();
}

interface PartialResume {
  path: string;
  selection: ExperimentResumeSelection;
  plannedJobCount: number;
}

function readSummary(resultsRoot: string, matrixId: string): Record<string, any> | null {
  const summaryPath = path.join(resultsRoot, SUMMARY_FILE);
  if (!fs.existsSync(summaryPath)) return null;
  const summary = readJsonFile<Record<string, any>>(summaryPath);
  if (summary.matrixId !== matrixId) {
    throw planMismatch(`matrixId ${String(summary.matrixId)} statt ${matrixId}`);
  }
  return summary;
}

/**
 * Ein abgebrochener Fortsetzungslauf plant nur die Läufe seiner `resume.json`. Das Run-Bundle
 * trägt die Auswahl nicht (sie liegt neben `experiment.json` im Image); die Datei wird deshalb
 * gegen den Block `resume` der Zusammenfassung und gegen den Plan geprüft.
 */
function loadPartialResume(
  summary: Record<string, any> | null,
  options: FinalizePartialOptions,
  bundleRoot: string,
  experimentId: string,
  jobs: MigrationJob[],
): PartialResume | null {
  const fallback = path.join(
    path.dirname(bundleRoot),
    "experiment-context",
    "experiment",
    EXPERIMENT_RESUME_FILE,
  );
  if (!options.resumePath && !summary?.resume) return null;
  const resumePath = path.resolve(options.resumePath ?? fallback);
  if (!fs.existsSync(resumePath)) {
    throw new Error(
      `Abgebrochener Fortsetzungslauf: ${SUMMARY_FILE} trägt resume, ${resumePath} fehlt; ` +
        "die resume.json des Laufs über --resume= angeben",
    );
  }
  if (summary && !summary.resume) {
    throw planMismatch(`${SUMMARY_FILE} trägt kein resume, angegeben ist ${resumePath}`);
  }
  const selection = loadExperimentResumeFile(resumePath);
  if (selection.sourceExperimentId !== experimentId) {
    throw planMismatch(
      `resume.json gehört zu ${selection.sourceExperimentId}, Run-Bundle zu ${experimentId}`,
    );
  }
  if (summary?.resume) {
    const expected: Array<[string, unknown, unknown]> = [
      ["sourceExperimentId", summary.resume.sourceExperimentId, selection.sourceExperimentId],
      [
        "sourceResultManifestSha256",
        summary.resume.sourceResultManifestSha256,
        selection.sourceResultManifestSha256,
      ],
      ["plannedJobCount", summary.resume.plannedJobCount, jobs.length],
    ];
    const differing = expected.filter(([, actual, wanted]) => actual !== wanted);
    if (differing.length) {
      throw planMismatch(
        `${SUMMARY_FILE}.resume: ${differing
          .map(([field, actual, wanted]) => `${field}=${String(actual)} statt ${String(wanted)}`)
          .join(", ")}`,
      );
    }
  }
  const known = new Set(jobs.map((job) => resumeRunKey(job.task.taskId, job.repetition)));
  const unknown = selection.runs.filter(
    (run) => !known.has(resumeRunKey(run.taskId, run.replicate)),
  );
  if (unknown.length) {
    throw planMismatch(
      `resume.json nennt Läufe außerhalb des Plans: ${unknown
        .map((run) => resumeRunKey(run.taskId, run.replicate))
        .join(", ")}`,
    );
  }
  return { path: resumePath, selection, plannedJobCount: jobs.length };
}

function assertSummaryJobs(summary: Record<string, any> | null, jobs: MigrationJob[]): void {
  if (!summary) return;
  if (summary.jobCount !== jobs.length) {
    throw planMismatch(`jobCount ${String(summary.jobCount)} statt ${jobs.length}`);
  }
  if (Array.isArray(summary.jobs)) {
    const key = (taskId: unknown, cellId: unknown, repetition: unknown) =>
      `${String(taskId)} ${String(cellId)} ${String(repetition)}`;
    const planned = jobs.map((job) => key(job.task.taskId, job.cell.id, job.repetition)).sort();
    const listed = summary.jobs
      .map((job: Record<string, unknown>) => key(job.taskId, job.cellId, job.repetition))
      .sort();
    if (JSON.stringify(planned) !== JSON.stringify(listed)) {
      throw planMismatch(`${SUMMARY_FILE} nennt andere Jobs als der Plan`);
    }
  }
}

/** Das Seed-Prompt im Teilergebnis muss dem des Run-Bundles gleichen — sonst ist es ein anderer Lauf. */
function assertSeedPrompt(resultsRoot: string, seedRoot: string, relative: string): void {
  const source = path.join(resultsRoot, ...relative.split("/"), SEED_PROMPT);
  const seed = path.join(seedRoot, ...relative.split("/"), SEED_PROMPT);
  if (!fs.existsSync(source) || !fs.existsSync(seed)) return;
  if (hashFile(source) !== hashFile(seed)) {
    throw planMismatch(`${relative}/${SEED_PROMPT} weicht vom Seed des Run-Bundles ab`);
  }
}

function assertResultIdentity(
  result: Record<string, any>,
  job: MigrationJob,
  harnessGitSha: string,
  relative: string,
): void {
  const expected: Array<[string, unknown, unknown]> = [
    ["taskId", result.taskId, job.task.taskId],
    ["repetition", result.repetition, job.repetition],
    ["experiment.id", result.experiment?.id, job.cell.experimentId],
    ["matrix.id", result.matrix?.id, job.matrixId],
    ["matrix.cellId", result.matrix?.cellId, job.cell.id],
    ["runtime.harnessGitSha", result.runtime?.harnessGitSha, harnessGitSha],
  ];
  const differing = expected.filter(([, actual, wanted]) => actual !== wanted);
  if (differing.length) {
    throw planMismatch(
      `${relative}/run-result.json: ${differing
        .map(([field, actual, wanted]) => `${field}=${String(actual)} statt ${String(wanted)}`)
        .join(", ")}`,
    );
  }
}

/** Integrität eines finalisierten Einzellaufs; `null` bei Erfolg, sonst der Grund des Verwerfens. */
function runIntegrityFailure(resultsRoot: string, relative: string): string | null {
  try {
    const result = validateMigrationRunResultFile(resultsRoot, `${relative}/run-result.json`);
    if (!isRunTerminal(result.terminal)) return "terminal ist nicht finalisiert";
    if (!result.artifacts) return null;
    const runDir = path.join(resultsRoot, ...relative.split("/"));
    const manifestPath = resolveInside(runDir, result.artifacts.manifestPath, "Artefaktmanifest");
    const artifactRoot = path.dirname(manifestPath);
    const manifest = readJsonFile<{ files?: Array<{ path: string; sha256: string }> }>(
      manifestPath,
    );
    for (const entry of manifest.files ?? []) {
      const file = resolveInside(artifactRoot, entry.path, "Artefakt");
      if (!fs.existsSync(file)) return `Artefakt fehlt: ${entry.path}`;
      if (hashFile(file) !== entry.sha256) return `Artefakt-Hash weicht ab: ${entry.path}`;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Ein Verzeichnis nur mit dem Seed-Prompt ist nie gestartet; alles darüber hinaus sind Reste. */
function hasRemains(runDir: string): boolean {
  if (!fs.existsSync(runDir)) return false;
  return fs.readdirSync(runDir).some((name) => name !== SEED_PROMPT);
}

function consensus<T>(values: T[]): T | null {
  return values.length && values.every((value) => value === values[0]) ? values[0]! : null;
}

/** Laufzeit-Override, den `run-experiment` beim Start in den Ausgabebaum geschrieben hat. */
function readExecutionOverride(resultsRoot: string): ResultExecutionOverride | undefined {
  const file = path.join(resultsRoot, EXECUTION_OVERRIDE_FILE);
  if (!fs.existsSync(file)) return undefined;
  const { schemaVersion, ...override } = readJsonFile<Record<string, unknown>>(file);
  if (schemaVersion !== "execution-override-v1") {
    throw new Error(`${EXECUTION_OVERRIDE_FILE} benötigt schemaVersion=execution-override-v1`);
  }
  return parseExecutionOverride(override, true);
}

/**
 * Finalisiert das Ausgabeverzeichnis eines als Ganzes abgebrochenen Laufs (Kostenwächter,
 * `docker stop`, Queue-Timeout) zu einem regulären Result-Bundle v3: fertig versiegelte
 * Einzelläufe werden unverändert übernommen, jeder übrige geplante Lauf bekommt einen terminalen
 * `not-evaluable`/`retryable`-Eintrag. Bei einem Fortsetzungslauf ist die geplante Menge die
 * Auswahl aus `resume.json`, und das Manifest trägt denselben Block `resume` wie ein regulär
 * beendeter Fortsetzungslauf. Die Quelle bleibt unberührt; geschrieben wird nur in ein neues
 * Ausgabeverzeichnis.
 */
export function finalizePartialResult(options: FinalizePartialOptions): FinalizePartialReport {
  const resultsRoot = path.resolve(options.resultsRoot);
  const outputRoot = path.resolve(options.outputRoot);
  const reason = options.reason ?? PARTIAL_ABORT_REASON;
  const finalizedAt = options.now ?? new Date().toISOString();

  if (fs.existsSync(path.join(resultsRoot, "_SUCCESS"))) {
    const checked = validateResultBundle(resultsRoot);
    return {
      experimentId: checked.manifest.experimentId,
      outputRoot: resultsRoot,
      alreadyFinalized: true,
      plannedRuns: 0,
      completedRuns: 0,
      abortedRuns: [],
      discardedRuns: [],
      notEvaluableRuns: checked.manifest.notEvaluableRuns ?? 0,
      resultManifestSha256: checked.manifestSha256,
      resumeSelectionPath: null,
    };
  }
  for (const name of ["_FAILED", "result-manifest.json", "bundle"]) {
    if (fs.existsSync(path.join(resultsRoot, name))) {
      throw new Error(
        `Teilergebnis trägt bereits ${name}; ein finalisiertes Bundle läuft über ` +
          "refinalize-result bzw. resume-plan, nicht über finalize-partial",
      );
    }
  }
  if (
    outputRoot === resultsRoot ||
    outputRoot.startsWith(`${resultsRoot}${path.sep}`) ||
    resultsRoot.startsWith(`${outputRoot}${path.sep}`)
  ) {
    throw new Error("Ausgabe und Teilergebnis müssen getrennte Verzeichnisse sein");
  }

  const bundleRoot = path.resolve(options.bundleRoot);
  const run = validateRunBundle(bundleRoot);
  const runManifest = run.manifest;
  if (runManifest.schemaVersion !== RUN_BUNDLE_SCHEMA_V3) {
    throw new Error("finalize-partial benötigt ein Run-Bundle v3");
  }
  if (runManifest.operation.kind !== "migration" || runManifest.operation.mode !== "run") {
    throw new Error("finalize-partial gilt nur für Migrations-Messläufe");
  }
  if (runManifest.operation.planPath !== PLAN_PATH) {
    throw new Error(`Run-Bundle erwartet ${PLAN_PATH}, nennt ${runManifest.operation.planPath}`);
  }
  const planned = plannedMigrationJobs(bundleRoot, PLAN_PATH);
  const sourceSummary = readSummary(resultsRoot, planned.loaded.plan.matrixId);
  const resume = loadPartialResume(
    sourceSummary,
    options,
    bundleRoot,
    runManifest.experimentId,
    planned.jobs,
  );
  // Wie im Runner: die Auswahl filtert den Plan, die Reihenfolge der übrigen Jobs bleibt.
  const keys = resume ? resumeSelectionKeys(resume.selection) : null;
  const jobs = keys
    ? planned.jobs.filter((job) => keys.has(resumeRunKey(job.task.taskId, job.repetition)))
    : planned.jobs;
  assertSummaryJobs(sourceSummary, jobs);

  const byPath = new Map(jobs.map((job) => [jobRunPath(job), job]));
  const foreign = listRunDirectories(resultsRoot).filter((relative) => !byPath.has(relative));
  if (foreign.length) {
    throw planMismatch(
      `Läufe außerhalb ${resume ? "der Fortsetzungsauswahl" : "des Plans"}: ${foreign.join(", ")}`,
    );
  }
  const seedRoot = path.join(bundleRoot, runManifest.seedPath ?? "seed");

  const completed: CompletedRun[] = [];
  const aborted: AbortedRun[] = [];
  for (const job of jobs) {
    const relative = jobRunPath(job);
    const runDir = path.join(resultsRoot, ...relative.split("/"));
    if (!fs.existsSync(path.join(runDir, "run-result.json"))) {
      // Erst die Finalisierung überschreibt das Seed-Prompt; offene Läufe tragen es noch.
      assertSeedPrompt(resultsRoot, seedRoot, relative);
      aborted.push({ job, discarded: hasRemains(runDir) ? "ohne run-result.json" : null });
      continue;
    }
    const failure = runIntegrityFailure(resultsRoot, relative);
    if (failure) {
      aborted.push({ job, discarded: failure });
      continue;
    }
    const result = readJsonFile<Record<string, any>>(path.join(runDir, "run-result.json"));
    assertResultIdentity(result, job, runManifest.harnessGitSha, relative);
    completed.push({ job, result });
  }

  const starts = completed.map((entry) => String(entry.result.runtime.startedAt)).sort();
  const finishes = completed.map((entry) => String(entry.result.runtime.finishedAt)).sort();
  const startedAt = starts[0] ?? finalizedAt;
  const finishedAt = finishes[finishes.length - 1] ?? finalizedAt;
  const harness = {
    gitSha: runManifest.harnessGitSha,
    sourceSha256: consensus(
      completed.map((entry) => entry.result.runtime.harnessSourceSha256 ?? null),
    ),
    dirty: consensus(completed.map((entry) => entry.result.runtime.harnessDirty ?? null)),
  };

  assertOutputStartsClean(outputRoot);
  copyEntries(resultsRoot, outputRoot, {
    skip: new Set([...CONTROL_FILES, "runs", SUMMARY_FILE]),
    directory: linkDirectory,
    label: "Teilergebnis-Eintrag",
  });
  for (const { job } of completed) {
    const relative = jobRunPath(job);
    const target = path.join(outputRoot, ...relative.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    linkDirectory(path.join(resultsRoot, ...relative.split("/")), target);
  }
  for (const { job } of aborted) {
    const relative = jobRunPath(job);
    const target = path.join(outputRoot, ...relative.split("/"));
    fs.mkdirSync(target, { recursive: true });
    const seedPrompt = path.join(seedRoot, ...relative.split("/"), SEED_PROMPT);
    if (fs.existsSync(seedPrompt)) fs.copyFileSync(seedPrompt, path.join(target, SEED_PROMPT));
    writeJsonAtomic(
      path.join(target, "run-result.json"),
      abortedJobResult(job, {
        reason,
        detail:
          "Gesamtlauf abgebrochen, bevor dieser Lauf finalisiert war; partiell finalisiert " +
          `am ${finalizedAt}`,
        startedAt,
        finishedAt,
        harness,
      }),
    );
  }

  const failedCompleted = completed.filter(
    (entry) => entry.result.terminal.outcome === "not-evaluable",
  ).length;
  if (sourceSummary?.mode === "run" && aborted.length === 0) {
    fs.copyFileSync(path.join(resultsRoot, SUMMARY_FILE), path.join(outputRoot, SUMMARY_FILE));
  } else {
    writeJsonAtomic(path.join(outputRoot, SUMMARY_FILE), {
      schemaVersion: "migration-plan-summary-v1",
      matrixId: planned.loaded.plan.matrixId,
      datasetId: planned.datasetId,
      corpusSha256: planned.corpusSha256,
      mode: "run",
      taskCount: planned.loaded.tasks.length,
      cellCount: planned.loaded.plan.cells.length,
      jobCount: jobs.length,
      ...(resume
        ? {
            resume: {
              plannedJobCount: resume.plannedJobCount,
              sourceExperimentId: resume.selection.sourceExperimentId,
              sourceResultManifestSha256: resume.selection.sourceResultManifestSha256,
            },
          }
        : {}),
      completed: completed.length,
      failed: failedCompleted,
      notStarted: aborted.length,
      stoppedEarly: aborted.length > 0,
    });
  }

  const bundlePlanSha256 = copyProvenanceBundle(bundleRoot, outputRoot);
  const finalization: ResultPartialFinalization = {
    mode: "partial",
    finalizedAt,
    reason,
    plannedRuns: jobs.length,
    completedRuns: completed.length,
    abortedRuns: aborted.length,
    discardedRuns: aborted.filter((entry) => entry.discarded !== null).length,
  };
  const notEvaluableRuns = countNotEvaluableRuns(outputRoot);
  const executionOverride = readExecutionOverride(resultsRoot);
  const result: ExperimentResultBundleManifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA_V3,
    experimentId: runManifest.experimentId,
    runBundleManifestSha256: run.manifestSha256,
    runBundleContentSha256: run.contentSha256,
    operation: runManifest.operation,
    execution: runManifest.execution,
    configuration: runManifest.configuration,
    status: "success",
    exitCode: 0,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: runManifest.harnessGitSha,
      sourceSha256: harness.sourceSha256,
      sourceDirty: harness.dirty,
      containerized: fs.existsSync("/.dockerenv"),
    },
    datasetId: runManifest.datasetId,
    datasetBundleSha256: runManifest.datasetBundleSha256,
    experimentConfigSha256: runManifest.experimentConfigSha256,
    promptSha256: runManifest.promptSha256,
    bundlePlanSha256,
    imageDigest: readHarnessEnvironment(process.env).imageDigest,
    notEvaluableRuns,
    ...(resume
      ? {
          resume: {
            sourceExperimentId: resume.selection.sourceExperimentId,
            sourceResultManifestSha256: resume.selection.sourceResultManifestSha256,
            sourceRunBundleContentSha256: resume.selection.sourceRunBundleContentSha256,
            selectionSha256: resumeSelectionSha256(resume.selection),
            runs: resume.selection.runs,
          },
        }
      : {}),
    ...(executionOverride ? { executionOverride } : {}),
    finalization,
    files: inventoryFiles(outputRoot, isResultControlFile),
  };
  finalizeResult(outputRoot, result);
  const checked = validateResultBundle(outputRoot);
  return {
    experimentId: runManifest.experimentId,
    outputRoot,
    alreadyFinalized: false,
    plannedRuns: jobs.length,
    completedRuns: completed.length,
    abortedRuns: aborted.map((entry) => runKey(entry.job)),
    discardedRuns: aborted
      .filter((entry) => entry.discarded !== null)
      .map((entry) => ({ ...runKey(entry.job), detail: entry.discarded! })),
    notEvaluableRuns,
    resultManifestSha256: checked.manifestSha256,
    resumeSelectionPath: resume?.path ?? null,
  };
}
