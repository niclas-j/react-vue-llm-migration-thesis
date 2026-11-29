/**
 * Persistenter, partieller Bare-Spiegel je Repository (nur Commits und Bäume). Der
 * Arbeitsklon `repo` wird per `--shared` (Alternates) daraus erzeugt und erhält GitHub als
 * Promisor-Remote: Blobs der beiden Migrationsstände lädt Git beim Materialisieren der
 * Worktrees wie bisher nach, landen aber nur im entsorgbaren Arbeitsklon. Der Spiegel bleibt
 * über --dispose-worktrees/--prune-rejected hinweg erhalten und wird nicht automatisch
 * bereinigt.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isInside } from "../../experiment-core/src/fs.js";
import { versionWorkRoot } from "../../experiment-core/src/data-paths.js";
import { repoSlug } from "./config.js";
import { repositoryCloneArgs } from "./repository-clone.js";

export const GIT_CACHE_ENV = "MA_GIT_CACHE";

export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: string[], cwd: string) => GitResult;

export interface RequiredCommit {
  sha: string;
  refLabel: string;
}

export function githubUrl(repository: string): string {
  return `https://github.com/${repository}.git`;
}

/**
 * Standard ist ein Geschwister des Versions-Arbeitsordners. Beide Migrationsrichtungen liegen
 * unterhalb von versionWorkRoot() und teilen sich so denselben Spiegel je Repository.
 */
export function gitCacheRoot(
  workRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  defaultWorkRoot: string = versionWorkRoot(),
): string {
  if (env[GIT_CACHE_ENV]) return path.resolve(env[GIT_CACHE_ENV]!);
  const family = isInside(defaultWorkRoot, path.resolve(workRoot))
    ? defaultWorkRoot
    : path.resolve(workRoot);
  return path.join(path.dirname(family), "git-cache");
}

export function gitCachePath(cacheRoot: string, repository: string): string {
  return path.join(cacheRoot, `${repoSlug(repository)}.git`);
}

export function cacheCloneArgs(remoteUrl: string, cacheDir: string): string[] {
  return ["clone", "--bare", "--filter=blob:none", "--quiet", remoteUrl, cacheDir];
}

/** Ein eigener Ref hält per SHA geholte Commits über ein späteres `git gc` im Spiegel erreichbar. */
export function cacheFetchCommitArgs(sha: string): string[] {
  return [
    "fetch",
    "--filter=blob:none",
    "--no-tags",
    "--quiet",
    "origin",
    `${sha}:refs/vh/keep/${sha}`,
  ];
}

export function cacheFetchPullMergeArgs(pullRequest: string): string[] {
  return [
    "fetch",
    "--filter=blob:none",
    "--no-tags",
    "--quiet",
    "origin",
    `+refs/pull/${pullRequest}/merge:refs/vh/pr-${pullRequest}-merge`,
  ];
}

export function cloneFromCacheArgs(cacheDir: string, destination: string): string[] {
  return ["clone", "--shared", "--no-checkout", "--quiet", cacheDir, destination];
}

/** Macht den Arbeitsklon zu einem Partial Clone mit GitHub als Promisor für fehlende Blobs. */
export function promisorConfigArgs(remoteUrl: string): string[][] {
  return [
    ["remote", "set-url", "origin", remoteUrl],
    ["config", "core.repositoryformatversion", "1"],
    ["config", "remote.origin.promisor", "true"],
    ["config", "remote.origin.partialclonefilter", "blob:none"],
    ["config", "extensions.partialClone", "origin"],
  ];
}

/** Ohne --no-lazy-fetch holte der Promisor-Mechanismus fehlende Commits unbemerkt und ohne Ref. */
function commitPresent(run: GitRunner, gitDir: string, sha: string): boolean {
  return run(["--no-lazy-fetch", "cat-file", "-e", `${sha}^{commit}`], gitDir).status === 0;
}

function sleepMs(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Prozessübergreifende Sperre je Spiegel: Vue- und React-Batches können dasselbe Repository
 * gleichzeitig anfordern, parallele Fetches in denselben Bare-Spiegel kollidieren an Ref-Locks.
 */
export function withCacheLock<T>(
  cacheDir: string,
  operation: () => T,
  options: { timeoutMs?: number; staleMs?: number; pollMs?: number } = {},
): T {
  const lock = `${cacheDir}.lock`;
  const timeoutMs = options.timeoutMs ?? 30 * 60_000;
  const staleMs = options.staleMs ?? 2 * 60 * 60_000;
  const pollMs = options.pollMs ?? 1000;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Git-Cache-Sperre belegt: ${lock}`);
      sleepMs(pollMs);
    }
  }
  try {
    return operation();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export function directorySizeBytes(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) {
        try {
          total += fs.statSync(absolute).size;
        } catch {
          continue;
        }
      }
    }
  }
  return total;
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Legt den Spiegel bei Bedarf an und holt nur fehlende Commits nach. */
export function ensureGitCache(options: {
  repository: string;
  cacheDir: string;
  commits: RequiredCommit[];
  run: GitRunner;
  remoteUrl?: string;
  log?: (message: string) => void;
}): { created: boolean; fetched: string[] } {
  const log = options.log ?? ((message: string) => console.error(message));
  const remoteUrl = options.remoteUrl ?? githubUrl(options.repository);
  const { cacheDir, run } = options;
  fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
  return withCacheLock(cacheDir, () => {
    let created = false;
    const valid =
      fs.existsSync(cacheDir) &&
      run(["rev-parse", "--is-bare-repository"], cacheDir).stdout.trim() === "true";
    if (!valid) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      const temporary = `${cacheDir}.tmp-${process.pid}`;
      fs.rmSync(temporary, { recursive: true, force: true });
      log(`[git-cache] lege Spiegel an: ${cacheDir}`);
      const cloned = run(cacheCloneArgs(remoteUrl, temporary), path.dirname(cacheDir));
      if (cloned.status !== 0) {
        fs.rmSync(temporary, { recursive: true, force: true });
        throw new Error(`Spiegel-Klon fehlgeschlagen: ${cloned.stderr.slice(0, 400)}`);
      }
      fs.renameSync(temporary, cacheDir);
      created = true;
    }
    const fetched: string[] = [];
    for (const commit of options.commits) {
      if (commitPresent(run, cacheDir, commit.sha)) continue;
      const direct = run(cacheFetchCommitArgs(commit.sha), cacheDir);
      const pullRequest = commit.refLabel.match(/PR #(\d+)/)?.[1];
      if (direct.status !== 0 && pullRequest && /merge/.test(commit.refLabel)) {
        run(cacheFetchPullMergeArgs(pullRequest), cacheDir);
      }
      if (commitPresent(run, cacheDir, commit.sha)) {
        fetched.push(commit.sha);
      } else {
        // Der Arbeitsklon versucht den Commit anschließend selbst über ensureCommit.
        log(`[git-cache] Commit ${commit.sha} (${commit.refLabel}) nicht im Spiegel verfügbar`);
      }
    }
    return { created, fetched };
  });
}

/**
 * Erzeugt `repoDir` aus dem Spiegel; scheitert der Spiegel, folgt der bisherige Direktklon.
 * Wirft nur, wenn auch der Direktklon scheitert.
 */
export function cloneRepositoryWithCache(options: {
  repository: string;
  repoDir: string;
  cacheRoot: string | null;
  commits: RequiredCommit[];
  run: GitRunner;
  remoteUrl?: string;
  log?: (message: string) => void;
  onStep?: (step: "git-cache" | "clone", seconds: number) => void;
}): { source: "cache" | "direct"; cacheDir: string | null; warning?: string } {
  const log = options.log ?? ((message: string) => console.error(message));
  const remoteUrl = options.remoteUrl ?? githubUrl(options.repository);
  const workdir = path.dirname(options.repoDir);
  const measure = <T>(step: "git-cache" | "clone", operation: () => T): T => {
    const started = performance.now();
    try {
      return operation();
    } finally {
      options.onStep?.(step, (performance.now() - started) / 1000);
    }
  };
  let warning: string | undefined;
  if (options.cacheRoot) {
    const cacheDir = gitCachePath(options.cacheRoot, options.repository);
    try {
      const cache = measure("git-cache", () =>
        ensureGitCache({
          repository: options.repository,
          cacheDir,
          commits: options.commits,
          run: options.run,
          remoteUrl,
          log,
        }),
      );
      measure("clone", () => {
        const cloned = options.run(cloneFromCacheArgs(cacheDir, options.repoDir), workdir);
        if (cloned.status !== 0) {
          throw new Error(`Klon aus Spiegel fehlgeschlagen: ${cloned.stderr.slice(0, 400)}`);
        }
        for (const args of promisorConfigArgs(remoteUrl)) {
          const configured = options.run(args, options.repoDir);
          if (configured.status !== 0) {
            throw new Error(
              `git ${args.join(" ")} fehlgeschlagen: ${configured.stderr.slice(0, 400)}`,
            );
          }
        }
      });
      log(
        `[git-cache] ${options.repository}: Arbeitsklon aus Spiegel (${cache.created ? "neu angelegt" : "wiederverwendet"}` +
          `${cache.fetched.length ? `, ${cache.fetched.length} Commit(s) nachgeholt` : ""}); ` +
          `Spiegel belegt ${formatMegabytes(directorySizeBytes(cacheDir))} unter ${options.cacheRoot} (kein automatisches GC)`,
      );
      return { source: "cache", cacheDir };
    } catch (error) {
      warning = error instanceof Error ? error.message : String(error);
      log(`[git-cache] Warnung: ${warning}; falle auf Direktklon zurück`);
      fs.rmSync(options.repoDir, { recursive: true, force: true });
    }
  }
  measure("clone", () => {
    const cloned = options.run(
      repositoryCloneArgs(options.repository, options.repoDir, remoteUrl),
      workdir,
    );
    if (cloned.status !== 0) {
      throw new Error(`git clone fehlgeschlagen: ${cloned.stderr.slice(0, 400)}`);
    }
  });
  return { source: "direct", cacheDir: null, ...(warning ? { warning } : {}) };
}
