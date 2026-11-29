import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  claimCachedStore,
  evictStoreCacheSlots,
  planStoreCache,
  returnStoreToCache,
  storeCacheRoot,
  storeCacheSlot,
} from "./prewarmed-store-cache.js";
import { PREWARMED_STORE_STATE_FILE } from "./prewarmed-stores.js";

const IMAGE = "masterarbeit-dataset:9ea1eea5100c-ce6be2589ad0";
const SLOT = "masterarbeit-dataset_9ea1eea5100c";
const ARCHIVE = { size: 10, mtimeMs: 1, sampleSha256: "a".repeat(64) };
const roots: string[] = [];
const silent = () => {};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function layout() {
  fs.mkdirSync("/var/tmp", { recursive: true });
  const root = fs.mkdtempSync(path.join("/var/tmp", "store-cache-test-"));
  roots.push(root);
  const runsRoot = path.join(root, "runs");
  const cacheRoot = storeCacheRoot(runsRoot);
  const work = path.join(runsRoot, "lauf", "work");
  fs.mkdirSync(work, { recursive: true });
  return { root, runsRoot, cacheRoot, work };
}

function writeStore(
  prewarmed: string,
  options: { keys?: string[] | null; marker?: string; archive?: typeof ARCHIVE; state?: boolean },
) {
  const dependencies = path.join(prewarmed, "migration-dependencies");
  fs.mkdirSync(path.join(dependencies, "key-a", "tree"), { recursive: true });
  fs.mkdirSync(path.join(prewarmed, "migration-runtimes"), { recursive: true });
  fs.writeFileSync(path.join(prewarmed, "marker"), options.marker ?? "store");
  if (options.state === false) return;
  fs.writeFileSync(
    path.join(dependencies, PREWARMED_STORE_STATE_FILE),
    JSON.stringify({
      schemaVersion: "prewarmed-store-state-v1",
      archive: options.archive ?? ARCHIVE,
      dependencyKeys: options.keys === undefined ? ["key-a"] : options.keys,
    }),
  );
}

function marker(prewarmed: string): string {
  return fs.readFileSync(path.join(prewarmed, "marker"), "utf8");
}

describe("store cache plan", () => {
  test("derives cache root next to the runs root and a sanitized slot", () => {
    expect(storeCacheRoot("/srv/scratch/runs")).toBe("/srv/scratch/prewarmed-cache");
    expect(storeCacheSlot(IMAGE)).toBe(SLOT);
    expect(storeCacheSlot("masterarbeit-dataset:9ea1eea5100c-e922e6d86016")).toBe(SLOT);
    expect(storeCacheSlot("registry:5000/other:latest")).toBe("registry_5000_other_latest");
  });

  test("is disabled across filesystems and with the opt-out", () => {
    const { cacheRoot, work } = layout();
    const across = planStoreCache({
      cacheRoot,
      work,
      datasetImage: IMAGE,
      deviceOf: (dir) => (dir === cacheRoot ? 1 : 2),
    });
    expect(across.enabled).toBe(false);
    expect(across.reason).toMatch(/different filesystems/);
    expect(claimCachedStore(across, work, silent)).toBe(false);
    const optedOut = planStoreCache({ cacheRoot, work, datasetImage: IMAGE, disabled: true });
    expect(optedOut).toMatchObject({ enabled: false, reason: "--no-store-cache" });
    expect(planStoreCache({ cacheRoot, work, datasetImage: IMAGE }).enabled).toBe(true);
  });
});

describe("claim on start", () => {
  test("moves a cached store into the work dir and drops the empty slot", () => {
    const { cacheRoot, work } = layout();
    const plan = planStoreCache({ cacheRoot, work, datasetImage: IMAGE });
    writeStore(plan.store, { marker: "cached" });
    expect(claimCachedStore(plan, work, silent)).toBe(true);
    expect(marker(path.join(work, "prewarmed"))).toBe("cached");
    expect(fs.existsSync(path.join(cacheRoot, SLOT))).toBe(false);
  });

  test("does nothing without a cached store", () => {
    const { cacheRoot, work } = layout();
    const plan = planStoreCache({ cacheRoot, work, datasetImage: IMAGE });
    expect(claimCachedStore(plan, work, silent)).toBe(false);
    expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(false);
  });

  test("continues without a store when a concurrent start claimed it first", () => {
    const { cacheRoot, work } = layout();
    const plan = planStoreCache({ cacheRoot, work, datasetImage: IMAGE });
    writeStore(plan.store, {});
    const other = path.join(path.dirname(path.dirname(work)), "other", "work");
    expect(claimCachedStore(plan, other, silent)).toBe(true);
    expect(claimCachedStore(plan, work, silent)).toBe(false);
    expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(false);
  });

  test("leaves the cache alone when the work dir already has prewarmed (resume)", () => {
    const { cacheRoot, work } = layout();
    const plan = planStoreCache({ cacheRoot, work, datasetImage: IMAGE });
    writeStore(plan.store, { marker: "cached" });
    writeStore(path.join(work, "prewarmed"), { marker: "own" });
    expect(claimCachedStore(plan, work, silent)).toBe(false);
    expect(marker(plan.store)).toBe("cached");
    expect(marker(path.join(work, "prewarmed"))).toBe("own");
  });
});

describe("return on finish", () => {
  test("moves a completed store into an empty slot", () => {
    const { cacheRoot, work } = layout();
    writeStore(path.join(work, "prewarmed"), { marker: "run" });
    expect(returnStoreToCache({ cacheRoot, slot: SLOT, work, log: silent })).toBe("returned");
    expect(marker(path.join(cacheRoot, SLOT, "prewarmed"))).toBe("run");
    expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(false);
  });

  test("replaces a cached store with fewer dependency sets", () => {
    const { cacheRoot, work } = layout();
    writeStore(path.join(cacheRoot, SLOT, "prewarmed"), { marker: "cached", keys: ["key-a"] });
    writeStore(path.join(work, "prewarmed"), { marker: "run", keys: ["key-a", "key-b"] });
    expect(returnStoreToCache({ cacheRoot, slot: SLOT, work, log: silent })).toBe("replaced");
    expect(marker(path.join(cacheRoot, SLOT, "prewarmed"))).toBe("run");
    expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(false);
  });

  test("keeps a cached store with more sets or the whole archive and discards the run's", () => {
    const { cacheRoot, work } = layout();
    writeStore(path.join(cacheRoot, SLOT, "prewarmed"), { marker: "cached", keys: null });
    writeStore(path.join(work, "prewarmed"), { marker: "run", keys: ["key-a", "key-b"] });
    expect(returnStoreToCache({ cacheRoot, slot: SLOT, work, log: silent })).toBe("discarded");
    expect(marker(path.join(cacheRoot, SLOT, "prewarmed"))).toBe("cached");
    expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(false);
  });

  test("keeps the cached store on a tie", () => {
    const { cacheRoot, work } = layout();
    writeStore(path.join(cacheRoot, SLOT, "prewarmed"), { marker: "cached" });
    writeStore(path.join(work, "prewarmed"), { marker: "run" });
    expect(returnStoreToCache({ cacheRoot, slot: SLOT, work, log: silent })).toBe("discarded");
    expect(marker(path.join(cacheRoot, SLOT, "prewarmed"))).toBe("cached");
  });

  test("prefers the run's store when the cached one came from a different archive", () => {
    const { cacheRoot, work } = layout();
    writeStore(path.join(cacheRoot, SLOT, "prewarmed"), {
      marker: "cached",
      keys: null,
      archive: { ...ARCHIVE, size: 11 },
    });
    writeStore(path.join(work, "prewarmed"), { marker: "run" });
    expect(returnStoreToCache({ cacheRoot, slot: SLOT, work, log: silent })).toBe("replaced");
    expect(marker(path.join(cacheRoot, SLOT, "prewarmed"))).toBe("run");
  });

  test("leaves a store without state file (interrupted unpack) for the leftovers cleanup", () => {
    const { cacheRoot, work } = layout();
    writeStore(path.join(work, "prewarmed"), { state: false });
    expect(returnStoreToCache({ cacheRoot, slot: SLOT, work, log: silent })).toBe("none");
    expect(fs.existsSync(path.join(cacheRoot, SLOT))).toBe(false);
    expect(fs.existsSync(path.join(work, "prewarmed"))).toBe(true);
  });
});

describe("eviction", () => {
  test("keeps the two most recently used slots", () => {
    const { cacheRoot, work } = layout();
    for (const [index, slot] of ["old", "middle"].entries()) {
      writeStore(path.join(cacheRoot, slot, "prewarmed"), {});
      const at = new Date(Date.now() - (10 - index) * 60_000);
      fs.utimesSync(path.join(cacheRoot, slot), at, at);
    }
    writeStore(path.join(work, "prewarmed"), {});
    const evicted: string[] = [];
    returnStoreToCache({
      cacheRoot,
      slot: SLOT,
      work,
      log: (message) => evicted.push(message),
    });
    expect(fs.readdirSync(cacheRoot).sort()).toEqual([SLOT, "middle"].sort());
    expect(evicted.some((line) => line.includes(path.join(cacheRoot, "old")))).toBe(true);
    expect(evictStoreCacheSlots(cacheRoot, 2, silent)).toEqual([]);
  });
});
