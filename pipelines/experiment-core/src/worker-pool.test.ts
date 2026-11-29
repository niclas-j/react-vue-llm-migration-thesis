import assert from "node:assert/strict";
import { test } from "vitest";
import { runWorkerPool } from "./worker-pool.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("begrenzt die Zahl gleichzeitig laufender Tasks", async () => {
  let active = 0;
  let maximum = 0;
  const summary = await runWorkerPool({
    jobs: [1, 2, 3, 4, 5],
    concurrency: 2,
    execute: async () => {
      active++;
      maximum = Math.max(maximum, active);
      await wait(5);
      active--;
      return 0;
    },
    failed: (code) => code !== 0,
  });

  assert.equal(maximum, 2);
  assert.equal(summary.results.length, 5);
  assert.equal(summary.stoppedEarly, false);
  assert.equal(summary.notStarted, 0);
});

test("halt beendet die Vergabe, laufende Jobs laufen zu Ende", async () => {
  const started: number[] = [];
  let stop = false;
  const summary = await runWorkerPool({
    jobs: [1, 2, 3, 4, 5],
    concurrency: 2,
    stopOnFailure: false,
    halt: () => stop,
    execute: async (job) => {
      started.push(job);
      if (job === 2) stop = true;
      await wait(5);
      return 0;
    },
    failed: () => false,
  });

  assert.deepEqual(started, [1, 2]);
  assert.equal(summary.results.length, 2);
  assert.equal(summary.stoppedEarly, true);
  assert.equal(summary.notStarted, 3);
});

test("startet nach einem Infrastrukturfehler keine weiteren Tasks", async () => {
  const started: number[] = [];
  const summary = await runWorkerPool({
    jobs: [0, 1, 2, 3, 4],
    concurrency: 2,
    execute: async (job) => {
      started.push(job);
      await wait(job === 0 ? 5 : 20);
      return job === 0 ? 1 : 0;
    },
    failed: (code) => code !== 0,
  });

  assert.equal(summary.stoppedEarly, true);
  assert.deepEqual(started.sort(), [0, 1]);
  assert.equal(summary.notStarted, 3);
});

test("signalisiert bereits laufenden Tasks sofort den Abbruch", async () => {
  let siblingAborted = false;
  const summary = await runWorkerPool({
    jobs: [0, 1, 2],
    concurrency: 2,
    execute: async (job, _index, signal): Promise<number> => {
      if (job === 0) {
        await wait(5);
        return 1;
      }
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            siblingAborted = true;
            resolve();
          },
          { once: true },
        ),
      );
      return 130;
    },
    failed: (code) => code !== 0,
  });

  assert.equal(siblingAborted, true);
  assert.equal(summary.notStarted, 1);
  assert.equal(summary.results.find((r) => r.job === 1)?.aborted, true);
});

test("setzt unabhängige Tasks nach joblokalen Infrastrukturfehlern explizit fort", async () => {
  const started: number[] = [];
  const summary = await runWorkerPool({
    jobs: [0, 1, 2, 3, 4],
    concurrency: 2,
    execute: async (job) => {
      started.push(job);
      await wait(2);
      return job === 0 || job === 3 ? 1 : 0;
    },
    resourceKey: (_, index) => String(index),
    failed: (code) => code !== 0,
    stopOnFailure: false,
  });

  assert.deepEqual(started.sort(), [0, 1, 2, 3, 4]);
  assert.equal(summary.results.filter((result) => result.result !== 0).length, 2);
  assert.equal(summary.stoppedEarly, false);
  assert.equal(summary.notStarted, 0);
  assert.equal(
    summary.results.some((result) => result.aborted),
    false,
  );
});

test("maskiert keine Orchestrator-Exception als joblokalen Exitcode", async () => {
  await assert.rejects(
    runWorkerPool({
      jobs: [0, 1],
      concurrency: 1,
      execute: async () => {
        throw new Error("Artefaktspeicher nicht beschreibbar");
      },
      resourceKey: (_, index) => String(index),
      failed: (code) => code !== 0,
      stopOnFailure: false,
    }),
    /Artefaktspeicher nicht beschreibbar/,
  );
});

test("führt Tasks derselben Ressource nicht gleichzeitig aus", async () => {
  const active = new Set<string>();
  let overlap = false;
  const jobs = [
    { repo: "a", id: 1 },
    { repo: "a", id: 2 },
    { repo: "b", id: 3 },
    { repo: "b", id: 4 },
  ];

  const summary = await runWorkerPool({
    jobs,
    concurrency: 2,
    execute: async (job) => {
      if (active.has(job.repo)) overlap = true;
      active.add(job.repo);
      await wait(5);
      active.delete(job.repo);
      return 0;
    },
    resourceKey: (job) => job.repo,
    failed: (code) => code !== 0,
  });

  assert.equal(overlap, false);
  assert.equal(summary.results.length, 4);
});

test("führt ohne resourceKey auch gleichartige Tasks gleichzeitig aus", async () => {
  let active = 0;
  let maximum = 0;
  const jobs = [
    { repo: "a", id: 1 },
    { repo: "a", id: 2 },
  ];

  const summary = await runWorkerPool({
    jobs,
    concurrency: 2,
    execute: async () => {
      active++;
      maximum = Math.max(maximum, active);
      await wait(5);
      active--;
      return 0;
    },
    failed: (code) => code !== 0,
  });

  assert.equal(maximum, 2);
  assert.equal(summary.results.length, 2);
});
