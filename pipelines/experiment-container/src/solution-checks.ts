import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_SNAPSHOT_FEEDBACK,
  appendStackFrames,
  fatalErrorExcerpt,
  isInfrastructureCrashSignature,
  isInfrastructureFailure,
  sleep,
  spawnCollect,
  type Logger,
  type MigrationTaskManifest,
  type RoundEvaluation,
  type SnapshotFeedback,
} from "../../experiment-core/src/index.js";
import {
  resolveWithin,
  runScopedAsync,
  type ScopedRun,
  type ScopedRunFeedback,
  type ScopedRunLimits,
} from "../../version-harness/src/run.js";
import { enrichSnapshotFailures } from "../../version-harness/src/snapshot-feedback.js";
import { validationProcessEnvironment } from "../../version-harness/src/validation-environment.js";
import {
  needsOpensslLegacyProvider,
  nodeMajorOf,
  withOpensslLegacyProvider,
} from "../../version-harness/src/environment-repairs.js";
import {
  installedTypescriptVersion,
  noEmitConfigOverrides,
  resolveCheckerBinary,
  resolveCheckerScript,
} from "../../version-harness/src/typecheck-plan.js";
import {
  installedNodeRuntimePrefix,
  installedRuntimeNodeMajor,
} from "../../version-harness/src/node-runtime.js";
import { detectPackageManager } from "../../version-harness/src/validation-environment.js";
import { FORK_PRESSURE_GATE } from "./fork-pressure-gate.js";
import {
  scopeTypecheckToSolution,
  type ScopedTypecheckDiagnostic,
  type SolutionLinkOptions,
} from "./typecheck-scope.js";

export interface AppliedResponse {
  [key: string]: unknown;
  receivedFiles: string[];
  unexpectedFiles: string[];
  mode: string;
  /** Only with `harness.helperFiles=on`: the new helper files accepted in this round. */
  helperFiles?: string[];
  /** SEARCH markers without a parsed block (the line before each); the round feedback names them. */
  ungeparsteBloecke?: string[];
}

function packageManager(workspace: string): "npm" | "pnpm" | "yarn" {
  if (fs.existsSync(path.join(workspace, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(workspace, "yarn.lock"))) return "yarn";
  return "npm";
}

/** Cap of the typecheck diagnostics logged per round that were not counted. */
const IGNORED_DIAGNOSTICS_LIMIT = 100;

/** Cap of a round's error message that goes on as repair context or diagnosis. */
const ROUND_MESSAGE_LIMIT = 6000;
const TEST_RUN_PREFIX = "Testlauf: ";

export interface PreScriptResult {
  ok: boolean;
  /** Empty as long as the call succeeded. */
  message: string;
  output: string;
  /** The call failed on the execution environment even after all retries. */
  infrastructure: boolean;
  infrastructureRetries: number;
  /** Process finding of the last attempt; carries the silent signal kill in structured form. */
  execution: PreScriptExecution;
  /** Only set when the script ran only with the error-triggered legacy provider. */
  environmentRepairs?: ["openssl-legacy-provider"];
  /** Only for a checker command: its binary is not installed between package and workspace root. */
  checkerMissing?: true;
  /** Wall time of the last attempt's spawn(s), without retries, backoff and workspace setup. */
  durationMs?: number;
}

/** The same fields as the test-run telemetry, so the fork-pressure detection reads both alike. */
export interface PreScriptExecution {
  script: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  spawnErrorCode: string | null;
  timedOut: boolean;
  retries: number;
}

/** Backoff of the retries after a toolchain crash; its length is also their number. Typecheck and
 *  build are idempotent, another call costs no budget. Long enough for an exhausted PID quota to
 *  recover in the meantime. */
const INFRASTRUCTURE_RETRY_BACKOFF_MS = [10_000, 30_000];

/** A pre-script given as a checker command (`tests.typecheck`) instead of a package script. */
export interface PreScriptCommand {
  script: string;
  command: readonly string[];
}

/**
 * A checker command under the Node runtime the task's test run uses (`installedNodeRuntimePrefix`,
 * as in `version-harness/src/run.ts`): `<prefix> node <checker script> <args>`. Without a managed
 * runtime the `.bin` entry runs directly, as the test run's own binaries do.
 */
export function checkerRuntimeInvocation(
  workspace: string,
  packageRoot: string,
  checker: string,
  binary: string,
  args: readonly string[],
): { command: string; args: string[]; nodeMajor: number } {
  const cwd = resolveWithin(workspace, packageRoot, "Paketroot");
  const detected = detectPackageManager(workspace);
  const prefix = installedNodeRuntimePrefix(
    workspace,
    cwd,
    detected === "npm-ci" ? "npm" : detected,
  );
  const nodeMajor = installedRuntimeNodeMajor(workspace, cwd);
  if (!prefix.length) return { command: binary, args: [...args], nodeMajor };
  const script = resolveCheckerScript(workspace, packageRoot, checker, binary);
  const invocation = script ? ["node", script, ...args] : [binary, ...args];
  return { command: prefix[0]!, args: [...prefix.slice(1), ...invocation], nodeMajor };
}

/** The pre-script `typecheck` runs the compiled checker command when the task carries one. */
export function preScriptInvocation(
  task: Pick<MigrationTaskManifest, "tests">,
  script: string,
): string | PreScriptCommand {
  return script === "typecheck" && task.tests.typecheck
    ? { script, command: task.tests.typecheck.command }
    : script;
}

export async function runPreScript(
  workspace: string,
  packageRoot: string,
  invocation: string | PreScriptCommand,
  timeoutMs: number,
  spawn: typeof spawnCollect = spawnCollect,
  backoffMs: readonly number[] = INFRASTRUCTURE_RETRY_BACKOFF_MS,
  sweep: () => void = () => {},
): Promise<PreScriptResult> {
  const cwd = resolveWithin(workspace, packageRoot, "Paketroot");
  const scriptName = typeof invocation === "string" ? invocation : invocation.script;
  let command: string;
  let args: string[];
  let nodeMajor = nodeMajorOf(process.versions.node);
  if (typeof invocation === "string") {
    command = packageManager(workspace);
    args = ["run", scriptName];
  } else {
    const [checker, ...rest] = invocation.command;
    const binary = resolveCheckerBinary(workspace, packageRoot, checker);
    if (!binary) {
      const message = `${scriptName}: ${checker} not found in node_modules/.bin between the package root ${packageRoot} and the workspace root`;
      return {
        ok: false,
        message,
        output: message,
        infrastructure: true,
        infrastructureRetries: 0,
        execution: {
          script: scriptName,
          status: null,
          signal: null,
          spawnErrorCode: "ENOENT",
          timedOut: false,
          retries: 0,
        },
        checkerMissing: true,
      };
    }
    try {
      ({ command, args, nodeMajor } = checkerRuntimeInvocation(
        workspace,
        packageRoot,
        checker,
        binary,
        [
          ...rest,
          ...noEmitConfigOverrides({
            workspace,
            packageRoot,
            args: rest,
            typescriptVersion: installedTypescriptVersion(workspace, packageRoot),
          }),
        ],
      ));
    } catch (error) {
      const message = `${scriptName}: ${(error as Error).message}`;
      return {
        ok: false,
        message,
        output: message,
        infrastructure: true,
        infrastructureRetries: 0,
        execution: {
          script: scriptName,
          status: null,
          signal: null,
          spawnErrorCode: null,
          timedOut: false,
          retries: 0,
        },
      };
    }
  }
  // The same process frame as the test run of the same job: CPU/thread cap and heap limit would
  // otherwise only hold for the runner while typecheck and build plan workers without bound.
  let env = validationProcessEnvironment();
  let opensslRepaired = false;
  const run = () =>
    spawn(command, args, {
      cwd,
      timeoutMs,
      // On a timeout node only kills the direct child; SIGTERM would leave the test runner alive.
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
      env,
    });
  for (let attempt = 0; ; attempt += 1) {
    const spawnStarted = Date.now();
    let result = await run();
    // The same error-triggered legacy-provider retry as in the validation (webpack 4 under
    // OpenSSL 3); the script runs under the runner's node here.
    if (
      result.status !== 0 &&
      needsOpensslLegacyProvider(`${result.stdout ?? ""}${result.stderr ?? ""}`, nodeMajor, env)
    ) {
      env = withOpensslLegacyProvider(env);
      opensslRepaired = true;
      result = await run();
    }
    const durationMs = Date.now() - spawnStarted;
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const ok = result.status === 0;
    const spawnErrorCode = (result.error as NodeJS.ErrnoException | undefined)?.code ?? null;
    const infrastructure = !ok && isInfrastructureFailure(output, result.status, spawnErrorCode);
    if (!infrastructure || attempt >= backoffMs.length) {
      return {
        ok,
        message: ok
          ? ""
          : fatalErrorExcerpt(output) || `${command} ${args.join(" ")} endete mit ${result.status}`,
        output,
        infrastructure,
        infrastructureRetries: attempt,
        execution: {
          script: scriptName,
          status: result.status,
          signal: result.signal,
          spawnErrorCode,
          timedOut: spawnErrorCode === "ETIMEDOUT",
          retries: attempt,
        },
        ...(opensslRepaired ? { environmentRepairs: ["openssl-legacy-provider"] as const } : {}),
        durationMs,
      };
    }
    // Clear the remains of the failed attempt first, then wait: the retry should find the freed
    // quota, not the orphans of the crash.
    sweep();
    await sleep(backoffMs[attempt]);
    // While a pool-wide pause for PID pressure is running, the local retry waits too; otherwise
    // it hammers exactly the exhausted quota that caused the crash.
    await FORK_PRESSURE_GATE.wait();
  }
}

export function testEvaluation(
  run: ScopedRun,
  applied: AppliedResponse,
  snapshotFeedback: SnapshotFeedback = DEFAULT_SNAPSHOT_FEEDBACK,
): RoundEvaluation {
  if (run.execError) {
    // Narrower than in the toolchain path: only the unambiguous crash signatures count. A test run
    // that was merely killed by a signal (status null) can be due to the generated code, e.g. an
    // OOM from an endless loop, and must not drop out of the evaluation as an environment error.
    if (isInfrastructureCrashSignature(run.stderr)) {
      return {
        kind: "infrastructure",
        // No second scoped run: the test run is expensive and, unlike typecheck/build, not
        // repeatable without consequences; the terminal classification as retryable suffices.
        message: `${TEST_RUN_PREFIX}${fatalErrorExcerpt(run.stderr, ROUND_MESSAGE_LIMIT - TEST_RUN_PREFIX.length)}`,
        details: applied,
      };
    }
    return {
      kind: "static",
      errorKind: run.execErrorKind ?? "runner-process-error",
      message: run.collectionErrors.length
        ? run.collectionErrors.join("\n\n").slice(0, 6000)
        : fatalErrorExcerpt(run.stderr),
      details: applied,
    };
  }
  // Only the repair prompt sees the enriched text; `tests.executions[].assertionFailures` stays
  // the runner's raw message so that evaluations over old runs stay comparable.
  const enriched =
    snapshotFeedback === "diff"
      ? enrichSnapshotFailures(run.assertionFailures, run.stderr)
      : run.assertionFailures;
  const snapshotDiffs = enriched.filter(
    (failure, index) => failure !== run.assertionFailures[index],
  ).length;
  // Present only with failureStackFrames=workspace; the frames go last so that neither the message
  // cap nor the snapshot diff can cut them off.
  const stackFrames = run.failureStackFrames;
  const failures = stackFrames
    ? enriched.map((failure, index) => appendStackFrames(failure, stackFrames[index]))
    : enriched;
  return {
    kind: "assertion",
    pass: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    failures,
    failedTestFiles: run.failedTestFiles,
    details: snapshotDiffs ? { ...applied, snapshotDiffs } : applied,
  };
}

/** typecheckScope `solution-files` or `solution-linked`: measure the typecheck only on solution
 *  files; `solution-linked` also counts diagnostics linked to the solution. `null` with `all`. */
export function solutionTypecheckScope(
  task: MigrationTaskManifest,
): { solutionLinked?: SolutionLinkOptions } | null {
  const scope = task.response.typecheckScope;
  if (scope === "solution-files") return {};
  if (scope === "solution-linked") {
    return { solutionLinked: { aliases: task.response.importRewrite?.aliases ?? [] } };
  }
  return null;
}

export type TypecheckIgnoredRound = {
  round: number;
  script: string;
  total: number;
  diagnostics: ScopedTypecheckDiagnostic[];
};

/** What both solvers need to check a solution in the job's working tree. */
export interface SolutionCheckEnvironment {
  task: MigrationTaskManifest;
  workspace: string;
  /** Job directory outside the working tree; parent of the heartbeat directory of a test run. */
  taskWork: string;
  logger: Logger;
  sweepTestRemains(): void;
  writeProcessDump(reason: string): void;
  addInfrastructureRetries(count: number): void;
  preScriptExecutions: Array<Record<string, unknown>>;
  typecheckIgnoredDiagnostics: TypecheckIgnoredRound[];
}

export interface PreScriptFailure {
  script: string;
  message: string;
  /** Output of the script, with `typecheckScope` reduced to the counted diagnostics. */
  output: string;
}

export type PreScriptsOutcome =
  | { kind: "ok"; output: string }
  | ({ kind: "static" } & PreScriptFailure)
  | { kind: "infrastructure"; script: string; message: string };

export interface SolutionTestRun {
  run: ScopedRun;
  /** Entry for `tests.executions[]` without its `round`. */
  execution: Record<string, unknown>;
  evaluation: RoundEvaluation;
}

export interface SolutionChecks {
  /** `tests.preScripts` in order; the first counted failure ends the pass. */
  runPreScripts(options: {
    round: number;
    /** Files that count as the solution for `typecheckScope`; read only on a failed typecheck. */
    solutionFiles: () => readonly string[];
    /** `false`: diagnostics outside the solution are not written to the run result. */
    recordIgnored?: boolean;
    /** Last word on a failure: `null` drops it and the pass continues with the next script. */
    reviewFailure?: (failure: PreScriptFailure) => PreScriptFailure | null;
  }): Promise<PreScriptsOutcome>;
  /** Scoped run of the evaluation tests on the working tree and its evaluation. */
  runTests(options: {
    applied: AppliedResponse;
    testNamePattern?: string;
    /** Reason line of the process dump when the run crashed on the execution environment. */
    infrastructureDump?: string;
  }): Promise<SolutionTestRun>;
}

/** A failed pre-script pass as the evaluation of a round. */
export function preScriptFailureEvaluation(
  outcome: Exclude<PreScriptsOutcome, { kind: "ok" }>,
  applied: AppliedResponse,
  stallKey: string | null = null,
): RoundEvaluation {
  if (outcome.kind === "infrastructure") {
    const prefix = `${outcome.script}: `;
    return {
      kind: "infrastructure",
      message: `${prefix}${outcome.message.slice(0, ROUND_MESSAGE_LIMIT - prefix.length)}`,
      details: applied,
    };
  }
  return {
    kind: "static",
    errorKind: `${outcome.script}-failed`,
    message: outcome.message,
    ...(stallKey === null ? {} : { stallKey }),
    details: applied,
  };
}

/**
 * The check steps of a solution, defined once for the round-based solver and the agent solver:
 * both see and are scored by the same pre-scripts, typecheck scoping, test-run limits and
 * failure feedback.
 */
export function createSolutionChecks(environment: SolutionCheckEnvironment): SolutionChecks {
  const { task, workspace, logger } = environment;
  const solutionScope = solutionTypecheckScope(task);
  const snapshotFeedback = task.response.snapshotFeedback ?? DEFAULT_SNAPSHOT_FEEDBACK;
  /** Set: limit of a test run of the solution, an override without clamping. Pre-scripts and
   *  post-pass checks keep `tests.timeoutMs`. */
  const testRunTimeoutMs = task.response.testRunTimeoutMs;
  /** Set: a test run of the solution ends like a timeout as soon as one of its node processes
   *  blocks its event loop for this long. The time limit stays the backstop. */
  const testRunStallMs = task.response.testRunStallMs;
  const limits: ScopedRunLimits =
    testRunStallMs === undefined
      ? {}
      : { stall: { stallMs: testRunStallMs, workDir: environment.taskWork } };
  /** Name the working-tree stack frames of a failed test; test and sealed files stay unnamed,
   *  so `testVisibility: none` learns nothing about the tests from them. */
  const feedback: ScopedRunFeedback = {
    ...(task.response.failureStackFrames === "workspace"
      ? {
          stackFrames: {
            excluded: new Set([
              ...task.tests.files,
              ...task.qualification.protectedFiles.map((file) => file.path),
            ]),
          },
        }
      : {}),
    ...(task.response.collectionErrorLocation === "on" ? { collectionErrorLocation: true } : {}),
  };
  return {
    async runPreScripts({ round, solutionFiles, recordIgnored = true, reviewFailure }) {
      const outputs: string[] = [];
      for (const script of task.tests.preScripts) {
        const check = await runPreScript(
          workspace,
          task.tests.packageRoot,
          preScriptInvocation(task, script),
          task.tests.timeoutMs,
          spawnCollect,
          undefined,
          environment.sweepTestRemains,
        );
        environment.sweepTestRemains();
        environment.addInfrastructureRetries(check.infrastructureRetries);
        if (check.infrastructure || check.infrastructureRetries > 0) {
          environment.preScriptExecutions.push({ round, ...check.execution });
        }
        if (check.infrastructure) {
          logger.log(
            `${script}: execution environment crashed, also after ${check.infrastructureRetries} retry/retries; run not evaluable`,
          );
          environment.writeProcessDump(`${script}: Ausführungsumgebung abgestürzt`);
          return { kind: "infrastructure", script, message: check.message };
        }
        if (check.ok) {
          outputs.push(check.output);
          continue;
        }
        let output = check.output;
        let message = check.message;
        if (
          solutionScope !== null &&
          script === "typecheck" &&
          check.execution.signal === null &&
          !check.execution.timedOut
        ) {
          const solutionScoped = scopeTypecheckToSolution(check.output, {
            workspace,
            packageRoot: task.tests.packageRoot,
            solutionFiles: [...solutionFiles()],
            ...solutionScope,
            // Version tasks with a per-round checker plan: unused-code TS6xxx count only by file.
            ...(task.tests.typecheck ? { fileScopedTs6: true } : {}),
          });
          if (solutionScoped.linked.length) {
            logger.log(
              `${script}: ${solutionScoped.linked.length} diagnostic(s) outside the solution files counted as linked to the solution`,
            );
          }
          if (recordIgnored && solutionScoped.ignored.length) {
            environment.typecheckIgnoredDiagnostics.push({
              round,
              script,
              total: solutionScoped.ignored.length,
              diagnostics: solutionScoped.ignored.slice(0, IGNORED_DIAGNOSTICS_LIMIT),
            });
          }
          if (solutionScoped.ok) {
            logger.log(
              `${script}: ${solutionScoped.ignored.length} diagnostic(s) only outside the solution files, not counted`,
            );
            continue;
          }
          output = solutionScoped.output;
          message = fatalErrorExcerpt(output) || check.message;
        }
        const failure: PreScriptFailure = { script, message, output };
        const counted = reviewFailure ? reviewFailure(failure) : failure;
        if (counted === null) continue;
        return { kind: "static", ...counted };
      }
      return { kind: "ok", output: outputs.join("\n") };
    },
    async runTests({ applied, testNamePattern, infrastructureDump }) {
      const run = await runScopedAsync(
        workspace,
        // The manifest carries the plan as JSON; its shape is checked where the task is compiled.
        task.tests.plan as unknown as Parameters<typeof runScopedAsync>[1],
        task.tests.files,
        testRunTimeoutMs ?? task.tests.timeoutMs,
        task.tests.packageRoot,
        undefined,
        testNamePattern,
        limits,
        feedback,
      );
      environment.sweepTestRemains();
      const evaluation = testEvaluation(run, applied, snapshotFeedback);
      if (evaluation.kind === "infrastructure") {
        environment.writeProcessDump(
          infrastructureDump ?? "Testlauf: Ausführungsumgebung abgestürzt",
        );
      }
      return {
        run,
        execution: {
          ...(testRunTimeoutMs === undefined ? {} : { timeoutMs: testRunTimeoutMs }),
          ...run.telemetry,
          ...run,
        },
        evaluation,
      };
    },
  };
}
