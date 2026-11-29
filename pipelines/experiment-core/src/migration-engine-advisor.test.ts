import assert from "node:assert/strict";
import { test } from "vitest";
import { LLM_DEFAULTS, type Llm, type LlmCallRecord, type LlmChatMessage } from "./llm.js";
import {
  runMigrationEngine,
  type AdvisorRequest,
  type RoundEvaluation,
} from "./migration-engine.js";

function fakeConversationLlm(sent: LlmChatMessage[][]): Llm {
  const callLog: LlmCallRecord[] = [];
  const fn = async () => {
    throw new Error("single call in conversation mode");
  };
  return Object.assign(fn, {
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
    async converse(messages: LlmChatMessage[]) {
      sent.push(structuredClone(messages));
      callLog.push({ limitKind: null } as LlmCallRecord);
      return `a${callLog.length}`;
    },
  }) as Llm;
}

const tests = (repeatKey: string): RoundEvaluation => ({
  kind: "assertion",
  pass: false,
  numTests: 1,
  numPassed: 0,
  numFailed: 1,
  failures: ["fail"],
  repeatKey,
});
const typecheck = (repeatKey: string): RoundEvaluation => ({
  kind: "static",
  errorKind: "typecheck",
  message: "TS2339",
  repeatKey,
});
/** No check ran: the answer broke the output contract. */
const KEYLESS: RoundEvaluation = { kind: "static", errorKind: "output-contract", message: "x" };
const PASS: RoundEvaluation = {
  kind: "assertion",
  pass: true,
  numTests: 1,
  numPassed: 1,
  numFailed: 0,
  failures: [],
};

async function run(options: {
  evaluations: RoundEvaluation[];
  trigger?: number;
  budgetN?: number;
  budgetM?: number;
  advice?: string | null;
}) {
  const sent: LlmChatMessage[][] = [];
  const requests: AdvisorRequest[] = [];
  const evaluations = [...options.evaluations];
  let retries = 0;
  const result = await runMigrationEngine({
    llm: fakeConversationLlm(sent),
    budgetN: options.budgetN ?? 12,
    budgetM: options.budgetM ?? 12,
    conversation: {},
    advisor: { trigger: options.trigger ?? 3 },
    adapter: {
      systemPrompt: "sys",
      retrySystemPrompt: "retry-sys",
      initialPrompt: "init",
      evaluateResponse: () => evaluations.shift() ?? PASS,
      buildRetryPrompt: () => `feedback-${++retries}`,
      async advise(request) {
        requests.push(structuredClone(request));
        return options.advice === undefined ? "ADVICE\n\n" : options.advice;
      },
    },
  });
  /** The user message that opened each round after the first. */
  const feedback = sent.slice(1).map((messages) => String(messages.at(-1)!.content));
  return { result, requests, feedback };
}

test("the advisor is asked after the trigger-th identical check and its block precedes the feedback", async () => {
  const { result, requests, feedback } = await run({
    evaluations: [tests("tests:a"), tests("tests:a"), tests("tests:a")],
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].round, 3);
  assert.equal(requests[0].streak, 3);
  assert.equal(requests[0].evaluation.kind, "assertion");
  assert.deepEqual(requests[0].attempts, ["a1", "a2", "a3"]);
  assert.deepEqual(feedback, ["feedback-1", "feedback-2", "ADVICE\n\nfeedback-3"]);
  assert.equal(result.outcome.pass, true);
  // Four worker calls plus the advisor call; the advisor is no round and runs no test.
  assert.equal(result.rounds.length, 4);
  assert.equal(result.budget.usedN, 5);
  assert.equal(result.budget.usedM, 4);
});

test("without the option nothing is asked and the feedback stays as it is", async () => {
  const sent: LlmChatMessage[][] = [];
  const evaluations = [tests("tests:a"), tests("tests:a"), tests("tests:a"), PASS];
  let retries = 0;
  const result = await runMigrationEngine({
    llm: fakeConversationLlm(sent),
    budgetN: 12,
    budgetM: 12,
    conversation: {},
    adapter: {
      systemPrompt: "sys",
      retrySystemPrompt: "retry-sys",
      initialPrompt: "init",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => `feedback-${++retries}`,
      async advise() {
        throw new Error("advisor asked without the option");
      },
    },
  });
  assert.deepEqual(
    sent.slice(1).map((messages) => messages.at(-1)!.content),
    ["feedback-1", "feedback-2", "feedback-3"],
  );
  assert.equal(result.budget.usedN, 4);
});

test("a round without a check neither extends nor resets the streak", async () => {
  const { requests, feedback, result } = await run({
    evaluations: [tests("tests:a"), tests("tests:a"), KEYLESS, tests("tests:a")],
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].round, 4);
  assert.equal(requests[0].streak, 3);
  assert.deepEqual(requests[0].attempts, ["a2", "a3", "a4"]);
  assert.equal(feedback[3], "ADVICE\n\nfeedback-4");
  assert.equal(result.budget.usedN, 6);
});

test("a different check result restarts the streak", async () => {
  const { requests } = await run({
    evaluations: [
      tests("tests:a"),
      tests("tests:a"),
      tests("tests:b"),
      typecheck("static:typecheck:src/a.ts(TS2339)"),
      typecheck("static:typecheck:src/a.ts(TS2339)"),
      tests("tests:a"),
    ],
  });
  assert.equal(requests.length, 0);

  const repeated = await run({
    evaluations: [
      tests("tests:a"),
      tests("tests:a"),
      typecheck("static:typecheck:src/a.ts(TS2339)"),
      typecheck("static:typecheck:src/a.ts(TS2339)"),
      typecheck("static:typecheck:src/a.ts(TS2339)"),
    ],
  });
  assert.equal(repeated.requests.length, 1);
  assert.equal(repeated.requests[0].round, 5);
  assert.equal(repeated.requests[0].evaluation.kind, "static");
});

test("the advisor is asked at most once per run", async () => {
  const { requests, result, feedback } = await run({
    trigger: 2,
    evaluations: Array.from({ length: 6 }, () => tests("tests:a")),
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].round, 2);
  assert.deepEqual(requests[0].attempts, ["a1", "a2"]);
  assert.equal(feedback.filter((text) => text.startsWith("ADVICE")).length, 1);
  assert.equal(result.rounds.length, 7);
  assert.equal(result.budget.usedN, 8);
});

test("the advisor needs its own call and one more for the worker", async () => {
  const evaluations = [tests("tests:a"), tests("tests:a"), tests("tests:a")];
  const short = await run({ evaluations, budgetN: 4 });
  assert.equal(short.requests.length, 0);
  assert.equal(short.result.rounds.length, 4);
  assert.equal(short.result.budget.usedN, 4);

  const enough = await run({ evaluations, budgetN: 5 });
  assert.equal(enough.requests.length, 1);
  assert.equal(enough.result.rounds.length, 4);
  assert.equal(enough.result.budget.usedN, 5);
  assert.equal(enough.result.outcome.pass, true);

  // The advisor call takes the place of a fifth worker round.
  const late = await run({
    evaluations: Array.from({ length: 5 }, () => tests("tests:a")),
    budgetN: 5,
  });
  assert.equal(late.requests.length, 1);
  assert.equal(late.result.rounds.length, 4);
  assert.equal(late.result.budget.nSaturated, true);
});

test("no advice is asked when no test run is left", async () => {
  const { requests, result } = await run({
    evaluations: [tests("tests:a"), tests("tests:a"), tests("tests:a")],
    budgetM: 3,
  });
  assert.equal(requests.length, 0);
  assert.equal(result.budget.usedM, 3);
});

test("a failed advisor call stays spent and the run continues with the plain feedback", async () => {
  const { requests, feedback, result } = await run({
    advice: null,
    evaluations: Array.from({ length: 5 }, () => tests("tests:a")),
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(feedback.slice(0, 5), [
    "feedback-1",
    "feedback-2",
    "feedback-3",
    "feedback-4",
    "feedback-5",
  ]);
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds.length, 6);
  assert.equal(result.budget.usedN, 7);
});

test("the option needs the conversation mode and an advising adapter", async () => {
  const adapter = {
    systemPrompt: "sys",
    retrySystemPrompt: "retry-sys",
    initialPrompt: "init",
    evaluateResponse: () => PASS,
    buildRetryPrompt: () => "feedback",
  };
  const expected = /advisor requires the conversation mode with an advising adapter/;
  await assert.rejects(
    runMigrationEngine({
      llm: fakeConversationLlm([]),
      budgetN: 6,
      budgetM: 3,
      conversation: {},
      advisor: { trigger: 3 },
      adapter,
    }),
    expected,
  );
  await assert.rejects(
    runMigrationEngine({
      llm: fakeConversationLlm([]),
      budgetN: 6,
      budgetM: 3,
      advisor: { trigger: 3 },
      adapter: { ...adapter, advise: async () => null },
    }),
    expected,
  );
});
