import assert from "node:assert/strict";
import { test } from "vitest";
import {
  LLM_DEFAULTS,
  LlmProviderTerminalError,
  type Llm,
  type LlmCallRecord,
  type LlmLimitKind,
} from "./llm.js";
import {
  TRUNCATION_RETRY_NOTE,
  runMigrationEngine,
  type DegenerationRerollEvent,
  type RoundEvaluation,
} from "./migration-engine.js";

function fakeLlm(outputs: string[], prompts?: string[]): Llm {
  const callLog: LlmCallRecord[] = [];
  const fn = async (_system: string, prompt: string) => {
    prompts?.push(prompt);
    const output = outputs[callLog.length] ?? "output";
    callLog.push({ limitKind: null } as LlmCallRecord);
    return output;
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
  }) as Llm;
}

test("statische Runde verbraucht nur n, Assertion-Runden zusätzlich m", async () => {
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "collection", message: "kaputt" },
    {
      kind: "assertion",
      pass: false,
      numTests: 2,
      numPassed: 1,
      numFailed: 1,
      failures: ["fail"],
    },
    {
      kind: "assertion",
      pass: true,
      numTests: 2,
      numPassed: 2,
      numFailed: 0,
      failures: [],
    },
  ];
  const result = await runMigrationEngine({
    llm: fakeLlm(["a", "b", "c"]),
    budgetN: 4,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(result.budget.usedN, 3);
  assert.equal(result.budget.usedM, 2);
  assert.equal(result.outcome.pass, true);
  assert.deepEqual(
    result.rounds.map((round) => round.klasse),
    ["statisch", "assertion", "assertion"],
  );
});

test("Reparaturrunden tragen phase=repair und den Reparatur-Systemprompt", async () => {
  const systems: string[] = [];
  const llm = fakeLlm(["a", "b", "c"]);
  const aufruf = (async (system: string, prompt: string, label: string) => {
    systems.push(system);
    return llm(system, prompt, label);
  }) as unknown as Llm;
  Object.assign(aufruf, llm);
  const phasen: string[] = [];
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "collection", message: "kaputt" },
    { kind: "assertion", pass: false, numTests: 1, numPassed: 0, numFailed: 1, failures: ["f"] },
    { kind: "assertion", pass: true, numTests: 1, numPassed: 1, numFailed: 0, failures: [] },
  ];
  const adapter = {
    systemPrompt: "sys",
    initialPrompt: "prompt",
    evaluateResponse: (_output: string, _round: number, phase: string) => {
      phasen.push(phase);
      return evaluations.shift()!;
    },
    buildRetryPrompt: () => "retry",
  };

  await runMigrationEngine({
    llm: aufruf,
    budgetN: 4,
    budgetM: 3,
    adapter: { ...adapter, retrySystemPrompt: "reparatur" },
  });
  assert.deepEqual(phasen, ["initial", "repair", "repair"]);
  assert.deepEqual(systems, ["sys", "reparatur", "reparatur"]);

  // Ohne retrySystemPrompt bleibt der Systemprompt in allen Runden derselbe.
  systems.length = 0;
  evaluations.push(
    { kind: "static", errorKind: "collection", message: "kaputt" },
    { kind: "assertion", pass: true, numTests: 1, numPassed: 1, numFailed: 0, failures: [] },
  );
  await runMigrationEngine({ llm: aufruf, budgetN: 4, budgetM: 3, adapter });
  assert.deepEqual(systems, ["sys", "sys"]);
});

test("bricht einen unmittelbar wiederholten Output-Contract-Fehler als Stagnation ab", async () => {
  const llm = fakeLlm(["a", "b", "c", "d"]);
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "collection", message: "Wizard kompiliert nicht" },
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "Entry-Edit nicht anwendbar",
      stagnationKey: "output-contract:invalid-edit:Entry-Edit nicht anwendbar",
    },
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "Entry-Edit nicht anwendbar",
      stagnationKey: "output-contract:invalid-edit:Entry-Edit nicht anwendbar",
    },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(result.budget.usedN, 3);
  assert.equal(llm.callLog.length, 3);
  assert.equal(result.failureReason, "stagnation");
  assert.match(result.lastError ?? "", /invalid-edit/);
  assert.match(result.outcome.note ?? "", /Stagnation/);
});

test("zwei Output-Contract-Runden mit unterschiedlichen Keys sind keine Stagnation", async () => {
  const llm = fakeLlm(["a", "b", "c"]);
  const evaluations: RoundEvaluation[] = [
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "Entry-Edit nicht anwendbar",
      stagnationKey: "output-contract:invalid-edit:Entry-Edit nicht anwendbar",
    },
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "Wizard-Edit nicht anwendbar",
      stagnationKey: "output-contract:invalid-edit:Wizard-Edit nicht anwendbar",
    },
    {
      kind: "assertion",
      pass: true,
      numTests: 1,
      numPassed: 1,
      numFailed: 0,
      failures: [],
    },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(llm.callLog.length, 3);
  assert.equal(result.failureReason, null);
  assert.equal(result.outcome.pass, true);
});

test("eine Assertion-Runde zwischen gleichen Keys setzt die Stagnationsfolge zurück", async () => {
  const llm = fakeLlm(["a", "b", "c", "d"]);
  const key = "output-contract:invalid-edit:Entry-Edit nicht anwendbar";
  const evaluations: RoundEvaluation[] = [
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "Entry-Edit nicht anwendbar",
      stagnationKey: key,
    },
    {
      kind: "assertion",
      pass: false,
      numTests: 2,
      numPassed: 1,
      numFailed: 1,
      failures: ["fail"],
    },
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "Entry-Edit nicht anwendbar",
      stagnationKey: key,
    },
    {
      kind: "assertion",
      pass: true,
      numTests: 2,
      numPassed: 2,
      numFailed: 0,
      failures: [],
    },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(llm.callLog.length, 4);
  assert.equal(result.failureReason, null);
  assert.equal(result.outcome.pass, true);
});

test("Post-PASS-Gatefehler verbraucht n und den bereits erreichten Testlauf m", async () => {
  const evaluations: RoundEvaluation[] = [
    {
      kind: "static",
      errorKind: "build-failed",
      message: "Build kaputt",
      testBudgetConsumed: true,
    },
    {
      kind: "assertion",
      pass: true,
      numTests: 2,
      numPassed: 2,
      numFailed: 0,
      failures: [],
    },
  ];
  const result = await runMigrationEngine({
    llm: fakeLlm(["a", "b"]),
    budgetN: 3,
    budgetM: 2,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(result.budget.usedN, 2);
  assert.equal(result.budget.usedM, 2);
  assert.equal(result.outcome.pass, true);
  assert.equal(result.rounds[0].errorKind, "build-failed");
});

test("terminaler Post-PASS-Gatefehler bleibt Ausführungsfehler nach erreichter Assertion", async () => {
  const result = await runMigrationEngine({
    llm: fakeLlm(["a"]),
    budgetN: 1,
    budgetM: 1,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => ({
        kind: "static",
        errorKind: "typecheck-failed",
        message: "Typecheck kaputt",
        testBudgetConsumed: true,
      }),
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(result.outcome.pass, false);
  assert.equal(result.outcome.assertionPhaseReached, true);
  assert.equal(result.failureReason, "typecheck-failed");
  assert.match(result.outcome.note ?? "", /statischem Folgegate/);
});

test("Längenabbruch wird als statischer Retry behandelt", async () => {
  const llm = fakeLlm(["abgeschnitten", "vollständig"]);
  let calls = 0;
  const original = llm.bind(null);
  const wrapped = Object.assign(async (...args: Parameters<Llm>) => {
    const value = await original(...args);
    if (calls++ === 0) llm.callLog.at(-1)!.limitKind = "max-output-tokens";
    return value;
  }, llm) as Llm;
  wrapped.callLog = llm.callLog;
  const result = await runMigrationEngine({
    llm: wrapped,
    budgetN: 2,
    budgetM: 1,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => ({
        kind: "assertion",
        pass: true,
        numTests: 1,
        numPassed: 1,
        numFailed: 0,
        failures: [],
      }),
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(result.budget.usedN, 2);
  assert.equal(result.budget.usedM, 1);
  assert.equal(result.rounds[0].errorKind, "max-output-tokens");
});

/** Hüllt eine Fake-Llm so ein, dass die Runden mit den angegebenen 1-basierten Nummern einen
 *  Längenabbruch melden. */
function llmWithLimitRounds(
  outputs: string[],
  limitRounds: number[],
  options: { prompts?: string[]; kind?: LlmLimitKind } = {},
): Llm {
  const base = fakeLlm(outputs, options.prompts);
  const original = base.bind(null);
  let calls = 0;
  const wrapped = Object.assign(async (...args: Parameters<Llm>) => {
    const value = await original(...args);
    calls += 1;
    if (limitRounds.includes(calls))
      base.callLog.at(-1)!.limitKind = options.kind ?? "max-output-tokens";
    return value;
  }, base) as Llm;
  wrapped.callLog = base.callLog;
  return wrapped;
}

test("zwei Längenabbrüche in Folge beenden den Lauf als Degeneration", async () => {
  const llm = llmWithLimitRounds(["a", "b", "c", "d"], [1, 2]);
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => {
        throw new Error("darf nicht ausgewertet werden");
      },
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(llm.callLog.length, 2);
  assert.equal(result.budget.usedN, 2);
  assert.equal(result.failureReason, "degeneration");
  assert.match(result.lastError ?? "", /Degenerationsabbruch/);
  assert.match(result.outcome.note ?? "", /Degenerationsabbruch/);
  assert.equal(result.outcome.pass, false);
  assert.equal(result.terminalKind, null);
});

test("Längenabbrüche mit echter Runde dazwischen zählen total und brechen ab", async () => {
  const llm = llmWithLimitRounds(["a", "b", "c", "d"], [1, 3]);
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "collection", message: "kaputt" },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(llm.callLog.length, 3);
  assert.equal(result.failureReason, "degeneration");
  assert.match(result.outcome.note ?? "", /insgesamt/);
  assert.deepEqual(
    result.rounds.map((round) => round.errorKind),
    ["max-output-tokens", "collection", "max-output-tokens"],
  );
});

test("Cap-Retry wiederholt die letzte echte Aufgabe ohne Fehlerframing", async () => {
  const prompts: string[] = [];
  const llm = llmWithLimitRounds(["a", "b", "c"], [2], { prompts });
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "collection", message: "kaputt" },
    {
      kind: "assertion",
      pass: true,
      numTests: 1,
      numPassed: 1,
      numFailed: 0,
      failures: [],
    },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 5,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry-statisch",
    },
  });
  assert.deepEqual(prompts, ["prompt", "retry-statisch", "retry-statisch" + TRUNCATION_RETRY_NOTE]);
  assert.equal(/abgeschnitten/.test(prompts[2]), false);
  assert.equal(result.outcome.pass, true);
});

test("mehrfacher Längenabbruch hängt den Truncation-Hinweis nicht doppelt an", async () => {
  const prompts: string[] = [];
  const llm = llmWithLimitRounds(["a", "b", "c"], [1, 2], {
    prompts,
    kind: "context-window-or-provider-limit",
  });
  await runMigrationEngine({
    llm,
    budgetN: 3,
    budgetM: 2,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => ({
        kind: "assertion",
        pass: true,
        numTests: 1,
        numPassed: 1,
        numFailed: 0,
        failures: [],
      }),
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(prompts[1], "prompt" + TRUNCATION_RETRY_NOTE);
  assert.equal(prompts[2], "prompt" + TRUNCATION_RETRY_NOTE);
  assert.equal(prompts[2].split(TRUNCATION_RETRY_NOTE).length - 1, 1);
});

test("Cap-Runden werden als initial/folge klassifiziert und summiert", async () => {
  const llm = llmWithLimitRounds(["a", "b", "c"], [1, 3]);
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "collection", message: "kaputt" },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.deepEqual(
    result.rounds.map((round) => round.capKind),
    ["initial", undefined, "folge"],
  );
  assert.deepEqual(result.degeneration, {
    capsTotal: 2,
    capsInitial: 1,
    capsFolge: 1,
    abort: true,
  });
});

test("providerterminale Antwort beendet den Lauf mit expliziter Provenienz", async () => {
  const base = fakeLlm([]);
  const terminal = Object.assign(async () => {
    throw new LlmProviderTerminalError("gefiltert", "content_filter");
  }, base) as Llm;
  const result = await runMigrationEngine({
    llm: terminal,
    budgetN: 3,
    budgetM: 2,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => {
        throw new Error("darf nicht ausgewertet werden");
      },
      buildRetryPrompt: () => "retry",
    },
  });
  assert.equal(result.budget.usedN, 1);
  assert.equal(result.budget.usedM, 0);
  assert.equal(result.terminalKind, "provider-terminal");
  assert.equal(result.failureReason, "provider-terminal");
  assert.equal(result.outcome.pass, false);
  assert.equal(result.rounds[0].providerError, "content_filter");
});

test("degenerationReroll=once wiederholt die Anfrage einmal ohne n zu verbrauchen", async () => {
  const llm = llmWithLimitRounds(["a", "b"], [1]);
  const seen: string[] = [];
  const rerolls: DegenerationRerollEvent[] = [];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    degenerationReroll: "once",
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: (output) => {
        seen.push(output);
        return {
          kind: "assertion",
          pass: true,
          numTests: 1,
          numPassed: 1,
          numFailed: 0,
          failures: [],
        };
      },
      buildRetryPrompt: () => "retry",
      onDegenerationReroll: (event) => rerolls.push(event),
    },
  });
  assert.equal(llm.callLog.length, 2);
  assert.equal(result.budget.usedN, 1);
  assert.deepEqual(seen, ["b"]);
  assert.equal(result.outcome.pass, true);
  assert.equal(result.failureReason, null);
  assert.equal(result.degeneration.capsTotal, 0);
  assert.deepEqual(result.degenerationRerolls, [{ round: 1, limitKind: "max-output-tokens" }]);
  assert.deepEqual(rerolls, [{ round: 1, limitKind: "max-output-tokens" }]);
  assert.deepEqual(
    result.rounds.map((round) => round.klasse),
    ["assertion"],
  );
});

test("zweifache Degeneration je Runde läuft in die unveränderte Cap-Behandlung", async () => {
  const llm = llmWithLimitRounds(["a", "b", "c", "d"], [1, 2, 3, 4]);
  const prompts: string[] = [];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    degenerationReroll: "once",
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => {
        throw new Error("darf nicht ausgewertet werden");
      },
      buildRetryPrompt: () => "retry",
      onDegenerationReroll: (event) => prompts.push(String(event.round)),
    },
  });
  assert.equal(llm.callLog.length, 4);
  assert.equal(result.budget.usedN, 2);
  assert.equal(result.failureReason, "degeneration");
  assert.equal(result.degeneration.capsTotal, 2);
  assert.equal(result.degeneration.abort, true);
  assert.deepEqual(prompts, ["1", "2"]);
  assert.deepEqual(
    result.degenerationRerolls.map((event) => event.round),
    [1, 2],
  );
});

test("degenerationReroll=off verhält sich wie ohne Option", async () => {
  const evaluationsFor = (): RoundEvaluation[] => [
    { kind: "static", errorKind: "collection", message: "kaputt" },
    { kind: "assertion", pass: true, numTests: 1, numPassed: 1, numFailed: 0, failures: [] },
  ];
  const run = async (degenerationReroll?: "off") => {
    const evaluations = evaluationsFor();
    return await runMigrationEngine({
      llm: llmWithLimitRounds(["a", "b", "c"], [1]),
      budgetN: 10,
      budgetM: 3,
      ...(degenerationReroll ? { degenerationReroll } : {}),
      adapter: {
        systemPrompt: "sys",
        initialPrompt: "prompt",
        evaluateResponse: () => evaluations.shift()!,
        buildRetryPrompt: () => "retry",
      },
    });
  };
  const ohne = await run();
  const mitOff = await run("off");
  assert.deepEqual(mitOff, ohne);
  assert.deepEqual(ohne.degenerationRerolls, []);
  assert.equal(ohne.degeneration.capsTotal, 1);
  assert.equal(ohne.budget.usedN, 3);
});

/** Statische Runde eines Typecheck-Fails mit optionaler Stall-Signatur. */
function typecheckRound(message: string, stallKey?: string): RoundEvaluation {
  return {
    kind: "static",
    errorKind: "typecheck-failed",
    message,
    ...(stallKey === undefined ? {} : { stallKey }),
  };
}

test("gleiche Stall-Signatur in zwei Runden beendet den Lauf als regulären statischen Fail", async () => {
  const diagnosen = "test/a.spec.tsx(1,2): error TS2339: Property 'x' does not exist.";
  const llm = fakeLlm(["a", "b", "c", "d"]);
  const evaluations: RoundEvaluation[] = [
    typecheckRound(diagnosen, diagnosen),
    typecheckRound(diagnosen, diagnosen),
    typecheckRound(diagnosen, diagnosen),
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });

  // Runde 1 setzt den Vergleichswert, Runde 2 belegt den Stall.
  assert.equal(llm.callLog.length, 2);
  assert.deepEqual(result.earlyTermination, { reason: "testfile-stall", round: 2 });
  // Pass/Fail-Semantik unverändert: kein terminaler Zustand, regulärer Typecheck-Fail.
  assert.equal(result.terminalKind, null);
  assert.equal(result.failureReason, "typecheck-failed");
  assert.equal(result.outcome.pass, false);
  assert.equal(result.outcome.assertionPhaseReached, false);
  assert.match(result.outcome.note ?? "", /nicht ausgebbaren Dateien/);
});

test("verändertes Feedback ist kein Stall, auch wenn es weiter außerhalb liegt", async () => {
  const llm = fakeLlm(["a", "b", "c"]);
  const evaluations: RoundEvaluation[] = [
    typecheckRound("erste Diagnose", "erste Diagnose"),
    typecheckRound("zweite Diagnose", "zweite Diagnose"),
    { kind: "assertion", pass: true, numTests: 1, numPassed: 1, numFailed: 0, failures: [] },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });

  assert.equal(llm.callLog.length, 3);
  assert.equal(result.earlyTermination, undefined);
  assert.equal(result.outcome.pass, true);
});

test("eine Runde ohne Stall-Signatur setzt die Folge zurück", async () => {
  const stall = "test/a.spec.tsx(1,2): error TS2339";
  const llm = fakeLlm(["a", "b", "c", "d"]);
  const evaluations: RoundEvaluation[] = [
    typecheckRound(stall, stall),
    // Diagnosen betreffen jetzt eine ausgebbare Datei: keine Signatur.
    typecheckRound("src/App.tsx(1,1): error TS2304"),
    typecheckRound(stall, stall),
    { kind: "assertion", pass: true, numTests: 1, numPassed: 1, numFailed: 0, failures: [] },
  ];
  const result = await runMigrationEngine({
    llm,
    budgetN: 10,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });

  assert.equal(llm.callLog.length, 4);
  assert.equal(result.earlyTermination, undefined);
  assert.equal(result.outcome.pass, true);
});

test("ohne Stall-Signatur bleibt der Lauf byteidentisch zum bisherigen Verhalten", async () => {
  const evaluationsFor = (stallKey?: string): RoundEvaluation[] => [
    typecheckRound("dieselbe Diagnose", stallKey),
    typecheckRound("dieselbe Diagnose", stallKey),
    { kind: "assertion", pass: true, numTests: 1, numPassed: 1, numFailed: 0, failures: [] },
  ];
  const run = async (stallKey?: string) => {
    const evaluations = evaluationsFor(stallKey);
    return await runMigrationEngine({
      llm: fakeLlm(["a", "b", "c"]),
      budgetN: 10,
      budgetM: 3,
      adapter: {
        systemPrompt: "sys",
        initialPrompt: "prompt",
        evaluateResponse: () => evaluations.shift()!,
        buildRetryPrompt: () => "retry",
      },
    });
  };
  const ohne = await run();

  assert.equal("earlyTermination" in ohne, false);
  assert.equal(ohne.budget.usedN, 3);
  assert.equal(ohne.outcome.pass, true);
  // Dieselbe Rundenfolge kippt erst, sobald die Signatur gesetzt ist.
  assert.equal((await run("stall")).earlyTermination?.round, 2);
});

test("beendet den Lauf ohne Reparaturrunde, wenn die Ausführungsumgebung abstürzt", async () => {
  const llm = fakeLlm(["a", "b"]);
  const evaluations: RoundEvaluation[] = [
    { kind: "static", errorKind: "typecheck-failed", message: "kaputt" },
    { kind: "infrastructure", message: "typecheck: uv_thread_create" },
  ];

  const result = await runMigrationEngine({
    llm,
    budgetN: 5,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });

  assert.equal(llm.callLog.length, 2);
  assert.equal(result.terminalKind, "infrastructure-error");
  assert.equal(result.failureReason, "infrastructure-error");
  assert.equal(result.lastError, "typecheck: uv_thread_create");
  assert.equal(result.outcome.pass, false);
  assert.equal(result.budget.usedM, 0);
  assert.equal(result.rounds.at(-1)?.errorKind, "infrastructure-error");
});

test("Rundenprotokoll trägt Edit-Fehlerklasse und angewendete Blöcke", async () => {
  const evaluations: RoundEvaluation[] = [
    {
      kind: "static",
      errorKind: "invalid-edit",
      message: "SEARCH-Block nicht gefunden: src/a.ts",
      details: {
        unexpectedFiles: [],
        editFehler: {
          klasse: "search-nicht-gefunden",
          stage: "apply",
          datei: "src/a.ts",
          tolerantHaetteGetroffen: true,
        },
      },
    },
    {
      kind: "assertion",
      pass: true,
      numTests: 1,
      numPassed: 1,
      numFailed: 0,
      failures: [],
      details: { mode: "search-replace", receivedFiles: ["src/a.ts"], angewendeteBloecke: 2 },
    },
  ];
  const result = await runMigrationEngine({
    llm: fakeLlm(["a", "b"]),
    budgetN: 4,
    budgetM: 3,
    adapter: {
      systemPrompt: "sys",
      initialPrompt: "prompt",
      evaluateResponse: () => evaluations.shift()!,
      buildRetryPrompt: () => "retry",
    },
  });
  assert.deepEqual(result.rounds[0].details?.editFehler, {
    klasse: "search-nicht-gefunden",
    stage: "apply",
    datei: "src/a.ts",
    tolerantHaetteGetroffen: true,
  });
  assert.equal(result.rounds[1].details?.angewendeteBloecke, 2);
});
