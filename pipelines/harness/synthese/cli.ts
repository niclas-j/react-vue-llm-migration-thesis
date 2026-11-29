/**
 * Quellseiten-Synthese verborgener Zusatztests für versiegelte Cross-Framework-Tasks.
 *
 * Usage:
 *   npm run synthese -- --bundle=<bündel> --tasks=<datei mit sealIds> --checkouts=<dir>
 *     --work=<dir> --out=<dir> [--provider=<id> --model=<id> --thinking=enabled
 *     --reasoning-effort=<e> --maxout=N] [--concurrency=4] [--dry-run] [--prompt-only]
 *     [--resume] [--retry-status=<status,…>] [--baseline-only] [--browser-projects]
 *
 * Testläufe sind synchron. Parallelität entsteht deshalb über Kindprozesse: je Repository ein
 * Kind mit eigener Arbeitskopie; nur der Elternprozess schreibt `summary.json`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { flag, hasFlag, num } from "../../experiment-core/src/cli-args.js";
import {
  readJsonFile,
  readJsonFileIfExists,
  writeJsonAtomic,
} from "../../experiment-core/src/fs.js";
import { Logger } from "../../experiment-core/src/io.js";
import {
  LlmProviderTerminalError,
  assertProviderEnvironment,
  createLlm,
  type LlmUsageTotals,
} from "../../experiment-core/src/llm.js";
import { detectRunner } from "../../extractor/src/pm.js";
import { jestDiscoversTestFile } from "../../extractor/src/source-test-run.js";
import { fixtureCandidateCode } from "../../version-harness/src/test-synthesis/fixtures/candidate-fixture.js";
import type { SynthesisLlmUsage } from "../../version-harness/src/test-synthesis/manifest.js";
import { candidateTestPath } from "../../version-harness/src/test-synthesis/placement.js";
import {
  SynthesisResponseError,
  parseCandidateTestFile,
} from "../../version-harness/src/test-synthesis/response.js";
import {
  baselineEntry,
  buildBaselineOnlySummary,
  formatBaselineLine,
  workspaceErrorEntry,
  type BaselineOnlyEntry,
} from "./baseline-only.js";
import { loadFrameworkSynthTasks, type FrameworkSynthTask } from "./framework-dataset.js";
import { parseRetryStatuses, planTask, type TaskPlan } from "./plan.js";
import {
  FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION,
  buildFrameworkSynthesisPrompt,
} from "./prompt.js";
import {
  freeGigabytes,
  prepareSourceWorkspace,
  releaseSourceWorkspace,
  baselineWithNodeFallback,
  workspaceKey,
  type SourceWorkspace,
} from "./source-workspace.js";
import {
  CandidateGenerationError,
  DEFAULT_REQUEST_FACTOR,
  buildFrameworkSummary,
  emptyManifest,
  baselineRedReason,
  baselineWithBrowserProjects,
  isGreenBaseline,
  requestedFrameworkTests,
  synthesizeFrameworkTask,
  type FrameworkCandidateManifest,
  type GenerateCandidate,
  type GeneratorSettings,
  type SourceRunResult,
  type SynthesisExecutor,
  type WorkspaceNotes,
} from "./synthesize.js";

const USAGE =
  "Usage: npm run synthese -- --bundle=<bündel> --tasks=<datei> --checkouts=<dir> --work=<dir> " +
  "[--out=<dir>] [--provider=<id> --model=<id> --thinking=enabled --reasoning-effort=<e> --maxout=N] " +
  "[--llm-max-attempts=8 --llm-backoff-base-ms=5000 --llm-backoff-max-ms=120000 " +
  "--request-timeout=840000] [--min-free-gb=25] [--concurrency=4] [--request-factor=1.4] " +
  "[--test-timeout=300] [--run-timeout-ms=<ms>] [--max-heap-mb=1024] " +
  "[--browser-projects] " +
  "[--dry-run] [--prompt-only] [--resume] [--retry-status=<status,…>] [--baseline-only]\n" +
  "--browser-projects: Vitest-Projekte im Browser-Mode laufen mit, wenn die Baseline damit grün " +
  "ist; lädt die Browser über das Playwright des Repositories (PLAYWRIGHT_BROWSERS_PATH).\n" +
  "--baseline-only: nur Arbeitskopie und Baseline-Lauf, kein Modell, keine Manifeste; eine Zeile " +
  "je Task nach stdout und <work>/baseline-only.json (--out entfällt).";

const GENERATOR_TEMPERATURE = 0.6;
const GENERATOR_SAMPLING_SEED = 20260824;
const PARSE_ATTEMPTS = 3;

function log(message: string): void {
  console.error(`[synthese] ${message}`);
}

function readTaskList(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function usageOf(usage: LlmUsageTotals, attempts: number): SynthesisLlmUsage {
  return {
    calls: usage.calls,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    attempts,
  };
}

function modelGenerator(
  settings: GeneratorSettings,
  llmOptions: {
    maxOutputTokens: number;
    requestTimeoutMs: number;
    maxAttempts: number;
    backoffBaseMs: number;
    backoffMaxMs: number;
  },
): GenerateCandidate {
  return async ({ prompt, rawDir, sealId }) => {
    const llm = createLlm(
      settings.model,
      new Logger(),
      {
        provider: settings.provider as any,
        temperature: settings.temperature,
        samplingSeed: settings.samplingSeed,
        thinking: settings.thinking,
        reasoningEffort: settings.reasoningEffort as any,
        ...llmOptions,
      },
      rawDir,
    );
    let lastMessage = "Kandidatengenerierung ohne parsebare Antwort";
    for (let attempt = 1; attempt <= PARSE_ATTEMPTS; attempt++) {
      let output: string;
      try {
        output = await llm(prompt.systemPrompt, prompt.userPrompt, `zusatztests#${attempt}`);
      } catch (error) {
        throw new CandidateGenerationError(
          error instanceof Error ? error.message : String(error),
          error instanceof LlmProviderTerminalError && error.finishReason === "content_filter",
          usageOf(llm.usage, attempt),
        );
      }
      try {
        return {
          code: parseCandidateTestFile(output),
          responseModel: llm.callLog.at(-1)?.responseModel ?? null,
          attempts: attempt,
          usage: usageOf(llm.usage, attempt),
        };
      } catch (error) {
        if (!(error instanceof SynthesisResponseError)) throw error;
        lastMessage = error.message;
        log(`${sealId}: Antwort ${attempt}/${PARSE_ATTEMPTS} unparsebar (${error.message})`);
      }
    }
    throw new CandidateGenerationError(lastMessage, false, usageOf(llm.usage, PARSE_ATTEMPTS));
  };
}

const fixtureGenerator: GenerateCandidate = async ({ runner }) => ({
  code: fixtureCandidateCode(runner),
  responseModel: null,
  attempts: 0,
  usage: null,
});

function gateResult(run: ReturnType<SourceWorkspace["run"]>): SourceRunResult {
  return {
    scriptFlags: run.scriptFlags,
    launcher: run.launcher,
    scriptEnv: run.scriptEnv,
    excludedProjects: run.excludedProjects,
    browserProjects: run.browserProjects,
    ok: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    execError: run.execError,
    execErrorKind: run.execErrorKind,
    stderrTail: run.execError ? run.stderrTail : (run.noTestsTail ?? null),
    failedTitles: run.failedTitles,
  };
}

interface RunLimits {
  /** Zeitlimit des Baseline-Laufs und Rückfallwert ohne eigenes Limit. */
  baselineTimeoutMs: number;
  maxHeapMb: number;
  /** Vitest-Projekte im Browser-Mode mitlaufen lassen, wenn die Baseline damit grün ist. */
  browserProjects: boolean;
}

function executorFor(workspace: SourceWorkspace, limits: RunLimits): SynthesisExecutor {
  const resolve = (relativePath: string): string => {
    const full = path.resolve(workspace.packageDir, relativePath);
    if (!full.startsWith(`${workspace.packageDir}${path.sep}`)) {
      throw new Error(`Unsicherer Pfad der Kandidatendatei: ${relativePath}`);
    }
    return full;
  };
  const run: SynthesisExecutor["run"] = (files, options) =>
    gateResult(
      workspace.run(files, Math.ceil((options?.timeoutMs ?? limits.baselineTimeoutMs) / 1000), {
        testNamePattern: options?.testNamePattern,
        maxOldSpaceMb: limits.maxHeapMb,
      }),
    );
  const settleBaseline = (
    task: FrameworkSynthTask,
    options?: { timeoutMs?: number },
  ): SourceRunResult => {
    const settled = baselineWithNodeFallback({
      suiteGreen: task.qualificationSuiteGreen,
      nodeMajor: workspace.nodeMajor,
      repositoryNodeMajor: workspace.repositoryNodeMajor,
      run: (nodeMajor) => {
        workspace.nodeMajor = nodeMajor;
        return run(
          task.sourceTests.map((file) => file.path),
          options,
        );
      },
      green: isGreenBaseline,
    });
    workspace.nodeMajor = settled.nodeMajor;
    if (settled.fallbackFrom === null || settled.nodeMajor === null) return settled.result;
    workspace.nodeFallbackFrom = settled.fallbackFrom;
    log(
      `${task.sealId}: unter Node ${settled.fallbackFrom} lädt kein Test, Läufe unter Node ${settled.nodeMajor}`,
    );
    return {
      ...settled.result,
      nodeFallback: { from: settled.fallbackFrom, to: settled.nodeMajor },
    };
  };
  return {
    runner: workspace.runner,
    run,
    runBaseline: (task, options) =>
      baselineWithBrowserProjects({
        enabled: limits.browserProjects,
        run: (include) => {
          workspace.browserProjects = include;
          const result = settleBaseline(task, options);
          if (include) {
            log(
              `${task.sealId}: Baseline mit Browser-Projekten ` +
                (isGreenBaseline(result)
                  ? `grün (${result.numTests} Tests)`
                  : `nicht grün, bleibt beim Ausschluss: ${baselineRedReason(result).slice(0, 1500)}`),
            );
          }
          return result;
        },
        prepareBrowsers: () => {
          const ready = workspace.prepareBrowsers();
          if (!ready) log(`${task.sealId}: Playwright-Browser nicht ladbar, Projekte bleiben aus`);
          return ready;
        },
      }),
    writeCandidate: (relativePath, code) => {
      const full = resolve(relativePath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, code);
    },
    removeCandidate: (relativePath) => fs.rmSync(resolve(relativePath), { force: true }),
    ...(workspace.runner === "jest"
      ? {
          discovers: (relativePath: string) =>
            jestDiscoversTestFile(workspace.packageDir, relativePath, {
              nodeMajor: workspace.nodeMajor,
            }),
        }
      : {}),
  };
}

function writePromptOnly(
  task: FrameworkSynthTask,
  checkoutRoot: string,
  outRoot: string,
  requestFactor: number,
): void {
  let runner = "unbekannt";
  try {
    runner = detectRunner(path.join(checkoutRoot, workspaceKey(task), task.packageRoot));
  } catch {
    /* ohne erkennbaren Runner bleibt der Prompt lesbar */
  }
  const prompt = buildFrameworkSynthesisPrompt({
    task,
    runner,
    candidatePath: candidateTestPath(task.sourceTests[0].path),
    requestedTests: requestedFrameworkTests(task.numOriginalTests, requestFactor),
  });
  const directory = path.join(outRoot, task.sealId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "prompt.txt"),
    `=== SYSTEM ===\n${prompt.systemPrompt}\n\n=== USER ===\n${prompt.userPrompt}\n`,
  );
  log(`${task.sealId}: prompt.txt (${prompt.userPrompt.length} Zeichen)`);
}

interface RunContext {
  tasks: FrameworkSynthTask[];
  outRoot: string;
  workRoot: string;
  checkoutRoot: string;
  minFreeGb: number;
  requestFactor: number;
  plan: (task: FrameworkSynthTask) => TaskPlan;
  manifestFile: (task: FrameworkSynthTask) => string;
}

function groupByWorkspace(tasks: FrameworkSynthTask[]): Map<string, FrameworkSynthTask[]> {
  const groups = new Map<string, FrameworkSynthTask[]>();
  for (const task of tasks) {
    const key = workspaceKey(task);
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  return groups;
}

function workspaceNotes(workspace: SourceWorkspace): WorkspaceNotes {
  return {
    nodeMajor: workspace.nodeMajor,
    ...(workspace.nodeFallbackFrom === null
      ? {}
      : { nodeFallbackFrom: workspace.nodeFallbackFrom }),
    ...(workspace.installNodeMajor === null
      ? {}
      : { installNodeMajor: workspace.installNodeMajor }),
    ...(workspace.submodules.length ? { submodules: [...workspace.submodules] } : {}),
    restoredLockfile: workspace.lockfiles.restored,
    missingLockfile: workspace.lockfiles.missing,
  };
}

function printBaselineLine(entry: BaselineOnlyEntry): void {
  process.stdout.write(`${formatBaselineLine(entry)}\n`);
}

function baselineResultFile(workRoot: string, sealId: string): string {
  return path.join(workRoot, ".baseline-only", `${sealId}.json`);
}

/** Nur Arbeitskopie und Baseline je Task; Ergebnis als Zeile nach stdout und als Datei für den Elternprozess. */
function runBaselineOnlySerially(context: RunContext, limits: RunLimits): void {
  const record = (entry: BaselineOnlyEntry) => {
    const file = baselineResultFile(context.workRoot, entry.sealId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, entry);
    printBaselineLine(entry);
  };
  for (const [key, group] of groupByWorkspace(context.tasks)) {
    let workspace: SourceWorkspace | null = null;
    try {
      try {
        log(`${key}: Arbeitskopie …`);
        workspace = prepareSourceWorkspace(group[0], context);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const task of group) record(workspaceErrorEntry(task, reason));
        continue;
      }
      const executor = executorFor(workspace, limits);
      for (const task of group) {
        try {
          prepareSourceWorkspace(task, context);
          const started = Date.now();
          const baseline = executor.runBaseline!(task, { timeoutMs: limits.baselineTimeoutMs });
          const info = {
            runner: workspace.runner,
            installMs: workspace.installMs,
            ...workspaceNotes(workspace),
          };
          record(baselineEntry(task, info, baseline, Date.now() - started));
        } catch (error) {
          record(workspaceErrorEntry(task, error instanceof Error ? error.message : String(error)));
        }
      }
    } finally {
      if (workspace) releaseSourceWorkspace(workspace);
    }
  }
}

/** Arbeitet die Tasks seriell ab, je Repository in einer Arbeitskopie; schreibt nur Manifeste. */
async function runTasksSerially(
  context: RunContext,
  options: {
    generate: GenerateCandidate;
    settings: GeneratorSettings;
    limits: RunLimits;
    runTimeoutMs: number | undefined;
  },
): Promise<void> {
  const promptVersion = FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION;
  const record = (task: FrameworkSynthTask, manifest: FrameworkCandidateManifest) => {
    fs.mkdirSync(path.dirname(context.manifestFile(task)), { recursive: true });
    writeJsonAtomic(context.manifestFile(task), manifest);
    const reason = manifest.reason ? ` (${manifest.reason.split("\n")[0]})` : "";
    log(`${task.sealId}: ${manifest.status}${reason}`);
  };
  for (const [key, group] of groupByWorkspace(context.tasks)) {
    const pending = group.flatMap((task) => {
      const plan = context.plan(task);
      return plan.action === "run" ? [{ task, reuse: plan.reuse }] : [];
    });
    if (!pending.length) continue;
    let workspace: SourceWorkspace | null = null;
    try {
      try {
        log(`${key}: Arbeitskopie …`);
        workspace = prepareSourceWorkspace(pending[0].task, context);
        log(
          `${key}: Runner ${workspace.runner}, Installation ${Math.round(workspace.installMs / 1000)} s`,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const { task } of pending) {
          record(
            task,
            emptyManifest(task, "workspace-error", reason, promptVersion, context.requestFactor),
          );
        }
        continue;
      }
      const executor = executorFor(workspace, options.limits);
      for (const { task, reuse } of pending) {
        log(`${task.sealId}: Start${reuse ? " (gespeicherter Kandidat)" : ""}`);
        let manifest: FrameworkCandidateManifest;
        try {
          prepareSourceWorkspace(task, context);
          manifest = await synthesizeFrameworkTask({
            task,
            executor,
            generate: options.generate,
            generator: options.settings,
            outputDir: path.join(context.outRoot, task.sealId),
            installMs: workspace.installMs,
            promptVersion,
            requestFactor: context.requestFactor,
            baselineTimeoutMs: options.limits.baselineTimeoutMs,
            runTimeoutMs: options.runTimeoutMs,
            reuse,
            workspace: workspaceNotes(workspace),
          });
        } catch (error) {
          manifest = emptyManifest(
            task,
            "workspace-error",
            error instanceof Error ? error.message : String(error),
            promptVersion,
            context.requestFactor,
          );
        }
        record(task, manifest);
      }
    } finally {
      if (workspace) releaseSourceWorkspace(workspace);
    }
  }
}

function runChild(taskFile: string): Promise<number | null> {
  const forwarded = process.argv
    .slice(2)
    .filter((arg) => !arg.startsWith("--tasks=") && !arg.startsWith("--concurrency="));
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1], ...forwarded, `--tasks=${taskFile}`, "--child"],
      { stdio: "inherit" },
    );
    child.on("error", () => resolve(null));
    child.on("exit", (code) => resolve(code));
  });
}

interface WorkGroup {
  key: string;
  pending: FrameworkSynthTask[];
}

/**
 * Verteilt die Repositories auf Kindprozesse. `collect` liest nach jedem Kind dessen Ergebnisse;
 * Rückgabe ist der Abbruchgrund, wenn der freie Platz nicht mehr reicht.
 */
async function runGroupsInChildren(
  context: RunContext,
  queue: WorkGroup[],
  concurrency: number,
  collect: (group: WorkGroup, exitCode: number | null, childStarted: number) => void,
): Promise<string | null> {
  let aborted: string | null = null;
  const groupDir = path.join(context.workRoot, ".gruppen");
  fs.mkdirSync(groupDir, { recursive: true });
  const worker = async (): Promise<void> => {
    while (!aborted) {
      const next = queue.shift();
      if (!next) return;
      const free = freeGigabytes(context.workRoot);
      if (free < context.minFreeGb) {
        aborted = `Freier Platz unter ${context.workRoot}: ${free.toFixed(1)} GB < ${context.minFreeGb} GB`;
        log(`Abbruch: ${aborted}`);
        return;
      }
      const taskFile = path.join(groupDir, `${next.key}.txt`);
      fs.writeFileSync(taskFile, `${next.pending.map((task) => task.sealId).join("\n")}\n`);
      const childStarted = Date.now();
      const exitCode = await runChild(taskFile);
      fs.rmSync(taskFile, { force: true });
      collect(next, exitCode, childStarted);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  fs.rmSync(groupDir, { recursive: true, force: true });
  return aborted;
}

/** Vorprüfung: sammelt die Ergebnisse der Kindprozesse und schreibt `<work>/baseline-only.json`. */
async function runBaselineOnlyParallel(
  context: RunContext,
  options: { concurrency: number; bundleName: string },
): Promise<void> {
  const started = Date.now();
  const entries = new Map<string, BaselineOnlyEntry>();
  const queue = [...groupByWorkspace(context.tasks)].map(([key, pending]) => ({ key, pending }));
  const resultDir = path.dirname(baselineResultFile(context.workRoot, "x"));
  fs.rmSync(resultDir, { recursive: true, force: true });
  const aborted = await runGroupsInChildren(
    context,
    queue,
    options.concurrency,
    (group, exitCode) => {
      for (const task of group.pending) {
        const file = baselineResultFile(context.workRoot, task.sealId);
        if (fs.existsSync(file)) {
          entries.set(task.sealId, readJsonFile<BaselineOnlyEntry>(file));
          continue;
        }
        const failed = workspaceErrorEntry(
          task,
          `Kindprozess endete ohne Ergebnis (Exit ${exitCode})`,
        );
        entries.set(task.sealId, failed);
        printBaselineLine(failed);
      }
    },
  );
  fs.rmSync(resultDir, { recursive: true, force: true });
  const summary = buildBaselineOnlySummary({
    dataset: context.tasks[0]?.datasetId ?? options.bundleName,
    generatedAt: new Date().toISOString(),
    entries: context.tasks.flatMap((task) => entries.get(task.sealId) ?? []),
    aborted,
    wallMs: Date.now() - started,
    concurrency: options.concurrency,
  });
  const summaryFile = path.join(context.workRoot, "baseline-only.json");
  writeJsonAtomic(summaryFile, summary);
  log(
    `Baseline: ok=${summary.counts.ok} workspace-error=${summary.counts["workspace-error"]} ` +
      `source-baseline-red=${summary.counts["source-baseline-red"]} von ${context.tasks.length}` +
      ` · Wanduhr ${Math.round((summary.wallMs ?? 0) / 1000)} s -> ${summaryFile}`,
  );
  if (aborted) process.exitCode = 2;
}

/** Verteilt die Repositories auf Kindprozesse und schreibt als einziger die Zusammenfassung. */
async function runParallel(
  context: RunContext,
  options: { concurrency: number; bundleName: string },
): Promise<void> {
  const started = Date.now();
  const promptVersion = FRAMEWORK_SOURCE_SYNTHESIS_PROMPT_VERSION;
  const manifests = new Map<string, FrameworkCandidateManifest>();
  const queue: WorkGroup[] = [];
  for (const [key, group] of groupByWorkspace(context.tasks)) {
    const pending: FrameworkSynthTask[] = [];
    for (const task of group) {
      const plan = context.plan(task);
      if (plan.action === "skip") {
        manifests.set(task.sealId, plan.previous);
        log(`${task.sealId}: übersprungen (${plan.previous.status})`);
      } else {
        pending.push(task);
      }
    }
    if (pending.length) queue.push({ key, pending });
  }

  let aborted: string | null = null;
  const writeSummary = () => {
    const summary = buildFrameworkSummary({
      dataset: context.tasks[0]?.datasetId ?? options.bundleName,
      generatedAt: new Date().toISOString(),
      promptVersion,
      manifests: context.tasks.flatMap((task) => manifests.get(task.sealId) ?? []),
      aborted,
      wallMs: Date.now() - started,
      concurrency: options.concurrency,
    });
    writeJsonAtomic(path.join(context.outRoot, "summary.json"), summary);
    return summary;
  };

  aborted = await runGroupsInChildren(
    context,
    queue,
    options.concurrency,
    (group, exitCode, childStarted) => {
      for (const task of group.pending) {
        const file = context.manifestFile(task);
        const fresh = fs.existsSync(file) && fs.statSync(file).mtimeMs >= childStarted - 1000;
        const manifest = fresh ? readJsonFileIfExists<FrameworkCandidateManifest>(file) : null;
        if (manifest) {
          manifests.set(task.sealId, manifest);
          continue;
        }
        const failed = emptyManifest(
          task,
          "workspace-error",
          `Kindprozess endete ohne Manifest (Exit ${exitCode})`,
          promptVersion,
          context.requestFactor,
        );
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeJsonAtomic(file, failed);
        manifests.set(task.sealId, failed);
        log(`${task.sealId}: workspace-error (${failed.reason})`);
      }
      writeSummary();
    },
  );

  const summary = writeSummary();
  log(
    Object.entries(summary.counts)
      .map(([status, count]) => `${status}=${count}`)
      .join(" ") +
      ` · Aufrufe=${summary.totals.llmCalls} Tokens ein/aus=${summary.totals.inputTokens}/${summary.totals.outputTokens}` +
      ` · Wanduhr ${Math.round((summary.wallMs ?? 0) / 1000)} s` +
      ` -> ${path.join(context.outRoot, "summary.json")}`,
  );
  if (aborted) process.exitCode = 2;
}

async function main(): Promise<void> {
  const bundleFlag = flag("bundle");
  const tasksFlag = flag("tasks");
  const checkoutsFlag = flag("checkouts");
  const workFlag = flag("work");
  const outFlag = flag("out");
  const baselineOnly = hasFlag("baseline-only");
  if (
    hasFlag("help") ||
    !bundleFlag ||
    !tasksFlag ||
    !checkoutsFlag ||
    !workFlag ||
    (!outFlag && !baselineOnly)
  ) {
    console.log(USAGE);
    if (!hasFlag("help")) process.exitCode = 1;
    return;
  }
  const workRoot = path.resolve(workFlag);
  if (workRoot === "/tmp" || workRoot.startsWith("/tmp/")) {
    throw new Error("--work darf nicht unter /tmp liegen");
  }
  // Die Vorprüfung schreibt nichts nach --out; der Pfad bleibt nur als Platzhalter im Kontext.
  const outRoot = path.resolve(outFlag ?? path.join(workRoot, ".kein-out"));
  const checkoutRoot = path.resolve(checkoutsFlag);
  const dryRun = hasFlag("dry-run");
  const promptOnly = hasFlag("prompt-only");
  const isChild = hasFlag("child");
  const retryStatuses = parseRetryStatuses(flag("retry-status"));
  const resume = hasFlag("resume");
  const requestFactor = num("request-factor") ?? DEFAULT_REQUEST_FACTOR;
  if (requestFactor <= 0) throw new Error("--request-factor muss größer als 0 sein");
  const settings: GeneratorSettings = {
    provider: flag("provider") ?? "openai-compatible",
    model: flag("model") ?? "",
    temperature: GENERATOR_TEMPERATURE,
    samplingSeed: GENERATOR_SAMPLING_SEED,
    thinking: flag("thinking") === "enabled" ? "enabled" : "disabled",
    reasoningEffort: flag("reasoning-effort") ?? "low",
  };
  if (dryRun) {
    settings.provider = "dry-run";
    settings.model = "fixture";
  } else if (!promptOnly && !baselineOnly) {
    if (!settings.model) throw new Error("--model=<id> ist Pflicht");
    assertProviderEnvironment([settings.provider as any]);
  }

  const tasks = loadFrameworkSynthTasks(path.resolve(bundleFlag), {
    sealIds: readTaskList(tasksFlag),
  });
  const limits: RunLimits = {
    baselineTimeoutMs: (num("test-timeout") ?? 300) * 1000,
    maxHeapMb: num("max-heap-mb") ?? 1024,
    browserProjects: hasFlag("browser-projects"),
  };
  if (baselineOnly) {
    // stdout trägt nur die Ergebniszeilen; die Installationsmeldungen des Extraktors gehen nach stderr.
    console.log = (...args: unknown[]) => console.error(...args);
    const context: RunContext = {
      tasks,
      outRoot,
      workRoot,
      checkoutRoot,
      minFreeGb: num("min-free-gb") ?? 25,
      requestFactor,
      plan: () => ({ action: "run", reuse: null }),
      manifestFile: () => "",
    };
    if (isChild) runBaselineOnlySerially(context, limits);
    else {
      await runBaselineOnlyParallel(context, {
        concurrency: num("concurrency") ?? 4,
        bundleName: path.basename(bundleFlag),
      });
    }
    return;
  }
  fs.mkdirSync(outRoot, { recursive: true });
  if (promptOnly) {
    for (const task of tasks) writePromptOnly(task, checkoutRoot, outRoot, requestFactor);
    return;
  }

  const context: RunContext = {
    tasks,
    outRoot,
    workRoot,
    checkoutRoot,
    minFreeGb: num("min-free-gb") ?? 25,
    requestFactor,
    plan: (task) => planTask(path.join(outRoot, task.sealId), { resume, retryStatuses }),
    manifestFile: (task) => path.join(outRoot, task.sealId, "manifest.json"),
  };
  if (!isChild) {
    await runParallel(context, {
      concurrency: num("concurrency") ?? 4,
      bundleName: path.basename(bundleFlag),
    });
    return;
  }
  await runTasksSerially(context, {
    generate: dryRun
      ? fixtureGenerator
      : modelGenerator(settings, {
          maxOutputTokens: num("maxout") ?? 32_768,
          requestTimeoutMs: num("request-timeout") ?? 840_000,
          maxAttempts: num("llm-max-attempts") ?? 8,
          backoffBaseMs: num("llm-backoff-base-ms") ?? 5000,
          backoffMaxMs: num("llm-backoff-max-ms") ?? 120_000,
        }),
    settings,
    limits,
    runTimeoutMs: num("run-timeout-ms"),
  });
}

main().catch((error) => {
  console.error(`[synthese] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
