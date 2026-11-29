/**
 * Coverage-Verify (Protokoll 04, Schritt 2 / B3): Testlauf der zugeordneten Testdateien T(s)
 * mit Coverage-Instrumentierung; Statement-Coverage des Entry-Moduls muss > 0 sein, sonst
 * disqualifiziert (Import ohne Ausführung). Coverage-% wird als Kovariate erfasst (B5).
 *
 * Symbole mit identischem T(s) teilen sich einen Lauf — die Coverage stammt damit exakt aus
 * den zugeordneten Tests (B4: Bezugsobjekt ist das Entry-Modul, nicht die Closure).
 * E2E-Specs (Playwright/Cypress) sind nicht unit-instrumentierbar -> Status "nur-e2e".
 *
 * Usage: tsx src/coverage-verify.ts <repoPath> <symbols.json>
 *          [--out=coverage-verify.json] [--merge=symbols-verified.json]
 *          [--timeout=240] [--limit=N] [--no-resume]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { DiscoveryOutput, SymbolRecord } from "./types.js";
import type { IstanbulCoverageReport } from "../../experiment-core/src/test-synthesis.js";
import { flag, num } from "../../experiment-core/src/cli-args.js";
import {
  browserProjectExclusions,
  detectRunner,
  ensureInstalled,
  ensureVitestProvider,
  localBin,
  repoRuntimeEnv,
  testRunLocation,
  type Runner,
} from "./pm.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";

const VERSION = "0.2.1";
const E2E_RE = /@playwright\/test|from\s+['"]cypress['"]|\bcy\.\w+\(/;

type Status =
  | "bestanden"
  | "nicht-ausgefuehrt"
  | "nur-e2e"
  | "keine-tests"
  | "lauf-fehler"
  | "nicht-geprueft";

export interface FileCoverage {
  statementsPct: number;
  /** null = Datei ohne Branch-Einträge (nicht 0 %); Semantik wie version-harness */
  branchesPct: number | null;
}

export interface CoverageRunResult {
  key: string;
  files: string[];
  exitCode: number | null;
  durationSec: number;
  /** repo-relativer Pfad -> Coverage-% (nur Dateien mit Coverage-Eintrag) */
  coverage: Record<string, FileCoverage>;
  /** Vollständiger Istanbul-Report für Statement-/Branch-/Function-/Symbol-Analytics. */
  rawCoverage: IstanbulCoverageReport | null;
  error?: string;
}

interface SymbolVerify {
  id: string;
  stufe: string;
  entryFile: string;
  status: Status;
  coverageEntryPct: number | null;
  coverageEntryBranchesPct: number | null;
  testFilesRun: string[];
  runKey: string | null;
}

function isE2eSpec(repoPath: string, relFile: string): boolean {
  try {
    return E2E_RE.test(fs.readFileSync(path.join(repoPath, relFile), "utf8"));
  } catch {
    return false;
  }
}

/** coverage-final.json (Istanbul-Format) -> repo-relativer Pfad -> Statement-/Branch-% */
export function parseCoverage(file: string, repoRoots: string[]): Record<string, FileCoverage> {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
    string,
    { s?: Record<string, number>; b?: Record<string, number[]> }
  >;
  const out: Record<string, FileCoverage> = {};
  for (const [absPath, data] of Object.entries(raw)) {
    const hits = Object.values(data.s ?? {});
    if (hits.length === 0) continue;
    const arms = Object.values(data.b ?? {}).flatMap((values) => values.map(Number));
    const entry: FileCoverage = {
      statementsPct: (100 * hits.filter((h) => h > 0).length) / hits.length,
      branchesPct: arms.length ? (100 * arms.filter((h) => h > 0).length) / arms.length : null,
    };
    for (const root of repoRoots) {
      if (absPath.startsWith(root + path.sep)) {
        out[path.relative(root, absPath)] = entry;
        break;
      }
    }
  }
  return out;
}

function braceGlob(files: string[]): string {
  return files.length === 1 ? files[0] : `{${files.join(",")}}`;
}

function tailLines(stdout: string | undefined, stderr: string | undefined, lines: number): string {
  return `${stdout ?? ""}\n${stderr ?? ""}`.trim().split("\n").slice(-lines).join("\n");
}

/** Pfade eines Pakets auf das Laufverzeichnis umschreiben (workspace-root-Lauf). */
export function prefixForRoot(files: string[], pathFilter: string | null): string[] {
  if (!pathFilter) return files;
  return files.map((f) => path.posix.join(pathFilter, f));
}

function coverageInvocation(
  cwd: string,
  pathFilter: string | null,
  runner: Runner,
  provider: "v8" | "istanbul" | null,
  files: string[],
  entryFiles: string[],
): { cmd: string; args: string[]; covDir: string } {
  const covDir = fs.mkdtempSync(path.join(os.tmpdir(), "ma-cov-"));
  const runFiles = prefixForRoot(files, pathFilter);
  const runEntryFiles = prefixForRoot(entryFiles, pathFilter);
  // Instrumentierung gezielt auf die Entry-Dateien der Gruppe: unabhängig von der
  // Coverage-Config des Repos (Default-Excludes wie test/** würden z. B. Fixtures verschlucken)
  if (runner === "vitest") {
    const bin = localBin(cwd, "vitest");
    return {
      cmd: bin.cmd,
      covDir,
      args: [
        ...bin.prefix,
        "run",
        ...runFiles,
        "--coverage.enabled",
        "--coverage.reporter=json",
        `--coverage.reportsDirectory=${covDir}`,
        "--coverage.all=false",
        `--coverage.include=${braceGlob(runEntryFiles)}`,
        "--coverage.exclude=**/node_modules/**",
        ...browserProjectExclusions(cwd).map((name) => `--project=!${name}`),
        ...(provider ? [`--coverage.provider=${provider}`] : []),
      ],
    };
  }
  const bin = localBin(cwd, "jest");
  return {
    cmd: bin.cmd,
    covDir,
    args: [
      ...bin.prefix,
      "--coverage",
      "--coverageReporters=json",
      `--coverageDirectory=${covDir}`,
      "--watchAll=false",
      `--collectCoverageFrom=${braceGlob(runEntryFiles)}`,
      "--runTestsByPath",
      ...runFiles,
    ],
  };
}

function coverageEnv(cwd: string, timeoutSec: number) {
  return {
    cwd,
    timeout: timeoutSec * 1000,
    encoding: "utf8" as const,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...repoRuntimeEnv(cwd), CI: "true" },
  };
}

function finalizeCoverageRun(params: {
  /** Basis, gegen die Coverage-Pfade relativiert werden (immer das Paketverzeichnis). */
  coverageRoot: string;
  covDir: string;
  key: string;
  files: string[];
  started: number;
  exitCode: number | null;
  failed: boolean;
  stdout: string | undefined;
  stderr: string | undefined;
  /** Fertige Meldung eines Prozessfehlers (Timeout/ENOENT); ersetzt die Standardmeldung. */
  processError?: string;
}): CoverageRunResult {
  const { coverageRoot, covDir, key, files, exitCode, stdout, stderr } = params;
  const durationSec = Math.round((Date.now() - params.started) / 1000);
  const covFile = path.join(covDir, "coverage-final.json");

  let realRoot = coverageRoot;
  try {
    realRoot = fs.realpathSync(coverageRoot);
  } catch {
    /* Pfad existiert; realpath nur für /tmp-Symlinks (macOS) */
  }
  const roots = [...new Set([path.resolve(coverageRoot), realRoot])];

  let coverage: Record<string, FileCoverage> = {};
  let rawCoverage: IstanbulCoverageReport | null = null;
  let error: string | undefined;
  if (fs.existsSync(covFile)) {
    rawCoverage = JSON.parse(fs.readFileSync(covFile, "utf8")) as IstanbulCoverageReport;
    coverage = parseCoverage(covFile, roots);
    if (params.failed) {
      error = `Testlauf fehlgeschlagen (Exit ${exitCode})\n${tailLines(stdout, stderr, 30)}`;
    }
  } else {
    error =
      params.processError ??
      `kein Coverage-Report erzeugt (Exit ${exitCode})\n${tailLines(stdout, stderr, 15)}`;
  }
  fs.rmSync(covDir, { recursive: true, force: true });
  return { key, files, exitCode, durationSec, coverage, rawCoverage, error };
}

export function runCoverage(
  cwd: string,
  coverageRoot: string,
  pathFilter: string | null,
  runner: Runner,
  provider: "v8" | "istanbul" | null,
  files: string[],
  entryFiles: string[],
  timeoutSec: number,
): CoverageRunResult {
  const { cmd, args, covDir } = coverageInvocation(
    cwd,
    pathFilter,
    runner,
    provider,
    files,
    entryFiles,
  );
  const started = Date.now();
  const r = spawnSync(cmd, args, coverageEnv(cwd, timeoutSec));
  return finalizeCoverageRun({
    coverageRoot,
    covDir,
    key: files.join("|"),
    files,
    started,
    exitCode: r.status,
    failed: r.status !== 0,
    stdout: r.stdout,
    stderr: r.stderr,
    processError: r.error ? String(r.error) : undefined,
  });
}

function runCoverageAsync(
  cwd: string,
  coverageRoot: string,
  pathFilter: string | null,
  runner: Runner,
  provider: "v8" | "istanbul" | null,
  files: string[],
  entryFiles: string[],
  timeoutSec: number,
): Promise<CoverageRunResult> {
  return new Promise((resolve) => {
    const { cmd, args, covDir } = coverageInvocation(
      cwd,
      pathFilter,
      runner,
      provider,
      files,
      entryFiles,
    );
    const started = Date.now();
    execFile(cmd, args, coverageEnv(cwd, timeoutSec), (processError, stdout, stderr) => {
      const exitCode =
        processError && typeof processError.code === "number"
          ? processError.code
          : processError
            ? null
            : 0;
      resolve(
        finalizeCoverageRun({
          coverageRoot,
          covDir,
          key: files.join("|"),
          files,
          started,
          exitCode,
          failed: Boolean(processError),
          stdout,
          stderr,
          processError: processError
            ? `${String(processError)}\n${tailLines(stdout, stderr, 15)}`
            : undefined,
        }),
      );
    });
  });
}

/** Begrenzte Parallelität über den geteilten Pool; Ergebnisse bleiben nach Index sortiert. */
async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  run: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!values.length) return [];
  const summary = await runWorkerPool<T, R>({
    jobs: [...values],
    concurrency: Math.min(concurrency, values.length),
    execute: (value, index) => run(value, index),
    failed: () => false,
  });
  return summary.results.map((entry) => entry.result);
}

async function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  const [repoPath, symbolsPath] = positional;
  if (!repoPath || !symbolsPath) {
    console.error(
      "Usage: tsx src/coverage-verify.ts <repoPath> <symbols.json> [--out=...] [--merge=...] [--timeout=240] [--limit=N] [--no-resume]",
    );
    process.exit(1);
  }
  const outPath = flag("out", args) ?? "coverage-verify.json";
  const mergePath = flag("merge", args);
  const timeoutSec = num("timeout", args) ?? 240;
  const limit = num("limit", args) ?? Infinity;
  const concurrency = num("concurrency", args) ?? Math.min(4, os.availableParallelism());
  const resume = !args.includes("--no-resume");
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("--concurrency muss eine positive Ganzzahl sein");

  const pool = JSON.parse(fs.readFileSync(symbolsPath, "utf8")) as DiscoveryOutput;
  const packagePath = path.resolve(repoPath, pool.meta.packageRoot ?? ".");
  ensureInstalled(packagePath);
  const loc = testRunLocation(packagePath);
  let runner: Runner;
  try {
    runner = detectRunner(loc.cwd);
  } catch {
    runner = detectRunner(packagePath);
  }
  const provider = runner === "vitest" ? ensureVitestProvider(loc.cwd) : null;
  console.error(
    `[verify] ${pool.meta.repo}: Runner ${runner}${provider ? ` (${provider})` : ""}, ${pool.symbols.length} Symbole` +
      (loc.scope === "workspace-root" ? ` — Lauf im Workspace-Root (${loc.reason})` : ""),
  );

  // Gruppen: identisches Set instrumentierbarer Unit-Testdateien -> ein Lauf
  const e2eCache = new Map<string, boolean>();
  const unitFiles = (s: SymbolRecord) =>
    s.tests.files
      .filter((f) => {
        if (!e2eCache.has(f)) e2eCache.set(f, isE2eSpec(packagePath, f));
        return !e2eCache.get(f);
      })
      .sort();

  const groups = new Map<string, { files: string[]; entries: Set<string> }>();
  for (const s of pool.symbols) {
    if (!s.gates.hasDirectTest) continue;
    const files = unitFiles(s);
    if (files.length === 0) continue;
    const key = files.join("|");
    const g = groups.get(key) ?? { files, entries: new Set<string>() };
    g.entries.add(s.entryFile);
    groups.set(key, g);
  }

  const previous = new Map<string, CoverageRunResult>();
  if (resume && fs.existsSync(outPath)) {
    const prev = JSON.parse(fs.readFileSync(outPath, "utf8"));
    // Läufe älterer Verify-Versionen speicherten je Datei nur eine Zahl statt {statementsPct, …};
    // sie würden als 0 % gelesen und das Symbol fälschlich disqualifizieren.
    const currentFormat = (run: CoverageRunResult) =>
      Object.values(run.coverage ?? {}).every(
        (entry) => typeof entry === "object" && entry !== null && "statementsPct" in entry,
      );
    for (const run of prev.runs ?? []) {
      if (!run.error && currentFormat(run)) previous.set(run.key, run);
    }
    if (previous.size > 0)
      console.error(`[verify] Resume: ${previous.size} Läufe aus ${outPath} übernommen`);
  }

  const started = Date.now();
  const orderedGroups = [...groups.entries()].sort();
  let executed = 0;
  const scheduled: Array<{
    index: number;
    key: string;
    group: { files: string[]; entries: Set<string> };
  }> = [];
  for (const [index, [key, g]] of orderedGroups.entries()) {
    if (previous.has(key)) continue;
    if (executed >= limit) continue;
    executed++;
    scheduled.push({ index, key, group: g });
  }
  const executedRuns = await mapConcurrent(scheduled, concurrency, async ({ index, group }) => {
    console.error(
      `[verify] (${index + 1}/${groups.size}) ${group.files.length} Testdatei(en): ${group.files[0]}${group.files.length > 1 ? " …" : ""}`,
    );
    const run = await runCoverageAsync(
      loc.cwd,
      packagePath,
      loc.pathFilter,
      runner,
      provider,
      group.files,
      [...group.entries].sort(),
      timeoutSec,
    );
    if (run.error) console.error(`[verify]   FEHLER: ${run.error.split("\n")[0]}`);
    return { index, run };
  });
  const executedByIndex = new Map(executedRuns.map(({ index, run }) => [index, run]));
  const runs: CoverageRunResult[] = [];
  for (const [index, [key]] of orderedGroups.entries()) {
    const run = previous.get(key) ?? executedByIndex.get(index);
    if (run) runs.push(run);
  }
  const runByKey = new Map(runs.map((r) => [r.key, r]));

  const verifies: SymbolVerify[] = pool.symbols.map((s) => {
    const base = { id: s.id, stufe: s.stufe, entryFile: s.entryFile };
    if (!s.gates.hasDirectTest)
      return {
        ...base,
        status: "keine-tests" as Status,
        coverageEntryPct: null,
        coverageEntryBranchesPct: null,
        testFilesRun: [],
        runKey: null,
      };
    const files = unitFiles(s);
    if (files.length === 0)
      return {
        ...base,
        status: "nur-e2e" as Status,
        coverageEntryPct: null,
        coverageEntryBranchesPct: null,
        testFilesRun: [],
        runKey: null,
      };
    const run = runByKey.get(files.join("|"));
    if (!run)
      return {
        ...base,
        status: "nicht-geprueft" as Status,
        coverageEntryPct: null,
        coverageEntryBranchesPct: null,
        testFilesRun: files,
        runKey: files.join("|"),
      };
    if (run.error)
      return {
        ...base,
        status: "lauf-fehler" as Status,
        coverageEntryPct: null,
        coverageEntryBranchesPct: null,
        testFilesRun: files,
        runKey: files.join("|"),
      };
    const entry = run.coverage[s.entryFile];
    const pct = entry?.statementsPct ?? 0;
    const branchesPct = entry?.branchesPct ?? null;
    return {
      ...base,
      status: (pct > 0 ? "bestanden" : "nicht-ausgefuehrt") as Status,
      coverageEntryPct: Math.round(pct * 10) / 10,
      coverageEntryBranchesPct: branchesPct == null ? null : Math.round(branchesPct * 10) / 10,
      testFilesRun: files,
      runKey: run.key,
    };
  });

  const byStatus: Record<string, number> = {};
  for (const v of verifies) byStatus[v.status] = (byStatus[v.status] ?? 0) + 1;

  const output = {
    meta: {
      repo: pool.meta.repo,
      runner,
      provider,
      accessDate: new Date().toISOString().slice(0, 10),
      verifyVersion: VERSION,
      symbolsPath: path.basename(symbolsPath),
      counts: byStatus,
      runsTotal: groups.size,
      runsExecuted: executed,
      durationSec: Math.round((Date.now() - started) / 1000),
      note:
        "Protokoll 04 Schritt 2 (B3/B4): Statement-Coverage des Entry-Moduls > 0 durch die " +
        "zugeordneten Tests T(s); 'nicht-ausgefuehrt' = Import ohne Ausführung -> disqualifiziert. " +
        "'nur-e2e' (Playwright/Cypress) ist nicht unit-instrumentierbar -> manuelle Beurteilung.",
    },
    runs,
    symbols: verifies,
  };
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2));
  console.error(`[verify] geschrieben: ${outPath} — ${JSON.stringify(byStatus)}`);

  if (mergePath) {
    const byId = new Map(verifies.map((v) => [v.id, v]));
    const merged: DiscoveryOutput = {
      ...pool,
      meta: { ...pool.meta, note: pool.meta.note + " Coverage-Verify (04 Schritt 2) gemergt." },
      symbols: pool.symbols.map((s) => {
        const v = byId.get(s.id)!;
        return {
          ...s,
          tests: {
            ...s.tests,
            coverageEntryPct: v.coverageEntryPct,
            coverageEntryBranchesPct: v.coverageEntryBranchesPct,
          },
          gates: {
            ...s.gates,
            coverageVerified:
              v.status === "bestanden" ? true : v.status === "nicht-ausgefuehrt" ? false : null,
          },
        };
      }),
    };
    fs.writeFileSync(mergePath, JSON.stringify(merged, null, 2));
    console.error(`[verify] gemergter Pool: ${mergePath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
