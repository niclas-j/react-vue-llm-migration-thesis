/**
 * Static gates over an existing eligibility pool (decisions/version-eligibility-v7.md, A6).
 * The dry run only reads the pool and writes a report; the apply mode writes v3 artifacts and
 * refreshes the derived views.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFileIfExists, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { repoSlug } from "./config.js";
import {
  ELIGIBILITY_POLICY,
  ELIGIBILITY_SCHEMA,
  applyStaticGatesToArtifact,
  readEligibilityArtifact,
  staticGatesAreCurrent,
  type EligibilityArtifact,
} from "./eligibility.js";
import {
  cloneFromCacheArgs,
  gitCachePath,
  gitCacheRoot,
  githubUrl,
  promisorConfigArgs,
} from "./git-cache.js";
import {
  derivePipelineViews,
  eligibilityState,
  readPipelineState,
  writePipelineState,
  type PipelinePoolEntry,
} from "./pipeline-state.js";
import { staticGateRulesSha256, type StaticGateDirection } from "./static-gate-rules.js";
import {
  classifyBaselineRedKind,
  createStaticGateContext,
  evaluateStaticGates,
  gitHead,
  unavailableStaticGates,
  type BaselineRedKind,
  type StaticGateResult,
} from "./static-gates.js";
import type { Candidate } from "./types.js";

export interface RepoTrees {
  beforeDir: string;
  afterDir: string;
  beforeSha: string;
  afterSha: string;
  source: "work" | "cache" | "direct-clone";
  cleanup(): void;
}

export type TreeProvider = (options: {
  repo: string;
  beforeSha: string;
  afterSha: string;
}) => RepoTrees | { unavailable: string };

export function assertNotTmp(label: string, dir: string): void {
  const resolved = path.resolve(dir);
  if (resolved === "/tmp" || resolved.startsWith("/tmp/")) {
    throw new Error(`${label} must not live under /tmp (quota-limited tmpfs): ${resolved}`);
  }
}

function git(args: string[], cwd: string, timeout = 20 * 60_000): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function commitInCache(cacheDir: string, sha: string): boolean {
  try {
    execFileSync("git", ["--git-dir", cacheDir, "cat-file", "-e", `${sha}^{commit}`], {
      stdio: "ignore",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reuses the qualification worktrees when they sit at the candidate commits; otherwise checks
 * both commits out of a shared clone of the git cache under `<workRoot>/<slug>/static-gates/`.
 * The cache itself is only read.
 */
export function gitTreeProvider(
  workRoot: string,
  options: { keepTrees?: boolean; directClone?: boolean } = {},
): TreeProvider {
  const keepTrees = options.keepTrees ?? false;
  return ({ repo, beforeSha, afterSha }) => {
    const workdir = path.join(workRoot, repoSlug(repo));
    const reusedBefore = path.join(workdir, "before");
    const reusedAfter = path.join(workdir, "after");
    if (gitHead(reusedBefore) === beforeSha && gitHead(reusedAfter) === afterSha) {
      return {
        beforeDir: reusedBefore,
        afterDir: reusedAfter,
        beforeSha,
        afterSha,
        source: "work",
        cleanup: () => {},
      };
    }
    const cacheDir = gitCachePath(gitCacheRoot(workRoot), repo);
    const cached = fs.existsSync(cacheDir);
    if (!cached && !options.directClone) return { unavailable: "git-cache-missing" };
    if (cached) {
      for (const sha of [beforeSha, afterSha]) {
        if (!commitInCache(cacheDir, sha)) return { unavailable: `commit-missing:${sha}` };
      }
    }
    const createdWorkdir = !fs.existsSync(workdir);
    const base = path.join(workdir, "static-gates");
    const cleanup = (): void => {
      if (keepTrees) return;
      fs.rmSync(base, { recursive: true, force: true });
      if (createdWorkdir) fs.rmSync(workdir, { recursive: true, force: true });
    };
    try {
      fs.rmSync(base, { recursive: true, force: true });
      fs.mkdirSync(base, { recursive: true });
      const repoDir = path.join(base, "repo");
      if (cached) {
        git(cloneFromCacheArgs(cacheDir, repoDir), base);
        for (const args of promisorConfigArgs(githubUrl(repo))) git(args, repoDir);
      } else {
        // Opt-in fallback: a partial clone that lives and dies inside the static-gates folder.
        git(
          ["clone", "--filter=blob:none", "--no-checkout", "--quiet", githubUrl(repo), repoDir],
          base,
        );
        for (const sha of [beforeSha, afterSha]) {
          try {
            git(["cat-file", "-e", `${sha}^{commit}`], repoDir);
          } catch {
            git(["fetch", "--filter=blob:none", "--no-tags", "--quiet", "origin", sha], repoDir);
          }
        }
      }
      const beforeDir = path.join(base, `before-${beforeSha.slice(0, 12)}`);
      const afterDir = path.join(base, `after-${afterSha.slice(0, 12)}`);
      git(["worktree", "add", "--detach", "--quiet", beforeDir, beforeSha], repoDir);
      git(["worktree", "add", "--detach", "--quiet", afterDir, afterSha], repoDir);
      return {
        beforeDir,
        afterDir,
        beforeSha,
        afterSha,
        source: cached ? "cache" : "direct-clone",
        cleanup,
      };
    } catch (error) {
      cleanup();
      const message = error instanceof Error ? error.message : String(error);
      return { unavailable: `checkout-failed:${message.split("\n")[0].slice(0, 200)}` };
    }
  };
}

export interface StaticGateReportRow {
  repo: string;
  symbolId: string;
  /** The rules the row was evaluated under; `--reextract-g1` refuses rows of other rules. */
  rulesSha256: string;
  outcome: StaticGateResult["outcome"];
  rejectReasons: string[];
  flagReasons: string[];
  redKind: BaselineRedKind | null;
  closureChangedByG1: boolean;
  removedByG1: string[];
  trees: StaticGateResult["trees"] & { source: RepoTrees["source"] | null };
  checks: StaticGateResult["checks"];
}

export interface PoolTask {
  repo: string;
  symbolId: string;
  artifactPath: string;
  entry: PipelinePoolEntry & { filePairs: Array<{ after: string; before: string | null }> };
}

function reasons(result: StaticGateResult, kind: "reject" | "flag"): string[] {
  return [
    ...new Set(result.checks.filter((check) => check.result === kind).map((c) => c.reason)),
  ].sort();
}

function poolKey(repo: string, symbolId: string): string {
  return `${repo}\0${symbolId}`;
}

/** Eligible v6 tasks of a pool: eligibility summary joined with the symbol pool. */
export function eligiblePoolTasks(dataRoot: string, repoFilter?: string): PoolTask[] {
  const summary = readJsonFileIfExists<any>(path.join(dataRoot, "eligibility-summary.json"));
  const pool = readJsonFileIfExists<any>(path.join(dataRoot, "symbol-pool.json"));
  if (!summary?.entries || !pool?.symbols) {
    throw new Error(`eligibility-summary.json or symbol-pool.json missing under ${dataRoot}`);
  }
  const entries = new Map<string, any>(
    pool.symbols.map((symbol: any) => [poolKey(symbol.repo, symbol.symbolId), symbol]),
  );
  const tasks: PoolTask[] = [];
  for (const row of summary.entries) {
    if (row.status !== "eligible") continue;
    if (repoFilter && row.repo !== repoFilter) continue;
    const entry = entries.get(poolKey(row.repo, row.symbolId));
    if (!entry) throw new Error(`Pool entry missing for ${row.repo} :: ${row.symbolId}`);
    tasks.push({
      repo: row.repo,
      symbolId: row.symbolId,
      artifactPath: path.join(dataRoot, row.artifactPath),
      entry,
    });
  }
  return tasks.sort((a, b) =>
    poolKey(a.repo, a.symbolId).localeCompare(poolKey(b.repo, b.symbolId)),
  );
}

export function packageRootOf(dataRoot: string, repo: string): string {
  return readPipelineState(dataRoot, repo)?.candidate.packageRoot ?? ".";
}

export function gateSymbol(entry: PoolTask["entry"], packageRoot: string) {
  return {
    id: entry.symbolId,
    packageRoot,
    afterFiles: entry.afterFiles,
    beforeFiles: entry.beforeFiles,
    filePairs: entry.filePairs,
    testFiles: entry.testFiles,
  };
}

export function groupByRepo<T extends { repo: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(item.repo, [...(groups.get(item.repo) ?? []), item]);
  return groups;
}

export function staticGatesDryRun(options: {
  direction: StaticGateDirection;
  dataRoot: string;
  out: string;
  trees: TreeProvider;
  repo?: string;
  log?: (message: string) => void;
}): { rows: StaticGateReportRow[]; summary: StaticGatesSummary } {
  const log = options.log ?? ((message: string) => console.error(message));
  const tasks = eligiblePoolTasks(options.dataRoot, options.repo);
  const rows: StaticGateReportRow[] = [];
  const groups = groupByRepo(tasks);
  let index = 0;
  for (const [repo, repoTasks] of groups) {
    index++;
    const started = Date.now();
    const first = repoTasks[0].entry;
    const packageRoot = packageRootOf(options.dataRoot, repo);
    const trees = options.trees({ repo, beforeSha: first.before.sha, afterSha: first.after.sha });
    try {
      const context =
        "unavailable" in trees
          ? null
          : createStaticGateContext({
              direction: options.direction,
              beforeDir: trees.beforeDir,
              afterDir: trees.afterDir,
              packageRoot,
              beforeSha: trees.beforeSha,
              afterSha: trees.afterSha,
            });
      for (const task of repoTasks) {
        let result: StaticGateResult;
        if (!context) {
          result = unavailableStaticGates((trees as { unavailable: string }).unavailable);
        } else {
          try {
            result = evaluateStaticGates(gateSymbol(task.entry, packageRoot), context);
          } catch (error) {
            result = unavailableStaticGates(error instanceof Error ? error.message : String(error));
          }
        }
        const artifact = readEligibilityArtifact(task.artifactPath);
        rows.push({
          repo,
          symbolId: task.symbolId,
          rulesSha256: staticGateRulesSha256(),
          outcome: result.outcome,
          rejectReasons: reasons(result, "reject"),
          flagReasons: reasons(result, "flag"),
          redKind: classifyBaselineRedKind(artifact?.baseline ?? null),
          closureChangedByG1: result.closureChangedByG1,
          removedByG1: result.removedByG1,
          trees: { ...result.trees, source: "unavailable" in trees ? null : trees.source },
          checks: result.checks,
        });
      }
    } finally {
      if (!("unavailable" in trees)) trees.cleanup();
    }
    log(
      `[static-gates] ${index}/${groups.size} ${repo}: ${repoTasks.length} task(s)` +
        `${"unavailable" in trees ? ` unavailable (${trees.unavailable})` : ""} ` +
        `${Math.round((Date.now() - started) / 1000)}s`,
    );
  }
  const summary = summarizeStaticGates(options.direction, rows);
  writeStaticGateReport(options.out, rows, summary);
  return { rows, summary };
}

export interface StaticGatesSummary {
  direction: StaticGateDirection;
  generatedAt: string;
  rulesSha256: string;
  tasks: number;
  outcomes: Record<string, number>;
  byGate: Record<string, Record<string, { reject: number; flag: number; pass: number }>>;
  tasksByReason: { reject: Record<string, number>; flag: Record<string, number> };
  pool: {
    before: PoolSize;
    afterRejects: PoolSize;
  };
  unavailable: number;
  needsReexecutionByG1: number;
  redKind: {
    before: Record<string, number>;
    afterRejects: Record<string, number>;
  };
}

interface PoolSize {
  tasks: number;
  repos: number;
  cap2: number;
  cap3: number;
}

function poolSize(rows: StaticGateReportRow[]): PoolSize {
  const perRepo = new Map<string, number>();
  for (const row of rows) perRepo.set(row.repo, (perRepo.get(row.repo) ?? 0) + 1);
  const capped = (cap: number) =>
    [...perRepo.values()].reduce((sum, count) => sum + Math.min(cap, count), 0);
  return { tasks: rows.length, repos: perRepo.size, cap2: capped(2), cap3: capped(3) };
}

function countValues(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function summarizeStaticGates(
  direction: StaticGateDirection,
  rows: StaticGateReportRow[],
): StaticGatesSummary {
  const byGate: StaticGatesSummary["byGate"] = {};
  for (const row of rows) {
    const seen = new Set<string>();
    for (const check of row.checks) {
      const key = `${check.gate}\0${check.reason}\0${check.result}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const gate = (byGate[check.gate] ??= {});
      const counts = (gate[check.reason] ??= { reject: 0, flag: 0, pass: 0 });
      counts[check.result]++;
    }
  }
  const kept = rows.filter((row) => row.outcome !== "reject");
  return {
    direction,
    generatedAt: new Date().toISOString(),
    rulesSha256: staticGateRulesSha256(),
    tasks: rows.length,
    outcomes: countValues(rows.map((row) => row.outcome)),
    byGate,
    tasksByReason: {
      reject: countValues(rows.flatMap((row) => row.rejectReasons)),
      flag: countValues(rows.flatMap((row) => row.flagReasons)),
    },
    pool: { before: poolSize(rows), afterRejects: poolSize(kept) },
    unavailable: rows.filter((row) => row.outcome === "unavailable").length,
    needsReexecutionByG1: kept.filter((row) => row.closureChangedByG1).length,
    redKind: {
      before: countValues(rows.map((row) => row.redKind ?? "unknown")),
      afterRejects: countValues(kept.map((row) => row.redKind ?? "unknown")),
    },
  };
}

function table(headers: string[], body: Array<Array<string | number>>): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...body.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

export function staticGatesMarkdown(summary: StaticGatesSummary): string {
  const gateRows = Object.entries(summary.byGate)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([gate, reasons]) =>
      Object.entries(reasons)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([reason, counts]) => [gate, reason, counts.reject, counts.flag, counts.pass]),
    );
  const { before, afterRejects } = summary.pool;
  const kinds = [
    ...new Set([
      ...Object.keys(summary.redKind.before),
      ...Object.keys(summary.redKind.afterRejects),
    ]),
  ].sort();
  return [
    `# Static gates dry run: ${summary.direction}`,
    "",
    `Generated ${summary.generatedAt}. Tasks: ${summary.tasks}. Outcomes: ${Object.entries(
      summary.outcomes,
    )
      .map(([outcome, count]) => `${outcome} ${count}`)
      .join(", ")}.`,
    "",
    "## Pool",
    "",
    table(
      ["", "tasks", "repos", "cap 2", "cap 3"],
      [
        ["before rejects", before.tasks, before.repos, before.cap2, before.cap3],
        [
          "after rejects",
          afterRejects.tasks,
          afterRejects.repos,
          afterRejects.cap2,
          afterRejects.cap3,
        ],
      ],
    ),
    "",
    `Tasks needing re-execution because G1 changes their closure: ${summary.needsReexecutionByG1}.`,
    `Tasks without static-gate result (unavailable): ${summary.unavailable}.`,
    "",
    "## Checks per gate and reason (tasks)",
    "",
    table(["gate", "reason", "reject", "flag", "pass"], gateRows),
    "",
    "## Baseline red kind",
    "",
    table(
      ["redKind", "before rejects", "after rejects"],
      kinds.map((kind) => [
        kind,
        summary.redKind.before[kind] ?? 0,
        summary.redKind.afterRejects[kind] ?? 0,
      ]),
    ),
    "",
  ].join("\n");
}

export function writeStaticGateReport(
  out: string,
  rows: StaticGateReportRow[],
  summary: StaticGatesSummary,
): void {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(
    path.join(out, "static-gates-report.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""),
  );
  writeJsonAtomic(path.join(out, "static-gates-summary.json"), summary);
  fs.writeFileSync(path.join(out, "static-gates-summary.md"), staticGatesMarkdown(summary));
}

export interface ApplyStaticGatesResult {
  upgraded: number;
  rejected: number;
  skipped: Array<{ repo: string; symbolId: string; reason: string }>;
  statesOnCurrentPolicy: number;
}

/**
 * Writes v3 artifacts for every symbol with terminal execution evidence and updates the
 * repository states. Tasks whose closure G1 changes or whose trees are unavailable stay untouched.
 */
export function applyStaticGates(options: {
  direction: StaticGateDirection;
  dataRoot: string;
  candidates: Candidate[];
  trees: TreeProvider;
  repo?: string;
  log?: (message: string) => void;
}): ApplyStaticGatesResult {
  const log = options.log ?? ((message: string) => console.error(message));
  const result: ApplyStaticGatesResult = {
    upgraded: 0,
    rejected: 0,
    skipped: [],
    statesOnCurrentPolicy: 0,
  };
  for (const candidate of options.candidates) {
    if (options.repo && candidate.full_name !== options.repo) continue;
    const state = readPipelineState(options.dataRoot, candidate.full_name);
    if (!state) continue;
    const open = state.symbols.filter(
      (symbol) => symbol.status !== "structural-excluded" && symbol.eligibility,
    );
    if (!open.length) continue;
    const trees = options.trees({
      repo: state.candidate.repo,
      beforeSha: state.candidate.beforeSha,
      afterSha: state.candidate.afterSha,
    });
    try {
      const context =
        "unavailable" in trees
          ? null
          : createStaticGateContext({
              direction: options.direction,
              beforeDir: trees.beforeDir,
              afterDir: trees.afterDir,
              packageRoot: state.candidate.packageRoot,
              beforeSha: trees.beforeSha,
              afterSha: trees.afterSha,
            });
      for (const symbol of open) {
        const artifactFile = path.join(options.dataRoot, symbol.eligibility!.artifactPath);
        const existing = readEligibilityArtifact(artifactFile);
        const skip = (reason: string): void => {
          result.skipped.push({
            repo: state.candidate.repo,
            symbolId: symbol.poolEntry.symbolId,
            reason,
          });
        };
        if (!existing) {
          skip("artifact-missing");
          continue;
        }
        if (
          existing.schemaVersion === ELIGIBILITY_SCHEMA &&
          staticGatesAreCurrent(existing.staticGates)
        ) {
          // The pool entry may still carry the state of an older artifact revision.
          symbol.eligibility = eligibilityState(options.dataRoot, existing);
          continue;
        }
        if (!context) {
          skip((trees as { unavailable: string }).unavailable);
          continue;
        }
        const gates = evaluateStaticGates(
          gateSymbol(symbol.poolEntry as PoolTask["entry"], state.candidate.packageRoot),
          context,
        );
        const upgraded = applyStaticGatesToArtifact(existing, gates);
        if (!upgraded) {
          skip(
            gates.closureChangedByG1
              ? "closure-changed-by-g1"
              : gates.outcome === "unavailable"
                ? "static-gates-unavailable"
                : "no-terminal-execution-evidence",
          );
          continue;
        }
        writeJsonAtomic(artifactFile, upgraded);
        symbol.eligibility = eligibilityState(options.dataRoot, upgraded);
        // A pass under newer rules restores the status an earlier static-gate reject replaced.
        symbol.status = upgraded.status === "eligible" ? "eligible" : "sensitivity-excluded";
        symbol.exclusionReasons =
          symbol.status === "eligible" ? [] : [`eligibility-${upgraded.status}`];
        if (upgraded.status === "excluded-static-gate") result.rejected++;
        result.upgraded++;
      }
    } finally {
      if (!("unavailable" in trees)) trees.cleanup();
    }
    const allCurrent = state.symbols.every((symbol) => {
      if (symbol.status === "structural-excluded") return true;
      if (!symbol.eligibility) return false;
      const artifact: EligibilityArtifact | null = readEligibilityArtifact(
        path.join(options.dataRoot, symbol.eligibility.artifactPath),
      );
      return (
        artifact?.schemaVersion === ELIGIBILITY_SCHEMA &&
        staticGatesAreCurrent(artifact.staticGates)
      );
    });
    if (allCurrent) {
      state.policy = { ...state.policy, eligibility: ELIGIBILITY_POLICY };
      result.statesOnCurrentPolicy++;
    }
    writePipelineState(options.dataRoot, { ...state, generatedAt: new Date().toISOString() });
    log(
      `[static-gates] ${state.candidate.repo}: ${allCurrent ? "policy v7" : "partially upgraded"}`,
    );
  }
  derivePipelineViews(options.dataRoot, options.candidates);
  return result;
}
