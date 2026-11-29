import * as fs from "node:fs";
import * as path from "node:path";
import {
  AgentToolDispatcher,
  AgentToolInfrastructureError,
  hashFile,
  renderModuleClosureBlock,
  runToolLoop,
  sha256,
  toolLoopEngineResult,
  type AgentToolStats,
  type ImportRewriteRecord,
  type Llm,
  type Logger,
  type MigrationEngineResult,
  type MigrationPlanCell,
  type MigrationTaskManifest,
  type RoundEvaluation,
  type ToolLoopGreenStop,
  type ToolLoopProgress,
} from "../../experiment-core/src/index.js";
import { resolveWithin } from "../../version-harness/src/run.js";
import type { JsxRenameRecord } from "./jsx-extension-rename.js";
import {
  preScriptFailureEvaluation,
  type AppliedResponse,
  type SolutionChecks,
} from "./solution-checks.js";
import { STYLE_FILE, acceptableHelperFile, rewriteImports } from "./workspace-files.js";

/** The harness renames a `.ts` target file with JSX only for a React target, as in the round path. */
function jsxRenameActive(task: MigrationTaskManifest): boolean {
  return task.response.jsxExtensionRename === "on" && task.objective.target.name === "react";
}

/** Environment block of the agent mode: tools, allowed target files, evaluation tests and budget.
 *  Carries only values that are fixed over the run, so the request prefix stays stable for prompt
 *  caching. */
export function agentEnvironmentBlock(
  task: MigrationTaskManifest,
  budgetN: number,
  budgetM: number,
) {
  const withoutFinish = task.response.agentFinishTool === "off";
  const testStates = task.response.agentTestBudget === "states";
  const finishGuard = task.response.agentFinishGuard === "on";
  const checkRound =
    "Eine Prüfrunde ist ein geprüfter Lösungsstand: Der erste Aufruf von run_typecheck oder run_tests nach einer Änderung an den Dateien eröffnet eine neue Prüfrunde, weitere Prüfaufrufe auf demselben Stand verbrauchen keine.";
  const lines = [
    "## Arbeitsumgebung",
    `Du arbeitest selbst im Arbeitsbaum des Zielprojekts und rufst dafür Werkzeuge auf: list_files, read_file, grep, write_file, edit_file, run_typecheck, run_tests${withoutFinish ? "" : ", finish"}.`,
    "Antworte nicht mit Dateiblöcken: Zieldateien entstehen ausschließlich über write_file oder edit_file. Pfade sind relativ zur Wurzel des Arbeitsbaums.",
    "",
    "Erlaubte Zieldateien (nur diese darfst du schreiben):",
    ...task.allowedFiles.map((file) => `- ${file}`),
    ...(task.response.allowAdditionalStyleFiles
      ? ["Zusätzlich erlaubt: neue Style-Dateien (.css, .scss, .sass, .less, .styl)."]
      : []),
    ...(task.response.helperFiles === "on"
      ? [
          "Zusätzlich erlaubt: neue Hilfsmodule (.ts, .tsx, .js, .jsx, .vue, .d.ts), die noch nicht existieren; keine Test- und keine node_modules-Dateien.",
        ]
      : []),
    ...(jsxRenameActive(task)
      ? [
          "Enthält eine .ts-Zieldatei JSX, benennt der Harness sie vor der nächsten Prüfung nach .tsx um; danach ist sie nur noch unter dem neuen Namen ansprechbar.",
        ]
      : []),
    "",
    "Bewertungstests (mit read_file lesbar, nicht schreibbar):",
    ...task.tests.files.map((file) => `- ${file}`),
    "",
    task.response.agentCheckBudget === "rounds"
      ? testStates
        ? `Budget: höchstens ${budgetN} Prüfrunden und ${task.response.agentMaxTurns} Modell-Turns. ${checkRound} run_tests ohne Filter wiederholt auf einem unveränderten Stand das letzte Ergebnis, ohne erneut zu laufen. Zusätzlich stehen ${budgetM} gefilterte Testläufe (run_tests mit filter) zur Verfügung; danach bleiben ungefilterte Testläufe möglich. ${withoutFinish ? "Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind, oder wenn die Prüfrunden verbraucht sind." : "Nach der letzten Prüfrunde sind keine Änderungen mehr möglich; den aktuellen Stand kannst du weiter prüfen, dann rufe finish auf."}${finishGuard ? " Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind; finish wird vorher nur angenommen, wenn keine Prüfrunde mehr übrig ist." : ""}`
        : `Budget: höchstens ${budgetN} Prüfrunden, ${budgetM} Testläufe (run_tests) und ${task.response.agentMaxTurns} Modell-Turns. ${checkRound} run_tests verbraucht zusätzlich je Aufruf einen Testlauf. ${withoutFinish ? "Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind, oder wenn die Prüfrunden oder die Testläufe verbraucht sind." : "Nach der letzten Prüfrunde sind keine Änderungen mehr möglich; den aktuellen Stand kannst du weiter prüfen, dann rufe finish auf."}${finishGuard ? " Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind; finish wird vorher nur angenommen, wenn keine Prüfrunde oder kein Testlauf mehr übrig ist." : ""}`
      : `Budget: höchstens ${budgetN} Modell-Turns und ${budgetM} Testläufe (run_tests). run_typecheck und die Datei-Werkzeuge verbrauchen keine Testläufe.`,
    withoutFinish
      ? "Am Ende bewertet der Harness den Arbeitsbaum mit dem Typecheck und allen Bewertungstests."
      : "Nach finish (oder wenn das Budget verbraucht ist) bewertet der Harness den Arbeitsbaum mit dem Typecheck und allen Bewertungstests.",
  ];
  return lines.join("\n");
}

function escapeTestNamePattern(filter: string): string {
  return filter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One `run_tests` call of the model. The limit fields are present only when the respective
 *  harness key (`testRunTimeoutMs`, `testRunStallMs`) is set. */
export interface AgentTestRunRecord {
  call: number;
  filter?: string;
  ok: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  execError: boolean;
  timeoutMs?: number;
  stallMs?: number;
  maxHeartbeatGapMs?: number;
  stall?: unknown;
}

/** `agentLoop` of the run result. Field order is the serialised order. */
export interface AgentLoopReport {
  endReason: string;
  turns: number;
  usedN: number;
  usedM: number;
  budgetN: number;
  budgetM: number;
  checkBudget?: "rounds";
  usedChecks?: number;
  maxTurns?: number;
  checkBudgetExhausted?: boolean;
  writesAfterCheckBudget?: number;
  rejectedFinishes?: number;
  finishTool?: "off";
  testBudget?: "states";
  repeatedTestCalls?: number;
  toolCalls: Record<string, number>;
  invalidCalls: number;
  rejectedWrites: number;
  rejectedPaths: number;
  noToolCallTurns: number;
  writtenFiles: string[];
  testRuns: AgentTestRunRecord[];
  autoTypechecks?: number;
  greenStop?: ToolLoopGreenStop;
  summary: string | null;
  error?: string;
  integrity: { ok: boolean | null; restored: string[] };
  tokens: {
    input: number;
    cachedInput: number;
    output: number;
    reasoning: number | null;
  };
  costUsd: number | null;
  maxOutputChars: number;
}

/** Core figures for `diagnostics` (stored as diagnostics_json). */
export interface AgentLoopDiagnostics {
  agentLoop: {
    endReason: string;
    turns: number;
    usedN: number;
    usedM: number;
    checkBudget?: "rounds";
    usedChecks?: number;
    maxTurns?: number;
    checkBudgetExhausted?: boolean;
    writesAfterCheckBudget?: number;
    rejectedFinishes?: number;
    finishTool?: "off";
    testBudget?: "states";
    repeatedTestCalls?: number;
    greenStop?: ToolLoopGreenStop;
    autoTypechecks?: number;
    toolCalls: Record<string, number>;
    rejectedWrites: number;
    cachedInputTokens: number;
    integrityRestored: string[];
  };
}

export interface AgentSolverOutcome {
  engine: MigrationEngineResult;
  report: AgentLoopReport;
  transcript: string;
  writtenFiles: string[];
  helperFiles: string[];
}

/** State of the agent run outside of runAgentSolver: when the run aborts with an exception, the
 *  caller still writes report and transcript from it. */
export interface AgentLiveState {
  progress: ToolLoopProgress;
  stats: AgentToolStats | null;
  testRuns: AgentTestRunRecord[];
  restored: string[] | null;
  budgetN: number;
  budgetM: number;
  maxOutputChars: number;
  /** Only with agentCheckBudget=rounds: budgetN counts check rounds, maxTurns limits the turns. */
  checkRounds: { maxTurns: number } | null;
  /** Only with agentFinishGuard=on: refused finish calls are reported. */
  finishGuard: boolean;
  /** Only with agentFinishTool=off: no `finish` tool, the run ends by itself. */
  withoutFinish: boolean;
  /** Only with agentTestBudget=states: budgetM limits the filtered test runs only. */
  testBudgetStates?: boolean;
  /** Only with agentMissingOutputHint=always. */
  missingOutputHintAlways?: boolean;
}

export function agentTranscriptJson(live: AgentLiveState): string {
  return JSON.stringify(
    {
      schemaVersion: "agent-transcript-v1",
      maxOutputChars: live.maxOutputChars,
      turns: live.progress.transcript,
    },
    null,
    2,
  );
}

export function agentReport(
  live: AgentLiveState,
  usage: Llm["usage"],
  end: { endReason: string; error: string | null },
): AgentLoopReport {
  const stats = live.stats;
  const writtenFiles = [...(stats?.writtenFiles ?? [])].sort();
  return {
    endReason: end.endReason,
    turns: live.progress.turns,
    usedN: live.checkRounds ? (stats?.usedChecks ?? 0) : live.progress.turns,
    usedM: stats?.usedM ?? 0,
    budgetN: live.budgetN,
    budgetM: live.budgetM,
    ...(live.checkRounds
      ? {
          checkBudget: "rounds" as const,
          usedChecks: stats?.usedChecks ?? 0,
          maxTurns: live.checkRounds.maxTurns,
          checkBudgetExhausted: (stats?.usedChecks ?? 0) >= live.budgetN,
          writesAfterCheckBudget: stats?.writesAfterCheckBudget ?? 0,
        }
      : {}),
    ...(live.finishGuard ? { rejectedFinishes: stats?.rejectedFinishes ?? 0 } : {}),
    ...(live.withoutFinish ? { finishTool: "off" as const } : {}),
    ...(live.testBudgetStates
      ? { testBudget: "states" as const, repeatedTestCalls: stats?.repeatedTestCalls ?? 0 }
      : {}),
    toolCalls: stats?.calls ?? {},
    invalidCalls: stats?.invalidCalls ?? 0,
    rejectedWrites: stats?.rejectedWrites ?? 0,
    rejectedPaths: stats?.rejectedPaths ?? 0,
    noToolCallTurns: live.progress.noToolCallTurns,
    writtenFiles,
    testRuns: live.testRuns,
    ...(stats?.autoTypechecks ? { autoTypechecks: stats.autoTypechecks } : {}),
    ...(live.progress.greenStop ? { greenStop: live.progress.greenStop } : {}),
    summary: live.progress.summary,
    ...(end.error ? { error: end.error } : {}),
    integrity:
      live.restored === null
        ? { ok: null, restored: [] }
        : { ok: live.restored.length === 0, restored: live.restored },
    tokens: {
      input: usage.inputTokens,
      cachedInput: usage.cachedInputTokens,
      output: usage.outputTokens,
      reasoning: usage.reasoningTokens,
    },
    costUsd: live.progress.costUsd,
    maxOutputChars: live.maxOutputChars,
  };
}

export function agentDiagnostics(report: AgentLoopReport): AgentLoopDiagnostics {
  return {
    agentLoop: {
      endReason: report.endReason,
      turns: report.turns,
      usedN: report.usedN,
      usedM: report.usedM,
      ...(report.checkBudget === undefined
        ? {}
        : {
            checkBudget: report.checkBudget,
            usedChecks: report.usedChecks,
            maxTurns: report.maxTurns,
            checkBudgetExhausted: report.checkBudgetExhausted,
            writesAfterCheckBudget: report.writesAfterCheckBudget,
          }),
      ...(report.rejectedFinishes === undefined
        ? {}
        : { rejectedFinishes: report.rejectedFinishes }),
      ...(report.finishTool === undefined ? {} : { finishTool: report.finishTool }),
      ...(report.testBudget === undefined
        ? {}
        : { testBudget: report.testBudget, repeatedTestCalls: report.repeatedTestCalls }),
      ...(report.greenStop === undefined ? {} : { greenStop: report.greenStop }),
      ...(report.autoTypechecks === undefined ? {} : { autoTypechecks: report.autoTypechecks }),
      toolCalls: report.toolCalls,
      rejectedWrites: report.rejectedWrites,
      cachedInputTokens: report.tokens.cachedInput,
      integrityRestored: report.integrity.restored,
    },
  };
}

/**
 * The working-tree normalisation of the round path, bound to the run state of the job
 * (`jsxRenamed`, `jsxRenames`, `importRewrites`, closure hints). A step is present only when its
 * harness key is on. `checkCall` takes the place of the round number in the records: the 1-based
 * index of the check call (run_typecheck or run_tests) before which the harness normalised; the
 * final evaluation counts as one more.
 */
export interface AgentNormalization {
  /** Current path of a file after the harness renames. */
  renamePath(file: string): string;
  renameJsxFiles?(checkCall: number, files: readonly string[]): JsxRenameRecord[];
  normalizeImports?(files: readonly string[]): ImportRewriteRecord[];
  closureHints?(checkCall: number, files: readonly string[]): string[];
}

/** Agent mode (`harness.solverMode=tool-loop`): the model works in the working tree through
 *  tools; afterwards the harness evaluation runs with the check steps of the round path. */
export async function runAgentSolver(context: {
  job: { task: MigrationTaskManifest; cell: MigrationPlanCell };
  workspace: string;
  llm: Llm;
  logger: Logger;
  initialPrompt: string;
  labelPrefix: string;
  checks: SolutionChecks;
  normalization: AgentNormalization;
  /** Helper files of the run; the agent adds the ones it creates. */
  helperFiles: Set<string>;
  testExecutions: Array<Record<string, unknown>>;
  live: AgentLiveState;
}): Promise<AgentSolverOutcome> {
  const { job, workspace, logger, live, checks, normalization, helperFiles } = context;
  const task = job.task;
  const { budgetN, budgetM, maxOutputChars } = live;
  const protectedPaths = [
    ...new Set([
      ...task.qualification.protectedFiles.map((file) => file.path),
      ...task.tests.files,
    ]),
  ];
  // State of the protected files after the qualification check; basis of the restore.
  const protectedSnapshot = new Map(
    task.qualification.protectedFiles.map((file) => {
      const absolute = resolveWithin(workspace, file.path, "geschützte Datei");
      return [file.path, fs.readFileSync(absolute)] as const;
    }),
  );
  const allowedFiles = (): string[] => task.allowedFiles.map(normalization.renamePath);
  const writeRejection = (file: string): string | null => {
    const renamed = normalization.renamePath(file);
    if (renamed !== file) {
      return `${file} wurde vom Harness nach ${renamed} umbenannt; verwende ${renamed}`;
    }
    const allowed = allowedFiles();
    if (allowed.includes(file)) return null;
    if (task.response.allowAdditionalStyleFiles && STYLE_FILE.test(file)) return null;
    if (task.response.helperFiles === "on" && acceptableHelperFile(workspace, file, helperFiles)) {
      helperFiles.add(file);
      return null;
    }
    return `${file} ist keine erlaubte Zieldatei (erlaubt: ${allowed.join(", ")})`;
  };
  const appliedOf = (files: readonly string[]): AppliedResponse => ({
    receivedFiles: [...files].sort(),
    unexpectedFiles: [],
    mode: "tool-loop",
    ...(helperFiles.size ? { helperFiles: [...helperFiles].sort() } : {}),
  });
  // As the round path counts its generated files: allowed target files, helper files and every
  // other file the agent has written (style files).
  const solutionFiles = (): string[] => [
    ...allowedFiles(),
    ...helperFiles,
    ...dispatcher.stats.writtenFiles,
  ];
  const agentTestRuns = live.testRuns;
  let toolRound = 0;
  let checkCalls = 0;
  /** Normalises the files the agent has written, with the functions and in the order of the
   *  round path, and returns the notes for the model. */
  const normalize = (checkCall: number): string[] => {
    const notes: string[] = [];
    const written = dispatcher.stats.writtenFiles;
    const renames = normalization.renameJsxFiles?.(checkCall, written) ?? [];
    if (renames.length) {
      for (const rename of renames) {
        if (helperFiles.delete(rename.from)) helperFiles.add(rename.to);
      }
      // In place: the tool statistics are shared with the live state of the run.
      written.splice(0, written.length, ...new Set(written.map(normalization.renamePath)));
      notes.push(
        `Vom Harness umbenannt (JSX in .ts-Datei): ${renames.map((rename) => `${rename.from} -> ${rename.to}`).join(", ")}`,
      );
    }
    const rewrites = normalization.normalizeImports?.(written) ?? [];
    if (rewrites.length) {
      notes.push(
        `Importpfade vom Harness normalisiert in: ${[...new Set(rewrites.map((rewrite) => rewrite.file))].sort().join(", ")}`,
      );
    }
    const hints = normalization.closureHints?.(checkCall, written) ?? [];
    if (hints.length) notes.push(renderModuleClosureBlock(hints));
    return notes;
  };
  const normalizes =
    normalization.renameJsxFiles !== undefined ||
    normalization.normalizeImports !== undefined ||
    normalization.closureHints !== undefined;
  // As in the round path: a target file that was never written is `missing-output`, not a test
  // finding. The same condition blocks the green stop.
  const missingOutputs = (): string[] =>
    allowedFiles().filter((file) => !dispatcher.stats.writtenFiles.includes(file));
  const dispatcher = new AgentToolDispatcher({
    missingOutputs,
    workspace,
    writeRejection,
    protectedFiles: new Set(protectedPaths),
    maxOutputChars,
    budgetM,
    ...(live.checkRounds ? { checkBudgetN: budgetN } : {}),
    ...(live.finishGuard ? { finishGuard: true } : {}),
    ...(live.withoutFinish ? { withoutFinish: true } : {}),
    ...(live.testBudgetStates ? { testBudgetStates: true } : {}),
    ...(live.missingOutputHintAlways ? { missingOutputHintAlways: true } : {}),
    ...(normalizes ? { beforeCheck: () => ({ notes: normalize((checkCalls += 1)) }) } : {}),
    transformWrite(file, content) {
      const policy = task.response.importRewrite;
      if (!policy || !allowedFiles().includes(file)) return { content, changes: [] };
      const changes: string[] = [];
      return { content: rewriteImports(content, file, policy, changes), changes };
    },
    async runTypecheck() {
      // Tool calls of run_typecheck do not record uncounted diagnostics, otherwise every call
      // would stand as round 0 in the result; the final evaluation is authoritative.
      const result = await checks.runPreScripts({ round: 0, solutionFiles, recordIgnored: false });
      if (result.kind === "infrastructure") {
        throw new AgentToolInfrastructureError(`${result.script}: ${result.message}`);
      }
      return result.kind === "ok"
        ? { ok: true, output: result.output.trim() ? result.output : "" }
        : { ok: false, output: result.output };
    },
    async runTests(filter?: string) {
      toolRound += 1;
      const { run, evaluation } = await checks.runTests({
        applied: appliedOf(dispatcher.stats.writtenFiles),
        ...(filter === undefined ? {} : { testNamePattern: escapeTestNamePattern(filter) }),
        infrastructureDump: "Testlauf (Agent): Ausführungsumgebung abgestürzt",
      });
      agentTestRuns.push({
        call: toolRound,
        ...(filter === undefined ? {} : { filter }),
        ok: run.ok,
        numTests: run.numTests,
        numPassed: run.numPassed,
        numFailed: run.numFailed,
        execError: run.execError,
        ...(task.response.testRunTimeoutMs === undefined
          ? {}
          : { timeoutMs: task.response.testRunTimeoutMs }),
        ...(run.stallMs === undefined ? {} : { stallMs: run.stallMs }),
        ...(run.maxHeartbeatGapMs === undefined
          ? {}
          : { maxHeartbeatGapMs: run.maxHeartbeatGapMs }),
        ...(run.stall === undefined ? {} : { stall: run.stall }),
      });
      if (evaluation.kind === "infrastructure") {
        throw new AgentToolInfrastructureError(evaluation.message);
      }
      if (evaluation.kind === "assertion") {
        return {
          ok: evaluation.pass,
          numPassed: evaluation.numPassed,
          numFailed: evaluation.numFailed,
          output: evaluation.failures.join("\n\n"),
        };
      }
      return {
        ok: false,
        numPassed: 0,
        numFailed: 0,
        output:
          evaluation.kind === "static" ? `${evaluation.errorKind}\n${evaluation.message}` : "",
      };
    },
  });

  live.stats = dispatcher.stats;
  const loop = await runToolLoop({
    llm: context.llm,
    system: task.prompt.system,
    initial: context.initialPrompt,
    dispatcher,
    budgetN,
    ...(live.checkRounds ? { checkRounds: live.checkRounds } : {}),
    maxOutputChars,
    labelPrefix: context.labelPrefix,
    // Stable per task and cell: repetitions with an identical prefix share the cache.
    promptCacheKey: sha256(`${task.taskId}:${job.cell.id}`).slice(0, 32),
    progress: live.progress,
  });
  logger.log(
    `Agent mode: ${loop.endReason} after ${loop.turns} turn(s), ${live.checkRounds ? `${dispatcher.stats.usedChecks ?? 0} check round(s), ` : ""}${dispatcher.stats.usedM} test run(s), ${dispatcher.stats.rejectedWrites} rejected write(s)`,
  );

  // Integrity before the evaluation: the protected files must match the seal.
  const restored: string[] = [];
  for (const file of task.qualification.protectedFiles) {
    const absolute = resolveWithin(workspace, file.path, "geschützte Datei");
    const observed = fs.existsSync(absolute)
      ? file.normalization === "text"
        ? sha256(fs.readFileSync(absolute, "utf8"))
        : hashFile(absolute)
      : "<fehlt>";
    if (observed === file.sha256) continue;
    if (fs.existsSync(absolute)) fs.chmodSync(absolute, 0o644);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, protectedSnapshot.get(file.path)!);
    fs.chmodSync(absolute, 0o444);
    restored.push(file.path);
  }
  live.restored = restored;
  if (restored.length) {
    logger.log(`Integrity: ${restored.length} protected file(s) restored`);
  }

  let finalEvaluation: RoundEvaluation | null = null;
  const missing = missingOutputs();
  if (!loop.terminalKind && missing.length) {
    finalEvaluation = {
      kind: "static",
      errorKind: "missing-output",
      message: `Modellantwort lässt erwartete Dateien aus: ${missing.join(", ")}`,
      details: { unexpectedFiles: [] },
    };
  } else if (!loop.terminalKind) {
    // The agent may have written after its last check; the evaluated state is normalised too.
    if (normalizes) normalize(checkCalls + 1);
    const finalRound = Math.max(loop.turns, 1);
    const applied = appliedOf(dispatcher.stats.writtenFiles);
    const preScripts = await checks.runPreScripts({ round: finalRound, solutionFiles });
    if (preScripts.kind !== "ok") {
      finalEvaluation = preScriptFailureEvaluation(preScripts, applied);
    } else {
      const tests = await checks.runTests({ applied });
      context.testExecutions.push({ round: finalRound, ...tests.execution });
      finalEvaluation = tests.evaluation;
    }
  }
  const engine = toolLoopEngineResult(loop, { budgetN, budgetM, finalEvaluation });
  return {
    engine,
    writtenFiles: [...dispatcher.stats.writtenFiles].sort(),
    helperFiles: [...helperFiles].sort(),
    transcript: agentTranscriptJson(live),
    report: agentReport(live, context.llm.usage, {
      endReason: loop.endReason,
      error: loop.error,
    }),
  };
}
