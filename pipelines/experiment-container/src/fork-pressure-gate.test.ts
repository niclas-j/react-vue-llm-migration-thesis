import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ForkPressureGate } from "./fork-pressure-gate.js";

function testGate(): { gate: ForkPressureGate; sleeps: number[]; advance: (ms: number) => void } {
  let now = 1_000;
  const sleeps: number[] = [];
  const gate = new ForkPressureGate(
    () => now,
    async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  );
  return { gate, sleeps, advance: (ms) => (now += ms) };
}

describe("ForkPressureGate", () => {
  it("verdoppelt die Pause bis zur Obergrenze", () => {
    const { gate, advance } = testGate();
    const pauses: number[] = [];
    for (let index = 0; index < 6; index++) {
      pauses.push(gate.trip());
      advance(600_000);
    }
    assert.deepEqual(pauses, [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    assert.equal(gate.trips, 6);
  });

  it("wartet ohne laufende Pause nicht", async () => {
    const { gate, sleeps } = testGate();
    assert.equal(await gate.wait(), 0);
    assert.deepEqual(sleeps, []);
  });

  it("meldet eine laufende Pause bis zu deren Ende", () => {
    const { gate, advance } = testGate();
    assert.equal(gate.isPaused(), false);
    gate.trip();
    assert.equal(gate.isPaused(), true);
    advance(29_999);
    assert.equal(gate.isPaused(), true);
    advance(1);
    assert.equal(gate.isPaused(), false);
  });

  it("wartet die Restzeit einer laufenden Pause ab", async () => {
    const { gate, sleeps, advance } = testGate();
    gate.trip();
    advance(10_000);
    assert.equal(await gate.wait(), 20_000);
    assert.deepEqual(sleeps, [20_000]);
  });

  it("schiebt das Pausenende bei erneutem Auslösen nach hinten", async () => {
    const { gate, sleeps, advance } = testGate();
    gate.trip();
    advance(1_000);
    gate.trip();
    await gate.wait();
    assert.deepEqual(sleeps, [60_000]);
    assert.equal(gate.trips, 2);
  });

  it("wartet weiter, wenn die Pause während des Wartens verlängert wird", async () => {
    let now = 1_000;
    const sleeps: number[] = [];
    const gate: ForkPressureGate = new ForkPressureGate(
      () => now,
      async (ms) => {
        sleeps.push(ms);
        now += ms;
        if (sleeps.length === 1) gate.trip();
      },
    );
    gate.trip();
    assert.equal(await gate.wait(), 90_000);
    assert.deepEqual(sleeps, [30_000, 60_000]);
  });
});
