/**
 * Gold re-check of a packaged version dataset inside its image, without any model call: the
 * reference implementation (after tree) runs `repeats` times, the unchanged before sources once as
 * the baseline, and the per-round typecheck plan once on the after tree. A task is usable when its
 * gold runs are stable, green and within the test-run limits, its baseline is red in the image and
 * its typecheck is clean or has no plan. The output feeds `ma corpus create --exclude-symbols`;
 * infrastructure errors are kept apart in `gold-check-errors.json`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  parseMigrationCorpus,
  parseMigrationSymbolInventory,
  parseMigrationTask,
  rawSymbolId,
  resolveInside,
  stableJsonSha256,
  writeJsonAtomic,
  type MigrationTaskManifest,
} from "../../experiment-core/src/index.js";
import {
  verifyDatasetBundle,
  type DatasetBundleManifest,
} from "../../experiment-core/src/dataset-bundle.js";
import type { VersionMigrationPromptTemplate } from "../../version-harness/src/migration-prompt.js";
import {
  classifyBaselineRedKind,
  type BaselineRedKind,
} from "../../version-harness/src/red-kind.js";
import { writeInto, type ScopedRun } from "../../version-harness/src/run.js";
import type { StallDetection } from "../../experiment-core/src/child-process.js";
import type { InfrastructureFailureKind } from "../../experiment-core/src/infrastructure.js";
import { compileVersionTasks } from "./experiment-plan.js";
import {
  modelFreeRuntimeEnvironment,
  prepareJobWorkspace,
  protectedFilesIntact,
  runPool,
  runStaticChecks,
} from "./job-workspace.js";
import {
  DEFAULT_RE_EXEC_DEPENDENCIES,
  RE_EXEC_MAX_HEAP_MB_DEFAULT,
  type ReExecDependencies,
} from "./re-exec.js";
import { RE_EXEC_IMAGE_ID_ENV } from "./re-exec-reuse.js";
import { withProcessEnvironment } from "./run-support.js";
import { preScriptInvocation, type PreScriptResult } from "./solution-checks.js";
import { safeId } from "./task-compilers.js";
import {
  isTypecheckConfigDiagnostic,
  scopeTypecheckToSolution,
  typecheckDiagnostics,
  workspaceRelativeDiagnosticPath,
  type ScopedTypecheckDiagnostic,
} from "./typecheck-scope.js";

export const GOLD_CHECK_SCHEMA = "version-gold-check-v2";
export const GOLD_CHECK_EXCLUSIONS_SCHEMA = "version-gold-check-exclusions-v2";
export const GOLD_CHECK_ERRORS_SCHEMA = "version-gold-check-errors-v1";
export const GOLD_CHECK_REPEATS_DEFAULT = 3;
export const GOLD_CHECK_TEST_RUN_TIMEOUT_MS_DEFAULT = 120_000;
export const GOLD_CHECK_TEST_RUN_STALL_MS_DEFAULT = 30_000;
const DIAGNOSTIC_CAP = 4000;
const TYPECHECK_DIAGNOSTICS_KEPT = 20;

/** The prompts of compiled tasks are never sent; the compiler only needs a valid template. */
export const GOLD_CHECK_PROMPT_TEMPLATE: VersionMigrationPromptTemplate = {
  schemaVersion: "version-migration-prompt-v1",
  name: "gold-check",
  description: "Model-free gold re-check; prompts are not used.",
  system: "{{FRAMEWORK}} {{FROM_MAJOR}} {{TO_MAJOR}}",
  initial:
    "{{FRAMEWORK}} {{FROM_MAJOR}} {{TO_MAJOR}} {{STAGE}} {{ENTRY_FILE}} {{ENTRY_SYMBOL}} " +
    "{{DEPENDENCY_BLOCK}} {{SOURCE_BLOCKS}} {{READONLY_FILES_BLOCK}} {{EXPORTS_BLOCK}} {{SYNTHESIZED_TESTS_BLOCK}}",
  retryStatic: "{{ERROR}} {{CURRENT_FILES}}",
  retryAssertion: "{{FAILURES}} {{CURRENT_FILES}}",
};

export type GoldCheckJobKind = "gold" | "baseline" | "typecheck";

export interface GoldCheckTask {
  taskId: string;
  /** Inventory id (`<datasetId>:<hash>`), the form `--exclude-symbols` matches. */
  symbolId: string;
  repo: string;
  rawSymbolId: string;
  direction: string;
  /** Source dataset of the symbol inside the corpus (`versionCorpora[].datasetId`). */
  datasetId: string;
}

export interface GoldCheckJob {
  jobId: number;
  taskId: string;
  kind: GoldCheckJobKind;
  /** 1-based repeat of the gold run; always 1 for the baseline and the typecheck. */
  repeat: number;
}

export type GoldCheckLimitHit = "timeout" | "stall";

export interface GoldCheckRun {
  jobId: number;
  kind: GoldCheckJobKind;
  repeat: number;
  pass: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  execError: boolean;
  failureReason: string | null;
  passedTestIds: string[];
  protectedFilesIntact: boolean;
  diagnostic: string | null;
  /** Job wall time including workspace preparation. */
  durationMs: number;
  /** Test-runner time (`telemetry.durationMs`); null without a test run. */
  testDurationMs: number | null;
  stallMs: number | null;
  maxHeartbeatGapMs: number | null;
  stall: StallDetection | null;
  /** The run ended at `testRunTimeoutMs` or through the stall rule. */
  limitHit: GoldCheckLimitHit | null;
}

export type GoldVerdict =
  | "gold-stable"
  | "gold-flaky"
  | "gold-red"
  | "gold-over-limit"
  | "gold-protected-files-changed"
  | "gold-error"
  | "check-error";
export type BaselineVerdict = "baseline-green-in-image" | "baseline-red" | "baseline-error";
export type TypecheckVerdict =
  | "typecheck-clean"
  | "typecheck-red"
  | "typecheck-broken"
  /** The checker's program (`--listFilesOnly`) contains no closure file: a pass would be vacuous. */
  | "typecheck-vacuous"
  /** The checker run failed on the execution environment: errored, not an exclusion. */
  | "typecheck-error"
  | "typecheck-none";

export interface GoldCheckTypecheck {
  verdict: TypecheckVerdict;
  languageClass: string | null;
  checker: string | null;
  tsconfig: string | null;
  /** Only with `typecheck-none`. */
  skipped: string | null;
  durationMs: number | null;
  /** Counted diagnostics (solution-linked over the closure files). */
  counted: number;
  ignored: number;
  /** First counted diagnostics, at most 20. */
  diagnostics: ScopedTypecheckDiagnostic[];
  /** Only with `typecheck-broken`, `typecheck-vacuous` or `typecheck-error`. */
  message: string | null;
  /** Closure files in the checker's program (`--listFilesOnly`); null when not listed. */
  programClosureFiles?: number | null;
}

export interface GoldCheckTaskResult extends GoldCheckTask {
  runner: string | null;
  gold: GoldCheckRun[];
  baseline: GoldCheckRun | null;
  typecheck: GoldCheckTypecheck | null;
  verdict: GoldVerdict;
  baselineVerdict: BaselineVerdict | null;
  redKind: BaselineRedKind | null;
  usable: boolean;
  /** Infrastructure or check error: listed in gold-check-errors.json, not a substantive exclusion. */
  errored: boolean;
  /** First failed usability criterion; null when usable. */
  reason: string | null;
  errors: string[];
}

export interface GoldCheckDurations {
  runs: number;
  medianMs: number | null;
  p90Ms: number | null;
}

export interface GoldCheckSpread {
  values: number;
  p50: number | null;
  p90: number | null;
  max: number | null;
}

export interface GoldCheckCalibration {
  tasks: number;
  testDurationMs: GoldCheckSpread;
  maxHeartbeatGapMs: GoldCheckSpread;
  /** Tasks with a gold run above half of the test-run timeout or of the stall limit. */
  tasksAboveHalfLimit: number;
  typecheckDurationMs: GoldCheckSpread;
  typecheckVerdicts: Record<string, number>;
  typecheckSkips: Record<string, number>;
}

export interface GoldCheckSummary {
  tasks: number;
  usable: number;
  verdicts: Record<string, number>;
  baselineVerdicts: Record<string, number>;
  typecheckVerdicts: Record<string, number>;
  redKinds: Record<string, number>;
  byDirection: Record<
    string,
    {
      tasks: number;
      usable: number;
      gold: GoldCheckDurations;
      baseline: GoldCheckDurations;
    }
  >;
  /** Per direction and test runner. */
  calibration: Record<string, Record<string, GoldCheckCalibration>>;
  /** Tasks with an infrastructure or check error (`gold-check-errors.json`). */
  errors: number;
}

export interface GoldCheckResults {
  schemaVersion: typeof GOLD_CHECK_SCHEMA;
  executedAt: string;
  durationMs: number;
  datasetId: string;
  corpusSha256: string;
  datasetBundleSha256: string;
  harnessGitSha: string;
  harnessSourceDirty: string;
  containerized: boolean;
  image: { id: string | null; dependencyKeys: string[] };
  repeats: number;
  baseline: boolean;
  limits: GoldCheckLimits;
  /** Errored tasks were excluded as unchecked (`--allow-errors`). */
  allowErrors: boolean;
  /** Earlier runs this result was merged with (`--merge-from`), oldest first. */
  merges?: GoldCheckMerge[];
  summary: GoldCheckSummary;
  tasks: GoldCheckTaskResult[];
}

export interface GoldCheckMerge {
  /** The prior gold-check.json the rerun was merged into. */
  source: string;
  priorExecutedAt: string;
  priorHarnessGitSha: string;
  /** Tasks whose prior result the rerun replaced. */
  replacedTasks: string[];
  /** Rerun tasks without a prior result. */
  addedTasks: string[];
}

export interface GoldCheckLimits {
  testRunTimeoutMs: number;
  testRunStallMs: number;
  maxHeapMb: number;
  /** `default`: the experiments' test-run limits on version datasets (120000/30000). */
  source: { testRunTimeoutMs: "default" | "flag"; testRunStallMs: "default" | "flag" };
}

export interface GoldCheckDependencies extends ReExecDependencies {
  loadTasks: (datasetRoot: string, manifest: DatasetBundleManifest) => GoldCheckTask[];
  /** Compiles one task into `bundleRoot` (workspace layer, before sources) and returns its manifest. */
  compileTask: (options: {
    bundleRoot: string;
    datasetRoot: string;
    manifest: DatasetBundleManifest;
    task: GoldCheckTask;
    testRunTimeoutMs: number;
    testRunStallMs: number;
  }) => MigrationTaskManifest;
}

export const DEFAULT_GOLD_CHECK_DEPENDENCIES: GoldCheckDependencies = {
  ...DEFAULT_RE_EXEC_DEPENDENCIES,
  loadTasks: (datasetRoot, manifest) => goldCheckTasks(datasetRoot, manifest),
  compileTask: (options) => {
    const [compiled] = compileVersionTasks({
      bundleRoot: options.bundleRoot,
      datasetBundleRoot: options.datasetRoot,
      manifest: options.manifest,
      entries: [
        {
          datasetId: options.task.datasetId,
          repository: options.task.repo,
          rawSymbolId: options.task.rawSymbolId,
        },
      ],
      promptProfile: GOLD_CHECK_PROMPT_TEMPLATE,
      testVisibility: "none",
      factors: {
        typecheckScope: "solution-linked",
        testRunTimeoutMs: options.testRunTimeoutMs,
        testRunStallMs: options.testRunStallMs,
      },
      // The plan as a per-round run would compile it, independent of the dataset's defaults.
      versionTypecheck: "per-round",
      progress: () => {},
    });
    return parseMigrationTask(
      JSON.parse(fs.readFileSync(path.join(options.bundleRoot, compiled!.taskPath), "utf8")),
    );
  },
};

export interface GoldCheckOptions {
  datasetRoot: string;
  outputRoot: string;
  workRoot: string;
  /** Expected dataset id; the image's dataset must carry it. */
  datasetId?: string;
  /** Task ids (as in experiments) or inventory symbol ids; default all selected tasks. */
  tasks?: readonly string[];
  repeats?: number;
  baseline?: boolean;
  testRunTimeoutMs?: number;
  testRunStallMs?: number;
  maxHeapMb?: number;
  concurrency?: number;
  keepWork?: boolean;
  /** Write exclude-symbols.json despite errored tasks; they are excluded as unchecked. */
  allowErrors?: boolean;
  progress?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  dependencies?: Partial<GoldCheckDependencies>;
  now?: () => Date;
}

/** Selected corpus tasks of a version dataset bundle, with experiment task ids. */
export function goldCheckTasks(
  datasetRoot: string,
  manifest: DatasetBundleManifest,
): GoldCheckTask[] {
  if (manifest.strand !== "version") {
    throw new Error(
      `experiment:gold-check only supports version datasets; ${manifest.datasetId} is ${manifest.strand}`,
    );
  }
  const read = (relative: string): unknown =>
    JSON.parse(fs.readFileSync(resolveInside(datasetRoot, relative, "dataset bundle"), "utf8"));
  const corpus = parseMigrationCorpus(read(manifest.corpus.corpusPath));
  if (stableJsonSha256(corpus) !== manifest.corpus.corpusSha256) {
    throw new Error(`Corpus differs from the bundle manifest: ${manifest.corpus.corpusPath}`);
  }
  const inventory = parseMigrationSymbolInventory(read(manifest.corpus.inventoryPath));
  const bySymbol = new Map(inventory.symbols.map((symbol) => [symbol.symbolId, symbol]));
  return corpus.selected.map((entry) => {
    const symbol = bySymbol.get(entry.symbolId);
    if (!symbol) throw new Error(`Corpus symbol missing from the inventory: ${entry.symbolId}`);
    const raw = rawSymbolId(symbol);
    return {
      taskId: safeId(`${symbol.identity.repository}__${raw}`),
      symbolId: entry.symbolId,
      repo: symbol.identity.repository,
      rawSymbolId: raw,
      direction: entry.direction,
      datasetId: entry.datasetId,
    };
  });
}

export function selectGoldCheckTasks(
  tasks: readonly GoldCheckTask[],
  requested: readonly string[] | undefined,
): GoldCheckTask[] {
  if (!requested?.length) return [...tasks];
  const wanted = new Set(requested);
  const selected = tasks.filter((task) => wanted.has(task.taskId) || wanted.has(task.symbolId));
  const known = new Set(selected.flatMap((task) => [task.taskId, task.symbolId]));
  const unknown = [...wanted].filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`--tasks names unknown tasks: ${unknown.join(", ")}`);
  return selected;
}

/** One job per (task, kind, repeat); ids are dense and stable in task order. */
export function synthesizeGoldCheckJobs(
  tasks: readonly Pick<GoldCheckTask, "taskId">[],
  options: { repeats: number; baseline: boolean; typecheck?: ReadonlySet<string> },
): GoldCheckJob[] {
  if (!Number.isInteger(options.repeats) || options.repeats < 1) {
    throw new Error(`repeats must be a positive integer: ${String(options.repeats)}`);
  }
  const jobs: GoldCheckJob[] = [];
  for (const task of tasks) {
    for (let repeat = 1; repeat <= options.repeats; repeat++) {
      jobs.push({ jobId: jobs.length + 1, taskId: task.taskId, kind: "gold", repeat });
    }
    if (options.baseline) {
      jobs.push({ jobId: jobs.length + 1, taskId: task.taskId, kind: "baseline", repeat: 1 });
    }
    if (options.typecheck?.has(task.taskId)) {
      jobs.push({ jobId: jobs.length + 1, taskId: task.taskId, kind: "typecheck", repeat: 1 });
    }
  }
  return jobs;
}

function greenRun(run: GoldCheckRun): boolean {
  return run.pass && !run.execError && run.numPassed > 0 && run.numFailed === 0;
}

/** Execution kinds that say nothing about the task: the environment failed. A timeout is a limit
 *  hit (`gold-over-limit`), not an infrastructure error. */
const INFRASTRUCTURE_RUN_KINDS: ReadonlySet<string> = new Set<
  Exclude<InfrastructureFailureKind, "test-timeout"> | "runner-process-error"
>([
  "filesystem-write-error",
  "memory-pressure",
  "output-overflow",
  "process-signal",
  "process-spawn-error",
  "report-error",
  "thread-exhaustion",
  "runner-process-error",
]);

const infrastructureRun = (run: GoldCheckRun): boolean =>
  run.failureReason !== null && INFRASTRUCTURE_RUN_KINDS.has(run.failureReason);

/**
 * A substantive outcome in any repeat (protected files, limit hit, red, flaky) wins over an
 * infrastructure error or a failed job in another repeat: the task is unusable either way. Only
 * when every substantive repeat is green and stable does an error leave the task without verdict.
 */
export function goldVerdict(runs: readonly GoldCheckRun[], errors = 0): GoldVerdict {
  if (runs.some((run) => !run.protectedFilesIntact)) return "gold-protected-files-changed";
  const substantive = runs.filter((run) => !infrastructureRun(run));
  if (substantive.some((run) => run.limitHit !== null)) return "gold-over-limit";
  const green = substantive.filter(greenRun);
  if (substantive.length && green.length === 0) return "gold-red";
  if (green.length < substantive.length) return "gold-flaky";
  const ids = new Set(substantive.map((run) => JSON.stringify(run.passedTestIds)));
  if (ids.size > 1) return "gold-flaky";
  if (errors > 0 || runs.length === 0) return "check-error";
  if (substantive.length < runs.length) return "gold-error";
  return "gold-stable";
}

export function baselineVerdict(run: GoldCheckRun | null): {
  verdict: BaselineVerdict | null;
  redKind: BaselineRedKind | null;
} {
  if (!run) return { verdict: null, redKind: null };
  if (run.pass) return { verdict: "baseline-green-in-image", redKind: null };
  // As eligibility's setup-error: only a substantive failure makes the baseline red.
  if (run.execError && !["collection", "pretest-failed"].includes(run.failureReason ?? "")) {
    return { verdict: "baseline-error", redKind: null };
  }
  return { verdict: "baseline-red", redKind: classifyBaselineRedKind(run) };
}

/** Verdict of the per-round typecheck plan run once on the unchanged after tree. */
export function typecheckVerdict(
  check: Pick<
    PreScriptResult,
    "ok" | "output" | "message" | "infrastructure" | "execution" | "checkerMissing"
  >,
  options: { workspace: string; packageRoot: string; solutionFiles: readonly string[] },
): Pick<GoldCheckTypecheck, "verdict" | "counted" | "ignored" | "diagnostics" | "message"> {
  const broken = (message: string) => ({
    verdict: "typecheck-broken" as const,
    counted: 0,
    ignored: 0,
    diagnostics: [],
    message: message.slice(0, DIAGNOSTIC_CAP),
  });
  if (check.ok) {
    return { verdict: "typecheck-clean", counted: 0, ignored: 0, diagnostics: [], message: null };
  }
  if (check.infrastructure) {
    // A checker the repository declares but the image lacks is the task's own defect.
    if (check.checkerMissing) return broken(check.message || "checker not found");
    return {
      verdict: "typecheck-error",
      counted: 0,
      ignored: 0,
      diagnostics: [],
      message: (check.message || "checker crashed").slice(0, DIAGNOSTIC_CAP),
    };
  }
  if (check.execution.timedOut) return broken("checker timed out");
  if (check.execution.signal !== null) return broken(`checker ended by ${check.execution.signal}`);
  const parsed = typecheckDiagnostics(check.output, options);
  if (!parsed.diagnostics.length && !parsed.unattributedCodes.length) {
    return broken(check.message || "non-zero exit without parseable diagnostics");
  }
  if (parsed.unattributedCodes.length) {
    return broken(`project error ${[...new Set(parsed.unattributedCodes)].join(", ")}`);
  }
  const config = parsed.diagnostics.filter(isTypecheckConfigDiagnostic);
  if (config.length) {
    return broken(config.map((d) => `${d.file}(${d.line},${d.column}): ${d.code}`).join("; "));
  }
  const scoped = scopeTypecheckToSolution(check.output, {
    workspace: options.workspace,
    packageRoot: options.packageRoot,
    solutionFiles: options.solutionFiles,
    // Version tasks carry no import rewrite: only relative specifiers link.
    solutionLinked: { aliases: [] },
    fileScopedTs6: true,
  });
  const ignored = new Set(scoped.ignored.map((d) => JSON.stringify(d)));
  const counted = parsed.diagnostics.filter((d) => !ignored.has(JSON.stringify(d)));
  return {
    verdict: counted.length ? "typecheck-red" : "typecheck-clean",
    counted: counted.length,
    ignored: scoped.ignored.length,
    diagnostics: counted.slice(0, TYPECHECK_DIAGNOSTICS_KEPT),
    message: null,
  };
}

const VUE_VIRTUAL_SUFFIX = /\.vue\.[cm]?[jt]sx?$/;

/**
 * Closure files among the files a checker lists with `--listFilesOnly` (absolute or package-root
 * relative paths; vue-tsc 0.x/1.x list `.vue` files as `.vue.tsx`/`.vue.ts`).
 */
export function closureFilesInProgram(
  listing: string,
  options: { workspace: string; packageRoot: string; solutionFiles: readonly string[] },
): number {
  const solution = new Set(options.solutionFiles.map((file) => path.posix.normalize(file)));
  const realSolution = new Set(
    [...solution].flatMap((file) => {
      try {
        return [fs.realpathSync(path.resolve(options.workspace, file))];
      } catch {
        return [];
      }
    }),
  );
  const found = new Set<string>();
  for (const raw of listing.split("\n")) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "").trim();
    if (!line || /\berror\s+TS\d+/.test(line)) continue;
    const file = line.replace(VUE_VIRTUAL_SUFFIX, ".vue");
    const relative = workspaceRelativeDiagnosticPath(file, options.workspace, options.packageRoot);
    if (solution.has(relative)) {
      found.add(relative);
      continue;
    }
    const absolute = path.isAbsolute(file)
      ? file
      : path.resolve(options.workspace, options.packageRoot, file);
    try {
      const real = fs.realpathSync(absolute);
      if (realSolution.has(real)) found.add(real);
    } catch {
      // Not on disk (virtual file): only the lexical match counts.
    }
  }
  return found.size;
}

/** The checker command with `--listFilesOnly` in place of the diagnostic output options. */
export function listFilesCommand(command: readonly string[]): string[] {
  const project = command.indexOf("-p");
  return [
    command[0]!,
    "--noEmit",
    ...(project >= 0 ? ["-p", command[project + 1]!] : []),
    "--listFilesOnly",
  ];
}

/** The task's typecheck plan without a run (`typecheck-none`), from the compiled tests block. */
export function plannedTypecheck(task: MigrationTaskManifest): GoldCheckTypecheck {
  return {
    verdict: "typecheck-none",
    languageClass: task.tests.languageClass ?? null,
    checker: task.tests.typecheck?.checker ?? null,
    tsconfig: task.tests.typecheck?.tsconfig ?? null,
    skipped: task.tests.typecheck ? null : (task.tests.typecheckSkipped ?? null),
    durationMs: null,
    counted: 0,
    ignored: 0,
    diagnostics: [],
    message: null,
  };
}

export function goldCheckTaskResult(
  task: GoldCheckTask,
  runs: readonly GoldCheckRun[],
  options: {
    baseline: boolean;
    errors?: readonly string[];
    typecheck?: GoldCheckTypecheck | null;
    runner?: string | null;
  },
): GoldCheckTaskResult {
  const errors = [...(options.errors ?? [])];
  const gold = runs.filter((run) => run.kind === "gold").sort((a, b) => a.repeat - b.repeat);
  const baselineRun = runs.find((run) => run.kind === "baseline") ?? null;
  if (options.baseline && !baselineRun && !errors.length) errors.push("baseline run missing");
  const verdict = goldVerdict(gold, errors.length);
  const baseline = baselineVerdict(baselineRun);
  const typecheck = options.typecheck ?? null;
  // A substantive finding anywhere makes the task unusable, whatever else errored.
  const goldErrored = verdict === "check-error" || verdict === "gold-error";
  const baselineErrored = options.baseline && baseline.verdict === "baseline-error";
  const typecheckErrored = typecheck?.verdict === "typecheck-error";
  const substantive =
    !goldErrored && verdict !== "gold-stable"
      ? verdict
      : options.baseline && baseline.verdict === "baseline-green-in-image"
        ? baseline.verdict
        : typecheck &&
            !["typecheck-clean", "typecheck-none", "typecheck-error"].includes(typecheck.verdict)
          ? typecheck.verdict
          : null;
  const errorReason = goldErrored
    ? verdict
    : baselineErrored
      ? "baseline-error"
      : typecheckErrored
        ? "typecheck-error"
        : null;
  const errored = substantive === null && errorReason !== null;
  const reason = substantive ?? errorReason;
  return {
    ...task,
    runner: options.runner ?? null,
    gold,
    baseline: baselineRun,
    typecheck,
    verdict,
    baselineVerdict: baseline.verdict,
    redKind: baseline.redKind,
    usable: reason === null,
    errored,
    reason,
    errors,
  };
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index]!;
}

function spread(values: readonly (number | null)[]): GoldCheckSpread {
  const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  return {
    values: sorted.length,
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    max: sorted.length ? sorted[sorted.length - 1]! : null,
  };
}

function durations(runs: readonly GoldCheckRun[]): GoldCheckDurations {
  const sorted = runs.map((run) => run.durationMs).sort((a, b) => a - b);
  return { runs: sorted.length, medianMs: quantile(sorted, 0.5), p90Ms: quantile(sorted, 0.9) };
}

function countBy(values: readonly (string | null)[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) if (value !== null) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

export function goldCheckCalibration(
  tasks: readonly GoldCheckTaskResult[],
  limits: Pick<GoldCheckLimits, "testRunTimeoutMs" | "testRunStallMs">,
): GoldCheckCalibration {
  const gold = tasks.flatMap((task) => task.gold);
  return {
    tasks: tasks.length,
    testDurationMs: spread(gold.map((run) => run.testDurationMs)),
    maxHeartbeatGapMs: spread(gold.map((run) => run.maxHeartbeatGapMs)),
    tasksAboveHalfLimit: tasks.filter((task) =>
      task.gold.some(
        (run) =>
          (run.testDurationMs ?? 0) > limits.testRunTimeoutMs / 2 ||
          (run.maxHeartbeatGapMs ?? 0) > limits.testRunStallMs / 2,
      ),
    ).length,
    typecheckDurationMs: spread(tasks.map((task) => task.typecheck?.durationMs ?? null)),
    typecheckVerdicts: countBy(tasks.map((task) => task.typecheck?.verdict ?? null)),
    typecheckSkips: countBy(tasks.map((task) => task.typecheck?.skipped ?? null)),
  };
}

export function summarizeGoldCheck(
  tasks: readonly GoldCheckTaskResult[],
  limits: Pick<GoldCheckLimits, "testRunTimeoutMs" | "testRunStallMs"> = {
    testRunTimeoutMs: GOLD_CHECK_TEST_RUN_TIMEOUT_MS_DEFAULT,
    testRunStallMs: GOLD_CHECK_TEST_RUN_STALL_MS_DEFAULT,
  },
): GoldCheckSummary {
  const byDirection: GoldCheckSummary["byDirection"] = {};
  const calibration: GoldCheckSummary["calibration"] = {};
  for (const direction of [...new Set(tasks.map((task) => task.direction))].sort()) {
    const scoped = tasks.filter((task) => task.direction === direction);
    byDirection[direction] = {
      tasks: scoped.length,
      usable: scoped.filter((task) => task.usable).length,
      gold: durations(scoped.flatMap((task) => task.gold)),
      baseline: durations(scoped.flatMap((task) => (task.baseline ? [task.baseline] : []))),
    };
    calibration[direction] = {};
    for (const runner of [...new Set(scoped.map((task) => task.runner ?? "unknown"))].sort()) {
      calibration[direction][runner] = goldCheckCalibration(
        scoped.filter((task) => (task.runner ?? "unknown") === runner),
        limits,
      );
    }
  }
  return {
    tasks: tasks.length,
    usable: tasks.filter((task) => task.usable).length,
    verdicts: countBy(tasks.map((task) => task.verdict)),
    baselineVerdicts: countBy(tasks.map((task) => task.baselineVerdict)),
    typecheckVerdicts: countBy(tasks.map((task) => task.typecheck?.verdict ?? null)),
    redKinds: countBy(tasks.map((task) => task.redKind)),
    byDirection,
    calibration,
    errors: tasks.filter((task) => task.errored).length,
  };
}

const symbolIds = (tasks: readonly GoldCheckTaskResult[]): string[] =>
  [...new Set(tasks.map((task) => task.symbolId))].sort();

function exclusionEntry(task: GoldCheckTaskResult) {
  return {
    taskId: task.taskId,
    symbolId: task.symbolId,
    repo: task.repo,
    rawSymbolId: task.rawSymbolId,
    reason: task.reason,
    verdict: task.verdict,
    baselineVerdict: task.baselineVerdict,
    typecheckVerdict: task.typecheck?.verdict ?? null,
    redKind: task.redKind,
  };
}

/**
 * `exclusions.json` (substantive verdicts) and `gold-check-errors.json` (infrastructure and check
 * errors, kept apart). `exclude-symbols.json` (for `--exclude-symbols`) is written only without
 * errored tasks, or with `allowErrors`; the errored tasks are then listed in
 * `unchecked-symbols.json` and excluded as well, since they have no verdict.
 */
export function writeGoldCheckOutputs(
  outputRoot: string,
  results: GoldCheckResults,
): { excludeSymbolsWritten: boolean } {
  writeJsonAtomic(path.join(outputRoot, "gold-check.json"), results);
  const errored = results.tasks.filter((task) => task.errored);
  const excluded = results.tasks.filter((task) => !task.usable && !task.errored);
  writeJsonAtomic(path.join(outputRoot, "exclusions.json"), {
    schemaVersion: GOLD_CHECK_EXCLUSIONS_SCHEMA,
    datasetId: results.datasetId,
    corpusSha256: results.corpusSha256,
    tasks: excluded.map(exclusionEntry),
  });
  writeJsonAtomic(path.join(outputRoot, "gold-check-errors.json"), {
    schemaVersion: GOLD_CHECK_ERRORS_SCHEMA,
    datasetId: results.datasetId,
    corpusSha256: results.corpusSha256,
    tasks: errored.map((task) => ({ ...exclusionEntry(task), errors: task.errors })),
  });
  const excludeSymbols = path.join(outputRoot, "exclude-symbols.json");
  const unchecked = path.join(outputRoot, "unchecked-symbols.json");
  if (errored.length && !results.allowErrors) {
    fs.rmSync(excludeSymbols, { force: true });
    fs.rmSync(unchecked, { force: true });
    return { excludeSymbolsWritten: false };
  }
  writeJsonAtomic(excludeSymbols, symbolIds([...excluded, ...errored]));
  if (errored.length) writeJsonAtomic(unchecked, symbolIds(errored));
  else fs.rmSync(unchecked, { force: true });
  return { excludeSymbolsWritten: true };
}

/** `gold-check.json` of a gold-check output directory, or the file itself. */
export function readGoldCheckResults(source: string): { file: string; results: GoldCheckResults } {
  const file = fs.statSync(source).isDirectory() ? path.join(source, "gold-check.json") : source;
  const results = JSON.parse(fs.readFileSync(file, "utf8")) as GoldCheckResults;
  if (results?.schemaVersion !== GOLD_CHECK_SCHEMA || !Array.isArray(results.tasks)) {
    throw new Error(`Not a ${GOLD_CHECK_SCHEMA} result: ${file}`);
  }
  return { file: path.resolve(file), results };
}

/**
 * Merges a rerun into a prior gold check of the same dataset: the rerun's per-task results replace
 * the prior ones, every other prior result is kept, and the summary is recomputed over the merged
 * set. Refuses results of another dataset or corpus and of other test-run limits, whose verdicts
 * would not be comparable.
 */
export function mergeGoldCheckResults(
  prior: GoldCheckResults,
  rerun: GoldCheckResults,
  source: string,
): GoldCheckResults {
  if (prior.datasetId !== rerun.datasetId || prior.corpusSha256 !== rerun.corpusSha256) {
    throw new Error(
      `--merge-from belongs to another dataset: ${prior.datasetId} (corpus ${prior.corpusSha256.slice(0, 12)}) ` +
        `vs ${rerun.datasetId} (corpus ${rerun.corpusSha256.slice(0, 12)})`,
    );
  }
  if (
    prior.limits.testRunTimeoutMs !== rerun.limits.testRunTimeoutMs ||
    prior.limits.testRunStallMs !== rerun.limits.testRunStallMs
  ) {
    throw new Error(
      `--merge-from ran with other test-run limits: ${prior.limits.testRunTimeoutMs}/${prior.limits.testRunStallMs} ` +
        `vs ${rerun.limits.testRunTimeoutMs}/${rerun.limits.testRunStallMs}`,
    );
  }
  const rerunById = new Map(rerun.tasks.map((task) => [task.taskId, task]));
  const priorIds = new Set(prior.tasks.map((task) => task.taskId));
  const added = rerun.tasks.filter((task) => !priorIds.has(task.taskId));
  const tasks = [...prior.tasks.map((task) => rerunById.get(task.taskId) ?? task), ...added];
  return {
    ...rerun,
    merges: [
      ...(prior.merges ?? []),
      {
        source,
        priorExecutedAt: prior.executedAt,
        priorHarnessGitSha: prior.harnessGitSha,
        replacedTasks: rerun.tasks.filter((task) => priorIds.has(task.taskId)).map((t) => t.taskId),
        addedTasks: added.map((task) => task.taskId),
      },
    ],
    summary: summarizeGoldCheck(tasks, rerun.limits),
    tasks,
  };
}

/**
 * `--merge-from`: rewrites the outputs of the rerun in `outputRoot` over the merged set
 * (gold-check.json, exclusions.json, gold-check-errors.json, exclude-symbols.json). Returns the
 * exit code of the merged result: 2 while errored tasks remain.
 */
export function applyGoldCheckMerge(
  outputRoot: string,
  mergeFrom: string,
  progress: (line: string) => void = (line) => void process.stderr.write(`${line}\n`),
): number {
  const prior = readGoldCheckResults(mergeFrom);
  const rerun = readGoldCheckResults(outputRoot);
  if (prior.file === rerun.file)
    throw new Error(`--merge-from names the rerun itself: ${prior.file}`);
  const merged = mergeGoldCheckResults(prior.results, rerun.results, prior.file);
  const { excludeSymbolsWritten } = writeGoldCheckOutputs(outputRoot, merged);
  const merge = merged.merges!.at(-1)!;
  progress(
    `[gold-check] merged into ${prior.file}: ${merge.replacedTasks.length} replaced, ` +
      `${merge.addedTasks.length} added, ${merged.summary.usable}/${merged.summary.tasks} usable, ` +
      `${merged.summary.errors} with errors`,
  );
  if (!excludeSymbolsWritten) {
    progress(
      "[gold-check] exclude-symbols.json not written: the merged set still has errored tasks",
    );
  }
  return merged.summary.errors ? 2 : 0;
}

function runRecord(
  job: GoldCheckJob,
  run: ScopedRun | null,
  staticFailure: { script: string; message: string } | null,
  intact: boolean,
  durationMs: number,
): GoldCheckRun {
  if (staticFailure || !run) {
    return {
      jobId: job.jobId,
      kind: job.kind,
      repeat: job.repeat,
      pass: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      execError: true,
      failureReason: "pretest-failed",
      passedTestIds: [],
      protectedFilesIntact: intact,
      diagnostic: (staticFailure?.message ?? "").slice(0, DIAGNOSTIC_CAP) || null,
      durationMs,
      testDurationMs: null,
      stallMs: null,
      maxHeartbeatGapMs: null,
      stall: null,
      limitHit: null,
    };
  }
  return {
    jobId: job.jobId,
    kind: job.kind,
    repeat: job.repeat,
    pass: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    execError: run.execError,
    failureReason: run.execErrorKind ?? (run.ok ? null : "assertion-fail"),
    passedTestIds: run.passedTitles ?? [],
    protectedFilesIntact: intact,
    diagnostic: (run.collectionErrors.join("\n\n") || run.stderr).slice(0, DIAGNOSTIC_CAP) || null,
    durationMs,
    testDurationMs: run.telemetry?.durationMs ?? null,
    stallMs: run.stallMs ?? null,
    maxHeartbeatGapMs: run.maxHeartbeatGapMs ?? null,
    stall: run.stall ?? null,
    limitHit: run.stall
      ? "stall"
      : run.execErrorKind === "test-timeout" || run.telemetry?.timedOut
        ? "timeout"
        : null,
  };
}

async function executeGoldCheckJob(options: {
  job: GoldCheckJob;
  task: MigrationTaskManifest;
  bundleRoot: string;
  outputRoot: string;
  workRoot: string;
  dependencyRoot: string;
  dependencies: GoldCheckDependencies;
  limits: GoldCheckResults["limits"];
  keepWork: boolean;
}): Promise<GoldCheckRun | GoldCheckTypecheck> {
  const { job, dependencies } = options;
  // Gold and baseline runs measure the tests alone; the typecheck plan has its own job.
  const task: MigrationTaskManifest = {
    ...options.task,
    tests: {
      ...options.task.tests,
      preScripts: options.task.tests.preScripts.filter((script) => script !== "typecheck"),
    },
  };
  const started = Date.now();
  const jobWork = path.join(options.workRoot, "jobs", String(job.jobId));
  const workspace = path.join(jobWork, "tree");
  const jobOutput = path.join(options.outputRoot, "jobs", String(job.jobId));
  fs.mkdirSync(jobOutput, { recursive: true });
  try {
    await prepareJobWorkspace({
      layer: path.join(options.bundleRoot, task.workspace.layerPath),
      workspace,
      jobWork,
      dependencyRoot: options.dependencyRoot,
      dependencyKey: task.workspace.dependencyKey,
      attachDependency: dependencies.attachDependency,
    });
    if (job.kind === "baseline") {
      // An unchanged model answer: the before sources at their target paths.
      for (const entry of task.workspace.initialization) {
        const source = resolveInside(options.bundleRoot, entry.sourcePath, "bundle");
        if (!writeInto(workspace, entry.targetPath, fs.readFileSync(source, "utf8"))) {
          throw new Error(`Before source leaves the working tree: ${entry.targetPath}`);
        }
      }
    }
    if (job.kind === "typecheck") {
      const scope = {
        workspace,
        packageRoot: task.tests.packageRoot,
        solutionFiles: task.allowedFiles,
      };
      // Safety net against vacuous configs: the closure must be part of the checker's program.
      const listing = await dependencies.preScript(
        workspace,
        task.tests.packageRoot,
        {
          script: "typecheck-list",
          command: listFilesCommand(options.task.tests.typecheck!.command),
        },
        task.tests.timeoutMs,
      );
      dependencies.sweep(jobWork);
      fs.writeFileSync(path.join(jobOutput, "typecheck-files.txt"), listing.output ?? "");
      const programClosureFiles = listing.ok ? closureFilesInProgram(listing.output, scope) : null;
      let record: GoldCheckTypecheck;
      if (programClosureFiles === 0) {
        record = {
          ...plannedTypecheck(options.task),
          verdict: "typecheck-vacuous",
          message: "no closure file in the checker's program (--listFilesOnly)",
          durationMs: listing.durationMs ?? null,
          programClosureFiles,
        };
      } else {
        const checkStarted = Date.now();
        const check = await dependencies.preScript(
          workspace,
          task.tests.packageRoot,
          preScriptInvocation(options.task, "typecheck"),
          task.tests.timeoutMs,
        );
        const checkMs = Date.now() - checkStarted;
        dependencies.sweep(jobWork);
        fs.writeFileSync(path.join(jobOutput, "typecheck.txt"), check.output ?? "");
        record = {
          ...plannedTypecheck(options.task),
          ...typecheckVerdict(check, scope),
          // The checker spawn alone: workspace preparation and retry backoff are not round cost.
          durationMs: check.durationMs ?? checkMs,
          programClosureFiles,
        };
      }
      writeJsonAtomic(path.join(jobOutput, "result.json"), { ...job, ...record });
      return record;
    }
    const intact = protectedFilesIntact(workspace, task);
    const staticFailure = await runStaticChecks({
      task,
      workspace,
      jobWork,
      solutionFiles: task.allowedFiles,
      preScript: dependencies.preScript,
      sweep: dependencies.sweep,
    });
    let run: ScopedRun | null = null;
    if (!staticFailure) {
      run = await dependencies.runScoped(
        workspace,
        task.tests.plan as never,
        task.tests.files,
        options.limits.testRunTimeoutMs,
        task.tests.packageRoot,
        undefined,
        undefined,
        {
          maxHeapMb: options.limits.maxHeapMb,
          noDumps: true,
          stall: { stallMs: options.limits.testRunStallMs, workDir: jobWork },
        },
        { passedTitles: true },
      );
      dependencies.sweep(jobWork);
      fs.writeFileSync(path.join(jobOutput, "tests.stderr.txt"), run.stderr ?? "");
    }
    const record = runRecord(job, run, staticFailure, intact, Date.now() - started);
    writeJsonAtomic(path.join(jobOutput, "result.json"), { ...job, ...record });
    return record;
  } finally {
    dependencies.sweep(jobWork);
    if (!options.keepWork) fs.rmSync(jobWork, { recursive: true, force: true });
  }
}

function positiveInteger(name: string, value: number): number {
  if (!(Number.isInteger(value) && value > 0)) {
    throw new Error(`${name} must be a positive integer: ${String(value)}`);
  }
  return value;
}

/** Exit code 0, or 2 when single jobs failed; the result files are complete in both cases. */
export async function runGoldCheck(options: GoldCheckOptions): Promise<number> {
  const dependencies = { ...DEFAULT_GOLD_CHECK_DEPENDENCIES, ...options.dependencies };
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const progress = options.progress ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const startedMs = Date.now();
  const repeats = positiveInteger("repeats", options.repeats ?? GOLD_CHECK_REPEATS_DEFAULT);
  const withBaseline = options.baseline ?? true;
  const allowErrors = options.allowErrors ?? false;
  const limits: GoldCheckLimits = {
    testRunTimeoutMs: positiveInteger(
      "testRunTimeoutMs",
      options.testRunTimeoutMs ?? GOLD_CHECK_TEST_RUN_TIMEOUT_MS_DEFAULT,
    ),
    testRunStallMs: positiveInteger(
      "testRunStallMs",
      options.testRunStallMs ?? GOLD_CHECK_TEST_RUN_STALL_MS_DEFAULT,
    ),
    maxHeapMb: positiveInteger("maxHeapMb", options.maxHeapMb ?? RE_EXEC_MAX_HEAP_MB_DEFAULT),
    source: {
      testRunTimeoutMs: options.testRunTimeoutMs === undefined ? "default" : "flag",
      testRunStallMs: options.testRunStallMs === undefined ? "default" : "flag",
    },
  };
  progress(
    `[gold-check] limits: testRunTimeoutMs=${limits.testRunTimeoutMs} (${limits.source.testRunTimeoutMs}), ` +
      `testRunStallMs=${limits.testRunStallMs} (${limits.source.testRunStallMs}), ` +
      `maxHeapMb=${limits.maxHeapMb}; defaults are the experiments' harness.testRunTimeoutMs/testRunStallMs`,
  );
  const datasetRoot = path.resolve(options.datasetRoot);
  const outputRoot = path.resolve(options.outputRoot);
  const workRoot = path.resolve(options.workRoot);
  const manifest = verifyDatasetBundle(datasetRoot);
  if (options.datasetId && manifest.datasetId !== options.datasetId) {
    throw new Error(`Image carries dataset ${manifest.datasetId}, expected ${options.datasetId}`);
  }
  if (manifest.strand !== "version") {
    throw new Error(
      `experiment:gold-check only supports version datasets; ${manifest.datasetId} is ${manifest.strand}`,
    );
  }
  const tasks = selectGoldCheckTasks(dependencies.loadTasks(datasetRoot, manifest), options.tasks);
  const dependencyRoot = env.MIGRATION_DEPENDENCY_ROOT;
  if (!dependencyRoot) throw new Error("MIGRATION_DEPENDENCY_ROOT is missing for a gold check");
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const bundleRoot = path.join(workRoot, "bundle");
  const runtimeEnvironment = modelFreeRuntimeEnvironment(outputRoot, workRoot);
  const manifests = new Map<string, MigrationTaskManifest>();
  const taskErrors = new Map<string, string[]>();
  await withProcessEnvironment(runtimeEnvironment, async () => {
    for (const task of tasks) {
      try {
        const compiled = dependencies.compileTask({
          bundleRoot,
          datasetRoot,
          manifest,
          task,
          testRunTimeoutMs: limits.testRunTimeoutMs,
          testRunStallMs: limits.testRunStallMs,
        });
        if (compiled.taskId !== task.taskId) {
          throw new Error(`Compiled task id differs: ${compiled.taskId} != ${task.taskId}`);
        }
        manifests.set(task.taskId, compiled);
      } catch (error) {
        taskErrors.set(task.taskId, [`compile: ${(error as Error).message}`]);
        progress(`[gold-check] ${task.taskId} ERROR ${(error as Error).message}`);
      }
    }
  });
  const dependencyKeys = [
    ...new Set([...manifests.values()].map((t) => t.workspace.dependencyKey)),
  ].sort();
  await dependencies.prewarm(env, { dependencyKeys });

  const jobs = synthesizeGoldCheckJobs(
    tasks.filter((task) => manifests.has(task.taskId)),
    {
      repeats,
      baseline: withBaseline,
      typecheck: new Set(
        [...manifests].filter(([, manifest]) => manifest.tests.typecheck).map(([id]) => id),
      ),
    },
  );
  const runs = new Map<string, GoldCheckRun[]>();
  const typechecks = new Map<string, GoldCheckTypecheck>();
  let done = 0;
  await withProcessEnvironment(runtimeEnvironment, () =>
    runPool(jobs, options.concurrency ?? 4, async (job) => {
      const label = `${job.taskId} ${job.kind}${job.kind === "gold" ? `#${job.repeat}` : ""}`;
      try {
        const outcome = await executeGoldCheckJob({
          job,
          task: manifests.get(job.taskId)!,
          bundleRoot,
          outputRoot,
          workRoot,
          dependencyRoot,
          dependencies,
          limits,
          keepWork: options.keepWork ?? false,
        });
        if (job.kind === "typecheck") {
          const typecheck = outcome as GoldCheckTypecheck;
          typechecks.set(job.taskId, typecheck);
          progress(
            `[gold-check] ${++done}/${jobs.length} ${label} ${typecheck.verdict} ` +
              `${typecheck.counted} counted ${((typecheck.durationMs ?? 0) / 1000).toFixed(1)}s`,
          );
          return;
        }
        const run = outcome as GoldCheckRun;
        runs.set(job.taskId, [...(runs.get(job.taskId) ?? []), run]);
        progress(
          `[gold-check] ${++done}/${jobs.length} ${label} ${run.pass ? "green" : "red"} ` +
            `${run.numPassed}/${run.numTests} ${(run.durationMs / 1000).toFixed(1)}s` +
            (run.limitHit ? ` ${run.limitHit}` : ""),
        );
      } catch (error) {
        const message = (error as Error).message;
        taskErrors.set(job.taskId, [
          ...(taskErrors.get(job.taskId) ?? []),
          `${job.kind}#${job.repeat}: ${message}`,
        ]);
        progress(`[gold-check] ${++done}/${jobs.length} ${label} ERROR ${message}`);
      }
    }),
  );

  const results = tasks.map((task) => {
    const manifest = manifests.get(task.taskId);
    return goldCheckTaskResult(task, runs.get(task.taskId) ?? [], {
      baseline: withBaseline,
      errors: taskErrors.get(task.taskId),
      typecheck: manifest
        ? (typechecks.get(task.taskId) ??
          (manifest.tests.typecheck ? null : plannedTypecheck(manifest)))
        : null,
      runner: manifest?.tests.runner ?? null,
    });
  });
  const summary = summarizeGoldCheck(results, limits);
  const output: GoldCheckResults = {
    schemaVersion: GOLD_CHECK_SCHEMA,
    executedAt: now().toISOString(),
    durationMs: Date.now() - startedMs,
    datasetId: manifest.datasetId,
    corpusSha256: manifest.corpus.corpusSha256,
    datasetBundleSha256: manifest.datasetBundleSha256,
    harnessGitSha: env.HARNESS_GIT_SHA ?? "",
    harnessSourceDirty: env.HARNESS_SOURCE_DIRTY ?? "",
    containerized: fs.existsSync("/.dockerenv"),
    image: { id: env[RE_EXEC_IMAGE_ID_ENV] ?? null, dependencyKeys },
    repeats,
    baseline: withBaseline,
    limits,
    allowErrors,
    summary,
    tasks: results,
  };
  const { excludeSymbolsWritten } = writeGoldCheckOutputs(outputRoot, output);
  progress(
    `[gold-check] done: ${summary.usable}/${summary.tasks} usable, ` +
      `${JSON.stringify(summary.verdicts)}, typecheck ${JSON.stringify(summary.typecheckVerdicts)}, ` +
      `${summary.errors} with errors (gold-check-errors.json)`,
  );
  if (!excludeSymbolsWritten) {
    progress(
      "[gold-check] exclude-symbols.json not written: rerun the errored tasks (--tasks) or pass --allow-errors to exclude them as unchecked",
    );
  }
  return summary.errors ? 2 : 0;
}
