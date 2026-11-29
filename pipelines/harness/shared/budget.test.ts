/**
 * Unit-Tests der reinen Budget-Zustandslogik (Protokoll 08, Doppel-Budget "n-m-v1").
 * Ohne LLM/Vitest — nur die Zähl-/Klassifikationsfunktionen aus migrate.ts.
 * Ausführung: `npm test` (Vitest).
 */
import { test } from "vitest";
import assert from "node:assert/strict";
import {
  initBudgets,
  canContinue,
  spendCall,
  spendTest,
  nSaturated,
  mSaturated,
  classifyRound,
} from "./migrate.js";

test("initBudgets setzt Kapazitäten, Verbrauch = 0", () => {
  const b = initBudgets(10, 3);
  assert.deepEqual(b, { n: 10, m: 3, usedN: 0, usedM: 0 });
});

test("spendCall verbraucht nur n, spendTest nur m", () => {
  let b = initBudgets(10, 3);
  b = spendCall(b);
  assert.deepEqual(b, { n: 9, m: 3, usedN: 1, usedM: 0 });
  b = spendTest(b);
  assert.deepEqual(b, { n: 9, m: 2, usedN: 1, usedM: 1 });
});

test("statischer Fehler verbraucht nur n (klassifiziert als statisch)", () => {
  const c = classifyRound({
    typecheckOk: false,
    missingCount: 0,
    execError: false,
    assertionPass: false,
  });
  assert.equal(c.klasse, "statisch");
  assert.equal(c.assertionPhaseReached, false);
});

test("fehlende Module -> statisch", () => {
  const c = classifyRound({
    typecheckOk: true,
    missingCount: 2,
    execError: false,
    assertionPass: false,
  });
  assert.equal(c.klasse, "statisch");
});

test("Vitest-Collection/Crash vor Assertion -> statisch", () => {
  const c = classifyRound({
    typecheckOk: true,
    missingCount: 0,
    execError: true,
    assertionPass: false,
  });
  assert.equal(c.klasse, "statisch");
});

test("Assertion-Phase erreicht -> assertion, Ergebnis durchgereicht", () => {
  const fail = classifyRound({
    typecheckOk: true,
    missingCount: 0,
    execError: false,
    assertionPass: false,
  });
  assert.equal(fail.klasse, "assertion");
  assert.equal(fail.assertionPhaseReached, true);
  assert.equal(fail.pass, false);
  const pass = classifyRound({
    typecheckOk: true,
    missingCount: 0,
    execError: false,
    assertionPass: true,
  });
  assert.equal(pass.klasse, "assertion");
  assert.equal(pass.pass, true);
});

test("canContinue verlangt beide Budgets > 0; Sättigung korrekt", () => {
  const only = { n: 0, m: 2, usedN: 10, usedM: 1 };
  assert.equal(canContinue(only), false);
  assert.equal(nSaturated(only), true);
  assert.equal(mSaturated(only), false);
  const mOut = { n: 5, m: 0, usedN: 5, usedM: 3 };
  assert.equal(canContinue(mOut), false);
  assert.equal(mSaturated(mOut), true);
  const ok = { n: 5, m: 2, usedN: 5, usedM: 1 };
  assert.equal(canContinue(ok), true);
});

test("Szenario: 3 statische Runden dann n erschöpft (m unberührt)", () => {
  let b = initBudgets(3, 3); // kleines n für den Test
  const events: string[] = [];
  let round = 0;
  while (canContinue(b)) {
    round++;
    b = spendCall(b);
    const c = classifyRound({
      typecheckOk: false,
      missingCount: 0,
      execError: false,
      assertionPass: false,
    });
    events.push(c.klasse);
  }
  assert.equal(round, 3);
  assert.deepEqual(events, ["statisch", "statisch", "statisch"]);
  assert.equal(nSaturated(b), true);
  assert.equal(mSaturated(b), false);
  assert.equal(b.usedM, 0);
});

test("Szenario: 3 Assertion-Fails erschöpfen m, n bleibt (Assertion-Fail nicht terminal)", () => {
  let b = initBudgets(10, 3);
  let round = 0;
  while (canContinue(b)) {
    round++;
    b = spendCall(b);
    const c = classifyRound({
      typecheckOk: true,
      missingCount: 0,
      execError: false,
      assertionPass: false,
    });
    if (c.klasse === "assertion") b = spendTest(b);
  }
  assert.equal(round, 3);
  assert.equal(mSaturated(b), true);
  assert.equal(nSaturated(b), false);
  assert.equal(b.usedM, 3);
  assert.equal(b.usedN, 3);
});
