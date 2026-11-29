import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { experimentIdentity, loadExperimentConfigFile } from "./experiment-config.js";
import { sha256Bytes } from "./fs.js";
import { harnessTempBase } from "./infrastructure.js";
import {
  LLM_DEFAULTS,
  accumulateUsage,
  emptyLlmUsageTotals,
  type Llm,
  type LlmCallRecord,
  type LlmChatMessage,
} from "./llm.js";
import {
  runMigrationEngine,
  type MigrationEngineResult,
  type MigrationRoundAdapter,
  type RoundEvaluation,
} from "./migration-engine.js";
import {
  REPLAY_BUNDLE_SCHEMA,
  createReplaySession,
  endedAtCallBudget,
  loadReplayBundleFor,
  parseReplayBundle,
  replayConfigurationIssues,
  replayRunFrom,
  replayabilityIssues,
  serializeReplayBundle,
  type ReplayRun,
} from "./run-continuation-replay.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(harnessTempBase(), "replay-core-"));
  roots.push(root);
  return root;
}

/** Scripted model: answer i is `answers[i]`; every request and its token usage are recorded. */
function scriptedLlm(answers: string[]): { llm: Llm; sent: LlmChatMessage[][] } {
  const callLog: LlmCallRecord[] = [];
  const usage = emptyLlmUsageTotals();
  const sent: LlmChatMessage[][] = [];
  const fn = async () => {
    throw new Error("single call in conversation mode");
  };
  const llm = Object.assign(fn, {
    modelId: "scripted",
    options: LLM_DEFAULTS,
    callLog,
    failedCallLog: [],
    usage,
    setRawDir() {},
    async converse(messages: readonly LlmChatMessage[]) {
      sent.push(structuredClone([...messages]));
      const answer = answers[sent.length - 1];
      if (answer === undefined) throw new Error(`no scripted answer for call ${sent.length}`);
      const call = {
        label: `call-${sent.length}`,
        limitKind: null,
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        visibleOutputTokens: 10,
      } as LlmCallRecord;
      callLog.push(call);
      accumulateUsage(usage, call, LLM_DEFAULTS.thinking === "enabled");
      return answer;
    },
  }) as unknown as Llm;
  return { llm, sent };
}

const ANSWERS = ["a1", "a2", "a3", "a4", "a5", "a6"];

/** The round outcome is a function of the answer alone, as it is for a working tree that is a
 *  function of the recorded responses. */
function evaluationOf(output: string, overrides: Record<string, RoundEvaluation>): RoundEvaluation {
  if (overrides[output]) return overrides[output];
  if (output === "a2") return { kind: "static", errorKind: "typecheck", message: "TS2339" };
  return {
    kind: "assertion",
    pass: false,
    numTests: 2,
    numPassed: 1,
    numFailed: 1,
    failures: [`${output} fails`],
  };
}

function adapter(
  options: {
    overrides?: Record<string, RoundEvaluation>;
    feedback?: (round: number) => string;
    initialPrompt?: string;
  } = {},
): MigrationRoundAdapter {
  let round = 0;
  return {
    systemPrompt: "sys",
    initialPrompt: options.initialPrompt ?? "init",
    evaluateResponse: (output) => {
      round += 1;
      return evaluationOf(output, options.overrides ?? {});
    },
    buildRetryPrompt: () => options.feedback?.(round) ?? `feedback after round ${round}`,
  };
}

function recordedRun(result: MigrationEngineResult, llm: Llm): ReplayRun {
  return {
    taskId: "task",
    replicate: 1,
    source: { experimentId: "source-0123456789ab", recordSha256: "a".repeat(64) },
    calls: result.budget.usedN,
    usedM: result.budget.usedM,
    messages: result.conversation!.messages as ReplayRun["messages"],
    rounds: result.rounds.map((round) => ({
      round: round.round,
      klasse: round.klasse,
      errorKind: round.errorKind ?? null,
      pass: round.pass ?? null,
    })),
    callRecords: structuredClone(llm.callLog),
  };
}

async function sourceRun(
  budget: number,
): Promise<{ result: MigrationEngineResult; run: ReplayRun }> {
  const { llm } = scriptedLlm(ANSWERS);
  const result = await runMigrationEngine({
    llm,
    budgetN: budget,
    budgetM: budget,
    conversation: {},
    adapter: adapter(),
  });
  return { result, run: recordedRun(result, llm) };
}

test("a run continued by replay equals the uninterrupted run from the first live call on", async () => {
  const full = scriptedLlm(ANSWERS);
  const uninterrupted = await runMigrationEngine({
    llm: full.llm,
    budgetN: 5,
    budgetM: 5,
    conversation: {},
    adapter: adapter(),
  });
  const { result: source, run } = await sourceRun(3);
  assert.equal(source.budget.nSaturated, true);
  assert.equal(run.messages.length, 8);

  const live = scriptedLlm(ANSWERS.slice(3));
  const session = createReplaySession(live.llm, run);
  const continued = await runMigrationEngine({
    llm: session.llm,
    budgetN: 5,
    budgetM: 5,
    conversation: { replay: session.hook },
    adapter: adapter(),
  });

  assert.deepEqual(live.sent, full.sent.slice(3));
  assert.deepEqual(continued.rounds, uninterrupted.rounds);
  assert.deepEqual(continued.budget, uninterrupted.budget);
  assert.deepEqual(continued.conversation, uninterrupted.conversation);
  assert.equal(continued.terminalKind, null);
  assert.deepEqual(
    live.llm.callLog.map((call) => call.replayed ?? false),
    [true, true, true, false, false],
  );
  assert.deepEqual(live.llm.usage, full.llm.usage);
  const report = session.report();
  assert.equal(report.replayedCalls, 3);
  assert.deepEqual(report.rounds, [
    { round: 1, feedbackIdentical: true },
    { round: 2, feedbackIdentical: true },
    { round: 3, feedbackIdentical: true },
  ]);
  assert.equal(report.liveUsage.calls, 2);
  assert.equal(report.liveUsage.totalTokens, 220);
  assert.equal(report.mismatch, undefined);
});

test("regenerated feedback that differs is recorded and the recorded message stays in the conversation", async () => {
  const { run } = await sourceRun(3);
  const live = scriptedLlm(ANSWERS.slice(3));
  const session = createReplaySession(live.llm, run);
  const continued = await runMigrationEngine({
    llm: session.llm,
    budgetN: 4,
    budgetM: 4,
    conversation: { replay: session.hook },
    adapter: adapter({
      feedback: (round) =>
        round === 2 ? "feedback after round 2 (took 13 ms)" : `feedback after round ${round}`,
    }),
  });
  assert.equal(continued.terminalKind, null);
  assert.equal(continued.budget.usedN, 4);
  assert.deepEqual(live.sent[0], [...run.messages]);
  assert.deepEqual(session.report().rounds, [
    { round: 1, feedbackIdentical: true },
    { round: 2, feedbackIdentical: false },
    { round: 3, feedbackIdentical: true },
  ]);
});

test("without recorded pending feedback the regenerated one opens the first live call", async () => {
  const { run } = await sourceRun(3);
  const withoutPending: ReplayRun = { ...run, messages: run.messages.slice(0, -1) };
  const live = scriptedLlm(ANSWERS.slice(3));
  const session = createReplaySession(live.llm, withoutPending);
  await runMigrationEngine({
    llm: session.llm,
    budgetN: 4,
    budgetM: 4,
    conversation: { replay: session.hook },
    adapter: adapter({ feedback: (round) => `regenerated ${round}` }),
  });
  assert.equal(live.sent[0]!.at(-1)!.content, "regenerated 3");
  assert.deepEqual(session.report().rounds.at(-1), { round: 3, feedbackIdentical: null });
});

test("a replayed round of another class ends the run as replay-mismatch without a live call", async () => {
  const { run } = await sourceRun(3);
  const cases: Array<[RoundEvaluation, RegExp]> = [
    [
      { kind: "static", errorKind: "typecheck", message: "TS1005" },
      /round 3 is statisch\/typecheck/,
    ],
    [
      { kind: "assertion", pass: true, numTests: 2, numPassed: 2, numFailed: 0, failures: [] },
      /round 3 is assertion\/pass, recorded assertion\/fail/,
    ],
  ];
  for (const [evaluation, pattern] of cases) {
    const live = scriptedLlm(ANSWERS.slice(3));
    const session = createReplaySession(live.llm, run);
    const continued = await runMigrationEngine({
      llm: session.llm,
      budgetN: 6,
      budgetM: 6,
      conversation: { replay: session.hook },
      adapter: adapter({ overrides: { a3: evaluation } }),
    });
    assert.equal(continued.terminalKind, "replay-mismatch");
    assert.equal(continued.failureReason, "replay-mismatch");
    assert.equal(continued.outcome.pass, false);
    assert.match(continued.lastError ?? "", pattern);
    assert.equal(live.sent.length, 0);
    const mismatch = session.report().mismatch;
    assert.ok(mismatch?.kind === "round-class");
    assert.equal(mismatch.round, 3);
    assert.deepEqual(mismatch.recorded, { klasse: "assertion", errorKind: null, pass: false });
    assert.equal(session.report().liveUsage.calls, 0);
  }
});

test("a different opening or an early end ends the run as replay-mismatch", async () => {
  const { run } = await sourceRun(3);
  const opening = scriptedLlm(ANSWERS.slice(3));
  const openingSession = createReplaySession(opening.llm, run);
  const changedPrompt = await runMigrationEngine({
    llm: openingSession.llm,
    budgetN: 6,
    budgetM: 6,
    conversation: { replay: openingSession.hook },
    adapter: adapter({ initialPrompt: "init with another task" }),
  });
  assert.equal(changedPrompt.terminalKind, "replay-mismatch");
  assert.equal(changedPrompt.rounds.length, 0);
  assert.equal(opening.llm.callLog.length, 0);
  assert.match(changedPrompt.lastError ?? "", /initial prompt differs .* character 4/);

  const stagnating = scriptedLlm(ANSWERS.slice(3));
  const stagnatingSession = createReplaySession(stagnating.llm, {
    ...run,
    rounds: run.rounds.map((round) => ({
      ...round,
      klasse: "statisch",
      errorKind: "typecheck",
      pass: null,
    })),
  });
  const early = await runMigrationEngine({
    llm: stagnatingSession.llm,
    budgetN: 6,
    budgetM: 6,
    conversation: { replay: stagnatingSession.hook },
    adapter: {
      ...adapter(),
      evaluateResponse: () => ({
        kind: "static",
        errorKind: "typecheck",
        message: "TS2339",
        stagnationKey: "same",
      }),
    },
  });
  assert.equal(early.terminalKind, "replay-mismatch");
  assert.deepEqual(stagnatingSession.report().mismatch, { kind: "ended-early", round: 2 });
  assert.equal(stagnating.sent.length, 0);
});

function sourceResult(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    taskId: "task",
    repetition: 1,
    experiment: { id: "source-0123456789ab" },
    config: { budgetN: 2, budgetM: 2 },
    response: { repairContext: "conversation" },
    budget: { usedN: 2, usedM: 2, nSaturated: true, mSaturated: true },
    rounds: [
      { round: 1, klasse: "statisch", errorKind: "typecheck", details: {} },
      { round: 2, klasse: "assertion", pass: false },
    ],
    outcome: { pass: false },
    terminal: { state: "finalized", resume: "complete", outcome: "fail", reason: "assertion-fail" },
    failure: { reason: "assertion-fail", detail: "x" },
    llm: {
      usage: {},
      calls: [
        { label: "c1", limitKind: null },
        { label: "c2", limitKind: null },
      ],
    },
    ...overrides,
  };
}

const TRANSCRIPT = {
  schemaVersion: "repair-conversation-transcript-v1",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "init" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "f1" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "f2" },
  ],
};

test("a run that ended at the call budget is replayable and yields its recording", () => {
  assert.deepEqual(replayabilityIssues(sourceResult(), TRANSCRIPT), []);
  const run = replayRunFrom(sourceResult(), TRANSCRIPT, "b".repeat(64));
  assert.equal(run.calls, 2);
  assert.equal(run.usedM, 2);
  assert.deepEqual(run.source, {
    experimentId: "source-0123456789ab",
    recordSha256: "b".repeat(64),
  });
  assert.deepEqual(run.rounds, [
    { round: 1, klasse: "statisch", errorKind: "typecheck", pass: null },
    { round: 2, klasse: "assertion", errorKind: null, pass: false },
  ]);
  const bundle = { schemaVersion: REPLAY_BUNDLE_SCHEMA, sourceExperiment: "source", runs: [run] };
  assert.deepEqual(parseReplayBundle(JSON.parse(serializeReplayBundle(bundle))), bundle);
  const versionTask = {
    ...run,
    taskId: `owner_repo__S2_${"src_components_".repeat(9)}Image.tsx_Image`,
  };
  assert.ok(versionTask.taskId.length > 128);
  const long = { ...bundle, runs: [versionTask] };
  assert.deepEqual(parseReplayBundle(JSON.parse(serializeReplayBundle(long))), long);
});

test("runs that are not a complete recording are rejected with the reason", () => {
  const cases: Array<[Record<string, unknown>, unknown, RegExp]> = [
    [{ response: { repairContext: "stateless" } }, TRANSCRIPT, /repairContext is stateless/],
    [
      { response: { repairContext: "conversation", solverMode: "tool-loop" } },
      TRANSCRIPT,
      /tool-loop/,
    ],
    [
      {
        outcome: { pass: true },
        terminal: { state: "finalized", resume: "complete", outcome: "pass", reason: "pass" },
      },
      TRANSCRIPT,
      /did not end at the call budget without passing/,
    ],
    [
      { budget: { usedN: 2, usedM: 2, nSaturated: false, mSaturated: true } },
      TRANSCRIPT,
      /did not end at the call budget/,
    ],
    [{ failure: { reason: "stagnation" } }, TRANSCRIPT, /did not end at the call budget/],
    [{ earlyTermination: { reason: "testfile-stall", round: 2 } }, TRANSCRIPT, /did not end/],
    [
      {
        llm: {
          calls: [
            { label: "c1", limitKind: "max-output-tokens" },
            { label: "c2", limitKind: null },
          ],
        },
      },
      TRANSCRIPT,
      /1 call\(s\) ended at a length limit/,
    ],
    [
      {
        llm: {
          calls: [
            { label: "c1", limitKind: null },
            { label: "c2", limitKind: null },
          ],
          failedCalls: [{ label: "c3" }],
        },
      },
      TRANSCRIPT,
      /1 failed call\(s\)/,
    ],
    [
      { degenerationRerolls: [{ round: 1, limitKind: "max-output-tokens" }] },
      TRANSCRIPT,
      /1 degeneration reroll\(s\)/,
    ],
    [{ preAnalysis: { mode: "brief" } }, TRANSCRIPT, /pre-analysis/],
    [{ staging: { stages: [] } }, TRANSCRIPT, /staged migration/],
    [{}, null, /conversation transcript is missing/],
    [
      {},
      { ...TRANSCRIPT, messages: TRANSCRIPT.messages.slice(0, 4) },
      /1 assistant message\(s\) for 2 recorded call\(s\)/,
    ],
  ];
  for (const [overrides, transcript, pattern] of cases) {
    const issues = replayabilityIssues(sourceResult(overrides), transcript);
    assert.match(issues.join("\n"), pattern);
    assert.throws(
      () => replayRunFrom(sourceResult(overrides), transcript, "b".repeat(64)),
      pattern,
    );
  }
  assert.equal(endedAtCallBudget(sourceResult()), true);
  assert.equal(endedAtCallBudget(sourceResult({ failure: { reason: "degeneration" } })), false);
});

test("a continuation needs the conversation solver and a larger budget than the recording", () => {
  const run = replayRunFrom(sourceResult(), TRANSCRIPT, "b".repeat(64));
  const job = { repairContext: "conversation", staged: false, budgetN: 4, budgetM: 4 };
  assert.deepEqual(replayConfigurationIssues(run, job), []);
  assert.match(
    replayConfigurationIssues(run, { ...job, solverMode: "tool-loop" }).join("\n"),
    /solverMode=tool-loop cannot be replayed/,
  );
  assert.match(
    replayConfigurationIssues(run, { ...job, repairContext: "stateless" }).join("\n"),
    /repairContext=stateless cannot be replayed/,
  );
  assert.match(
    replayConfigurationIssues(run, { ...job, budgetN: 2 }).join("\n"),
    /budgetN=2 is not larger than the 2 recorded call\(s\)/,
  );
  assert.match(
    replayConfigurationIssues(run, { ...job, budgetM: 2 }).join("\n"),
    /budgetM=2 is not larger than the 2 recorded test run\(s\)/,
  );
});

test("a bundle is bound to the experiment by its content hash", () => {
  const root = temporaryRoot();
  const run = replayRunFrom(sourceResult(), TRANSCRIPT, "b".repeat(64));
  const text = serializeReplayBundle({
    schemaVersion: REPLAY_BUNDLE_SCHEMA,
    sourceExperiment: "source",
    runs: [run],
  });
  const file = path.join(root, "replay.json");
  fs.writeFileSync(file, text);
  const bundleSha256 = sha256Bytes(text);
  const loaded = loadReplayBundleFor(file, { bundleSha256, sourceExperiment: "source" });
  assert.deepEqual([...loaded.runs.keys()], ["task#1"]);
  assert.throws(
    () => loadReplayBundleFor(file, { bundleSha256: "0".repeat(64), sourceExperiment: "source" }),
    /execution\.replay\.bundleSha256 names 0{64}/,
  );
  assert.throws(
    () => loadReplayBundleFor(file, { bundleSha256, sourceExperiment: "other" }),
    /continues source, execution\.replay\.sourceExperiment names other/,
  );
});

const pipelinesRoot = path.resolve(import.meta.dirname, "..", "..");
const CHECKED_IN = path.join(
  pipelinesRoot,
  "experiments",
  "frameworkschwer164v3-gpt61sol-edits-always-01",
  "experiment.json",
);
const CONVERSATION_PROMPT = path.join(
  pipelinesRoot,
  "harness",
  "migration",
  "prompts",
  "framework-baseline-vis-retry-repair-edits-gespraech.json",
);

function conversationExperiment(
  execution: Record<string, unknown>,
  harness: Record<string, unknown> = {},
): string {
  const root = temporaryRoot();
  fs.copyFileSync(CONVERSATION_PROMPT, path.join(root, "prompt.json"));
  const configPath = path.join(root, "experiment.json");
  fs.writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        schemaVersion: "experiment-config-v2",
        name: "framework-fortsetzung-probe-01",
        description: "continuation probe",
        dataset: { id: "framework-schwer-vorlaeufig-20261007-v3", bundleSha256: null },
        prompt: {
          path: "prompt.json",
          sha256: sha256Bytes(fs.readFileSync(CONVERSATION_PROMPT)),
        },
        treatment: { provider: "openai-compatible", model: "gpt-6.1-sol" },
        tuning: {
          temperature: 0.6,
          thinking: "enabled",
          reasoningEffort: "low",
          maxOutputTokens: 65536,
          budgetN: 40,
          budgetM: 40,
        },
        execution: {
          repetitions: 1,
          concurrency: 5,
          ordering: "task-major-rotating",
          seed: "probe",
          requestTimeoutMs: 600_000,
          llmMaxAttempts: 3,
          llmBackoffBaseMs: 1_000,
          ...execution,
        },
        harness: {
          repairResponseFormat: "search-replace",
          testVisibility: "none",
          repairContext: "conversation",
          ...harness,
        },
      },
      null,
      2,
    )}\n`,
  );
  return configPath;
}

test("an experiment without execution.replay keeps its identity and its execution block", () => {
  const profile = loadExperimentConfigFile(CHECKED_IN);
  assert.equal(
    profile.configSha256,
    "d4ebc17c16a48c049f2edce69823b882fafeb4fb5becf1897b877cb556c8e2d0",
  );
  assert.equal(
    experimentIdentity(profile).experimentId,
    "frameworkschwer164v3-gpt61sol-edits-always-01-d4ebc17c16a4",
  );
  assert.equal("replay" in profile.execution, false);

  const plain = conversationExperiment({});
  const plainProfile = loadExperimentConfigFile(plain);
  assert.equal(plainProfile.configSha256, sha256Bytes(fs.readFileSync(plain)));
  assert.equal("replay" in plainProfile.execution, false);
});

test("execution.replay enters the identity and is limited to the conversation solver", () => {
  const replay = { bundleSha256: "c".repeat(64), sourceExperiment: "framework-quelle-01" };
  const profile = loadExperimentConfigFile(conversationExperiment({ replay }));
  assert.deepEqual(profile.execution.replay, replay);
  const other = loadExperimentConfigFile(
    conversationExperiment({ replay: { ...replay, bundleSha256: "d".repeat(64) } }),
  );
  assert.notEqual(experimentIdentity(profile).experimentId, experimentIdentity(other).experimentId);
  assert.notEqual(
    experimentIdentity(profile).experimentId,
    experimentIdentity(loadExperimentConfigFile(conversationExperiment({}))).experimentId,
  );
  assert.throws(
    () => loadExperimentConfigFile(conversationExperiment({ replay: { ...replay, extra: 1 } })),
    /execution\.replay/,
  );
  assert.throws(
    () =>
      loadExperimentConfigFile(
        conversationExperiment({ replay: { ...replay, bundleSha256: "abc" } }),
      ),
    /execution\.replay\.bundleSha256/,
  );
});

test("a rescoring replay reproduces the recorded run without any live call", async () => {
  const { result: source, run } = await sourceRun(3);
  const live = scriptedLlm([]);
  const session = createReplaySession(live.llm, run, { rescore: true });
  const replayed = await runMigrationEngine({
    llm: session.llm,
    budgetN: 3,
    budgetM: 3,
    conversation: { replay: session.hook },
    adapter: adapter(),
  });
  assert.equal(live.sent.length, 0);
  assert.equal(replayed.terminalKind, null);
  assert.deepEqual(replayed.rounds, source.rounds);
  assert.deepEqual(replayed.budget, source.budget);
  assert.equal(session.report().replayedCalls, 3);
  assert.equal(session.report().mismatch, undefined);
});

test("a rescoring replay refuses a call beyond the recording", async () => {
  const { run } = await sourceRun(3);
  const live = scriptedLlm(ANSWERS.slice(3));
  const session = createReplaySession(live.llm, run, { rescore: true });
  await assert.rejects(
    runMigrationEngine({
      llm: session.llm,
      budgetN: 4,
      budgetM: 4,
      conversation: { replay: session.hook },
      adapter: adapter(),
    }),
    /requested model call 4, the recording holds 3/,
  );
  assert.equal(live.sent.length, 0);
  assert.deepEqual(session.report().mismatch, { kind: "unrecorded-call", call: 4 });
});

test("a rescoring replay accepts passed runs and the recorded budget", () => {
  const passed = sourceResult({
    outcome: { pass: true },
    terminal: { state: "finalized", resume: "complete", outcome: "pass", reason: "pass" },
    budget: { usedN: 2, usedM: 1, nSaturated: false, mSaturated: false },
    failure: null,
  });
  assert.match(replayabilityIssues(passed, TRANSCRIPT).join("\n"), /did not end/);
  assert.deepEqual(replayabilityIssues(passed, TRANSCRIPT, { rescore: true }), []);
  const run = replayRunFrom(passed, TRANSCRIPT, "b".repeat(64), { rescore: true });
  const job = { repairContext: "conversation", staged: false, budgetN: 2, budgetM: 2 };
  assert.deepEqual(replayConfigurationIssues(run, job, { rescore: true }), []);
  assert.match(
    replayConfigurationIssues(run, { ...job, budgetN: 1 }, { rescore: true }).join("\n"),
    /budgetN=1 is smaller than the 2 recorded call\(s\)/,
  );
  assert.match(
    replayabilityIssues(
      sourceResult({ degenerationRerolls: [{ round: 1, limitKind: "max-output-tokens" }] }),
      TRANSCRIPT,
      { rescore: true },
    ).join("\n"),
    /1 degeneration reroll\(s\)/,
  );
});
