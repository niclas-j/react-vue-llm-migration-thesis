import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  classifyInfrastructureFailure,
  type InfrastructureFailureKind,
} from "../../experiment-core/src/infrastructure.js";
import { resolveInside } from "../../experiment-core/src/fs.js";
import { spawnCollect } from "../../experiment-core/src/child-process.js";
import { fatalErrorExcerpt } from "../../experiment-core/src/error-excerpt.js";
import {
  installedNodeRuntimePrefix,
  installedRuntimeNodeMajor,
  managedPackageManagerCommand,
  unmanagedPackageManagerCommand,
} from "./node-runtime.js";
import {
  detectPackageManager,
  resolvePackageManagerRoot,
  validationProcessEnvironment,
} from "./validation-environment.js";
import { needsOpensslLegacyProvider, withOpensslLegacyProvider } from "./environment-repairs.js";

export type PostPassStage = "typecheck" | "build";

export interface PostPassCheckPlan {
  stage: PostPassStage;
  scriptName: string;
}

export interface PostPassCheckTelemetry {
  stage: PostPassStage;
  scriptName: string;
  command: string;
  args: string[];
  cwd: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  spawnErrorCode: string | null;
  timedOut: boolean;
  durationMs: number;
  ok: boolean;
  logFile: string;
  logTruncated: boolean;
  /** Nur gesetzt, wenn das Skript erst mit dem fehlergetriggerten Legacy-Provider lief. */
  environmentRepairs?: ["openssl-legacy-provider"];
}

export interface PostPassFailure {
  stage: PostPassStage;
  errorKind: "typecheck-failed" | "build-failed";
  message: string;
  infrastructureKind: InfrastructureFailureKind | null;
}

export interface PostPassValidationResult {
  ok: boolean;
  checks: PostPassCheckTelemetry[];
  /** First failure; the validation stops there unless `continueOnFailure` is set. */
  failure?: PostPassFailure;
  /** Only with `continueOnFailure`: every failed check in plan order. */
  failures?: PostPassFailure[];
}

type RunProcess = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    killSignal: NodeJS.Signals;
    maxBuffer: number;
    encoding: BufferEncoding;
  },
) => SpawnSyncReturns<string>;

const TYPECHECK_SCRIPTS = ["typecheck", "type-check", "check:types", "test:types"] as const;
const TYPECHECK_COMMAND =
  /\b(?:vue-)?tsc\b|\brun(?:-s|-p)?\s+(?:typecheck|type-check|check:types|test:types)\b/;
const TYPECHECK_FAILURE = /\berror\s+TS\d{4}\b|\bTS\d{4}:/i;
const POST_PASS_LOG_CAP_BYTES = 2 * 1024 * 1024;

function packageScripts(packageDir: string): Record<string, string> {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    return Object.fromEntries(
      Object.entries(pkg.scripts ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/**
 * Nutzt ausschließlich native, bereits bei der Repository-Validation belegte Paketskripte.
 * Enthält der Build selbst einen Typecheck, wird er nicht doppelt ausgeführt.
 */
export function planPostPassChecks(packageDir: string): PostPassCheckPlan[] {
  const scripts = packageScripts(packageDir);
  const build = scripts.build;
  const typecheck = TYPECHECK_SCRIPTS.find((name) => scripts[name]);
  const checks: PostPassCheckPlan[] = [];
  if (typecheck && !(build && TYPECHECK_COMMAND.test(build))) {
    checks.push({ stage: "typecheck", scriptName: typecheck });
  }
  if (build) checks.push({ stage: "build", scriptName: "build" });
  return checks;
}

/** Nur echte TS-Diagnosen zählen. Die bloße Nennung von `tsc` genügt nicht: npm echot die
 *  Skriptzeile (`> vite build && vue-tsc …`) in den Log, und ein reiner Rollup-Resolve-Fehler
 *  wäre sonst als `typecheck-failed` verbucht. */
function istTypecheckFehler(output: string): boolean {
  return output
    .split(/\r?\n/)
    .some((line) => !line.startsWith("> ") && TYPECHECK_FAILURE.test(line));
}

function compactDiagnostic(output: string): string {
  const value = output.trim();
  const excerpt = fatalErrorExcerpt(value, 6000);
  return excerpt.length < value.length ? `${excerpt}…` : excerpt;
}

function boundedLog(output: string): { content: string; truncated: boolean } {
  if (Buffer.byteLength(output) <= POST_PASS_LOG_CAP_BYTES) {
    return { content: output, truncated: false };
  }
  const half = Math.floor(POST_PASS_LOG_CAP_BYTES / 2);
  return {
    content:
      `${output.slice(0, half)}\n\n` +
      `… Post-PASS-Log auf ${POST_PASS_LOG_CAP_BYTES} Byte begrenzt …\n\n` +
      output.slice(-half),
    truncated: true,
  };
}

interface PostPassSetup {
  packageDir: string;
  plans: PostPassCheckPlan[];
  runtimePrefix: string[];
  manager: string[];
  nodeMajor: number;
}

/** Derselbe fehlergetriggerte Legacy-Provider-Retry wie in der Validation. */
function needsPostPassOpensslRetry(
  setup: PostPassSetup,
  result: { status: number | null; stdout?: string | null; stderr?: string | null },
  env: NodeJS.ProcessEnv,
): boolean {
  return (
    result.status !== 0 &&
    needsOpensslLegacyProvider(
      `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
      setup.nodeMajor,
      env,
    )
  );
}

export interface PostPassOptions {
  tree: string;
  packageRoot: string;
  round: number;
  logDir: string;
  timeout: number;
  /** Absent = every planned stage; otherwise only the listed ones (planning is unchanged). */
  stages?: readonly PostPassStage[];
  /** Run every planned check even after a failure (record-only use); absent = stop at the first. */
  continueOnFailure?: boolean;
}

const POST_PASS_SPAWN = {
  // Node killt beim Timeout nur das direkte Kind; SIGTERM ließe den Testrunner weiterlaufen.
  killSignal: "SIGKILL",
  maxBuffer: 64 * 1024 * 1024,
} as const;

function preparePostPass(options: PostPassOptions): PostPassSetup {
  const packageDir = resolveInside(
    options.tree,
    options.packageRoot,
    "Unsicherer Post-PASS-Paketroot",
  );
  const plans = planPostPassChecks(packageDir).filter(
    (plan) => options.stages === undefined || options.stages.includes(plan.stage),
  );
  const managerRoot = resolvePackageManagerRoot(options.tree, packageDir);
  const packageManager = detectPackageManager(managerRoot);
  const runtimePrefix = installedNodeRuntimePrefix(options.tree, packageDir, packageManager);
  const manager = runtimePrefix.length
    ? managedPackageManagerCommand(packageManager, managerRoot)
    : unmanagedPackageManagerCommand(packageManager, managerRoot);
  return {
    packageDir,
    plans,
    runtimePrefix,
    manager,
    nodeMajor: installedRuntimeNodeMajor(options.tree, packageDir),
  };
}

function postPassInvocation(
  setup: PostPassSetup,
  plan: PostPassCheckPlan,
  options: PostPassOptions,
): { command: string; args: string[]; logFile: string } {
  const full = [...setup.runtimePrefix, ...setup.manager, "run", plan.scriptName];
  return {
    command: full[0],
    args: full.slice(1),
    logFile: path.join(options.logDir, `post-pass-r${options.round}-${plan.stage}.log`),
  };
}

/** Gemeinsame Nachbereitung eines Checks; `failure` beendet die Validierung sofort. */
function postPassOutcome(
  setup: PostPassSetup,
  plan: PostPassCheckPlan,
  invocation: { command: string; args: string[]; logFile: string },
  result: SpawnSyncReturns<string>,
  durationMs: number,
): { telemetry: PostPassCheckTelemetry; failure?: PostPassValidationResult["failure"] } {
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const log = boundedLog(output);
  fs.writeFileSync(
    invocation.logFile,
    `# ${plan.stage}: ${invocation.command} ${invocation.args.join(" ")}\n\n${log.content}`,
  );
  const spawnErrorCode = (result.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  const infrastructureKind = classifyInfrastructureFailure({
    spawnErrorCode,
    signal: result.signal,
    stderr: output,
    reportPresent: false,
    reportParsed: false,
  });
  const telemetry: PostPassCheckTelemetry = {
    stage: plan.stage,
    scriptName: plan.scriptName,
    command: invocation.command,
    args: invocation.args,
    cwd: setup.packageDir,
    status: result.status,
    signal: result.signal,
    spawnErrorCode,
    timedOut: spawnErrorCode === "ETIMEDOUT",
    durationMs,
    ok: result.status === 0,
    logFile: invocation.logFile,
    logTruncated: log.truncated,
  };
  console.error(
    `  Post-PASS ${plan.stage}: ${telemetry.ok ? "PASS" : "FAIL"} (${Math.round(durationMs / 1000)}s)`,
  );
  if (telemetry.ok) return { telemetry };
  const errorKind =
    plan.stage === "typecheck" || istTypecheckFehler(output) ? "typecheck-failed" : "build-failed";
  return {
    telemetry,
    failure: {
      stage: plan.stage,
      errorKind,
      message:
        compactDiagnostic(output) || `${plan.stage} endete mit Status ${String(result.status)}`,
      infrastructureKind,
    },
  };
}

function postPassResult(
  checks: PostPassCheckTelemetry[],
  failures: PostPassFailure[],
  options: PostPassOptions,
): PostPassValidationResult {
  if (!failures.length) return { ok: true, checks };
  return {
    ok: false,
    checks,
    failure: failures[0],
    ...(options.continueOnFailure ? { failures } : {}),
  };
}

/** Führt die teuren nativen Checks genau einmal nach einem grünen scoped Test aus. */
export function runPostPassValidation(
  options: PostPassOptions & { run?: RunProcess },
): PostPassValidationResult {
  const setup = preparePostPass(options);
  const run =
    options.run ?? ((command, args, spawnOptions) => spawnSync(command, args, spawnOptions));
  const checks: PostPassCheckTelemetry[] = [];
  const failures: PostPassFailure[] = [];
  for (const plan of setup.plans) {
    console.error(`  Post-PASS ${plan.stage}: natives Skript "${plan.scriptName}" startet …`);
    const invocation = postPassInvocation(setup, plan, options);
    const started = Date.now();
    const spawn = (env: NodeJS.ProcessEnv) =>
      run(invocation.command, invocation.args, {
        ...POST_PASS_SPAWN,
        cwd: setup.packageDir,
        env,
        timeout: options.timeout,
        encoding: "utf8",
      });
    const env = validationProcessEnvironment();
    let result = spawn(env);
    const repaired = needsPostPassOpensslRetry(setup, result, env);
    if (repaired) result = spawn(withOpensslLegacyProvider(env));
    const outcome = postPassOutcome(setup, plan, invocation, result, Date.now() - started);
    if (repaired) outcome.telemetry.environmentRepairs = ["openssl-legacy-provider"];
    checks.push(outcome.telemetry);
    if (outcome.failure) {
      if (!options.continueOnFailure) return { ok: false, checks, failure: outcome.failure };
      failures.push(outcome.failure);
    }
  }
  return postPassResult(checks, failures, options);
}

/** Nicht blockierende Variante für Runner, die mehrere Jobs in einem Event-Loop fahren. */
export async function runPostPassValidationAsync(
  options: PostPassOptions,
): Promise<PostPassValidationResult> {
  const setup = preparePostPass(options);
  const checks: PostPassCheckTelemetry[] = [];
  const failures: PostPassFailure[] = [];
  for (const plan of setup.plans) {
    console.error(`  Post-PASS ${plan.stage}: natives Skript "${plan.scriptName}" startet …`);
    const invocation = postPassInvocation(setup, plan, options);
    const started = Date.now();
    const spawn = (env: NodeJS.ProcessEnv) =>
      spawnCollect(invocation.command, invocation.args, {
        ...POST_PASS_SPAWN,
        cwd: setup.packageDir,
        env,
        timeoutMs: options.timeout,
      });
    const env = validationProcessEnvironment();
    let result = await spawn(env);
    const repaired = needsPostPassOpensslRetry(setup, result, env);
    if (repaired) result = await spawn(withOpensslLegacyProvider(env));
    const outcome = postPassOutcome(setup, plan, invocation, result, Date.now() - started);
    if (repaired) outcome.telemetry.environmentRepairs = ["openssl-legacy-provider"];
    checks.push(outcome.telemetry);
    if (outcome.failure) {
      if (!options.continueOnFailure) return { ok: false, checks, failure: outcome.failure };
      failures.push(outcome.failure);
    }
  }
  return postPassResult(checks, failures, options);
}
