/** Konfigurationsgetriebener, resumierbarer Runner für faktorielle Experimentmatrizen. */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assertProviderEnvironment,
  canonicalProviderBaseUrl,
} from "../../experiment-core/src/llm.js";
import { createLinePrefixer, runChildProcess } from "../../experiment-core/src/child-process.js";
import {
  hashFile,
  readJsonFileIfExists as readJson,
  writeJsonAtomic,
} from "../../experiment-core/src/fs.js";
import { assertFrozenInputs, freezeInputFiles } from "../../experiment-core/src/input-freeze.js";
import { formatInfrastructureAbort } from "../../experiment-core/src/infrastructure.js";
import {
  provenancePath,
  researchCandidatesRoot,
  resolveResearchDataPath,
  resultOutboxRoot,
  versionWorkRoot,
} from "../../experiment-core/src/data-paths.js";
import { flag, hasFlag, repoSlug } from "./config.js";
import { loadContextArtifact, type LoadedContext } from "./context-artifact.js";
import { assertFrozenCorpusTasks } from "./corpus-freeze.js";
import { readRunResults } from "./run-artifacts.js";
import {
  assertReplanCellContinuity,
  buildMatrixJobs,
  buildMatrixSummary,
  executionWalltimeMs,
  matrixSummaryMarkdown,
  matrixTaskKey,
  isCompleteMatrixResult,
  unresolvedExecutionInfrastructureFailures,
  type MatrixCell,
  type MatrixJob,
  type MatrixTask,
} from "./matrix.js";
import {
  appendCapturedOutput,
  writeMatrixInfrastructureFailure,
  type CapturedOutput,
  type MatrixChildExecution,
} from "./matrix-infrastructure.js";
import { resolveMatrixSpec } from "./matrix-spec.js";
import { druckePreflight, sammlePreflightBefunde } from "./preflight-report.js";
import { matrixManifestConfiguration } from "./matrix-manifest.js";
import { resolveGitProvenance } from "./provenance.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";
import { ensureExperimentWorktreesParallel } from "./experiment-worktrees.js";
import {
  assertExperimentPreflightReceipt,
  writeExperimentPreflightReceipt,
} from "./experiment-preflight.js";
import { pruneExperimentWorkspaces } from "./experiment-workspace.js";
import { experimentConcurrencyResourceKey } from "./experiment-resource.js";
import {
  assertFrozenExperimentSizePlan,
  freezeExperimentSizeGateProvenance,
  resolveExperimentTaskSelection,
} from "./experiment-size-gate.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "..", "..");
const RUNS_ROOT = path.join(resultOutboxRoot(), "runs");

interface Corpus {
  schemaVersion: string;
  aggregateSha256: string;
  symbols: MatrixTask[];
}

const USAGE = `Usage: npm run run:matrix -- --spec=<matrix-spec.json> [--dry-run] [--replan]
       [--preflight-bericht]

Die version-experiment-matrix-spec-v1 definiert Korpus, Ausführung, Basisparameter und entweder
Parameterachsen (kartesisches Produkt) oder eine explizite Zellenliste. Der Dry-Run verlangt einen
sauberen Arbeitsbaum, friert Eingabehashes ein und führt keine API-Aufrufe aus.
--replan revidiert einen noch nicht ausgeführten Plan im Dry-Run und protokolliert die Vorgängerversion.
Der echte Lauf verlangt die zuvor geprüften externen Planartefakte, erneut einen sauberen Arbeitsbaum und die
für alle enthaltenen Provider nötigen Zugangsdaten.`;

function appendEvent(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function readExecutionEvents(file: string): any[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resolveRepoPath(raw: string, label: string): string {
  const absolute = resolveResearchDataPath(REPO_ROOT, raw);
  const allowedRoots = [REPO_ROOT, researchCandidatesRoot(), versionWorkRoot()];
  const allowed = allowedRoots.some(
    (root) => absolute === root || absolute.startsWith(root + path.sep),
  );
  if (!allowed)
    throw new Error(
      `${label} muss im Repository oder unter den externen Forschungsdaten liegen: ${raw}`,
    );
  return absolute;
}

function contextDirectories(cells: MatrixCell[]): string[] {
  return [
    ...new Set(
      cells
        .map((cell) => cell.parameters.context?.id)
        .filter((id): id is string => Boolean(id))
        .map((id) => path.join(PKG_ROOT, "contexts", id)),
    ),
  ];
}

function inputFiles(corpusPath: string, specPath: string, cells: MatrixCell[]): string[] {
  const roots = [
    path.join(PKG_ROOT, "src"),
    path.join(REPO_ROOT, "pipelines", "harness", "shared"),
    path.join(REPO_ROOT, "pipelines", "extractor", "src"),
    ...contextDirectories(cells),
  ];
  const files = [
    corpusPath,
    specPath,
    path.join(PKG_ROOT, "config.json"),
    path.join(PKG_ROOT, "package.json"),
    path.join(PKG_ROOT, "package-lock.json"),
    path.join(PKG_ROOT, "tsconfig.json"),
    path.join(PKG_ROOT, "vitest.config.ts"),
    path.join(REPO_ROOT, "pipelines", "extractor", "package.json"),
    path.join(REPO_ROOT, "pipelines", "extractor", "package-lock.json"),
    path.join(REPO_ROOT, "pipelines", "extractor", "tsconfig.json"),
    path.join(REPO_ROOT, "pipelines", "harness", "package.json"),
    path.join(REPO_ROOT, "pipelines", "harness", "package-lock.json"),
    path.join(REPO_ROOT, "pipelines", "harness", "tsconfig.json"),
    path.join(REPO_ROOT, "pipelines", "harness", "vitest.config.ts"),
  ];
  const walk = (directory: string): void => {
    if (!fs.existsSync(directory)) throw new Error(`Eingabeverzeichnis fehlt: ${directory}`);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && /\.(ts|json|md)$/.test(entry.name)) files.push(absolute);
    }
  };
  for (const root of roots) walk(root);
  return [...new Set(files)].sort();
}

function observeCurrentGitSha(): string {
  return resolveGitProvenance(REPO_ROOT).sha;
}

function assertRehydratedGitInputs(task: MatrixTask, beforeDir: string, afterDir: string): void {
  const frozen = task as MatrixTask & {
    before?: { sha?: string };
    after?: { sha?: string };
  };
  if (!frozen.before?.sha || !frozen.after?.sha) {
    throw new Error(`Rehydrationsnachweis fehlt: ${matrixTaskKey(task)}`);
  }
  const head = (directory: string): string =>
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();
  if (head(beforeDir) !== frozen.before.sha || head(afterDir) !== frozen.after.sha) {
    throw new Error(`Rehydrierte Git-Stände weichen vom Korpus ab: ${matrixTaskKey(task)}`);
  }
  for (const directory of [beforeDir, afterDir]) {
    try {
      execFileSync("git", ["diff", "--quiet", "HEAD", "--"], {
        cwd: directory,
        stdio: "ignore",
      });
    } catch {
      throw new Error(
        `Rehydrierter Git-Arbeitsbaum enthält getrackte Änderungen: ${matrixTaskKey(task)}`,
      );
    }
  }
}

function assertPrequalified(tasks: MatrixTask[], workRoot: string): void {
  assertFrozenCorpusTasks(tasks, workRoot, {
    taskLabel: matrixTaskKey,
    invalidHeadline: "Nicht lauffähige Tasks:",
    resolveArtifactPath: (relative) => resolveRepoPath(relative, "Eligibility-Artefakt"),
    assertRehydrated: (task, paths) =>
      assertRehydratedGitInputs(task, paths.beforeDir, paths.afterDir),
    requireCompatibleInputs: true,
  });
}

function loadCellContexts(cells: MatrixCell[]): Map<string, LoadedContext | null> {
  return new Map(
    cells.map((cell) => {
      const context = cell.parameters.context;
      return [
        cell.id,
        context ? loadContextArtifact(context.id, context.placement, PKG_ROOT) : null,
      ];
    }),
  );
}

function assertChildManifests(
  cells: MatrixCell[],
  contexts: Map<string, LoadedContext | null>,
  matrixId: string,
  corpusSha256: string,
  concurrency: number,
  replicate: number,
): void {
  for (const cell of cells) {
    const manifestPath = path.join(RUNS_ROOT, cell.experimentId, "experiment.json");
    const manifest = readJson<any>(manifestPath);
    if (manifest?.schemaVersion !== "experiment-v2")
      throw new Error(`Kindmanifest fehlt oder besitzt nicht experiment-v2: ${manifestPath}`);
    if (
      manifest.id !== cell.experimentId ||
      manifest.title !== cell.title ||
      manifest.description !== cell.description ||
      JSON.stringify(manifest.tags) !== JSON.stringify(cell.tags)
    )
      throw new Error(
        `Metadaten des Kindmanifests weichen von der Matrix-Spec ab: ${manifestPath}`,
      );
    const expected = matrixManifestConfiguration(
      cell,
      contexts.get(cell.id) ?? null,
      matrixId,
      corpusSha256,
      concurrency,
      replicate,
    );
    for (const [key, value] of Object.entries(expected)) {
      const configured =
        key === "providerBaseUrl" && manifest.configuration?.[key] === undefined
          ? canonicalProviderBaseUrl(cell.parameters.provider)
          : manifest.configuration?.[key];
      if (JSON.stringify(configured) !== JSON.stringify(value))
        throw new Error(`Kindmanifest ${cell.id} weicht bei configuration.${key} ab`);
    }
  }
}

function matrixResultPaths(tasks: MatrixTask[], workRoot: string, matrixId: string): string[] {
  const byRepo = readRunResults(
    workRoot,
    tasks.map((task) => task.repo),
  );
  return [...byRepo.values()]
    .flat()
    .filter((entry) => entry.result?.matrix?.id === matrixId)
    .map((entry) => entry.path);
}

function assertChildManifestsForReplan(cells: MatrixCell[]): void {
  for (const cell of cells) {
    const manifestPath = path.join(RUNS_ROOT, cell.experimentId, "experiment.json");
    const manifest = readJson<any>(manifestPath);
    if (manifest && manifest.schemaVersion !== "experiment-v2") {
      throw new Error(`Kindmanifest besitzt nicht experiment-v2: ${manifestPath}`);
    }
  }
}

function updateChildManifestForReplan(options: {
  cell: MatrixCell;
  context: LoadedContext | null;
  matrixId: string;
  corpusSha256: string;
  concurrency: number;
  replicate: number;
  plannedFromGitSha: string;
  revision: number;
  replannedAt: string;
}): void {
  const manifestPath = path.join(RUNS_ROOT, options.cell.experimentId, "experiment.json");
  const manifest = readJson<any>(manifestPath);
  if (!manifest) return;
  if (manifest.schemaVersion !== "experiment-v2")
    throw new Error(`Kindmanifest besitzt nicht experiment-v2: ${manifestPath}`);
  writeJsonAtomic(manifestPath, {
    ...manifest,
    title: options.cell.title,
    description: options.cell.description,
    tags: options.cell.tags,
    configuration: {
      ...manifest.configuration,
      ...matrixManifestConfiguration(
        options.cell,
        options.context,
        options.matrixId,
        options.corpusSha256,
        options.concurrency,
        options.replicate,
      ),
      harnessGitSha: options.plannedFromGitSha,
      harnessDirty: false,
    },
    planning: {
      matrixId: options.matrixId,
      plannedFromGitSha: options.plannedFromGitSha,
      revision: options.revision,
      replannedAt: options.replannedAt,
    },
  });
}

async function runChild(
  job: MatrixJob,
  index: number,
  total: number,
  args: string[],
  signal: AbortSignal,
): Promise<MatrixChildExecution> {
  const prefix = `[matrix ${index + 1}/${total} ${job.cell.label} ${job.task.repo} ${job.task.symbolId}] `;
  const stdout = createLinePrefixer(prefix, process.stdout);
  const stderr = createLinePrefixer(prefix, process.stderr);
  let stdoutCapture: CapturedOutput = { text: "", truncated: false };
  let stderrCapture: CapturedOutput = { text: "", truncated: false };
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const result = await runChildProcess({
    command: "npx",
    args: [
      "tsx",
      path.join(HERE, "run.ts"),
      job.task.repo,
      ...args,
      `--feature-sha256=${job.task.featureSha256}`,
      ...(job.task.synthesis
        ? [
            `--synthesis-artifact=${job.task.synthesis.artifactPath}`,
            `--synthesis-sha256=${job.task.synthesis.artifactSha256}`,
          ]
        : []),
    ],
    cwd: PKG_ROOT,
    env: { ...process.env, CI: "true" },
    signal,
    onStdout: (chunk) => {
      stdoutCapture = appendCapturedOutput(stdoutCapture, chunk);
      stdout.write(chunk);
    },
    onStderr: (chunk) => {
      stderrCapture = appendCapturedOutput(stderrCapture, chunk);
      stderr.write(chunk);
    },
  });
  stdout.end();
  stderr.end();
  if (result.spawnError) process.stderr.write(`${prefix}${result.spawnError}\n`);
  return {
    code: result.spawnError ? 1 : result.code,
    signal: result.signal,
    spawnError: result.spawnError,
    aborted: result.aborted,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    stdout: stdoutCapture,
    stderr: stderrCapture,
  };
}

function resourceKey(job: MatrixJob, workRoot: string): string {
  return experimentConcurrencyResourceKey({
    workRoot,
    repo: job.task.repo,
    symbolId: job.task.symbolId,
  });
}

function collectResults(
  tasks: MatrixTask[],
  workRoot: string,
  matrixId: string,
  cells: MatrixCell[],
  replicate: number,
  corpusSha256: string,
  plannedFromGitSha: string,
): any[] {
  const latest = new Map<string, any>();
  const byRepo = readRunResults(
    workRoot,
    tasks.map((task) => task.repo),
  );
  for (const task of tasks) {
    for (const { result } of byRepo.get(task.repo) ?? []) {
      const cell = cells.find((candidate) => candidate.id === result?.matrix?.cellId);
      if (
        !cell ||
        !isCompleteMatrixResult(result, {
          matrixId,
          cell,
          task,
          replicate,
          corpusSha256,
          plannedFromGitSha,
        })
      )
        continue;
      const key = `${matrixTaskKey(task)}\0${cell.id}`;
      if (
        !latest.has(key) ||
        String(latest.get(key)?.runtime?.finishedAt) < String(result?.runtime?.finishedAt)
      )
        latest.set(key, result);
    }
  }
  return [...latest.values()];
}

function writeSummary(matrixDir: string, summary: any): void {
  writeJsonAtomic(path.join(matrixDir, "summary.json"), summary);
  fs.writeFileSync(path.join(matrixDir, "summary.md"), matrixSummaryMarkdown(summary));
}

function cellArguments(cell: MatrixCell): string[] {
  const parameters = cell.parameters;
  return [
    `--provider=${parameters.provider}`,
    `--model=${parameters.model}`,
    `--temp=${parameters.temperature}`,
    `--maxout=${parameters.maxOutputTokens}`,
    `--thinking=${parameters.thinking}`,
    `--reasoning-effort=${parameters.reasoningEffort}`,
    `--budget-n=${parameters.budgetN}`,
    `--budget-m=${parameters.budgetM}`,
    `--timeout=${parameters.requestTimeoutMs}`,
    `--llm-max-attempts=${parameters.llmMaxAttempts}`,
    `--llm-backoff-base-ms=${parameters.llmBackoffBaseMs}`,
    `--matrix-cell-config-sha256=${cell.configSha256}`,
    ...(parameters.context
      ? [
          `--context=${parameters.context.id}`,
          `--context-placement=${parameters.context.placement}`,
        ]
      : []),
  ];
}

async function main(): Promise<void> {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(USAGE);
    return;
  }
  const specFlag = flag("spec");
  if (!specFlag) throw new Error("--spec ist Pflicht");
  const dryRun = hasFlag("dry-run");
  const replan = hasFlag("replan");
  if (replan && !dryRun)
    throw new Error("--replan ist ausschließlich zusammen mit --dry-run zulässig");

  const specPath = path.resolve(process.cwd(), specFlag);
  const spec = resolveMatrixSpec(readJson(specPath));
  const matrixId = spec.matrixId;
  const { concurrency, replicate, seed } = spec.execution;
  const cells = spec.cells;
  const corpusPath = resolveRepoPath(spec.corpusPath, "corpusPath");
  const workRoot = resolveRepoPath(spec.workRoot, "workRoot");
  const corpus = readJson(corpusPath) as Corpus | null;
  if (
    druckePreflight(
      sammlePreflightBefunde({
        corpusPath,
        providers: dryRun ? null : cells.map((cell) => cell.parameters.provider),
      }),
      { bericht: hasFlag("preflight-bericht") },
    )
  ) {
    process.exit(1);
  }
  const currentGitSha = observeCurrentGitSha();
  if (
    corpus?.schemaVersion !== "version-corpus-v4" ||
    !Array.isArray(corpus.symbols) ||
    !corpus.symbols.length
  )
    throw new Error(`Ungültiger version-corpus-v4-Korpus: ${corpusPath}`);
  const matrixDir = path.join(RUNS_ROOT, matrixId);
  const planPath = path.join(matrixDir, "matrix-plan.json");
  const executionPath = path.join(matrixDir, "execution.jsonl");
  const existingPlan = readJson<any>(planPath);
  if (existingPlan) {
    assertFrozenExperimentSizePlan(existingPlan, {
      expectedSourceTaskCount: corpus.symbols.length,
      expectedPlanKind: "matrix",
    });
  }
  const taskSelection = resolveExperimentTaskSelection(
    corpus.symbols,
    existingPlan && !replan ? existingPlan.tasks : null,
  );
  const experimentTasks = taskSelection.tasks;
  if (experimentTasks.length === 0) {
    throw new Error("Das Experiment-Größengate hat alle Korpus-Tasks ausgeschlossen");
  }
  if (existingPlan && !existingPlan.preflight && !replan) {
    throw new Error(
      "Vorhandener Matrixplan besitzt keinen zentralen Preflight-Receipt; neue Matrix-ID verwenden",
    );
  }
  if (replan && !existingPlan)
    throw new Error("--replan verlangt einen bereits vorhandenen Matrixplan");
  if (dryRun && existingPlan && !replan)
    throw new Error("Matrixplan existiert bereits; --replan oder eine neue Matrix-ID verwenden");
  if (!dryRun && !existingPlan)
    throw new Error(
      "matrix-plan.json fehlt; zuerst nativen --dry-run ausführen und Planartefakte prüfen",
    );
  if (replan) {
    if (typeof existingPlan.workRoot !== "string") {
      throw new Error("Vorhandener Matrixplan besitzt kein gültiges workRoot");
    }
    assertReplanCellContinuity(existingPlan.cells, cells);
    assertChildManifestsForReplan(cells);
    const priorResults = matrixResultPaths(existingPlan.tasks, existingPlan.workRoot, matrixId);
    if (priorResults.length)
      throw new Error(
        `Ausgeführte Matrix darf nicht revidiert werden; ${priorResults.length} Resultate vorhanden`,
      );
  }
  const contexts = loadCellContexts(cells);

  const prunedWorkspaces = pruneExperimentWorkspaces(workRoot);
  if (prunedWorkspaces.removed) {
    console.error(
      `[preflight] ${prunedWorkspaces.removed} abgelaufene Worker-Arbeitsbereiche entfernt`,
    );
  }
  await ensureExperimentWorktreesParallel(
    experimentTasks.map((task) => ({
      repo: task.repo,
      beforeSha: task.before?.sha,
      afterSha: task.after?.sha,
    })),
    { workRoot, dataRoot: path.dirname(corpusPath), concurrency },
  );
  assertPrequalified(experimentTasks, workRoot);

  const plannedFromGitSha = dryRun ? currentGitSha : existingPlan.plannedFromGitSha;
  const preflightPath = path.join(matrixDir, "preflight-receipt.json");
  const preflight =
    existingPlan?.preflight && !replan
      ? (() => {
          assertExperimentPreflightReceipt({
            file: existingPlan.preflight.path,
            workRoot,
            expectedSha256: existingPlan.preflight.sha256,
            corpusSha256: corpus.aggregateSha256,
            harnessGitSha: plannedFromGitSha,
          });
          return existingPlan.preflight;
        })()
      : writeExperimentPreflightReceipt({
          file: preflightPath,
          corpusSha256: corpus.aggregateSha256,
          harnessGitSha: plannedFromGitSha,
          workRoot,
          tasks: experimentTasks,
        });
  const frozenInputs = dryRun
    ? freezeInputFiles(REPO_ROOT, inputFiles(corpusPath, specPath, cells))
    : existingPlan.inputs;
  if (!dryRun) {
    assertFrozenInputs(REPO_ROOT, frozenInputs);
    assertProviderEnvironment(cells.map((cell) => cell.parameters.provider));
  }
  const taskPlan = experimentTasks.map((task) => ({
    repo: task.repo,
    symbolId: task.symbolId,
    languageClass: task.languageClass ?? null,
    eligibility: task.eligibility,
    synthesis: task.synthesis ?? null,
  }));
  const experimentSizeGate = taskSelection.gate
    ? freezeExperimentSizeGateProvenance(taskSelection.gate)
    : (existingPlan?.experimentSizeGate ?? null);
  const planCore = {
    matrixId,
    specPath: path.relative(REPO_ROOT, specPath),
    specSha256: hashFile(specPath),
    corpusPath,
    corpusAggregateSha256: corpus.aggregateSha256,
    workRoot,
    execution: spec.execution,
    metadata: spec.metadata,
    design: spec.design,
    cells,
    sourceTaskCount: corpus.symbols.length,
    taskCount: taskPlan.length,
    taskCellCount: taskPlan.length * cells.length,
    experimentSizeGate,
    tasks: taskPlan,
  };
  if (
    existingPlan &&
    !replan &&
    (!["version-experiment-matrix-plan-v1", "version-experiment-matrix-plan-v2"].includes(
      existingPlan.schemaVersion,
    ) ||
      existingPlan.specSha256 !== planCore.specSha256 ||
      existingPlan.corpusAggregateSha256 !== planCore.corpusAggregateSha256 ||
      JSON.stringify(existingPlan.execution) !== JSON.stringify(planCore.execution) ||
      JSON.stringify(existingPlan.cells) !== JSON.stringify(planCore.cells) ||
      (existingPlan.schemaVersion === "version-experiment-matrix-plan-v2" &&
        JSON.stringify(existingPlan.experimentSizeGate) !==
          JSON.stringify(planCore.experimentSizeGate)) ||
      JSON.stringify(existingPlan.tasks) !== JSON.stringify(planCore.tasks))
  )
    throw new Error("Matrix-Spec, Korpus oder Zellauflösung weichen vom eingefrorenen Plan ab");
  if (existingPlan && replan && existingPlan.matrixId !== matrixId)
    throw new Error("Vorhandener Matrixplan gehört zu einer anderen Matrix-ID");

  const planningRevision = replan
    ? (existingPlan.revision ?? 1) + 1
    : (existingPlan?.revision ?? 1);
  const plannedAt = new Date().toISOString();
  const freshPlan = {
    schemaVersion: "version-experiment-matrix-plan-v2",
    createdAt: plannedAt,
    revision: planningRevision,
    plannedFromGitSha,
    preflight,
    ...planCore,
    inputs: frozenInputs,
  };
  const plan =
    !existingPlan || replan
      ? {
          ...freshPlan,
          ...(replan
            ? {
                supersedes: {
                  schemaVersion: existingPlan.schemaVersion,
                  revision: existingPlan.revision ?? 1,
                  plannedFromGitSha: existingPlan.plannedFromGitSha,
                  createdAt: existingPlan.createdAt,
                },
              }
            : {}),
        }
      : existingPlan;
  if (replan) {
    for (const cell of cells)
      updateChildManifestForReplan({
        cell,
        context: contexts.get(cell.id) ?? null,
        matrixId,
        corpusSha256: corpus.aggregateSha256,
        concurrency,
        replicate,
        plannedFromGitSha,
        revision: planningRevision,
        replannedAt: plannedAt,
      });
  }

  const childPlanUsesSizeGate = plan.schemaVersion === "version-experiment-matrix-plan-v2";
  for (const cell of cells) {
    const childPlanPath = path.join(RUNS_ROOT, cell.experimentId, "batch-plan.json");
    const childPlan = {
      schemaVersion: childPlanUsesSizeGate
        ? "version-run-batch-plan-v2"
        : "version-run-batch-plan-v1",
      experimentId: cell.experimentId,
      matrixId,
      cellId: cell.id,
      cellConfigSha256: cell.configSha256,
      createdAt: plannedAt,
      planningRevision,
      plannedFromGitSha,
      preflight,
      corpusPath: provenancePath(REPO_ROOT, corpusPath),
      corpusAggregateSha256: corpus.aggregateSha256,
      concurrency,
      replicate,
      seed,
      taskCount: taskPlan.length,
      ...(childPlanUsesSizeGate
        ? {
            sourceTaskCount: corpus.symbols.length,
            experimentSizeGate: plan.experimentSizeGate,
          }
        : {}),
      factors: cell.factors,
      configuration: matrixManifestConfiguration(
        cell,
        contexts.get(cell.id) ?? null,
        matrixId,
        corpus.aggregateSha256,
        concurrency,
        replicate,
      ),
      tasks: taskPlan,
    };
    if (dryRun) writeJsonAtomic(childPlanPath, childPlan);
    else {
      const existingChildPlan = readJson<any>(childPlanPath);
      const expectedChildPlan = existingChildPlan
        ? { ...childPlan, createdAt: existingChildPlan.createdAt }
        : childPlan;
      if (
        !existingChildPlan ||
        JSON.stringify(existingChildPlan) !== JSON.stringify(expectedChildPlan)
      )
        throw new Error(`Kindplan fehlt oder weicht ab: ${childPlanPath}`);
    }
  }
  if (replan) {
    appendEvent(executionPath, {
      schemaVersion: "version-experiment-matrix-execution-event-v1",
      event: "replan",
      at: plannedAt,
      previousRevision: existingPlan.revision ?? 1,
      previousPlannedFromGitSha: existingPlan.plannedFromGitSha,
      revision: planningRevision,
      plannedFromGitSha,
      preflight,
      specSha256: planCore.specSha256,
    });
  }
  if (!existingPlan || replan) writeJsonAtomic(planPath, plan);

  const existingResults = collectResults(
    experimentTasks,
    workRoot,
    matrixId,
    cells,
    replicate,
    corpus.aggregateSha256,
    plannedFromGitSha,
  );
  const completeKeys = new Set(
    existingResults.map((result) => `${result.repo}\0${result.symbol.id}\0${result.matrix.cellId}`),
  );
  const pendingJobs = buildMatrixJobs(experimentTasks, cells, seed).filter(
    (job) => !completeKeys.has(`${matrixTaskKey(job.task)}\0${job.cell.id}`),
  );
  // Alle Tasks sind zentral vorqualifiziert. Im Dry-Run muss nur ein repräsentativer Prompt je
  // Zelle den Kindmanifest-/Konfigurationspfad durchlaufen; der Plan friert trotzdem alle Tasks ein.
  const jobs = dryRun
    ? cells.flatMap((cell) => {
        const representative = pendingJobs.find((job) => job.cell.id === cell.id);
        return representative ? [representative] : [];
      })
    : pendingJobs;
  const startedAt = new Date().toISOString();
  appendEvent(executionPath, {
    schemaVersion: "version-experiment-matrix-execution-event-v1",
    event: "start",
    at: startedAt,
    mode: dryRun ? "dry-run" : "run",
    executionGitSha: currentGitSha,
    specSha256: planCore.specSha256,
    openJobs: jobs.length,
  });
  console.error(
    `[run-matrix] ${dryRun ? "DRY-RUN" : "START"}: ${cells.length} Zellen, ${jobs.length} Jobs offen, ${existingResults.length} abgeschlossen, concurrency=${concurrency}`,
  );

  const common = [
    `--replicate=${replicate}`,
    `--concurrency=${concurrency}`,
    `--corpus-sha256=${corpus.aggregateSha256}`,
    `--matrix-id=${matrixId}`,
    `--planned-from-git-sha=${plannedFromGitSha}`,
    `--execution-git-sha=${currentGitSha}`,
    `--preflight-receipt=${plan.preflight.path}`,
    `--preflight-receipt-sha256=${plan.preflight.sha256}`,
    `--work=${workRoot}`,
  ];
  const pool = await runWorkerPool({
    jobs,
    concurrency,
    execute: async (job, index, signal, workerIndex) => {
      const args = [
        `--symbol=${job.task.symbolId}`,
        `--eligibility-artifact=${job.task.eligibility!.artifactPath}`,
        `--eligibility-sha256=${job.task.eligibility!.artifactSha256}`,
        `--experiment=${job.cell.experimentId}`,
        `--cell-id=${job.cell.id}`,
        `--workspace-slot=${workerIndex}`,
        ...cellArguments(job.cell),
        ...(dryRun
          ? [
              "--dry-run",
              `--title=${job.cell.title}`,
              `--description=${job.cell.description}`,
              `--tags=${job.cell.tags.join(",")}`,
            ]
          : []),
        ...common,
      ];
      const child = await runChild(job, index, jobs.length, args, signal);
      const failure =
        child.code !== 0 && !child.aborted
          ? writeMatrixInfrastructureFailure({
              matrixDir,
              matrixId,
              planningRevision: plan.revision ?? 1,
              plannedFromGitSha,
              executionGitSha: currentGitSha,
              corpusSha256: corpus.aggregateSha256,
              replicate,
              jobIndex: index,
              workerIndex,
              task: job.task,
              cell: job.cell,
              execution: child,
            })
          : null;
      appendEvent(executionPath, {
        event: "task-finished",
        at: new Date().toISOString(),
        mode: dryRun ? "dry-run" : "run",
        repo: job.task.repo,
        symbolId: job.task.symbolId,
        cellId: job.cell.id,
        cellConfigSha256: job.cell.configSha256,
        exitCode: child.code,
        aborted: child.aborted,
        ...(failure ? { failure } : {}),
      });
      if (failure) {
        console.error(
          `[run-matrix] Infrastrukturfehler gespeichert; weitere Jobs laufen: ${job.task.repo} :: ${job.task.symbolId} :: ${job.cell.id} -> ${failure.artifactPath}`,
        );
      }
      return child.code;
    },
    resourceKey: (job) => resourceKey(job, workRoot),
    failed: (code) => code !== 0,
    stopOnFailure: false,
  });
  const finishedAt = new Date().toISOString();
  const infrastructureErrors = pool.results.filter(
    (result) => result.result !== 0 && !result.aborted,
  ).length;
  appendEvent(executionPath, {
    schemaVersion: "version-experiment-matrix-execution-event-v1",
    event: "finish",
    at: finishedAt,
    mode: dryRun ? "dry-run" : "run",
    executionGitSha: currentGitSha,
    startedTasks: pool.results.length,
    infrastructureErrors,
    notStarted: pool.notStarted,
  });

  const results = collectResults(
    experimentTasks,
    workRoot,
    matrixId,
    cells,
    replicate,
    corpus.aggregateSha256,
    plannedFromGitSha,
  );
  if (dryRun && infrastructureErrors === 0)
    assertChildManifests(cells, contexts, matrixId, corpus.aggregateSha256, concurrency, replicate);
  const executionEvents = readExecutionEvents(executionPath);
  const completedTaskCellKeys = new Set(
    results.map((result) => `${result.repo}\0${result.symbol?.id}\0${result.matrix?.cellId}`),
  );
  const unresolvedInfrastructureFailures = unresolvedExecutionInfrastructureFailures(
    executionEvents,
    dryRun ? "dry-run" : "run",
  ).filter(
    (failure) =>
      !completedTaskCellKeys.has(`${failure.repo}\0${failure.symbolId}\0${failure.cellId}`),
  );
  const summary = buildMatrixSummary({
    matrixId,
    tasks: experimentTasks,
    cells,
    results,
    report: spec.metadata.report,
    infrastructureFailures: unresolvedInfrastructureFailures,
    batchStartedAt: startedAt,
    batchFinishedAt: finishedAt,
    batchWalltimeMs: executionWalltimeMs(executionEvents, dryRun ? "dry-run" : "run"),
  });
  writeSummary(matrixDir, summary);
  console.error(
    `[run-matrix] ENDE: Prozesse=${pool.results.length}, Infrastrukturfehler in diesem Lauf=${infrastructureErrors}, aktuell offen=${unresolvedInfrastructureFailures.length}, nicht gestartet=${pool.notStarted}`,
  );
  if (infrastructureErrors) process.exitCode = 1;
}

main().catch((error) => {
  console.error(formatInfrastructureAbort(error));
  process.exitCode = 1;
});
