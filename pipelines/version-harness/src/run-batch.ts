/** Resumierbarer, parallel begrenzter Korpuslauf für den Versions-Harness. */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  assertProviderEnvironment,
  canonicalProviderBaseUrl,
  resolveProviderBaseUrl,
  type ProviderId,
  type ReasoningEffort,
} from "../../experiment-core/src/llm.js";
import { createLinePrefixer, runChildProcess } from "../../experiment-core/src/child-process.js";
import { readJsonFileIfExists as readJson, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { formatInfrastructureAbort } from "../../experiment-core/src/infrastructure.js";
import { finalizedRunDisposition } from "../../experiment-core/src/run-lifecycle.js";
import { provenancePath, resultOutboxRoot } from "../../experiment-core/src/data-paths.js";
import { fileURLToPath } from "node:url";
import { flag, hasFlag, loadConfig, num, repoSlug } from "./config.js";
import { loadContextArtifact, promptArtifactId } from "./context-artifact.js";
import { assertFrozenCorpusTasks } from "./corpus-freeze.js";
import { readRunResults } from "./run-artifacts.js";
import { HARNESS_POLICY } from "./harness-policy.js";
import { druckePreflight, sammlePreflightBefunde } from "./preflight-report.js";
import { resolveGitProvenance } from "./provenance.js";
import { matrixTaskKey, type Corpus, type MatrixTask } from "./matrix.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";
import { resolveBatchGitProvenance } from "./batch-provenance.js";
import {
  assertRehydratedGitWorktrees,
  ensureExperimentWorktreesParallel,
} from "./experiment-worktrees.js";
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

type CorpusTask = MatrixTask & {
  eligibility: NonNullable<MatrixTask["eligibility"]>;
};

function concurrencyResourceKey(task: CorpusTask, workRoot: string): string {
  return experimentConcurrencyResourceKey({
    workRoot,
    repo: task.repo,
    symbolId: task.symbolId,
  });
}

function completedTaskKeys(
  tasks: CorpusTask[],
  workRoot: string,
  experimentId: string,
): Set<string> {
  const completed = new Set<string>();
  const byRepo = readRunResults(
    workRoot,
    tasks.map((task) => task.repo),
  );
  for (const task of tasks) {
    for (const { result } of byRepo.get(task.repo) ?? []) {
      const disposition = finalizedRunDisposition(result);
      const legacyComplete =
        disposition === null &&
        result?.schemaVersion === "version-run-result-v5" &&
        typeof result?.triage === "string";
      if (
        (disposition === "complete" || legacyComplete) &&
        result?.experiment?.id === experimentId &&
        result?.symbol?.id === task.symbolId
      ) {
        completed.add(matrixTaskKey(task));
      }
    }
  }
  return completed;
}

function assertRunnableTasks(tasks: CorpusTask[], workRoot: string): void {
  assertFrozenCorpusTasks(tasks, workRoot, {
    taskLabel: (task) => `${task.repo} :: ${task.symbolId}`,
    invalidHeadline: "Nicht lauffähige oder fehlende Tasks im Korpus:",
    resolveArtifactPath: (relative) => path.resolve(REPO_ROOT, relative),
    assertRehydrated: (_task, paths) => {
      const validation = readJson<any>(path.join(paths.workDir, "validation.json"));
      assertRehydratedGitWorktrees(paths.workDir, validation?.before?.sha, validation?.after?.sha);
    },
  });
}

async function runTask(
  task: CorpusTask,
  index: number,
  total: number,
  args: string[],
  signal: AbortSignal,
): Promise<number> {
  const label = `[task ${index + 1}/${total} ${task.repo} ${task.symbolId}] `;
  const stdout = createLinePrefixer(label, process.stdout);
  const stderr = createLinePrefixer(label, process.stderr);
  const result = await runChildProcess({
    command: "npx",
    args: [
      "tsx",
      path.join(HERE, "run.ts"),
      task.repo,
      ...args,
      `--feature-sha256=${task.featureSha256}`,
      ...(task.synthesis
        ? [
            `--synthesis-artifact=${task.synthesis.artifactPath}`,
            `--synthesis-sha256=${task.synthesis.artifactSha256}`,
          ]
        : []),
    ],
    cwd: PKG_ROOT,
    env: { ...process.env, CI: "true" },
    signal,
    onStdout: (chunk) => stdout.write(chunk),
    onStderr: (chunk) => stderr.write(chunk),
  });
  stdout.end();
  stderr.end();
  if (result.spawnError) {
    process.stderr.write(`${label}Prozessstart fehlgeschlagen: ${result.spawnError}\n`);
    return 1;
  }
  if (result.signal) process.stderr.write(`${label}durch Signal ${result.signal} beendet\n`);
  return result.code;
}

function forwardedRunArgs(): string[] {
  const out: string[] = [];
  for (const name of [
    "provider",
    "model",
    "temp",
    "maxout",
    "thinking",
    "reasoning-effort",
    "budget-n",
    "budget-m",
    "timeout",
    "llm-max-attempts",
    "llm-backoff-base-ms",
    "work",
    "data",
    "context",
    "context-placement",
    "replicate",
  ]) {
    const value = flag(name);
    if (value !== undefined) out.push(`--${name}=${value}`);
  }
  return out;
}

function assertManifestConfiguration(manifest: any, expected: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(expected)) {
    const legacyDefault =
      key === "thinking"
        ? "enabled"
        : key === "reasoningEffort"
          ? "high"
          : key === "providerBaseUrl"
            ? canonicalProviderBaseUrl(
                (manifest?.configuration?.provider ?? "deepseek") as ProviderId,
              )
            : undefined;
    // JSON lässt undefined-Felder weg. Optionale Konfigurationen werden im
    // Batch-Plan dagegen explizit als null festgehalten; beides bedeutet "nicht gesetzt".
    const configured = manifest?.configuration?.[key] ?? legacyDefault ?? null;
    if (JSON.stringify(configured) !== JSON.stringify(value)) {
      throw new Error(
        `Experiment-Konfiguration weicht bei ${key} ab: Manifest=${JSON.stringify(configured)}, Batch=${JSON.stringify(value)}. Neue Experiment-ID verwenden.`,
      );
    }
  }
}

const USAGE = `Usage: tsx src/run-batch.ts --experiment=<id> --concurrency=<n> [--dry-run]
       [--corpus=<corpus.json> --title="…" --description="…" --tags=tag1,tag2]
       [--status=spike|pilot|hauptlauf]
       [--context=<id> --context-placement=initial-only --replicate=1]
       [--provider=deepseek|opencode-go|opencode-zen|openai-compatible|openrouter|zai] [--model=…] [--temp=0] [--maxout=65536]
       [--thinking=enabled|disabled] [--reasoning-effort=none|minimal|low|medium|high|xhigh|max]
       [--budget-n=10] [--budget-m=3] [--timeout=600000]
       [--llm-max-attempts=3] [--llm-backoff-base-ms=1500] [--preflight-bericht]

Ein neues Experiment muss zuerst mit --dry-run sowie Titel und Beschreibung vorbereitet werden.
Der echte Lauf verlangt das dabei erzeugte batch-plan.json und überspringt vorhandene Resultate.`;

async function main(): Promise<void> {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(USAGE);
    return;
  }
  const experimentId = flag("experiment")?.trim();
  const concurrency = num("concurrency");
  if (!experimentId) throw new Error("--experiment=<id> ist Pflicht");
  if (!Number.isInteger(concurrency) || concurrency! < 1) {
    throw new Error("--concurrency muss explizit als ganze Zahl >=1 gesetzt werden");
  }
  const dryRun = hasFlag("dry-run");
  const cfg = loadConfig({
    provider: flag("provider") as ProviderId | undefined,
    model: flag("model"),
    temperature: num("temp"),
    maxOutputTokens: num("maxout"),
    thinking: flag("thinking") as "enabled" | "disabled" | undefined,
    reasoningEffort: flag("reasoning-effort") as ReasoningEffort | undefined,
    budgetN: num("budget-n"),
    budgetM: num("budget-m"),
    requestTimeoutMs: num("timeout"),
    llmMaxAttempts: num("llm-max-attempts"),
    llmBackoffBaseMs: num("llm-backoff-base-ms"),
    workRoot: flag("work"),
    dataRoot: flag("data"),
  });
  const loadedContext = loadContextArtifact(flag("context"), flag("context-placement"), PKG_ROOT);
  const promptId = promptArtifactId(loadedContext);
  const replicate = num("replicate") ?? 1;
  if (!Number.isInteger(replicate) || replicate < 1) {
    throw new Error("--replicate muss ganzzahlig >=1 sein");
  }
  const git = resolveGitProvenance(REPO_ROOT);
  const corpusPath = flag("corpus")
    ? path.resolve(process.cwd(), flag("corpus")!)
    : path.join(cfg.dataRoot, "corpus.json");
  const corpus = readJson(corpusPath) as Corpus<CorpusTask> | null;
  if (
    druckePreflight(
      sammlePreflightBefunde({
        gitProvenienz: () => git,
        corpusPath,
        providers: dryRun ? null : [cfg.provider],
      }),
      { bericht: hasFlag("preflight-bericht") },
    )
  ) {
    process.exit(1);
  }
  if (corpus?.schemaVersion !== "version-corpus-v4" || !Array.isArray(corpus.symbols)) {
    throw new Error(`Ungültiger version-corpus-v4-Korpus: ${corpusPath}`);
  }
  if (corpus.symbols.length === 0) throw new Error("Korpus enthält keine Tasks");

  const experimentDir = path.join(RUNS_ROOT, experimentId);
  const manifestPath = path.join(experimentDir, "experiment.json");
  const planPath = path.join(experimentDir, "batch-plan.json");
  const existingPlan = readJson<any>(planPath);
  const existingManifest = readJson<any>(manifestPath);
  if (existingPlan) {
    assertFrozenExperimentSizePlan(existingPlan, {
      expectedSourceTaskCount: corpus.symbols.length,
      expectedPlanKind: "batch",
    });
  }
  if (!dryRun && (!existingPlan || !existingManifest)) {
    throw new Error(
      "Vor dem echten Batch ist ein nativer --dry-run mit derselben Experiment-ID Pflicht",
    );
  }
  if (existingPlan && !existingPlan.preflight) {
    throw new Error(
      "Vorhandener Batchplan besitzt keinen zentralen Preflight-Receipt; neue Experiment-ID verwenden",
    );
  }
  const taskSelection = resolveExperimentTaskSelection(corpus.symbols, existingPlan?.tasks ?? null);
  const experimentTasks = taskSelection.tasks;
  if (experimentTasks.length === 0) {
    throw new Error("Das Experiment-Größengate hat alle Korpus-Tasks ausgeschlossen");
  }
  const preflightNodeVersion = process.version;
  const prunedWorkspaces = pruneExperimentWorkspaces(cfg.workRoot);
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
    { workRoot: cfg.workRoot, dataRoot: cfg.dataRoot, concurrency: concurrency! },
  );
  assertRunnableTasks(experimentTasks, cfg.workRoot);
  if (!dryRun) assertProviderEnvironment([cfg.provider]);

  const batchGit = resolveBatchGitProvenance({
    dryRun,
    current: git,
    existingPlan,
  });
  const preflightPath = path.join(experimentDir, "preflight-receipt.json");
  const preflight = existingPlan?.preflight
    ? (() => {
        assertExperimentPreflightReceipt({
          file: existingPlan.preflight.path,
          workRoot: cfg.workRoot,
          expectedSha256: existingPlan.preflight.sha256,
          corpusSha256: corpus.aggregateSha256,
          harnessGitSha: batchGit.plannedFromGitSha,
        });
        return existingPlan.preflight;
      })()
    : writeExperimentPreflightReceipt({
        file: preflightPath,
        corpusSha256: corpus.aggregateSha256,
        harnessGitSha: batchGit.plannedFromGitSha,
        workRoot: cfg.workRoot,
        tasks: experimentTasks,
      });

  const expectedConfiguration = {
    provider: cfg.provider,
    providerBaseUrl: resolveProviderBaseUrl(cfg.provider),
    model: cfg.model,
    temperature: cfg.temperature,
    maxOutputTokens: cfg.maxOutputTokens,
    thinking: cfg.thinking,
    reasoningEffort: cfg.reasoningEffort,
    budgetN: cfg.budgetN,
    budgetM: cfg.budgetM,
    requestTimeoutMs: cfg.requestTimeoutMs,
    llmMaxAttempts: cfg.llmMaxAttempts,
    concurrency,
    context: loadedContext?.configuration ?? null,
    promptArtifactId: promptId,
    corpusSha256: corpus.aggregateSha256,
    replicate,
    harnessGitSha: batchGit.plannedFromGitSha,
    harnessDirty: false,
    ...HARNESS_POLICY,
  };
  const commonArgs = [
    `--experiment=${experimentId}`,
    `--concurrency=${concurrency}`,
    `--corpus-sha256=${corpus.aggregateSha256}`,
    `--planned-from-git-sha=${batchGit.plannedFromGitSha}`,
    `--execution-git-sha=${batchGit.executionGitSha}`,
    `--preflight-receipt=${preflight.path}`,
    `--preflight-receipt-sha256=${preflight.sha256}`,
    ...forwardedRunArgs(),
  ];
  const completed = completedTaskKeys(experimentTasks, cfg.workRoot, experimentId);
  let jobs = experimentTasks.filter((task) => !completed.has(matrixTaskKey(task)));
  let initialDryRuns = 0;

  if (dryRun && !fs.existsSync(manifestPath)) {
    const first = jobs.shift();
    if (!first) throw new Error("Alle Tasks sind bereits abgeschlossen, Manifest fehlt jedoch");
    const metadataArgs = [
      flag("title") ? `--title=${flag("title")}` : "",
      flag("description") ? `--description=${flag("description")}` : "",
      flag("tags") ? `--tags=${flag("tags")}` : "",
      flag("status") ? `--status=${flag("status")}` : "",
    ].filter(Boolean);
    const code = await runTask(
      first,
      experimentTasks.indexOf(first),
      experimentTasks.length,
      [
        `--symbol=${first.symbolId}`,
        `--eligibility-artifact=${first.eligibility.artifactPath}`,
        `--eligibility-sha256=${first.eligibility.artifactSha256}`,
        "--dry-run",
        ...commonArgs,
        ...metadataArgs,
      ],
      new AbortController().signal,
    );
    if (code !== 0) throw new Error(`Initialer Dry-Run schlug mit Exitcode ${code} fehl`);
    initialDryRuns = 1;
  }

  const manifest = readJson<any>(manifestPath);
  if (manifest?.configuration?.concurrency === undefined) {
    throw new Error(
      `Experiment ${experimentId} wurde ohne Parallelitätsparameter angelegt und gilt als sequenziell. Für einen parallelen Batch ist eine neue Experiment-ID erforderlich.`,
    );
  }
  assertManifestConfiguration(manifest, expectedConfiguration);
  const taskPlan = experimentTasks.map((task) => ({
    repo: task.repo,
    symbolId: task.symbolId,
    languageClass: task.languageClass ?? null,
    eligibility: task.eligibility,
    synthesis: task.synthesis ?? null,
  }));
  if (existingPlan) {
    if (
      existingPlan.corpusAggregateSha256 !== corpus.aggregateSha256 ||
      existingPlan.concurrency !== concurrency ||
      JSON.stringify(existingPlan.tasks) !== JSON.stringify(taskPlan)
    ) {
      throw new Error("Vorhandener batch-plan.json passt nicht zu Korpus, Tasks oder Parallelität");
    }
  } else if (!dryRun) {
    throw new Error("batch-plan.json fehlt; zuerst --dry-run ausführen");
  }

  const experimentSizeGate = taskSelection.gate
    ? freezeExperimentSizeGateProvenance(taskSelection.gate)
    : null;
  const plan = existingPlan ?? {
    schemaVersion: "version-run-batch-plan-v2",
    experimentId,
    createdAt: new Date().toISOString(),
    plannedFromGitSha: batchGit.plannedFromGitSha,
    preflightNodeVersion,
    corpusPath: provenancePath(REPO_ROOT, corpusPath),
    corpusAggregateSha256: corpus.aggregateSha256,
    concurrency,
    sourceTaskCount: corpus.symbols.length,
    taskCount: taskPlan.length,
    experimentSizeGate,
    configuration: expectedConfiguration,
    preflight,
    tasks: taskPlan,
  };
  if (!existingPlan) writeJsonAtomic(planPath, plan);
  // Der zentrale Preflight bindet bereits jeden Task. Für den API-freien Dry-Run genügt deshalb
  // der erste Kindprozess, der Manifest, Konfiguration und den vollständigen Promptpfad prüft.
  if (dryRun) jobs = [];

  console.error(
    `[run-batch] ${dryRun ? "DRY-RUN" : "START"}: ${jobs.length} offen, ${completed.size} abgeschlossen, concurrency=${concurrency}`,
  );
  const summary = await runWorkerPool({
    jobs,
    concurrency: concurrency!,
    execute: (task, _index, signal, workerIndex) =>
      runTask(
        task,
        experimentTasks.indexOf(task),
        experimentTasks.length,
        [
          `--symbol=${task.symbolId}`,
          `--eligibility-artifact=${task.eligibility.artifactPath}`,
          `--eligibility-sha256=${task.eligibility.artifactSha256}`,
          `--workspace-slot=${workerIndex}`,
          ...(dryRun ? ["--dry-run"] : []),
          ...commonArgs,
        ],
        signal,
      ),
    resourceKey: (task) => concurrencyResourceKey(task, cfg.workRoot),
    failed: (code) => code !== 0,
  });

  const failedProcesses = summary.results.filter(
    (result) => result.result !== 0 && !result.aborted,
  );
  writeJsonAtomic(planPath, {
    ...plan,
    lastExecution: {
      mode: dryRun ? "dry-run" : "run",
      startedTasks: summary.results.length + initialDryRuns,
      successfulProcesses: summary.results.length - failedProcesses.length + initialDryRuns,
      failedProcesses: failedProcesses.map((result) => ({
        repo: result.job.repo,
        symbolId: result.job.symbolId,
        exitCode: result.result,
      })),
      notStarted: summary.notStarted,
      finishedAt: new Date().toISOString(),
    },
  });
  console.error(
    `[run-batch] ENDE: Prozesse=${summary.results.length}, Infrastrukturfehler=${failedProcesses.length}, nicht gestartet=${summary.notStarted}`,
  );
  if (failedProcesses.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(formatInfrastructureAbort(error));
  process.exitCode = 1;
});
