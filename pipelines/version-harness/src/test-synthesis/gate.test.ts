import assert from "node:assert/strict";
import { test } from "vitest";
import {
  GATE_COLLECT_RUNS,
  collectGateRuns,
  evaluateGate,
  requestedCandidateTests,
  requestedCandidateTestsWithFactor,
  summarizeSourceCheck,
  t2TestDemand,
  type GateCollectRun,
  type GateRunResult,
} from "./gate.js";

function ok(numTests: number, numPassed = numTests): GateRunResult {
  return {
    ok: true,
    numTests,
    numPassed,
    numFailed: numTests - numPassed,
    execError: false,
    execErrorKind: null,
    failedTitles: [],
  };
}

function runs(overrides: Partial<GateCollectRun>[] = []): GateCollectRun[] {
  return Array.from({ length: GATE_COLLECT_RUNS }, (_, index) => ({
    run: index + 1,
    candidate: ok(6),
    combined: ok(24),
    ...overrides[index],
  }));
}

const gold = { originalNumTests: 18, originalNumPassed: 18 };

test("T2-Bedarf folgt min(N, 15)", () => {
  assert.equal(t2TestDemand(1), 1);
  assert.equal(t2TestDemand(14), 14);
  assert.equal(t2TestDemand(15), 15);
  assert.equal(t2TestDemand(89), 15);
  assert.equal(requestedCandidateTests(4), 8);
  assert.equal(requestedCandidateTests(89), 30);
});

test("the factor rule mirrors the cross-framework request count", () => {
  assert.equal(requestedCandidateTestsWithFactor(1, 1.4), 6);
  assert.equal(requestedCandidateTestsWithFactor(4, 1.4), 6);
  assert.equal(requestedCandidateTestsWithFactor(5, 1.4), 7);
  assert.equal(requestedCandidateTestsWithFactor(7, 1.4), 10);
  assert.equal(requestedCandidateTestsWithFactor(15, 1.4), 21);
  assert.equal(requestedCandidateTestsWithFactor(89, 1.4), 21);
});

test("fünf grüne Läufe mit unveränderter Original-Suite bestehen", () => {
  assert.deepEqual(evaluateGate({ runs: runs(), ...gold }), { verdict: "passed", reason: null });
});

test("weniger als fünf Läufe bestehen nicht", () => {
  const decision = evaluateGate({ runs: runs().slice(0, 4), ...gold });
  assert.equal(decision.verdict, "flaky-or-red");
  assert.match(decision.reason!, /unvollständig/);
});

test("ein einziger roter Lauf kippt das Gate", () => {
  const decision = evaluateGate({
    runs: runs([{}, {}, { run: 3, candidate: ok(6, 5), combined: ok(24, 23) }]),
    ...gold,
  });
  assert.equal(decision.verdict, "flaky-or-red");
  assert.match(decision.reason!, /Lauf 3/);
});

test("Kollektionsfehler wird eigenständig gemeldet", () => {
  const decision = evaluateGate({
    runs: runs([
      {
        run: 1,
        candidate: {
          ok: false,
          numTests: 0,
          numPassed: 0,
          numFailed: 0,
          execError: true,
          execErrorKind: "collection",
          failedTitles: [],
        },
        combined: ok(24),
      },
    ]),
    ...gold,
  });
  assert.equal(decision.verdict, "collection-failed");
});

test("vakuose Kandidatendatei besteht nicht", () => {
  const vacuous: GateRunResult = {
    ok: true,
    numTests: 0,
    numPassed: 0,
    numFailed: 0,
    execError: false,
    execErrorKind: null,
    failedTitles: [],
  };
  const decision = evaluateGate({
    runs: runs([{ run: 1, candidate: vacuous, combined: ok(18) }]),
    ...gold,
  });
  assert.equal(decision.verdict, "flaky-or-red");
  assert.match(decision.reason!, /vakuos/);
});

test("veränderte Original-Testzahl besteht nicht", () => {
  const decision = evaluateGate({
    runs: runs([{ run: 1, candidate: ok(6), combined: ok(23) }]),
    ...gold,
  });
  assert.equal(decision.verdict, "flaky-or-red");
  assert.match(decision.reason!, /Original-Testzahl verändert/);
});

test("übersprungene Original-Tests bestehen nicht", () => {
  // Grün, aber ein Original-Test wurde übersprungen: numFailed bleibt 0, numPassed sinkt.
  const skippedOriginal: GateRunResult = {
    ok: true,
    numTests: 24,
    numPassed: 23,
    numFailed: 0,
    execError: false,
    execErrorKind: null,
    failedTitles: [],
  };
  const decision = evaluateGate({
    runs: runs([{ run: 1, candidate: ok(6), combined: skippedOriginal }]),
    ...gold,
  });
  assert.equal(decision.verdict, "flaky-or-red");
  assert.match(decision.reason!, /bestandene Original-Tests verändert/);
});

test("gemockter Runner wird je Gate-Lauf einmal für Kandidat und Gesamtsuite aufgerufen", () => {
  const calls: string[][] = [];
  const collected = collectGateRuns({
    execute: (testFiles) => {
      calls.push(testFiles);
      return testFiles.length === 1 ? ok(6) : ok(24);
    },
    originalTestFiles: ["test/a.spec.ts", "test/b.spec.ts"],
    candidatePath: "test/a.synth.spec.ts",
  });
  assert.equal(collected.length, GATE_COLLECT_RUNS);
  assert.equal(calls.length, GATE_COLLECT_RUNS * 2);
  assert.deepEqual(calls[0], ["test/a.synth.spec.ts"]);
  assert.deepEqual(calls[1], ["test/a.spec.ts", "test/b.spec.ts", "test/a.synth.spec.ts"]);
  assert.deepEqual(
    collected.map((entry) => entry.run),
    [1, 2, 3, 4, 5],
  );
  assert.equal(
    evaluateGate({ runs: collected, originalNumTests: 18, originalNumPassed: 18 }).verdict,
    "passed",
  );
});

test("gemockter Runner mit einem roten Wiederholungslauf kippt das Gate", () => {
  let call = 0;
  const collected = collectGateRuns({
    execute: (testFiles) => {
      call++;
      if (testFiles.length === 1) return ok(6);
      // Achter Aufruf = Gesamtlauf des vierten Gate-Durchgangs.
      return call === 8 ? { ...ok(24, 23), ok: false } : ok(24);
    },
    originalTestFiles: ["test/a.spec.ts"],
    candidatePath: "test/a.synth.spec.ts",
  });
  const decision = evaluateGate({
    runs: collected,
    originalNumTests: 18,
    originalNumPassed: 18,
  });
  assert.equal(decision.verdict, "flaky-or-red");
  assert.match(decision.reason!, /Lauf 4/);
});

test("F→P-Quote wird aus dem Source-Lauf berechnet", () => {
  const check = summarizeSourceCheck(
    {
      ok: false,
      numTests: 4,
      numPassed: 1,
      numFailed: 3,
      execError: false,
      execErrorKind: null,
      failedTitles: ["kippt bei v2", "wirft", "liefert null"],
    },
    ["kippt bei v2", "wirft", "liefert null"],
  );
  assert.equal(check.status, "measured");
  assert.equal(check.status === "measured" && check.fToP, 0.75);
  assert.equal(check.status === "measured" && check.perTest.length, 3);
});

test("nicht kollektierender Source-Lauf liefert keine Kennzahl", () => {
  const check = summarizeSourceCheck(
    {
      ok: false,
      numTests: 0,
      numPassed: 0,
      numFailed: 0,
      execError: true,
      execErrorKind: "collection",
      failedTitles: [],
    },
    [],
  );
  assert.equal(check.status, "not-measurable");
});
