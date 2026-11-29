import {
  canContinue,
  initBudgets,
  mSaturated,
  nSaturated,
  spendCall,
  spendTest,
  type RoundClass,
} from "./budget.js";
import {
  LlmProviderTerminalError,
  type Llm,
  type LlmChatMessage,
  type LlmLimitKind,
} from "./llm.js";
import { DEFAULT_DEGENERATION_REROLL, type DegenerationReroll } from "./migration-strategy.js";
import type { RunResumeDisposition } from "./run-lifecycle.js";

/** Ein degeneriertes Modell (Endlosschleife bis maxOutputTokens) würde sonst das komplette
 *  n-Budget in Vollast-Calls verbrennen; zwei Längenabbrüche pro Task insgesamt gelten deshalb als
 *  Degeneration und beenden den Lauf analog zur Stagnation. Gezählt wird total statt konsekutiv,
 *  weil auch unterbrochene Folgen (Cap, kurze Zwischenrunde, Cap) je Cap ~20 min Vollast-Call
 *  verbrennen — der Reset auf 0 machte den Guard in genau diesem Muster wirkungslos. */
const DEGENERATION_LIMIT = 2;

/** Nach einem Längenabbruch bekommt das Modell die ursprüngliche Aufgabe erneut, nicht die
 *  Truncation-Meldung als zu behebenden Fehler: sonst versucht es, unsere Harness-Notiz als
 *  Runtime-Error zu reparieren, und dreht sich weiter im Denk-Loop. */
export const TRUNCATION_RETRY_NOTE =
  "\n\nHinweis: Deine vorige Antwort hat das Ausgabelimit überschritten und wurde vollständig " +
  "verworfen. Es gibt keinen neuen Fehler zu beheben. Bearbeite die obige Aufgabe erneut; halte " +
  "deine Überlegungen kurz und antworte direkt und kompakt.";

export interface StaticRoundEvaluation {
  kind: "static";
  errorKind: string;
  message: string;
  /** Gleicher Key in zwei unmittelbar aufeinanderfolgenden Runden beendet wiederholte, nicht
   *  produktive Reparaturmodi kontrolliert, ohne andere statische Fehler pauschal zu begrenzen.
   *  Jede Runde ohne diesen Key setzt die Folge zurück. */
  stagnationKey?: string;
  /** Die Assertion-Phase wurde bereits erfolgreich erreicht, bevor ein nachgelagerter statischer
   *  Gate (z. B. Build/Typecheck) scheiterte. Dieser Testlauf verbraucht deshalb m. */
  testBudgetConsumed?: boolean;
  /** Signatur einer statischen Diagnoseliste, die ausschließlich Dateien betrifft, die das Modell
   *  nicht ausgeben darf. Zwei identische Signaturen in Folge belegen, dass die Reparaturschleife
   *  steht: das Modell hat einen Versuch gemacht und das Feedback ist byteweise dasselbe geblieben.
   *  Nur gesetzt, solange der Mechanismus eingeschaltet ist. */
  stallKey?: string;
  /** Result of an actual check, reduced to what identifies it across rounds. Absent on
   *  evaluations without a check (output-contract errors); those neither extend nor reset the
   *  streak that triggers the advisor. */
  repeatKey?: string;
  details?: Record<string, unknown>;
}

export interface AssertionRoundEvaluation {
  kind: "assertion";
  pass: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  failures: string[];
  /** Workspace-relative Pfade der Testdateien mit Fehlschlägen; Grundlage für testVisibility. */
  failedTestFiles?: string[];
  /** As in `StaticRoundEvaluation`: the failing tests, independent of messages and values. */
  repeatKey?: string;
  details?: Record<string, unknown>;
}

/** Staged migration only: a non-final stage is statically clean and the engine returns to the
 *  stage driver. Spends n like every round but no m, since no test run took place. */
export interface StagePassRoundEvaluation {
  kind: "stage-pass";
  details?: Record<string, unknown>;
}

/** Die Ausführungsumgebung ist abgestürzt (z. B. Node-Toolchain unter Ressourcendruck), nicht das
 *  Modell gescheitert. Der Lauf endet sofort: eine Reparaturrunde würde Budget für einen Fehler
 *  verbrennen, der nicht im generierten Code liegt. */
export interface InfrastructureRoundEvaluation {
  kind: "infrastructure";
  message: string;
  details?: Record<string, unknown>;
}

export type MigrationTerminalKind =
  | "provider-terminal"
  | "infrastructure-error"
  | "replay-mismatch";

/**
 * Terminale Lagen, in denen der Lauf ohne Verschulden des Modells endet. Der Schlüssel ist
 * zugleich `failureReason`; `keepAssertionContext` unterscheidet, ob bereits gemessene
 * Assertion-Zahlen im Outcome erhalten bleiben — ein Providerabbruch trägt keine.
 */
export const TERMINAL_KINDS: Record<
  MigrationTerminalKind,
  { resume: RunResumeDisposition; note: string; keepAssertionContext: boolean }
> = {
  "provider-terminal": {
    resume: "complete",
    note: "Nicht auswertbares Provider-Ergebnis",
    keepAssertionContext: false,
  },
  "infrastructure-error": {
    resume: "retryable",
    note: "Ausführungsumgebung abgestürzt, Lauf nicht auswertbar",
    keepAssertionContext: true,
  },
  // Deterministic for a given recording and harness state, so a retry would end the same way.
  "replay-mismatch": {
    resume: "complete",
    note: "Replayed rounds diverged from the recorded run, run not evaluable",
    keepAssertionContext: false,
  },
};

/**
 * Continuation by replay (`execution.replay`): the first `rounds` rounds are answered from the
 * recording of a run that ended at its call budget. The harness evaluates them as usual; the hook
 * keeps the conversation identical to the recorded one and ends the run as soon as it diverges.
 */
export interface ConversationReplay {
  /** Number of recorded rounds. */
  rounds: number;
  /** The recorded run ended after its last round (rescoring replay): ending there is no
   *  divergence. */
  endsWithRecording?: boolean;
  /** Difference between the opening messages (system, initial prompt) and the recording. */
  openingMismatch(messages: readonly LlmChatMessage[]): string | null;
  /** Difference between the class of a replayed round and the recorded class. */
  roundMismatch(event: MigrationEngineRound): string | null;
  /** The loop ended in a replayed round although the recorded run went on. */
  endedEarly(round: number): string;
  /** Message that enters the conversation after `round`: the recorded feedback while it exists,
   *  so the model later reads exactly the recorded conversation. */
  feedback(round: number, regenerated: string): string;
}

export type RoundEvaluation =
  | StaticRoundEvaluation
  | AssertionRoundEvaluation
  | StagePassRoundEvaluation
  | InfrastructureRoundEvaluation;

/** `repair`, sobald die Anfrage der Runde aus `buildRetryPrompt` stammt; eine nach Längenabbruch
 *  wiederholte Erstanfrage bleibt `initial`. */
export type MigrationRoundPhase = "initial" | "repair";

/** The check reported the same result `streak` times in a row; the adapter asks the advisor model. */
export interface AdvisorRequest {
  round: number;
  streak: number;
  evaluation: StaticRoundEvaluation | AssertionRoundEvaluation;
  /** The worker's last answers from the conversation, oldest first, at most `trigger` of them. */
  attempts: string[];
}

export interface MigrationRoundAdapter {
  systemPrompt: string;
  /** Systemprompt der Reparaturrunden; fehlt er, gilt `systemPrompt` durchgehend. */
  retrySystemPrompt?: string;
  initialPrompt: string;
  evaluateResponse(
    output: string,
    round: number,
    phase: MigrationRoundPhase,
  ): Promise<RoundEvaluation> | RoundEvaluation;
  buildRetryPrompt(evaluation: StaticRoundEvaluation | AssertionRoundEvaluation): string;
  /** Only with `options.advisor`: the block that is prepended to the feedback of this round, or
   *  `null` when the advisor call yielded nothing. Called before `buildRetryPrompt`. */
  advise?(request: AdvisorRequest): Promise<string | null>;
  onRound?(event: MigrationEngineRound): void;
  onDegenerationReroll?(event: DegenerationRerollEvent): void;
}

/** Protokoll eines verworfenen degenerierten Calls, dessen Anfrage unverändert wiederholt wurde. */
export interface DegenerationRerollEvent {
  round: number;
  limitKind: "max-output-tokens";
  /** Staged migration only: 1-based stage in which the reroll occurred. */
  stage?: number;
}

export interface MigrationEngineRound {
  round: number;
  klasse: RoundClass;
  errorKind?: string;
  providerError?: string;
  pass?: boolean;
  /** Nur auf Längenabbruch-Runden: "initial" = erster Cap des Tasks, "folge" = weiterer Cap. */
  capKind?: "initial" | "folge";
  details?: Record<string, unknown>;
  /** Staged migration only: 1-based stage of the round. */
  stage?: number;
  /** Staged migration only: the round left its stage statically clean and the run moved on. */
  stageAdvance?: true;
}

/** Position of an engine run inside a staged migration. Round numbers and the degeneration guard
 *  count run-wide, so each stage continues where the previous one stopped. */
export interface MigrationEngineStage {
  /** 1-based. */
  index: number;
  /** Rounds of the earlier stages. */
  roundOffset: number;
  /** Length cut-offs of the earlier stages. */
  priorCaps: { total: number; maxOutputTokens: number };
}

/** Grund und Runde eines vorzeitigen, nicht terminalen Abbruchs der Reparaturschleife. Der Lauf
 *  behält seine reguläre Pass/Fail-Semantik; nur die restlichen Runden entfallen. */
export interface EarlyTermination {
  reason: "testfile-stall";
  round: number;
}

export interface MigrationEngineResult {
  budget: {
    usedN: number;
    usedM: number;
    nSaturated: boolean;
    mSaturated: boolean;
  };
  rounds: MigrationEngineRound[];
  degeneration: {
    capsTotal: number;
    capsInitial: number;
    capsFolge: number;
    abort: boolean;
  };
  /** Leer, solange harness.degenerationReroll=off gilt. */
  degenerationRerolls: DegenerationRerollEvent[];
  outcome: {
    assertionPhaseReached: boolean;
    pass: boolean;
    numTests?: number;
    numPassed?: number;
    numFailed?: number;
    assertionFailures?: string[];
    note?: string;
  };
  terminalKind: MigrationTerminalKind | null;
  /** Fehlt, solange die Schleife regulär endet. */
  earlyTermination?: EarlyTermination;
  /** Nur im Gesprächsmodus: der Nachrichtenverlauf zum Laufende (letzte Nachricht ist die zuletzt
   *  gesendete Anfrage oder die letzte Modellantwort). */
  conversation?: { messages: LlmChatMessage[] };
  failureReason: string | null;
  lastError: string | null;
  /** The run ended at a statically clean non-final stage of the staged migration. */
  stagePass: boolean;
}

export async function runMigrationEngine(options: {
  llm: Llm;
  adapter: MigrationRoundAdapter;
  budgetN: number;
  budgetM: number;
  labelPrefix?: string;
  degenerationReroll?: DegenerationReroll;
  /** Gesprächsmodus (`repairContext=conversation`): eine anhängende Nachrichtenliste über alle
   *  Runden statt zustandsloser Calls. System bleibt der Initial-Systemprompt; `buildRetryPrompt`
   *  liefert die Rückmeldung als neue Nutzernachricht. Budget-, Reroll-, Cap- und Abbruchlogik sind
   *  dieselben wie im zustandslosen Modus. */
  conversation?: { promptCacheKey?: string; replay?: ConversationReplay };
  stage?: MigrationEngineStage;
  /** `harness.advisorModel`: after `trigger` consecutive checks with the same `repeatKey` the
   *  adapter is asked once per run for advice. The call spends n, no m, and is no round. */
  advisor?: { trigger: number };
}): Promise<MigrationEngineResult> {
  const { llm, adapter, budgetN, budgetM } = options;
  let budget = initBudgets(budgetN, budgetM);
  let prompt = adapter.initialPrompt;
  /** Prompt des letzten NICHT abgeschnittenen Calls — Basis jedes Cap-Retries. */
  let lastRealPrompt = prompt;
  let phase: MigrationRoundPhase = "initial";
  const stage = options.stage;
  let round = stage?.roundOffset ?? 0;
  let assertionPhaseReached = false;
  let lastAssertion: AssertionRoundEvaluation | null = null;
  let lastError: string | null = null;
  let failureReason: string | null = null;
  let terminalKind: MigrationEngineResult["terminalKind"] = null;
  let stagnationErrorKind: string | null = null;
  let degenerationRounds = stage?.priorCaps.maxOutputTokens ?? 0;
  let capsTotal = stage?.priorCaps.total ?? 0;
  let degenerationAbort = false;
  let lastStagnationKey: string | null = null;
  let lastStallKey: string | null = null;
  let earlyTermination: EarlyTermination | null = null;
  let stagePass = false;
  const rounds: MigrationEngineRound[] = [];
  const degenerationRerolls: DegenerationRerollEvent[] = [];
  const rerollOnce = (options.degenerationReroll ?? DEFAULT_DEGENERATION_REROLL) === "once";
  /** Verlauf des Gesprächsmodus. Angehängt werden nur angenommene Modellantworten und Rückmeldungen;
   *  die offene letzte Nutzernachricht ersetzt allein der Cap-Retry (die verworfene Antwort geht nie
   *  in den Verlauf), sodass der Präfix bis zur letzten Antwort unverändert bleibt. */
  const conversation: LlmChatMessage[] | null = options.conversation
    ? [
        { role: "system", content: adapter.systemPrompt },
        { role: "user", content: prompt },
      ]
    : null;
  if (conversation && !llm.converse) {
    throw new Error("Llm-Instanz ohne Gesprächsmodus (converse) bei repairContext=conversation");
  }

  const addRound = (round: MigrationEngineRound): void => {
    const event = stage ? { ...round, stage: stage.index } : round;
    rounds.push(event);
    adapter.onRound?.(event);
  };
  /** Protokolliert die terminale Runde und liefert die Klasse zur Zuweisung; der Aufrufer bricht
   *  danach die Rundenschleife ab. */
  const endTerminal = (
    kind: MigrationTerminalKind,
    message: string,
    event: Omit<MigrationEngineRound, "round" | "klasse">,
  ): MigrationTerminalKind => {
    lastError = message;
    failureReason = kind;
    addRound({ round, klasse: "statisch", ...event });
    return kind;
  };
  const replay = options.conversation?.replay ?? null;
  const endReplayMismatch = (message: string): void => {
    terminalKind = "replay-mismatch";
    failureReason = "replay-mismatch";
    lastError = message;
  };
  /** Feedback of a round; while replaying, the recorded message replaces the regenerated one. */
  const retryPrompt = (evaluation: StaticRoundEvaluation | AssertionRoundEvaluation): string => {
    const regenerated = adapter.buildRetryPrompt(evaluation);
    return replay ? replay.feedback(round, regenerated) : regenerated;
  };
  const advisor = options.advisor ?? null;
  if (advisor && (!conversation || !adapter.advise || replay || stage)) {
    throw new Error(
      "advisor requires the conversation mode with an advising adapter, without replay and stages",
    );
  }
  let repeatKey: string | null = null;
  let repeatStreak = 0;
  let advised = false;
  /** Hand-over block for the feedback of this round; empty unless the advisor is due. */
  const adviceFor = async (
    evaluation: StaticRoundEvaluation | AssertionRoundEvaluation,
  ): Promise<string> => {
    if (!advisor || evaluation.repeatKey === undefined) return "";
    repeatStreak = evaluation.repeatKey === repeatKey ? repeatStreak + 1 : 1;
    repeatKey = evaluation.repeatKey;
    // One call for the advisor and at least one for the worker to act on the advice.
    if (advised || repeatStreak < advisor.trigger || budget.n < 2 || budget.m < 1) return "";
    advised = true;
    budget = spendCall(budget);
    const advice = await adapter.advise!({
      round,
      streak: repeatStreak,
      evaluation,
      attempts: conversation!
        .filter((message) => message.role === "assistant")
        .slice(-advisor.trigger)
        .map((message) => String(message.content)),
    });
    return advice ?? "";
  };
  const openingMismatch = replay && conversation ? replay.openingMismatch(conversation) : null;
  if (openingMismatch !== null) endReplayMismatch(openingMismatch);

  roundLoop: while (terminalKind === null && canContinue(budget)) {
    round += 1;
    budget = spendCall(budget);
    let output: string;
    let limitKind: LlmLimitKind;
    // Ein Reroll wiederholt dieselbe Anfrage unverändert und verbraucht kein n; höchstens einer
    // je Runde, danach greift die reguläre Cap-Behandlung.
    for (let reroll = 0; ; reroll += 1) {
      const label = `${options.labelPrefix ?? "migration"}#${round}${reroll === 0 ? "" : "-reroll"}`;
      try {
        output = conversation
          ? await llm.converse!([...conversation], label, {
              ...(options.conversation?.promptCacheKey === undefined
                ? {}
                : { promptCacheKey: options.conversation.promptCacheKey }),
            })
          : await llm(
              phase === "repair" && adapter.retrySystemPrompt !== undefined
                ? adapter.retrySystemPrompt
                : adapter.systemPrompt,
              prompt,
              label,
            );
      } catch (error) {
        if (!(error instanceof LlmProviderTerminalError)) throw error;
        terminalKind = endTerminal("provider-terminal", error.message, {
          providerError: error.finishReason,
          details: { message: error.message },
        });
        break roundLoop;
      }
      limitKind = llm.callLog.at(-1)?.limitKind ?? null;
      if (limitKind !== "max-output-tokens" || !rerollOnce || reroll > 0) break;
      const event: DegenerationRerollEvent = {
        round,
        limitKind,
        ...(stage ? { stage: stage.index } : {}),
      };
      degenerationRerolls.push(event);
      adapter.onDegenerationReroll?.(event);
    }

    if (limitKind) {
      const capKind = capsTotal > 0 ? "folge" : "initial";
      capsTotal += 1;
      if (limitKind === "max-output-tokens") degenerationRounds += 1;
      lastError =
        limitKind === "max-output-tokens"
          ? `Antwort wegen maxOutputTokens=${llm.options.maxOutputTokens} abgeschnitten.`
          : "Antwort wegen Kontextfenster oder providerseitiger Längengrenze abgeschnitten.";
      failureReason = limitKind;
      addRound({ round, klasse: "statisch", errorKind: limitKind, capKind });
      if (degenerationRounds >= DEGENERATION_LIMIT) {
        degenerationAbort = true;
        failureReason = "degeneration";
        lastError = `Degenerationsabbruch nach ${DEGENERATION_LIMIT}× max-output-tokens insgesamt`;
        break;
      }
      lastStagnationKey = null;
      lastStallKey = null;
      prompt = lastRealPrompt + TRUNCATION_RETRY_NOTE;
      conversation?.splice(-1, 1, { role: "user", content: prompt });
      continue;
    }

    conversation?.push({ role: "assistant", content: output });
    const evaluation = await adapter.evaluateResponse(output, round, phase);
    if (evaluation.kind === "infrastructure") {
      terminalKind = endTerminal("infrastructure-error", evaluation.message, {
        errorKind: "infrastructure-error",
        details: evaluation.details,
      });
      break;
    }
    if (evaluation.kind === "stage-pass") {
      lastError = null;
      failureReason = null;
      lastStagnationKey = null;
      lastStallKey = null;
      stagePass = true;
      addRound({ round, klasse: "statisch", details: evaluation.details, stageAdvance: true });
      break;
    }
    if (evaluation.kind === "static") {
      if (evaluation.testBudgetConsumed) {
        budget = spendTest(budget);
        assertionPhaseReached = true;
      }
      lastError = evaluation.message;
      failureReason = evaluation.errorKind;
      addRound({
        round,
        klasse: "statisch",
        errorKind: evaluation.errorKind,
        details: evaluation.details,
      });
      const mismatch = replay?.roundMismatch(rounds.at(-1)!) ?? null;
      if (mismatch !== null) {
        endReplayMismatch(mismatch);
        break;
      }
      if (evaluation.stagnationKey && evaluation.stagnationKey === lastStagnationKey) {
        stagnationErrorKind = evaluation.errorKind;
        failureReason = "stagnation";
        lastError = `Stagnation nach wiederholtem ${evaluation.errorKind}: ${evaluation.message}`;
        break;
      }
      lastStagnationKey = evaluation.stagnationKey ?? null;
      // Runde ≥ 2 ergibt sich daraus, dass erst die Vorrunde einen Vergleichswert setzen kann.
      if (evaluation.stallKey && evaluation.stallKey === lastStallKey) {
        earlyTermination = { reason: "testfile-stall", round };
        break;
      }
      lastStallKey = evaluation.stallKey ?? null;
      prompt = (await adviceFor(evaluation)) + retryPrompt(evaluation);
      conversation?.push({ role: "user", content: prompt });
      lastRealPrompt = prompt;
      phase = "repair";
      continue;
    }

    budget = spendTest(budget);
    assertionPhaseReached = true;
    lastStagnationKey = null;
    lastStallKey = null;
    lastAssertion = evaluation;
    lastError = evaluation.pass ? null : evaluation.failures.join("\n\n").slice(0, 4000);
    failureReason = evaluation.pass ? null : "assertion-fail";
    addRound({
      round,
      klasse: "assertion",
      pass: evaluation.pass,
      details: evaluation.details,
    });
    const mismatch = replay?.roundMismatch(rounds.at(-1)!) ?? null;
    if (mismatch !== null) {
      endReplayMismatch(mismatch);
      break;
    }
    if (evaluation.pass) break;
    prompt = (await adviceFor(evaluation)) + retryPrompt(evaluation);
    conversation?.push({ role: "user", content: prompt });
    lastRealPrompt = prompt;
    phase = "repair";
  }
  if (replay && terminalKind === null) {
    const lastEarlyRound = replay.endsWithRecording ? replay.rounds - 1 : replay.rounds;
    if (round <= lastEarlyRound) endReplayMismatch(replay.endedEarly(round));
  }

  const nIsSaturated = nSaturated(budget);
  const mIsSaturated = mSaturated(budget);
  const saturated = mIsSaturated ? "m" : "n";
  const assertionFields = lastAssertion
    ? {
        numTests: lastAssertion.numTests,
        numPassed: lastAssertion.numPassed,
        numFailed: lastAssertion.numFailed,
        assertionFailures: lastAssertion.failures.slice(0, 10),
      }
    : {};
  let outcome: MigrationEngineResult["outcome"];
  if (terminalKind) {
    const terminal = TERMINAL_KINDS[terminalKind];
    outcome = {
      assertionPhaseReached: terminal.keepAssertionContext && assertionPhaseReached,
      pass: false,
      ...(terminal.keepAssertionContext ? assertionFields : {}),
      note: terminal.note,
    };
  } else if (stagePass) {
    outcome = {
      assertionPhaseReached: false,
      pass: false,
      note: "Non-final stage statically clean",
    };
  } else if (degenerationAbort) {
    outcome = {
      assertionPhaseReached,
      pass: false,
      ...assertionFields,
      note: `Degenerationsabbruch nach ${DEGENERATION_LIMIT}× max-output-tokens insgesamt`,
    };
  } else if (stagnationErrorKind) {
    outcome = {
      assertionPhaseReached,
      pass: false,
      ...assertionFields,
      note: `Stagnationsabbruch nach wiederholtem ${stagnationErrorKind}`,
    };
  } else if (earlyTermination) {
    outcome = {
      assertionPhaseReached,
      pass: false,
      ...assertionFields,
      note: `Abbruch nach ${earlyTermination.round} Runden: unveränderte Diagnosen ausschließlich in nicht ausgebbaren Dateien`,
    };
  } else if (lastAssertion?.pass === true) {
    outcome = {
      assertionPhaseReached: true,
      pass: true,
      ...assertionFields,
    };
  } else if (lastAssertion) {
    outcome = {
      assertionPhaseReached: true,
      pass: false,
      ...assertionFields,
      note: `Budget ${saturated} nach Assertion-Fail erschöpft`,
    };
  } else {
    outcome = {
      assertionPhaseReached,
      pass: false,
      note: assertionPhaseReached
        ? `Budget ${saturated} nach bestandenem Test an statischem Folgegate erschöpft`
        : `Budget ${saturated} vor Assertion-Phase erschöpft`,
    };
  }

  return {
    budget: {
      usedN: budget.usedN,
      usedM: budget.usedM,
      nSaturated: nIsSaturated,
      mSaturated: mIsSaturated,
    },
    rounds,
    degeneration: {
      capsTotal,
      capsInitial: Math.min(capsTotal, 1),
      capsFolge: Math.max(capsTotal - 1, 0),
      abort: degenerationAbort,
    },
    degenerationRerolls,
    outcome,
    terminalKind,
    ...(earlyTermination ? { earlyTermination } : {}),
    ...(conversation ? { conversation: { messages: conversation } } : {}),
    failureReason,
    lastError,
    stagePass,
  };
}
