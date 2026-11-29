/**
 * Ablauf der Quellseiten-Synthese je versiegeltem Cross-Framework-Task: Baseline, Generierung,
 * Triage mit Pruning, Zuschnitt, 5×-Gate. Ausführung und Modell kommen über Callbacks herein, damit
 * der Ablauf ohne Repository-Checkout und ohne Provider testbar bleibt.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "ts-parser";
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import {
  T2_TEST_CAP,
  collectGateRuns,
  evaluateGate,
  type GateRunResult,
} from "../../version-harness/src/test-synthesis/gate.js";
import {
  TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
  type CandidateManifest,
  type SynthesisLlmUsage,
  type SynthesisStatus,
} from "../../version-harness/src/test-synthesis/manifest.js";
import {
  candidateTestPath,
  withCandidateHeader,
  type CandidateProvenance,
} from "../../version-harness/src/test-synthesis/placement.js";
import {
  countTestCases,
  listTestCases,
  pruneFailingTests,
  runTriageWithPruning,
  trimToTestBudget,
  type PruningRound,
} from "../../version-harness/src/test-synthesis/prune.js";
import type { FrameworkSynthTask } from "./framework-dataset.js";
import { normalizeRunnerImports } from "./import-normalization.js";
import { isolateCrashingTests, type CrashedTest } from "./isolation.js";
import { buildFrameworkSynthesisPrompt, type BuiltFrameworkSynthesisPrompt } from "./prompt.js";
import { parseTypeDiagnostics, repairTypeDiagnostics } from "./type-diagnostics.js";

export const MIN_REQUESTED_TESTS = 6;
export const DEFAULT_REQUEST_FACTOR = 1.4;
export const MIN_RUN_TIMEOUT_MS = 60_000;
export const RUN_TIMEOUT_BASELINE_FACTOR = 6;
/** Die Runner-Meldung ist gekürzt und zeigt je Lauf nur einen Teil der Typdiagnosen. */
export const MAX_TYPE_REPAIR_ROUNDS = 6;

/** Angeforderte Kandidatentests: gedeckelter Bedarf mal Überschussfaktor, mindestens sechs. */
export function requestedFrameworkTests(
  originalNumTests: number,
  factor: number = DEFAULT_REQUEST_FACTOR,
): number {
  const demand = Math.min(Math.max(originalNumTests, 0), T2_TEST_CAP);
  // toFixed fängt Gleitkommareste ab (1,4 · 15 = 21,000000000000004).
  return Math.max(MIN_REQUESTED_TESTS, Math.ceil(Number((factor * demand).toFixed(6))));
}

/** Hartes Zeitlimit je Testlauf: großzügig gegenüber der Baseline, aber nie unter einer Minute. */
export function defaultRunTimeoutMs(baselineMs: number): number {
  return Math.max(MIN_RUN_TIMEOUT_MS, RUN_TIMEOUT_BASELINE_FACTOR * baselineMs);
}

export type FrameworkSynthesisStatus = SynthesisStatus | "source-baseline-red" | "provider-filter";

export const FRAMEWORK_SYNTHESIS_STATUSES: FrameworkSynthesisStatus[] = [
  "passed",
  "generation-failed",
  "provider-filter",
  "collection-failed",
  "flaky-or-red",
  "source-baseline-red",
  "workspace-error",
];

export interface FrameworkCandidateManifest extends Omit<CandidateManifest, "status"> {
  status: FrameworkSynthesisStatus;
  sealId: string;
  direction: string;
  promptVersion: string;
  /** Ablageort der Testdatei relativ zur Paketwurzel des Quell-Repositories. */
  sourceTestPath: string | null;
  packageRoot: string;
  runner: string | null;
  tests: {
    original: number;
    requested: number;
    generated: number | null;
    afterSnapshotFilter: number | null;
    afterPruning: number | null;
    accepted: number | null;
  };
  snapshotFilter: { removedTitles: string[] } | null;
  /** Wegen Absturz oder Zeitlimit des Runners entfernte Tests; `null` ohne Isolationslauf. */
  crashIsolation: { removed: CrashedTest[]; runs: number; unresolved: boolean } | null;
  /** Gesetzt, wenn der Kandidat aus einer gespeicherten Antwort stammt (kein Modellaufruf). */
  candidateReuse: { fromStatus: string } | null;
  /** Runner-Funktionen, die im vorhandenen Runner-Import des Kandidaten ergänzt wurden. */
  importNormalization: string[];
  /** Aus dem Testskript des Repositories übernommene Runner-Flags des Baseline-Laufs. */
  sourceRunFlags: string[];
  /** Runner-Aufruf und Umgebungsvariablen, die aus dem Testskript übernommen wurden. */
  sourceRun?: {
    launcher: string;
    env: string[];
    excludedProjects: string[];
    /** Vitest-Projekte im Browser-Mode, die in allen Läufen des Tasks mitliefen. */
    browserProjects?: string[];
  };
  /** Abweichungen der Arbeitskopie vom Checkout und die Node-Version der Läufe. */
  workspace?: WorkspaceNotes;
  /** Wegen Typdiagnosen des Runners entfernte Tests und unbenutzte Importnamen, je Runde. */
  typeDiagnostics?: {
    rounds: Array<{ removedTitles: string[]; removedImports: string[]; codes: string[] }>;
  };
  /** Erster Umschreibeschritt, der aus parsebarem Code eine Datei mit Syntaxfehlern machte. */
  pruningSyntaxError: { step: RewriteStep; errors: string[] } | null;
  runTimeoutMs: number | null;
  trim: { before: number; after: number } | null;
  timings: {
    installMs: number | null;
    baselineMs: number | null;
    generationMs: number | null;
    triageMs: number | null;
    gateMs: number | null;
    totalMs: number | null;
  };
}

export interface WorkspaceNotes {
  /** Node-Major der Läufe: die der Qualifikation aus dem Seal; `null` = aus dem Repository abgeleitet. */
  nodeMajor: number | null;
  /** Node-Major der Qualifikation, wenn die Läufe auf die des Repositories ausgewichen sind. */
  nodeFallbackFrom?: number;
  /** Node-Major der Installation, wenn sie unter der der Qualifikation gescheitert ist. */
  installNodeMajor?: number;
  /** Aus dem Submodul-Stand des Pins nachgeladene Verzeichnisse. */
  submodules?: string[];
  /** Lockdateien der Qualifikation, deren Inhalt das Seal enthält und die eingespielt wurden. */
  restoredLockfile: string[];
  /** Lockdateien der Qualifikation ohne Inhalt im Seal: installiert wurde ohne sie. */
  missingLockfile: string[];
}

export type RewriteStep =
  | "snapshot-filter"
  | "triage-pruning"
  | "type-diagnostics"
  | "crash-isolation"
  | "trim";

const MAX_SYNTAX_ERRORS = 5;

function scriptKindOf(fileName: string): ts.ScriptKind {
  if (/\.tsx$/i.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Parse-Fehler des TypeScript-Parsers als kurze Texte mit Zeile; leer bei parsebarem Code. */
export function syntaxErrors(code: string, fileName: string): string[] {
  const source = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    false,
    scriptKindOf(fileName),
  );
  const diagnostics =
    (source as unknown as { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] })
      .parseDiagnostics ?? [];
  return diagnostics.slice(0, MAX_SYNTAX_ERRORS).map((diagnostic) => {
    const line = source.getLineAndCharacterOfPosition(diagnostic.start).line + 1;
    return `Zeile ${line}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
  });
}

const SNAPSHOT_CALL =
  /\.(?:toMatchSnapshot|toMatchInlineSnapshot|toMatchFileSnapshot|toThrowErrorMatchingSnapshot|toThrowErrorMatchingInlineSnapshot)\s*\(/;

export interface SnapshotFilterResult {
  code: string;
  removedTitles: string[];
  rejected: string | null;
}

/** Entfernt Tests mit Snapshot-Aufrufen; nicht eindeutig entfernbare Aufrufe verwerfen die Datei. */
export function removeSnapshotTests(code: string): SnapshotFilterResult {
  if (!SNAPSHOT_CALL.test(code)) return { code, removedTitles: [], rejected: null };
  const affected = listTestCases(code).filter((block) => SNAPSHOT_CALL.test(block.text));
  if (affected.some((block) => block.title === null)) {
    return {
      code,
      removedTitles: [],
      rejected: "Snapshot-Aufruf in Test mit dynamischem Titel nicht entfernbar",
    };
  }
  const pruned = pruneFailingTests(
    code,
    affected.map((block) => block.title as string),
  );
  if (SNAPSHOT_CALL.test(pruned.code)) {
    return {
      code,
      removedTitles: pruned.removed,
      rejected: "Snapshot-Aufruf außerhalb entfernbarer Testblöcke",
    };
  }
  if (countTestCases(pruned.code) === 0) {
    return {
      code: pruned.code,
      removedTitles: pruned.removed,
      rejected: "Kandidat besteht nur aus Snapshot-Tests",
    };
  }
  return { code: pruned.code, removedTitles: pruned.removed, rejected: null };
}

/** Laufergebnis des Quell-Runners; die Aufrufangaben trägt nur der Framework-Strang. */
export type SourceRunResult = GateRunResult & {
  scriptFlags?: string[];
  launcher?: string;
  scriptEnv?: string[];
  excludedProjects?: string[];
  browserProjects?: string[];
  /** Gesetzt, wenn die Baseline auf die Node-Version des Repositories ausgewichen ist. */
  nodeFallback?: { from: number; to: number };
};

/** Ohne Aufrufangaben: sie stehen einmal im Manifest, nicht in jedem Gate-Lauf. */
function gateRun(run: SourceRunResult): GateRunResult {
  const {
    scriptFlags: _scriptFlags,
    launcher: _launcher,
    scriptEnv: _scriptEnv,
    excludedProjects: _excludedProjects,
    browserProjects: _browserProjects,
    nodeFallback: _nodeFallback,
    ...rest
  } = run;
  return rest;
}

export interface SynthesisExecutor {
  runner: string;
  /** Führt Testdateien (relativ zur Paketwurzel) gegen die Quellimplementierung aus. */
  run(files: string[], options?: { timeoutMs?: number; testNamePattern?: string }): SourceRunResult;
  /** Baseline-Lauf, der die Node-Version aller weiteren Läufe festlegen darf; sonst `run`. */
  runBaseline?(task: FrameworkSynthTask, options?: { timeoutMs?: number }): SourceRunResult;
  writeCandidate(relativePath: string, code: string): void;
  removeCandidate(relativePath: string): void;
  /** Nur gesetzt, wenn der Runner Dateien außerhalb seines Testmusters trotzdem ausführen würde. */
  discovers?(relativePath: string): boolean;
}

export interface GeneratedCandidate {
  code: string;
  responseModel: string | null;
  attempts: number;
  usage: SynthesisLlmUsage | null;
}

export class CandidateGenerationError extends Error {
  constructor(
    message: string,
    readonly providerFilter: boolean,
    readonly usage: SynthesisLlmUsage | null,
  ) {
    super(message);
    this.name = "CandidateGenerationError";
  }
}

export interface GeneratorSettings {
  provider: string;
  model: string;
  temperature: number;
  samplingSeed: number;
  thinking: "enabled" | "disabled";
  reasoningEffort: string;
}

export type GenerateCandidate = (options: {
  prompt: BuiltFrameworkSynthesisPrompt;
  runner: string;
  rawDir: string;
  sealId: string;
}) => Promise<GeneratedCandidate>;

export function isGreenBaseline(run: GateRunResult): boolean {
  return run.ok && !run.execError && run.numFailed === 0 && run.numTests > 0;
}

export function baselineRedReason(baseline: SourceRunResult): string {
  const excluded = baseline.numTests === 0 ? (baseline.excludedProjects ?? []) : [];
  const failed = baseline.failedTitles.filter(Boolean).slice(0, 5);
  return (
    `Original-Suite am Pin nicht grün (${baseline.numPassed}/${baseline.numTests} bestanden` +
    (baseline.execErrorKind ? `, ${baseline.execErrorKind}` : "") +
    (excluded.length ? `, Browser-Projekt ausgeschlossen: ${excluded.join(", ")}` : "") +
    ")" +
    (failed.length ? `\nRot: ${failed.join("; ")}` : "") +
    (baseline.stderrTail ? `\n${baseline.stderrTail.slice(-1500)}` : "")
  );
}

/**
 * [DECISION] Baseline mit Vitest-Projekten im Browser-Mode: nur auf Anforderung (`enabled`) und
 * nur, wenn der Lauf solche Projekte ausschließt. Die Baseline läuft dann noch einmal mit ihnen;
 * ist sie grün, gilt das für alle Läufe des Tasks, sonst bleibt es beim Ausschluss. Ohne die
 * Projekte führt der Runner Tests, die nur dort liegen, nicht aus: Baseline oder Kandidat wären
 * leer. `run(true)` muss die Einstellung für die Folgeläufe setzen, `run(false)` zurücknehmen.
 */
export function baselineWithBrowserProjects(options: {
  enabled: boolean;
  run: (includeBrowserProjects: boolean) => SourceRunResult;
  prepareBrowsers: () => boolean;
}): SourceRunResult {
  const excluded = options.run(false);
  if (!options.enabled || !excluded.excludedProjects?.length) return excluded;
  if (!options.prepareBrowsers()) return excluded;
  const included = options.run(true);
  if (isGreenBaseline(included)) return included;
  // Der erneute Lauf stellt Ausschluss und Node-Version der ersten Baseline wieder her.
  return options.run(false);
}

/** Erster Ablageort neben einem Quelltest, den der Runner selbst als Testdatei erkennt. */
export function chooseCandidatePath(
  sourceTestPaths: string[],
  executor: Pick<SynthesisExecutor, "discovers" | "writeCandidate" | "removeCandidate">,
): string | null {
  const candidates = [...new Set(sourceTestPaths.map((file) => candidateTestPath(file)))];
  if (!executor.discovers) return candidates[0] ?? null;
  for (const candidate of candidates) {
    executor.writeCandidate(candidate, "");
    try {
      if (executor.discovers(candidate)) return candidate;
    } finally {
      executor.removeCandidate(candidate);
    }
  }
  return null;
}

export interface ReusedCandidate {
  code: string;
  fromStatus: string;
  provenance: CandidateProvenance;
  usage: SynthesisLlmUsage | null;
  requestedTests: number;
}

export function emptyManifest(
  task: FrameworkSynthTask,
  status: FrameworkSynthesisStatus,
  reason: string | null,
  promptVersion: string,
  requestFactor: number = DEFAULT_REQUEST_FACTOR,
): FrameworkCandidateManifest {
  return {
    schemaVersion: TEST_SYNTHESIS_CANDIDATE_MANIFEST_SCHEMA,
    dataset: task.datasetId,
    repo: task.repo,
    symbolId: task.symbolId,
    sealId: task.sealId,
    direction: task.direction,
    promptVersion,
    status,
    reason,
    sourceTestPath: null,
    packageRoot: task.packageRoot,
    runner: null,
    candidate: null,
    original: {
      testFiles: task.sourceTests.map((file) => file.path),
      numTests: 0,
      numPassed: 0,
    },
    tests: {
      original: task.numOriginalTests,
      requested: requestedFrameworkTests(task.numOriginalTests, requestFactor),
      generated: null,
      afterSnapshotFilter: null,
      afterPruning: null,
      accepted: null,
    },
    generator: null,
    llmUsage: null,
    snapshotFilter: null,
    crashIsolation: null,
    candidateReuse: null,
    importNormalization: [],
    sourceRunFlags: [],
    pruningSyntaxError: null,
    runTimeoutMs: null,
    pruning: null,
    trim: null,
    gate: { triageRuns: [], collectRuns: [], verdict: null },
    sourceCheck: null,
    timings: {
      installMs: null,
      baselineMs: null,
      generationMs: null,
      triageMs: null,
      gateMs: null,
      totalMs: null,
    },
  };
}

export async function synthesizeFrameworkTask(options: {
  task: FrameworkSynthTask;
  executor: SynthesisExecutor;
  generate: GenerateCandidate;
  generator: GeneratorSettings;
  outputDir: string;
  installMs: number | null;
  promptVersion: string;
  requestFactor?: number;
  /** Zeitlimit des Baseline-Laufs; alle weiteren Läufe richten sich nach dessen Dauer. */
  baselineTimeoutMs?: number;
  runTimeoutMs?: number;
  reuse?: ReusedCandidate | null;
  workspace?: WorkspaceNotes;
}): Promise<FrameworkCandidateManifest> {
  const { task, executor } = options;
  const taskStarted = Date.now();
  const manifest = emptyManifest(
    task,
    "workspace-error",
    null,
    options.promptVersion,
    options.requestFactor,
  );
  manifest.runner = executor.runner;
  manifest.timings.installMs = options.installMs;
  if (options.workspace) manifest.workspace = options.workspace;
  const finish = (
    status: FrameworkSynthesisStatus,
    reason: string | null,
  ): FrameworkCandidateManifest => {
    manifest.timings.totalMs = Date.now() - taskStarted;
    const toolError = status === "passed" ? null : manifest.pruningSyntaxError;
    if (!toolError) return { ...manifest, status, reason };
    const prefix = `Werkzeugfehler: ${toolError.step} erzeugte Syntaxfehler (${toolError.errors.join("; ")})`;
    return { ...manifest, status, reason: reason ? `${prefix}\n${reason}` : prefix };
  };

  const sourceTestPaths = task.sourceTests.map((file) => file.path);
  let started = Date.now();
  const baseline = executor.runBaseline
    ? executor.runBaseline(task, { timeoutMs: options.baselineTimeoutMs })
    : executor.run(sourceTestPaths, { timeoutMs: options.baselineTimeoutMs });
  manifest.timings.baselineMs = Date.now() - started;
  if (baseline.nodeFallback && manifest.workspace) {
    manifest.workspace = {
      ...manifest.workspace,
      nodeMajor: baseline.nodeFallback.to,
      nodeFallbackFrom: baseline.nodeFallback.from,
    };
  }
  manifest.sourceRunFlags = baseline.scriptFlags ?? [];
  if (baseline.launcher) {
    manifest.sourceRun = {
      launcher: baseline.launcher,
      env: baseline.scriptEnv ?? [],
      excludedProjects: baseline.excludedProjects ?? [],
      ...(baseline.browserProjects?.length ? { browserProjects: baseline.browserProjects } : {}),
    };
  }
  const timeoutMs = options.runTimeoutMs ?? defaultRunTimeoutMs(manifest.timings.baselineMs);
  manifest.runTimeoutMs = timeoutMs;
  manifest.original = {
    testFiles: sourceTestPaths,
    numTests: baseline.numTests,
    numPassed: baseline.numPassed,
  };
  if (!isGreenBaseline(baseline)) {
    return finish("source-baseline-red", baselineRedReason(baseline));
  }

  const candidatePath = chooseCandidatePath(sourceTestPaths, executor);
  if (!candidatePath) {
    return finish(
      "collection-failed",
      "Kein Ablageort neben einem Quelltest, den der Runner als Testdatei erkennt",
    );
  }
  manifest.sourceTestPath = candidatePath;
  const checkRewrite = (step: RewriteStep, before: string, after: string): void => {
    if (manifest.pruningSyntaxError || before === after) return;
    if (syntaxErrors(before, candidatePath).length) return;
    const errors = syntaxErrors(after, candidatePath);
    if (errors.length) manifest.pruningSyntaxError = { step, errors };
  };

  const reuse = options.reuse ?? null;
  if (reuse) manifest.tests.requested = reuse.requestedTests;
  const requestedTests = manifest.tests.requested;
  const rawDir = path.join(options.outputDir, "raw");
  fs.mkdirSync(options.outputDir, { recursive: true });
  let generated: GeneratedCandidate;
  let provenance: CandidateProvenance;
  if (reuse) {
    manifest.candidateReuse = { fromStatus: reuse.fromStatus };
    // Die Rohantwort entstand unter der Prompt-Version ihrer Generierung, nicht der aktuellen.
    manifest.promptVersion = reuse.provenance.promptVersion;
    manifest.timings.generationMs = 0;
    generated = { code: reuse.code, responseModel: null, attempts: 0, usage: reuse.usage };
    provenance = reuse.provenance;
  } else {
    const prompt = buildFrameworkSynthesisPrompt({
      task,
      runner: executor.runner,
      candidatePath,
      requestedTests,
    });
    fs.writeFileSync(
      path.join(options.outputDir, "prompt.txt"),
      `=== SYSTEM ===\n${prompt.systemPrompt}\n\n=== USER ===\n${prompt.userPrompt}\n`,
    );
    const generatedAt = new Date().toISOString();
    started = Date.now();
    try {
      generated = await options.generate({
        prompt,
        runner: executor.runner,
        rawDir,
        sealId: task.sealId,
      });
    } catch (error) {
      manifest.timings.generationMs = Date.now() - started;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CandidateGenerationError) {
        manifest.llmUsage = error.usage;
        return finish(error.providerFilter ? "provider-filter" : "generation-failed", message);
      }
      return finish("generation-failed", message);
    }
    manifest.timings.generationMs = Date.now() - started;
    provenance = {
      provider: options.generator.provider,
      model: options.generator.model,
      responseModel: generated.responseModel,
      promptSha256: prompt.promptSha256,
      promptVersion: prompt.promptVersion,
      samplingSeed: options.generator.samplingSeed,
      temperature: options.generator.temperature,
      ...(options.generator.thinking === "enabled"
        ? { thinking: "enabled" as const, reasoningEffort: options.generator.reasoningEffort }
        : {}),
      generatedAt,
    };
  }
  manifest.llmUsage = generated.usage;
  manifest.generator = provenance;
  manifest.tests.generated = countTestCases(generated.code);
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, "generated-candidate.txt"), generated.code);

  const snapshot = removeSnapshotTests(generated.code);
  checkRewrite("snapshot-filter", generated.code, snapshot.code);
  manifest.snapshotFilter = snapshot.removedTitles.length
    ? { removedTitles: snapshot.removedTitles }
    : null;
  if (snapshot.rejected) return finish("generation-failed", snapshot.rejected);
  manifest.tests.afterSnapshotFilter = countTestCases(snapshot.code);

  const normalized = normalizeRunnerImports(snapshot.code);
  manifest.importNormalization = normalized.added;

  const candidateCode = withCandidateHeader(candidatePath, normalized.code, provenance);
  const artifact = path.basename(candidatePath);
  const artifactFile = path.join(options.outputDir, artifact);
  const t2Demand = Math.min(Math.max(task.numOriginalTests, 0), T2_TEST_CAP);
  const describeCandidate = (code: string) => ({
    executionPath: candidatePath,
    artifact,
    sha256: sha256Bytes(code),
    requestedTests,
    t2Demand,
  });
  fs.writeFileSync(artifactFile, candidateCode);
  manifest.candidate = describeCandidate(candidateCode);

  try {
    started = Date.now();
    const runCandidate = (code: string, testNamePattern?: string): GateRunResult => {
      executor.writeCandidate(candidatePath, code);
      return gateRun(executor.run([candidatePath], { timeoutMs, testNamePattern }));
    };
    let triage = runTriageWithPruning({ code: candidateCode, execute: runCandidate });
    checkRewrite("triage-pruning", candidateCode, triage.code);
    const earlierRuns: GateRunResult[] = [];
    const earlierRounds: PruningRound[] = [];
    const typeRounds: NonNullable<FrameworkCandidateManifest["typeDiagnostics"]>["rounds"] = [];
    while (!triage.green && typeRounds.length < MAX_TYPE_REPAIR_ROUNDS) {
      const last = triage.runs.at(-1);
      if (last?.execErrorKind !== "collection" || !last.stderrTail) break;
      const repair = repairTypeDiagnostics(
        triage.code,
        candidatePath,
        parseTypeDiagnostics(last.stderrTail, candidatePath),
      );
      if (!repair) break;
      checkRewrite("type-diagnostics", triage.code, repair.code);
      typeRounds.push({
        removedTitles: repair.removedTitles,
        removedImports: repair.removedImports,
        codes: repair.codes,
      });
      earlierRuns.push(...triage.runs);
      earlierRounds.push(...triage.rounds);
      if (countTestCases(repair.code) === 0) {
        triage = {
          ...triage,
          code: repair.code,
          runs: [],
          rounds: [],
          reason: "Nach Entfernen nicht übersetzbarer Tests bleibt kein Test übrig",
        };
        break;
      }
      triage = runTriageWithPruning({ code: repair.code, execute: runCandidate });
      checkRewrite("triage-pruning", repair.code, triage.code);
    }
    if (typeRounds.length) manifest.typeDiagnostics = { rounds: typeRounds };
    if (!triage.green && triage.runs.at(-1)?.execError) {
      const crashedCode = triage.code;
      const isolation = isolateCrashingTests({
        titles: listTestCases(crashedCode).flatMap((block) => block.title ?? []),
        execute: (pattern) => runCandidate(crashedCode, pattern),
      });
      if (isolation.attempted) {
        manifest.crashIsolation = {
          removed: isolation.removed,
          runs: isolation.runs,
          unresolved: isolation.unresolved,
        };
      }
      if (isolation.removed.length) {
        const pruned = pruneFailingTests(
          crashedCode,
          isolation.removed.map((entry) => entry.title),
        );
        checkRewrite("crash-isolation", crashedCode, pruned.code);
        if (countTestCases(pruned.code) > 0) {
          earlierRuns.push(...triage.runs);
          triage = runTriageWithPruning({ code: pruned.code, execute: runCandidate });
          checkRewrite("triage-pruning", pruned.code, triage.code);
        } else {
          triage = {
            ...triage,
            code: pruned.code,
            reason: "Nach Entfernen abstürzender Tests bleibt kein Test übrig",
          };
        }
      }
    }
    triage = {
      ...triage,
      runs: [...earlierRuns, ...triage.runs],
      rounds: [...earlierRounds, ...triage.rounds],
    };
    manifest.timings.triageMs = Date.now() - started;
    manifest.gate.triageRuns = triage.runs;
    manifest.pruning = triage.rounds.length
      ? { rounds: triage.rounds, originalSha256: sha256Bytes(candidateCode) }
      : null;
    manifest.tests.afterPruning = countTestCases(triage.code);
    if (triage.code !== candidateCode) fs.writeFileSync(artifactFile, triage.code);
    manifest.candidate = describeCandidate(triage.code);
    if (!triage.green) {
      const verdict = triage.runs.some((run) => run.execErrorKind === "collection")
        ? "collection-failed"
        : "flaky-or-red";
      manifest.gate.verdict = verdict;
      const tail = triage.runs.at(-1)?.stderrTail;
      return finish(verdict, `${triage.reason}${tail ? `\n${tail.slice(-1500)}` : ""}`);
    }

    // Zuschnitt vor dem Gate: die fünf Läufe gelten dann genau der aufgenommenen Datei.
    const trimmed = trimToTestBudget(triage.code, T2_TEST_CAP);
    const finalCode = trimmed.code;
    checkRewrite("trim", triage.code, finalCode);
    manifest.trim =
      trimmed.before !== trimmed.after ? { before: trimmed.before, after: trimmed.after } : null;
    if (finalCode !== triage.code) fs.writeFileSync(artifactFile, finalCode);
    manifest.candidate = describeCandidate(finalCode);
    executor.writeCandidate(candidatePath, finalCode);

    started = Date.now();
    const collectRuns = collectGateRuns({
      execute: (testFiles) => gateRun(executor.run(testFiles, { timeoutMs })),
      originalTestFiles: sourceTestPaths,
      candidatePath,
    });
    manifest.timings.gateMs = Date.now() - started;
    const decision = evaluateGate({
      runs: collectRuns,
      originalNumTests: baseline.numTests,
      originalNumPassed: baseline.numPassed,
    });
    manifest.gate.collectRuns = collectRuns;
    manifest.gate.verdict = decision.verdict;
    if (decision.verdict === "passed") manifest.tests.accepted = collectRuns[0].candidate.numTests;
    return finish(decision.verdict, decision.reason);
  } finally {
    executor.removeCandidate(candidatePath);
  }
}

export const FRAMEWORK_SYNTHESIS_SUMMARY_SCHEMA = "framework-test-synthesis-summary-v1" as const;

export interface FrameworkSynthesisSummary {
  schemaVersion: typeof FRAMEWORK_SYNTHESIS_SUMMARY_SCHEMA;
  dataset: string;
  generatedAt: string;
  promptVersion: string;
  tasks: number;
  counts: Record<FrameworkSynthesisStatus, number>;
  survivalRate: number | null;
  totals: {
    llmCalls: number;
    inputTokens: number;
    outputTokens: number;
    acceptedTests: number;
    pruningSyntaxErrors: number;
  };
  /** Summen je Phase über alle Tasks; die Installation zählt je Repository einmal. */
  phaseMs: { install: number; baseline: number; generation: number; triage: number; gate: number };
  /** Wanduhr des Laufs, der diese Zusammenfassung schrieb. */
  wallMs: number | null;
  concurrency: number | null;
  aborted: string | null;
  entries: Array<{
    sealId: string;
    repo: string;
    direction: string;
    status: FrameworkSynthesisStatus;
    reason: string | null;
    sourceTestPath: string | null;
    originalTests: number;
    requestedTests: number;
    generatedTests: number | null;
    afterPruning: number | null;
    acceptedTests: number | null;
    llmCalls: number;
    inputTokens: number;
    outputTokens: number;
    crashRemovedTests: number;
    pruningSyntaxError: boolean;
    installMs: number | null;
    generationMs: number | null;
    triageMs: number | null;
    gateMs: number | null;
    totalMs: number | null;
  }>;
}

export function buildFrameworkSummary(options: {
  dataset: string;
  generatedAt: string;
  promptVersion: string;
  manifests: FrameworkCandidateManifest[];
  aborted: string | null;
  wallMs?: number | null;
  concurrency?: number | null;
}): FrameworkSynthesisSummary {
  const counts = Object.fromEntries(
    FRAMEWORK_SYNTHESIS_STATUSES.map((status) => [
      status,
      options.manifests.filter((manifest) => manifest.status === status).length,
    ]),
  ) as Record<FrameworkSynthesisStatus, number>;
  const attempted =
    options.manifests.length - counts["workspace-error"] - counts["source-baseline-red"];
  const entries = options.manifests.map((manifest) => ({
    sealId: manifest.sealId,
    repo: manifest.repo,
    direction: manifest.direction,
    status: manifest.status,
    reason: manifest.reason ? manifest.reason.split("\n")[0] : null,
    sourceTestPath: manifest.sourceTestPath,
    originalTests: manifest.original.numTests || manifest.tests.original,
    requestedTests: manifest.tests.requested,
    generatedTests: manifest.tests.generated,
    afterPruning: manifest.tests.afterPruning,
    acceptedTests: manifest.tests.accepted,
    llmCalls: manifest.llmUsage?.calls ?? 0,
    inputTokens: manifest.llmUsage?.inputTokens ?? 0,
    outputTokens: manifest.llmUsage?.outputTokens ?? 0,
    crashRemovedTests: manifest.crashIsolation?.removed.length ?? 0,
    pruningSyntaxError: Boolean(manifest.pruningSyntaxError),
    installMs: manifest.timings.installMs,
    generationMs: manifest.timings.generationMs,
    triageMs: manifest.timings.triageMs,
    gateMs: manifest.timings.gateMs,
    totalMs: manifest.timings.totalMs ?? null,
  }));
  const sum = (pick: (manifest: FrameworkCandidateManifest) => number | null) =>
    options.manifests.reduce((total, manifest) => total + (pick(manifest) ?? 0), 0);
  const installByRepo = new Map<string, number>();
  for (const manifest of options.manifests) {
    installByRepo.set(manifest.repo, manifest.timings.installMs ?? 0);
  }
  return {
    schemaVersion: FRAMEWORK_SYNTHESIS_SUMMARY_SCHEMA,
    dataset: options.dataset,
    generatedAt: options.generatedAt,
    promptVersion: options.promptVersion,
    tasks: options.manifests.length,
    counts,
    survivalRate: attempted > 0 ? counts.passed / attempted : null,
    totals: {
      llmCalls: entries.reduce((sum, entry) => sum + entry.llmCalls, 0),
      inputTokens: entries.reduce((sum, entry) => sum + entry.inputTokens, 0),
      outputTokens: entries.reduce((sum, entry) => sum + entry.outputTokens, 0),
      acceptedTests: entries.reduce((sum, entry) => sum + (entry.acceptedTests ?? 0), 0),
      pruningSyntaxErrors: entries.filter((entry) => entry.pruningSyntaxError).length,
    },
    phaseMs: {
      install: [...installByRepo.values()].reduce((total, value) => total + value, 0),
      baseline: sum((manifest) => manifest.timings.baselineMs),
      generation: sum((manifest) => manifest.timings.generationMs),
      triage: sum((manifest) => manifest.timings.triageMs),
      gate: sum((manifest) => manifest.timings.gateMs),
    },
    wallMs: options.wallMs ?? null,
    concurrency: options.concurrency ?? null,
    aborted: options.aborted,
    entries,
  };
}
