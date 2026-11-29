import { describe, expect, it } from "vitest";
import { AsyncSemaphore } from "./async-semaphore.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("AsyncSemaphore", () => {
  it("lässt höchstens limit Tasks gleichzeitig laufen", async () => {
    const semaphore = new AsyncSemaphore(2);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    let running = 0;
    let peak = 0;

    const tasks = gates.map((gate) =>
      semaphore.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await gate.promise;
        running -= 1;
      }),
    );

    await Promise.resolve();
    expect(running).toBe(2);
    for (const gate of gates) gate.resolve();
    await Promise.all(tasks);

    expect(peak).toBe(2);
    expect(semaphore.active()).toBe(0);
    expect(semaphore.pending()).toBe(0);
  });

  it("weckt Wartende in Eingangsreihenfolge", async () => {
    const semaphore = new AsyncSemaphore(2);
    const order: number[] = [];
    const gates = [deferred(), deferred(), deferred(), deferred(), deferred()];

    const tasks = gates.map((gate, index) =>
      semaphore.run(async () => {
        order.push(index);
        await gate.promise;
      }),
    );

    await Promise.resolve();
    expect(semaphore.pending()).toBe(3);
    gates[1].resolve();
    gates[0].resolve();
    await Promise.resolve();
    await Promise.resolve();
    for (const gate of gates) gate.resolve();
    await Promise.all(tasks);

    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it("gibt den Slot auch bei einem Fehler frei", async () => {
    const semaphore = new AsyncSemaphore(1);

    await expect(
      semaphore.run(async () => {
        throw new Error("Build kaputt");
      }),
    ).rejects.toThrow("Build kaputt");
    expect(semaphore.active()).toBe(0);

    await expect(semaphore.run(async () => "ok")).resolves.toBe("ok");
    expect(semaphore.active()).toBe(0);
  });

  it("verweigert ein unbrauchbares Limit", () => {
    expect(() => new AsyncSemaphore(0)).toThrow(RangeError);
  });
});
