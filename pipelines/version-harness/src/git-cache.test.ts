import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  cacheCloneArgs,
  cacheFetchCommitArgs,
  cacheFetchPullMergeArgs,
  cloneFromCacheArgs,
  cloneRepositoryWithCache,
  gitCachePath,
  gitCacheRoot,
  promisorConfigArgs,
  withCacheLock,
  type GitRunner,
} from "./git-cache.js";
import { disposeRepositoryWorkspace } from "./repository-workspace.js";

const git: GitRunner = (args, cwd) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

function mustGit(args: string[], cwd: string): string {
  const result = git(args, cwd);
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

test("Spiegelwurzel: Umgebungsvariable, gemeinsamer Standard und fremde Arbeitswurzeln", () => {
  const defaultWork = "/data/work/version-harness";
  assert.equal(
    gitCacheRoot("/x/work", { MA_GIT_CACHE: "/cache/root" }, defaultWork),
    "/cache/root",
  );
  assert.equal(gitCacheRoot(defaultWork, {}, defaultWork), "/data/work/git-cache");
  assert.equal(
    gitCacheRoot(`${defaultWork}/react-17-to-18`, {}, defaultWork),
    "/data/work/git-cache",
  );
  assert.equal(
    gitCacheRoot("/var/tmp/scratch/work", {}, defaultWork),
    "/var/tmp/scratch/git-cache",
  );
  assert.equal(
    gitCachePath("/data/work/git-cache", "owner/repo"),
    "/data/work/git-cache/owner__repo.git",
  );
});

test("Git-Argumente für Spiegel, gezielte Fetches und geteilten Arbeitsklon", () => {
  assert.deepEqual(cacheCloneArgs("https://github.com/o/r.git", "/c/o__r.git"), [
    "clone",
    "--bare",
    "--filter=blob:none",
    "--quiet",
    "https://github.com/o/r.git",
    "/c/o__r.git",
  ]);
  assert.deepEqual(cacheFetchCommitArgs("abc"), [
    "fetch",
    "--filter=blob:none",
    "--no-tags",
    "--quiet",
    "origin",
    "abc:refs/vh/keep/abc",
  ]);
  assert.deepEqual(cacheFetchPullMergeArgs("42").at(-1), "+refs/pull/42/merge:refs/vh/pr-42-merge");
  assert.deepEqual(cloneFromCacheArgs("/c/o__r.git", "/w/repo"), [
    "clone",
    "--shared",
    "--no-checkout",
    "--quiet",
    "/c/o__r.git",
    "/w/repo",
  ]);
  assert.deepEqual(promisorConfigArgs("https://github.com/o/r.git")[0], [
    "remote",
    "set-url",
    "origin",
    "https://github.com/o/r.git",
  ]);
});

test("scheitert der Spiegel, folgt der bisherige Direktklon mit Warnung", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-git-cache-fallback-"));
  const calls: string[][] = [];
  const logs: string[] = [];
  const run: GitRunner = (args) => {
    calls.push(args);
    if (args[0] === "clone" && args.includes("--bare")) {
      return { status: 128, stdout: "", stderr: "Netzwerk weg" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = cloneRepositoryWithCache({
    repository: "owner/repo",
    repoDir: path.join(root, "work", "owner__repo", "repo"),
    cacheRoot: path.join(root, "git-cache"),
    commits: [{ sha: "abc", refLabel: "v3" }],
    run,
    log: (message) => logs.push(message),
  });
  assert.equal(result.source, "direct");
  assert.match(result.warning!, /Netzwerk weg/);
  assert.ok(logs.some((line) => line.includes("Warnung") && line.includes("Direktklon")));
  assert.deepEqual(calls.at(-1), [
    "clone",
    "--filter=blob:none",
    "--no-checkout",
    "https://github.com/owner/repo.git",
    path.join(root, "work", "owner__repo", "repo"),
  ]);
  assert.equal(
    fs.existsSync(`${gitCachePath(path.join(root, "git-cache"), "owner/repo")}.lock`),
    false,
  );
});

test("ohne Spiegelwurzel bleibt es beim Direktklon", () => {
  const calls: string[][] = [];
  const result = cloneRepositoryWithCache({
    repository: "owner/repo",
    repoDir: "/w/owner__repo/repo",
    cacheRoot: null,
    commits: [],
    run: (args) => {
      calls.push(args);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(result.source, "direct");
  assert.equal(calls.length, 1);
});

test("Sperre wird freigegeben und verwaiste Sperren werden übernommen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-git-cache-lock-"));
  const cacheDir = path.join(root, "o__r.git");
  assert.equal(
    withCacheLock(cacheDir, () => 7),
    7,
  );
  assert.equal(fs.existsSync(`${cacheDir}.lock`), false);
  fs.mkdirSync(`${cacheDir}.lock`);
  const past = new Date(Date.now() - 10_000);
  fs.utimesSync(`${cacheDir}.lock`, past, past);
  assert.equal(
    withCacheLock(cacheDir, () => "übernommen", { staleMs: 1000, timeoutMs: 5000, pollMs: 10 }),
    "übernommen",
  );
  fs.mkdirSync(`${cacheDir}.lock`);
  assert.throws(
    () => withCacheLock(cacheDir, () => 1, { timeoutMs: 30, pollMs: 10 }),
    /Sperre belegt/,
  );
});

test("Arbeitsklon aus partiellem Spiegel lädt fehlende Blobs nach und der Spiegel überlebt die Entsorgung", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-git-cache-e2e-"));
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  mustGit(["init", "--quiet", "--initial-branch=main"], origin);
  mustGit(["config", "user.email", "t@example.invalid"], origin);
  mustGit(["config", "user.name", "Test"], origin);
  mustGit(["config", "uploadpack.allowFilter", "true"], origin);
  mustGit(["config", "uploadpack.allowAnySHA1InWant", "true"], origin);
  fs.writeFileSync(path.join(origin, "a.txt"), "vorher\n");
  mustGit(["add", "a.txt"], origin);
  mustGit(["commit", "--quiet", "-m", "vorher"], origin);
  const beforeSha = mustGit(["rev-parse", "HEAD"], origin);
  fs.writeFileSync(path.join(origin, "a.txt"), "nachher\n");
  mustGit(["commit", "--quiet", "-am", "nachher"], origin);
  const afterSha = mustGit(["rev-parse", "HEAD"], origin);
  const remoteUrl = `file://${origin}`;

  const workRoot = path.join(root, "work");
  const workdir = path.join(workRoot, "owner__repo");
  const repoDir = path.join(workdir, "repo");
  fs.mkdirSync(workdir, { recursive: true });
  const cacheRoot = path.join(root, "git-cache");
  const steps: string[] = [];
  const first = cloneRepositoryWithCache({
    repository: "owner/repo",
    repoDir,
    cacheRoot,
    commits: [
      { sha: beforeSha, refLabel: "v2" },
      { sha: afterSha, refLabel: "v3" },
    ],
    run: git,
    remoteUrl,
    log: () => {},
    onStep: (step) => steps.push(step),
  });
  assert.equal(first.source, "cache");
  assert.deepEqual(steps, ["git-cache", "clone"]);
  const cacheDir = gitCachePath(cacheRoot, "owner/repo");
  const blob = mustGit(["rev-parse", `${beforeSha}:a.txt`], cacheDir);
  const blobInCache = spawnSync("git", ["cat-file", "-e", blob], {
    cwd: cacheDir,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  assert.notEqual(blobInCache.status, 0, "Spiegel darf keine Blobs enthalten");

  mustGit(["worktree", "add", "--force", path.join(workdir, "before"), beforeSha], repoDir);
  assert.equal(fs.readFileSync(path.join(workdir, "before", "a.txt"), "utf8"), "vorher\n");
  mustGit(["worktree", "add", "--force", path.join(workdir, "after"), afterSha], repoDir);
  assert.equal(fs.readFileSync(path.join(workdir, "after", "a.txt"), "utf8"), "nachher\n");

  disposeRepositoryWorkspace(workdir);
  assert.equal(fs.existsSync(repoDir), false);
  assert.equal(fs.existsSync(cacheDir), true);

  fs.writeFileSync(path.join(origin, "a.txt"), "neu\n");
  mustGit(["commit", "--quiet", "-am", "neu"], origin);
  const newSha = mustGit(["rev-parse", "HEAD"], origin);
  const logs: string[] = [];
  const second = cloneRepositoryWithCache({
    repository: "owner/repo",
    repoDir,
    cacheRoot,
    commits: [
      { sha: beforeSha, refLabel: "v2" },
      { sha: newSha, refLabel: "v4" },
    ],
    run: git,
    remoteUrl,
    log: (message) => logs.push(message),
  });
  assert.equal(second.source, "cache");
  assert.ok(
    logs.some((line) => line.includes("wiederverwendet") && line.includes("1 Commit(s)")),
    logs.join("\n"),
  );
  assert.equal(mustGit(["rev-parse", `refs/vh/keep/${newSha}`], cacheDir), newSha);
  mustGit(["worktree", "add", "--force", path.join(workdir, "after"), newSha], repoDir);
  assert.equal(fs.readFileSync(path.join(workdir, "after", "a.txt"), "utf8"), "neu\n");
  // ensureCommit im Arbeitsklon holt weiterhin direkt vom Promisor-Remote.
  mustGit(["fetch", "--quiet", "origin", newSha], repoDir);
});
