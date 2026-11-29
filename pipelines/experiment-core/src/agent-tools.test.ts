import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import {
  AGENT_TOOL_DEFINITIONS,
  AGENT_TOOL_DEFINITIONS_TEST_STATES,
  AGENT_TOOL_DEFINITIONS_TEST_STATES_WITHOUT_FINISH,
  MISSING_OUTPUTS_LINE,
  REPEATED_TEST_RESULT,
  AgentToolDispatcher,
  AgentToolInfrastructureError,
  truncateToolOutput,
  type AgentToolEnvironment,
} from "./agent-tools.js";
import type { LlmToolCall } from "./llm.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-"));
  roots.push(root);
  const ws = path.join(root, "ws");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules", "lib"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\n");
  fs.writeFileSync(path.join(ws, "src", "a.test.ts"), "test('a', () => {});\n");
  fs.writeFileSync(path.join(ws, "node_modules", "lib", "index.js"), "export const a = 3;\n");
  fs.writeFileSync(path.join(root, "secret.txt"), "geheim\n");
  return ws;
}

function dispatcher(
  ws: string,
  overrides: Partial<AgentToolEnvironment> = {},
): { dispatcher: AgentToolDispatcher; filters: Array<string | undefined> } {
  const filters: Array<string | undefined> = [];
  return {
    filters,
    dispatcher: new AgentToolDispatcher({
      workspace: ws,
      writeRejection: (rel) =>
        rel === "src/a.ts" || rel === "src/neu.ts" ? null : `${rel} ist keine Zieldatei`,
      protectedFiles: new Set(["src/a.test.ts"]),
      maxOutputChars: 20_000,
      budgetM: 2,
      runTypecheck: async () => ({ ok: true, output: "" }),
      runTests: async (filter) => {
        filters.push(filter);
        return { ok: true, numPassed: 1, numFailed: 0, output: "1 passed" };
      },
      ...overrides,
    }),
  };
}

let callId = 0;
function call(name: string, args: unknown): LlmToolCall {
  callId += 1;
  return {
    id: `call_${callId}`,
    type: "function",
    function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  };
}

test("Werkzeugdefinitionen haben eine feste Reihenfolge", () => {
  assert.deepEqual(
    AGENT_TOOL_DEFINITIONS.map((definition) => definition.function.name),
    [
      "list_files",
      "read_file",
      "grep",
      "write_file",
      "edit_file",
      "run_typecheck",
      "run_tests",
      "finish",
    ],
  );
});

test("Pfade außerhalb des Arbeitsbaums werden abgelehnt, auch über Symlinks", async () => {
  const ws = workspace();
  fs.symlinkSync(path.join(ws, ".."), path.join(ws, "raus"));
  const { dispatcher: d } = dispatcher(ws);
  for (const target of [
    "../secret.txt",
    "/etc/passwd",
    "src/../../secret.txt",
    "raus/secret.txt",
  ]) {
    const outcome = await d.dispatch(call("read_file", { path: target }));
    assert.match(outcome.content, /^Fehler: Pfad /, target);
  }
  assert.equal(d.stats.rejectedPaths, 4);
  const listed = await d.dispatch(call("list_files", { path: "." }));
  assert.equal(listed.content, "node_modules/\nraus\nsrc/");
});

test("read_file liest Zeilenbereiche, node_modules ist lesbar", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws);
  const range = await d.dispatch(call("read_file", { path: "src/a.ts", startLine: 2, endLine: 2 }));
  assert.equal(range.content, "# src/a.ts (Zeilen 2–2 von 3)\nexport const b = 2;");
  const dependency = await d.dispatch(call("read_file", { path: "node_modules/lib/index.js" }));
  assert.match(dependency.content, /export const a = 3;/);
  const outside = await d.dispatch(call("read_file", { path: "src/a.ts", startLine: 9 }));
  assert.match(outside.content, /^Fehler: Zeilenbereich/);
});

test("grep überspringt node_modules außer bei explizitem Pfad", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws);
  const root = await d.dispatch(call("grep", { pattern: "export const a" }));
  assert.equal(root.content, "src/a.ts:1: export const a = 1;");
  const inside = await d.dispatch(call("grep", { pattern: "const a", path: "node_modules/lib" }));
  assert.equal(inside.content, "node_modules/lib/index.js:1: export const a = 3;");
  const invalid = await d.dispatch(call("grep", { pattern: "(" }));
  assert.match(invalid.content, /^Fehler: ungültiger regulärer Ausdruck/);
});

test("Schreiben nur auf erlaubte Zieldateien, Tests und node_modules nie", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws);
  const testFile = path.join(ws, "src", "a.test.ts");
  const before = fs.readFileSync(testFile, "utf8");
  for (const [tool, args] of [
    ["write_file", { path: "src/a.test.ts", content: "x" }],
    ["edit_file", { path: "src/a.test.ts", search: "test", replace: "it" }],
    ["write_file", { path: "node_modules/lib/index.js", content: "x" }],
    ["write_file", { path: "src/b.ts", content: "x" }],
    ["write_file", { path: "../secret.txt", content: "x" }],
  ] as const) {
    const outcome = await d.dispatch(call(tool, args));
    assert.match(outcome.content, /^Fehler: /, `${tool} ${args.path}`);
  }
  assert.equal(fs.readFileSync(testFile, "utf8"), before);
  assert.equal(fs.readFileSync(path.join(ws, "..", "secret.txt"), "utf8"), "geheim\n");
  assert.equal(d.stats.rejectedWrites, 5);
  assert.deepEqual(d.stats.writtenFiles, []);

  const written = await d.dispatch(call("write_file", { path: "src/neu.ts", content: "a\nb" }));
  assert.equal(written.content, "Geschrieben: src/neu.ts (2 Zeilen)");
  assert.equal(fs.readFileSync(path.join(ws, "src", "neu.ts"), "utf8"), "a\nb");
  assert.deepEqual(d.stats.writtenFiles, ["src/neu.ts"]);
});

test("edit_file verlangt genau ein Vorkommen", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws);
  const multiple = await d.dispatch(
    call("edit_file", { path: "src/a.ts", search: "export", replace: "x" }),
  );
  assert.match(multiple.content, /mehrfach/);
  const missing = await d.dispatch(
    call("edit_file", { path: "src/a.ts", search: "nicht da", replace: "x" }),
  );
  assert.match(missing.content, /nicht vor/);
  const edited = await d.dispatch(
    call("edit_file", { path: "src/a.ts", search: "b = 2", replace: "b = 5" }),
  );
  assert.equal(edited.content, "Geändert: src/a.ts");
  assert.equal(
    fs.readFileSync(path.join(ws, "src", "a.ts"), "utf8"),
    "export const a = 1;\nexport const b = 5;\n",
  );
});

test("run_tests zählt M und meldet nach Erschöpfung das Testbudget", async () => {
  const ws = workspace();
  const { dispatcher: d, filters } = dispatcher(ws);
  const first = await d.dispatch(call("run_tests", {}));
  assert.match(first.content, /^Testlauf 1\/2: bestanden .* verbleibende Testläufe 1\n1 passed$/);
  const second = await d.dispatch(call("run_tests", { filter: "rendert" }));
  assert.match(second.content, /^Testlauf 2\/2 \(Filter "rendert"\)/);
  const third = await d.dispatch(call("run_tests", {}));
  assert.match(third.content, /^Fehler: Testbudget erschöpft/);
  assert.equal(d.stats.usedM, 2);
  assert.deepEqual(filters, [undefined, "rendert"]);
  assert.equal(d.stats.calls.run_tests, 3);
});

test("Werkzeugausgaben werden beim Erzeugen gekürzt", async () => {
  assert.equal(truncateToolOutput("abc", 3), "abc");
  assert.equal(truncateToolOutput("abcdef", 4), "abcd\n[gekürzt: 2 weitere Zeichen ausgelassen]");
  const ws = workspace();
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "x".repeat(500));
  const { dispatcher: d } = dispatcher(ws, { maxOutputChars: 100 });
  const outcome = await d.dispatch(call("read_file", { path: "src/a.ts" }));
  assert.ok(outcome.content.startsWith("# src/a.ts"));
  assert.match(outcome.content, /\n\[gekürzt: \d+ weitere Zeichen ausgelassen\]$/);
  assert.equal(outcome.content.split("\n[gekürzt")[0]!.length, 100);
});

test("ungültige Aufrufe werden gezählt und beantwortet, finish beendet", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws);
  assert.match((await d.dispatch(call("rm_rf", {}))).content, /unbekanntes Werkzeug/);
  assert.match((await d.dispatch(call("read_file", "{kein json"))).content, /kein gültiges JSON/);
  assert.match((await d.dispatch(call("read_file", {}))).content, /path muss ein String sein/);
  assert.equal(d.stats.invalidCalls, 3);
  const typecheck = await d.dispatch(call("run_typecheck", {}));
  assert.equal(typecheck.content, "Typecheck ohne Fehler");
  const finish = await d.dispatch(call("finish", { summary: "fertig" }));
  assert.equal(finish.finished, true);
  assert.equal(finish.summary, "fertig");
});

test("Infrastrukturfehler eines Werkzeugs werden durchgereicht", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws, {
    runTests: async () => {
      throw new AgentToolInfrastructureError("Runner fehlt");
    },
  });
  await assert.rejects(d.dispatch(call("run_tests", {})), AgentToolInfrastructureError);
});

test("transformWrite normalisiert geschriebene Inhalte und nennt die Änderung", async () => {
  const ws = workspace();
  const { dispatcher: d } = dispatcher(ws, {
    transformWrite: (rel, content) =>
      rel === "src/a.ts" && content.includes("./b.vue")
        ? { content: content.replaceAll("./b.vue", "./b"), changes: ["./b.vue → ./b"] }
        : { content, changes: [] },
  });
  const written = await d.dispatch(
    call("write_file", { path: "src/a.ts", content: 'import b from "./b.vue";\n' }),
  );
  assert.equal(
    written.content,
    "Geschrieben: src/a.ts (2 Zeilen)\nImportpfade normalisiert: ./b.vue → ./b",
  );
  assert.equal(fs.readFileSync(path.join(ws, "src", "a.ts"), "utf8"), 'import b from "./b";\n');
  const edited = await d.dispatch(
    call("edit_file", { path: "src/a.ts", search: '"./b"', replace: '"./b.vue"' }),
  );
  assert.equal(edited.content, "Geändert: src/a.ts\nImportpfade normalisiert: ./b.vue → ./b");
  assert.equal(fs.readFileSync(path.join(ws, "src", "a.ts"), "utf8"), 'import b from "./b";\n');
  const plain = await d.dispatch(call("write_file", { path: "src/neu.ts", content: "x" }));
  assert.equal(plain.content, "Geschrieben: src/neu.ts (1 Zeilen)");
});

const REMAINING = (checks: number, tests: number) =>
  ` Verbleibend: ${checks} Prüfrunden, ${tests} Testläufe.`;
const NO_TYPECHECK =
  "Fehler: finish abgelehnt, der aktuelle Stand ist nicht mit run_typecheck fehlerfrei geprüft. Behebe die Fehler und prüfe erneut.";
const NO_GREEN_TESTS =
  "Fehler: finish abgelehnt, die Bewertungstests sind auf dem aktuellen Stand nicht bestanden (run_tests ohne Filter). Behebe die Fehlschläge und prüfe erneut.";
const FAILING_TESTS = async () => ({ ok: false, numPassed: 0, numFailed: 1, output: "1 failed" });

test("finish guard: refuses finish while target files are missing", async () => {
  const missing = ["src/neu.ts", "src/b.ts"];
  const { dispatcher: d } = dispatcher(workspace(), {
    finishGuard: true,
    checkBudgetN: 3,
    missingOutputs: () => missing,
  });
  assert.equal(d.stats.rejectedFinishes, 0);
  const refused = await d.dispatch(call("finish", { summary: "fertig" }));
  assert.equal(refused.finished, false);
  assert.equal(
    refused.content,
    `Fehler: finish abgelehnt, es fehlen noch Zieldateien: src/neu.ts, src/b.ts. Schreibe sie und prüfe den Stand mit run_typecheck und run_tests.${REMAINING(3, 2)}`,
  );
  // Missing files decide before the check state, also after a clean typecheck.
  await d.dispatch(call("run_typecheck", {}));
  assert.match((await d.dispatch(call("finish", {}))).content, /es fehlen noch Zieldateien/);
  assert.equal(d.stats.rejectedFinishes, 2);
  assert.equal(d.stats.usedChecks, 1);
  assert.equal(d.stats.calls.finish, 2);
});

test("finish guard: refuses finish without a clean typecheck on the current state", async () => {
  let typecheckOk = false;
  const { dispatcher: d } = dispatcher(workspace(), {
    finishGuard: true,
    checkBudgetN: 3,
    runTypecheck: async () => ({ ok: typecheckOk, output: typecheckOk ? "" : "TS2322" }),
  });
  assert.equal((await d.dispatch(call("finish", {}))).content, `${NO_TYPECHECK}${REMAINING(3, 2)}`);
  await d.dispatch(call("run_typecheck", {}));
  assert.equal((await d.dispatch(call("finish", {}))).content, `${NO_TYPECHECK}${REMAINING(2, 2)}`);
  typecheckOk = true;
  await d.dispatch(call("write_file", { path: "src/a.ts", content: "export const a = 2;\n" }));
  await d.dispatch(call("run_typecheck", {}));
  assert.match((await d.dispatch(call("finish", {}))).content, /Bewertungstests/);
  // A change after the clean typecheck makes it a check of another state.
  await d.dispatch(call("write_file", { path: "src/a.ts", content: "export const a = 3;\n" }));
  assert.equal((await d.dispatch(call("finish", {}))).content, `${NO_TYPECHECK}${REMAINING(1, 2)}`);
  assert.equal(d.stats.rejectedFinishes, 4);
});

test("finish guard: refuses finish while the unfiltered tests have not passed on the current state", async () => {
  const { dispatcher: d } = dispatcher(workspace(), {
    finishGuard: true,
    checkBudgetN: 3,
    budgetM: 3,
    runTests: async (filter) =>
      filter === undefined
        ? FAILING_TESTS()
        : { ok: true, numPassed: 1, numFailed: 0, output: "1 passed" },
  });
  await d.dispatch(call("run_typecheck", {}));
  assert.equal(
    (await d.dispatch(call("finish", {}))).content,
    `${NO_GREEN_TESTS}${REMAINING(2, 3)}`,
  );
  await d.dispatch(call("run_tests", { filter: "rendert" }));
  assert.equal(
    (await d.dispatch(call("finish", {}))).content,
    `${NO_GREEN_TESTS}${REMAINING(2, 2)}`,
  );
  await d.dispatch(call("run_tests", {}));
  const refused = await d.dispatch(call("finish", {}));
  assert.equal(refused.content, `${NO_GREEN_TESTS}${REMAINING(2, 1)}`);
  assert.equal(refused.finished, false);
  assert.equal(d.stats.rejectedFinishes, 3);
});

test("finish guard: accepts finish once the check rounds are exhausted", async () => {
  const { dispatcher: d } = dispatcher(workspace(), {
    finishGuard: true,
    checkBudgetN: 1,
    missingOutputs: () => ["src/neu.ts"],
    runTypecheck: async () => ({ ok: false, output: "TS2322" }),
  });
  assert.equal((await d.dispatch(call("finish", {}))).finished, false);
  await d.dispatch(call("run_typecheck", {}));
  assert.equal(d.checksExhausted, true);
  const finish = await d.dispatch(call("finish", { summary: "Budget verbraucht" }));
  assert.equal(finish.finished, true);
  assert.equal(finish.summary, "Budget verbraucht");
  assert.equal(d.stats.rejectedFinishes, 1);
});

test("finish guard: accepts finish once the test runs are exhausted", async () => {
  const { dispatcher: d } = dispatcher(workspace(), {
    finishGuard: true,
    checkBudgetN: 3,
    budgetM: 1,
    runTypecheck: async () => ({ ok: false, output: "TS2322" }),
    runTests: FAILING_TESTS,
  });
  await d.dispatch(call("run_tests", {}));
  assert.equal(d.stats.usedChecks, 1);
  assert.equal((await d.dispatch(call("finish", {}))).finished, true);
  assert.equal(d.stats.rejectedFinishes, 0);
});

test("finish guard: accepts finish on a typechecked, complete state without a test run left", async () => {
  const { dispatcher: d } = dispatcher(workspace(), {
    finishGuard: true,
    checkBudgetN: 3,
    budgetM: 1,
    missingOutputs: () => [],
    runTests: FAILING_TESTS,
  });
  await d.dispatch(call("run_typecheck", {}));
  assert.equal((await d.dispatch(call("finish", {}))).finished, false);
  await d.dispatch(call("run_tests", {}));
  assert.equal((await d.dispatch(call("finish", {}))).finished, true);
  assert.equal(d.stats.rejectedFinishes, 1);
});

test("finish guard: accepts finish on a green state with budget left", async () => {
  const { dispatcher: d } = dispatcher(workspace(), { finishGuard: true, checkBudgetN: 3 });
  assert.equal((await d.dispatch(call("run_tests", {}))).green, true);
  assert.equal((await d.dispatch(call("finish", {}))).finished, true);
  assert.equal(d.stats.rejectedFinishes, 0);
});

test("without the finish guard finish is accepted in every state and not counted", async () => {
  const states: Array<Partial<AgentToolEnvironment>> = [
    { missingOutputs: () => ["src/neu.ts"] },
    { runTypecheck: async () => ({ ok: false, output: "TS2322" }) },
    { runTests: FAILING_TESTS },
  ];
  for (const state of states) {
    for (const checked of [false, true]) {
      const { dispatcher: d } = dispatcher(workspace(), { checkBudgetN: 3, ...state });
      if (checked) {
        await d.dispatch(call("run_typecheck", {}));
        await d.dispatch(call("run_tests", {}));
      }
      const finish = await d.dispatch(call("finish", {}));
      assert.equal(finish.finished, true);
      assert.equal(finish.content, "Abgeschlossen. Der Harness bewertet jetzt den Arbeitsbaum.");
      assert.equal("rejectedFinishes" in d.stats, false);
    }
  }
});

test("without finish tool: definitions omit finish and a finish call counts as invalid", async () => {
  const { dispatcher: d } = dispatcher(workspace(), { checkBudgetN: 3, withoutFinish: true });
  assert.deepEqual(
    d.toolDefinitions.map((definition) => definition.function.name),
    AGENT_TOOL_DEFINITIONS.slice(0, -1).map((definition) => definition.function.name),
  );
  const finish = await d.dispatch(call("finish", { summary: "fertig" }));
  assert.equal(finish.finished, false);
  assert.equal(
    finish.content,
    'Fehler: unbekanntes Werkzeug "finish". Verfügbar: list_files, read_file, grep, write_file, edit_file, run_typecheck, run_tests',
  );
  assert.equal(d.stats.invalidCalls, 1);
  assert.equal("finish" in d.stats.calls, false);
  const { dispatcher: standard } = dispatcher(workspace());
  assert.equal(standard.toolDefinitions, AGENT_TOOL_DEFINITIONS);
  assert.match(
    (await standard.dispatch(call("rm_rf", {}))).content,
    /Verfügbar: list_files, read_file, grep, write_file, edit_file, run_typecheck, run_tests, finish$/,
  );
});

test("run_tests: an empty or whitespace-only filter is an unfiltered run", async () => {
  const { dispatcher: d, filters } = dispatcher(workspace(), { budgetM: 3 });
  const empty = await d.dispatch(call("run_tests", { filter: "" }));
  assert.match(empty.content, /^Testlauf 1\/3: bestanden /);
  assert.equal(empty.green, true);
  const blank = await d.dispatch(call("run_tests", { filter: " \n\t" }));
  assert.match(blank.content, /^Testlauf 2\/3: bestanden /);
  const named = await d.dispatch(call("run_tests", { filter: " rendert" }));
  assert.match(named.content, /^Testlauf 3\/3 \(Filter " rendert"\): bestanden /);
  assert.deepEqual(filters, [undefined, undefined, " rendert"]);
});

test("run_tests: a run that executes no test is not reported as passed and is never green", async () => {
  const { dispatcher: d } = dispatcher(workspace(), {
    runTests: async () => ({ ok: true, numPassed: 0, numFailed: 0, output: "" }),
  });
  const unfiltered = await d.dispatch(call("run_tests", {}));
  assert.equal(
    unfiltered.content,
    "Testlauf 1/2: keine Tests ausgeführt · 0 bestanden · 0 fehlgeschlagen · verbleibende Testläufe 1",
  );
  assert.equal(unfiltered.green, undefined);
  const filtered = await d.dispatch(call("run_tests", { filter: "x" }));
  assert.equal(
    filtered.content,
    'Testlauf 2/2 (Filter "x"): kein Test passt zum Filter · 0 bestanden · 0 fehlgeschlagen · verbleibende Testläufe 0',
  );
});

function statesDispatcher(ws: string, overrides: Partial<AgentToolEnvironment> = {}) {
  const runs: Array<string | undefined> = [];
  const { dispatcher: d } = dispatcher(ws, {
    checkBudgetN: 3,
    testBudgetStates: true,
    runTests: async (filter) => {
      runs.push(filter);
      return FAILING_TESTS();
    },
    ...overrides,
  });
  return { d, runs };
}

const writeA = (content: string) => call("write_file", { path: "src/a.ts", content });
const UNFILTERED_FAILED = "Testlauf: nicht bestanden · 0 bestanden · 1 fehlgeschlagen\n1 failed";

test("test budget states: an unfiltered run on an unchanged state repeats the stored result", async () => {
  const { d, runs } = statesDispatcher(workspace());
  await d.dispatch(writeA("export const a = 2;\n"));
  const first = await d.dispatch(call("run_tests", {}));
  assert.equal(first.content, `Prüfrunde 1/3 · verbleibende Prüfrunden 2\n${UNFILTERED_FAILED}`);
  assert.equal(d.stats.usedM, 0);
  await d.dispatch(call("run_typecheck", {}));
  await d.dispatch(call("run_tests", { filter: "x" }));
  const repeated = await d.dispatch(call("run_tests", { filter: "" }));
  assert.equal(repeated.content, `${REPEATED_TEST_RESULT}\n${first.content}`);
  assert.deepEqual(runs, [undefined, "x"]);
  assert.equal(d.stats.usedChecks, 1);
  assert.equal(d.stats.usedM, 1);
  assert.equal(d.stats.repeatedTestCalls, 1);

  await d.dispatch(writeA("export const a = 2;\n"));
  assert.match((await d.dispatch(call("run_tests", {}))).content, /^Stand unverändert/);
  await d.dispatch(writeA("export const a = 3;\n"));
  const second = await d.dispatch(call("run_tests", {}));
  assert.equal(second.content, `Prüfrunde 2/3 · verbleibende Prüfrunden 1\n${UNFILTERED_FAILED}`);
  assert.deepEqual(runs, [undefined, "x", undefined]);
  assert.equal(d.stats.usedChecks, 2);
  assert.equal(d.stats.repeatedTestCalls, 2);
});

test("test budget states: budgetM limits filtered runs only and the run_tests description matches", async () => {
  const { d, runs } = statesDispatcher(workspace());
  const first = await d.dispatch(call("run_tests", { filter: "a" }));
  assert.equal(
    first.content,
    'Prüfrunde 1/3 · verbleibende Prüfrunden 2\nGefilterter Testlauf 1/2 (Filter "a"): nicht bestanden · 0 bestanden · 1 fehlgeschlagen · verbleibende gefilterte Testläufe 1\n1 failed',
  );
  await d.dispatch(call("run_tests", { filter: "b" }));
  const third = await d.dispatch(call("run_tests", { filter: "c" }));
  assert.equal(
    third.content,
    "Fehler: Budget für gefilterte Testläufe erschöpft (2 von 2). Ungefilterte Testläufe bleiben möglich.",
  );
  assert.equal(d.testsExhausted, false);
  const unfiltered = await d.dispatch(call("run_tests", {}));
  assert.equal(
    unfiltered.content,
    `Prüfrunde 1/3 (gleicher Stand) · verbleibende Prüfrunden 2\n${UNFILTERED_FAILED}`,
  );
  assert.deepEqual(runs, ["a", "b", undefined]);
  assert.equal(d.stats.usedM, 2);

  assert.equal(d.toolDefinitions, AGENT_TOOL_DEFINITIONS_TEST_STATES);
  assert.deepEqual(
    d.toolDefinitions.map((definition) => definition.function.name),
    AGENT_TOOL_DEFINITIONS.map((definition) => definition.function.name),
  );
  const description = d.toolDefinitions[6]!.function.description!;
  assert.doesNotMatch(description, /Jeder Aufruf verbraucht einen Testlauf/);
  assert.match(description, /gefilterten Testlauf/);
  const { d: without } = statesDispatcher(workspace(), { withoutFinish: true });
  assert.equal(without.toolDefinitions, AGENT_TOOL_DEFINITIONS_TEST_STATES_WITHOUT_FINISH);
  assert.equal(without.toolDefinitions.length, 7);
});

test("test budget states: an infrastructure error stores no repeatable result", async () => {
  let calls = 0;
  const { d } = statesDispatcher(workspace(), {
    runTests: async () => {
      calls += 1;
      if (calls === 1) throw new AgentToolInfrastructureError("Container weg");
      return FAILING_TESTS();
    },
  });
  await assert.rejects(d.dispatch(call("run_tests", {})), AgentToolInfrastructureError);
  const next = await d.dispatch(call("run_tests", {}));
  assert.match(next.content, /^Prüfrunde 1\/3 \(gleicher Stand\)/);
  assert.equal(calls, 2);
  assert.equal(d.stats.repeatedTestCalls, 0);
});

test("test budget states: the finish guard does not count test runs", async () => {
  const { d } = statesDispatcher(workspace(), { finishGuard: true, budgetM: 1 });
  await d.dispatch(call("run_tests", { filter: "a" }));
  const refused = await d.dispatch(call("finish", {}));
  assert.equal(refused.finished, false);
  assert.match(refused.content, / Verbleibend: 2 Prüfrunden\.$/);
});

test("missing output hint always: every check reply names the unwritten target files", async () => {
  const environment = (d: () => AgentToolDispatcher): Partial<AgentToolEnvironment> => ({
    missingOutputHintAlways: true,
    missingOutputs: () =>
      ["src/a.ts", "src/neu.ts"].filter((file) => !d().stats.writtenFiles.includes(file)),
    runTests: FAILING_TESTS,
  });
  const { dispatcher: d } = dispatcher(
    workspace(),
    environment(() => d),
  );
  assert.equal(
    (await d.dispatch(call("run_typecheck", {}))).content,
    `Typecheck ohne Fehler\n${MISSING_OUTPUTS_LINE} src/a.ts, src/neu.ts`,
  );
  await d.dispatch(writeA("export const a = 2;\n"));
  assert.equal(
    (await d.dispatch(call("run_tests", {}))).content,
    `Testlauf 1/2: nicht bestanden · 0 bestanden · 1 fehlgeschlagen · verbleibende Testläufe 1\n${MISSING_OUTPUTS_LINE} src/neu.ts\n1 failed`,
  );
  await d.dispatch(call("write_file", { path: "src/neu.ts", content: "export {};\n" }));
  assert.equal((await d.dispatch(call("run_typecheck", {}))).content, "Typecheck ohne Fehler");

  const { d: states } = statesDispatcher(
    workspace(),
    environment(() => states),
  );
  await states.dispatch(call("run_tests", {}));
  assert.equal(
    (await states.dispatch(call("run_tests", {}))).content,
    `${REPEATED_TEST_RESULT}\nPrüfrunde 1/3 · verbleibende Prüfrunden 2\nTestlauf: nicht bestanden · 0 bestanden · 1 fehlgeschlagen\n${MISSING_OUTPUTS_LINE} src/a.ts, src/neu.ts\n1 failed`,
  );

  const { dispatcher: standard } = dispatcher(workspace(), {
    missingOutputs: () => ["src/neu.ts"],
  });
  assert.equal(
    (await standard.dispatch(call("run_typecheck", {}))).content,
    "Typecheck ohne Fehler",
  );
});
