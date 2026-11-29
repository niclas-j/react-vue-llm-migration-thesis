/**
 * Phase 2 — Batch-Runner über versiegelte Bündel (Protokoll 06, Hauptexperiment). Fährt die Matrix
 * (sealId × Wiederholung 1..k) über einen einfachen Promise-Worker-Pool. Ein Einzellauf ist
 * LLM-dominiert (~104 s, davon Toolchain nur 10–20 s) → parallelisiert wird die Wartezeit, nicht die
 * Toolchain; Default-Concurrency 4.
 *
 * Jeder Job ist ein Kindprozess `tsx migration/run.ts <sealId> --runs=<jobRunsRoot> --cache=<cacheRoot>`
 * (Prozess-Isolation; run.ts bleibt die einzige Lauf-Semantik). Lauf-Layout: EIN gemeinsamer runsRoot
 * mit Unterverzeichnis je Wiederholung (`<runsRoot>/k<rep>/<sealId>`). Der dependency- und
 * runtime-gekeyte node_modules-Cache liegt unter einer dauerhaften gemeinsamen cacheRoot und wird
 * über Experimente wiederverwendet.
 *
 * Usage:
 *   tsx migration/batch.ts [--k=N] [--concurrency=N] [--runs=<root>] [--cache=<root>]
 *     [--sealed=<root>]
 *     [--config=<pfad>] [--filter=<substr>] --title="…" --description="…"
 *     [--provider=…] [--model=…] [--temp=0] [--maxout=32768]
 *     [--thinking=enabled|disabled] [--reasoning-effort=none|minimal|low|medium|high|xhigh|max] [--reasoning-max-tokens=n]
 *     [--capN=10] [--capM=3] [--timeout=600000]
 *     [--llm-max-attempts=4] [--llm-backoff-base-ms=1500]
 *     [--llm-backoff-max-ms=n] [--llm-retry-max-wait-ms=n] [--llm-backoff-jitter=none|equal]
 *     [--tags=tag1,tag2] [--status=spike|pilot|hauptlauf]
 *     [--dry-run] [sealId ...]
 *
 * Ohne positionale sealIds: alle Bündel-Verzeichnisse unter sealedRoot (Auflösung wie run.ts:
 * CLI > migration/config.json > Default). --filter schränkt per Substring ein. --k Default 1,
 * --concurrency Default 6 (VPS-Policy; effektiv höchstens so viele unabhängige Jobs wie vorhanden).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import { isSealedBundle } from "../shared/bundle.js";
import { gitState } from "../shared/git.js";
import { llmRunConfigOf, loadMigrationConfig } from "../shared/config.js";
import {
  assertProviderEnvironment,
  canonicalProviderBaseUrl,
  resolveProviderBaseUrl,
  type LlmBackoffJitter,
  type ProviderId,
  type ReasoningEffort,
} from "../../experiment-core/src/llm.js";
import { sha256Bytes, walkFiles, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import {
  assertFrozenInputs,
  freezeInputFiles,
  type FrozenInput,
} from "../../experiment-core/src/input-freeze.js";
import { provenancePath } from "../../experiment-core/src/data-paths.js";
import {
  appendExperimentBatch,
  ensureExperimentManifest,
  type ExperimentManifest,
} from "../../experiment-core/src/experiment-manifest.js";
import { runChildProcess } from "../../experiment-core/src/child-process.js";
import { flag, hasFlag, num } from "../../experiment-core/src/cli-args.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";
import { runResumeStatus } from "./run-state.js";
import { formatInfrastructureAbort } from "../../experiment-core/src/infrastructure.js";
import { EXECUTION_POLICY } from "../../experiment-core/src/execution-policy.js";
import { renderBatchSummaryMarkdown } from "./batch-summary.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(HARNESS_ROOT, "..", "..");
const DEFAULT_CONFIG = path.join(HERE, "config.json");

const STATUS_WERTE = ["spike", "pilot", "hauptlauf"] as const;
type ExperimentStatus = (typeof STATUS_WERTE)[number];

const argv = process.argv.slice(2);

const dryRun = hasFlag("dry-run");
const k = num("k") ?? 1;
const concurrency = num("concurrency") ?? EXECUTION_POLICY.vpsDefaultConcurrency;
if (k < 1 || !Number.isInteger(k)) {
  console.error(`--k erwartet eine ganze Zahl >= 1, erhielt "${flag("k")}".`);
  process.exit(1);
}
if (concurrency < 1 || !Number.isInteger(concurrency)) {
  console.error(`--concurrency erwartet eine ganze Zahl >= 1, erhielt "${flag("concurrency")}".`);
  process.exit(1);
}

// Experiment-Metadaten (Protokoll 09): Titel/Beschreibung + Status wandern ins Manifest, das
// die k-Läufe eines Experiments zusammenhält. status default "pilot" (der Normalfall zwischen
// Spike und Hauptlauf); ein ungültiger Wert wird laut abgelehnt (kein stiller Fallback).
const title = flag("title")?.trim() ?? "";
const description = (flag("description") ?? flag("zweck"))?.trim() ?? "";
const tags = (flag("tags") ?? "")
  .split(",")
  .map((tag) => tag.trim())
  .filter(Boolean);
const status = (flag("status") ?? "pilot") as ExperimentStatus;
if (!STATUS_WERTE.includes(status)) {
  console.error(`--status erwartet ${STATUS_WERTE.join("|")}, erhielt "${flag("status")}".`);
  process.exit(1);
}
const configPath = flag("config") ?? DEFAULT_CONFIG;
const cfg = loadMigrationConfig(
  {
    provider: flag("provider") as ProviderId | undefined,
    model: flag("model"),
    temperature: num("temp"),
    maxOutputTokens: num("maxout"),
    thinking: flag("thinking") as "enabled" | "disabled" | undefined,
    reasoningEffort: flag("reasoning-effort") as ReasoningEffort | undefined,
    reasoningMaxTokens: num("reasoning-max-tokens"),
    budgetN: num("capN"),
    budgetM: num("capM"),
    requestTimeoutMs: num("timeout"),
    llmMaxAttempts: num("llm-max-attempts"),
    llmBackoffBaseMs: num("llm-backoff-base-ms"),
    llmBackoffMaxMs: num("llm-backoff-max-ms"),
    llmRetryMaxWaitMs: num("llm-retry-max-wait-ms"),
    llmBackoffJitter: flag("llm-backoff-jitter") as LlmBackoffJitter | undefined,
    sealedRoot: flag("sealed"),
    runsRoot: flag("runs"),
  },
  flag("config"),
);
const filter = flag("filter");
const positional = argv.filter((a) => !a.startsWith("--"));
if (!fs.existsSync(path.join(cfg.runsRoot, "experiment.json")) && (!title || !description)) {
  console.error(
    "Neue Experimente benötigen --title=… und --description=… (Pflichtfelder).\n--zweck bleibt als Alias für --description kompatibel.",
  );
  process.exit(1);
}

function discoverSealIds(): string[] {
  if (!fs.existsSync(cfg.sealedRoot)) {
    console.error(`sealedRoot existiert nicht: ${cfg.sealedRoot}`);
    process.exit(1);
  }
  return fs
    .readdirSync(cfg.sealedRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && isSealedBundle(path.join(cfg.sealedRoot, e.name)))
    .map((e) => e.name)
    .sort();
}

let sealIds = positional.length ? positional : discoverSealIds();
if (filter) sealIds = sealIds.filter((s) => s.includes(filter));
sealIds = [...new Set(sealIds)].sort();
for (const s of sealIds) {
  if (!isSealedBundle(path.join(cfg.sealedRoot, s))) {
    console.error(
      `Kein versiegeltes Bündel unter ${path.join(cfg.sealedRoot, s)} (freeze.json fehlt).`,
    );
    process.exit(1);
  }
}
if (sealIds.length === 0) {
  console.error("Keine passenden sealed Bündel gefunden (leere Auswahl).");
  process.exit(1);
}

interface Job {
  sealId: string;
  rep: number;
  jobRunsRoot: string; // <runsRoot>/k<rep>
  runDir: string; // <jobRunsRoot>/<sealId>
  targetFw: string;
  wouldSkip: boolean;
}

/** Resume/Idempotenz: nur fachlich klassifizierte Ergebnisse gelten als abgeschlossen. */
function isDone(runDir: string): boolean {
  return runResumeStatus(runDir) === "completed";
}

function targetFwOf(sealId: string): string {
  try {
    return readJson(path.join(cfg.sealedRoot, sealId, "meta.json")).targetFramework ?? "?";
  } catch {
    return "?";
  }
}

type ExperimentDirection = {
  source: { framework: string; version: null };
  target: { framework: string; version: null };
};

function directionsOf(ids: string[]): ExperimentDirection[] {
  const unique = new Map<string, ExperimentDirection>();
  for (const sealId of ids) {
    const meta = readJson(path.join(cfg.sealedRoot, sealId, "meta.json"));
    const source = String(meta.sourceFramework ?? "unbekannt");
    const target = String(meta.targetFramework ?? "unbekannt");
    unique.set(`${source}->${target}`, {
      source: { framework: source, version: null },
      target: { framework: target, version: null },
    });
  }
  return [...unique.values()];
}

function experimentConfiguration(): Record<string, unknown> {
  // Schlüsselreihenfolge bleibt stabil: der Resume-Vergleich stellt den persistierten Batchplan
  // per JSON.stringify gegen diese Projektion.
  const { provider, ...llm } = llmRunConfigOf(cfg);
  return {
    provider,
    providerBaseUrl: resolveProviderBaseUrl(provider),
    ...llm,
    repetitions: k,
    concurrency,
    sealIds,
    matrixId: flag("matrix-id") ?? null,
    cellId: flag("cell-id") ?? null,
  };
}

const jobs: Job[] = [];
for (const sealId of sealIds) {
  const fw = targetFwOf(sealId);
  for (let rep = 1; rep <= k; rep++) {
    const jobRunsRoot = path.join(cfg.runsRoot, `k${rep}`);
    const runDir = path.join(jobRunsRoot, sealId);
    jobs.push({ sealId, rep, jobRunsRoot, runDir, targetFw: fw, wouldSkip: isDone(runDir) });
  }
}

// ── Ausführung ────────────────────────────────────────────────────────────────
const cacheRoot = path.resolve(flag("cache") ?? cfg.runsRoot);

interface JobResult {
  sealId: string;
  rep: number;
  status: "ok" | "übersprungen" | "crashed" | "abgebrochen";
  klasse?: string;
  unterklasse?: string;
  numPassed?: number;
  numFailed?: number;
  rounds?: number;
  wallMs?: number;
  tokens?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
  } | null;
  exitCode?: number | null;
}

function readResult(runDir: string): any | null {
  try {
    return readJson(path.join(runDir, "run-result.json"));
  } catch {
    return null;
  }
}

function summarizeResult(r: any): Partial<JobResult> {
  const usage = r?.llm?.usage ?? null;
  return {
    klasse: r?.c5?.klasse,
    unterklasse: r?.c5?.unterklasse,
    numPassed: r?.outcome?.numPassed,
    numFailed: r?.outcome?.numFailed,
    rounds: r?.budgetB?.usedN,
    tokens: usage
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          reasoningTokens: usage.reasoningTokens,
        }
      : null,
  };
}

const logsDir = path.join(cfg.runsRoot, "logs");

/** Einen Job als Kindprozess ausführen; Output nach logs/<sealId>__k<rep>.log; Ergebnis lesen. */
function runJob(job: Job, signal: AbortSignal): Promise<JobResult> {
  if (runResumeStatus(job.runDir) === "crashed") {
    const previous = readResult(job.runDir);
    const result: JobResult = {
      sealId: job.sealId,
      rep: job.rep,
      status: "crashed",
      wallMs: 0,
      exitCode: 1,
      ...(previous ? summarizeResult(previous) : {}),
    };
    console.log(
      `[crashed-resume] ${job.sealId} k${job.rep} · vorhandenes Resultat ist nicht fachlich abgeschlossen`,
    );
    return Promise.resolve(result);
  }
  return new Promise((resolve) => {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(job.jobRunsRoot, { recursive: true });
    const logPath = path.join(logsDir, `${job.sealId}__k${job.rep}.log`);
    const out = fs.createWriteStream(logPath, { flags: "w" });
    const args = [
      "tsx",
      "migration/run.ts",
      job.sealId,
      `--runs=${job.jobRunsRoot}`,
      `--cache=${cacheRoot}`,
      `--k=${job.rep}`,
      `--planned-from-git-sha=${batchPlan.plannedFromGitSha}`,
      `--execution-git-sha=${executionGitSha}`,
    ];
    if (flag("config")) args.push(`--config=${flag("config")}`);
    if (flag("sealed")) args.push(`--sealed=${flag("sealed")}`);
    if (flag("matrix-id")) args.push(`--matrix-id=${flag("matrix-id")}`);
    if (flag("cell-id")) args.push(`--cell-id=${flag("cell-id")}`);
    for (const name of [
      "provider",
      "model",
      "temp",
      "maxout",
      "thinking",
      "reasoning-effort",
      "reasoning-max-tokens",
      "capN",
      "capM",
      "timeout",
      "llm-max-attempts",
      "llm-backoff-base-ms",
    ])
      if (flag(name) !== undefined) args.push(`--${name}=${flag(name)}`);

    console.log(`[gestartet]     ${job.sealId} k${job.rep}`);
    const started = Date.now();
    runChildProcess({
      command: "npx",
      args,
      cwd: HARNESS_ROOT,
      env: { ...process.env, CI: "true" },
      signal,
      onStdout: (chunk) => out.write(chunk),
      onStderr: (chunk) => out.write(chunk),
    }).then(async ({ code, spawnError, aborted }) => {
      if (spawnError) out.write(`\n[batch] spawn-Fehler: ${spawnError}\n`);
      await new Promise<void>((resolve) => out.end(resolve));
      const wallMs = Date.now() - started;
      const r = readResult(job.runDir);
      // Fehlertoleranz: maßgeblich ist, ob ein gültiges Ergebnis vorliegt — ein Lauf mit
      // run-result.json + c5 ist ein reguläres Ergebnis, auch bei Exit != 0 (run.ts Exit 2 =
      // Ergebnisklasse „Integrität-verletzt", Teil der Taxonomie nach Protokoll 07b).
      // "crashed" = Prozess endete ohne verwertbares Ergebnis; der Batch stoppt sofort.
      const status: JobResult["status"] = aborted
        ? "abgebrochen"
        : r && "c5" in r && r.c5?.klasse !== "harness-exception"
          ? "ok"
          : "crashed";
      const res: JobResult = {
        sealId: job.sealId,
        rep: job.rep,
        status,
        wallMs,
        exitCode: code,
        ...(r ? summarizeResult(r) : {}),
      };
      const dauer = (wallMs / 1000).toFixed(1);
      if (status === "ok") {
        console.log(
          `[fertig]        ${job.sealId} k${job.rep} · ${res.klasse ?? "?"} · ${res.numPassed ?? "?"}/${(res.numPassed ?? 0) + (res.numFailed ?? 0)} · ${dauer}s`,
        );
      } else {
        console.log(
          `[crashed]       ${job.sealId} k${job.rep} · exit ${code} · ${res.klasse ?? "kein Ergebnis"} · ${dauer}s`,
        );
      }
      resolve(res);
    });
  });
}

interface FrameworkBatchPlan {
  schemaVersion: "framework-run-batch-plan-v1";
  createdAt: string;
  plannedFromGitSha: string;
  planSha256: string;
  experimentId: string;
  configuration: Record<string, unknown>;
  sealedRoot: string;
  sealIds: string[];
  inputs: FrozenInput[];
}

const batchPlanPath = path.join(cfg.runsRoot, "batch-plan.json");
let batchPlan: FrameworkBatchPlan;
let executionGitSha = "";

function frameworkInputFiles(): string[] {
  const roots = [
    path.join(HARNESS_ROOT, "migration"),
    path.join(HARNESS_ROOT, "shared"),
    path.join(REPO_ROOT, "pipelines", "experiment-core", "src"),
    ...sealIds.map((sealId) => path.join(cfg.sealedRoot, sealId)),
  ];
  const files = roots.flatMap((root) =>
    walkFiles(root).map((relative) => path.join(root, relative)),
  );
  for (const file of [
    path.resolve(configPath),
    path.join(HARNESS_ROOT, "package.json"),
    path.join(HARNESS_ROOT, "package-lock.json"),
    path.join(HARNESS_ROOT, "tsconfig.json"),
    path.join(REPO_ROOT, "pipelines", "experiment-core", "package.json"),
    path.join(REPO_ROOT, "pipelines", "experiment-core", "package-lock.json"),
    path.join(REPO_ROOT, "pipelines", "experiment-core", "tsconfig.json"),
  ]) {
    if (fs.existsSync(file)) files.push(file);
  }
  return [...new Set(files)].sort();
}

function planCore(
  inputs: FrozenInput[],
  plannedFromGitSha: string,
): Omit<FrameworkBatchPlan, "createdAt" | "planSha256"> {
  return {
    schemaVersion: "framework-run-batch-plan-v1",
    plannedFromGitSha,
    experimentId: path.basename(cfg.runsRoot),
    configuration: experimentConfiguration(),
    sealedRoot: provenancePath(REPO_ROOT, cfg.sealedRoot),
    sealIds,
    inputs,
  };
}

function prepareBatchPlan(): void {
  const git = gitState();
  const parentPlannedFromGitSha = flag("parent-planned-from-git-sha") ?? null;
  const parentExecutionGitSha = flag("parent-execution-git-sha") ?? null;
  if ((parentPlannedFromGitSha === null) !== (parentExecutionGitSha === null)) {
    throw new Error(
      "Matrixprovenienz verlangt gemeinsam --parent-planned-from-git-sha und --parent-execution-git-sha",
    );
  }
  executionGitSha = parentExecutionGitSha ?? git.head;
  if (dryRun) {
    const core = planCore(
      freezeInputFiles(REPO_ROOT, frameworkInputFiles()),
      parentPlannedFromGitSha ?? git.head,
    );
    const planSha256 = sha256Bytes(JSON.stringify(core));
    ensureExperiment();
    if (fs.existsSync(batchPlanPath)) {
      const existing = readJson(batchPlanPath) as FrameworkBatchPlan;
      if (
        existing.schemaVersion === "framework-run-batch-plan-v1" &&
        existing.planSha256 === planSha256
      ) {
        batchPlan = existing;
        return;
      }
    }
    batchPlan = { ...core, createdAt: new Date().toISOString(), planSha256 };
    writeJsonAtomic(batchPlanPath, batchPlan);
    return;
  }
  if (!fs.existsSync(batchPlanPath)) {
    throw new Error("batch-plan.json fehlt; zuerst --dry-run ausführen und Planartefakte prüfen");
  }
  batchPlan = readJson(batchPlanPath) as FrameworkBatchPlan;
  if (batchPlan.schemaVersion !== "framework-run-batch-plan-v1") {
    throw new Error(`Unbekanntes Batchplan-Schema: ${String(batchPlan.schemaVersion)}`);
  }
  assertFrozenInputs(REPO_ROOT, batchPlan.inputs);
  const current = planCore(batchPlan.inputs, batchPlan.plannedFromGitSha);
  const expectedHash = sha256Bytes(JSON.stringify(current));
  if (
    batchPlan.planSha256 !== expectedHash ||
    JSON.stringify(batchPlan.configuration) !== JSON.stringify(experimentConfiguration()) ||
    JSON.stringify(batchPlan.sealIds) !== JSON.stringify(sealIds)
  ) {
    throw new Error("Batchparameter, Auswahl oder Eingaben weichen vom eingefrorenen Plan ab");
  }
}

function writeSummary(
  startedAt: string,
  finishedAt: string,
  skipped: JobResult[],
  ran: JobResult[],
  notStarted: number,
): void {
  const all = [...skipped, ...ran].sort((a, b) =>
    a.sealId === b.sealId ? a.rep - b.rep : a.sealId.localeCompare(b.sealId),
  );
  const crashed = all.filter((r) => r.status === "crashed").length;
  const git = gitState();
  const summary = {
    meta: {
      startedAt,
      finishedAt,
      k,
      concurrency,
      sealedRoot: cfg.sealedRoot,
      runsRoot: cfg.runsRoot,
      configPfad: configPath,
      harnessGit: git,
      geplant: jobs.length,
      gelaufen: ran.length,
      uebersprungen: skipped.length,
      crashed,
      notStarted,
    },
    jobs: all,
  };
  fs.mkdirSync(cfg.runsRoot, { recursive: true });
  fs.writeFileSync(
    path.join(cfg.runsRoot, "batch-summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );

  fs.writeFileSync(
    path.join(cfg.runsRoot, "batch-summary.md"),
    renderBatchSummaryMarkdown(summary, sealIds),
  );
}

/** experiment.json (Protokoll 09) anlegen, falls es fehlt — append-only: bestehende Felder werden
 *  NIE überschrieben (Löschverbot, Prof-Direktive). id = Verzeichnisname des Experiment-Roots. */
function ensureExperiment(): void {
  const p = path.join(cfg.runsRoot, "experiment.json");
  const configuration = experimentConfiguration();
  const manifest: ExperimentManifest = {
    schemaVersion: "experiment-v2",
    id: path.basename(cfg.runsRoot),
    title: title || "Bestehendes Experiment",
    description: description || "Bestehendes Experiment",
    directions: directionsOf(sealIds),
    tags,
    configuration,
    status,
    createdAt: new Date().toISOString(),
    batches: [],
  };
  ensureExperimentManifest({
    file: p,
    create: manifest,
    immutableConfiguration: configuration,
    legacyDefaults: {
      llmBackoffBaseMs: 1500,
      providerBaseUrl: canonicalProviderBaseUrl(cfg.provider),
      sealIds,
      matrixId: null,
      cellId: null,
    },
  });
}

/** Einen Batch-Lauf ans experiment.json anhängen (append-only): aufgelöste Config + Harness-SHA
 *  je Invocation, sodass das Manifest die volle Provenienz aller k-Runden über die Zeit trägt. */
function appendBatch(startedAt: string, finishedAt: string): void {
  const p = path.join(cfg.runsRoot, "experiment.json");
  appendExperimentBatch(p, {
    startedAt,
    finishedAt,
    k,
    concurrency,
    config: cfg,
    harnessGit: { head: executionGitSha, dirty: false, dirtyFiles: [] },
    plan: {
      schemaVersion: batchPlan.schemaVersion,
      planSha256: batchPlan.planSha256,
      plannedFromGitSha: batchPlan.plannedFromGitSha,
      executionGitSha,
    },
  });
}

async function main() {
  const startedAt = new Date().toISOString();
  prepareBatchPlan();
  ensureExperiment();
  if (dryRun) {
    console.log(
      `Batch-Plan geschrieben: ${jobs.length} Job(s) · k=${k} · concurrency=${concurrency}`,
    );
    console.log(`plan=${batchPlanPath}`);
    for (const job of jobs) {
      const mark = job.wouldSkip ? "würde übersprungen" : "würde laufen";
      console.log(`  ${job.sealId}  k${job.rep}  -> ${job.runDir}  [${mark}]`);
    }
    return;
  }
  if (!dryRun) assertProviderEnvironment([cfg.provider]);
  const skipped: JobResult[] = jobs
    .filter((j) => j.wouldSkip)
    .map((j) => ({ sealId: j.sealId, rep: j.rep, status: "übersprungen" as const }));
  for (const s of skipped) {
    console.log(`[übersprungen]  ${s.sealId} k${s.rep}`);
  }

  const runnable = jobs.filter((j) => !j.wouldSkip);
  console.log(
    `Batch: ${jobs.length} geplant · ${runnable.length} zu laufen · ${skipped.length} übersprungen · concurrency=${concurrency}`,
  );

  const ran: JobResult[] = [];

  // setupNodeModules schützt jeden Dependency-Schlüssel selbst atomar. Unterschiedliche
  // Abhängigkeitssätze dürfen deshalb sofort parallel installieren; gleiche warten auf den Cache.
  const pooled = await runWorkerPool({
    jobs: runnable,
    concurrency,
    execute: (job, _index, signal) => runJob(job, signal),
    failed: (result) => result.status === "crashed",
    stopOnFailure: true,
  });
  ran.push(...pooled.results.map((entry) => entry.result));
  const notStarted = pooled.notStarted;

  const finishedAt = new Date().toISOString();
  writeSummary(startedAt, finishedAt, skipped, ran, notStarted);
  appendBatch(startedAt, finishedAt);

  const crashed = ran.filter((r) => r.status === "crashed").length;
  console.log(
    `\nBatch fertig: ${ran.length} gelaufen · ${skipped.length} übersprungen · ${crashed} crashed · ${notStarted} nicht gestartet`,
  );
  console.log(`  -> ${path.join(cfg.runsRoot, "batch-summary.json")}`);
  console.log(`  -> ${path.join(cfg.runsRoot, "batch-summary.md")}`);
  process.exit(crashed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(formatInfrastructureAbort(e));
  process.exit(1);
});
