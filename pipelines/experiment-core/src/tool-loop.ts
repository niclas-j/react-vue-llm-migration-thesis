import {
  AgentToolInfrastructureError,
  truncateToolOutput,
  type AgentToolDispatcher,
  type AgentToolStats,
} from "./agent-tools.js";
import {
  LlmProviderTerminalError,
  type Llm,
  type LlmChatMessage,
  type LlmLimitKind,
} from "./llm.js";
import {
  TERMINAL_KINDS,
  type AssertionRoundEvaluation,
  type MigrationEngineResult,
  type MigrationTerminalKind,
  type RoundEvaluation,
} from "./migration-engine.js";

/** `max-turns` nur bei agentCheckBudget=rounds (Turn-Grenze agentMaxTurns); im Modus `turns` endet
 *  die Turn-Grenze wie bisher mit `budget-n`. `green`: auf demselben Lösungsstand Typecheck ok und
 *  ungefilterter Testlauf bestanden (Pendant zum Rundenende bei Erfolg im Einzelschuss).
 *  With agentFinishTool=off the run also ends after a turn that leaves a state that is not green
 *  and no check round (`budget-n`) or no test run (`budget-m`); `finished` does not occur.
 *  With agentTestBudget=states `budget-m` does not occur. */
export type ToolLoopEndReason =
  | "finished"
  | "green"
  | "budget-n"
  | "budget-m"
  | "max-turns"
  | "no-tool-call"
  | "error";

/** Erinnerung nach einem Turn ohne Werkzeugaufruf; ein zweiter Turn in Folge ohne Aufruf beendet
 *  die Schleife. Fester Wortlaut, damit der Verlauf deterministisch bleibt. */
export const TOOL_LOOP_REMINDER =
  "Du hast kein Werkzeug aufgerufen. Arbeite mit den Werkzeugen weiter (Dateien schreiben, " +
  "run_typecheck, run_tests) und rufe finish auf, wenn du fertig bist.";

/** Reminder with agentFinishTool=off. */
export const TOOL_LOOP_REMINDER_WITHOUT_FINISH =
  "Bitte arbeite mit den Werkzeugen weiter (list_files, read_file, grep, write_file, edit_file, " +
  "run_typecheck, run_tests). Der Lauf endet von selbst, sobald Typecheck und alle " +
  "Bewertungstests auf demselben Stand grün sind.";

export interface ToolLoopTranscriptEntry {
  turn: number;
  content: string;
  finishReason: string | null;
  limitKind: LlmLimitKind;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: string;
    output: string;
    /** Harness-Aktion: Typecheck nach grünen Tests, ohne Werkzeugaufruf des Modells. */
    autoTypecheck?: { ok: boolean; output: string };
  }>;
  reminder?: true;
  /** Grün-Stopp: nicht mehr ausgeführte Werkzeugaufrufe dieses Turns. */
  skippedAfterGreen?: number;
}

export interface ToolLoopGreenStop {
  turn: number;
  usedChecks?: number;
  usedM: number;
}

/** Laufender Zustand der Schleife. Der Aufrufer kann ihn vorab anlegen und übergeben, um
 *  Transkript und Zähler auch nach einer Exception mitten im Lauf zu sichern. */
export interface ToolLoopProgress {
  turns: number;
  noToolCallTurns: number;
  capTurns: number;
  /** Der erste Turn lief in einen Ausgabedeckel (Pendant zu capsInitial im Einzelschuss). */
  firstTurnCapped: boolean;
  /** Provider-gemeldete Kosten (`usage.cost`), soweit vorhanden; null, wenn kein Turn sie meldet. */
  costUsd: number | null;
  summary: string | null;
  /** Nur bei endReason=green. */
  greenStop?: ToolLoopGreenStop;
  transcript: ToolLoopTranscriptEntry[];
}

export function createToolLoopProgress(): ToolLoopProgress {
  return {
    turns: 0,
    noToolCallTurns: 0,
    capTurns: 0,
    firstTurnCapped: false,
    costUsd: null,
    summary: null,
    transcript: [],
  };
}

export interface ToolLoopResult extends Omit<ToolLoopProgress, "transcript"> {
  endReason: ToolLoopEndReason;
  /** Nur bei endReason=error. */
  terminalKind: MigrationTerminalKind | null;
  error: string | null;
  stats: AgentToolStats;
  transcript: ToolLoopTranscriptEntry[];
}

/** Platzhalter für einen Assistenten-Turn ohne Text und ohne Werkzeugaufruf (leere oder am
 *  Ausgabedeckel abgeschnittene Antwort): `content: null` ohne `tool_calls` lehnen Provider mit
 *  HTTP 400 ab. */
export const TOOL_LOOP_EMPTY_ASSISTANT = "(keine Antwort)";

export async function runToolLoop(options: {
  llm: Llm;
  system: string;
  initial: string;
  dispatcher: AgentToolDispatcher;
  budgetN: number;
  /** Nur bei agentCheckBudget=rounds: budgetN zählt dann Prüfrunden (der Dispatcher braucht
   *  dafür `checkBudgetN = budgetN` und sperrt nach der letzten die Schreibvorgänge), die Turns
   *  begrenzt `maxTurns`. */
  checkRounds?: { maxTurns: number };
  maxOutputChars: number;
  labelPrefix?: string;
  promptCacheKey?: string;
  progress?: ToolLoopProgress;
}): Promise<ToolLoopResult> {
  const { llm, dispatcher } = options;
  if (!llm.chat) throw new Error("Llm-Instanz ohne Tool-Calling (chat) im Agentenmodus");
  const progress = options.progress ?? createToolLoopProgress();
  // Nur anhängen, nie nachträglich ändern: das stabile Präfix trägt das Prompt-Caching.
  const messages: LlmChatMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.initial },
  ];
  let noToolCallStreak = 0;
  const end = (
    endReason: ToolLoopEndReason,
    extra: Partial<Pick<ToolLoopResult, "terminalKind" | "error">> = {},
  ): ToolLoopResult => ({
    ...progress,
    endReason,
    terminalKind: extra.terminalKind ?? null,
    error: extra.error ?? null,
    stats: dispatcher.stats,
  });

  const turnLimit = options.checkRounds?.maxTurns ?? options.budgetN;
  while (progress.turns < turnLimit) {
    progress.turns += 1;
    const turnNumber = progress.turns;
    let turn;
    try {
      turn = await llm.chat(
        messages,
        dispatcher.toolDefinitions,
        `${options.labelPrefix ?? "agent"}#${turnNumber}`,
        options.promptCacheKey === undefined ? {} : { promptCacheKey: options.promptCacheKey },
      );
    } catch (error) {
      if (!(error instanceof LlmProviderTerminalError)) throw error;
      return end("error", { terminalKind: "provider-terminal", error: error.message });
    }
    const cost = (turn.usage as { cost?: unknown } | null)?.cost;
    if (typeof cost === "number" && Number.isFinite(cost)) {
      progress.costUsd = (progress.costUsd ?? 0) + cost;
    }
    if (turn.limitKind) {
      progress.capTurns += 1;
      if (turnNumber === 1) progress.firstTurnCapped = true;
    }
    const toolCalls = turn.toolCalls.map((call, index) =>
      call.id ? call : { ...call, id: `call_${turnNumber}_${index}` },
    );
    messages.push({
      role: "assistant",
      content:
        turn.content !== "" ? turn.content : toolCalls.length ? null : TOOL_LOOP_EMPTY_ASSISTANT,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    });
    const entry: ToolLoopTranscriptEntry = {
      turn: turnNumber,
      content: truncateToolOutput(turn.content, options.maxOutputChars),
      finishReason: turn.finishReason,
      limitKind: turn.limitKind,
      toolCalls: [],
    };
    progress.transcript.push(entry);
    if (!toolCalls.length) {
      progress.noToolCallTurns += 1;
      noToolCallStreak += 1;
      if (noToolCallStreak >= 2) return end("no-tool-call");
      messages.push({
        role: "user",
        content: dispatcher.withoutFinish ? TOOL_LOOP_REMINDER_WITHOUT_FINISH : TOOL_LOOP_REMINDER,
      });
      entry.reminder = true;
      continue;
    }
    noToolCallStreak = 0;
    let finished = false;
    for (const [index, call] of toolCalls.entries()) {
      let outcome;
      try {
        outcome = await dispatcher.dispatch(call);
      } catch (error) {
        if (!(error instanceof AgentToolInfrastructureError)) throw error;
        return end("error", { terminalKind: "infrastructure-error", error: error.message });
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
      entry.toolCalls.push({
        id: call.id,
        name: call.function.name,
        arguments: truncateToolOutput(call.function.arguments, options.maxOutputChars),
        output: outcome.content,
        ...(outcome.autoTypecheck ? { autoTypecheck: outcome.autoTypecheck } : {}),
      });
      if (outcome.green) {
        const skipped = toolCalls.length - index - 1;
        if (skipped) entry.skippedAfterGreen = skipped;
        const { usedChecks, usedM } = dispatcher.stats;
        progress.greenStop = {
          turn: turnNumber,
          ...(usedChecks === undefined ? {} : { usedChecks }),
          usedM,
        };
        return end("green");
      }
      if (outcome.finished) {
        finished = true;
        progress.summary = outcome.summary ?? progress.summary;
      }
    }
    if (finished) return end("finished");
    if (dispatcher.withoutFinish) {
      if (dispatcher.checksExhausted) return end("budget-n");
      if (dispatcher.testsExhausted) return end("budget-m");
    }
  }
  return end(options.checkRounds ? "max-turns" : "budget-n");
}

/** Bildet Schleife und Abschlussbewertung auf das Ergebnisformat des Einzelschuss-Motors ab: eine
 *  Runde für die Abschlussbewertung, n = Turns, m = Testläufe des Agenten. Fehlt die Bewertung
 *  (terminaler Abbruch), bleibt der Lauf wie im Einzelschuss-Modus nicht auswertbar. */
export function toolLoopEngineResult(
  loop: ToolLoopResult,
  options: {
    budgetN: number;
    budgetM: number;
    finalEvaluation: RoundEvaluation | null;
  },
): MigrationEngineResult {
  // Bei agentCheckBudget=rounds zählt N die Prüfrunden (usedChecks gesetzt), sonst die Turns.
  const usedChecks = loop.stats.usedChecks;
  const budget =
    usedChecks === undefined
      ? {
          usedN: loop.turns,
          usedM: loop.stats.usedM,
          // Ein finish im letzten erlaubten Turn ist ein regulärer Abschluss, kein ausgeschöpftes N.
          nSaturated:
            loop.turns >= options.budgetN &&
            loop.endReason !== "finished" &&
            loop.endReason !== "green",
          mSaturated: loop.stats.usedM >= options.budgetM,
        }
      : {
          usedN: usedChecks,
          usedM: loop.stats.usedM,
          nSaturated: usedChecks >= options.budgetN,
          mSaturated: loop.stats.usedM >= options.budgetM,
        };
  const degeneration = {
    capsTotal: loop.capTurns,
    capsInitial: loop.firstTurnCapped ? 1 : 0,
    capsFolge: loop.capTurns - (loop.firstTurnCapped ? 1 : 0),
    abort: false,
  };
  const round = Math.max(loop.turns, 1);
  const endNote = `Agentenmodus beendet: ${loop.endReason}`;
  // Automatic end on a used-up budget (agentFinishTool=off): the note of the round-based solver.
  // `budget-n` in the mode `turns` is the turn limit and keeps the agent note.
  const exhausted =
    loop.endReason === "budget-m"
      ? "m"
      : loop.endReason === "budget-n" && usedChecks !== undefined
        ? "n"
        : null;
  const evaluation = options.finalEvaluation;
  const terminalKind: MigrationTerminalKind | null =
    loop.terminalKind ?? (evaluation?.kind === "infrastructure" ? "infrastructure-error" : null);
  if (terminalKind || !evaluation || evaluation.kind === "infrastructure") {
    const kind = terminalKind ?? "infrastructure-error";
    const message =
      loop.error ??
      (evaluation?.kind === "infrastructure" ? evaluation.message : "Abschlussbewertung fehlt");
    return {
      budget,
      rounds: [
        {
          round,
          klasse: "statisch",
          errorKind: kind,
          ...(evaluation?.details ? { details: evaluation.details } : {}),
        },
      ],
      degeneration,
      degenerationRerolls: [],
      outcome: { assertionPhaseReached: false, pass: false, note: TERMINAL_KINDS[kind].note },
      terminalKind: kind,
      failureReason: kind,
      lastError: message,
      stagePass: false,
    };
  }
  if (evaluation.kind === "static" || evaluation.kind === "stage-pass") {
    const errorKind = evaluation.kind === "static" ? evaluation.errorKind : "stage-pass";
    return {
      budget,
      rounds: [{ round, klasse: "statisch", errorKind, details: evaluation.details }],
      degeneration,
      degenerationRerolls: [],
      outcome: {
        assertionPhaseReached: false,
        pass: false,
        note: exhausted
          ? `Budget ${exhausted} vor Assertion-Phase erschöpft`
          : `${endNote}; Abschlussbewertung statisch gescheitert (${errorKind})`,
      },
      terminalKind: null,
      failureReason: errorKind,
      lastError: evaluation.kind === "static" ? evaluation.message : null,
      stagePass: false,
    };
  }
  const assertion: AssertionRoundEvaluation = evaluation;
  return {
    budget,
    rounds: [{ round, klasse: "assertion", pass: assertion.pass, details: assertion.details }],
    degeneration,
    degenerationRerolls: [],
    outcome: {
      assertionPhaseReached: true,
      pass: assertion.pass,
      numTests: assertion.numTests,
      numPassed: assertion.numPassed,
      numFailed: assertion.numFailed,
      assertionFailures: assertion.failures.slice(0, 10),
      ...(assertion.pass
        ? {}
        : {
            note: exhausted
              ? `Budget ${exhausted} nach Assertion-Fail erschöpft`
              : `${endNote}; Abschlussbewertung mit Assertion-Fail`,
          }),
    },
    terminalKind: null,
    failureReason: assertion.pass ? null : "assertion-fail",
    lastError: assertion.pass ? null : assertion.failures.join("\n\n").slice(0, 4000),
    stagePass: false,
  };
}
