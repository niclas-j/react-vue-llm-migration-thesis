import type { Llm, LlmChatMessage } from "./llm.js";
import {
  runMigrationEngine,
  type DegenerationRerollEvent,
  type MigrationEngineResult,
  type MigrationEngineRound,
  type MigrationRoundAdapter,
} from "./migration-engine.js";
import type { DegenerationReroll } from "./migration-strategy.js";

/**
 * Stage driver of the staged migration (decisions/staged-migration-conversation.md): one run of the
 * round engine per stage, each with a conversation of its own. A statically clean non-final stage
 * returns through `stage-pass`. The call budget n is one pot over all stages, every stage starts
 * with what the earlier ones left; m is spent only by the test runs of the last stage. Round
 * numbers and the degeneration guard count run-wide.
 */

export interface StagedMigrationStage {
  /** 1-based. */
  index: number;
}

export interface StagedMigrationStageRun {
  index: number;
  /** Run-wide number of the first and last round of the stage; null when it was not reached. */
  firstRound: number | null;
  lastRound: number | null;
  llmCalls: number;
  /** The stage passed its static check: `stage-pass` before the last stage, a test run in it. */
  staticClean: boolean;
  /** Characters of the system prompt and the opening message; 0 when it was not reached. */
  inputChars: number;
  /** Conversation of the stage at its end; empty when it was not reached. */
  messages: LlmChatMessage[];
}

export async function runStagedMigration<T extends StagedMigrationStage>(options: {
  llm: Llm;
  budgetN: number;
  budgetM: number;
  labelPrefix?: string;
  degenerationReroll?: DegenerationReroll;
  stages: readonly T[];
  /** Called when the stage starts; the adapter carries the opening message of its conversation. */
  adapterFor(stage: T): MigrationRoundAdapter;
  promptCacheKey?(stage: T): string;
}): Promise<{ engine: MigrationEngineResult; stages: StagedMigrationStageRun[] }> {
  const { stages } = options;
  if (!stages.length) throw new Error("A staged migration without stages cannot run");
  const runs: StagedMigrationStageRun[] = [];
  const rounds: MigrationEngineRound[] = [];
  const degenerationRerolls: DegenerationRerollEvent[] = [];
  let usedN = 0;
  let terminal: MigrationEngineResult | null = null;
  let budgetExhaustedBeforeStage = false;

  for (const stage of stages) {
    if (terminal && usedN >= options.budgetN) {
      budgetExhaustedBeforeStage = true;
      break;
    }
    const adapter = options.adapterFor(stage);
    const cacheKey = options.promptCacheKey?.(stage);
    const caps = rounds.filter((round) => round.capKind !== undefined);
    const stageEngine = await runMigrationEngine({
      llm: options.llm,
      budgetN: options.budgetN - usedN,
      budgetM: options.budgetM,
      labelPrefix: `${options.labelPrefix ?? "migration"}:s${stage.index}`,
      degenerationReroll: options.degenerationReroll,
      adapter,
      conversation: cacheKey === undefined ? {} : { promptCacheKey: cacheKey },
      stage: {
        index: stage.index,
        roundOffset: rounds.length,
        priorCaps: {
          total: caps.length,
          maxOutputTokens: caps.filter((round) => round.errorKind === "max-output-tokens").length,
        },
      },
    });
    const isFinal = stage === stages.at(-1);
    rounds.push(...stageEngine.rounds);
    degenerationRerolls.push(...stageEngine.degenerationRerolls);
    usedN += stageEngine.budget.usedN;
    runs.push({
      index: stage.index,
      firstRound: stageEngine.rounds.at(0)?.round ?? null,
      lastRound: stageEngine.rounds.at(-1)?.round ?? null,
      llmCalls: stageEngine.budget.usedN,
      staticClean: isFinal ? stageEngine.outcome.assertionPhaseReached : stageEngine.stagePass,
      inputChars: adapter.systemPrompt.length + adapter.initialPrompt.length,
      messages: stageEngine.conversation?.messages ?? [],
    });
    terminal = stageEngine;
    if (isFinal || !stageEngine.stagePass) break;
  }
  for (const stage of stages.slice(runs.length)) {
    runs.push({
      index: stage.index,
      firstRound: null,
      lastRound: null,
      llmCalls: 0,
      staticClean: false,
      inputChars: 0,
      messages: [],
    });
  }

  const { conversation: _stageConversation, ...merged } = terminal!;
  return {
    engine: {
      ...merged,
      budget: {
        usedN,
        usedM: merged.budget.usedM,
        nSaturated: usedN >= options.budgetN,
        mSaturated: merged.budget.mSaturated,
      },
      rounds,
      degenerationRerolls,
      // A clean stage that spent the last call: the run ends like any run whose call budget ran
      // out before the tests.
      ...(budgetExhaustedBeforeStage
        ? {
            outcome: {
              assertionPhaseReached: false,
              pass: false,
              note: "Budget n vor Assertion-Phase erschöpft",
            },
          }
        : {}),
      stagePass: false,
    },
    stages: runs,
  };
}
