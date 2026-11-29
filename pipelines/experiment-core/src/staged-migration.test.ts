import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  LLM_DEFAULTS,
  type Llm,
  type LlmCallRecord,
  type LlmChatMessage,
  type LlmChatOptions,
} from "./llm.js";
import type { RoundEvaluation } from "./migration-engine.js";
import { runStagedMigration } from "./staged-migration.js";

interface Call {
  messages: LlmChatMessage[];
  label: string;
  promptCacheKey?: string;
}

function fakeLlm(limitKinds: Array<LlmCallRecord["limitKind"]> = []) {
  const callLog: LlmCallRecord[] = [];
  const calls: Call[] = [];
  const fn = async () => {
    throw new Error("the staged migration must use the conversation mode");
  };
  const llm = Object.assign(fn, {
    modelId: "fake",
    options: LLM_DEFAULTS,
    callLog,
    failedCallLog: [],
    usage: {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      visibleOutputTokens: 0,
    },
    setRawDir() {},
    converse: async (
      messages: readonly LlmChatMessage[],
      label: string,
      options?: LlmChatOptions,
    ) => {
      calls.push({
        messages: messages.map((message) => ({ ...message })),
        label,
        promptCacheKey: options?.promptCacheKey,
      });
      callLog.push({ limitKind: limitKinds[callLog.length] ?? null } as LlmCallRecord);
      return `answer-${callLog.length}`;
    },
  }) as unknown as Llm;
  return { llm, calls };
}

const STATIC_FAIL: RoundEvaluation = { kind: "static", errorKind: "tsc", message: "broken" };
const STAGE_PASS: RoundEvaluation = { kind: "stage-pass" };
const ASSERTION_PASS: RoundEvaluation = {
  kind: "assertion",
  pass: true,
  numTests: 1,
  numPassed: 1,
  numFailed: 0,
  failures: [],
};

/** One list of evaluations per stage; the driver takes them in round order. */
function driver(script: RoundEvaluation[][], budgetN = 10, llm = fakeLlm()) {
  const started: number[] = [];
  const evaluatedRounds: number[] = [];
  return {
    started,
    evaluatedRounds,
    calls: llm.calls,
    run: () =>
      runStagedMigration({
        llm: llm.llm,
        budgetN,
        budgetM: 3,
        labelPrefix: "task",
        stages: script.map((_, position) => ({ index: position + 1 })),
        promptCacheKey: (stage) => `key-${stage.index}`,
        adapterFor: (stage) => {
          started.push(stage.index);
          let round = 0;
          return {
            systemPrompt: "system",
            initialPrompt: `opening-${stage.index}`,
            evaluateResponse: (_output, runWideRound) => {
              evaluatedRounds.push(runWideRound);
              return script[stage.index - 1][round++];
            },
            buildRetryPrompt: () => `feedback-${stage.index}`,
          };
        },
      }),
  };
}

test("runs every stage in a conversation of its own and books n run-wide", async () => {
  const { run, started, calls, evaluatedRounds } = driver([
    [STATIC_FAIL, STAGE_PASS],
    [STAGE_PASS],
    [ASSERTION_PASS],
  ]);
  const { engine, stages } = await run();

  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(engine.budget.usedN, 4);
  assert.equal(engine.budget.usedM, 1);
  assert.equal(engine.budget.nSaturated, false);
  assert.equal(engine.outcome.pass, true);
  assert.equal(engine.stagePass, false);
  assert.equal(engine.conversation, undefined);
  assert.deepEqual(evaluatedRounds, [1, 2, 3, 4]);
  assert.deepEqual(
    engine.rounds.map(({ round, stage, stageAdvance }) => ({ round, stage, stageAdvance })),
    [
      { round: 1, stage: 1, stageAdvance: undefined },
      { round: 2, stage: 1, stageAdvance: true },
      { round: 3, stage: 2, stageAdvance: true },
      { round: 4, stage: 3, stageAdvance: undefined },
    ],
  );
  assert.deepEqual(
    stages.map(({ messages: _messages, ...stage }) => stage),
    [
      { index: 1, firstRound: 1, lastRound: 2, llmCalls: 2, staticClean: true, inputChars: 15 },
      { index: 2, firstRound: 3, lastRound: 3, llmCalls: 1, staticClean: true, inputChars: 15 },
      { index: 3, firstRound: 4, lastRound: 4, llmCalls: 1, staticClean: true, inputChars: 15 },
    ],
  );
  assert.deepEqual(
    calls.map((call) => [call.label, call.promptCacheKey, call.messages.length]),
    [
      ["task:s1#1", "key-1", 2],
      ["task:s1#2", "key-1", 4],
      ["task:s2#3", "key-2", 2],
      ["task:s3#4", "key-3", 2],
    ],
  );
  assert.deepEqual(calls[2].messages, [
    { role: "system", content: "system" },
    { role: "user", content: "opening-2" },
  ]);
  assert.deepEqual(
    stages[0].messages.map((message) => message.content),
    ["system", "opening-1", "answer-1", "feedback-1", "answer-2"],
  );
});

test("a budget that runs out inside a stage ends the run there", async () => {
  const { run, started } = driver([[STATIC_FAIL, STATIC_FAIL], [STAGE_PASS], [ASSERTION_PASS]], 2);
  const { engine, stages } = await run();

  assert.deepEqual(started, [1]);
  assert.equal(engine.budget.usedN, 2);
  assert.equal(engine.budget.usedM, 0);
  assert.equal(engine.budget.nSaturated, true);
  assert.equal(engine.outcome.pass, false);
  assert.equal(engine.outcome.note, "Budget n vor Assertion-Phase erschöpft");
  assert.equal(engine.failureReason, "tsc");
  assert.deepEqual(
    stages.map(({ index, firstRound, lastRound, llmCalls, staticClean, inputChars }) => ({
      index,
      firstRound,
      lastRound,
      llmCalls,
      staticClean,
      inputChars,
    })),
    [
      { index: 1, firstRound: 1, lastRound: 2, llmCalls: 2, staticClean: false, inputChars: 15 },
      {
        index: 2,
        firstRound: null,
        lastRound: null,
        llmCalls: 0,
        staticClean: false,
        inputChars: 0,
      },
      {
        index: 3,
        firstRound: null,
        lastRound: null,
        llmCalls: 0,
        staticClean: false,
        inputChars: 0,
      },
    ],
  );
});

test("a later stage only gets what the earlier stages left of n", async () => {
  const { run, started } = driver(
    [
      [STATIC_FAIL, STATIC_FAIL, STAGE_PASS],
      [STATIC_FAIL, STATIC_FAIL, STAGE_PASS],
      [ASSERTION_PASS],
    ],
    4,
  );
  const { engine, stages } = await run();

  assert.deepEqual(started, [1, 2]);
  assert.equal(engine.budget.usedN, 4);
  assert.equal(engine.budget.usedM, 0);
  assert.deepEqual(
    stages.map((stage) => stage.llmCalls),
    [3, 1, 0],
  );
  assert.equal(engine.failureReason, "tsc");
});

test("a clean stage on the last call ends the run without a test run", async () => {
  const { run, started } = driver([[STAGE_PASS], [STAGE_PASS], [ASSERTION_PASS]], 2);
  const { engine, stages } = await run();

  assert.deepEqual(started, [1, 2]);
  assert.equal(engine.budget.usedN, 2);
  assert.equal(engine.budget.usedM, 0);
  assert.equal(engine.budget.nSaturated, true);
  assert.equal(engine.outcome.pass, false);
  assert.equal(engine.outcome.assertionPhaseReached, false);
  assert.equal(engine.outcome.note, "Budget n vor Assertion-Phase erschöpft");
  assert.equal(engine.failureReason, null);
  assert.equal(engine.stagePass, false);
  assert.deepEqual(
    stages.map((stage) => [stage.llmCalls, stage.staticClean]),
    [
      [1, true],
      [1, true],
      [0, false],
    ],
  );
});

test("an assertion failure of the last stage stays in the round engine", async () => {
  const assertionFail: RoundEvaluation = {
    kind: "assertion",
    pass: false,
    numTests: 2,
    numPassed: 1,
    numFailed: 1,
    failures: ["expected 1"],
  };
  const { run, calls } = driver([[STAGE_PASS], [assertionFail, ASSERTION_PASS]]);
  const { engine, stages } = await run();

  assert.equal(engine.budget.usedN, 3);
  assert.equal(engine.budget.usedM, 2);
  assert.equal(engine.outcome.pass, true);
  assert.deepEqual(
    calls.at(-1)?.messages.map((message) => message.content),
    ["system", "opening-2", "answer-2", "feedback-2"],
  );
  assert.deepEqual(
    stages.map((stage) => stage.staticClean),
    [true, true],
  );
});

test("the degeneration guard counts length cut-offs over all stages", async () => {
  const llm = fakeLlm(["max-output-tokens", null, "max-output-tokens"]);
  const { run } = driver([[STAGE_PASS], [STAGE_PASS], [ASSERTION_PASS]], 10, llm);
  const { engine } = await run();

  assert.equal(engine.degeneration.abort, true);
  assert.equal(engine.degeneration.capsTotal, 2);
  assert.equal(engine.failureReason, "degeneration");
  assert.deepEqual(
    engine.rounds.map(({ round, stage, capKind }) => ({ round, stage, capKind })),
    [
      { round: 1, stage: 1, capKind: "initial" },
      { round: 2, stage: 1, capKind: undefined },
      { round: 3, stage: 2, capKind: "folge" },
    ],
  );
});
