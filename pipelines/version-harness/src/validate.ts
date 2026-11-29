/**
 * Validiert einen Migrations-Kandidaten: klont das Repo, materialisiert per `git worktree` je einen
 * Baum an beforeRef und afterRef, installiert Dependencies und fuehrt die Tests jedes Baums aus.
 * Zweck: beide Endpunkte muessen fuer sich gruen sein, bevor sie als Orakel taugen (der afterRef
 * liefert spaeter die Ziel-Tests). Alte Repos brauchen oft aeltere Node-Versionen — bei typischen
 * Signaturen (node-sass, engine-Fehler, OpenSSL) EIN Fallback-Versuch mit Node 16 ueber einen
 * verfuegbaren Versionsmanager (mise/fnm); ohne Manager wird sauber als Fehler gemeldet.
 *
 * Deterministisch/idempotent: Klon und Install werden uebersprungen, wenn bereits vorhanden und ok
 * (Marker-Datei); --force erzwingt den Neuaufbau.
 *
 * Usage: tsx src/validate.ts <owner/repo> [--before=<ref>] [--after=<ref>] [--force] [--work=<root>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, flag, hasFlag, isRepoSlug, positional, repoSlug } from "./config.js";
import {
  buildFullTestArgs,
  buildNativeTestArgs,
  classifyValidationTestFailure,
  directStructuredRunnerCommand,
  engineAllowsMajor,
  isHostEnvironmentFailure,
  resolveEffectiveNode,
  packageScriptSeparator,
  runnerOutputEnvironment,
  parseMochaJsonOutput,
  shouldRetryJestWithForceExit,
  validationFailureCategory,
  type Runner,
  type TestPlan,
  type ValidationFailureCategory,
  type ValidationFailureKind,
  type NodeResolution,
} from "./test-runner.js";
import type { Candidate, Framework } from "./types.js";
import { candidateManifestPath } from "./candidate-manifest.js";
import { yarnMirrorRecovery } from "./registry-recovery.js";
import { declaredPackageManager, isYarnBerry } from "./yarn-runtime.js";
import {
  HISTORICAL_NODE_RETRY_LIMIT,
  LEGACY_VALIDATION_POLICY_VERSION,
  VALIDATION_COMMAND_TIMEOUT_MS,
  VALIDATION_FULL_TEST_TIMEOUT_MS,
  VALIDATION_POLICY_VERSION,
  VALIDATION_PROTOCOL,
  VALIDATION_SCHEMA_VERSION,
  VALIDATION_WORKSPACE_BUILD_TIMEOUT_MS,
} from "./harness-policy.js";
import {
  lernaBootstrapScript,
  configureValidationPackageCaches,
  detectPackageManager,
  isWorkspaceRoot,
  readNodeDeclaration,
  readNodeSassVersion,
  resolvePackageBinary,
  resolvePackageManagerRoot,
  validationProcessEnvironment,
  workspaceBuildScript,
} from "./validation-environment.js";
import { cloneRepositoryWithCache, gitCacheRoot } from "./git-cache.js";
import { recordTiming, timed } from "./step-timing.js";
import {
  cappedNodeResolution,
  managedPackageManagerCommand,
  managerBinary,
  markerNodeSpecifier,
  nodeAttemptLadder,
  nodeManagerPrefix,
  nodePrefixFor,
  nodeSassNodeCeiling,
  pnpmPackageSpecifier,
} from "./node-runtime.js";
import { detectTestPlanFromDirectory } from "./workspace-test-plan.js";
import {
  nodePlanAfterMajorRetry,
  planNodeMajorRetry,
  recordedNodeSelection,
} from "./validation-node-plan.js";
import {
  materializeWorktree as materializeWorktreeAt,
  type WorktreeGit,
} from "./worktree-materialization.js";
import {
  assertHarnessDiskReserve,
  assertHarnessMemoryReserve,
  classifyInfrastructureFailure,
  InfrastructureError,
  prepareHarnessTempEnvironment,
  type InfrastructureFailureKind,
} from "../../experiment-core/src/infrastructure.js";
import { resolveInside } from "../../experiment-core/src/fs.js";
import {
  formatRegistryMirrorSummary,
  hasRegistryMirrorFindings,
  registryMirrorCandidateFiles,
  rewriteMirrorUrlsInText,
  rewriteRegistryMirrors,
  type RegistryMirrorRepair,
  type RegistryMirrorSummary,
} from "../../experiment-core/src/registry-mirrors.js";
import { trackedFilesIfGit } from "./tracked-files.js";
import {
  applyEnvironmentRepairs,
  needsEngineStrictOverride,
  needsOpensslLegacyProvider,
  nodeMajorOf,
  nodeMajorRetrySignature,
  type EnvironmentRepairKind,
  type NodeMajorRetrySignature,
} from "./environment-repairs.js";

const INSTALL_TIMEOUT_MS = 1_200_000; // 20 min
const PROCESS_GROUP_RUNNER = fileURLToPath(new URL("./process-group-runner.mjs", import.meta.url));
const MAX_RECOVERY_TARBALL_BYTES = 100 * 1024 * 1024;
const ENGINE_SIGNATURES =
  /node-sass|Unsupported engine|engine "node"|digital envelope routines|ERR_OSSL|node-gyp|gyp ERR|python2|ERR_REQUIRE_ESM|ERR_INVALID_THIS|SyntaxError:/i;
const TTYPESCRIPT_NODE_16_SIGNATURE =
  /ttypescript[\\/]lib[\\/]loadTypescript\.js[\s\S]*Cannot set property constructor[\s\S]*only a getter/i;
const MISSING_WORKSPACE_BUILD_SIGNATURE = /Cannot find module ['"]@[^'"]+['"]/i;

/**
 * Fehlergetriggerte Umgebungsreparaturen des gerade bearbeiteten Baums. Die Validierung läuft
 * synchron und Baum für Baum; jeder Baum beginnt ohne Reparatur, `sh` wendet die belegten an.
 */
let treeEnvironmentRepairs = new Set<EnvironmentRepairKind>();

function resetTreeEnvironmentRepairs(): void {
  treeEnvironmentRepairs = new Set();
}

type EnvironmentRepairFindings = Partial<Record<"before" | "after", EnvironmentRepairKind[]>>;

/** Neu an ein Log angehängter Text seit `offset` (Logs überdauern Läufe, alte Signaturen zählen nicht). */
function logSize(logFile: string): number {
  try {
    return fs.statSync(logFile).size;
  } catch {
    return 0;
  }
}

function logTail(logFile: string, offset: number): string {
  try {
    return fs.readFileSync(logFile).subarray(offset).toString("utf8");
  } catch {
    return "";
  }
}

interface TreeResult {
  ref: string;
  sha: string;
  install: {
    status: "ok" | "fail" | "skipped";
    packageManager: ReturnType<typeof detectPackageManager>;
    command?: string;
    fallback: boolean;
  };
  tests: {
    ok: boolean;
    numTotal?: number;
    numPassed?: number;
    numFailed?: number;
    forceExit?: boolean;
    directRunner?: boolean;
    runner: Runner;
  };
  node: string;
  nodeSelection?: NodeResolution;
  /** Reihenfolge der tatsächlich versuchten Node-Majors (Provenienz der Umgebungswahl). */
  nodeAttempts?: string[];
  build: {
    ok: boolean;
    status: number | null;
    command: string;
    failureKind?: InfrastructureFailureKind;
  } | null;
  testRepetitions: {
    index: number;
    tests: {
      ok: boolean;
      numTotal?: number;
      numPassed?: number;
      numFailed?: number;
      forceExit?: boolean;
      directRunner?: boolean;
      runner: Runner;
    };
  }[];
  failure?: {
    stage: "install" | "build" | "test" | "blocked";
    kind: ValidationFailureKind;
    category: ValidationFailureCategory;
    repetition?: number;
  };
  stableGreen: boolean;
  /** Node-Major-Signatur des gescheiterten Testlaufs; nicht serialisiert (Provenienz im Paar). */
  nodeRetrySignature?: NodeMajorRetrySignature;
}

interface RunOut {
  status: number | null;
  stdout: string;
  stderr: string;
  signal?: NodeJS.Signals | null;
  errorCode?: string;
  verifiedMirror?: boolean;
  workspaceBootstrapCommand?: string;
}

function sh(
  cmd: string,
  args: string[],
  cwd: string,
  timeout: number,
  logFile?: string,
  extraEnv: NodeJS.ProcessEnv = {},
): RunOut {
  const stage = `${cmd} ${args[0] ?? ""}`.trim();
  try {
    assertHarnessDiskReserve(cwd, stage);
    assertHarnessMemoryReserve(stage);
  } catch (error) {
    if (!(error instanceof InfrastructureError)) throw error;
    if (logFile) {
      fs.appendFileSync(logFile, `\n${error.message}\n[exit-status: nicht gestartet]\n`);
    }
    return {
      status: null,
      stdout: "",
      stderr: error.message,
      errorCode: error.kind === "memory-pressure" ? "ENOMEM" : "ENOSPC",
    };
  }
  const env = {
    ...applyEnvironmentRepairs(validationProcessEnvironment(), treeEnvironmentRepairs),
    ...extraEnv,
  };
  // Der dedizierte Runner erzeugt selbst die Prozessgruppe. GNU timeout kann bereits beendete
  // npm-/npx-Wrapper nicht mehr bis zu deren weiterlaufenden Jest-Kindern verfolgen.
  const r = spawnSync(process.execPath, [PROCESS_GROUP_RUNNER, String(timeout), cmd, ...args], {
    cwd,
    encoding: "utf8",
    timeout: timeout + 10_000,
    maxBuffer: 64 * 1024 * 1024,
    // Hostweite npm-Sicherheits-/Paketfreigaben dürfen historische Repositories nicht verändern.
    // Projektlokale .npmrc-Dateien werden trotz des leeren User-Configs weiterhin berücksichtigt.
    env,
  });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  if (logFile) {
    fs.appendFileSync(
      logFile,
      `\n$ ${cmd} ${args.join(" ")}\n${out}\n[exit-status: ${String(r.status)}]\n`,
    );
  }
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    signal: r.signal,
    errorCode: (r.error as NodeJS.ErrnoException | undefined)?.code,
  };
}

function removeInstalledModules(root: string): void {
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const target = path.join(directory, entry.name);
      if (entry.name === "node_modules") {
        fs.rmSync(target, { recursive: true, force: true });
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        visit(target);
      }
    }
  };
  visit(root);
}

function retryYarnWithVerifiedMirror(
  tree: string,
  logsDir: string,
  command: string[],
  failed: RunOut,
  logFile: string,
): RunOut {
  const lockPath = path.join(tree, "yarn.lock");
  if (!fs.existsSync(lockPath)) return failed;
  const originalLock = fs.readFileSync(lockPath, "utf8");
  const recovery = yarnMirrorRecovery(originalLock, failed.stdout + failed.stderr);
  if (!recovery) return failed;

  const cacheDir = path.join(logsDir, "package-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const archive = path.join(
    cacheDir,
    `${recovery.sha512.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}.tgz`,
  );
  const download = sh(
    "curl",
    [
      "-fsSL",
      "--max-filesize",
      String(MAX_RECOVERY_TARBALL_BYTES),
      recovery.mirrorUrl,
      "-o",
      archive,
    ],
    tree,
    VALIDATION_COMMAND_TIMEOUT_MS,
    logFile,
  );
  if (download.status !== 0) return failed;
  if (fs.statSync(archive).size > MAX_RECOVERY_TARBALL_BYTES) return failed;
  const actual = createHash("sha512").update(fs.readFileSync(archive)).digest("base64");
  if (actual !== recovery.sha512) {
    fs.appendFileSync(
      logFile,
      "\nMirror-Tarball verworfen: SHA-512 weicht vom Yarn-Lockfile ab.\n",
    );
    return failed;
  }

  fs.appendFileSync(
    logFile,
    "\nRetry mit byteidentischem, SHA-512-verifiziertem Mirror-Tarball.\n",
  );
  fs.writeFileSync(lockPath, originalLock.replaceAll(recovery.originalUrl, recovery.mirrorUrl));
  try {
    removeInstalledModules(tree);
    const retry = sh(command[0], command.slice(1), tree, INSTALL_TIMEOUT_MS, logFile);
    return { ...retry, verifiedMirror: retry.status === 0 || undefined };
  } finally {
    fs.writeFileSync(lockPath, originalLock);
  }
}

type RegistryMirrorFindings = Partial<Record<"before" | "after", RegistryMirrorSummary>>;

/**
 * Ein abgebrochener Vorlauf kann umgeschriebene Lockfiles im Baum hinterlassen; die Reparatur fände
 * dann nichts mehr und die Provenienz ginge verloren. Zurückgesetzt werden nur geänderte Dateien,
 * deren Commit-Fassung selbst Mirror-URLs trägt, alle übrigen Bäume bleiben unberührt.
 */
function resetInterruptedRegistryRepairs(tree: string, tracked: ReadonlySet<string>): void {
  const files = registryMirrorCandidateFiles(tree, tracked);
  if (!files.length) return;
  const status = sh(
    "git",
    ["status", "--porcelain", "-z", "--untracked-files=no", "--", ...files],
    tree,
    VALIDATION_COMMAND_TIMEOUT_MS,
  );
  if (status.status !== 0) return;
  const dirty = status.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3))
    .filter((file) => {
      const committed = sh("git", ["show", `HEAD:${file}`], tree, VALIDATION_COMMAND_TIMEOUT_MS);
      return committed.status === 0 && rewriteMirrorUrlsInText(committed.stdout).urlsRewritten > 0;
    });
  if (!dirty.length) return;
  sh("git", ["checkout", "HEAD", "--", ...dirty], tree, VALIDATION_COMMAND_TIMEOUT_MS);
  console.error(
    `[umgebung] ${timingRepository()}: Reste einer abgebrochenen Mirror-Reparatur zurückgesetzt (${dirty.join(", ")})`,
  );
}

/**
 * Mirror-URLs gelten nur für Installation, Build und Tests eines Baums als umgeschrieben; danach
 * stellt `restore()` die Commit-Fassung wieder her. Rehydrierungsprüfungen (`git status`),
 * Symbolgewinnung und die Workspace-Layer der Datensätze sehen so ausschließlich versionierte
 * Inhalte, und der Lockfile-Hash des Experiment-Installvertrags bleibt der des Commits.
 */
function repairRegistryMirrors(tree: string, label: "before" | "after"): RegistryMirrorRepair {
  const tracked = trackedFilesIfGit(tree);
  if (tracked) resetInterruptedRegistryRepairs(tree, tracked);
  const repair = rewriteRegistryMirrors(tree, tracked ? { files: tracked } : {});
  if (hasRegistryMirrorFindings(repair.summary)) {
    console.error(
      `[umgebung] ${timingRepository()} ${label}: ${formatRegistryMirrorSummary(repair.summary)}`,
    );
  }
  return repair;
}

function isClassicYarn(tree: string): boolean {
  try {
    return /yarn lockfile v1/i.test(
      fs.readFileSync(path.join(tree, "yarn.lock"), "utf8").slice(0, 200),
    );
  } catch {
    return false;
  }
}

function yarnCommand(tree: string): string[] {
  return isClassicYarn(tree) ? ["npx", "-y", "yarn@1.22.22"] : ["yarn"];
}

function packageManagerCommand(
  pm: ReturnType<typeof detectPackageManager>,
  tree: string,
  managedByNodePrefix = false,
  nodeMajor?: string,
): string[] {
  const binary = managerBinary(pm);
  if (binary === "npm") return [binary];
  if (managedByNodePrefix) return managedPackageManagerCommand(pm, tree);
  if (binary === "yarn" && isYarnBerry(tree)) return ["npx", "-y", "corepack@0.17.0", "yarn"];
  const declared = declaredPackageManager(tree);
  if (declared?.startsWith(`${binary}@`)) return ["npx", "-y", declared];
  return binary === "yarn"
    ? yarnCommand(tree)
    : ["npx", "-y", pnpmPackageSpecifier(tree, nodeMajor)];
}

/** Engine-Bereich des validierten Pakets, ersatzweise des Workspace-Roots. */
function effectiveEngineRange(tree: string, packageDir: string): string | undefined {
  return (
    readNodeDeclaration(packageDir, { includeCi: false }).engineRange ??
    readNodeDeclaration(tree, { includeCi: false }).engineRange
  );
}

function treeCommitDate(tree: string): string {
  return sh(
    "git",
    ["show", "-s", "--format=%cI", "HEAD"],
    tree,
    VALIDATION_COMMAND_TIMEOUT_MS,
  ).stdout.trim();
}

/**
 * Obere Node-Schranke aus node-sass: dessen Prebuilt-Binaries enden bei einer festen Node-Major.
 * Darüber übersetzt node-gyp aus dem Quelltext und scheitert an der fehlenden python2-Toolchain.
 */
function nativeBindingNodeCeiling(tree: string, packageDir: string): number | undefined {
  return (
    nodeSassNodeCeiling(readNodeSassVersion(packageDir)) ??
    nodeSassNodeCeiling(readNodeSassVersion(tree))
  );
}

function preferredNodeVersion(tree: string, packageDir: string): NodeResolution | undefined {
  const commitDate = treeCommitDate(tree);
  const resolved = resolveEffectiveNode(
    readNodeDeclaration(tree, { commitDate, includeCi: true }),
    packageDir === tree
      ? undefined
      : readNodeDeclaration(packageDir, { commitDate, includeCi: true }),
  );
  return cappedNodeResolution(resolved, nativeBindingNodeCeiling(tree, packageDir));
}

function installArgs(
  pm: ReturnType<typeof detectPackageManager>,
  tree: string,
  managedByNodePrefix = false,
  nodeMajor?: string,
): string[][] {
  const manager = packageManagerCommand(pm, tree, managedByNodePrefix, nodeMajor);
  switch (pm) {
    case "pnpm":
      // Wie bei npm und Yarn folgt dem reproduzierenden Lauf eine Variante, die ein Lockfile mit
      // abweichendem Format nicht als Abbruchgrund behandelt.
      return [
        [...manager, "install", "--frozen-lockfile"],
        [...manager, "install", "--no-frozen-lockfile"],
      ];
    case "yarn":
      return [
        [...manager, "install", "--frozen-lockfile"],
        [...manager, "install", "--frozen-lockfile", "--ignore-engines"],
      ];
    case "npm-ci":
      return [
        [...manager, "ci", "--no-audit", "--no-fund"],
        [...manager, "ci", "--legacy-peer-deps", "--no-audit", "--no-fund"],
      ];
    default:
      return [
        [...manager, "install", "--no-audit", "--no-fund"],
        [...manager, "install", "--legacy-peer-deps", "--no-audit", "--no-fund"],
      ];
  }
}

/** Test-Runner aus package.json.scripts.test ableiten; Watch-Modus wird zu run/ci gezwungen. */
function detectTestPlan(tree: string, packageDir: string): TestPlan {
  try {
    return detectTestPlanFromDirectory(tree, packageDir);
  } catch {
    /* fallthrough */
  }
  return { runner: "unknown" };
}

function runTestsUntimed(
  tree: string,
  packageManagerRoot: string,
  plan: TestPlan,
  pm: TreeResult["install"]["packageManager"],
  logsDir: string,
  label: string,
  sha: string,
  repetition: number,
  prefix: string[] = [],
): {
  ok: boolean;
  numTotal?: number;
  numPassed?: number;
  numFailed?: number;
  forceExit?: boolean;
  directRunner?: boolean;
  failureKind?: ValidationFailureKind;
} {
  const logFile = path.join(logsDir, `${label}-r${repetition}-test.log`);
  const packageScope = path.relative(packageManagerRoot, tree) || ".";
  const scopeHash = createHash("sha256").update(packageScope).digest("hex").slice(0, 8);
  const reportStem = `${label}-${sha.slice(0, 12)}-${scopeHash}-r${repetition}`;
  const reportPath = path.join(logsDir, `${reportStem}-report.json`);
  fs.rmSync(reportPath, { force: true });
  const runner = plan.runner;
  let cmd: string[] = [];
  const localRunner = resolvePackageBinary(tree, packageManagerRoot, runner);
  let ranDirectJest = false;
  const scriptRunnerArgs = [...(plan.reportScriptArgs ?? []), ...(plan.runnerArgs ?? [])];
  const runnerArgs = buildFullTestArgs(runner, reportPath, scriptRunnerArgs);
  const outputEnv = runnerOutputEnvironment(runner);
  if (runner === "jest" && plan.forceExit) runnerArgs.push("--forceExit");
  if (runner === "unknown") {
    fs.appendFileSync(
      logFile,
      "\nKein unterstützter strukturierter Test-Runner (Jest/Vitest/Mocha).\n",
    );
    return {
      ok: false,
      numTotal: 0,
      numPassed: 0,
      numFailed: 0,
      failureKind: "unsupported-test-runner",
    };
  }

  const packageRunner = packageManagerCommand(pm, packageManagerRoot, prefix.length > 0);
  if (plan.requiresNativeTest && plan.scriptName) {
    const nativeCommand = [
      ...prefix,
      ...packageRunner,
      "run",
      plan.scriptName,
      ...packageScriptSeparator(pm),
      ...buildNativeTestArgs(runner, scriptRunnerArgs),
    ];
    fs.appendFileSync(
      logFile,
      "\nKomplexes Testskript: zuerst native Vollsuite im nichtinteraktiven CI-Modus, danach separater strukturierter Reportlauf.\n",
    );
    const nativeRun = sh(
      nativeCommand[0],
      nativeCommand.slice(1),
      tree,
      VALIDATION_FULL_TEST_TIMEOUT_MS,
      logFile,
      outputEnv,
    );
    if (nativeRun.status !== 0) {
      const infrastructure = classifyInfrastructureFailure({
        spawnErrorCode: nativeRun.errorCode,
        signal: nativeRun.signal,
        stderr: nativeRun.stdout + nativeRun.stderr,
        reportPresent: false,
        reportParsed: false,
      });
      return {
        ok: false,
        numTotal: 0,
        numPassed: 0,
        numFailed: 0,
        failureKind:
          infrastructure ?? (nativeRun.status === 124 ? "test-timeout" : "test-command-failed"),
      };
    }
  }

  if (plan.reportScriptName) {
    const separator = packageScriptSeparator(pm);
    cmd = [
      ...packageRunner,
      "run",
      plan.reportScriptName,
      ...separator,
      ...(plan.reportScriptArgs ?? []),
      ...runnerArgs,
    ];
  } else {
    cmd = directStructuredRunnerCommand(runner, localRunner, plan.runnerArgs ?? [], runnerArgs);
    if (!cmd.length) {
      fs.appendFileSync(
        logFile,
        "\nWeder ein auflösbares Testskript noch ein paketlokales Runner-Binary vorhanden; ein Registry-Runner ohne Projektkonfiguration wäre kein Orakel.\n",
      );
      return {
        ok: false,
        numTotal: 0,
        numPassed: 0,
        numFailed: 0,
        failureKind: "test-runner-unavailable",
      };
    }
  }
  let full = [...prefix, ...cmd];
  let run = sh(full[0], full.slice(1), tree, VALIDATION_FULL_TEST_TIMEOUT_MS, logFile, outputEnv);
  let forceExit = plan.forceExit === true;
  let numPassed: number | undefined;
  let numFailed: number | undefined;
  let numTotal: number | undefined;
  let report: any = null;
  let reportPresent = false;
  let reportParsed = false;
  try {
    if (fs.existsSync(reportPath)) {
      reportPresent = true;
      report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      reportParsed = true;
      numPassed = report.numPassedTests;
      numFailed = report.numFailedTests;
      numTotal = report.numTotalTests;
    } else if (runner === "mocha") {
      const rep = parseMochaJsonOutput(run.stdout);
      if (rep) {
        reportPresent = true;
        reportParsed = true;
        numPassed = rep.stats?.passes;
        numFailed = rep.stats?.failures;
        numTotal = rep.stats?.tests;
      } else if (run.stdout.includes('"stats"')) reportPresent = true;
    }
  } catch {
    /* kein verwertbarer Report */
  }

  if (runner === "jest" && !forceExit && shouldRetryJestWithForceExit(run.status, report)) {
    forceExit = true;
    const retryReportPath = path.join(logsDir, `${reportStem}-force-exit-report.json`);
    fs.rmSync(retryReportPath, { force: true });
    fs.appendFileSync(
      logFile,
      "\nJest-Report war grün, Prozess endete jedoch erst durch Timeout; Retry mit --forceExit.\n",
    );
    const retryArgs = [
      ...buildFullTestArgs(runner, retryReportPath, scriptRunnerArgs),
      "--forceExit",
    ];
    if (plan.reportScriptName) {
      const separator = packageScriptSeparator(pm);
      cmd = [
        ...packageRunner,
        "run",
        plan.reportScriptName,
        ...separator,
        ...(plan.reportScriptArgs ?? []),
        ...retryArgs,
      ];
    } else {
      cmd = directStructuredRunnerCommand(runner, localRunner, plan.runnerArgs ?? [], retryArgs);
    }
    full = [...prefix, ...cmd];
    run = sh(full[0], full.slice(1), tree, VALIDATION_FULL_TEST_TIMEOUT_MS, logFile, outputEnv);
    report = null;
    reportPresent = false;
    reportParsed = false;
    try {
      if (fs.existsSync(retryReportPath)) {
        reportPresent = true;
        report = JSON.parse(fs.readFileSync(retryReportPath, "utf8"));
        reportParsed = true;
        numPassed = report.numPassedTests;
        numFailed = report.numFailedTests;
        numTotal = report.numTotalTests;
      }
    } catch {
      numPassed = undefined;
      numFailed = undefined;
      numTotal = undefined;
    }
  }

  if (
    runner === "jest" &&
    plan.reportScriptName &&
    !ranDirectJest &&
    localRunner &&
    shouldRetryJestWithForceExit(run.status, report)
  ) {
    ranDirectJest = true;
    forceExit = true;
    const directReportPath = path.join(logsDir, `${reportStem}-direct-force-exit-report.json`);
    fs.rmSync(directReportPath, { force: true });
    fs.appendFileSync(
      logFile,
      "\nAuch der grüne --forceExit-Wrapper timeoutete; Retry mit lokalem Jest-Binary.\n",
    );
    const directArgs = [
      ...buildFullTestArgs(runner, directReportPath, scriptRunnerArgs),
      "--forceExit",
    ];
    full = [...prefix, localRunner, ...(plan.runnerArgs ?? []), ...directArgs];
    run = sh(full[0], full.slice(1), tree, VALIDATION_FULL_TEST_TIMEOUT_MS, logFile, outputEnv);
    report = null;
    reportPresent = false;
    reportParsed = false;
    try {
      if (fs.existsSync(directReportPath)) {
        reportPresent = true;
        report = JSON.parse(fs.readFileSync(directReportPath, "utf8"));
        reportParsed = true;
        numPassed = report.numPassedTests;
        numFailed = report.numFailedTests;
        numTotal = report.numTotalTests;
      }
    } catch {
      numPassed = undefined;
      numFailed = undefined;
      numTotal = undefined;
    }
  }

  const reportGreen =
    (runner === "mocha" || report?.success === true) &&
    Number(numTotal ?? 0) > 0 &&
    numFailed === 0 &&
    Number(report?.numFailedTestSuites ?? 0) === 0 &&
    Number(report?.numRuntimeErrorTestSuites ?? 0) === 0;
  const ok = run.status === 0 && reportGreen;
  const infrastructureFailure = classifyInfrastructureFailure({
    spawnErrorCode: run.errorCode,
    signal: run.signal,
    stderr: run.stdout + run.stderr,
    reportPresent,
    reportParsed,
  });
  const failureKind = ok
    ? undefined
    : (infrastructureFailure ??
      classifyValidationTestFailure({
        runner,
        status: run.status,
        reportPresent,
        reportParsed,
        numFailed,
        reportSuccess: report?.success,
      }));
  return {
    ok,
    numTotal,
    numPassed,
    numFailed,
    forceExit: forceExit || undefined,
    directRunner: ranDirectJest || undefined,
    failureKind,
  };
}

function runBuildUntimed(
  tree: string,
  packageManagerRoot: string,
  pm: ReturnType<typeof detectPackageManager>,
  logsDir: string,
  label: string,
  repetition: number,
  prefix: string[] = [],
  scriptName = "build",
): {
  ok: boolean;
  status: number | null;
  command: string;
  output: string;
  failureKind?: InfrastructureFailureKind;
} {
  const runner = packageManagerCommand(pm, packageManagerRoot, prefix.length > 0);
  const args = ["run", scriptName];
  const full = [...prefix, ...runner, ...args];
  const logFile = path.join(logsDir, `${label}-r${repetition}-build.log`);
  const timeout = isWorkspaceRoot(packageManagerRoot)
    ? VALIDATION_WORKSPACE_BUILD_TIMEOUT_MS
    : VALIDATION_COMMAND_TIMEOUT_MS;
  const r = sh(full[0], full.slice(1), tree, timeout, logFile);
  const result = {
    ok: r.status === 0,
    status: r.status,
    command: `${runner.join(" ")} ${args.join(" ")}`,
    failureKind:
      classifyInfrastructureFailure({
        spawnErrorCode: r.errorCode,
        signal: r.signal,
        stderr: r.stdout + r.stderr,
        reportPresent: false,
        reportParsed: false,
      }) ?? undefined,
  } as {
    ok: boolean;
    status: number | null;
    command: string;
    output: string;
    failureKind?: InfrastructureFailureKind;
  };
  Object.defineProperty(result, "output", {
    value: r.stdout + r.stderr,
    enumerable: false,
  });
  return result;
}

/**
 * Ein Marker der Vorgängerpolicy dokumentiert nur deren Umgebungswahl. Nach einem roten Lauf ist
 * genau diese Wahl der Verdachtsfall, also darf die Installation nicht wiederverwendet werden.
 */
function legacyInstallMarkerAcceptable(logsDir: string): boolean {
  try {
    const validation = JSON.parse(
      fs.readFileSync(path.join(path.dirname(logsDir), "validation.json"), "utf8"),
    );
    return validation?.pairStableGreen === true;
  } catch {
    return false;
  }
}

/**
 * Workspace-Vorbau: baut die Geschwisterpakete, bevor Build und Tests des Zielpakets laufen. Ein
 * Fehlschlag ist nicht terminal — Paket-Build und der bestehende Retry auf fehlende
 * Workspace-Ausgaben bleiben unverändert wirksam.
 */
function runWorkspacePrebuild(
  packageDir: string,
  packageManagerRoot: string,
  pm: ReturnType<typeof detectPackageManager>,
  logsDir: string,
  label: string,
  repetition: number,
  prefix: string[],
): void {
  if (packageDir === packageManagerRoot) return;
  const script = workspaceBuildScript(packageManagerRoot);
  if (!script) return;
  fs.appendFileSync(
    path.join(logsDir, `${label}-r${repetition}-build.log`),
    `\nWorkspace-Vorbau ${script} im Paketmanager-Root vor dem Paket-Build.\n`,
  );
  runBuild(packageManagerRoot, packageManagerRoot, pm, logsDir, label, repetition, prefix, script);
}

function ensureInstalledUntimed(
  repositoryTree: string,
  packageManagerRoot: string,
  packageDir: string,
  logsDir: string,
  label: string,
  force: boolean,
  sharedNode?: NodeResolution,
  /**
   * Node-Major-Retry: frische Installation ausschließlich unter `sharedNode`, ohne Marker, ältere
   * Leiterstufen oder Host-Fallback, damit beide Stände des Paares dieselbe Major erhalten.
   */
  pinnedNode = false,
): {
  install: TreeResult["install"];
  node: string;
  nodeSelection?: NodeResolution;
  nodeAttempts?: string[];
  infrastructureFailure?: InfrastructureFailureKind;
  hostEnvironmentFailure?: boolean;
} {
  const tree = packageManagerRoot;
  const marker = path.join(tree, ".vh-installed");
  const logFile = path.join(logsDir, `${label}-install.log`);
  const acceptedPolicies = legacyInstallMarkerAcceptable(logsDir)
    ? [VALIDATION_POLICY_VERSION, LEGACY_VALIDATION_POLICY_VERSION]
    : [VALIDATION_POLICY_VERSION];
  const plannedSelection = sharedNode ?? preferredNodeVersion(repositoryTree, packageDir);
  if (
    !force &&
    !pinnedNode &&
    fs.existsSync(marker) &&
    fs.existsSync(path.join(tree, "node_modules"))
  ) {
    try {
      const saved = JSON.parse(fs.readFileSync(marker, "utf8"));
      // Ohne belastbare Node-Angabe im Marker erbte der anschließende Build den Host-Node, obwohl
      // die Installation unter einer gepinnten Major lief. Die Umgebungswahl wird deshalb
      // rekonstruiert; erst wenn auch das nicht gelingt, wird neu installiert.
      const cachedNode = markerNodeSpecifier(saved, saved?.nodeSelection ?? plannedSelection);
      if (
        acceptedPolicies.includes(saved.policyVersion) &&
        saved.packageManagerRoot === path.relative(repositoryTree, tree) &&
        cachedNode
      ) {
        console.error(`  [${label}] Install uebersprungen (policygebundener Marker vorhanden).`);
        return {
          install: {
            status: "ok",
            packageManager: detectPackageManager(tree),
            fallback: cachedNode.startsWith("node@"),
          },
          node: cachedNode,
          nodeSelection: saved.nodeSelection ?? plannedSelection,
        };
      }
    } catch {
      // Legacy-Marker und unvollständige Marker werden bewusst nicht wiederverwendet.
    }
  }
  fs.writeFileSync(logFile, `# install ${label}\n`);
  const pm = detectPackageManager(tree);
  // Native Module der vorigen Major dürfen nicht in die Retry-Installation übernommen werden.
  let installAttempted = pinnedNode;
  let infrastructureFailure: InfrastructureFailureKind | undefined;
  let hostEnvironmentFailure = false;
  const runInstall = (full: string[], runtimePrefix: string[] = []): RunOut => {
    if (installAttempted) {
      removeInstalledModules(tree);
    }
    installAttempted = true;
    let run = sh(full[0], full.slice(1), tree, INSTALL_TIMEOUT_MS, logFile);
    if (pm === "yarn" && run.status !== 0)
      run = retryYarnWithVerifiedMirror(tree, logsDir, full, run, logFile);
    const bootstrapScript = run.status === 0 ? lernaBootstrapScript(tree) : undefined;
    if (bootstrapScript) {
      const verifiedMirror = run.verifiedMirror;
      const bootstrap = [
        ...runtimePrefix,
        ...packageManagerCommand(pm, tree, runtimePrefix.length > 0),
        "run",
        bootstrapScript,
      ];
      run = {
        ...sh(bootstrap[0], bootstrap.slice(1), tree, INSTALL_TIMEOUT_MS, logFile),
        verifiedMirror,
        workspaceBootstrapCommand: bootstrap.join(" "),
      };
    }
    hostEnvironmentFailure ||= isHostEnvironmentFailure(`${run.stdout}\n${run.stderr}`);
    infrastructureFailure ??=
      classifyInfrastructureFailure({
        stderr: `${run.stdout}\n${run.stderr}`,
        reportPresent: false,
        reportParsed: false,
      }) ?? undefined;
    return run;
  };
  const writeMarker = (node: string, selection?: NodeResolution): void => {
    fs.writeFileSync(
      marker,
      JSON.stringify(
        {
          policyVersion: VALIDATION_POLICY_VERSION,
          packageManagerRoot: path.relative(repositoryTree, tree),
          packageRoot: path.relative(repositoryTree, packageDir),
          node,
          nodeSelection: selection,
        },
        null,
        2,
      ) + "\n",
    );
  };
  const nodeSelection = plannedSelection;
  const engineRange = effectiveEngineRange(repositoryTree, packageDir);
  // Die gewählte Node-Major und danach höchstens zwei ältere, engines-konforme LTS-Majors. Der
  // Host-Node bleibt außen vor: seine Major ist ein Eigenschaftswert der Maschine, kein Beleg.
  const ladder = pinnedNode
    ? nodeSelection?.major
      ? [nodeSelection.major]
      : []
    : nodeAttemptLadder(
        nodeSelection,
        engineRange,
        HISTORICAL_NODE_RETRY_LIMIT,
        nativeBindingNodeCeiling(repositoryTree, packageDir),
      );
  const hostMajor = process.versions.node.split(".")[0];
  const nodeAttempts: string[] = [];
  let lastOutput = "";
  let lastCommand: string | undefined;
  const attemptNode = (version: string | null): ReturnType<typeof ensureInstalled> | undefined => {
    const managed = version !== null && version !== hostMajor;
    const prefix = managed ? nodeManagerPrefix(version, pm, tree) : [];
    if (!prefix) return undefined;
    nodeAttempts.push(version ?? process.version);
    const node = managed ? `node@${version} (${prefix[0]})` : process.version;
    for (const variant of installArgs(pm, tree, managed, version ?? hostMajor)) {
      const full = [...prefix, ...variant];
      let run = runInstall(full, prefix);
      if (
        run.status !== 0 &&
        !treeEnvironmentRepairs.has("engine-strict-override") &&
        needsEngineStrictOverride(`${run.stdout}\n${run.stderr}`)
      ) {
        fs.appendFileSync(
          logFile,
          "\nRetry mit npm_config_engine_strict=false wegen belegtem engine-strict-Abbruch.\n",
        );
        treeEnvironmentRepairs.add("engine-strict-override");
        run = runInstall(full, prefix);
        if (run.status !== 0) treeEnvironmentRepairs.delete("engine-strict-override");
      }
      lastOutput = `${run.stdout}\n${run.stderr}`;
      lastCommand = full.join(" ");
      if (run.status !== 0) continue;
      writeMarker(node, nodeSelection);
      console.error(`  [${label}] Install ok mit Node ${node} (${pm}).`);
      return {
        install: {
          status: "ok",
          packageManager: pm,
          command: `${full.join(" ")}${run.verifiedMirror ? " [verified-mirror]" : ""}${run.workspaceBootstrapCommand ? ` + ${run.workspaceBootstrapCommand}` : ""}`,
          fallback: managed,
        },
        node,
        nodeSelection,
        nodeAttempts: [...nodeAttempts],
      };
    }
    return undefined;
  };

  for (const [index, version] of ladder.entries()) {
    // Ältere Majors werden nur nach einer belegten Engine-/Syntaxsignatur versucht.
    if (index && !ENGINE_SIGNATURES.test(lastOutput)) break;
    const installed = attemptNode(version);
    if (installed) return installed;
  }
  // Ohne aktivierbare Runtime bleibt nur der ambiente Node; das wird als Provenienz festgehalten.
  if (!nodeAttempts.length && !pinnedNode) {
    const installed = attemptNode(null);
    if (installed) return installed;
  }
  console.error(`  [${label}] Install fehlgeschlagen (siehe ${logFile}).`);
  return {
    install: {
      status: "fail",
      packageManager: pm,
      command: lastCommand,
      fallback: false,
    },
    node: process.version,
    nodeSelection,
    nodeAttempts,
    infrastructureFailure,
    hostEnvironmentFailure,
  };
}

function materializeWorktreeUntimed(
  repoDir: string,
  workdir: string,
  label: "before" | "after",
  ref: string,
  sha: string,
  force: boolean,
): string {
  const git: WorktreeGit = {
    add: (tree, commit) => {
      console.error(`  [${label}] git worktree add ${label} ${ref} …`);
      const r = sh(
        "git",
        ["worktree", "add", "--force", tree, commit],
        repoDir,
        INSTALL_TIMEOUT_MS,
      );
      return { status: r.status, stderr: r.stderr };
    },
    head: (tree) => {
      const r = sh("git", ["rev-parse", "HEAD"], tree, VALIDATION_COMMAND_TIMEOUT_MS);
      return { status: r.status, sha: r.stdout.trim() };
    },
    prune: () => {
      sh("git", ["worktree", "prune"], repoDir, VALIDATION_COMMAND_TIMEOUT_MS);
    },
  };
  return materializeWorktreeAt(git, workdir, label, ref, sha, force);
}

function validateTree(
  repoDir: string,
  workdir: string,
  logsDir: string,
  label: "before" | "after",
  ref: string,
  sha: string,
  packageRoot: string,
  force: boolean,
  testRepetitionCount: number,
  sharedNode: NodeResolution | undefined,
  registryMirrors: RegistryMirrorFindings,
  processRepairs: EnvironmentRepairFindings,
  pinnedNode = false,
): TreeResult {
  // Der Baum steht bereits (für die gemeinsame Node-Wahl materialisiert); --force hat ihn zuvor
  // abgeräumt, ein zweiter Abbau würde ihn nur erneut auschecken.
  const tree = materializeWorktree(repoDir, workdir, label, ref, sha, false);
  const repair = repairRegistryMirrors(tree, label);
  if (hasRegistryMirrorFindings(repair.summary)) registryMirrors[label] = repair.summary;
  try {
    return validateRepairedTree(
      tree,
      logsDir,
      label,
      ref,
      sha,
      packageRoot,
      force,
      testRepetitionCount,
      sharedNode,
      pinnedNode,
    );
  } finally {
    if (treeEnvironmentRepairs.size) processRepairs[label] = [...treeEnvironmentRepairs].sort();
    repair.restore();
  }
}

function validateRepairedTree(
  tree: string,
  logsDir: string,
  label: "before" | "after",
  ref: string,
  sha: string,
  packageRoot: string,
  force: boolean,
  testRepetitionCount: number,
  sharedNode?: NodeResolution,
  pinnedNode = false,
): TreeResult {
  resetTreeEnvironmentRepairs();
  const packageDir = resolveInside(tree, packageRoot, "Unsicherer Paketroot");
  if (!fs.existsSync(path.join(packageDir, "package.json"))) {
    throw new Error(`${label}-Paketroot besitzt keine package.json: ${packageRoot}`);
  }
  const packageManagerRoot = resolvePackageManagerRoot(tree, packageDir);
  const installed = ensureInstalled(
    tree,
    packageManagerRoot,
    packageDir,
    logsDir,
    label,
    force,
    sharedNode,
    pinnedNode,
  );
  const install = installed.install;
  let node = installed.node;
  const nodeSelection = installed.nodeSelection;
  const nodeAttempts = installed.nodeAttempts;
  const testPlan = detectTestPlan(tree, packageDir);
  const testDir = testPlan.packageDir
    ? resolveInside(packageDir, testPlan.packageDir, "Unsicheres Testverzeichnis")
    : packageDir;
  const runner = testPlan.runner;
  if (install.status === "fail") {
    const installFailureKind: ValidationFailureKind = installed.hostEnvironmentFailure
      ? "host-environment"
      : (installed.infrastructureFailure ?? "install-failed");
    return {
      ref,
      sha,
      install,
      tests: { ok: false, runner },
      node,
      nodeSelection,
      nodeAttempts,
      build: null,
      testRepetitions: [],
      failure: {
        stage: "install",
        kind: installFailureKind,
        category: validationFailureCategory(installFailureKind),
      },
      stableGreen: false,
    };
  }
  const historicalNode = node.match(/^node@([\d.]+)/)?.[1];
  let prefix = nodePrefixFor(installed, install.packageManager, packageManagerRoot);
  const testRepetitions: TreeResult["testRepetitions"] = [];
  let failure: TreeResult["failure"];
  let nodeRetrySignature: NodeMajorRetrySignature | undefined;
  const buildIndex = 1;
  console.error(`  [${label}] Build 1/1 …`);
  const buildLog = path.join(logsDir, `${label}-r${buildIndex}-build.log`);
  const buildLogOffset = logSize(buildLog);
  runWorkspacePrebuild(
    packageDir,
    packageManagerRoot,
    install.packageManager,
    logsDir,
    label,
    buildIndex,
    prefix,
  );
  let build = runBuild(
    packageDir,
    packageManagerRoot,
    install.packageManager,
    logsDir,
    label,
    buildIndex,
    prefix,
  );
  let usedNode16Compatibility = false;
  let node16CompatibilityManager = "npx";
  if (!build.ok && historicalNode === "16" && TTYPESCRIPT_NODE_16_SIGNATURE.test(build.output)) {
    const compatiblePrefix = nodeManagerPrefix(
      "16.19.1",
      install.packageManager,
      packageManagerRoot,
    );
    if (compatiblePrefix) {
      usedNode16Compatibility = true;
      prefix = compatiblePrefix;
      node16CompatibilityManager = compatiblePrefix[0];
      fs.appendFileSync(
        path.join(logsDir, `${label}-r${buildIndex}-build.log`),
        "\nRetry unter Node 16.19.1 wegen belegter ttypescript-Inkompatibilität mit Node 16.20.x.\n",
      );
      build = runBuild(
        packageDir,
        packageManagerRoot,
        install.packageManager,
        logsDir,
        label,
        buildIndex,
        prefix,
      );
    }
  }
  if (
    !build.ok &&
    packageManagerRoot === tree &&
    packageDir !== packageManagerRoot &&
    MISSING_WORKSPACE_BUILD_SIGNATURE.test(build.output)
  ) {
    const rootBuildScript = workspaceBuildScript(tree);
    if (rootBuildScript) {
      fs.appendFileSync(
        path.join(logsDir, `${label}-r${buildIndex}-build.log`),
        `\nPaket-Build vermisst Workspace-Ausgaben; Root-Build ${rootBuildScript} und erneuter Paket-Build.\n`,
      );
      const rootBuild = runBuild(
        tree,
        tree,
        install.packageManager,
        logsDir,
        label,
        buildIndex,
        prefix,
        rootBuildScript,
      );
      if (rootBuild.ok) {
        build = runBuild(
          packageDir,
          packageManagerRoot,
          install.packageManager,
          logsDir,
          label,
          buildIndex,
          prefix,
        );
      } else {
        build = rootBuild;
      }
    }
  }
  if (
    !build.ok &&
    needsOpensslLegacyProvider(
      logTail(buildLog, buildLogOffset),
      nodeMajorOf(usedNode16Compatibility ? "16" : node),
      applyEnvironmentRepairs({}, treeEnvironmentRepairs),
    )
  ) {
    fs.appendFileSync(
      buildLog,
      "\nRetry mit NODE_OPTIONS=--openssl-legacy-provider wegen belegtem OpenSSL-3-Abbruch.\n",
    );
    treeEnvironmentRepairs.add("openssl-legacy-provider");
    runWorkspacePrebuild(
      packageDir,
      packageManagerRoot,
      install.packageManager,
      logsDir,
      label,
      buildIndex,
      prefix,
    );
    build = runBuild(
      packageDir,
      packageManagerRoot,
      install.packageManager,
      logsDir,
      label,
      buildIndex,
      prefix,
    );
  }
  if (build.ok && usedNode16Compatibility) {
    node = `node@16.19.1 (${node16CompatibilityManager})`;
  }
  if (!build.ok) {
    const buildFailureKind =
      build.failureKind ?? (build.status === 124 ? "build-timeout" : "build-failed");
    failure = {
      stage: "build",
      kind: buildFailureKind,
      category: validationFailureCategory(buildFailureKind),
      repetition: buildIndex,
    };
    console.error(`  [${label}] Abbruch nach fehlgeschlagenem Build.`);
  } else {
    for (let index = 1; index <= testRepetitionCount; index++) {
      console.error(`  [${label}] Tests ${index}/${testRepetitionCount} (${runner}) …`);
      const testLog = path.join(logsDir, `${label}-r${index}-test.log`);
      const testLogOffset = logSize(testLog);
      const runRepetition = () =>
        runTests(
          testDir,
          packageManagerRoot,
          testPlan,
          install.packageManager,
          logsDir,
          label,
          sha,
          index,
          prefix,
        );
      let tests = runRepetition();
      if (
        !tests.ok &&
        needsOpensslLegacyProvider(
          logTail(testLog, testLogOffset),
          nodeMajorOf(node),
          applyEnvironmentRepairs({}, treeEnvironmentRepairs),
        )
      ) {
        fs.appendFileSync(
          testLog,
          "\nRetry mit NODE_OPTIONS=--openssl-legacy-provider wegen belegtem OpenSSL-3-Abbruch.\n",
        );
        treeEnvironmentRepairs.add("openssl-legacy-provider");
        tests = runRepetition();
      }
      testRepetitions.push({ index, tests: { ...tests, runner } });
      if (!tests.ok) {
        nodeRetrySignature = nodeMajorRetrySignature(logTail(testLog, testLogOffset));
        failure = {
          stage: "test",
          kind: tests.failureKind!,
          category: validationFailureCategory(tests.failureKind!),
          repetition: index,
        };
        console.error(`  [${label}] Abbruch nach fehlgeschlagenem Testlauf.`);
        break;
      }
    }
  }
  const stableGreen =
    build.ok &&
    testRepetitions.length === testRepetitionCount &&
    testRepetitions.every((entry) => entry.tests.ok);
  const lastTests = testRepetitions[testRepetitions.length - 1]?.tests ?? {
    ok: false,
    runner,
  };
  const result: TreeResult = {
    ref,
    sha,
    install,
    tests: lastTests,
    node,
    nodeSelection,
    nodeAttempts,
    build,
    testRepetitions,
    failure,
    stableGreen,
  };
  if (nodeRetrySignature) {
    Object.defineProperty(result, "nodeRetrySignature", {
      value: nodeRetrySignature,
      enumerable: false,
    });
  }
  return result;
}

interface PreparedTree {
  tree: string;
  packageDir: string;
  packageManagerRoot: string;
  installed: ReturnType<typeof ensureInstalled>;
}

/**
 * Gemeinsame Baumvorbereitung: materialisieren, Paketroot prüfen, Paketmanager auflösen und
 * installieren. `zweck` benennt nur den Aufrufer in der Fehlermeldung; `use` läuft noch vor dem
 * Zurückschreiben der Mirror-Reparatur (etwa der Eligibility-Build).
 */
function prepareTree(
  options: {
    repoDir: string;
    workdir: string;
    logsDir: string;
    label: "before" | "after";
    ref: string;
    sha: string;
    packageRoot: string;
    force: boolean;
    zweck: string;
  },
  use: (prepared: PreparedTree) => void = () => {},
): void {
  const { label } = options;
  const tree = materializeWorktree(
    options.repoDir,
    options.workdir,
    label,
    options.ref,
    options.sha,
    options.force,
  );
  const repair = repairRegistryMirrors(tree, label);
  try {
    use(installPreparedTree(tree, options));
  } finally {
    repair.restore();
  }
}

function installPreparedTree(
  tree: string,
  options: Parameters<typeof prepareTree>[0],
): PreparedTree {
  const { label, packageRoot } = options;
  resetTreeEnvironmentRepairs();
  const packageDir = resolveInside(tree, packageRoot, "Unsicherer Paketroot");
  if (!fs.existsSync(path.join(packageDir, "package.json"))) {
    throw new Error(`${label}-Paketroot besitzt keine package.json: ${packageRoot}`);
  }
  const packageManagerRoot = resolvePackageManagerRoot(tree, packageDir);
  // Der vorliegende Validierungsnachweis bindet die Umgebung: Prepare und Validierung müssen
  // dieselbe Node-Major benutzen, sonst prüft der Prepare-Lauf eine nie nachgewiesene Umgebung.
  const installed = ensureInstalled(
    tree,
    packageManagerRoot,
    packageDir,
    options.logsDir,
    label,
    options.force,
    recordedNodeSelection(options.workdir, label, options.sha),
  );
  if (installed.install.status !== "ok") {
    const benannt = `${label[0].toUpperCase()}${label.slice(1)}`;
    throw new Error(`${benannt}-Installation für ${options.zweck} fehlgeschlagen.`);
  }
  return { tree, packageDir, packageManagerRoot, installed };
}

function prepareEligibilityAfterTree(
  repoDir: string,
  workdir: string,
  logsDir: string,
  ref: string,
  sha: string,
  packageRoot: string,
  force: boolean,
): void {
  prepareTree(
    {
      repoDir,
      workdir,
      logsDir,
      label: "after",
      ref,
      sha,
      packageRoot,
      force,
      zweck: "Eligibility",
    },
    (prepared) => buildEligibilityAfterTree(prepared, logsDir),
  );
}

function buildEligibilityAfterTree(
  { tree, packageDir, packageManagerRoot, installed }: PreparedTree,
  logsDir: string,
): void {
  const historicalNode = installed.node.match(/^node@([\d.]+)/)?.[1];
  let prefix = nodePrefixFor(installed, installed.install.packageManager, packageManagerRoot);
  const buildLog = path.join(logsDir, "after-r1-build.log");
  let buildNode = installed.node;
  const buildLogOffset = logSize(buildLog);
  runWorkspacePrebuild(
    packageDir,
    packageManagerRoot,
    installed.install.packageManager,
    logsDir,
    "after",
    1,
    prefix,
  );
  let build = runBuild(
    packageDir,
    packageManagerRoot,
    installed.install.packageManager,
    logsDir,
    "after",
    1,
    prefix,
  );
  if (!build.ok && historicalNode === "16" && TTYPESCRIPT_NODE_16_SIGNATURE.test(build.output)) {
    const compatiblePrefix = nodeManagerPrefix(
      "16.19.1",
      installed.install.packageManager,
      packageManagerRoot,
    );
    if (compatiblePrefix) {
      prefix = compatiblePrefix;
      buildNode = "16.19.1";
      build = runBuild(
        packageDir,
        packageManagerRoot,
        installed.install.packageManager,
        logsDir,
        "after",
        1,
        prefix,
      );
    }
  }
  if (
    !build.ok &&
    packageManagerRoot === tree &&
    packageDir !== packageManagerRoot &&
    MISSING_WORKSPACE_BUILD_SIGNATURE.test(build.output)
  ) {
    const rootBuildScript = workspaceBuildScript(tree);
    if (rootBuildScript) {
      const rootBuild = runBuild(
        tree,
        tree,
        installed.install.packageManager,
        logsDir,
        "after",
        1,
        prefix,
        rootBuildScript,
      );
      if (rootBuild.ok) {
        build = runBuild(
          packageDir,
          packageManagerRoot,
          installed.install.packageManager,
          logsDir,
          "after",
          1,
          prefix,
        );
      } else {
        build = rootBuild;
      }
    }
  }
  if (
    !build.ok &&
    needsOpensslLegacyProvider(
      logTail(buildLog, buildLogOffset),
      nodeMajorOf(buildNode),
      applyEnvironmentRepairs({}, treeEnvironmentRepairs),
    )
  ) {
    fs.appendFileSync(
      buildLog,
      "\nRetry mit NODE_OPTIONS=--openssl-legacy-provider wegen belegtem OpenSSL-3-Abbruch.\n",
    );
    treeEnvironmentRepairs.add("openssl-legacy-provider");
    runWorkspacePrebuild(
      packageDir,
      packageManagerRoot,
      installed.install.packageManager,
      logsDir,
      "after",
      1,
      prefix,
    );
    build = runBuild(
      packageDir,
      packageManagerRoot,
      installed.install.packageManager,
      logsDir,
      "after",
      1,
      prefix,
    );
  }
  if (!build.ok) throw new Error("After-Build für Eligibility fehlgeschlagen.");
}

function prepareExperimentRuntimeAfterTree(
  repoDir: string,
  workdir: string,
  logsDir: string,
  afterRef: string,
  afterSha: string,
  packageRoot: string,
  force: boolean,
): void {
  prepareTree({
    repoDir,
    workdir,
    logsDir,
    label: "after",
    ref: afterRef,
    sha: afterSha,
    packageRoot,
    force,
    zweck: "Experiment-Runtime",
  });
}

function prepareSynthesisTree(
  repoDir: string,
  workdir: string,
  logsDir: string,
  label: "before" | "after",
  ref: string,
  sha: string,
  packageRoot: string,
  force: boolean,
): void {
  prepareTree({
    repoDir,
    workdir,
    logsDir,
    label,
    ref,
    sha,
    packageRoot,
    force,
    zweck: "Test-Synthese",
  });
}

interface SharedNodePlan {
  shared: boolean;
  selection?: NodeResolution;
  before?: NodeResolution;
  after?: NodeResolution;
}

/**
 * Before- und After-Baum laufen unter derselben Node-Major, sobald die Metadaten beider Stände sie
 * zulassen. Sonst behält jeder Baum seine eigene Wahl; nur so bleiben beide Endpunkte für sich
 * reproduzierbar. Die After-Wahl hat Vorrang, weil sie den neueren Framework-Major trägt.
 */
function resolveSharedNodePlan(
  beforeTree: string,
  afterTree: string,
  packageRoot: string,
): SharedNodePlan {
  const selectionOf = (tree: string): NodeResolution | undefined => {
    const packageDir = resolveInside(tree, packageRoot, "Unsicherer Paketroot");
    return fs.existsSync(path.join(packageDir, "package.json"))
      ? preferredNodeVersion(tree, packageDir)
      : undefined;
  };
  const allows = (tree: string, major: string): boolean => {
    const packageDir = resolveInside(tree, packageRoot, "Unsicherer Paketroot");
    return engineAllowsMajor(effectiveEngineRange(tree, packageDir), Number(major));
  };
  const before = selectionOf(beforeTree);
  const after = selectionOf(afterTree);
  for (const candidate of [after, before]) {
    if (!candidate) continue;
    if (allows(beforeTree, candidate.major) && allows(afterTree, candidate.major)) {
      return { shared: true, selection: candidate, before, after };
    }
  }
  return { shared: false, before, after };
}

/** Zulässigkeit einer Node-Major für einen Stand: engines-Bereich und node-sass-Obergrenze. */
function treeAllowsNodeMajor(tree: string, packageRoot: string, major: number): boolean {
  const packageDir = resolveInside(tree, packageRoot, "Unsicherer Paketroot");
  if (!fs.existsSync(path.join(packageDir, "package.json"))) return false;
  const ceiling = nativeBindingNodeCeiling(tree, packageDir);
  return (
    engineAllowsMajor(effectiveEngineRange(tree, packageDir), major) &&
    (ceiling === undefined || major <= ceiling)
  );
}

function skippedTree(ref: string, sha: string, reason: string): TreeResult {
  return {
    ref,
    sha,
    install: {
      status: "skipped",
      packageManager: "npm",
      command: reason,
      fallback: false,
    },
    tests: { ok: false, runner: "unknown" },
    node: process.version,
    build: null,
    testRepetitions: [],
    failure: {
      stage: "blocked",
      kind: "blocked-by-before",
      category: "historical-reproducibility",
    },
    stableGreen: false,
  };
}

const timingRepository = (): string => positional() ?? "?";

function runTests(...args: Parameters<typeof runTestsUntimed>): ReturnType<typeof runTestsUntimed> {
  return timed(timingRepository(), `tests-${args[5]}`, () => runTestsUntimed(...args));
}

function runBuild(...args: Parameters<typeof runBuildUntimed>): ReturnType<typeof runBuildUntimed> {
  return timed(timingRepository(), `build-${args[4]}`, () => runBuildUntimed(...args));
}

function ensureInstalled(
  ...args: Parameters<typeof ensureInstalledUntimed>
): ReturnType<typeof ensureInstalledUntimed> {
  return timed(timingRepository(), `install-${args[4]}`, () => ensureInstalledUntimed(...args));
}

function materializeWorktree(
  ...args: Parameters<typeof materializeWorktreeUntimed>
): ReturnType<typeof materializeWorktreeUntimed> {
  return timed(timingRepository(), `worktree-${args[2]}`, () =>
    materializeWorktreeUntimed(...args),
  );
}

const USAGE = `Usage: tsx src/validate.ts <owner/repo> [--before=<ref>] [--after=<ref>] [--force] [--prepare-only] [--prepare-runtime] [--prepare-eligibility] [--prepare-synthesis] [--no-git-cache] [--work=<root>] [--candidates=<manifest>]
Refs stammen aus candidates.json, wenn --before/--after fehlen.`;

function main() {
  if (hasFlag("help") || hasFlag("h") || !positional()) {
    console.log(USAGE);
    if (!positional() && !hasFlag("help") && !hasFlag("h")) process.exit(1);
    return;
  }
  const harnessTempDir = prepareHarnessTempEnvironment();
  configureValidationPackageCaches(harnessTempDir);
  const full = positional()!;
  if (!isRepoSlug(full)) {
    console.error(`Repository muss exakt owner/repo entsprechen: ${full}`);
    process.exit(1);
  }
  const cfg = loadConfig({ workRoot: flag("work") });
  const force = hasFlag("force");
  const candidatesPath = candidateManifestPath(flag("candidates"));
  let cand: Candidate | undefined;
  if (fs.existsSync(candidatesPath)) {
    const list: Candidate[] = JSON.parse(fs.readFileSync(candidatesPath, "utf8"));
    cand = list.find((c) => c.full_name === full);
  }
  const beforeOverride = flag("before");
  const afterOverride = flag("after");
  const beforeRef = beforeOverride ?? cand?.before.ref;
  const afterRef = afterOverride ?? cand?.after.ref;
  if (!beforeRef || !afterRef) {
    console.error(
      `Keine Refs: --before/--after angeben oder ${full} in candidates.json bereitstellen (discover.ts).`,
    );
    process.exit(1);
  }

  const workdir = path.join(cfg.workRoot, repoSlug(full));
  const repoDir = path.join(workdir, "repo");
  const logsDir = path.join(workdir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  if (force) {
    fs.rmSync(path.join(workdir, "before"), { recursive: true, force: true });
    fs.rmSync(path.join(workdir, "after"), { recursive: true, force: true });
    if (fs.existsSync(repoDir))
      sh("git", ["worktree", "prune"], repoDir, VALIDATION_COMMAND_TIMEOUT_MS);
  }
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    console.error(`[validate] git clone ${full} …`);
    fs.mkdirSync(workdir, { recursive: true });
    const plannedCommits = [
      { sha: beforeOverride ? undefined : cand?.before.sha, refLabel: beforeRef },
      { sha: afterOverride ? undefined : cand?.after.sha, refLabel: afterRef },
    ].filter((commit): commit is { sha: string; refLabel: string } => Boolean(commit.sha));
    try {
      cloneRepositoryWithCache({
        repository: full,
        repoDir,
        cacheRoot: hasFlag("no-git-cache") ? null : gitCacheRoot(cfg.workRoot),
        commits: plannedCommits,
        run: (args, cwd) => sh("git", args, cwd, INSTALL_TIMEOUT_MS),
        onStep: (step, seconds) => recordTiming(full, step, seconds),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  } else {
    console.error(`[validate] Klon vorhanden (${repoDir}).`);
  }

  const ensureCommit = (sha: string, refLabel: string): void => {
    const present = sh(
      "git",
      ["cat-file", "-e", `${sha}^{commit}`],
      repoDir,
      VALIDATION_COMMAND_TIMEOUT_MS,
    );
    if (present.status === 0) return;
    console.error(`  [fetch] Commit ${sha} für ${refLabel} fehlt im Standard-Klon …`);
    let fetched = sh("git", ["fetch", "origin", sha], repoDir, INSTALL_TIMEOUT_MS);
    if (fetched.status !== 0) {
      const pr = refLabel.match(/PR #(\d+)/);
      if (pr && /merge/.test(refLabel)) {
        fetched = sh(
          "git",
          ["fetch", "origin", `refs/pull/${pr[1]}/merge:refs/vh/pr-${pr[1]}-merge`],
          repoDir,
          INSTALL_TIMEOUT_MS,
        );
      }
    }
    const nowPresent = sh(
      "git",
      ["cat-file", "-e", `${sha}^{commit}`],
      repoDir,
      VALIDATION_COMMAND_TIMEOUT_MS,
    );
    if (fetched.status !== 0 || nowPresent.status !== 0) {
      throw new Error(
        `Commit ${sha} für ${refLabel} ist auch nach gezieltem Fetch nicht verfügbar.`,
      );
    }
  };
  const resolveSha = (ref: string): string => {
    const resolved = sh(
      "git",
      ["rev-parse", `${ref}^{commit}`],
      repoDir,
      VALIDATION_COMMAND_TIMEOUT_MS,
    ).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(resolved))
      throw new Error(`Ref ${ref} konnte nicht auf einen Commit aufgelöst werden.`);
    return resolved;
  };
  const beforeSha = beforeOverride
    ? resolveSha(beforeRef)
    : (cand?.before.sha ?? resolveSha(beforeRef));
  const afterSha = afterOverride ? resolveSha(afterRef) : (cand?.after.sha ?? resolveSha(afterRef));
  ensureCommit(beforeSha, beforeRef);
  ensureCommit(afterSha, afterRef);

  const framework: Framework = cand?.framework ?? "vue";
  const packageRoot = cand?.packageRoot ?? ".";
  console.error(
    `[validate] ${full} — before=${beforeRef} after=${afterRef} packageRoot=${packageRoot}`,
  );
  if (hasFlag("prepare-runtime")) {
    materializeWorktree(repoDir, workdir, "before", beforeRef, beforeSha, force);
    prepareExperimentRuntimeAfterTree(
      repoDir,
      workdir,
      logsDir,
      afterRef,
      afterSha,
      packageRoot,
      force,
    );
    console.error(
      "[validate] Before/After plus installierter After-Baum für Experiment-Runtime bereit.",
    );
    return;
  }
  if (hasFlag("prepare-eligibility")) {
    materializeWorktree(repoDir, workdir, "before", beforeRef, beforeSha, force);
    prepareEligibilityAfterTree(repoDir, workdir, logsDir, afterRef, afterSha, packageRoot, force);
    console.error(
      "[validate] Before/After plus installierter und gebauter After-Baum für Eligibility bereit.",
    );
    return;
  }
  if (hasFlag("prepare-synthesis")) {
    prepareSynthesisTree(
      repoDir,
      workdir,
      logsDir,
      "before",
      beforeRef,
      beforeSha,
      packageRoot,
      force,
    );
    prepareSynthesisTree(
      repoDir,
      workdir,
      logsDir,
      "after",
      afterRef,
      afterSha,
      packageRoot,
      force,
    );
    console.error(
      "[validate] Before/After mit getrennten Installationen für Test-Synthese bereit.",
    );
    return;
  }
  if (hasFlag("prepare-only")) {
    materializeWorktree(repoDir, workdir, "before", beforeRef, beforeSha, force);
    materializeWorktree(repoDir, workdir, "after", afterRef, afterSha, force);
    const preflightPath = path.join(workdir, "preflight.json");
    fs.writeFileSync(
      preflightPath,
      JSON.stringify(
        {
          schemaVersion: "version-preflight-v1",
          repo: full,
          framework,
          generatedAt: new Date().toISOString(),
          packageRoot,
          before: { ref: beforeRef, sha: beforeSha },
          after: { ref: afterRef, sha: afterSha },
        },
        null,
        2,
      ) + "\n",
    );
    console.error(`[validate] installationsfreier Preflight vorbereitet -> ${preflightPath}`);
    return;
  }
  // Die Node-Wahl braucht die Metadaten beider Stände; beide Bäume werden deshalb vor der ersten
  // Installation materialisiert. Der --force-Abbau oben ist bereits erfolgt.
  const beforeTree = materializeWorktree(repoDir, workdir, "before", beforeRef, beforeSha, false);
  const afterTree = materializeWorktree(repoDir, workdir, "after", afterRef, afterSha, false);
  let nodePlan: SharedNodePlan = resolveSharedNodePlan(beforeTree, afterTree, packageRoot);
  console.error(
    `[validate] Node-Wahl: ${nodePlan.shared ? `gemeinsam ${nodePlan.selection?.major} (${nodePlan.selection?.source})` : `je Baum (before=${nodePlan.before?.major ?? "?"}, after=${nodePlan.after?.major ?? "?"})`}`,
  );
  const validatePair = (plan: SharedNodePlan, pinnedNode: boolean) => {
    const registryMirrors: RegistryMirrorFindings = {};
    const processRepairs: EnvironmentRepairFindings = {};
    const before = validateTree(
      repoDir,
      workdir,
      logsDir,
      "before",
      beforeRef,
      beforeSha,
      packageRoot,
      force,
      VALIDATION_PROTOCOL.beforeTests,
      plan.shared ? plan.selection : plan.before,
      registryMirrors,
      processRepairs,
      pinnedNode,
    );
    const after = before.stableGreen
      ? validateTree(
          repoDir,
          workdir,
          logsDir,
          "after",
          afterRef,
          afterSha,
          packageRoot,
          force,
          VALIDATION_PROTOCOL.afterTests,
          plan.shared ? plan.selection : plan.after,
          registryMirrors,
          processRepairs,
          pinnedNode,
        )
      : skippedTree(afterRef, afterSha, "before-nicht-stabil-gruen");
    if (!before.stableGreen) {
      console.error("  [after] übersprungen: Before-Stand ist nicht stabil grün.");
    }
    return { before, after, registryMirrors, processRepairs };
  };
  let pair = validatePair(nodePlan, false);
  const nodeMajorRetry =
    pair.before.stableGreen && pair.after.stableGreen
      ? undefined
      : planNodeMajorRetry(pair, (major) =>
          [beforeTree, afterTree].every((tree) => treeAllowsNodeMajor(tree, packageRoot, major)),
        );
  if (nodeMajorRetry) {
    const failedRepetition = pair[nodeMajorRetry.trigger].failure?.repetition ?? 1;
    fs.appendFileSync(
      path.join(logsDir, `${nodeMajorRetry.trigger}-r${failedRepetition}-test.log`),
      `\nPaar-Retry unter Node ${nodeMajorRetry.to} statt ${nodeMajorRetry.from} wegen belegter Signatur ${nodeMajorRetry.signature}.\n`,
    );
    console.error(
      `[validate] Node-Major-Retry ${nodeMajorRetry.from} -> ${nodeMajorRetry.to} (${nodeMajorRetry.signature}, ${nodeMajorRetry.trigger}); beide Stände werden neu installiert.`,
    );
    nodePlan = nodePlanAfterMajorRetry(nodePlan, nodeMajorRetry);
    pair = validatePair(nodePlan, true);
  }
  const { before, after, registryMirrors, processRepairs } = pair;

  const result = {
    schemaVersion: VALIDATION_SCHEMA_VERSION,
    policyVersion: VALIDATION_POLICY_VERSION,
    repo: full,
    framework,
    generatedAt: new Date().toISOString(),
    protocol: VALIDATION_PROTOCOL,
    packageRoot,
    nodePlan,
    infrastructureFailure:
      before.failure?.category === "infrastructure" || after.failure?.category === "infrastructure",
    technicalFailure:
      before.failure?.category === "unsupported-harness-path" ||
      after.failure?.category === "unsupported-harness-path",
    pairStableGreen: before.stableGreen && after.stableGreen,
    // Nur bei tatsächlicher Umgebungsreparatur; Nachweise ohne Reparatur bleiben unverändert.
    ...(Object.keys(registryMirrors).length || Object.keys(processRepairs).length || nodeMajorRetry
      ? {
          environmentRepairs: {
            ...(Object.keys(registryMirrors).length ? { registryMirrors } : {}),
            ...(Object.keys(processRepairs).length ? { processEnvironment: processRepairs } : {}),
            ...(nodeMajorRetry ? { nodeMajorRetry } : {}),
          },
        }
      : {}),
    before,
    after,
  };
  const outPath = path.join(workdir, "validation.json");
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
  // Repositoryname im Abschlusssatz: bei --concurrency>1 verschränken sich die Ausgaben mehrerer
  // Kindprozesse auf demselben stdout, die Blocküberschrift des Batches trägt also nicht.
  console.error(
    `[validate] fertig: ${full} — before=${before.stableGreen ? "stabil-gruen" : "fail"}; ` +
      `after=${after.stableGreen ? "stabil-gruen" : "fail"}; Paar=${before.stableGreen && after.stableGreen ? "QUALIFIZIERT" : "VERWORFEN"} -> ${outPath}`,
  );
}

main();
