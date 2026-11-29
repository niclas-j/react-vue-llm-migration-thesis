import assert from "node:assert/strict";
import { test } from "vitest";
import type { GateRunResult } from "./gate.js";
import {
  MAX_PRUNE_ROUNDS,
  countTestCases,
  pruneFailingTests,
  runTriageWithPruning,
  trimToTestBudget,
} from "./prune.js";

const HEADER = ["/*", " * synthetisch erzeugt", " */"].join("\n");

function file(body: string): string {
  return `${HEADER}\n${body}`;
}

function red(numTests: number, failedTitles: string[]): GateRunResult {
  return {
    ok: false,
    numTests,
    numPassed: numTests - failedTitles.length,
    numFailed: failedTitles.length,
    execError: false,
    execErrorKind: null,
    failedTitles,
  };
}

function green(numTests: number): GateRunResult {
  return {
    ok: true,
    numTests,
    numPassed: numTests,
    numFailed: 0,
    execError: false,
    execErrorKind: null,
    failedTitles: [],
  };
}

test("entfernt Blöcke mit einfachen, doppelten Anführungszeichen und Backticks", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it('eins', () => { expect(1).toBe(1) })",
      '  it("zwei", () => { expect(2).toBe(2) })',
      "  it(`drei`, () => { expect(3).toBe(3) })",
      "})",
      "",
    ].join("\n"),
  );
  const result = pruneFailingTests(code, ["eins", "zwei", "drei"]);
  assert.deepEqual(result.removed, ["eins", "zwei", "drei"]);
  assert.deepEqual(result.unmatched, []);
  assert.equal(countTestCases(result.code), 0);
  assert.match(result.code, /synthetisch erzeugt/);
  assert.equal(result.code.includes("expect(2)"), false);
});

test("balanciert verschachtelte Klammern und Objektliterale im Testkörper", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it('behalten', () => {",
      "    expect(fn({ a: [1, 2], b: (x) => x })).toEqual({ ok: true })",
      "  })",
      "",
      "  it('rot', async () => {",
      "    const wrapper = mount(Comp, { props: { pageDate: new Date(2016, 9, 1) } })",
      "    expect(wrapper.vm.cells.map((c) => c.month)).toEqual(['Jan'])",
      "  })",
      "",
      "  it('auch behalten', () => { expect(true).toBe(true) })",
      "})",
      "",
    ].join("\n"),
  );
  const result = pruneFailingTests(code, ["rot"]);
  assert.deepEqual(result.removed, ["rot"]);
  assert.equal(countTestCases(result.code), 2);
  assert.equal(result.code.includes("pageDate"), false);
  assert.match(result.code, /behalten/);
  assert.match(result.code, /auch behalten/);
  assert.equal(/\n[ \t]*\n[ \t]*\n/.test(result.code), false);
});

test("Kommentare und Strings mit it( im Körper stören die Balance nicht", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it('rot', () => {",
      "    // hier stünde ein weiteres it('inner', () => {",
      "    /* und ein Block mit it( */",
      "    expect('it(\\'text\\'').toContain('it(')",
      "    expect('x').toMatch(/it\\(/)",
      "  })",
      "",
      "  it('grün', () => { expect(1).toBe(1) })",
      "})",
      "",
    ].join("\n"),
  );
  const result = pruneFailingTests(code, ["rot"]);
  assert.deepEqual(result.removed, ["rot"]);
  assert.deepEqual(result.unmatched, []);
  assert.equal(countTestCases(result.code), 1);
  assert.match(result.code, /it\('grün'/);
  assert.equal(result.code.includes("toContain"), false);
});

test("nicht auffindbare Titel landen in unmatched, ohne den Code zu verändern", () => {
  const code = file(["describe('x', () => {", "  it('a', () => {})", "})", ""].join("\n"));
  const result = pruneFailingTests(code, ["gibt es nicht"]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.unmatched, ["gibt es nicht"]);
  assert.equal(result.code, code);
});

test("it.each wird nicht unterstützt und liefert unmatched", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it.each([1, 2])('rechnet %i', (n) => { expect(n).toBe(n) })",
      "  it('normal', () => {})",
      "})",
      "",
    ].join("\n"),
  );
  const result = pruneFailingTests(code, ["rechnet 1"]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.unmatched, ["rechnet 1"]);
  assert.equal(result.code, code);
});

test("der letzte Test lässt sich entfernen, der Header bleibt intakt", () => {
  const code = file(
    ["describe('x', () => {", "  it('einziger', () => { expect(1).toBe(1) });", "})", ""].join(
      "\n",
    ),
  );
  const result = pruneFailingTests(code, ["einziger"]);
  assert.equal(countTestCases(result.code), 0);
  assert.equal(result.code.startsWith(HEADER), true);
  assert.equal(result.code.includes("expect"), false);
  assert.match(result.code, /describe\('x', \(\) => \{\n\}\)/);
});

test("test( wird wie it( behandelt, verschachtelte Aufrufe bleiben unberührt", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  test('rot', () => { expect(await it()).toBe(1) })",
      "  test('grün', () => {})",
      "})",
      "",
    ].join("\n"),
  );
  const result = pruneFailingTests(code, ["rot"]);
  assert.deepEqual(result.removed, ["rot"]);
  assert.equal(countTestCases(result.code), 1);
});

test("Triage ohne roten Lauf prunt nicht", () => {
  const outcome = runTriageWithPruning({ code: "it('a', () => {})", execute: () => green(4) });
  assert.equal(outcome.green, true);
  assert.deepEqual(outcome.rounds, []);
  assert.equal(outcome.runs.length, 1);
});

test("Triage entfernt rote Titel und meldet den Kandidaten grün", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it('grün 1', () => {})",
      "  it('rot 1', () => {})",
      "  it('rot 2', () => {})",
      "})",
      "",
    ].join("\n"),
  );
  const results = [red(3, ["rot 1", "rot 2"]), green(1)];
  const seen: string[] = [];
  const outcome = runTriageWithPruning({
    code,
    execute: (current) => {
      seen.push(current);
      return results[seen.length - 1];
    },
  });
  assert.equal(outcome.green, true);
  assert.equal(outcome.rounds.length, 1);
  assert.deepEqual(outcome.rounds[0].removedTitles, ["rot 1", "rot 2"]);
  assert.equal(outcome.rounds[0].remainingTests, 1);
  assert.equal(countTestCases(outcome.code), 1);
  assert.equal(outcome.runs.length, 2);
});

test("Triage bricht nach der maximalen Rundenzahl rot ab", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it('a', () => {})",
      "  it('b', () => {})",
      "  it('c', () => {})",
      "  it('d', () => {})",
      "})",
      "",
    ].join("\n"),
  );
  const failures = [["a"], ["b"], ["c"]];
  let call = 0;
  const outcome = runTriageWithPruning({
    code,
    execute: () => red(4 - call, failures[call++]),
  });
  assert.equal(outcome.green, false);
  assert.equal(outcome.rounds.length, MAX_PRUNE_ROUNDS);
  assert.match(outcome.reason!, /2 Prune-Runden/);
  assert.equal(countTestCases(outcome.code), 2);
});

test("leergepruntes Ergebnis gilt als rot", () => {
  const code = file(["it('a', () => {})", "it('b', () => {})", ""].join("\n"));
  const outcome = runTriageWithPruning({ code, execute: () => red(2, ["a", "b"]) });
  assert.equal(outcome.green, false);
  assert.equal(outcome.rounds[0].remainingTests, 0);
  assert.match(outcome.reason!, /ohne verbleibende Tests/);
  assert.equal(outcome.runs.length, 1);
});

test("unauflösbare Titel verhindern das Pruning vollständig", () => {
  const code = file(["it('a', () => {})", "it('b', () => {})", ""].join("\n"));
  const outcome = runTriageWithPruning({ code, execute: () => red(2, ["a", "unbekannt"]) });
  assert.equal(outcome.green, false);
  assert.equal(outcome.code, code);
  assert.deepEqual(outcome.rounds[0].removedTitles, []);
  assert.deepEqual(outcome.rounds[0].unmatchedTitles, ["unbekannt"]);
  assert.match(outcome.reason!, /nicht eindeutig entfernbar/);
});

test("Kollektionsfehler beendet die Triage ohne Prune-Runde", () => {
  const outcome = runTriageWithPruning({
    code: file("it('a', () => {})"),
    execute: () => ({
      ok: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      execError: true,
      execErrorKind: "collection",
      failedTitles: [],
    }),
  });
  assert.equal(outcome.green, false);
  assert.deepEqual(outcome.rounds, []);
  assert.match(outcome.reason!, /collection/);
});

test("T2-Zuschnitt behält die ersten Tests in Dateireihenfolge und lässt den Header intakt", () => {
  const code = file(
    [
      "describe('suite', () => {",
      "  it('eins', () => { expect(1).toBe(1); });",
      "",
      "  it('zwei', () => { expect(2).toBe(2); });",
      "",
      "  it('drei', () => { expect(3).toBe(3); });",
      "});",
      "",
      "test('vier', () => { expect(4).toBe(4); });",
      "",
    ].join("\n"),
  );
  const trimmed = trimToTestBudget(code, 2);
  assert.equal(trimmed.before, 4);
  assert.equal(trimmed.after, 2);
  assert.deepEqual(trimmed.removedTitles, ["drei", "vier"]);
  assert.equal(countTestCases(trimmed.code), 2);
  assert.ok(trimmed.code.startsWith(HEADER));
  assert.match(trimmed.code, /'eins'/);
  assert.match(trimmed.code, /'zwei'/);
  assert.doesNotMatch(trimmed.code, /'drei'/);
  assert.doesNotMatch(trimmed.code, /'vier'/);
  assert.deepEqual(trimToTestBudget(code, 2), trimmed);
});

test("JSX-Schlusstags verschieben die Blockgrenze nicht", () => {
  const code = file(
    [
      "describe('x', () => {",
      "  it('eins', () => {",
      "    render(<Link to={target} />);",
      "  });",
      "",
      "  it('zwei', () => {",
      "    const child = vi.fn(() => <span>Text</span>);",
      "    expect(child).toBeDefined();",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  const trimmed = trimToTestBudget(code, 1);
  assert.deepEqual(trimmed.removedTitles, ["zwei"]);
  assert.match(trimmed.code, /render\(<Link to=\{target\} \/>\);\n  \}\);\n+\}\);\n$/);
  const pruned = pruneFailingTests(code, ["eins"]);
  assert.deepEqual(pruned.removed, ["eins"]);
  assert.match(pruned.code, /describe\('x', \(\) => \{\n+  it\('zwei'/);
  assert.match(pruned.code, /toBeDefined\(\);\n  \}\);\n\}\);\n$/);
});

test("T2-Zuschnitt lässt Kandidaten unter dem Bedarf unverändert", () => {
  const code = file("it('a', () => {});\nit('b', () => {});\n");
  const trimmed = trimToTestBudget(code, 15);
  assert.equal(trimmed.code, code);
  assert.equal(trimmed.before, 2);
  assert.equal(trimmed.after, 2);
  assert.deepEqual(trimmed.removedTitles, []);
});

test("T2-Zuschnitt verlangt einen ganzzahligen Bedarf >=1", () => {
  assert.throws(() => trimToTestBudget(file("it('a', () => {});"), 0), /ganzzahlig/);
});
