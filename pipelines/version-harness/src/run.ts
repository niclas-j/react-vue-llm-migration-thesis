/**
 * Versions-Migrations-Lauf auf Symbol-Ebene. Setzt READ-ONLY auf dem validierten after-Baum auf:
 * kopiert ihn in einen exklusiven Arbeitsbereich, transplantiert die vollständige Symbol-Closure
 * auf den Before-Stand und wendet nur die vom Modell gelieferten SEARCH/REPLACE-Edits
 * beziehungsweise vollständigen Fallback-Dateien an. Danach laufen die zum Symbol gehörenden
 * Tests des Nachher-Baums als Orakel. Das Modell bekommt die Before-Closure (+ package.json-Diff
 * + Ziel-Export-Namen) und migriert auf die Ziel-Major-Version; es sieht NIE die
 * Nachher-Implementierung oder die Nachher-Tests.
 *
 * Die Orakel-Sensitivität wird vor dem Korpus-Freeze qualifiziert. Dieser Runner akzeptiert nur
 * Tasks mit einem eingefrorenen, zum aktuellen Arbeitsbaum passenden Eligibility-Artefakt.
 *
 * Doppel-Budget wie harness/shared/migrate.ts: jeder LLM-Aufruf verbraucht n; nur eine erreichte
 * Assertion-Phase verbraucht m. Statische/Collection-Fehler und Assertion-Fails speisen Feedback
 * in die nächste Runde, solange beide Budgets verbleiben. Triage analog C5.
 *
 * --dry-run schreibt den zusammengesetzten Prompt nach <rundir>/prompt.txt und stoppt VOR dem
 * LLM-Call (kein API-Budget).
 *
 * Usage: tsx src/run.ts <owner/repo> --symbol=<id> [--dry-run] [--model=…] [--temp=0]
 *        [--maxout=65536] [--thinking=enabled] [--reasoning-effort=high]
 *        [--budget-n=10] [--budget-m=3] [--timeout=ms] [--work=<root>]
 *        --eligibility-artifact=<json> [--eligibility-sha256=<sha256>]
 *        --corpus-sha256=<sha256> --feature-sha256=<sha256>
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertProviderEnvironment,
  canonicalProviderBaseUrl,
  effectiveReasoningEffortInEnvironment,
  effectiveTemperature,
  modeFromThinking,
  resolveProviderBaseUrl,
  type ProviderId,
  type ReasoningEffort,
} from "../../experiment-core/src/llm.js";
import {
  hashFile,
  isInside,
  resolveInside,
  sha256Bytes,
  writeJsonAtomic,
} from "../../experiment-core/src/fs.js";
import { dependencyDiff } from "../../experiment-core/src/package-diff.js";
import { finalizeRun } from "../../experiment-core/src/result-store.js";
import { resultOutboxRoot } from "../../experiment-core/src/data-paths.js";
import { runTerminal } from "../../experiment-core/src/run-lifecycle.js";
import {
  spawnCollect,
  type SpawnCollectResult,
  type StallDetection,
} from "../../experiment-core/src/child-process.js";
import { extractWorkspaceStackFrames } from "../../experiment-core/src/failure-stack-frames.js";
import {
  needsOpensslLegacyProvider,
  withOpensslLegacyProvider,
  type EnvironmentRepairKind,
} from "./environment-repairs.js";
import {
  InfrastructureError,
  classifyInfrastructureFailure,
  formatInfrastructureAbort,
  infrastructureDiagnostic,
  prepareHarnessTempEnvironment,
} from "../../experiment-core/src/infrastructure.js";
import {
  testExecutionTelemetry,
  type TestExecutionTelemetry,
} from "../../experiment-core/src/test-execution.js";
import {
  installedRuntimeNodeMajor,
  installedNodeRuntimePrefix,
  managedPackageManagerCommand,
  unmanagedPackageManagerCommand,
} from "./node-runtime.js";
import {
  detectPackageManager,
  resolvePackageBinary,
  resolvePackageManagerRoot,
  validationProcessEnvironment,
  withHeartbeatPreload,
  withoutNodeDumpOptions,
} from "./validation-environment.js";
import { validationUsesSupportedProtocol } from "./artifact-cache.js";
import { loadConfig, flag, num, hasFlag, isRepoSlug, positional, repoSlug } from "./config.js";
import {
  loadContextArtifact,
  promptArtifactId,
  type ContextConfiguration,
} from "./context-artifact.js";
import { resolveGitProvenance, type GitProvenance } from "./provenance.js";
import { removeCompletedRunTree, snapshotRunArtifacts } from "./run-artifacts.js";
import { HARNESS_POLICY } from "./harness-policy.js";
import { transplantBeforeClosure } from "./output-files.js";
import {
  buildAssertionRetryPrompt,
  buildExecutionRetryPrompt,
  buildVersionMigrationPrompts,
  loadVersionMigrationPromptTemplate,
  parseVersionSymbolIdentity,
} from "./migration-prompt.js";
import { MigrationResponseError, applyMigrationResponse } from "./migration-response.js";
import { ANSI } from "./snapshot-feedback.js";
import { runPostPassValidation, type PostPassCheckTelemetry } from "./post-pass-validation.js";
import {
  buildScopedTestCommand,
  declaresJestWorkers,
  runnerOutputEnvironment,
  type ScopedTestCommand,
  classifyTestProcessFailure,
  isInfrastructureTestFailure,
  parseMochaJsonOutput,
  type Runner,
  type TestPlan,
  type TestProcessFailureKind,
} from "./test-runner.js";
import { detectTestPlanFromDirectory } from "./workspace-test-plan.js";
import { SYMBOL_DOCUMENT_SCHEMA, SYMBOL_POLICY_VERSION } from "./symbol-policy.js";
import type { SymbolFeatures } from "../../experiment-core/src/symbol-features.js";
import type { IstanbulCoverageReport } from "../../experiment-core/src/test-synthesis.js";
import {
  codeSha256,
  testsVisibleInPrompt,
  type TestSynthesisManifest,
} from "../../experiment-core/src/test-synthesis.js";
import { readVersionTestSynthesisManifest } from "./test-synthesis-artifact.js";
import { assertRehydratedGitWorktrees, ensureExperimentWorktrees } from "./experiment-worktrees.js";
import { assertExperimentPreflightReceipt } from "./experiment-preflight.js";
import {
  acquireExperimentWorkspace,
  type ExperimentWorkspaceLease,
} from "./experiment-workspace.js";

export const TEST_TIMEOUT_MS_DEFAULT = 600_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const RUNS_ROOT = path.join(resultOutboxRoot(), "runs");

interface FilePair {
  after: string;
  before: string | null;
  matchMethod?: string;
  ambiguous?: boolean;
}
export interface SymbolOut {
  id: string;
  packageRoot?: string;
  stufe: string;
  afterFiles: string[];
  beforeFiles: string[];
  filePairs: FilePair[];
  testFiles: string[];
  affected: boolean;
  neu: boolean;
  runnable: boolean;
  languageBefore: "ts" | "js" | "mixed";
  languageAfter: "ts" | "js" | "mixed";
  languageTransition: string;
  languageClass: "ts" | "js" | "mixed";
  exportsExpected: string[];
  features: SymbolFeatures;
}

export interface ScopedRun {
  ok: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  execError: boolean;
  execErrorKind?: ExecutionErrorKind;
  assertionFailures: string[];
  /** Workspace-relative Pfade der Testdateien mit Fehlschlägen (dedupliziert, sortiert). */
  failedTestFiles: string[];
  /** Volle Titel der fehlgeschlagenen Tests (ohne Fehlermeldung), in Report-Reihenfolge. */
  failedTitles?: string[];
  /** Only with `ScopedRunFeedback.passedTitles`: `<test file>::<full title>` of every passed test,
   *  test file relative to the tree, sorted. */
  passedTitles?: string[];
  /** Only with `ScopedRunFeedback.stackFrames`: per entry of `assertionFailures` the stack frames
   *  of working-tree files (no test files, no node_modules), innermost first. */
  failureStackFrames?: string[][];
  collectionErrors: string[];
  stderr: string;
  telemetry: TestExecutionTelemetry;
  coverage?: { statementsPct: number; branchesPct: number | null } | null;
  coverageReport?: IstanbulCoverageReport | null;
  /** Nur gesetzt, wenn der Lauf erst mit einer fehlergetriggerten Umgebungsreparatur lief. */
  environmentRepairs?: EnvironmentRepairKind[];
  /** Only with `ScopedRunLimits.stall`: the configured value. */
  stallMs?: number;
  /** Only with `ScopedRunLimits.stall`: largest heartbeat age seen over live processes. */
  maxHeartbeatGapMs?: number;
  /** Only when the stall rule ended the run; it then reports like a timeout. */
  stall?: StallDetection;
}

export type ExecutionErrorKind = "collection" | TestProcessFailureKind;

const MAJORS: Record<string, { from: number; to: number; dep: string }> = {
  vue: { from: 2, to: 3, dep: "vue" },
  react: { from: 17, to: 18, dep: "react" },
};

const FAILURE_MSG_CAP = 2000;

function cleanFailureMessage(messages: string[]): string {
  const cleaned = messages
    .join(" ")
    .replace(ANSI, "")
    .split("\n")
    .filter((line) => !/^\s*at\s/.test(line))
    .join("\n")
    .trimEnd();
  return cleaned.length > FAILURE_MSG_CAP ? cleaned.slice(0, FAILURE_MSG_CAP) + "…" : cleaned;
}

export function failureLocation(messages: string[], testFile: string): string | undefined {
  if (!testFile) return undefined;
  const target = path.resolve(testFile);
  const text = messages.join("\n").replace(ANSI, "");
  for (const match of text.matchAll(/(\/[^\s():]+):(\d+):(\d+)/g)) {
    if (path.resolve(match[1]) !== target) continue;
    const line = Number(match[2]);
    let code = "";
    try {
      code = fs.readFileSync(target, "utf8").split(/\r?\n/)[line - 1]?.trim() ?? "";
    } catch {
      code = "";
    }
    return `Fehlerort: ${path.basename(target)}:${line}${code ? `: ${code}` : ""}`;
  }
  return undefined;
}

const COMPILER_LINE = /^(?:SyntaxError|TypeError|ReferenceError|RangeError|CompileError|Error):/i;
const CODEFRAME_LINE = /^\s*(\d+)\s*\|(?: {1,2}(.*))?$/;
const CODEFRAME_MARKER = /^\s*\|/;
const SUITE_SEPARATOR = /⎯{3,}/;
const FRAME_LINES_CAP = 30;
const FRAME_SEARCH_FILES_CAP = 4000;
const FRAME_SEARCH_EXTENSIONS = /\.(?:vue|[cm]?[jt]sx?|svelte)$/;

/** Abschnitt zu `fileName` in der Konsolenausgabe von Vitest (`FAIL <datei>` bis zum Trenner)
 *  und darin Fehlerzeile samt Codeframe. Der JSON-Reporter trägt bei SFC-/Vite-Parsefehlern nur die
 *  erste Meldungszeile; Frame und Ort stehen nur in der Konsole. */
function suiteSection(fileName: string, rawLines: readonly string[]): string[] {
  const start = rawLines.findIndex((line) => {
    const match = /\bFAIL\s+(\S+)/.exec(line);
    return match !== null && (fileName === match[1] || fileName.endsWith(`/${match[1]}`));
  });
  if (start < 0) return [];
  const section: string[] = [];
  for (const line of rawLines.slice(start + 1)) {
    if (SUITE_SEPARATOR.test(line) || /\bFAIL\s/.test(line)) break;
    section.push(line);
  }
  return section;
}

function suiteFrame(section: readonly string[]): string[] {
  const errorIndex = section.findIndex((line) => COMPILER_LINE.test(line.trim()));
  if (errorIndex < 0) return [];
  const frame: string[] = [];
  for (const line of section.slice(errorIndex + 1)) {
    if (/^\s*❯\s/.test(line) || /^\s*at\s/.test(line)) break;
    frame.push(line.trimEnd());
  }
  while (frame.length && !frame.at(-1)!.trim()) frame.pop();
  return frame.some((line) => CODEFRAME_LINE.test(line)) ? frame.slice(0, FRAME_LINES_CAP) : [];
}

const STACK_LINE = /^\s*❯\s.*:\d+:\d+\)?\s*$|^\s*at\s/;
const STACK_LINES_CAP = 8;

/** Runtime errors while loading a test file: vitest prints the stack (`❯ <fn> <path>:<line>:<col>`)
 *  right after the error line and the code frame of the innermost location below it. */
function suiteLocation(section: readonly string[]): { stack: string[]; frame: string[] } {
  const errorIndex = section.findIndex((line) => COMPILER_LINE.test(line.trim()));
  const stack: string[] = [];
  const frame: string[] = [];
  if (errorIndex < 0) return { stack, frame };
  for (const line of section.slice(errorIndex + 1)) {
    if (!line.trim()) {
      if (frame.length) frame.push("");
      continue;
    }
    if (!frame.length && STACK_LINE.test(line)) {
      stack.push(line.trim());
      continue;
    }
    if (stack.length && (CODEFRAME_LINE.test(line) || CODEFRAME_MARKER.test(line))) {
      frame.push(line.trimEnd());
      continue;
    }
    break;
  }
  while (frame.length && !frame.at(-1)!.trim()) frame.pop();
  return { stack: stack.slice(0, STACK_LINES_CAP), frame: frame.slice(0, FRAME_LINES_CAP) };
}

function frameSearchFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= FRAME_SEARCH_FILES_CAP) return;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && FRAME_SEARCH_EXTENSIONS.test(entry.name)) files.push(full);
    }
  };
  visit(root);
  return files;
}

/** Datei und Zeile zu einem Codeframe ohne Dateinamen: die einzige Quelldatei unter `root`, deren
 *  Zeilen an allen Frame-Nummern mit dem Frame übereinstimmen. Mehrdeutig oder ohne Treffer: null. */
export function locateCodeframe(frame: readonly string[], root: string): string | null {
  const numbered: { line: number; code: string }[] = [];
  let caretLine: number | null = null;
  for (const line of frame) {
    const match = CODEFRAME_LINE.exec(line);
    if (match) {
      numbered.push({ line: Number(match[1]), code: (match[2] ?? "").trimEnd() });
      continue;
    }
    if (CODEFRAME_MARKER.test(line) && /\^/.test(line) && caretLine === null && numbered.length)
      caretLine = numbered.at(-1)!.line;
  }
  if (!numbered.length || !numbered.some(({ code }) => code.trim())) return null;
  const hits: string[] = [];
  for (const file of frameSearchFiles(root)) {
    let lines: string[];
    try {
      lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    if (numbered.every(({ line, code }) => (lines[line - 1] ?? "").trimEnd() === code)) {
      hits.push(file);
      if (hits.length > 1) return null;
    }
  }
  if (hits.length !== 1) return null;
  const rel = path.relative(root, hits[0]).split(path.sep).join("/");
  return `${rel}:${caretLine ?? numbered[0].line}`;
}

/** Ergänzt generische strukturierte Collection-Meldungen um die konkrete Compilerzeile aus
 *  stdout/stderr und, wenn der JSON-Bericht ihn nicht trägt, um den Codeframe der Konsole samt
 *  der Datei, auf die der Frame passt (`root`: Ausführungswurzel für die Dateisuche). */
export function formatCollectionDiagnostic(
  fileName: string,
  reportMessage: string,
  rawOutput: string,
  root?: string,
  options: { location?: boolean } = {},
): string {
  const report = cleanFailureMessage([reportMessage]);
  const rawLines = rawOutput.replace(ANSI, "").split(/\r?\n/);
  const section = suiteSection(fileName, rawLines);
  const isCompilerLine = (line: string) =>
    COMPILER_LINE.test(line) &&
    !/^\[vue-jest\] Error: Vue template compilation failed$/i.test(line);
  // Mehrere gescheiterte Suites: zuerst die Fehlerzeile des eigenen Abschnitts.
  const compilerLine =
    section.map((line) => line.trim()).find(isCompilerLine) ??
    rawLines.map((line) => line.trim()).find(isCompilerLine);
  const detail =
    compilerLine && !report.includes(compilerLine.replace(/^[A-Za-z]*Error:\s*/, ""))
      ? `${compilerLine}\n\n`
      : "";
  const frame = suiteFrame(section);
  const frameShown = frame.some(
    (line) => CODEFRAME_LINE.test(line) && report.includes(line.trim()),
  );
  let frameBlock = "";
  if (frame.length && !frameShown) {
    const named = frame.some((line) => /^\s*File:\s/.test(line) || /^\s*\/\S+\.\w+/.test(line));
    const located = !named && root ? locateCodeframe(frame, root) : null;
    frameBlock = `\n${located ? `Datei (per Codeframe ermittelt): ${located}\n` : ""}${frame.join("\n")}`;
  }
  let locationBlock = "";
  if (options.location) {
    const location = suiteLocation(section);
    const stack = location.stack.filter((line) => !report.includes(line));
    const locationFrameShown = location.frame.some(
      (line) => CODEFRAME_LINE.test(line) && report.includes(line.trim()),
    );
    const lines = [...stack, ...(locationFrameShown ? [] : location.frame)];
    if (lines.length) locationBlock = `\n${lines.join("\n")}`;
  }
  return `${fileName}: ${detail}${report}${frameBlock}${locationBlock}`.slice(0, 4000);
}

export function detectTestPlan(tree: string, fallback?: Runner): TestPlan {
  try {
    const plan = detectTestPlanFromDirectory(tree, tree);
    if (plan.runner !== "unknown") return plan;
  } catch {
    /* fallthrough */
  }
  return { runner: fallback ?? "unknown" };
}

export function scopedExecutionPlan(plan: TestPlan): TestPlan {
  const unsafeDirectJestOption =
    declaresJestWorkers(plan.runnerArgs) || plan.runnerArgs?.includes("--projects");
  const bypassScript =
    plan.directScoped &&
    (plan.runner !== "jest" || plan.requiresNativeTest || unsafeDirectJestOption);
  const direct = bypassScript
    ? {
        ...plan,
        scriptName: undefined,
        reportScriptName: undefined,
        reportScriptArgs: undefined,
        requiresNativeTest: undefined,
      }
    : plan;
  if (direct.runner !== "jest" || direct.runnerArgs?.includes("--runInBand")) return direct;
  return { ...direct, runnerArgs: [...(direct.runnerArgs ?? []), "--runInBand"] };
}

export function resolveWithin(root: string, relative: string, label: string): string {
  if (path.isAbsolute(relative)) throw new Error(`Unsicherer absoluter ${label}-Pfad: ${relative}`);
  return resolveInside(root, relative, `Unsicherer ${label}-Pfad`);
}

interface ScopedRunSetup {
  tree: string;
  executionRoot: string;
  reportPath: string;
  coverageDirectory: string;
  invocation: ScopedTestCommand;
  command: string;
  args: string[];
  nodeMajor: number;
}

function prepareScopedRun(
  tree: string,
  plan: TestPlan,
  testFiles: string[],
  packageRoot: string,
  coverageFiles?: string[],
  testNamePattern?: string,
): ScopedRunSetup {
  // Ein an ein Workspace-Projekt delegiertes Testskript braucht dessen Verzeichnis als
  // Arbeitsverzeichnis; nur dort liegt die Runnerkonfiguration des Projekts.
  const executionRoot = resolveWithin(
    tree,
    plan.packageDir ? path.join(packageRoot, plan.packageDir) : packageRoot,
    "Paketroot",
  );
  const scopedFiles = testFiles.map((file) =>
    path.relative(executionRoot, resolveWithin(tree, file, "Testdatei")),
  );
  const reportPath = path.join(executionRoot, ".vh-report.json");
  const coverageDirectory = path.join(executionRoot, ".vh-coverage");
  fs.rmSync(reportPath, { force: true });
  if (coverageFiles) fs.rmSync(coverageDirectory, { recursive: true, force: true });
  const detectedManager = detectPackageManager(tree);
  const packageManager = detectedManager === "npm-ci" ? "npm" : detectedManager;
  const packageManagerRoot = resolvePackageManagerRoot(tree, executionRoot);
  const localRunner =
    plan.runner === "unknown"
      ? undefined
      : resolvePackageBinary(executionRoot, packageManagerRoot, plan.runner);
  const runtimePrefix = installedNodeRuntimePrefix(tree, executionRoot, packageManager);
  const invocation = buildScopedTestCommand(
    scopedExecutionPlan(plan),
    scopedFiles,
    reportPath,
    packageManager,
    runtimePrefix.length
      ? managedPackageManagerCommand(packageManager, tree)
      : unmanagedPackageManagerCommand(packageManager, tree),
    coverageFiles
      ? {
          directory: coverageDirectory,
          include: coverageFiles.map((file) =>
            path.relative(executionRoot, resolveWithin(tree, file, "Coverage-Datei")),
          ),
        }
      : undefined,
    localRunner,
    testNamePattern,
  );
  const command = runtimePrefix.length ? runtimePrefix[0] : invocation.command;
  const args = runtimePrefix.length
    ? [...runtimePrefix.slice(1), invocation.command, ...invocation.args]
    : invocation.args;
  return {
    tree,
    executionRoot,
    reportPath,
    coverageDirectory,
    invocation,
    command,
    args,
    nodeMajor: installedRuntimeNodeMajor(tree, executionRoot),
  };
}

/** Report-Pfade sind absolut oder relativ zum Ausführungsroot; sichtbar gemacht werden sie als
 *  Workspace-relative Pfade, weil Task-Manifest und Prompt genau diese Schreibweise führen. */
function workspaceRelativeTestFile(
  roots: Pick<ScopedRunSetup, "tree" | "executionRoot">,
  name: unknown,
): string | null {
  if (typeof name !== "string" || !name.trim()) return null;
  const absolute = path.isAbsolute(name) ? name : path.resolve(roots.executionRoot, name);
  if (!isInside(roots.tree, absolute)) return null;
  const relative = path.relative(path.resolve(roots.tree), absolute);
  return relative ? relative.split(path.sep).join("/") : null;
}

/** Testdateien mit fehlgeschlagenen Tests; ein Suite-Crash ohne assertionResults zählt mit. */
export function failedTestFilesFromReport(
  report: any,
  runner: TestPlan["runner"],
  roots: Pick<ScopedRunSetup, "tree" | "executionRoot">,
): string[] {
  const files = new Set<string>();
  const add = (name: unknown): void => {
    const relative = workspaceRelativeTestFile(roots, name);
    if (relative) files.add(relative);
  };
  if (runner === "mocha") {
    for (const failure of report?.failures ?? []) add(failure?.file);
  } else {
    for (const file of report?.testResults ?? []) {
      const failedAssertion = (file.assertionResults ?? []).some(
        (assertion: any) => assertion?.status === "failed",
      );
      if (failedAssertion || file.status === "failed") add(file.name);
    }
  }
  return [...files].sort();
}

/** Ein gescheiterter Lauf ohne verwertbaren Report; nur die Fehlerart unterscheidet die Fälle. */
function failedScopedRun(
  kind: ExecutionErrorKind,
  stderr: string,
  telemetry: TestExecutionTelemetry,
): ScopedRun {
  return {
    ok: false,
    numTests: 0,
    numPassed: 0,
    numFailed: 0,
    execError: true,
    execErrorKind: kind,
    assertionFailures: [],
    failedTestFiles: [],
    collectionErrors: [],
    stderr,
    telemetry,
  };
}

function finalizeScopedRun(
  setup: ScopedRunSetup,
  plan: TestPlan,
  coverageFiles: string[] | undefined,
  r: SpawnSyncReturns<string>,
  durationMs: number,
  feedback: ScopedRunFeedback = {},
): ScopedRun {
  const { executionRoot, reportPath, coverageDirectory, invocation, command, args } = setup;
  const stderr = (r.stderr ?? "") + (r.stdout ?? "");
  let report: any = null;
  let reportPresent = fs.existsSync(reportPath);
  let reportParsed = false;
  try {
    if (reportPresent) report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    else if (plan.runner === "mocha") {
      const parsed = parseMochaJsonOutput(r.stdout ?? "");
      if (parsed) {
        reportPresent = true;
        report = parsed;
      }
    }
    reportParsed = report !== null;
  } catch {
    reportParsed = false;
  }
  const spawnErrorCode = (r.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  const telemetry = testExecutionTelemetry({
    runner: invocation.runner,
    scriptName: invocation.scriptName ?? null,
    command,
    args,
    cwd: executionRoot,
    result: r,
    durationMs,
    reportPresent,
    reportParsed,
  });
  let coverageReport: IstanbulCoverageReport | null | undefined;
  const coverage = (() => {
    if (!coverageFiles) return undefined;
    const file = path.join(coverageDirectory, "coverage-final.json");
    if (!fs.existsSync(file)) return null;
    try {
      const report = JSON.parse(fs.readFileSync(file, "utf8")) as IstanbulCoverageReport;
      coverageReport = report;
      const statements: number[] = [];
      const branches: number[] = [];
      for (const item of Object.values(report) as any[]) {
        statements.push(...Object.values(item.s ?? {}).map(Number));
        for (const values of Object.values(item.b ?? {}) as any[])
          branches.push(...values.map(Number));
      }
      if (!statements.length) return null;
      return {
        statementsPct: (100 * statements.filter((hits) => hits > 0).length) / statements.length,
        branchesPct: branches.length
          ? (100 * branches.filter((hits) => hits > 0).length) / branches.length
          : null,
      };
    } catch {
      return null;
    }
  })();
  const processErrorKind = (): ExecutionErrorKind =>
    classifyTestProcessFailure({
      spawnErrorCode,
      signal: r.signal,
      reportPresent,
      reportParsed,
      stderr,
    });
  const infrastructureFailure = classifyInfrastructureFailure({
    spawnErrorCode,
    signal: r.signal,
    reportPresent,
    reportParsed,
    stderr,
  });
  if (infrastructureFailure || spawnErrorCode || r.signal) {
    return failedScopedRun(infrastructureFailure ?? processErrorKind(), stderr, telemetry);
  }
  if (plan.runner === "mocha" && report?.stats) {
    const numTests = Number(report.stats.tests ?? 0);
    const numPassed = Number(report.stats.passes ?? 0);
    const numFailed = Number(report.stats.failures ?? 0);
    const assertionFailures = (report.failures ?? []).map(
      (failure: any) =>
        `${failure.fullTitle ?? failure.title ?? "?"}: ${cleanFailureMessage([failure.err?.message ?? failure.err?.stack ?? "Assertion fehlgeschlagen"])}`,
    );
    const execError = numTests === 0;
    return {
      ok: r.status === 0 && numFailed === 0 && !execError,
      numTests,
      numPassed,
      numFailed,
      execError,
      execErrorKind: execError ? "collection" : undefined,
      assertionFailures,
      failedTestFiles: failedTestFilesFromReport(report, plan.runner, setup),
      failedTitles: (report.failures ?? []).map((failure: any) =>
        String(failure.fullTitle ?? failure.title ?? "?"),
      ),
      ...(feedback.passedTitles
        ? {
            passedTitles: (report.passes ?? [])
              .map(
                (test: any) =>
                  `${passedTestFile(setup.tree, test.file)}::${test.fullTitle ?? test.title ?? "?"}`,
              )
              .sort(),
          }
        : {}),
      collectionErrors: execError ? [cleanFailureMessage([stderr])] : [],
      stderr,
      telemetry,
    };
  }
  if (!report || typeof report.numTotalTests !== "number") {
    return failedScopedRun(reportPresent ? "report-error" : processErrorKind(), stderr, telemetry);
  }
  const assertionFailures: string[] = [];
  const failureStackFrames: string[][] = [];
  const failedTitles: string[] = [];
  const passedTitles: string[] = [];
  const collectionErrors: string[] = [];
  let collectionError = false;
  for (const file of report.testResults ?? []) {
    if (file.status === "failed" && (file.assertionResults?.length ?? 0) === 0) {
      collectionError = true;
      if (typeof file.message === "string" && file.message.trim())
        collectionErrors.push(
          formatCollectionDiagnostic(file.name ?? "?", file.message, stderr, executionRoot, {
            location: feedback.collectionErrorLocation,
          }),
        );
    }
    for (const a of file.assertionResults ?? []) {
      if (feedback.passedTitles && a.status === "passed") {
        passedTitles.push(
          `${passedTestFile(setup.tree, file.name)}::${a.fullName ?? a.title ?? "?"}`,
        );
      }
      if (a.status === "failed") {
        failedTitles.push(String(a.fullName ?? a.title ?? "?"));
        const location = failureLocation(a.failureMessages ?? [], file.name ?? "");
        assertionFailures.push(
          `${a.title}: ${cleanFailureMessage(a.failureMessages ?? [])}${location ? `\n${location}` : ""}`,
        );
        if (feedback.stackFrames) {
          failureStackFrames.push(
            extractWorkspaceStackFrames(a.failureMessages ?? [], {
              workspace: setup.tree,
              excluded: feedback.stackFrames.excluded,
            }),
          );
        }
      }
    }
  }
  const numTests = report.numTotalTests ?? 0;
  const numFailed = report.numFailedTests ?? 0;
  const numPassed = report.numPassedTests ?? 0;
  const execError = collectionError || numTests === 0;
  return {
    ok: report.success === true && numFailed === 0 && !execError,
    numTests,
    numPassed,
    numFailed,
    execError,
    execErrorKind: execError ? "collection" : undefined,
    assertionFailures,
    failedTestFiles: failedTestFilesFromReport(report, plan.runner, setup),
    failedTitles,
    ...(feedback.passedTitles ? { passedTitles: passedTitles.sort() } : {}),
    ...(feedback.stackFrames ? { failureStackFrames } : {}),
    collectionErrors,
    stderr,
    telemetry,
    coverage,
    coverageReport,
  };
}

function passedTestFile(tree: string, file: unknown): string {
  if (typeof file !== "string" || !file) return "?";
  return (path.isAbsolute(file) ? path.relative(tree, file) : file).split(path.sep).join("/");
}

const SCOPED_RUN_SPAWN = {
  // Node killt beim Timeout nur das direkte Kind; SIGTERM ließe den Testrunner weiterlaufen.
  killSignal: "SIGKILL",
  maxBuffer: 64 * 1024 * 1024,
} as const;

export function runScoped(
  tree: string,
  plan: TestPlan,
  testFiles: string[],
  timeout: number,
  packageRoot = ".",
  coverageFiles?: string[],
): ScopedRun {
  const setup = prepareScopedRun(tree, plan, testFiles, packageRoot, coverageFiles);
  const runStarted = Date.now();
  const spawn = (env: NodeJS.ProcessEnv) =>
    spawnSync(setup.command, setup.args, {
      ...SCOPED_RUN_SPAWN,
      encoding: "utf8",
      cwd: setup.executionRoot,
      timeout,
      env,
    });
  const env = {
    ...validationProcessEnvironment(),
    ...runnerOutputEnvironment(setup.invocation.runner),
  };
  const r = spawn(env);
  if (!needsScopedOpensslRetry(setup, r, env)) {
    return finalizeScopedRun(setup, plan, coverageFiles, r, Date.now() - runStarted);
  }
  resetScopedOutputs(setup, coverageFiles);
  const repaired = spawn(withOpensslLegacyProvider(env));
  return withOpensslRepair(
    finalizeScopedRun(setup, plan, coverageFiles, repaired, Date.now() - runStarted),
  );
}

/**
 * Derselbe fehlergetriggerte Legacy-Provider-Retry wie in der Validation: nur nach einem roten
 * Lauf mit OpenSSL-3-Signatur unter einer Node-Major ab 17.
 */
function needsScopedOpensslRetry(
  setup: ScopedRunSetup,
  r: { status: number | null; stdout?: string | null; stderr?: string | null },
  env: NodeJS.ProcessEnv,
): boolean {
  return (
    r.status !== 0 &&
    needsOpensslLegacyProvider(`${r.stdout ?? ""}\n${r.stderr ?? ""}`, setup.nodeMajor, env)
  );
}

function resetScopedOutputs(setup: ScopedRunSetup, coverageFiles: string[] | undefined): void {
  fs.rmSync(setup.reportPath, { force: true });
  if (coverageFiles) fs.rmSync(setup.coverageDirectory, { recursive: true, force: true });
}

function withOpensslRepair(run: ScopedRun): ScopedRun {
  return { ...run, environmentRepairs: ["openssl-legacy-provider"] };
}

/** Engere Grenzen als im Messpfad, für Wiederausführungen ohne Modell. */
export interface ScopedRunLimits {
  /** Ersetzt den Harness-Heap (`HARNESS_NODE_HEAP_MB`) des Testrunners und seiner Worker. */
  maxHeapMb?: number;
  /** Weder Core-Dump noch Node-Diagnosedateien: ein Absturz darf den Arbeitsbaum nicht füllen. */
  noDumps?: boolean;
  /**
   * Ends the run like the time limit as soon as a node process of the run (runner, fork workers)
   * has not written its heartbeat for `stallMs`: its event loop is blocked. Worker threads and
   * non-node processes write no heartbeat; the time limit covers those.
   */
  stall?: {
    stallMs: number;
    /** Parent of the per-run heartbeat directory; must lie outside the tested tree. */
    workDir: string;
    pollMs?: number;
  };
}

// Node bricht bei erschöpftem Heap mit abort() ab; mit `core_pattern=core` schriebe der Kernel
// das Speicherabbild in das Arbeitsverzeichnis des Testrunners.
export function withoutCoreDumps(command: string, args: string[]): [string, string[]] {
  return ["/bin/sh", ["-c", 'ulimit -c 0; exec "$@"', "sh", command, ...args]];
}

/** Optional additions to the failure report; without them a run reports exactly as before. */
export interface ScopedRunFeedback {
  /** Collect stack frames of working-tree files per failed test (jest/vitest JSON report).
   *  `excluded`: workspace-relative paths that must never be named (test and sealed files). */
  stackFrames?: { excluded: ReadonlySet<string> };
  /** Collect the identities of the passed tests (`ScopedRun.passedTitles`). */
  passedTitles?: boolean;
  /** Collection errors also name the stack location and code frame of a runtime load error. */
  collectionErrorLocation?: boolean;
}

/** Nicht blockierende Variante für Runner, die mehrere Jobs in einem Event-Loop fahren. */
export async function runScopedAsync(
  tree: string,
  plan: TestPlan,
  testFiles: string[],
  timeout: number,
  packageRoot = ".",
  coverageFiles?: string[],
  testNamePattern?: string,
  limits: ScopedRunLimits = {},
  feedback: ScopedRunFeedback = {},
): Promise<ScopedRun> {
  const setup = prepareScopedRun(
    tree,
    plan,
    testFiles,
    packageRoot,
    coverageFiles,
    testNamePattern,
  );
  const runStarted = Date.now();
  const [command, args] = limits.noDumps
    ? withoutCoreDumps(setup.command, setup.args)
    : [setup.command, setup.args];
  const stall = limits.stall;
  const heartbeatDir = stall ? createHeartbeatDir(stall.workDir, tree) : null;
  const spawn = (env: NodeJS.ProcessEnv) =>
    spawnCollect(command, args, {
      ...SCOPED_RUN_SPAWN,
      cwd: setup.executionRoot,
      timeoutMs: timeout,
      env,
      ...(stall && heartbeatDir
        ? { stall: { heartbeatDir, stallMs: stall.stallMs, pollMs: stall.pollMs } }
        : {}),
    });
  const withStall = (run: ScopedRun, r: SpawnCollectResult): ScopedRun =>
    stall
      ? {
          ...run,
          stallMs: stall.stallMs,
          maxHeartbeatGapMs: r.stallObservation?.maxHeartbeatGapMs ?? 0,
          ...(r.stallObservation?.stall ? { stall: r.stallObservation.stall } : {}),
        }
      : run;
  try {
    const processEnvironment = validationProcessEnvironment(process.env, limits.maxHeapMb);
    const baseEnvironment = limits.noDumps
      ? withoutNodeDumpOptions(processEnvironment)
      : processEnvironment;
    const env = {
      ...(heartbeatDir ? withHeartbeatPreload(baseEnvironment, heartbeatDir) : baseEnvironment),
      ...runnerOutputEnvironment(setup.invocation.runner),
    };
    const r = await spawn(env);
    if (!needsScopedOpensslRetry(setup, r, env)) {
      return withStall(
        finalizeScopedRun(setup, plan, coverageFiles, r, Date.now() - runStarted, feedback),
        r,
      );
    }
    resetScopedOutputs(setup, coverageFiles);
    if (heartbeatDir) emptyDirectory(heartbeatDir);
    const repaired = await spawn(withOpensslLegacyProvider(env));
    return withStall(
      withOpensslRepair(
        finalizeScopedRun(setup, plan, coverageFiles, repaired, Date.now() - runStarted, feedback),
      ),
      repaired,
    );
  } finally {
    if (heartbeatDir) fs.rmSync(heartbeatDir, { recursive: true, force: true });
  }
}

function emptyDirectory(directory: string): void {
  for (const name of fs.readdirSync(directory)) {
    fs.rmSync(path.join(directory, name), { recursive: true, force: true });
  }
}

/** One empty directory per test run; inside the tested tree it would reach tests and snapshots. */
function createHeartbeatDir(workDir: string, tree: string): string {
  const parent = path.resolve(workDir);
  const relative = path.relative(path.resolve(tree), parent);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    throw new Error(`heartbeat directory must lie outside the tested tree: ${parent}`);
  }
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, "heartbeat-"));
}

function linkDependencyTrees(afterDir: string, treeDir: string): void {
  const absoluteAfterDir = path.resolve(afterDir);
  const found = spawnSync(
    "find",
    [absoluteAfterDir, "-name", "node_modules", "-prune", "-print0"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  if (found.status !== 0) {
    throw new Error(`node_modules-Verzeichnisse konnten nicht ermittelt werden: ${found.stderr}`);
  }
  for (const raw of found.stdout.toString().split("\0").filter(Boolean)) {
    const relative = path.relative(absoluteAfterDir, raw);
    const target = path.join(treeDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) fs.symlinkSync(raw, target, "dir");
  }
}

/** after-Baum einmalig kopieren; Dependency-Bäume werden unabhängig von ihrer Tiefe verlinkt. */
export function materializeTree(afterDir: string, treeDir: string): void {
  fs.mkdirSync(treeDir, { recursive: true });
  const copied = spawnSync(
    "rsync",
    [
      "-a",
      "--delete",
      "--exclude=/.git",
      "--exclude=/.vh-report.json",
      "--exclude=.vh-jest-cache/",
      "--exclude=node_modules/",
      `${afterDir}${path.sep}`,
      `${treeDir}${path.sep}`,
    ],
    { encoding: "utf8" },
  );
  if (copied.status !== 0) {
    throw new Error(`Arbeitsbaum konnte nicht materialisiert werden: ${copied.stderr}`);
  }
  linkDependencyTrees(afterDir, treeDir);
}

/** Setzt einen bereits materialisierten Qualification-Baum ohne erneute Vollkopie zurück. */
export function resetMaterializedTree(
  afterDir: string,
  treeDir: string,
  forceRestoreFiles: string[] = [],
): void {
  const reset = spawnSync(
    "rsync",
    [
      "-a",
      "--delete",
      "--modify-window=-1",
      "--exclude=/.git",
      "--exclude=/.vh-report.json",
      "--exclude=.vh-jest-cache/",
      "--exclude=node_modules/",
      `${afterDir}${path.sep}`,
      `${treeDir}${path.sep}`,
    ],
    { encoding: "utf8" },
  );
  if (reset.status !== 0) {
    throw new Error(`Qualification-Arbeitsbaum konnte nicht zurückgesetzt werden: ${reset.stderr}`);
  }
  for (const relative of forceRestoreFiles) {
    const source = resolveWithin(afterDir, relative, "After-Datei");
    const target = resolveWithin(treeDir, relative, "Qualification-Datei");
    if (!fs.existsSync(source)) {
      throw new Error(`Qualification-Datei konnte nicht sicher zurückgesetzt werden: ${relative}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  linkDependencyTrees(afterDir, treeDir);
}

export const QUALIFICATION_DISK_RESERVE_BYTES = 5 * 1024 ** 3;

export function safeQualificationWorkerCount(options: {
  availableBytes: number;
  materializedTreeBytes: number;
  requestedWorkers: number;
  reserveBytes?: number;
}): number {
  const reserve = options.reserveBytes ?? QUALIFICATION_DISK_RESERVE_BYTES;
  if (options.materializedTreeBytes <= 0) return Math.max(1, options.requestedWorkers);
  return Math.max(
    0,
    Math.min(
      options.requestedWorkers,
      Math.floor((options.availableBytes - reserve) / options.materializedTreeBytes),
    ),
  );
}

export function qualificationDiskPlan(
  afterDir: string,
  requestedWorkers: number,
): {
  availableBytes: number;
  materializedTreeBytes: number;
  reserveBytes: number;
  workerCount: number;
} {
  const measured = spawnSync(
    "du",
    [
      "-s",
      "--block-size=1",
      "--exclude=.git",
      "--exclude=.vh-report.json",
      "--exclude=node_modules",
      path.resolve(afterDir),
    ],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  if (measured.status !== 0) {
    throw new Error(
      `Größe des Qualification-Baums konnte nicht bestimmt werden: ${measured.stderr}`,
    );
  }
  const materializedTreeBytes = Number(measured.stdout.trim().split(/\s+/)[0]);
  const stat = fs.statfsSync(afterDir, { bigint: true });
  const availableBytes = Number(stat.bavail * stat.bsize);
  const reserveBytes = QUALIFICATION_DISK_RESERVE_BYTES;
  const workerCount = safeQualificationWorkerCount({
    availableBytes,
    materializedTreeBytes,
    requestedWorkers,
    reserveBytes,
  });
  return { availableBytes, materializedTreeBytes, reserveBytes, workerCount };
}

export function writeInto(treeDir: string, rel: string, content: string): boolean {
  if (!isInside(treeDir, rel)) return false;
  const dest = path.resolve(treeDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
  return true;
}

export function packageVersion(
  tree: string,
  packageName: string,
  packageRoot = ".",
): string | null {
  for (const root of [path.resolve(tree, packageRoot), path.resolve(tree)]) {
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(root, "node_modules", packageName, "package.json"), "utf8"),
      );
      if (typeof pkg.version === "string") return pkg.version;
    } catch {
      // Paketlokale Auflösung fällt kontrolliert auf den Workspace-Root zurück.
    }
  }
  return null;
}

function readPkg(dir: string): any {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

const USAGE = `Usage: tsx src/run.ts <owner/repo> --symbol=<id> [--dry-run]
       [--experiment=<id> --title="…" --description="…" --tags=tag1,tag2]
       [--context=<id> --context-placement=initial-only] [--replicate=1]
       [--concurrency=1] [--provider=deepseek|opencode-go|opencode-zen|openai-compatible|openrouter|zai]
       [--model=…] [--temp=0] [--maxout=65536]
       [--thinking=enabled|disabled] [--reasoning-effort=none|minimal|low|medium|high|xhigh|max]
       [--budget-n=10] [--budget-m=3] [--timeout=ms]
       [--llm-max-attempts=3] [--llm-backoff-base-ms=1500] [--work=<root>]
       [--prompt-file=<experiment-configs/.../prompt.json>]
       --eligibility-artifact=<json> [--eligibility-sha256=<sha256>]
       --corpus-sha256=<sha256> --feature-sha256=<sha256>
--dry-run schreibt den Prompt nach <rundir>/prompt.txt und stoppt vor dem LLM-Call.`;

function ensureExperimentManifest(
  id: string,
  framework: string,
  from: number,
  to: number,
  cfg: ReturnType<typeof loadConfig>,
  context: ContextConfiguration | null,
  promptId: string,
  corpusSha256: string | null,
  replicate: number,
  git: GitProvenance,
  matrixId: string | null,
  cellId: string | null,
  matrixCellConfigSha256: string | null,
): any {
  const dir = path.join(RUNS_ROOT, id);
  const manifestPath = path.join(dir, "experiment.json");
  const requestedStatus = flag("status") ?? "pilot";
  if (!["spike", "pilot", "hauptlauf"].includes(requestedStatus)) {
    throw new Error(`--status erwartet spike|pilot|hauptlauf, erhielt "${requestedStatus}"`);
  }
  const requestedConcurrency = num("concurrency") ?? 1;
  if (!Number.isInteger(requestedConcurrency) || requestedConcurrency < 1) {
    throw new Error("--concurrency muss ganzzahlig >=1 sein");
  }
  const requestedDirection = {
    source: { framework, version: String(from) },
    target: { framework, version: String(to) },
  };
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const missing = [
      !manifest.title && "title",
      !manifest.description && "description",
      (!Array.isArray(manifest.directions) || manifest.directions.length === 0) && "directions",
      !Array.isArray(manifest.tags) && "tags",
      (!manifest.configuration || typeof manifest.configuration !== "object") && "configuration",
    ].filter(Boolean);
    if (missing.length)
      throw new Error(
        `Experiment-Manifest ${manifestPath} ist unvollständig: ${missing.join(", ")}`,
      );
    if (flag("status") !== undefined && (manifest.status ?? "pilot") !== requestedStatus) {
      throw new Error(
        `Experiment ${id} ist mit status=${manifest.status ?? "pilot"} festgelegt; angefordert wurde ${requestedStatus}. Neue Experiment-ID verwenden.`,
      );
    }
    const requestedImmutable = {
      provider: cfg.provider,
      providerBaseUrl: resolveProviderBaseUrl(cfg.provider),
      model: cfg.model,
      temperature: cfg.temperature,
      temperatureRequested: cfg.temperature,
      temperatureEffective: effectiveTemperature(cfg),
      maxOutputTokens: cfg.maxOutputTokens,
      thinking: cfg.thinking,
      reasoningEffort: cfg.reasoningEffort,
      reasoningEffortEffective: effectiveReasoningEffortInEnvironment(cfg),
      budgetN: cfg.budgetN,
      budgetM: cfg.budgetM,
      requestTimeoutMs: cfg.requestTimeoutMs,
      llmMaxAttempts: cfg.llmMaxAttempts,
      llmBackoffBaseMs: cfg.llmBackoffBaseMs,
      ...HARNESS_POLICY,
      matrixId,
      cellId,
      matrixCellConfigSha256,
    };
    for (const [key, requested] of Object.entries(requestedImmutable)) {
      const legacyDefault =
        key === "provider"
          ? "deepseek"
          : key === "providerBaseUrl"
            ? canonicalProviderBaseUrl(
                (manifest.configuration.provider ?? "deepseek") as ProviderId,
              )
            : key === "thinking"
              ? "enabled"
              : key === "reasoningEffort"
                ? "high"
                : key === "llmBackoffBaseMs"
                  ? 1500
                  : ["matrixId", "cellId", "matrixCellConfigSha256"].includes(key)
                    ? null
                    : undefined;
      const configured = Object.prototype.hasOwnProperty.call(manifest.configuration, key)
        ? manifest.configuration[key]
        : legacyDefault;
      if (configured !== requested) {
        throw new Error(
          `Experiment ${id} ist bei ${key}=${String(configured)} festgelegt; angefordert wurde ${String(requested)}. Neue Experiment-ID verwenden.`,
        );
      }
    }
    const configuredConcurrency = manifest.configuration.concurrency ?? 1;
    if (flag("concurrency") !== undefined && configuredConcurrency !== requestedConcurrency) {
      throw new Error(
        `Experiment ${id} ist mit concurrency=${configuredConcurrency} festgelegt; angefordert wurde ${requestedConcurrency}. Neue Experiment-ID verwenden.`,
      );
    }
    const configuredContext = manifest.configuration.context ?? null;
    if (JSON.stringify(configuredContext) !== JSON.stringify(context)) {
      throw new Error(
        `Experiment ${id} besitzt einen anderen Kontext. Neue Experiment-ID verwenden.`,
      );
    }
    const configuredCorpusSha256 = manifest.configuration.corpusSha256 ?? null;
    if (configuredCorpusSha256 !== corpusSha256) {
      throw new Error(
        `Experiment ${id} besitzt einen anderen oder fehlenden Korpus-Hash. Neue Experiment-ID verwenden.`,
      );
    }
    const configuredReplicate = manifest.configuration.replicate ?? 1;
    if (configuredReplicate !== replicate) {
      throw new Error(
        `Experiment ${id} ist mit replicate=${configuredReplicate} festgelegt; angefordert wurde ${replicate}.`,
      );
    }
    const directions = Array.isArray(manifest.directions) ? manifest.directions : [];
    const hasDirection = directions.some(
      (direction: any) =>
        direction?.source?.framework === requestedDirection.source.framework &&
        direction?.source?.version === requestedDirection.source.version &&
        direction?.target?.framework === requestedDirection.target.framework &&
        direction?.target?.version === requestedDirection.target.version,
    );
    const updatedManifest = hasDirection
      ? manifest
      : { ...manifest, directions: [...directions, requestedDirection] };
    if (!hasDirection) writeJsonAtomic(manifestPath, updatedManifest);
    return {
      ...updatedManifest,
      configuration: {
        ...updatedManifest.configuration,
        provider: updatedManifest.configuration.provider ?? "deepseek",
        thinking: updatedManifest.configuration.thinking ?? "enabled",
        reasoningEffort: updatedManifest.configuration.reasoningEffort ?? "high",
        concurrency: configuredConcurrency,
        context: configuredContext,
        corpusSha256: configuredCorpusSha256,
        replicate: configuredReplicate,
      },
    };
  }

  const title = flag("title")?.trim();
  const description = flag("description")?.trim();
  if (!title || !description) {
    throw new Error(
      `Neues Experiment "${id}" benötigt --title="…" und --description="…". ` +
        `Alternativ zuerst runs/${id}/experiment.json anlegen.`,
    );
  }
  const tags = (flag("tags") ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    schemaVersion: "experiment-v2",
    id,
    title,
    description,
    directions: [requestedDirection],
    tags,
    configuration: {
      provider: cfg.provider,
      providerBaseUrl: resolveProviderBaseUrl(cfg.provider),
      model: cfg.model,
      temperature: cfg.temperature,
      temperatureRequested: cfg.temperature,
      temperatureEffective: effectiveTemperature(cfg),
      maxOutputTokens: cfg.maxOutputTokens,
      thinking: cfg.thinking,
      reasoningEffort: cfg.reasoningEffort,
      reasoningEffortEffective: effectiveReasoningEffortInEnvironment(cfg),
      budgetN: cfg.budgetN,
      budgetM: cfg.budgetM,
      requestTimeoutMs: cfg.requestTimeoutMs,
      llmMaxAttempts: cfg.llmMaxAttempts,
      llmBackoffBaseMs: cfg.llmBackoffBaseMs,
      concurrency: requestedConcurrency,
      context,
      promptArtifactId: promptId,
      corpusSha256,
      replicate,
      matrixId,
      cellId,
      matrixCellConfigSha256,
      ...HARNESS_POLICY,
      harnessGitSha: git.sha,
      harnessDirty: git.dirty,
    },
    status: requestedStatus,
    createdAt: new Date().toISOString(),
    batches: [],
  };
  writeJsonAtomic(manifestPath, manifest);
  return manifest;
}

async function main() {
  if (hasFlag("help") || hasFlag("h") || !positional() || flag("symbol") === undefined) {
    console.log(USAGE);
    if (!hasFlag("help") && !hasFlag("h")) process.exit(1);
    return;
  }
  const full = positional()!;
  if (!isRepoSlug(full)) {
    throw new Error(`Ungültiger Repositoryname: ${full}`);
  }
  const symbolId = flag("symbol")!;
  const experimentId = flag("experiment");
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
  if (!dryRun) assertProviderEnvironment([cfg.provider]);
  const loadedContext = loadContextArtifact(flag("context"), flag("context-placement"), PKG_ROOT);
  const promptId = promptArtifactId(loadedContext);
  const corpusSha256 = flag("corpus-sha256") ?? null;
  const expectedFeatureSha256 = flag("feature-sha256");
  if (!corpusSha256 || !expectedFeatureSha256) {
    throw new Error("--corpus-sha256 und --feature-sha256 sind für Versionsläufe Pflicht");
  }
  const matrixId = flag("matrix-id") ?? null;
  const cellId = flag("cell-id") ?? null;
  const matrixCellConfigSha256 = flag("matrix-cell-config-sha256") ?? null;
  if (
    (matrixId || cellId || matrixCellConfigSha256) &&
    !(matrixId && cellId && matrixCellConfigSha256)
  )
    throw new Error(
      "Matrixprovenienz verlangt gemeinsam --matrix-id, --cell-id und --matrix-cell-config-sha256",
    );
  const replicate = num("replicate") ?? 1;
  if (!Number.isInteger(replicate) || replicate < 1) {
    throw new Error("--replicate muss ganzzahlig >=1 sein");
  }
  const observedGit = resolveGitProvenance(REPO_ROOT);
  const plannedFromGitSha = flag("planned-from-git-sha") ?? null;
  const executionGitSha = flag("execution-git-sha") ?? null;
  const git: GitProvenance = plannedFromGitSha
    ? { sha: plannedFromGitSha, dirty: false, dirtyFiles: [] }
    : observedGit;

  const workdir = path.join(cfg.workRoot, repoSlug(full));
  const afterDir = path.join(workdir, "after");
  const beforeDir = path.join(workdir, "before");
  const symbolsPath = path.join(workdir, "symbols.json");
  if (!fs.existsSync(symbolsPath)) {
    console.error(`symbols.json fehlt unter ${workdir}. Zuerst symbols.ts ausfuehren.`);
    process.exit(1);
  }
  const symDoc = JSON.parse(fs.readFileSync(symbolsPath, "utf8"));
  const validationPath = path.join(workdir, "validation.json");
  if (!fs.existsSync(validationPath)) throw new Error(`validation.json fehlt unter ${workdir}`);
  const validation = JSON.parse(fs.readFileSync(validationPath, "utf8"));
  if (
    symDoc.schemaVersion !== SYMBOL_DOCUMENT_SCHEMA ||
    symDoc.policyVersion !== SYMBOL_POLICY_VERSION ||
    !validationUsesSupportedProtocol(validation) ||
    validation.pairStableGreen !== true ||
    symDoc.pair?.beforeSha !== validation.before?.sha ||
    symDoc.pair?.afterSha !== validation.after?.sha ||
    (symDoc.packageRoot ?? ".") !== (validation.packageRoot ?? ".")
  ) {
    throw new Error(`Stales oder ungebundenes Symbol-/Validation-Artefakt für ${full}`);
  }
  const framework: string = symDoc.framework ?? "vue";
  const sym: SymbolOut | undefined = symDoc.symbols.find((s: SymbolOut) => s.id === symbolId);
  if (!sym) {
    console.error(
      `Symbol "${symbolId}" nicht in symbols.json. Verfuegbar: ${symDoc.symbols
        .map((s: SymbolOut) => s.id)
        .slice(0, 20)
        .join(", ")}`,
    );
    process.exit(1);
  }
  if (!sym.runnable) {
    console.error(
      `Symbol "${symbolId}" ist nicht lauffaehig (Tests: ${sym.testFiles.length}, neu: ${sym.neu}).`,
    );
    process.exit(1);
  }
  const synthesisArtifactFlag = flag("synthesis-artifact");
  const synthesisSha256 = flag("synthesis-sha256");
  if (Boolean(synthesisArtifactFlag) !== Boolean(synthesisSha256)) {
    throw new Error("--synthesis-artifact und --synthesis-sha256 müssen gemeinsam gesetzt werden");
  }
  const synthesisPath = synthesisArtifactFlag
    ? path.isAbsolute(synthesisArtifactFlag)
      ? synthesisArtifactFlag
      : path.resolve(REPO_ROOT, synthesisArtifactFlag)
    : null;
  const synthesisManifest: TestSynthesisManifest | null = synthesisPath
    ? readVersionTestSynthesisManifest({
        file: synthesisPath,
        expectedRepo: full,
        expectedSymbolId: symbolId,
        expectedSha256: synthesisSha256,
      })
    : null;
  if (synthesisManifest) {
    const pinned = synthesisManifest as TestSynthesisManifest & {
      beforeSha?: string;
      afterSha?: string;
    };
    if (pinned.beforeSha !== validation.before.sha || pinned.afterSha !== validation.after.sha) {
      throw new Error(
        "Test-Synthese-Artefakt ist nicht an die aktuellen Before-/After-SHAs gebunden",
      );
    }
  }
  const synthesisRoot = synthesisPath ? path.dirname(synthesisPath) : null;
  const sourceSynthRecords = (synthesisManifest?.records ?? []).filter(
    (record) => record.origin === "synthesized" && record.side === "source",
  );
  const targetSynthRecords = (synthesisManifest?.records ?? []).filter(
    (record) => record.origin === "synthesized" && record.side === "target",
  );
  if (synthesisManifest && (!sourceSynthRecords.length || !targetSynthRecords.length)) {
    throw new Error(
      "Versions-Synthese-Manifest enthält kein vollständiges Source-/Target-Testpaar",
    );
  }
  const targetSynthFiles = targetSynthRecords.map((record) => {
    if (!record.executionPath) throw new Error(`executionPath fehlt für ${record.testId}`);
    return record.executionPath;
  });
  const visibleSynthesizedTests = testsVisibleInPrompt(sourceSynthRecords, "source").map(
    (record) => ({
      path: record.executionPath ?? record.artifact,
      content: fs.readFileSync(path.join(synthesisRoot!, record.artifact), "utf8"),
    }),
  );
  const packageRoot = sym.packageRoot ?? ".";
  if (packageRoot !== (symDoc.packageRoot ?? ".")) {
    throw new Error(`Symbol-Paketroot weicht vom Dokument ab: ${packageRoot}`);
  }
  const preflightReceiptFlag = flag("preflight-receipt");
  const preflightReceiptSha256 = flag("preflight-receipt-sha256");
  if (Boolean(preflightReceiptFlag) !== Boolean(preflightReceiptSha256)) {
    throw new Error(
      "--preflight-receipt und --preflight-receipt-sha256 müssen gemeinsam gesetzt werden",
    );
  }
  const centrallyPreflighted = Boolean(preflightReceiptFlag && preflightReceiptSha256);
  if (!centrallyPreflighted) {
    ensureExperimentWorktrees(
      [
        {
          repo: full,
          packageRoot,
          beforeSha: validation.before.sha,
          afterSha: validation.after.sha,
        },
      ],
      {
        workRoot: cfg.workRoot,
        dataRoot: cfg.dataRoot,
      },
    );
  }
  resolveWithin(beforeDir, packageRoot, "Before-Paketroot");
  resolveWithin(afterDir, packageRoot, "After-Paketroot");
  for (const file of sym.afterFiles) resolveWithin(afterDir, file, "After-Datei");
  for (const file of sym.beforeFiles) resolveWithin(beforeDir, file, "Before-Datei");
  for (const file of sym.testFiles) resolveWithin(afterDir, file, "Testdatei");
  for (const pair of sym.filePairs) {
    resolveWithin(afterDir, pair.after, "Dateipaar-After");
    if (pair.before) resolveWithin(beforeDir, pair.before, "Dateipaar-Before");
  }

  const eligibilityFlag = flag("eligibility-artifact");
  if (!eligibilityFlag) {
    throw new Error("--eligibility-artifact=<json> ist für Versionsläufe Pflicht");
  }
  const eligibilityPath = path.isAbsolute(eligibilityFlag)
    ? eligibilityFlag
    : path.resolve(REPO_ROOT, eligibilityFlag);
  const {
    artifactInputsCompatible,
    assertEligibleArtifact,
    buildEligibilityInput,
    readEligibilityArtifact,
    symbolDefinitionSha256,
  } = await import("./eligibility.js");
  const preliminaryEligibility = readEligibilityArtifact(eligibilityPath);
  if (centrallyPreflighted) {
    if (!plannedFromGitSha) {
      throw new Error("Zentraler Preflight verlangt --planned-from-git-sha");
    }
    assertExperimentPreflightReceipt({
      file: path.resolve(preflightReceiptFlag!),
      workRoot: cfg.workRoot,
      expectedSha256: preflightReceiptSha256!,
      corpusSha256,
      harnessGitSha: plannedFromGitSha,
      repo: full,
      symbolId,
      featureSha256: expectedFeatureSha256,
      eligibilityArtifactSha256: flag("eligibility-sha256"),
    });
  }
  let eligibilityInput = centrallyPreflighted
    ? undefined
    : buildEligibilityInput({
        beforeDir,
        afterDir,
        symbol: sym,
        runnerFallback: symDoc.runner,
        timeoutMs: preliminaryEligibility?.input.timeoutMs,
      });
  if (
    !centrallyPreflighted &&
    preliminaryEligibility &&
    eligibilityInput &&
    !artifactInputsCompatible(preliminaryEligibility.input, eligibilityInput)
  ) {
    assertRehydratedGitWorktrees(workdir, validation.before.sha, validation.after.sha);
    eligibilityInput = buildEligibilityInput({
      beforeDir,
      afterDir,
      symbol: sym,
      runnerFallback: symDoc.runner,
      timeoutMs: preliminaryEligibility.input.timeoutMs,
      afterTreeSha256: preliminaryEligibility.input.afterTreeSha256,
    });
    console.error(
      `[preflight] ${full}: flüchtige Installationsartefakte ignoriert; Git-Stände entsprechen der Qualifikation.`,
    );
  }
  const eligibilityArtifact = assertEligibleArtifact({
    artifactPath: eligibilityPath,
    expectedSha256: flag("eligibility-sha256"),
    repo: full,
    symbolId,
    expectedInput: eligibilityInput,
  });
  const observedFeatureSha256 = eligibilityArtifact.featureSha256;
  if (!expectedFeatureSha256 || observedFeatureSha256 !== expectedFeatureSha256) {
    throw new Error(`Symbol-Features passen nicht zum Korpus-Freeze: ${full} :: ${symbolId}`);
  }
  if (
    eligibilityArtifact.input.symbolDefinitionSha256 !== symbolDefinitionSha256(sym) ||
    eligibilityArtifact.input.beforeFiles.some((file) => {
      const current = resolveWithin(beforeDir, file.path, "Eligibility-Before-Datei");
      return !fs.existsSync(current) || hashFile(current) !== file.sha256;
    })
  ) {
    throw new Error("Eligibility-Artefakt ist nicht an die aktuelle Symboldefinition gebunden");
  }

  const { from, to, dep } = MAJORS[framework] ?? MAJORS.vue;
  const experimentManifest = experimentId
    ? ensureExperimentManifest(
        experimentId,
        framework,
        from,
        to,
        cfg,
        loadedContext?.configuration ?? null,
        promptId,
        corpusSha256,
        replicate,
        git,
        matrixId,
        cellId,
        matrixCellConfigSha256,
      )
    : null;
  const executionConcurrency = experimentManifest?.configuration?.concurrency ?? 1;
  const timeout =
    cfg.requestTimeoutMs > 0
      ? Math.min(cfg.requestTimeoutMs, TEST_TIMEOUT_MS_DEFAULT)
      : TEST_TIMEOUT_MS_DEFAULT;

  const idSlug = symbolId.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 80);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rundir = path.join(workdir, "runs", `${idSlug}__${stamp}`);
  let treeDir = path.join(rundir, "tree");
  fs.mkdirSync(rundir, { recursive: true });

  const testPlan = detectTestPlan(
    resolveWithin(afterDir, packageRoot, "Test-Paketroot"),
    symDoc.runner ?? undefined,
  );
  if (testPlan.runner === "unknown") {
    throw new Error(`Kein strukturierter Test-Runner für ${full} ermittelbar`);
  }
  const runner = testPlan.runner;
  const testFiles = [...sym.testFiles, ...targetSynthFiles];

  // ── Prompt zusammensetzen ────────────────────────────────────────────────
  const identity = parseVersionSymbolIdentity(sym.id);
  if (identity.stage !== sym.stufe) {
    throw new Error(`Symbolstufe inkonsistent: ID=${identity.stage}, Artefakt=${sym.stufe}`);
  }
  const orderedClosurePaths = [...sym.afterFiles].sort((left, right) => {
    if (left === identity.entryFile) return -1;
    if (right === identity.entryFile) return 1;
    return left.localeCompare(right);
  });
  const pairByTarget = new Map(sym.filePairs.map((pair) => [pair.after, pair]));
  const promptSources = orderedClosurePaths
    .map((targetPath) => pairByTarget.get(targetPath))
    .filter((pair): pair is NonNullable<typeof pair> => Boolean(pair && pair.before))
    .map((p) => {
      const content = fs.readFileSync(
        resolveWithin(beforeDir, p.before!, "Prompt-Before-Datei"),
        "utf8",
      );
      return { targetPath: p.after, sourcePath: p.before!, content };
    });

  const diff = dependencyDiff(
    readPkg(resolveWithin(beforeDir, packageRoot, "Diff-Before-Paketroot")),
    readPkg(resolveWithin(afterDir, packageRoot, "Diff-After-Paketroot")),
  );
  const promptTemplatePath = flag("prompt-file")
    ? path.resolve(REPO_ROOT, flag("prompt-file")!)
    : path.join(
        REPO_ROOT,
        "pipelines",
        "experiment-configs",
        "_archiv",
        "version-migration-baseline-v1",
        "prompt.json",
      );
  const promptTemplate = loadVersionMigrationPromptTemplate(promptTemplatePath);
  const prompts = buildVersionMigrationPrompts(
    {
      framework,
      fromMajor: from,
      toMajor: to,
      dependency: dep,
      entryFile: identity.entryFile,
      entrySymbol: identity.entrySymbol,
      stage: identity.stage,
      dependencyDiff: diff,
      sources: promptSources,
      allowedFiles: sym.afterFiles,
      expectedExports: sym.exportsExpected,
      visibleSynthesizedTests,
    },
    promptTemplate,
  );
  const sys = prompts.systemPrompt;
  const taskPrompt = prompts.initialPrompt;
  const initialPrompt = loadedContext
    ? `${loadedContext.content}\n\n---\n\n${taskPrompt}`
    : taskPrompt;

  const commonResult = {
    schemaVersion: "version-run-result-v5",
    phase: "version-migration",
    experiment: experimentId ? { id: experimentId } : undefined,
    matrix: matrixId
      ? { id: matrixId, cellId, cellConfigSha256: matrixCellConfigSha256 }
      : undefined,
    repo: full,
    symbol: {
      id: sym.id,
      stufe: sym.stufe,
      affected: sym.affected,
      languageBefore: sym.languageBefore,
      languageAfter: sym.languageAfter,
      languageTransition: sym.languageTransition,
      languageClass: sym.languageClass,
    },
    featureRef: {
      schemaVersion: sym.features.schemaVersion,
      corpusSha256,
      featureSha256: observedFeatureSha256,
    },
    testContract: {
      schemaVersion: "test-contract-v1",
      visibility: synthesisManifest?.config.visibility ?? "hidden",
      records:
        synthesisManifest?.records ??
        sym.testFiles.map((relative, index) => ({
          testId: `og:${sym.id}:target:${String(index + 1).padStart(3, "0")}`,
          lineageId: `og:${sym.id}:target:${String(index + 1).padStart(3, "0")}`,
          benchmarkId: `${full}::${sym.id}`,
          origin: "original",
          side: "target",
          transformation: "version-adapted",
          parentTestId: null,
          focalSymbolId: sym.id,
          executionPath: relative,
          artifact: `tests/${relative.replaceAll("\\", "/")}`,
          testSha256: codeSha256(fs.readFileSync(path.join(afterDir, relative), "utf8")),
          visibilityToMigration: "hidden",
        })),
    },
    testSynthesis: synthesisManifest
      ? {
          artifactPath: synthesisArtifactFlag,
          artifactSha256: synthesisSha256,
          schemaVersion: synthesisManifest.schemaVersion,
          method: synthesisManifest.config.method,
          visibility: synthesisManifest.config.visibility,
          records: synthesisManifest.records,
          coverageProfiles: synthesisManifest.coverageProfiles,
          funnel: synthesisManifest.funnel,
        }
      : null,
    framework,
    versions: { from: `${dep}@${from}`, to: `${dep}@${to}` },
    config: {
      provider: cfg.provider,
      providerBaseUrl: resolveProviderBaseUrl(cfg.provider),
      model: cfg.model,
      temperature: cfg.temperature,
      temperatureRequested: cfg.temperature,
      temperatureEffective: effectiveTemperature(cfg),
      maxOutputTokens: cfg.maxOutputTokens,
      thinking: cfg.thinking,
      reasoningEffort: cfg.reasoningEffort,
      reasoningEffortEffective: effectiveReasoningEffortInEnvironment(cfg),
      budgetN: cfg.budgetN,
      budgetM: cfg.budgetM,
      requestTimeoutMs: cfg.requestTimeoutMs,
      llmMaxAttempts: cfg.llmMaxAttempts,
      llmBackoffBaseMs: cfg.llmBackoffBaseMs,
      concurrency: executionConcurrency,
      context: loadedContext?.configuration ?? null,
      promptArtifactId: promptId,
      corpusSha256,
      replicate,
      matrixId,
      cellId,
      matrixCellConfigSha256,
      ...HARNESS_POLICY,
    },
    provenance: {
      plannedFromGitSha,
      executionGitSha: executionGitSha ?? observedGit.sha,
      executionGitDirty: executionGitSha ? false : observedGit.dirty,
    },
    sdk: {
      openai: packageVersion(path.join(REPO_ROOT, "pipelines", "harness"), "openai"),
    },
    prompt: {
      artifactId: promptId,
      systemSha256: sha256Bytes(sys),
      initialSha256: sha256Bytes(initialPrompt),
    },
    qualification: {
      source: "corpus-qualification",
      artifactPath: path.relative(REPO_ROOT, eligibilityPath),
      artifactSha256: flag("eligibility-sha256") ?? hashFile(eligibilityPath),
      inputFingerprintSha256: eligibilityArtifact.input.fingerprintSha256,
      qualifiedAt: eligibilityArtifact.generatedAt,
      goldCanary: eligibilityArtifact.goldCanary,
      baseline: eligibilityArtifact.baseline,
    },
  };

  const dump = `=== SYSTEM ===\n${sys}\n\n=== USER ===\n${initialPrompt}\n`;
  if (dryRun) {
    fs.writeFileSync(path.join(rundir, "prompt.txt"), dump);
    console.error(
      `[run] --dry-run: Prompt geschrieben -> ${path.join(rundir, "prompt.txt")} (kein LLM-Call).`,
    );
    return;
  }

  prepareHarnessTempEnvironment();

  const workspaceSlot = num("workspace-slot");
  if (workspaceSlot !== undefined && (!Number.isInteger(workspaceSlot) || workspaceSlot < 0)) {
    throw new Error("--workspace-slot muss ganzzahlig >=0 sein");
  }
  let workspaceLease: ExperimentWorkspaceLease | null = null;
  let releaseWorkspaceOnExit: (() => void) | null = null;
  if (workspaceSlot !== undefined) {
    workspaceLease = acquireExperimentWorkspace({
      workRoot: cfg.workRoot,
      repo: full,
      afterSha: validation.after.sha,
      slot: workspaceSlot,
    });
    treeDir = workspaceLease.treeDir;
    releaseWorkspaceOnExit = () => workspaceLease?.release();
    process.once("exit", releaseWorkspaceOnExit);
    console.error(
      `[workspace] ${workspaceLease.reused ? "HIT" : "MISS"} ${full} slot=${workspaceSlot}`,
    );
  }

  const startedAt = new Date().toISOString();
  const phaseDurationsMs = {
    materialization: 0,
    llm: 0,
    migrationTests: 0,
    analyticsTests: 0,
    postPassValidation: 0,
  };
  const materializationStarted = Date.now();
  if (workspaceLease?.reused) resetMaterializedTree(afterDir, treeDir);
  else materializeTree(afterDir, treeDir);
  for (const record of targetSynthRecords) {
    const destination = resolveWithin(treeDir, record.executionPath!, "Synth-Testdatei");
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(synthesisRoot!, record.artifact), destination);
  }
  workspaceLease?.markReady();
  // Die komplette Task-Closure wird auf Before zurückgesetzt. So können Modellantworten nur
  // tatsächlich geänderte Dateien enthalten, ohne ausgelassene Gold-Implementierungen zu leaken.
  transplantBeforeClosure(beforeDir, treeDir, sym.filePairs);
  phaseDurationsMs.materialization = Date.now() - materializationStarted;

  const testExecutions: Array<
    TestExecutionTelemetry & {
      role: "migration" | "analytics-og" | "analytics-syn" | "analytics-all";
      round: number | null;
      ok: boolean;
      numTests: number;
      numPassed: number;
      numFailed: number;
      execErrorKind: ExecutionErrorKind | null;
    }
  > = [];
  const postPassChecks: Array<
    Omit<PostPassCheckTelemetry, "logFile"> & {
      round: number;
      logFile: string;
    }
  > = [];
  const recordTestExecution = (run: ScopedRun, round: number): void => {
    testExecutions.push({
      role: "migration",
      round,
      ...run.telemetry,
      ok: run.ok,
      numTests: run.numTests,
      numPassed: run.numPassed,
      numFailed: run.numFailed,
      execErrorKind: run.execErrorKind ?? null,
    });
    phaseDurationsMs.migrationTests += run.telemetry.durationMs;
  };
  const recordAnalyticsExecution = (
    run: ScopedRun,
    role: "analytics-og" | "analytics-syn" | "analytics-all",
  ): void => {
    testExecutions.push({
      role,
      round: null,
      ...run.telemetry,
      ok: run.ok,
      numTests: run.numTests,
      numPassed: run.numPassed,
      numFailed: run.numFailed,
      execErrorKind: run.execErrorKind ?? null,
    });
    phaseDurationsMs.analyticsTests += run.telemetry.durationMs;
  };

  const finalizeResult = (rawResult: any, logText: string): void => {
    const snapshot = snapshotRunArtifacts({
      runDir: rundir,
      beforeDir,
      treeDir,
      filePairs: sym.filePairs,
      testFiles,
    });
    const result = {
      ...rawResult,
      runtime: { ...rawResult.runtime, phaseDurationsMs },
      artifacts: snapshot,
    };
    // run-result.json ist der Finalisierungsmarker fuer manuelle und automatische Promotionen.
    finalizeRun({
      runDir: rundir,
      result,
      supportingFiles: { "run-log.txt": logText, "prompt.txt": dump },
    });
    console.error(`[run] Resultat in den kanonischen SQLite-Store ingestiert -> ${rundir}`);
    if (workspaceLease) {
      workspaceLease.release();
      if (releaseWorkspaceOnExit) process.off("exit", releaseWorkspaceOnExit);
    } else {
      removeCompletedRunTree(treeDir);
    }
  };

  // ── LLM-Wrapper erst hier laden (--help/--dry-run bleiben ohne LLM-SDK lauffaehig) ──
  const { createLlm } = await import("../../experiment-core/src/llm.js");
  const { Logger } = await import("../../experiment-core/src/io.js");
  const { runMigrationEngine } = await import("../../experiment-core/src/migration-engine.js");

  const logger = new Logger();
  const llm = createLlm(
    cfg.model,
    logger,
    {
      provider: cfg.provider,
      temperature: cfg.temperature,
      maxOutputTokens: cfg.maxOutputTokens,
      thinking: cfg.thinking,
      reasoningEffort: cfg.reasoningEffort,
      requestTimeoutMs: cfg.requestTimeoutMs,
      maxAttempts: cfg.llmMaxAttempts,
      backoffBaseMs: cfg.llmBackoffBaseMs,
    },
    path.join(rundir, "raw"),
  );

  const currentBlock = (): string =>
    orderedClosurePaths
      .map((f) => {
        const c = fs.existsSync(path.join(treeDir, f))
          ? fs.readFileSync(path.join(treeDir, f), "utf8")
          : "(fehlt)";
        const role = f === identity.entryFile ? "ENTRY" : "CLOSURE";
        return `### ${role}: ${f}\n\`\`\`\n${c}\n\`\`\``;
      })
      .join("\n\n");

  const engine = await runMigrationEngine({
    llm,
    budgetN: cfg.budgetN,
    budgetM: cfg.budgetM,
    adapter: {
      systemPrompt: sys,
      initialPrompt,
      evaluateResponse(out, round) {
        let receivedFiles: string[];
        let responseMode: "search-replace" | "full-file-fallback";
        try {
          const applied = applyMigrationResponse({
            output: out,
            treeDir,
            allowedFiles: sym.afterFiles,
          });
          receivedFiles = applied.receivedFiles;
          responseMode = applied.mode;
          for (const rel of applied.unexpected)
            console.error(`  (ignoriere unerwartetes Modellziel: ${rel})`);
        } catch (error) {
          if (!(error instanceof MigrationResponseError)) throw error;
          return {
            kind: "static" as const,
            errorKind: error.kind,
            message: error.message,
            stagnationKey: `output-contract:${error.kind}:${error.message}`,
            details: { receivedFiles: [], missingFiles: [], responseMode: null },
          };
        }
        const run = runScoped(treeDir, testPlan, testFiles, timeout, sym.packageRoot ?? ".");
        recordTestExecution(run, round);
        const testExecutionIndex = testExecutions.length - 1;
        if (run.execError) {
          if (
            run.execErrorKind !== "collection" &&
            isInfrastructureTestFailure(run.execErrorKind)
          ) {
            throw new InfrastructureError(
              run.execErrorKind,
              infrastructureDiagnostic(run.execErrorKind, run.stderr),
            );
          }
          return {
            kind: "static" as const,
            errorKind: run.execErrorKind ?? "runner-process-error",
            message: (run.collectionErrors.length
              ? run.collectionErrors.join("\n\n")
              : run.stderr
            ).slice(0, 4000),
            details: { receivedFiles, responseMode, testExecutionIndex },
          };
        }
        if (run.ok) {
          const postPassStarted = Date.now();
          const postPass = runPostPassValidation({
            tree: treeDir,
            packageRoot: sym.packageRoot ?? ".",
            round,
            logDir: rundir,
            timeout,
          });
          phaseDurationsMs.postPassValidation += Date.now() - postPassStarted;
          const postPassCheckIndices = postPass.checks.map((check) => {
            const index = postPassChecks.length;
            postPassChecks.push({
              ...check,
              round,
              logFile: path.relative(rundir, check.logFile),
            });
            return index;
          });
          if (!postPass.ok) {
            const failure = postPass.failure!;
            if (failure.infrastructureKind) {
              throw new InfrastructureError(
                failure.infrastructureKind,
                infrastructureDiagnostic(failure.infrastructureKind, failure.message),
              );
            }
            return {
              kind: "static" as const,
              errorKind: failure.errorKind,
              message: failure.message,
              testBudgetConsumed: true,
              details: {
                receivedFiles,
                responseMode,
                testExecutionIndex,
                postPassCheckIndices,
              },
            };
          }
          return {
            kind: "assertion" as const,
            pass: true,
            numTests: run.numTests,
            numPassed: run.numPassed,
            numFailed: run.numFailed,
            failures: run.assertionFailures,
            details: {
              receivedFiles,
              responseMode,
              testExecutionIndex,
              postPassCheckIndices,
            },
          };
        }
        return {
          kind: "assertion" as const,
          pass: false,
          numTests: run.numTests,
          numPassed: run.numPassed,
          numFailed: run.numFailed,
          failures: run.assertionFailures,
          details: { receivedFiles, responseMode, testExecutionIndex },
        };
      },
      buildRetryPrompt(evaluation) {
        return evaluation.kind === "assertion"
          ? buildAssertionRetryPrompt(
              {
                failures: evaluation.failures,
                currentFiles: currentBlock(),
              },
              promptTemplate.retryAssertion,
            )
          : buildExecutionRetryPrompt(
              {
                error: evaluation.message,
                currentFiles: currentBlock(),
              },
              promptTemplate.retryStatic,
            );
      },
      onRound(event) {
        console.error(
          `  Runde ${event.round}: ${event.klasse}${event.errorKind ? ` (${event.errorKind})` : ""}${event.pass === undefined ? "" : event.pass ? " -> PASS" : " -> FAIL"}`,
        );
      },
    },
  });
  const rounds = engine.rounds.map((round) => ({
    ...round,
    ...(round.details ?? {}),
    details: undefined,
  }));
  const outcome = {
    pass: engine.outcome.pass,
    assertionPhaseReached: engine.outcome.assertionPhaseReached,
    numPassed: engine.outcome.numPassed,
    numFailed: engine.outcome.numFailed,
    note: engine.outcome.note,
  };
  const triage =
    engine.terminalKind === "provider-terminal"
      ? "provider-terminal"
      : engine.outcome.pass
        ? "gruen"
        : engine.failureReason === "assertion-fail"
          ? "assertion-fail"
          : "ausfuehrungsfehler-terminal";
  const lastError = engine.lastError ?? "";
  const lastFailureReason = engine.failureReason ?? undefined;
  const suiteOutcome = (run: ScopedRun) => ({
    pass: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    evaluable: !run.execError,
    errorKind: run.execErrorKind ?? null,
  });
  const testSuites = synthesisManifest
    ? (() => {
        const og = runScoped(treeDir, testPlan, sym.testFiles, timeout, packageRoot);
        recordAnalyticsExecution(og, "analytics-og");
        const syn = runScoped(treeDir, testPlan, targetSynthFiles, timeout, packageRoot);
        recordAnalyticsExecution(syn, "analytics-syn");
        const all = runScoped(treeDir, testPlan, testFiles, timeout, packageRoot);
        recordAnalyticsExecution(all, "analytics-all");
        return {
          primary: "all" as const,
          og: suiteOutcome(og),
          syn: suiteOutcome(syn),
          all: suiteOutcome(all),
          synthOnlyFailure: og.ok && !syn.ok,
        };
      })()
    : null;

  const result = {
    ...commonResult,
    eligibility: {
      eligible: true,
      reason: "prequalified-baseline-failed",
      source: "corpus-qualification",
    },
    runtime: {
      mode: modeFromThinking(cfg.thinking),
      runner,
      testPlan,
      testFiles,
      nodeVersion: process.version,
      runnerPackageVersion: packageVersion(afterDir, runner),
      startedAt,
      finishedAt: new Date().toISOString(),
      testExecutions,
      postPassChecks,
      llmResolved: llm.options,
      harnessGitSha: executionGitSha ?? observedGit.sha,
      harnessDirty: executionGitSha ? false : observedGit.dirty,
    },
    budgetB: {
      ...engine.budget,
      rounds,
    },
    degeneration: engine.degeneration,
    outcome,
    testSuites,
    triage,
    terminal: runTerminal({
      outcome: outcome.pass ? "pass" : triage === "provider-terminal" ? "not-evaluable" : "fail",
      reason: triage,
    }),
    diagnostics: lastError ? { lastError } : undefined,
    failure: outcome.pass
      ? undefined
      : {
          reason: lastFailureReason ?? "unknown",
          detail: lastError || undefined,
        },
    llm: { systemPrompt: sys, usage: llm.usage, calls: llm.callLog },
  };
  phaseDurationsMs.llm = llm.callLog.reduce((sum, call) => sum + (call.durationMs ?? 0), 0);
  finalizeResult(result, logger.text());

  console.error(
    `\n=== ERGEBNIS: ${outcome.pass ? "PASS" : "FAIL"} · Triage=${triage} ===\n` +
      `  Symbol ${sym.id} (${sym.stufe}, affected=${sym.affected})\n` +
      `  Eligibility: vorqualifiziert (${eligibilityArtifact.input.fingerprintSha256.slice(0, 12)})\n` +
      `  Budget: n=${engine.budget.usedN}/${cfg.budgetN}, m=${engine.budget.usedM}/${cfg.budgetM}\n` +
      `  -> ${rundir}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(formatInfrastructureAbort(e));
    process.exit(1);
  });
}
