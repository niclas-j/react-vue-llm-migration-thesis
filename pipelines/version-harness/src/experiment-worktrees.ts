import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { repoSlug } from "./config.js";
import { eligibilityWorktreesReady } from "./worktree-state.js";
import { resolvePackageManagerRoot } from "./validation-environment.js";
import { hashFile, writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const VALIDATE = path.join(HERE, "validate.ts");

export interface ExperimentRepository {
  repo: string;
  packageRoot?: string;
  beforeSha?: string;
  afterSha?: string;
}

interface PreparationOptions {
  workRoot: string;
  dataRoot: string;
  run?: (command: string, args: string[]) => number | null;
}

interface ParallelPreparationOptions extends PreparationOptions {
  concurrency: number;
  diskReserveBytes?: number;
  runAsync?: (command: string, args: string[], signal: AbortSignal) => Promise<number | null>;
}

export const EXPERIMENT_RUNTIME_SCHEMA = "version-experiment-runtime-v1";
export const EXPERIMENT_RUNTIME_MAX_CONCURRENCY = 3;
export const EXPERIMENT_RUNTIME_DISK_RESERVE_BYTES = 5 * 1024 ** 3;

export interface ExperimentRuntimeReceipt {
  schemaVersion: typeof EXPERIMENT_RUNTIME_SCHEMA;
  generatedAt: string;
  repo: string;
  packageRoot: string;
  beforeSha: string;
  afterSha: string;
  installMarkerPath: string;
  installMarkerSha256: string;
}

function runtimeReceiptPath(workdir: string): string {
  return path.join(workdir, "experiment-runtime.json");
}

function packageRootFor(
  entry: ExperimentRepository,
  workdir: string,
  candidatesPath?: string,
): string {
  if (entry.packageRoot) return entry.packageRoot;
  if (candidatesPath) {
    try {
      const candidates = JSON.parse(fs.readFileSync(candidatesPath, "utf8"));
      const candidate = Array.isArray(candidates)
        ? candidates.find((item) => item?.full_name === entry.repo)
        : null;
      if (typeof candidate?.packageRoot === "string" && candidate.packageRoot) {
        return candidate.packageRoot;
      }
    } catch {
      // Der bestehende Runtime-Receipt beziehungsweise symbols.json bleibt der Fallback.
    }
  }
  try {
    const receipt = JSON.parse(fs.readFileSync(runtimeReceiptPath(workdir), "utf8"));
    if (receipt?.repo === entry.repo && typeof receipt.packageRoot === "string") {
      return receipt.packageRoot;
    }
  } catch {
    // Noch kein Runtime-Receipt vorhanden.
  }
  try {
    return (
      JSON.parse(fs.readFileSync(path.join(workdir, "symbols.json"), "utf8")).packageRoot ?? "."
    );
  } catch {
    return ".";
  }
}

export function resolveExperimentPackageRoot(options: {
  workRoot: string;
  repo: string;
  packageRoot?: string;
}): string {
  return packageRootFor(
    { repo: options.repo, packageRoot: options.packageRoot },
    path.join(options.workRoot, repoSlug(options.repo)),
  );
}

function runtimeReceipt(
  entry: ExperimentRepository,
  workdir: string,
  packageRoot: string,
): ExperimentRuntimeReceipt | null {
  if (!entry.beforeSha || !entry.afterSha || !eligibilityWorktreesReady(workdir, packageRoot)) {
    return null;
  }
  try {
    normalizeRehydratedGitWorktrees(workdir, entry.beforeSha, entry.afterSha);
    const after = path.join(workdir, "after");
    const packageDir = path.resolve(after, packageRoot);
    const managerRoot = resolvePackageManagerRoot(after, packageDir);
    const marker = path.join(managerRoot, ".vh-installed");
    return {
      schemaVersion: EXPERIMENT_RUNTIME_SCHEMA,
      generatedAt: new Date().toISOString(),
      repo: entry.repo,
      packageRoot,
      beforeSha: entry.beforeSha,
      afterSha: entry.afterSha,
      installMarkerPath: path.relative(workdir, marker),
      installMarkerSha256: hashFile(marker),
    };
  } catch {
    return null;
  }
}

function receiptMatches(
  receipt: ExperimentRuntimeReceipt | null,
  entry: ExperimentRepository,
  workdir: string,
  packageRoot: string,
): boolean {
  if (
    receipt?.schemaVersion !== EXPERIMENT_RUNTIME_SCHEMA ||
    receipt.repo !== entry.repo ||
    receipt.packageRoot !== packageRoot ||
    receipt.beforeSha !== entry.beforeSha ||
    receipt.afterSha !== entry.afterSha
  ) {
    return false;
  }
  const marker = path.join(workdir, receipt.installMarkerPath);
  return fs.existsSync(marker) && hashFile(marker) === receipt.installMarkerSha256;
}

function readRuntimeReceipt(workdir: string): ExperimentRuntimeReceipt | null {
  try {
    return JSON.parse(fs.readFileSync(runtimeReceiptPath(workdir), "utf8"));
  } catch {
    return null;
  }
}

function ensureRuntimeReceipt(
  entry: ExperimentRepository,
  workdir: string,
  packageRoot: string,
): boolean {
  const created = runtimeReceipt(entry, workdir, packageRoot);
  if (!created) return false;
  if (receiptMatches(readRuntimeReceipt(workdir), entry, workdir, packageRoot)) {
    const now = new Date();
    fs.utimesSync(runtimeReceiptPath(workdir), now, now);
    return true;
  }
  writeJsonAtomic(runtimeReceiptPath(workdir), created);
  return true;
}

function defaultRun(command: string, args: string[]): number | null {
  const result = spawnSync(command, args, {
    cwd: PKG_ROOT,
    env: { ...process.env, CI: "true" },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status;
}

function defaultRunAsync(
  command: string,
  args: string[],
  signal: AbortSignal,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: PKG_ROOT,
      env: { ...process.env, CI: "true" },
      stdio: "inherit",
    });
    const abort = (): void => {
      if (child.exitCode === null) child.kill("SIGTERM");
    };
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", reject);
    child.on("exit", (code) => {
      signal.removeEventListener("abort", abort);
      resolve(code);
    });
  });
}

function preparationArgs(
  entry: ExperimentRepository,
  options: PreparationOptions,
  force: boolean,
): string[] {
  return [
    "tsx",
    VALIDATE,
    entry.repo,
    "--prepare-runtime",
    `--work=${options.workRoot}`,
    `--candidates=${path.join(options.dataRoot, "candidates.json")}`,
    ...(force ? ["--force"] : []),
  ];
}

/** Ziel eines Repositories im Arbeitsbaum; für beide Varianten identisch abgeleitet. */
function preparationTarget(
  entry: ExperimentRepository,
  workRoot: string,
  candidates: string,
): { workdir: string; packageRoot: string } {
  const workdir = path.join(workRoot, repoSlug(entry.repo));
  return { workdir, packageRoot: packageRootFor(entry, workdir, candidates) };
}

/** Einzige Definition der Cache-Trefferlogik: Worktrees vorhanden und Runtime-Quittung gültig. */
function isPrepared(entry: ExperimentRepository, workdir: string, packageRoot: string): boolean {
  return (
    eligibilityWorktreesReady(workdir, packageRoot) &&
    (!entry.beforeSha || ensureRuntimeReceipt(entry, workdir, packageRoot))
  );
}

function assertPrepared(
  entry: ExperimentRepository,
  workdir: string,
  packageRoot: string,
  status: number | null,
): void {
  if (status !== 0 || !isPrepared(entry, workdir, packageRoot)) {
    throw new Error(
      `Experiment-Worktrees konnten nicht rehydriert werden: ${entry.repo} (Exitcode ${status ?? "Signal"})`,
    );
  }
}

function assertCandidateManifest(candidates: string): void {
  if (!fs.existsSync(candidates)) {
    throw new Error(`Kandidatenmanifest für Experiment-Preflight fehlt: ${candidates}`);
  }
}

/**
 * Corpus-Refreshes dürfen die großen Git-Worktrees nach eingefrorener Eligibility entsorgen.
 * Modellläufe materialisieren die benötigten Repositories deshalb vor ihrem Preflight erneut.
 */
export function ensureExperimentWorktrees(
  repositories: ExperimentRepository[],
  options: PreparationOptions,
): string[] {
  const candidates = path.join(options.dataRoot, "candidates.json");
  const unique = new Map(repositories.map((entry) => [entry.repo, entry]));
  const prepared: string[] = [];
  const run = options.run ?? defaultRun;

  for (const entry of unique.values()) {
    const { workdir, packageRoot } = preparationTarget(entry, options.workRoot, candidates);
    if (isPrepared(entry, workdir, packageRoot)) continue;
    assertCandidateManifest(candidates);

    console.error(`[preflight] ${entry.repo}: entsorgte Experiment-Worktrees werden rehydriert.`);
    const status = run("npx", preparationArgs(entry, options, fs.existsSync(workdir)));
    assertPrepared(entry, workdir, packageRoot, status);
    prepared.push(entry.repo);
  }
  return prepared;
}

/** Wärmt fehlende Repository-Runtimes begrenzt parallel auf und behält Treffer unverändert. */
export async function ensureExperimentWorktreesParallel(
  repositories: ExperimentRepository[],
  options: ParallelPreparationOptions,
): Promise<{ prepared: string[]; hits: string[]; concurrency: number; durationMs: number }> {
  const started = Date.now();
  const unique = [...new Map(repositories.map((entry) => [entry.repo, entry])).values()];
  const candidates = path.join(options.dataRoot, "candidates.json");
  const pending: ExperimentRepository[] = [];
  const hits: string[] = [];
  for (const entry of unique) {
    const { workdir, packageRoot } = preparationTarget(entry, options.workRoot, candidates);
    if (isPrepared(entry, workdir, packageRoot)) hits.push(entry.repo);
    else pending.push(entry);
  }
  if (pending.length) assertCandidateManifest(candidates);
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency, EXPERIMENT_RUNTIME_MAX_CONCURRENCY, pending.length || 1),
  );
  console.error(
    `[preflight] Runtime-Cache: ${hits.length} Treffer, ${pending.length} aufzuwärmen, concurrency=${concurrency}`,
  );
  const run = options.runAsync ?? defaultRunAsync;
  // Fehler werden als Ergebnis zurückgegeben statt geworfen, damit der Pool die
  // Geschwister über sein AbortSignal beenden kann, bevor der Fehler nach außen geht.
  const summary = await runWorkerPool<ExperimentRepository, { repo: string; error: Error | null }>({
    jobs: pending,
    concurrency,
    failed: (result) => result.error !== null,
    execute: async (entry, _index, signal) => {
      try {
        assertExperimentDiskReserve(
          options.workRoot,
          options.diskReserveBytes ?? EXPERIMENT_RUNTIME_DISK_RESERVE_BYTES,
        );
        const { workdir, packageRoot } = preparationTarget(entry, options.workRoot, candidates);
        console.error(`[preflight] WARM ${entry.repo}`);
        const status = await run(
          "npx",
          preparationArgs(entry, options, fs.existsSync(workdir)),
          signal,
        );
        assertPrepared(entry, workdir, packageRoot, status);
        console.error(`[preflight] READY ${entry.repo}`);
        return { repo: entry.repo, error: null };
      } catch (error) {
        return {
          repo: entry.repo,
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    },
  });
  const failures = summary.results.filter((entry) => entry.result.error);
  // Ein abgebrochenes Geschwister meldet ebenfalls einen Fehler; die Ursache ist der nicht
  // abgebrochene Fehlschlag.
  const cause = failures.find((entry) => !entry.aborted) ?? failures[0];
  if (cause?.result.error) throw cause.result.error;
  const prepared = summary.results.map((entry) => entry.result.repo);
  return { prepared, hits, concurrency, durationMs: Date.now() - started };
}

export function experimentRuntimeReceiptPath(workRoot: string, repo: string): string {
  return runtimeReceiptPath(path.join(workRoot, repoSlug(repo)));
}

export function assertExperimentRuntimeReceipt(options: {
  workRoot: string;
  repo: string;
  beforeSha: string;
  afterSha: string;
  expectedSha256?: string;
}): ExperimentRuntimeReceipt {
  const workdir = path.join(options.workRoot, repoSlug(options.repo));
  const file = runtimeReceiptPath(workdir);
  if (options.expectedSha256 && hashFile(file) !== options.expectedSha256) {
    throw new Error(`Repository-Runtime-Receipt wurde verändert: ${options.repo}`);
  }
  const receipt = readRuntimeReceipt(workdir);
  if (
    receipt?.schemaVersion !== EXPERIMENT_RUNTIME_SCHEMA ||
    receipt.repo !== options.repo ||
    receipt.beforeSha !== options.beforeSha ||
    receipt.afterSha !== options.afterSha
  ) {
    throw new Error(`Repository-Runtime gehört zu einem anderen Git-Stand: ${options.repo}`);
  }
  const marker = path.resolve(workdir, receipt.installMarkerPath);
  if (marker !== workdir && !marker.startsWith(workdir + path.sep)) {
    throw new Error(`Ungültiger Installationsmarker im Runtime-Receipt: ${options.repo}`);
  }
  if (!fs.existsSync(marker) || hashFile(marker) !== receipt.installMarkerSha256) {
    throw new Error(`Installierte Repository-Runtime ist nicht mehr intakt: ${options.repo}`);
  }
  return receipt;
}

export function assertExperimentDiskReserve(
  workRoot: string,
  reserveBytes = EXPERIMENT_RUNTIME_DISK_RESERVE_BYTES,
): void {
  fs.mkdirSync(workRoot, { recursive: true });
  const stat = fs.statfsSync(workRoot, { bigint: true });
  const available = Number(stat.bavail * stat.bsize);
  if (available < reserveBytes) {
    throw new Error(
      `Experiment-Preflight abgebrochen: nur ${(available / 1024 ** 3).toFixed(1)} GiB frei, ` +
        `${(reserveBytes / 1024 ** 3).toFixed(1)} GiB Reserve erforderlich`,
    );
  }
}

/**
 * Ein frisch rehydrierter Git-Baum darf zusätzliche Installationsmarker besitzen. Für den
 * fachlichen Nachweis müssen aber beide getrackten Bäume exakt auf den qualifizierten Commits
 * stehen und dürfen keine Änderungen an getrackten Dateien enthalten.
 */
function trackedChangesOf(tree: string): string {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: tree,
    encoding: "utf8",
  }).trim();
}

function worktreeState(tree: string): { head: string; trackedChanges: string } {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tree, encoding: "utf8" }).trim();
  return { head, trackedChanges: trackedChangesOf(tree) };
}

function worktreeSides(
  workdir: string,
  expectedBeforeSha: string,
  expectedAfterSha: string,
): Array<{ side: "before" | "after"; tree: string; expected: string }> {
  return [
    { side: "before", tree: path.join(workdir, "before"), expected: expectedBeforeSha },
    { side: "after", tree: path.join(workdir, "after"), expected: expectedAfterSha },
  ];
}

export function assertRehydratedGitWorktrees(
  workdir: string,
  expectedBeforeSha: string,
  expectedAfterSha: string,
): void {
  if (!/^[0-9a-f]{40}$/.test(expectedBeforeSha) || !/^[0-9a-f]{40}$/.test(expectedAfterSha)) {
    throw new Error("Qualifizierte Git-SHAs für die Worktree-Rehydrierung fehlen");
  }
  for (const { side, tree, expected } of worktreeSides(
    workdir,
    expectedBeforeSha,
    expectedAfterSha,
  )) {
    const { head, trackedChanges } = worktreeState(tree);
    if (head !== expected || trackedChanges) {
      throw new Error(
        `Rehydrierter ${side}-Baum weicht vom qualifizierten Git-Stand ab: ` +
          `HEAD=${head}, erwartet=${expected}, trackedDirty=${Boolean(trackedChanges)}`,
      );
    }
  }
}

/**
 * Install/Build dürfen reproduzierbare Dateien erzeugen, aber keine getrackte Quelldatei im
 * Experiment-Cache verändern. Solche Build-Nebenwirkungen werden auf den eingefrorenen Commit
 * zurückgesetzt; ungetrackte Buildausgaben und Dependencies bleiben erhalten.
 */
export function normalizeRehydratedGitWorktrees(
  workdir: string,
  expectedBeforeSha: string,
  expectedAfterSha: string,
): void {
  for (const { side, tree, expected } of worktreeSides(
    workdir,
    expectedBeforeSha,
    expectedAfterSha,
  )) {
    const { head, trackedChanges } = worktreeState(tree);
    if (head !== expected) {
      throw new Error(
        `Rehydrierter ${side}-Baum steht auf falschem Commit: HEAD=${head}, erwartet=${expected}`,
      );
    }
    if (trackedChanges) {
      execFileSync("git", ["restore", "--worktree", "--", "."], {
        cwd: tree,
        stdio: "ignore",
      });
      if (trackedChangesOf(tree)) {
        throw new Error(`Getrackte Build-Nebenwirkungen konnten nicht bereinigt werden: ${side}`);
      }
    }
  }
}
