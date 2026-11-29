/**
 * Testsynthese für die 20er-Datensätze, Stufe 1+2 (decisions/testsynthese-20er.md).
 *
 * Stufe 1 generiert je Symbol eine Kandidaten-Testdatei im Überschuss (2 × T2-Bedarf), Stufe 2
 * filtert sie über das automatische Qualitätsgate: fehlerfreie Kollektion, fünf grüne Gold-Läufe,
 * Nicht-Vakuität und unveränderte Original-Suite. Die F→P-Quote auf dem Source-Stand wird als
 * Kennzahl protokolliert, nicht als Filter angewendet.
 *
 * Usage:
 *   npm run test-synthesis -- --dataset=<datasetId> [--symbol=<symbolId>] [--limit=N]
 *                             [--dry-run] --out=<outDir>
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createLlm, assertProviderEnvironment } from "../../../experiment-core/src/llm.js";
import { Logger } from "../../../experiment-core/src/io.js";
import { sha256Bytes } from "../../../experiment-core/src/fs.js";
import { flag, hasFlag, loadConfig, num } from "../config.js";
import { eligibilityArtifactPath, readEligibilityArtifact } from "../eligibility.js";
import {
  TEST_TIMEOUT_MS_DEFAULT,
  detectTestPlan,
  materializeTree,
  resolveWithin,
  runScoped,
  writeInto,
  type ScopedRun,
  type SymbolOut,
} from "../run.js";
import { loadDatasetTasks, type DatasetTask } from "./dataset.js";
import { fixtureCandidateCode } from "./fixtures/candidate-fixture.js";
import {
  collectGateRuns,
  evaluateGate,
  requestedCandidateTests,
  requestedCandidateTestsWithFactor,
  summarizeSourceCheck,
  t2TestDemand,
  T2_TEST_CAP,
  type GateCollectRun,
  type GateRunResult,
  type SourceCheck,
} from "./gate.js";
import {
  TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
  buildDatasetSummary,
  symbolOutputDir,
  writeCandidateManifest,
  writeDatasetSummary,
  type CandidateManifest,
  type SynthesisStatus,
} from "./manifest.js";
import { candidateTestPath, withCandidateHeader, type CandidateProvenance } from "./placement.js";
import { buildSynthesisPrompt } from "./prompt.js";
import { runTriageWithPruning, trimToTestBudget } from "./prune.js";
import { SynthesisResponseError, parseCandidateTestFile } from "./response.js";
import { removeSnapshotTests } from "./snapshot.js";
import { parseShard, shardByRepository, taskIdFor } from "./task-id.js";
import { ensureBuiltAfterTree, prepareSymbolWorkspace } from "./workspace.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..", "..");

/** Generatorbindung nach decisions/testsynthese-20er.md, Parameter 2. */
export const GENERATOR_PROVIDER = "opencode-go";
export const GENERATOR_MODEL = "deepseek-v4-flash";
export const GENERATOR_TEMPERATURE = 0.6;
export const GENERATOR_SAMPLING_SEED = 20260824;
export const GENERATOR_MAX_OUTPUT_TOKENS = 32_768;
/** Ein Erstversuch plus zwei Nachversuche mit identischem Prompt. */
export const GENERATION_ATTEMPTS = 3;
/** Per `--provider`/`--model` überschreibbar; die Provenienz je Kandidat trägt den echten Wert. */
const generator = {
  provider: GENERATOR_PROVIDER as string,
  model: GENERATOR_MODEL as string,
  thinking: "disabled" as "disabled" | "enabled",
  reasoningEffort: "low" as string,
  /** Null keeps the 2× surplus rule; a factor switches to the cross-framework rule. */
  requestFactor: null as number | null,
  requestTimeoutMs: 600_000,
  llmMaxAttempts: 3,
  backoffBaseMs: 1500,
  backoffMaxMs: undefined as number | undefined,
};

const USAGE =
  "Usage: npm run test-synthesis -- --dataset=<datasetId> [--symbol=<symbolId>] " +
  "[--task-ids=<id,…|@file>] [--shard=<k>/<n>] [--limit=N] " +
  "[--provider=<id> --model=<id> --thinking=enabled --reasoning-effort=<e>] [--request-factor=<f>] " +
  "[--request-timeout=<ms>] [--llm-max-attempts=N] [--llm-backoff-base-ms=<ms>] " +
  "[--llm-backoff-max-ms=<ms>] [--no-after-build] [--dry-run] --out=<outDir>";

function gateResult(run: ScopedRun): GateRunResult {
  return {
    ok: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    execError: run.execError,
    execErrorKind: run.execErrorKind ?? null,
    stderrTail: run.execError ? run.stderr.slice(-2000) : null,
    failedTitles: failedTestTitles(run),
  };
}

/** Die Assertion-Einträge tragen den Testtitel vor dem ersten Doppelpunkt. */
function failedTestTitles(run: ScopedRun): string[] {
  return run.assertionFailures.map((entry) => entry.split(": ")[0]);
}

function readTreeFile(root: string, relative: string, label: string): string {
  return fs.readFileSync(resolveWithin(root, relative, label), "utf8");
}

function symbolIdentity(symbolId: string): { entryFile: string; entrySymbol: string } {
  const hash = symbolId.lastIndexOf("#");
  const colon = symbolId.indexOf(":");
  return {
    entryFile: hash >= 0 ? symbolId.slice(colon + 1, hash) : symbolId.slice(colon + 1),
    entrySymbol: hash >= 0 ? symbolId.slice(hash + 1) : symbolId,
  };
}

async function generateCandidateCode(options: {
  dryRun: boolean;
  runner: string;
  systemPrompt: string;
  userPrompt: string;
  rawDir: string;
  symbolId: string;
}): Promise<{
  code: string;
  responseModel: string | null;
  attempts: number;
  usage: CandidateManifest["llmUsage"];
}> {
  if (options.dryRun) {
    return {
      code: fixtureCandidateCode(options.runner),
      responseModel: null,
      attempts: 0,
      usage: null,
    };
  }
  const llm = createLlm(
    generator.model,
    new Logger(),
    {
      provider: generator.provider as any,
      temperature: GENERATOR_TEMPERATURE,
      samplingSeed: GENERATOR_SAMPLING_SEED,
      maxOutputTokens: GENERATOR_MAX_OUTPUT_TOKENS,
      thinking: generator.thinking,
      reasoningEffort: generator.reasoningEffort as any,
      requestTimeoutMs: generator.requestTimeoutMs,
      maxAttempts: generator.llmMaxAttempts,
      backoffBaseMs: generator.backoffBaseMs,
      ...(generator.backoffMaxMs !== undefined ? { backoffMaxMs: generator.backoffMaxMs } : {}),
    },
    options.rawDir,
  );
  let lastError: unknown;
  for (let attempt = 1; attempt <= GENERATION_ATTEMPTS; attempt++) {
    const output = await llm(options.systemPrompt, options.userPrompt, `testsynthese#${attempt}`);
    try {
      return {
        code: parseCandidateTestFile(output),
        responseModel: llm.callLog.at(-1)?.responseModel ?? null,
        attempts: attempt,
        usage: {
          calls: llm.usage.calls,
          inputTokens: llm.usage.inputTokens,
          outputTokens: llm.usage.outputTokens,
          totalTokens: llm.usage.totalTokens,
          reasoningTokens: llm.usage.reasoningTokens,
          attempts: attempt,
        },
      };
    } catch (error) {
      if (!(error instanceof SynthesisResponseError)) throw error;
      lastError = error;
      console.error(
        `[testsynthese] ${options.symbolId}: Versuch ${attempt}/${GENERATION_ATTEMPTS} unparsebar (${error.message})`,
      );
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Kandidatengenerierung ohne parsebare Antwort");
}

/**
 * Source-Kennzahl. Der Before-Stand besitzt keine eigene Dependency-Installation; wie im
 * Eligibility-Gate wird deshalb die Symbol-Closure im materialisierten Gold-Baum auf den
 * Before-Inhalt zurückgesetzt und die Kandidatendatei dort erneut ausgeführt.
 */
function runSourceCheck(options: {
  treeDir: string;
  beforeDir: string;
  plan: ReturnType<typeof detectTestPlan>;
  packageRoot: string;
  timeoutMs: number;
  symbol: SymbolOut;
  candidatePath: string;
}): SourceCheck {
  for (const pair of options.symbol.filePairs) {
    if (!pair.before) continue;
    const content = readTreeFile(options.beforeDir, pair.before, "Source-Datei");
    if (!writeInto(options.treeDir, pair.after, content)) {
      throw new Error(`Unsicherer Zielpfad in der Source-Kennzahl: ${pair.after}`);
    }
  }
  const run = runScoped(
    options.treeDir,
    options.plan,
    [options.candidatePath],
    options.timeoutMs,
    options.packageRoot,
  );
  return summarizeSourceCheck(gateResult(run), failedTestTitles(run));
}

function skipped(
  task: DatasetTask,
  status: SynthesisStatus,
  reason: string,
  original: CandidateManifest["original"],
): CandidateManifest {
  return {
    schemaVersion: TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
    dataset: task.datasetId,
    repo: task.symbol.repo,
    symbolId: task.symbol.symbolId,
    status,
    reason,
    candidate: null,
    original,
    generator: null,
    llmUsage: null,
    pruning: null,
    gate: { triageRuns: [], collectRuns: [], verdict: null },
    sourceCheck: null,
  };
}

async function synthesizeSymbol(options: {
  task: DatasetTask;
  workRoot: string;
  outRoot: string;
  dryRun: boolean;
  timeoutMs: number;
  buildAfter: boolean;
}): Promise<CandidateManifest> {
  const { task } = options;
  const artifactFile = eligibilityArtifactPath(
    task.dataRoot,
    task.symbol.repo,
    task.symbol.symbolId,
  );
  const artifact = readEligibilityArtifact(artifactFile);
  const originalNumTests = artifact?.goldCanary?.numTests ?? 0;
  const originalNumPassed = artifact?.goldCanary?.numPassed ?? 0;
  const original = {
    testFiles: artifact?.runtime.testFiles ?? task.symbol.testFiles,
    numTests: originalNumTests,
    numPassed: originalNumPassed,
  };
  if (!artifact || originalNumTests <= 0) {
    return skipped(
      task,
      "skipped-ineligible",
      artifact
        ? "Gold-Canary weist keine ausgeführten Original-Tests aus"
        : `Eligibility-Artefakt fehlt: ${artifactFile}`,
      original,
    );
  }

  const outputDir = symbolOutputDir(options.outRoot, task.datasetId, task.symbol.symbolId);
  const context = prepareSymbolWorkspace(task, options.workRoot);
  if (options.buildAfter) ensureBuiltAfterTree(task, options.workRoot);
  const plan = detectTestPlan(
    resolveWithin(context.afterDir, context.packageRoot, "Test-Paketroot"),
    context.document.runner as any,
  );
  if (plan.runner === "unknown") {
    throw new Error(`Kein strukturierter Test-Runner für ${task.symbol.repo} ermittelbar`);
  }
  if (!context.symbol.testFiles.length) {
    return skipped(task, "skipped-ineligible", "Symbol besitzt keine Testdateien", original);
  }

  const candidatePath = candidateTestPath(context.symbol.testFiles[0]);
  const t2Demand = t2TestDemand(originalNumTests);
  const requestedTests =
    generator.requestFactor === null
      ? requestedCandidateTests(originalNumTests)
      : requestedCandidateTestsWithFactor(originalNumTests, generator.requestFactor);
  const identity = symbolIdentity(context.symbol.id);
  const prompt = buildSynthesisPrompt({
    framework: context.document.framework ?? task.symbol.framework,
    symbolId: context.symbol.id,
    entryFile: identity.entryFile,
    entrySymbol: identity.entrySymbol,
    runner: plan.runner,
    candidatePath,
    requestedTests,
    sources: [
      ...context.symbol.afterFiles,
      ...(task.symbol.contextFiles ?? []).filter(
        (file) => !context.symbol.afterFiles.includes(file),
      ),
    ].map((file) => ({
      path: file,
      content: readTreeFile(context.afterDir, file, "Gold-Quelldatei"),
    })),
    existingTests: context.symbol.testFiles.map((file) => ({
      path: file,
      content: readTreeFile(context.afterDir, file, "Testdatei"),
    })),
  });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(
    path.join(outputDir, "prompt.txt"),
    `=== SYSTEM ===\n${prompt.systemPrompt}\n\n=== USER ===\n${prompt.userPrompt}\n`,
  );

  const generatedAt = new Date().toISOString();
  let generated;
  try {
    generated = await generateCandidateCode({
      dryRun: options.dryRun,
      runner: plan.runner,
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      rawDir: path.join(outputDir, "raw"),
      symbolId: context.symbol.id,
    });
  } catch (error) {
    return skipped(
      task,
      "generation-failed",
      error instanceof Error ? error.message : String(error),
      original,
    );
  }

  const provenance: CandidateProvenance = {
    provider: generator.provider,
    model: generator.model,
    responseModel: generated.responseModel,
    promptSha256: prompt.promptSha256,
    promptVersion: prompt.promptVersion,
    samplingSeed: GENERATOR_SAMPLING_SEED,
    temperature: GENERATOR_TEMPERATURE,
    ...(generator.thinking === "enabled"
      ? { thinking: "enabled", reasoningEffort: generator.reasoningEffort }
      : {}),
    generatedAt,
  };
  fs.writeFileSync(path.join(outputDir, "generated-candidate.txt"), generated.code);
  const snapshot = removeSnapshotTests(generated.code);
  const snapshotFilter = snapshot.removedTitles.length
    ? { removedTitles: snapshot.removedTitles }
    : null;
  if (snapshot.rejected) {
    return {
      ...skipped(task, "generation-failed", snapshot.rejected, original),
      generator: provenance,
      llmUsage: generated.usage,
      snapshotFilter,
    };
  }
  const candidateCode = withCandidateHeader(candidatePath, snapshot.code, provenance);
  const candidateArtifact = path.basename(candidatePath);
  fs.writeFileSync(path.join(outputDir, candidateArtifact), candidateCode);

  const treeDir = path.join(
    context.workdir,
    "test-synthesis-runs",
    path.basename(outputDir),
    "tree",
  );
  fs.rmSync(treeDir, { recursive: true, force: true });
  let collectRuns: GateCollectRun[] = [];
  let sourceCheck: SourceCheck | null = null;
  try {
    materializeTree(context.afterDir, treeDir);
    const placeCandidate = (code: string) => {
      if (!writeInto(treeDir, candidatePath, code)) {
        throw new Error(`Unsicherer Zielpfad der Kandidatendatei: ${candidatePath}`);
      }
    };
    placeCandidate(candidateCode);
    const triage = runTriageWithPruning({
      code: candidateCode,
      execute: (code) => {
        placeCandidate(code);
        return gateResult(
          runScoped(treeDir, plan, [candidatePath], options.timeoutMs, context.packageRoot),
        );
      },
    });
    if (triage.rounds.length) {
      console.error(
        `[testsynthese]   Pruning: ${triage.rounds
          .map((round) => `${round.removedTitles.length} entfernt -> ${round.remainingTests} Tests`)
          .join(", ")}`,
      );
    }
    // The cross-framework rule caps the accepted file at T2_TEST_CAP tests before the gate.
    const trimmed =
      generator.requestFactor === null || !triage.green
        ? null
        : trimToTestBudget(triage.code, T2_TEST_CAP);
    const trim =
      trimmed && trimmed.before !== trimmed.after
        ? { before: trimmed.before, after: trimmed.after }
        : null;
    const finalCode = trimmed?.code ?? triage.code;
    if (finalCode !== candidateCode)
      fs.writeFileSync(path.join(outputDir, candidateArtifact), finalCode);
    placeCandidate(finalCode);
    const pruning = triage.rounds.length
      ? { rounds: triage.rounds, originalSha256: sha256Bytes(candidateCode) }
      : null;
    const candidate = {
      executionPath: candidatePath,
      artifact: candidateArtifact,
      sha256: sha256Bytes(finalCode),
      requestedTests,
      t2Demand,
    };

    if (!triage.green) {
      const collectionFailed = triage.runs.some((run) => run.execErrorKind === "collection");
      const verdict = collectionFailed ? "collection-failed" : "flaky-or-red";
      return {
        schemaVersion: TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
        dataset: task.datasetId,
        repo: task.symbol.repo,
        symbolId: context.symbol.id,
        status: verdict,
        reason: triage.reason,
        candidate,
        original,
        generator: provenance,
        llmUsage: generated.usage,
        pruning,
        snapshotFilter,
        gate: { triageRuns: triage.runs, collectRuns: [], verdict },
        sourceCheck: null,
      };
    }

    collectRuns = collectGateRuns({
      execute: (testFiles) =>
        gateResult(runScoped(treeDir, plan, testFiles, options.timeoutMs, context.packageRoot)),
      originalTestFiles: context.symbol.testFiles,
      candidatePath,
    });
    const decision = evaluateGate({ runs: collectRuns, originalNumTests, originalNumPassed });
    if (decision.verdict === "passed") {
      sourceCheck = runSourceCheck({
        treeDir,
        beforeDir: context.beforeDir,
        plan,
        packageRoot: context.packageRoot,
        timeoutMs: options.timeoutMs,
        symbol: context.symbol,
        candidatePath,
      });
    }
    return {
      schemaVersion: TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
      dataset: task.datasetId,
      repo: task.symbol.repo,
      symbolId: context.symbol.id,
      status: decision.verdict,
      reason: decision.reason,
      candidate,
      original,
      generator: provenance,
      llmUsage: generated.usage,
      pruning,
      snapshotFilter,
      trim,
      gate: { triageRuns: triage.runs, collectRuns, verdict: decision.verdict },
      sourceCheck,
    };
  } finally {
    fs.rmSync(path.dirname(treeDir), { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const datasetId = flag("dataset");
  const outFlag = flag("out");
  if (hasFlag("help") || hasFlag("h") || !datasetId || !outFlag) {
    console.log(USAGE);
    if (!hasFlag("help") && !hasFlag("h")) process.exitCode = 1;
    return;
  }
  const dryRun = hasFlag("dry-run");
  const cfg = loadConfig({ workRoot: flag("work") });
  const outRoot = path.resolve(PKG_ROOT, outFlag);
  const timeoutMs = num("test-timeout") ?? TEST_TIMEOUT_MS_DEFAULT;
  generator.provider = flag("provider") ?? generator.provider;
  generator.model = flag("model") ?? generator.model;
  generator.thinking = flag("thinking") === "enabled" ? "enabled" : "disabled";
  generator.reasoningEffort = flag("reasoning-effort") ?? generator.reasoningEffort;
  const requestFactor = num("request-factor");
  if (requestFactor !== undefined && !(requestFactor > 0)) {
    throw new Error("--request-factor must be a positive number");
  }
  generator.requestFactor = requestFactor ?? null;
  generator.requestTimeoutMs = num("request-timeout") ?? generator.requestTimeoutMs;
  generator.llmMaxAttempts = num("llm-max-attempts") ?? generator.llmMaxAttempts;
  generator.backoffBaseMs = num("llm-backoff-base-ms") ?? generator.backoffBaseMs;
  generator.backoffMaxMs = num("llm-backoff-max-ms") ?? generator.backoffMaxMs;
  if (!dryRun) assertProviderEnvironment([generator.provider as any]);

  const symbolFilter = flag("symbol");
  const taskIdsFlag = flag("task-ids");
  const shardFlag = flag("shard");
  const limit = num("limit");
  let tasks = loadDatasetTasks(datasetId);
  if (symbolFilter) {
    tasks = tasks.filter(
      (task) => task.symbol.symbolId === symbolFilter || task.registrySymbolId === symbolFilter,
    );
    if (!tasks.length) throw new Error(`Symbol nicht im Datensatz: ${symbolFilter}`);
  }
  if (taskIdsFlag) {
    const listed = (
      taskIdsFlag.startsWith("@") ? fs.readFileSync(taskIdsFlag.slice(1), "utf8") : taskIdsFlag
    )
      .split(/[\s,]+/)
      .filter(Boolean);
    const known = new Map(
      tasks.map((task) => [taskIdFor(task.symbol.repo, task.symbol.symbolId), task]),
    );
    const missing = listed.filter((id) => !known.has(id));
    if (missing.length) throw new Error(`Task ids not in the dataset: ${missing.join(", ")}`);
    const wanted = new Set(listed);
    tasks = tasks.filter((task) => wanted.has(taskIdFor(task.symbol.repo, task.symbol.symbolId)));
  }
  const shard = shardFlag ? parseShard(shardFlag) : null;
  if (shard) tasks = shardByRepository(tasks, (task) => task.symbol.repo, shard);
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit muss ganzzahlig >=1 sein");
    tasks = tasks.slice(0, limit);
  }

  const manifests: CandidateManifest[] = [];
  for (const [index, task] of tasks.entries()) {
    console.error(
      `[testsynthese] ${index + 1}/${tasks.length} ${task.symbol.repo} :: ${task.symbol.symbolId}`,
    );
    let manifest: CandidateManifest;
    try {
      manifest = await synthesizeSymbol({
        task,
        workRoot: cfg.workRoot,
        outRoot,
        dryRun,
        timeoutMs,
        buildAfter: !hasFlag("no-after-build"),
      });
    } catch (error) {
      manifest = skipped(
        task,
        "workspace-error",
        error instanceof Error ? error.message : String(error),
        { testFiles: task.symbol.testFiles, numTests: 0, numPassed: 0 },
      );
    }
    const directory = symbolOutputDir(outRoot, task.datasetId, task.symbol.symbolId);
    fs.mkdirSync(directory, { recursive: true });
    writeCandidateManifest(directory, manifest);
    manifests.push(manifest);
    console.error(
      `[testsynthese]   ${manifest.status}${manifest.reason ? ` (${manifest.reason})` : ""}`,
    );
  }

  const summary = buildDatasetSummary({
    dataset: datasetId,
    generatedAt: new Date().toISOString(),
    manifests,
  });
  const summaryFile = writeDatasetSummary(
    outRoot,
    summary,
    shard ? `summary.shard-${shard.index}-of-${shard.count}.json` : undefined,
  );
  console.error(
    `[testsynthese] passed=${summary.counts.passed} flaky-or-red=${summary.counts["flaky-or-red"]} ` +
      `collection-failed=${summary.counts["collection-failed"]} generation-failed=${summary.counts["generation-failed"]} ` +
      `skipped=${summary.counts["skipped-ineligible"]} workspace-error=${summary.counts["workspace-error"]} -> ${summaryFile}`,
  );
}

main().catch((error) => {
  console.error(`[testsynthese] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
