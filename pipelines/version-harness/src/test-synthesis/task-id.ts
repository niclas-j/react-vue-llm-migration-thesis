import { sha256Bytes } from "../../../experiment-core/src/fs.js";

/** Mirrors `safeId` in experiment-container/src/task-compilers.ts (task id of the version strand). */
export function taskIdFor(repo: string, symbolId: string, limit = 220): string {
  const value = `${repo}__${symbolId}`;
  const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 13)}_${sha256Bytes(value).slice(0, 12)}`;
}

export function parseShard(value: string): { index: number; count: number } {
  const match = value.match(/^(\d+)\/(\d+)$/);
  const index = match ? Number(match[1]) : NaN;
  const count = match ? Number(match[2]) : NaN;
  if (!(count >= 1 && index >= 1 && index <= count)) {
    throw new Error(`--shard must be <k>/<n> with 1 <= k <= n: ${value}`);
  }
  return { index, count };
}

/**
 * Tasks of shard `index` of `count`. A repository lands in exactly one shard, because parallel
 * shards share its `work/<repo>` worktrees; repositories go largest first to the smallest shard.
 */
export function shardByRepository<T>(
  items: T[],
  repoOf: (item: T) => string,
  shard: { index: number; count: number },
): T[] {
  const sizes = new Map<string, number>();
  for (const item of items) sizes.set(repoOf(item), (sizes.get(repoOf(item)) ?? 0) + 1);
  const repos = [...sizes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const load = Array.from({ length: shard.count }, () => 0);
  const owner = new Map<string, number>();
  for (const [repo, size] of repos) {
    const target = load.indexOf(Math.min(...load));
    owner.set(repo, target + 1);
    load[target] += size;
  }
  return items.filter((item) => owner.get(repoOf(item)) === shard.index);
}
