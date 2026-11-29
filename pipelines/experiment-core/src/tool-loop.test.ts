import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  AGENT_TOOL_DEFINITIONS,
  AgentToolDispatcher,
  GREEN_MISSING_OUTPUTS,
  AgentToolInfrastructureError,
} from "./agent-tools.js";
import {
  LlmProviderTerminalError,
  type Llm,
  type LlmChatMessage,
  type LlmChatTurn,
  type LlmToolCall,
  type LlmToolDefinition,
} from "./llm.js";
import { toolCallsOf } from "./llm.js";
import {
  TOOL_LOOP_EMPTY_ASSISTANT,
  TOOL_LOOP_REMINDER,
  TOOL_LOOP_REMINDER_WITHOUT_FINISH,
  createToolLoopProgress,
  runToolLoop,
  toolLoopEngineResult,
} from "./tool-loop.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface RecordedRequest {
  messages: string[];
  tools: string;
  label: string;
  promptCacheKey: string | undefined;
}

type Script = Array<LlmChatTurn | Error | ((count: number) => LlmChatTurn)>;

function fakeLlm(script: Script): { llm: Llm; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fn = (async () => {
    throw new Error("Einzelschuss im Agentenmodus nicht erwartet");
  }) as unknown as Llm;
  fn.chat = async (
    messages: readonly LlmChatMessage[],
    tools: readonly LlmToolDefinition[],
    label: string,
    options?: { promptCacheKey?: string },
  ) => {
    // Serialisiert bei Aufruf aufzeichnen: spätere Mutationen des Verlaufs fielen sonst nicht auf.
    requests.push({
      messages: messages.map((message) => JSON.stringify(message)),
      tools: JSON.stringify(tools),
      label,
      promptCacheKey: options?.promptCacheKey,
    });
    const next = script.shift();
    if (next === undefined) throw new Error("Skript erschöpft");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(requests.length) : next;
  };
  return { llm: fn, requests };
}

let callId = 0;
function toolTurn(
  calls: Array<[string, unknown]>,
  usage: unknown = { prompt_tokens: 10, completion_tokens: 2 },
): LlmChatTurn {
  return {
    content: "",
    toolCalls: calls.map(([name, args]): LlmToolCall => {
      callId += 1;
      return {
        id: `call_${callId}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      };
    }),
    finishReason: "tool_calls",
    limitKind: null,
    usage,
  };
}

function textTurn(content: string): LlmChatTurn {
  return { content, toolCalls: [], finishReason: "stop", limitKind: null, usage: null };
}

function setup(
  budgetM = 3,
  checkBudgetN?: number,
): { dispatcher: AgentToolDispatcher; ws: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tool-loop-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  let testRuns = 0;
  return {
    ws: root,
    dispatcher: new AgentToolDispatcher({
      workspace: root,
      writeRejection: (rel) => (rel === "src/a.ts" ? null : "keine Zieldatei"),
      protectedFiles: new Set(),
      maxOutputChars: 20_000,
      budgetM,
      ...(checkBudgetN === undefined ? {} : { checkBudgetN }),
      runTypecheck: async () => ({ ok: true, output: "" }),
      runTests: async () => {
        testRuns += 1;
        return { ok: testRuns > 1, numPassed: testRuns, numFailed: 0, output: `lauf ${testRuns}` };
      },
    }),
  };
}

test("lesen, schreiben, testen, finish endet mit finished", async () => {
  const { dispatcher, ws } = setup();
  const { llm, requests } = fakeLlm([
    toolTurn([["read_file", { path: "src/a.ts" }]], { cost: 0.25 }),
    toolTurn([["write_file", { path: "src/a.ts", content: "export const a = 2;\n" }]], {
      cost: 0.5,
    }),
    toolTurn([["run_tests", {}]]),
    toolTurn([["finish", { summary: "erledigt" }]]),
  ]);
  const result = await runToolLoop({
    llm,
    system: "SYS",
    initial: "START",
    dispatcher,
    budgetN: 10,
    maxOutputChars: 20_000,
    labelPrefix: "job",
    promptCacheKey: "k1",
  });
  assert.equal(result.endReason, "finished");
  assert.equal(result.turns, 4);
  assert.equal(result.summary, "erledigt");
  assert.equal(result.costUsd, 0.75);
  assert.equal(result.stats.usedM, 1);
  assert.deepEqual(result.stats.writtenFiles, ["src/a.ts"]);
  assert.equal(fs.readFileSync(path.join(ws, "src", "a.ts"), "utf8"), "export const a = 2;\n");
  assert.deepEqual(
    requests.map((request) => request.label),
    ["job#1", "job#2", "job#3", "job#4"],
  );
  assert.ok(requests.every((request) => request.promptCacheKey === "k1"));
  assert.equal(result.transcript.length, 4);
  assert.equal(result.transcript[2]!.toolCalls[0]!.name, "run_tests");
});

test("das Nachrichten-Präfix bleibt über alle Turns byteidentisch", async () => {
  const { dispatcher } = setup(1);
  const { llm, requests } = fakeLlm([
    toolTurn([["list_files", { path: "." }]]),
    toolTurn([["run_tests", {}]]),
    textTurn("Ich denke nach."),
    toolTurn([
      ["run_tests", {}],
      ["edit_file", { path: "src/a.ts", search: "1", replace: "3" }],
    ]),
    toolTurn([["finish", {}]]),
  ]);
  const result = await runToolLoop({
    llm,
    system: "SYS",
    initial: "START",
    dispatcher,
    budgetN: 10,
    maxOutputChars: 20_000,
  });
  assert.equal(result.endReason, "finished");
  assert.equal(requests.length, 5);
  const tools = JSON.stringify(AGENT_TOOL_DEFINITIONS);
  for (const [index, request] of requests.entries()) {
    assert.equal(request.tools, tools, `Werkzeugliste in Turn ${index + 1}`);
    if (index === 0) continue;
    const previous = requests[index - 1]!;
    assert.ok(request.messages.length > previous.messages.length);
    assert.deepEqual(
      request.messages.slice(0, previous.messages.length),
      previous.messages,
      `Präfix von Turn ${index + 1}`,
    );
  }
  assert.deepEqual(requests[0]!.messages, [
    JSON.stringify({ role: "system", content: "SYS" }),
    JSON.stringify({ role: "user", content: "START" }),
  ]);
  const last = requests[4]!.messages.map((message) => JSON.parse(message) as LlmChatMessage);
  assert.ok(last.some((message) => message.content === TOOL_LOOP_REMINDER));
  const toolReplies = last.filter((message) => message.role === "tool").map((m) => m.content);
  assert.match(String(toolReplies[1]), /verbleibende Testläufe 0/);
  assert.match(String(toolReplies[2]), /^Fehler: Testbudget erschöpft/);
  assert.ok(!requests[0]!.messages.join("").includes("Testl"));
});

test("Budget N begrenzt die Turns", async () => {
  const { dispatcher } = setup();
  const { llm } = fakeLlm([
    toolTurn([["list_files", { path: "." }]]),
    toolTurn([["list_files", { path: "src" }]]),
    toolTurn([["list_files", { path: "." }]]),
  ]);
  const result = await runToolLoop({
    llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 2,
    maxOutputChars: 100,
  });
  assert.equal(result.endReason, "budget-n");
  assert.equal(result.turns, 2);
  const engine = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 3,
    finalEvaluation: {
      kind: "assertion",
      pass: false,
      numTests: 2,
      numPassed: 1,
      numFailed: 1,
      failures: ["x"],
    },
  });
  assert.deepEqual(engine.budget, { usedN: 2, usedM: 0, nSaturated: true, mSaturated: false });
  assert.equal(engine.failureReason, "assertion-fail");
  assert.equal(engine.outcome.pass, false);
  assert.equal(engine.rounds.length, 1);
});

test("zwei Turns ohne Werkzeugaufruf beenden nach einer Erinnerung", async () => {
  const { dispatcher } = setup();
  const { llm, requests } = fakeLlm([textTurn("a"), textTurn("b")]);
  const result = await runToolLoop({
    llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 10,
    maxOutputChars: 100,
  });
  assert.equal(result.endReason, "no-tool-call");
  assert.equal(result.turns, 2);
  assert.equal(result.noToolCallTurns, 2);
  assert.equal(JSON.parse(requests[1]!.messages.at(-1)!).content, TOOL_LOOP_REMINDER);
});

test("Providerabbruch und Infrastrukturfehler enden mit error", async () => {
  const provider = await runToolLoop({
    llm: fakeLlm([new LlmProviderTerminalError("Filter", "content_filter")]).llm,
    system: "S",
    initial: "I",
    dispatcher: setup().dispatcher,
    budgetN: 5,
    maxOutputChars: 100,
  });
  assert.equal(provider.endReason, "error");
  assert.equal(provider.terminalKind, "provider-terminal");
  const engine = toolLoopEngineResult(provider, { budgetN: 5, budgetM: 3, finalEvaluation: null });
  assert.equal(engine.terminalKind, "provider-terminal");
  assert.equal(engine.outcome.pass, false);

  const broken = new AgentToolDispatcher({
    workspace: setup().ws,
    writeRejection: () => null,
    protectedFiles: new Set(),
    maxOutputChars: 100,
    budgetM: 1,
    runTypecheck: async () => {
      throw new AgentToolInfrastructureError("tsc fehlt");
    },
    runTests: async () => ({ ok: true, numPassed: 0, numFailed: 0, output: "" }),
  });
  const infra = await runToolLoop({
    llm: fakeLlm([toolTurn([["run_typecheck", {}]])]).llm,
    system: "S",
    initial: "I",
    dispatcher: broken,
    budgetN: 5,
    maxOutputChars: 100,
  });
  assert.equal(infra.endReason, "error");
  assert.equal(infra.terminalKind, "infrastructure-error");
  assert.equal(infra.error, "tsc fehlt");

  await assert.rejects(
    runToolLoop({
      llm: fakeLlm([new Error("Programmfehler")]).llm,
      system: "S",
      initial: "I",
      dispatcher: setup().dispatcher,
      budgetN: 5,
      maxOutputChars: 100,
    }),
    /Programmfehler/,
  );
});

test("bestandene Abschlussbewertung wird als Assertion-Runde abgebildet", async () => {
  const { dispatcher } = setup();
  const loop = await runToolLoop({
    llm: fakeLlm([toolTurn([["finish", {}]])]).llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 5,
    maxOutputChars: 100,
  });
  const engine = toolLoopEngineResult(loop, {
    budgetN: 5,
    budgetM: 3,
    finalEvaluation: {
      kind: "assertion",
      pass: true,
      numTests: 2,
      numPassed: 2,
      numFailed: 0,
      failures: [],
    },
  });
  assert.equal(engine.outcome.pass, true);
  assert.equal(engine.failureReason, null);
  assert.deepEqual(engine.rounds, [
    { round: 1, klasse: "assertion", pass: true, details: undefined },
  ]);

  const staticFail = toolLoopEngineResult(loop, {
    budgetN: 5,
    budgetM: 3,
    finalEvaluation: { kind: "static", errorKind: "typecheck", message: "TS2322" },
  });
  assert.equal(staticFail.failureReason, "typecheck");
  assert.equal(staticFail.outcome.assertionPhaseReached, false);
});

test("leere oder gedeckelte Antwort ohne Werkzeug erhält einen Platzhalter statt content null", async () => {
  const { dispatcher } = setup();
  const capped: LlmChatTurn = {
    content: "",
    toolCalls: [],
    finishReason: "length",
    limitKind: "max-output-tokens",
    usage: null,
  };
  const { llm, requests } = fakeLlm([capped, toolTurn([["finish", {}]])]);
  const result = await runToolLoop({
    llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 2,
    maxOutputChars: 100,
  });
  const assistant = JSON.parse(requests[1]!.messages[2]!) as LlmChatMessage;
  assert.deepEqual(assistant, { role: "assistant", content: TOOL_LOOP_EMPTY_ASSISTANT });
  assert.equal(result.endReason, "finished");
  assert.equal(result.firstTurnCapped, true);
  const engine = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 3,
    finalEvaluation: {
      kind: "assertion",
      pass: true,
      numTests: 1,
      numPassed: 1,
      numFailed: 0,
      failures: [],
    },
  });
  // finish im letzten erlaubten Turn sättigt N nicht.
  assert.equal(engine.budget.nSaturated, false);
  assert.deepEqual(
    [engine.degeneration.capsTotal, engine.degeneration.capsInitial, engine.degeneration.capsFolge],
    [1, 1, 0],
  );
});

test("capsInitial zählt nur einen Deckel im ersten Turn", async () => {
  const { dispatcher } = setup();
  const cappedTool = {
    ...toolTurn([["list_files", { path: "." }]]),
    limitKind: "max-output-tokens" as const,
  };
  const loop = await runToolLoop({
    llm: fakeLlm([
      toolTurn([["list_files", { path: "." }]]),
      cappedTool,
      toolTurn([["finish", {}]]),
    ]).llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 5,
    maxOutputChars: 100,
  });
  const engine = toolLoopEngineResult(loop, { budgetN: 5, budgetM: 3, finalEvaluation: null });
  assert.equal(engine.degeneration.capsInitial, 0);
  assert.equal(engine.degeneration.capsFolge, 1);
});

test("fehlende Tool-Call-IDs werden turnübergreifend eindeutig vergeben", async () => {
  const { dispatcher } = setup();
  const withoutId = (turn: LlmChatTurn): LlmChatTurn => ({
    ...turn,
    toolCalls: turn.toolCalls.map((call) => ({ ...call, id: "" })),
  });
  const { llm, requests } = fakeLlm([
    withoutId(
      toolTurn([
        ["list_files", { path: "." }],
        ["list_files", { path: "src" }],
      ]),
    ),
    withoutId(toolTurn([["finish", {}]])),
  ]);
  await runToolLoop({
    llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 5,
    maxOutputChars: 100,
  });
  const ids = requests[1]!.messages
    .map((message) => JSON.parse(message) as LlmChatMessage)
    .filter((message) => message.role === "tool")
    .map((message) => (message as { tool_call_id: string }).tool_call_id);
  assert.deepEqual(ids, ["call_1_0", "call_1_1"]);
});

test("toolCallsOf übernimmt Objekt-Argumente als JSON", () => {
  assert.deepEqual(
    toolCallsOf({
      tool_calls: [
        { type: "function", function: { name: "read_file", arguments: { path: "a.ts" } } },
      ],
    }),
    [{ id: "", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
  );
});

test("übergebener Fortschritt hält Transkript und Zähler auch bei einer Exception", async () => {
  const { dispatcher } = setup();
  const progress = createToolLoopProgress();
  await assert.rejects(
    runToolLoop({
      llm: fakeLlm([
        toolTurn([["list_files", { path: "." }]], { cost: 0.1 }),
        new Error("Netz weg"),
      ]).llm,
      system: "S",
      initial: "I",
      dispatcher,
      budgetN: 5,
      maxOutputChars: 100,
      progress,
    }),
    /Netz weg/,
  );
  assert.equal(progress.turns, 2);
  assert.equal(progress.transcript.length, 1);
  assert.equal(progress.costUsd, 0.1);
});

const PASSING_EVALUATION = {
  kind: "assertion" as const,
  pass: true,
  numTests: 1,
  numPassed: 1,
  numFailed: 0,
  failures: [],
};

function roundsLoop(
  dispatcher: AgentToolDispatcher,
  script: Script,
  budgetN: number,
  maxTurns = 20,
) {
  const fake = fakeLlm(script);
  return runToolLoop({
    llm: fake.llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN,
    checkRounds: { maxTurns },
    maxOutputChars: 1000,
  }).then((result) => ({ result, requests: fake.requests }));
}

function lastToolOutput(request: RecordedRequest): string {
  return JSON.parse(request.messages.at(-1)!).content;
}

const write = (content: string): [string, unknown] => ["write_file", { path: "src/a.ts", content }];

test("Prüfrunden: Typecheck und Tests auf demselben Stand sind eine Prüfrunde", async () => {
  const { dispatcher } = setup(3, 4);
  const { result, requests } = await roundsLoop(
    dispatcher,
    [
      toolTurn([write("export const a = 2;\n")]),
      toolTurn([["run_typecheck", {}]]),
      toolTurn([["run_tests", {}]]),
      toolTurn([["run_tests", { filter: "x" }]]),
      toolTurn([["finish", {}]]),
    ],
    4,
  );
  assert.equal(result.endReason, "finished");
  assert.equal(result.stats.usedChecks, 1);
  assert.equal(result.stats.usedM, 2);
  assert.match(
    lastToolOutput(requests[2]),
    /^Prüfrunde 1\/4 · verbleibende Prüfrunden 3\nTypecheck ohne Fehler/,
  );
  assert.match(
    lastToolOutput(requests[3]),
    /^Prüfrunde 1\/4 \(gleicher Stand\) · verbleibende Prüfrunden 3\nTestlauf 1\/3: /,
  );
  assert.match(lastToolOutput(requests[4]), /^Prüfrunde 1\/4 \(gleicher Stand\)/);
  const engine = toolLoopEngineResult(result, {
    budgetN: 4,
    budgetM: 3,
    finalEvaluation: PASSING_EVALUATION,
  });
  assert.deepEqual(engine.budget, { usedN: 1, usedM: 2, nSaturated: false, mSaturated: false });
});

test("Prüfrunden: ein Schreibvorgang zwischen zwei Prüfaufrufen eröffnet eine zweite Runde", async () => {
  const { dispatcher } = setup(3, 4);
  const { result, requests } = await roundsLoop(
    dispatcher,
    [
      toolTurn([["run_typecheck", {}]]),
      toolTurn([write("export const a = 2;\n")]),
      toolTurn([["run_tests", {}]]),
      toolTurn([write("export const a = 2;\n")]),
      toolTurn([["run_typecheck", {}]]),
      toolTurn([["finish", {}]]),
    ],
    4,
  );
  assert.equal(result.stats.usedChecks, 2);
  assert.match(
    lastToolOutput(requests[3]),
    /^Prüfrunde 2\/4 · verbleibende Prüfrunden 2\nTestlauf/,
  );
  // Inhaltsgleicher Schreibvorgang ändert den Stand nicht.
  assert.match(lastToolOutput(requests[5]), /^Prüfrunde 2\/4 \(gleicher Stand\)/);
});

test("Prüfrunden: abgelehnte Schreibversuche eröffnen keine Runde", async () => {
  const { dispatcher } = setup(3, 4);
  const { result } = await roundsLoop(
    dispatcher,
    [
      toolTurn([["run_typecheck", {}]]),
      toolTurn([["write_file", { path: "src/b.ts", content: "x" }]]),
      toolTurn([["edit_file", { path: "src/a.ts", search: "fehlt", replace: "y" }]]),
      toolTurn([["run_typecheck", {}]]),
      toolTurn([["finish", {}]]),
    ],
    4,
  );
  assert.equal(result.stats.usedChecks, 1);
  assert.equal(result.stats.rejectedWrites, 1);
});

test("Prüfrunden: abgelehntes run_tests bei erschöpftem Testbudget verbraucht keine Prüfrunde", async () => {
  const { dispatcher } = setup(0, 3);
  const { result, requests } = await roundsLoop(
    dispatcher,
    [toolTurn([["run_tests", {}]]), toolTurn([["finish", {}]])],
    3,
  );
  assert.equal(result.endReason, "finished");
  assert.equal(result.stats.usedChecks, 0);
  assert.equal(result.stats.usedM, 0);
  assert.match(lastToolOutput(requests[1]), /^Fehler: Testbudget erschöpft/);
});

test("Prüfrunden: nach Erschöpfung sind Schreibvorgänge gesperrt, Prüfen bleibt erlaubt", async () => {
  const { dispatcher, ws } = setup(3, 2);
  const { result, requests } = await roundsLoop(
    dispatcher,
    [
      toolTurn([write("export const a = 2;\n"), ["run_typecheck", {}]]),
      toolTurn([write("export const a = 3;\n"), ["run_tests", {}]]),
      toolTurn([
        write("export const a = 4;\n"),
        ["edit_file", { path: "src/a.ts", search: "3", replace: "5" }],
      ]),
      toolTurn([["run_tests", {}]]),
      toolTurn([["finish", {}]]),
    ],
    2,
  );
  // Der zweite Testlauf ist grün, der Harness-Typecheck ok: Grün-Stopp statt finish.
  assert.equal(result.endReason, "green");
  assert.equal(result.turns, 4);
  assert.equal(result.stats.usedChecks, 2);
  assert.equal(result.stats.usedM, 2);
  assert.equal(result.stats.writesAfterCheckBudget, 2);
  assert.equal(result.stats.rejectedWrites, 0);
  assert.equal(fs.readFileSync(path.join(ws, "src", "a.ts"), "utf8"), "export const a = 3;\n");
  assert.equal(
    lastToolOutput(requests[3]),
    "Fehler: Prüfbudget erschöpft, keine weiteren Änderungen; rufe finish auf oder prüfe den aktuellen Stand.",
  );
  assert.equal(requests.length, 4);
  assert.match(
    result.transcript[3]!.toolCalls[0]!.output,
    /^Prüfrunde 2\/2 \(gleicher Stand\) · verbleibende Prüfrunden 0\nTestlauf 2\/3: /,
  );
  const engine = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 3,
    finalEvaluation: PASSING_EVALUATION,
  });
  assert.deepEqual(engine.budget, { usedN: 2, usedM: 2, nSaturated: true, mSaturated: false });
});

test("Prüfrunden: agentMaxTurns begrenzt die Turns unabhängig von budgetN", async () => {
  const { dispatcher } = setup(3, 2);
  const { result } = await roundsLoop(
    dispatcher,
    [
      toolTurn([["list_files", { path: "." }]]),
      toolTurn([["read_file", { path: "src/a.ts" }]]),
      toolTurn([["grep", { pattern: "a" }]]),
      toolTurn([["list_files", { path: "src" }]]),
    ],
    2,
    3,
  );
  assert.equal(result.endReason, "max-turns");
  assert.equal(result.turns, 3);
  assert.equal(result.stats.usedChecks, 0);
  const engine = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 3,
    finalEvaluation: PASSING_EVALUATION,
  });
  assert.deepEqual(engine.budget, { usedN: 0, usedM: 0, nSaturated: false, mSaturated: false });
});

test("Modus turns: run_typecheck zählt keine Prüfrunde und Ausgaben bleiben unverändert", async () => {
  const { dispatcher } = setup();
  const { llm, requests } = fakeLlm([
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  const result = await runToolLoop({
    llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 5,
    maxOutputChars: 1000,
  });
  assert.equal(result.endReason, "finished");
  assert.equal("usedChecks" in result.stats, false);
  assert.equal("writesAfterCheckBudget" in result.stats, false);
  assert.equal(JSON.parse(requests[1].messages.at(-1)!).content, "Typecheck ohne Fehler");
  assert.match(JSON.parse(requests[2].messages.at(-1)!).content, /^Testlauf 1\/3: /);
});

function greenSetup(
  options: {
    typecheckOk?: boolean;
    typecheckSequence?: boolean[];
    checkBudgetN?: number;
    required?: string[];
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tool-loop-green-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  const calls = { typecheck: 0, tests: 0 };
  const dispatcher = new AgentToolDispatcher({
    workspace: root,
    writeRejection: (rel) => (rel === "src/a.ts" || rel === "src/b.ts" ? null : "keine Zieldatei"),
    protectedFiles: new Set(),
    maxOutputChars: 20_000,
    budgetM: 5,
    ...(options.checkBudgetN === undefined ? {} : { checkBudgetN: options.checkBudgetN }),
    runTypecheck: async () => {
      calls.typecheck += 1;
      const ok = options.typecheckSequence?.[calls.typecheck - 1] ?? options.typecheckOk ?? true;
      return !ok ? { ok: false, output: "src/a.ts(1,1): error TS2322" } : { ok: true, output: "" };
    },
    runTests: async () => {
      calls.tests += 1;
      return { ok: true, numPassed: 2, numFailed: 0, output: "" };
    },
    ...(options.required
      ? {
          missingOutputs: () =>
            options.required!.filter((file) => !dispatcher.stats.writtenFiles.includes(file)),
        }
      : {}),
  });
  return { dispatcher, calls };
}

async function greenLoop(dispatcher: AgentToolDispatcher, script: Script) {
  const fake = fakeLlm(script);
  const result = await runToolLoop({
    llm: fake.llm,
    system: "S",
    initial: "I",
    dispatcher,
    budgetN: 10,
    maxOutputChars: 20_000,
  });
  return { result, requests: fake.requests };
}

test("Grün-Stopp: Tests grün nach ok-Typecheck auf demselben Stand beenden den Lauf", async () => {
  const { dispatcher, calls } = greenSetup();
  const { result } = await greenLoop(dispatcher, [
    toolTurn([write("export const a = 2;\n")]),
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "green");
  assert.equal(result.turns, 3);
  assert.deepEqual(result.greenStop, { turn: 3, usedM: 1 });
  assert.equal(calls.typecheck, 1);
  assert.equal(result.stats.autoTypechecks, undefined);
  const engine = toolLoopEngineResult(result, {
    budgetN: 3,
    budgetM: 5,
    finalEvaluation: PASSING_EVALUATION,
  });
  assert.equal(engine.budget.nSaturated, false);
  assert.equal(engine.outcome.pass, true);
});

test("Grün-Stopp: ohne Typecheck auf dem Stand prüft der Harness selbst und beendet bei ok", async () => {
  const { dispatcher, calls } = greenSetup({ checkBudgetN: 3 });
  const { result } = await greenLoop(dispatcher, [
    toolTurn([["run_typecheck", {}]]),
    toolTurn([write("export const a = 2;\n")]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "green");
  assert.deepEqual(result.greenStop, { turn: 3, usedChecks: 2, usedM: 1 });
  assert.equal(calls.typecheck, 2);
  assert.equal(result.stats.autoTypechecks, 1);
  // Der Harness-Typecheck verbraucht keine Prüfrunde.
  assert.equal(result.stats.usedChecks, 2);
  assert.equal(result.stats.calls.run_typecheck, 1);
  assert.deepEqual(result.transcript[2]!.toolCalls[0]!.autoTypecheck, { ok: true, output: "" });
});

test("Grün-Stopp: fehlerhafter Harness-Typecheck beendet nicht und erscheint in der Antwort", async () => {
  const { dispatcher } = greenSetup({ typecheckOk: false });
  const { result, requests } = await greenLoop(dispatcher, [
    toolTurn([["run_tests", {}]]),
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "finished");
  assert.equal(result.greenStop, undefined);
  const reply = lastToolOutput(requests[1]!);
  assert.match(reply, /^Testlauf 1\/5: bestanden/);
  assert.match(reply, /Hinweis: Tests grün, Typecheck mit Fehlern\. Typecheck \(vom Harness/);
  assert.match(reply, /TS2322/);
  assert.equal(result.transcript[0]!.toolCalls[0]!.autoTypecheck?.ok, false);
});

test("Grün-Stopp: ok-Typecheck nach grünen Tests auf demselben Stand beendet den Lauf", async () => {
  // Harness-Typecheck schlägt fehl (erster Aufruf), der spätere des Modells nicht.
  const { dispatcher } = greenSetup({ checkBudgetN: 3, typecheckSequence: [false, true] });
  const { result } = await greenLoop(dispatcher, [
    toolTurn([["run_tests", {}]]),
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "green");
  assert.deepEqual(result.greenStop, { turn: 2, usedChecks: 1, usedM: 1 });
});

test("Grün-Stopp: eine Änderung zwischen Tests und Typecheck verhindert das Ende", async () => {
  const { dispatcher } = greenSetup({ typecheckSequence: [false, true] });
  const { result } = await greenLoop(dispatcher, [
    toolTurn([["run_tests", {}]]),
    toolTurn([write("export const a = 2;\n")]),
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "finished");
  assert.equal(result.turns, 4);
});

test("Grün-Stopp: gefilterte grüne Testläufe zählen nie", async () => {
  const { dispatcher, calls } = greenSetup();
  const { result } = await greenLoop(dispatcher, [
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["run_tests", { filter: "rendert" }]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "finished");
  assert.equal(calls.tests, 1);
});

test("Grün-Stopp: weitere Aufrufe im selben Turn werden nicht ausgeführt", async () => {
  const { dispatcher, calls } = greenSetup();
  const { result } = await greenLoop(dispatcher, [
    toolTurn([
      ["run_typecheck", {}],
      ["run_tests", {}],
      write("export const a = 9;\n"),
      ["run_tests", {}],
      ["finish", {}],
    ]),
  ]);
  assert.equal(result.endReason, "green");
  assert.equal(result.turns, 1);
  assert.equal(calls.tests, 1);
  assert.equal(result.transcript[0]!.toolCalls.length, 2);
  assert.equal(result.transcript[0]!.skippedAfterGreen, 3);
  assert.deepEqual(result.stats.writtenFiles, []);
});

test("Grün-Stopp: fehlende Zieldateien verhindern das Ende, bis sie geschrieben sind", async () => {
  const { dispatcher } = greenSetup({ required: ["src/a.ts", "src/b.ts"] });
  const { result, requests } = await greenLoop(dispatcher, [
    toolTurn([write("export const a = 2;\n")]),
    toolTurn([["run_typecheck", {}]]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["run_typecheck", {}]]),
    toolTurn([write("export const a = 3;\n")]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.equal(result.endReason, "finished");
  const hint = `${GREEN_MISSING_OUTPUTS} src/b.ts`;
  assert.equal(
    lastToolOutput(requests[3]!),
    `Testlauf 1/5: bestanden · 2 bestanden · 0 fehlgeschlagen · verbleibende Testläufe 4\n${hint}`,
  );
  assert.equal(lastToolOutput(requests[4]!), `Typecheck ohne Fehler\n${hint}`);
  assert.match(lastToolOutput(requests[6]!), new RegExp(`\\n${hint.replace(/[()]/g, "\\$&")}$`));
  assert.equal(result.transcript[5]!.toolCalls[0]!.autoTypecheck?.ok, true);
});

test("Grün-Stopp: nach Schreiben der fehlenden Zieldatei endet der nächste grüne Stand", async () => {
  const { dispatcher } = greenSetup({ required: ["src/a.ts", "src/b.ts"] });
  const { result, requests } = await greenLoop(dispatcher, [
    toolTurn([write("export const a = 2;\n")]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["write_file", { path: "src/b.ts", content: "export const b = 1;\n" }]]),
    toolTurn([["run_tests", {}]]),
    toolTurn([["finish", {}]]),
  ]);
  assert.match(lastToolOutput(requests[2]!), /es fehlen noch Zieldateien .*: src\/b\.ts/);
  assert.equal(result.endReason, "green");
  assert.deepEqual(result.greenStop, { turn: 4, usedM: 2 });
});

const FAILING_EVALUATION = {
  kind: "assertion" as const,
  pass: false,
  numTests: 2,
  numPassed: 1,
  numFailed: 1,
  failures: ["x"],
};

function autoStopSetup(options: { checkBudgetN: number; budgetM: number; testsPass?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tool-loop-auto-stop-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  return new AgentToolDispatcher({
    workspace: root,
    writeRejection: (rel) => (rel === "src/a.ts" ? null : "keine Zieldatei"),
    protectedFiles: new Set(),
    maxOutputChars: 20_000,
    budgetM: options.budgetM,
    checkBudgetN: options.checkBudgetN,
    withoutFinish: true,
    runTypecheck: async () => ({ ok: true, output: "" }),
    runTests: async () =>
      options.testsPass
        ? { ok: true, numPassed: 2, numFailed: 0, output: "" }
        : { ok: false, numPassed: 1, numFailed: 1, output: "rot" },
  });
}

test("without finish tool: the tool list has no finish and a finish call is an invalid call", async () => {
  const dispatcher = autoStopSetup({ checkBudgetN: 3, budgetM: 3 });
  const { result, requests } = await roundsLoop(
    dispatcher,
    [toolTurn([["finish", { summary: "fertig" }]]), toolTurn([["list_files", { path: "." }]])],
    3,
    2,
  );
  const names = (JSON.parse(requests[0]!.tools) as LlmToolDefinition[]).map(
    (definition) => definition.function.name,
  );
  assert.deepEqual(names, [
    "list_files",
    "read_file",
    "grep",
    "write_file",
    "edit_file",
    "run_typecheck",
    "run_tests",
  ]);
  assert.equal(requests[1]!.tools, requests[0]!.tools);
  assert.equal(
    lastToolOutput(requests[1]!),
    'Fehler: unbekanntes Werkzeug "finish". Verfügbar: list_files, read_file, grep, write_file, edit_file, run_typecheck, run_tests',
  );
  assert.equal(result.stats.invalidCalls, 1);
  assert.equal("finish" in result.stats.calls, false);
  assert.equal(result.summary, null);
  assert.equal(result.endReason, "max-turns");
});

test("without finish tool: the run ends budget-n after the turn that spends the last check round", async () => {
  const dispatcher = autoStopSetup({ checkBudgetN: 2, budgetM: 5 });
  const { result, requests } = await roundsLoop(
    dispatcher,
    [
      toolTurn([write("export const a = 2;\n"), ["run_tests", {}]]),
      toolTurn([["read_file", { path: "src/a.ts" }]]),
      toolTurn([
        write("export const a = 3;\n"),
        ["run_typecheck", {}],
        write("export const a = 4;\n"),
      ]),
      toolTurn([["run_tests", {}]]),
    ],
    2,
  );
  assert.equal(result.endReason, "budget-n");
  assert.equal(result.turns, 3);
  assert.equal(requests.length, 3);
  assert.equal(result.stats.usedChecks, 2);
  assert.equal(result.stats.usedM, 1);
  assert.equal(result.stats.writesAfterCheckBudget, 1);
  assert.equal(
    result.transcript[2]!.toolCalls[2]!.output,
    "Fehler: Prüfbudget erschöpft, keine weiteren Änderungen möglich.",
  );
  const engine = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 5,
    finalEvaluation: FAILING_EVALUATION,
  });
  assert.deepEqual(engine.budget, { usedN: 2, usedM: 1, nSaturated: true, mSaturated: false });
  assert.equal(engine.outcome.pass, false);
  assert.equal(engine.outcome.note, "Budget n nach Assertion-Fail erschöpft");
  assert.equal(engine.failureReason, "assertion-fail");
  const passed = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 5,
    finalEvaluation: PASSING_EVALUATION,
  });
  assert.equal(passed.outcome.pass, true);
  assert.equal("note" in passed.outcome, false);
});

test("without finish tool: the run ends budget-m after the turn that spends the last test run", async () => {
  const dispatcher = autoStopSetup({ checkBudgetN: 5, budgetM: 1 });
  const { result, requests } = await roundsLoop(
    dispatcher,
    [
      toolTurn([write("export const a = 2;\n"), ["run_typecheck", {}]]),
      toolTurn([
        ["run_tests", {}],
        ["run_tests", {}],
      ]),
      toolTurn([write("export const a = 3;\n")]),
    ],
    5,
  );
  assert.equal(result.endReason, "budget-m");
  assert.equal(result.turns, 2);
  assert.equal(requests.length, 2);
  assert.equal(result.stats.usedChecks, 1);
  assert.equal(result.stats.usedM, 1);
  assert.equal(
    result.transcript[1]!.toolCalls[1]!.output,
    "Fehler: Testbudget erschöpft (1 von 1 Testläufen verbraucht), keine weiteren Testläufe möglich.",
  );
  const engine = toolLoopEngineResult(result, {
    budgetN: 5,
    budgetM: 1,
    finalEvaluation: FAILING_EVALUATION,
  });
  assert.deepEqual(engine.budget, { usedN: 1, usedM: 1, nSaturated: false, mSaturated: true });
  assert.equal(engine.outcome.note, "Budget m nach Assertion-Fail erschöpft");
  const staticFail = toolLoopEngineResult(result, {
    budgetN: 5,
    budgetM: 1,
    finalEvaluation: {
      kind: "static",
      errorKind: "type-error",
      message: "TS2322",
      details: { unexpectedFiles: [] },
    },
  });
  assert.equal(staticFail.outcome.note, "Budget m vor Assertion-Phase erschöpft");
  assert.equal(staticFail.failureReason, "type-error");
});

test("without finish tool: check rounds take precedence when both budgets are used up", async () => {
  const dispatcher = autoStopSetup({ checkBudgetN: 1, budgetM: 1 });
  const { result } = await roundsLoop(dispatcher, [toolTurn([["run_tests", {}]])], 1);
  assert.equal(result.endReason, "budget-n");
  assert.equal(result.turns, 1);
});

test("without finish tool: green on the last check round and test run still ends green", async () => {
  const dispatcher = autoStopSetup({ checkBudgetN: 1, budgetM: 1, testsPass: true });
  const { result } = await roundsLoop(
    dispatcher,
    [toolTurn([write("export const a = 2;\n"), ["run_tests", {}]])],
    1,
  );
  assert.equal(result.endReason, "green");
  assert.deepEqual(result.greenStop, { turn: 1, usedChecks: 1, usedM: 1 });
  const engine = toolLoopEngineResult(result, {
    budgetN: 1,
    budgetM: 1,
    finalEvaluation: PASSING_EVALUATION,
  });
  assert.equal(engine.outcome.pass, true);
});

test("without finish tool: the reminder does not name finish, a second text turn ends no-tool-call", async () => {
  const dispatcher = autoStopSetup({ checkBudgetN: 3, budgetM: 3 });
  const { result, requests } = await roundsLoop(
    dispatcher,
    [textTurn("a"), toolTurn([["list_files", { path: "." }]]), textTurn("b"), textTurn("c")],
    3,
  );
  assert.equal(result.endReason, "no-tool-call");
  assert.equal(result.turns, 4);
  assert.equal(
    JSON.parse(requests[1]!.messages.at(-1)!).content,
    TOOL_LOOP_REMINDER_WITHOUT_FINISH,
  );
  assert.equal(
    TOOL_LOOP_REMINDER_WITHOUT_FINISH,
    "Bitte arbeite mit den Werkzeugen weiter (list_files, read_file, grep, write_file, edit_file, run_typecheck, run_tests). Der Lauf endet von selbst, sobald Typecheck und alle Bewertungstests auf demselben Stand grün sind.",
  );
  assert.ok(requests.every((request) => !request.messages.join("").includes("finish")));
});

test("with the finish tool the loop does not end on a used-up budget", async () => {
  const { dispatcher } = setup(1, 1);
  const { result, requests } = await roundsLoop(
    dispatcher,
    [toolTurn([["run_tests", {}]]), toolTurn([["finish", {}]])],
    1,
  );
  assert.equal(result.endReason, "finished");
  assert.equal(result.turns, 2);
  assert.equal(JSON.parse(requests[0]!.tools).length, 8);
});

test("test budget states: used-up filtered runs do not end the run with budget-m", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tool-loop-test-states-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  const runs: Array<string | undefined> = [];
  const dispatcher = new AgentToolDispatcher({
    workspace: root,
    writeRejection: (rel) => (rel === "src/a.ts" ? null : "keine Zieldatei"),
    protectedFiles: new Set(),
    maxOutputChars: 20_000,
    budgetM: 1,
    checkBudgetN: 2,
    withoutFinish: true,
    testBudgetStates: true,
    runTypecheck: async () => ({ ok: true, output: "" }),
    runTests: async (filter) => {
      runs.push(filter);
      return { ok: false, numPassed: 1, numFailed: 1, output: "rot" };
    },
  });
  const { result } = await roundsLoop(
    dispatcher,
    [
      toolTurn([write("export const a = 2;\n"), ["run_tests", { filter: "x" }]]),
      toolTurn([["run_tests", { filter: "y" }]]),
      toolTurn([
        ["run_tests", {}],
        ["run_tests", {}],
      ]),
      toolTurn([write("export const a = 3;\n"), ["run_tests", {}]]),
      toolTurn([["list_files", { path: "." }]]),
    ],
    2,
  );
  assert.equal(
    result.transcript[1]!.toolCalls[0]!.output,
    "Fehler: Budget für gefilterte Testläufe erschöpft (1 von 1). Ungefilterte Testläufe bleiben möglich.",
  );
  assert.match(result.transcript[2]!.toolCalls[1]!.output, /^Stand unverändert/);
  assert.deepEqual(runs, ["x", undefined, undefined]);
  assert.equal(result.endReason, "budget-n");
  assert.equal(result.turns, 4);
  assert.equal(result.stats.usedM, 1);
  assert.equal(result.stats.repeatedTestCalls, 1);
  const engine = toolLoopEngineResult(result, {
    budgetN: 2,
    budgetM: 1,
    finalEvaluation: FAILING_EVALUATION,
  });
  assert.deepEqual(engine.budget, { usedN: 2, usedM: 1, nSaturated: true, mSaturated: true });
  assert.equal(engine.outcome.note, "Budget n nach Assertion-Fail erschöpft");
});
