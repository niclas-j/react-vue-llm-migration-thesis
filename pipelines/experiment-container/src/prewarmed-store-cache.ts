import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPrewarmedStoreState, type PrewarmedStoreState } from "./prewarmed-stores.js";

/**
 * Host-side cache of unpacked prewarmed stores, one slot per dataset image. `experiment start`
 * moves a cached store into the run's work dir, `experiment finish` moves it back. Both are
 * renames, so the cache must sit on the work dir's filesystem; job workspaces hardlink into the
 * store, which rules out a separate bind mount.
 */

export const STORE_CACHE_DIR = "prewarmed-cache";
export const STORE_CACHE_KEEP_SLOTS = 2;
const STORE_DIR = "prewarmed";
const DEPENDENCY_DIR = "migration-dependencies";

export interface StoreCachePlan {
  enabled: boolean;
  cacheRoot: string;
  slot: string;
  /** `<cacheRoot>/<slot>/prewarmed`. */
  store: string;
  /** Why the cache is disabled; absent when enabled. */
  reason?: string;
}

export interface StoreCacheRecord {
  slot: string;
  enabled: boolean;
  claimed: boolean;
  reason?: string;
}

type Log = (message: string) => void;
const defaultLog: Log = (message) => process.stderr.write(`[store-cache] ${message}\n`);

export function storeCacheRoot(runsRoot: string): string {
  return path.join(path.dirname(path.resolve(runsRoot)), STORE_CACHE_DIR);
}

/**
 * Dataset image tags are `<bundle12>-<harnessSha12>`; the archive comes from the bundle, so every
 * harness commit shares one slot. The container still compares the archive identity and unpacks
 * afresh on a mismatch.
 */
export function storeCacheSlot(datasetImage: string): string {
  const shared = datasetImage.replace(/:([0-9a-f]{12})-[0-9a-f]{12}$/, ":$1");
  return shared.replace(/[^A-Za-z0-9._-]/g, "_");
}

function existingAncestor(dir: string): string {
  let current = path.resolve(dir);
  while (!fs.existsSync(current) && current !== path.dirname(current)) {
    current = path.dirname(current);
  }
  return current;
}

function defaultDevice(dir: string): number {
  return fs.statSync(existingAncestor(dir)).dev;
}

export function planStoreCache(options: {
  cacheRoot: string;
  work: string;
  datasetImage: string;
  disabled?: boolean;
  deviceOf?: (dir: string) => number;
}): StoreCachePlan {
  const slot = storeCacheSlot(options.datasetImage);
  const base = {
    cacheRoot: options.cacheRoot,
    slot,
    store: path.join(options.cacheRoot, slot, STORE_DIR),
  };
  if (options.disabled) return { ...base, enabled: false, reason: "--no-store-cache" };
  const deviceOf = options.deviceOf ?? defaultDevice;
  if (deviceOf(options.cacheRoot) !== deviceOf(options.work)) {
    return { ...base, enabled: false, reason: "cache root and work dir on different filesystems" };
  }
  return { ...base, enabled: true };
}

export function describeStoreCachePlan(plan: StoreCachePlan, work: string): string {
  if (!plan.enabled) return `disabled (${plan.reason})`;
  if (fs.existsSync(path.join(work, STORE_DIR))) {
    return `${plan.store}: work dir already has prewarmed, cache left alone`;
  }
  return fs.existsSync(plan.store)
    ? `${plan.store}: store present, would be claimed`
    : `${plan.store}: empty, the run unpacks the archive`;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Moves the cached store into `<work>/prewarmed`. A work dir that already has one is left as is. */
export function claimCachedStore(
  plan: StoreCachePlan,
  work: string,
  log: Log = defaultLog,
): boolean {
  if (!plan.enabled) return false;
  const target = path.join(work, STORE_DIR);
  if (fs.existsSync(target)) {
    log(`${target} already exists; cache slot ${plan.slot} left alone`);
    return false;
  }
  fs.mkdirSync(work, { recursive: true });
  try {
    fs.renameSync(plan.store, target);
  } catch (error) {
    // No cached store, or a concurrent start claimed it first.
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  // An empty slot dir would count as recent during eviction.
  try {
    fs.rmdirSync(path.dirname(plan.store));
  } catch {}
  log(`Claimed cached store ${plan.store} → ${target}`);
  return true;
}

function storeState(store: string): PrewarmedStoreState | null {
  return readPrewarmedStoreState(path.join(store, DEPENDENCY_DIR));
}

function keyCount(state: PrewarmedStoreState): number {
  return state.dependencyKeys === null ? Infinity : state.dependencyKeys.length;
}

export type StoreReturn = "returned" | "replaced" | "discarded" | "none";

/**
 * Moves `<work>/prewarmed` back into the cache slot when it carries the state file of a completed
 * extraction. If the slot already holds a store, the one with more dependency sets stays (the
 * existing one on a tie); a store from a different archive is always superseded by the newer one.
 */
export function returnStoreToCache(options: {
  cacheRoot: string;
  slot: string;
  work: string;
  keepSlots?: number;
  log?: Log;
}): StoreReturn {
  const log = options.log ?? defaultLog;
  const source = path.join(options.work, STORE_DIR);
  const incoming = fs.existsSync(source) ? storeState(source) : null;
  if (!incoming) return "none";
  const slotDir = path.join(options.cacheRoot, options.slot);
  const target = path.join(slotDir, STORE_DIR);
  let outcome: StoreReturn;
  if (fs.existsSync(target)) {
    const existing = storeState(target);
    const keepExisting =
      existing !== null &&
      isDeepStrictEqual(existing.archive, incoming.archive) &&
      keyCount(incoming) <= keyCount(existing);
    if (keepExisting) {
      fs.rmSync(source, { recursive: true, force: true });
      log(`Cache slot ${options.slot} already holds an equal or larger store; discarded ${source}`);
      outcome = "discarded";
    } else {
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(source, target);
      log(`Replaced cached store in slot ${options.slot} with ${source}`);
      outcome = "replaced";
    }
  } else {
    fs.mkdirSync(slotDir, { recursive: true });
    fs.renameSync(source, target);
    log(`Returned store ${source} → ${target}`);
    outcome = "returned";
  }
  const now = new Date();
  fs.utimesSync(slotDir, now, now);
  evictStoreCacheSlots(options.cacheRoot, options.keepSlots ?? STORE_CACHE_KEEP_SLOTS, log);
  return outcome;
}

/** Keeps the `keep` most recently used slots (by slot dir mtime) and removes the rest. */
export function evictStoreCacheSlots(
  cacheRoot: string,
  keep: number = STORE_CACHE_KEEP_SLOTS,
  log: Log = defaultLog,
): string[] {
  if (!fs.existsSync(cacheRoot)) return [];
  const slots = fs
    .readdirSync(cacheRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(cacheRoot, entry.name);
      return { dir, mtimeMs: fs.statSync(dir).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const evicted = slots.slice(keep).map(({ dir }) => dir);
  for (const dir of evicted) {
    fs.rmSync(dir, { recursive: true, force: true });
    log(`Evicted cache slot ${dir}`);
  }
  return evicted;
}
