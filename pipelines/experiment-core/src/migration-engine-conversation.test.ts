import assert from "node:assert/strict";
import { test } from "vitest";
import {
  LLM_DEFAULTS,
  type Llm,
  type LlmCallRecord,
  type LlmChatMessage,
  type LlmLimitKind,
} from "./llm.js";
import {
  TRUNCATION_RETRY_NOTE,
  runMigrationEngine,
  type RoundEvaluation,
} from "./migration-engine.js";

/** Fake mit Gesprächsmodus: protokolliert je Aufruf eine Kopie der Nachrichtenliste. */
function fakeConversationLlm(
  outputs: Array<{ text: string; limitKind?: LlmLimitKind }>,
  sent: LlmChatMessage[][],
  keys: Array<string | undefined>,
): Llm {
  const callLog: LlmCallRecord[] = [];
  const fn = async () => {
    throw new Error("Einzelaufruf im Gesprächsmodus");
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
    async converse(
      messages: LlmChatMessage[],
      _label: string,
      options?: { promptCacheKey?: string },
    ) {
      sent.push(structuredClone(messages));
      keys.push(options?.promptCacheKey);
      const output = outputs[callLog.length] ?? { text: "output" };
      callLog.push({ limitKind: output.limitKind ?? null } as LlmCallRecord);
      return output.text;
    },
  }) as Llm;
}

const failing: RoundEvaluation = {
  kind: "assertion",
  pass: false,
  numTests: 1,
  numPassed: 0,
  numFailed: 1,
  failures: ["fail"],
};
const passing: RoundEvaluation = {
  ...failing,
  pass: true,
  numPassed: 1,
  numFailed: 0,
  failures: [],
};

function isPrefix(prefix: LlmChatMessage[], full: LlmChatMessage[]): boolean {
  return JSON.stringify(full.slice(0, prefix.length)) === JSON.stringify(prefix);
}

test("Gesprächsmodus: Verlauf wächst append-only, jeder Aufruf erweitert den vorigen als Präfix", async () => {
  const sent: LlmChatMessage[][] = [];
  const keys: Array<string | undefined> = [];
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "typecheck", message: "TS2339" },
    failing,
    passing,
  ];
  let retries = 0;
  const result = await runMigrationEngine({
    llm: fakeConversationLlm([{ text: "a1" }, { text: "a2" }, { text: "a3" }], sent, keys),
    budgetN: 6,
    budgetM: 3,
    conversation: { promptCacheKey: "k1" },
    adapter: {
      systemPrompt: "sys",
      retrySystemPrompt: "retry-sys",
      initialPrompt: "init",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => `feedback-${++retries}`,
    },
  });
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(keys, ["k1", "k1", "k1"]);
  assert.deepEqual(sent[0], [
    { role: "system", content: "sys" },
    { role: "user", content: "init" },
  ]);
  for (let i = 1; i < sent.length; i += 1) {
    assert.ok(isPrefix(sent[i - 1], sent[i]));
    assert.equal(sent[i].length, sent[i - 1].length + 2);
  }
  // Der Reparatur-Systemprompt ersetzt im Gespräch nie die erste Nachricht.
  assert.ok(sent.every((messages) => messages[0].content === "sys"));
  assert.deepEqual(result.conversation?.messages, [
    { role: "system", content: "sys" },
    { role: "user", content: "init" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "feedback-1" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "feedback-2" },
    { role: "assistant", content: "a3" },
  ]);
});

test("Gesprächsmodus: Cap ersetzt nur die offene Nutzernachricht, die verworfene Antwort fehlt im Verlauf", async () => {
  const sent: LlmChatMessage[][] = [];
  const evaluations: RoundEvaluation[] = [failing, passing];
  const result = await runMigrationEngine({
    llm: fakeConversationLlm(
      [
        { text: "a1" },
        { text: "abgeschnitten", limitKind: "context-window-or-provider-limit" },
        { text: "a2" },
      ],
      sent,
      [],
    ),
    budgetN: 6,
    budgetM: 3,
    degenerationReroll: "off",
    conversation: {},
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "init",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "feedback",
    },
  });
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(sent[2].slice(0, 3), sent[1].slice(0, 3));
  assert.deepEqual(sent[2].at(-1), { role: "user", content: `feedback${TRUNCATION_RETRY_NOTE}` });
  assert.equal(sent[2].length, sent[1].length);
  assert.ok(!result.conversation!.messages.some((message) => message.content === "abgeschnitten"));
});

test("Gesprächsmodus: Reroll wiederholt dieselbe Nachrichtenliste", async () => {
  const sent: LlmChatMessage[][] = [];
  const result = await runMigrationEngine({
    llm: fakeConversationLlm(
      [{ text: "x", limitKind: "max-output-tokens" }, { text: "a1" }],
      sent,
      [],
    ),
    budgetN: 4,
    budgetM: 2,
    degenerationReroll: "once",
    conversation: {},
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "init",
      evaluateResponse: () => passing,
      buildRetryPrompt: () => "feedback",
    },
  });
  assert.equal(result.outcome.pass, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(result.degenerationRerolls, [{ round: 1, limitKind: "max-output-tokens" }]);
  assert.equal(result.budget.usedN, 1);
});

test("Gesprächsmodus ohne converse-fähige Llm-Instanz bricht ab", async () => {
  const llm = fakeConversationLlm([], [], []);
  delete (llm as { converse?: unknown }).converse;
  await assert.rejects(
    runMigrationEngine({
      llm,
      budgetN: 2,
      budgetM: 1,
      conversation: {},
      adapter: {
        systemPrompt: "sys",
        initialPrompt: "init",
        evaluateResponse: () => passing,
        buildRetryPrompt: () => "feedback",
      },
    }),
    /converse/,
  );
});

test("ohne Gesprächsoption liefert die Engine keinen Verlauf", async () => {
  const llm = fakeConversationLlm([], [], []);
  const prompts: string[] = [];
  const single = Object.assign(async (_s: string, p: string) => {
    prompts.push(p);
    llm.callLog.push({ limitKind: null } as LlmCallRecord);
    return "out";
  }, llm) as Llm;
  const result = await runMigrationEngine({
    llm: single,
    budgetN: 2,
    budgetM: 1,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "init",
      evaluateResponse: () => passing,
      buildRetryPrompt: () => "feedback",
    },
  });
  assert.equal(result.conversation, undefined);
  assert.deepEqual(prompts, ["init"]);
});
