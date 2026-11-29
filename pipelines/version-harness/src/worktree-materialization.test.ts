import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "vitest";
import { materializeWorktree, type WorktreeGit } from "./worktree-materialization.js";

function git(args: string[], cwd: string) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}

/** Repositorys liegen bewusst unter /var/tmp; /tmp ist auf dem Ausführungshost quotiertes tmpfs. */
function fixture(): { workdir: string; repoDir: string; sha: string; adapter: WorktreeGit } {
  const workdir = fs.mkdtempSync(path.join("/var/tmp", "vh-worktree-"));
  const repoDir = path.join(workdir, "repo");
  fs.mkdirSync(repoDir);
  git(["init", "-q", "-b", "main"], repoDir);
  git(["config", "user.email", "test@example.invalid"], repoDir);
  git(["config", "user.name", "Test"], repoDir);
  fs.writeFileSync(path.join(repoDir, "package.json"), "{}\n");
  git(["add", "-A"], repoDir);
  git(["commit", "-qm", "erster Stand"], repoDir);
  const sha = git(["rev-parse", "HEAD"], repoDir).stdout.trim();
  const adapter: WorktreeGit = {
    add: (tree, commit) => {
      const r = git(["worktree", "add", "--force", tree, commit], repoDir);
      return { status: r.status, stderr: r.stderr ?? "" };
    },
    head: (tree) => {
      const r = git(["rev-parse", "HEAD"], tree);
      return { status: r.status, sha: (r.stdout ?? "").trim() };
    },
    prune: () => {
      git(["worktree", "prune"], repoDir);
    },
  };
  return { workdir, repoDir, sha, adapter };
}

test("baut einen kaputten Worktree ohne auflösbaren HEAD neu auf", () => {
  const { workdir, sha, adapter } = fixture();
  try {
    const tree = materializeWorktree(adapter, workdir, "after", "v1", sha, false);
    // Abgebrochener Klon: die .git-Datei zeigt ins Leere, rev-parse endet ohne Ausgabe.
    fs.writeFileSync(path.join(tree, ".git"), "gitdir: /nicht/vorhanden\n");
    assert.equal(adapter.head(tree).sha, "");

    const rebuilt = materializeWorktree(adapter, workdir, "after", "v1", sha, false);
    assert.equal(rebuilt, tree);
    assert.equal(adapter.head(tree).sha, sha);
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("meldet einen tatsächlich abweichenden Stand weiterhin als Fehler", () => {
  const { workdir, repoDir, sha, adapter } = fixture();
  try {
    const tree = materializeWorktree(adapter, workdir, "before", "v1", sha, false);
    fs.writeFileSync(path.join(repoDir, "zweiter.txt"), "x\n");
    git(["add", "-A"], repoDir);
    git(["commit", "-qm", "zweiter Stand"], repoDir);
    const zweiterSha = git(["rev-parse", "HEAD"], repoDir).stdout.trim();
    assert.notEqual(zweiterSha, sha);

    assert.throws(
      () => materializeWorktree(adapter, workdir, "before", "v2", zweiterSha, false),
      /before-Worktree steht auf .*erwartet/,
    );
    assert.equal(adapter.head(tree).sha, sha);
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});
