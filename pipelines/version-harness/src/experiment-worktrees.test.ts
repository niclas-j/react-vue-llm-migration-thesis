import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "vitest";
import { VALIDATION_POLICY_VERSION } from "./harness-policy.js";
import {
  ensureExperimentWorktrees,
  ensureExperimentWorktreesParallel,
  normalizeRehydratedGitWorktrees,
  resolveExperimentPackageRoot,
} from "./experiment-worktrees.js";
import { assertRehydratedGitWorktrees } from "./experiment-worktrees.js";

function materializeReadyWorktrees(workdir: string, packageRoot = "."): void {
  for (const side of ["before", "after"]) {
    const tree = path.join(workdir, side);
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, ".git"), `gitdir: /repo/.git/worktrees/${side}\n`);
  }
  const packageDir = path.join(workdir, "after", packageRoot);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  fs.mkdirSync(path.join(packageDir, "node_modules"));
  fs.writeFileSync(
    path.join(packageDir, ".vh-installed"),
    JSON.stringify({
      policyVersion: VALIDATION_POLICY_VERSION,
      packageManagerRoot: packageRoot === "." ? "" : packageRoot,
    }),
  );
}

test("rehydriert entsorgte Worktrees genau einmal vor dem Experiment", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-worktrees-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  const workdir = path.join(workRoot, "owner__repo");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, "candidates.json"), "[]\n");
  const calls: Array<{ command: string; args: string[] }> = [];

  try {
    const run = (command: string, args: string[]): number => {
      calls.push({ command, args });
      materializeReadyWorktrees(workdir);
      return 0;
    };
    assert.deepEqual(
      ensureExperimentWorktrees([{ repo: "owner/repo" }, { repo: "owner/repo" }], {
        workRoot,
        dataRoot,
        run,
      }),
      ["owner/repo"],
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "npx");
    assert.ok(calls[0].args.includes("--prepare-runtime"));

    assert.deepEqual(
      ensureExperimentWorktrees([{ repo: "owner/repo" }], { workRoot, dataRoot, run }),
      [],
    );
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("baut einen vorhandenen unpassenden Runtime-Ordner explizit neu auf", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-force-runtime-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  const workdir = path.join(workRoot, "owner__repo");
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, "candidates.json"), "[]\n");
  let args: string[] = [];

  try {
    assert.deepEqual(
      ensureExperimentWorktrees([{ repo: "owner/repo" }], {
        workRoot,
        dataRoot,
        run: (_command, actualArgs) => {
          args = actualArgs;
          materializeReadyWorktrees(workdir);
          return 0;
        },
      }),
      ["owner/repo"],
    );
    assert.ok(args.includes("--force"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("liest den Paketroot aus symbols.json, wenn der Korpus ihn nicht dupliziert", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-package-root-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  const workdir = path.join(workRoot, "owner__repo");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, "candidates.json"), "[]\n");
  fs.writeFileSync(
    path.join(workdir, "symbols.json"),
    JSON.stringify({ packageRoot: "packages/app" }),
  );

  try {
    const prepared = ensureExperimentWorktrees([{ repo: "owner/repo" }], {
      workRoot,
      dataRoot,
      run: () => {
        materializeReadyWorktrees(workdir, "packages/app");
        return 0;
      },
    });
    assert.deepEqual(prepared, ["owner/repo"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("liest den Paketroot aus dem Kandidatenmanifest vor der Rehydratisierung", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-candidate-root-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  const workdir = path.join(workRoot, "owner__repo");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, "candidates.json"),
    JSON.stringify([{ full_name: "owner/repo", packageRoot: "packages/app" }]),
  );
  try {
    const prepared = ensureExperimentWorktrees([{ repo: "owner/repo" }], {
      workRoot,
      dataRoot,
      run: () => {
        materializeReadyWorktrees(workdir, "packages/app");
        return 0;
      },
    });
    assert.deepEqual(prepared, ["owner/repo"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stellt den Paketroot aus dem Runtime-Receipt für den Task-Compiler bereit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-receipt-root-"));
  const workRoot = path.join(root, "work");
  const workdir = path.join(workRoot, "owner__repo");
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(
    path.join(workdir, "experiment-runtime.json"),
    JSON.stringify({ repo: "owner/repo", packageRoot: "packages/app" }),
  );
  try {
    assert.equal(resolveExperimentPackageRoot({ workRoot, repo: "owner/repo" }), "packages/app");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wärmt fehlende Runtimes begrenzt parallel und erkennt danach Cache-Treffer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-parallel-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, "candidates.json"), "[]\n");
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const repositories = ["a/one", "b/two", "c/three"].map((repo) => ({ repo }));
  try {
    const first = await ensureExperimentWorktreesParallel(repositories, {
      workRoot,
      dataRoot,
      concurrency: 2,
      diskReserveBytes: 0,
      runAsync: async (_command, args) => {
        calls++;
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        const repo = args[2];
        materializeReadyWorktrees(path.join(workRoot, repo.replace("/", "__")));
        active--;
        return 0;
      },
    });
    assert.equal(first.prepared.length, 3);
    assert.equal(maximum, 2);
    const second = await ensureExperimentWorktreesParallel(repositories, {
      workRoot,
      dataRoot,
      concurrency: 2,
      diskReserveBytes: 0,
      runAsync: async () => {
        calls++;
        return 1;
      },
    });
    assert.equal(second.hits.length, 3);
    assert.equal(calls, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält gealterte Repository-Runtimes außerhalb des aktuellen Korpus", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-runtime-retention-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  try {
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "candidates.json"), "[]\n");
    const retained = path.join(workRoot, "other__repo");
    fs.mkdirSync(path.join(retained, "after"), { recursive: true });
    const receipt = path.join(retained, "experiment-runtime.json");
    fs.writeFileSync(receipt, JSON.stringify({ repo: "other/repo" }));
    fs.utimesSync(receipt, new Date(0), new Date(0));

    await ensureExperimentWorktreesParallel([{ repo: "owner/repo" }], {
      workRoot,
      dataRoot,
      concurrency: 1,
      diskReserveBytes: 0,
      runAsync: async () => {
        materializeReadyWorktrees(path.join(workRoot, "owner__repo"));
        return 0;
      },
    });

    assert.equal(fs.existsSync(path.join(retained, "after")), true);
    assert.equal(fs.existsSync(receipt), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bricht parallele Warmups beim ersten Infrastrukturfehler ab", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-experiment-parallel-abort-"));
  const dataRoot = path.join(root, "data");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, "candidates.json"), "[]\n");
  const started: string[] = [];
  try {
    await assert.rejects(
      () =>
        ensureExperimentWorktreesParallel(
          [{ repo: "a/one" }, { repo: "b/two" }, { repo: "c/three" }],
          {
            workRoot,
            dataRoot,
            concurrency: 2,
            diskReserveBytes: 0,
            runAsync: async (_command, args, signal) => {
              const repo = args[2];
              started.push(repo);
              if (repo === "a/one") return 1;
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true }),
              );
              return 143;
            },
          },
        ),
      /a\/one/,
    );
    assert.deepEqual(started.sort(), ["a/one", "b/two"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("akzeptiert nur saubere rehydrierte Git-Stände", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-rehydrated-git-"));
  try {
    const run = (args: string[], cwd = root): string =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    run(["init", "-q"]);
    run(["config", "user.email", "test@example.invalid"]);
    run(["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(root, "tracked.txt"), "stabil\n");
    run(["add", "tracked.txt"]);
    run(["commit", "-qm", "fixture"]);
    const sha = run(["rev-parse", "HEAD"]);
    for (const side of ["before", "after"]) {
      run(["worktree", "add", "-q", path.join(root, side), sha]);
    }

    assert.doesNotThrow(() => assertRehydratedGitWorktrees(root, sha, sha));
    fs.writeFileSync(path.join(root, "after", "untracked.txt"), "ignoriert\n");
    assert.doesNotThrow(() => assertRehydratedGitWorktrees(root, sha, sha));
    fs.writeFileSync(path.join(root, "after", "tracked.txt"), "verändert\n");
    assert.throws(() => assertRehydratedGitWorktrees(root, sha, sha), /trackedDirty=true/);
    normalizeRehydratedGitWorktrees(root, sha, sha);
    assert.equal(fs.readFileSync(path.join(root, "after", "tracked.txt"), "utf8"), "stabil\n");
    assert.doesNotThrow(() => assertRehydratedGitWorktrees(root, sha, sha));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
