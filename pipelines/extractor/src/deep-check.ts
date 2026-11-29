/**
 * Deep-Check für die Stufe-5-Endkuratierung (Amendment Protokoll 01): erzeugt pro Kandidat
 * ein reproduzierbares Faktenblatt als Entscheidungsgrundlage — die Entscheidung selbst
 * bleibt manuell (Ranking ≠ Auswahl).
 *
 * Pro Repo: klonen -> installieren -> Testsuite ausführen (K1: grün?) -> Discovery ->
 * Coverage-Verify (Protokoll 04 Schritt 2) -> GitHub-Metadaten (Kontaminations-Doku) ->
 * <out>/<owner__name>/{summary.json, symbols.json, coverage-verify.json, symbols-verified.json}.
 * Resume: Repos mit vorhandener summary.json werden übersprungen.
 *
 * Usage: tsx src/deep-check.ts <results-dir> --out=<deep-check-dir>
 *          [--top=10] [--repos=owner/name,owner/name] [--filter=react|vue]
 *          [--timeout=600] [--keep-clones] [--concurrency=4] [--coverage-concurrency=2]
 *          [--rediscover] [--eligibility-only]
 *          [--qualification-run=<id> --shortlist=<json> --cache=<dir>
 *           --target-eligible=<n> --target-slots=<n> [--slot-cap=5] [--purge-runtimes]]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  browserProjectExclusions,
  detectRunner,
  ensureInstalled,
  hasEmptySubmodules,
  initSubmodules,
  installRoot,
  localBin,
  pmCommand,
  repoRuntimeEnv,
  selectNodeRuntime,
  testRunLocation,
  withGroupTimeout,
} from "./pm.js";
import { DISCOVERY_VERSION } from "./versions.js";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { ghJson, type GhPolicy } from "../../experiment-core/src/github-cli.js";
import { resolveGitProvenance } from "../../experiment-core/src/provenance.js";
import { flag, hasFlag, num } from "../../experiment-core/src/cli-args.js";
import { harnessTempBase } from "../../experiment-core/src/infrastructure.js";
import { score } from "./gates.js";
import type { ScanSummary } from "./types.js";
import { gatesPass } from "./pool.js";
import {
  writeFrameworkQualification,
  writeFrameworkQualificationIndex,
} from "./framework-eligibility.js";

// Das Faktenblatt zählt die Gates je Stufe ohne die Duplikatsnormalisierung der Ziehung.
const passesGates = gatesPass(["eigenstaendig"]);

const VERSION = "0.3.1";
const SRC_DIR = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.resolve(SRC_DIR, "..", "..", "..");
const TSX_BIN = path.resolve(SRC_DIR, "..", "node_modules", ".bin", "tsx");

function restoreTrackedCheckout(repoRoot: string): void {
  const restore = spawnSync(
    "git",
    ["-C", repoRoot, "restore", "--source=HEAD", "--staged", "--worktree", "--", "."],
    { encoding: "utf8" },
  );
  if (restore.status !== 0) {
    throw new Error(
      `Commitgebundener Cache konnte nach dem Testlauf nicht bereinigt werden: ${restore.stderr.trim()}`,
    );
  }
}

async function purgeQualificationRuntime(repoRoot: string): Promise<number> {
  if (!fs.existsSync(repoRoot)) return 0;
  let removed = 0;
  async function visit(directory: string): Promise<void> {
    const entries = await fs.promises.readdir(directory, {
      withFileTypes: true,
    });
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name === ".git") return;
        const absolute = path.join(directory, entry.name);
        if (entry.name === "node_modules") {
          await fs.promises.rm(absolute, { recursive: true, force: true });
          removed++;
        } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
          await visit(absolute);
        }
      }),
    );
  }
  await visit(repoRoot);
  return removed;
}

function runRepoWorker(options: {
  resultsDir: string;
  outDir: string;
  workDir: string;
  timeoutSec: number;
  coverageConcurrency: number;
  repo: string;
  rediscover: boolean;
}): Promise<void> {
  const workerArgs = [
    path.join(SRC_DIR, "deep-check.ts"),
    options.resultsDir,
    `--out=${options.outDir}`,
    `--repos=${options.repo}`,
    `--work=${options.workDir}`,
    `--timeout=${options.timeoutSec}`,
    `--coverage-concurrency=${options.coverageConcurrency}`,
    "--keep-clones",
    "--retry-errors",
    ...(options.rediscover ? ["--rediscover"] : []),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, workerArgs, { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `Deep-Check-Worker für ${options.repo} fehlgeschlagen (${signal ? `Signal ${signal}` : `Exit ${code}`})`,
        ),
      );
    });
  });
}

function summaryIsCurrent(summary: Record<string, unknown> | null): boolean {
  return summary?.deepCheckVersion === VERSION && summary?.extractorVersion === DISCOVERY_VERSION;
}

/** Eligible Symbole und daraus gedeckelte Aufgaben-Slots (je Repo höchstens `cap`). */
function qualifiedTotals(
  root: string,
  runId: string,
  cap: number,
): { eligible: number; slots: number } {
  const totals = { eligible: 0, slots: 0 };
  if (!fs.existsSync(root)) return totals;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "qualification.json");
    if (!fs.existsSync(file)) continue;
    const summaryFile = path.join(root, entry.name, "summary.json");
    if (!fs.existsSync(summaryFile)) continue;
    const summary = JSON.parse(fs.readFileSync(summaryFile, "utf8")) as Record<string, unknown>;
    if (!summaryIsCurrent(summary)) continue;
    const qualification = JSON.parse(fs.readFileSync(file, "utf8"));
    if (qualification.runId !== runId) continue;
    const eligible = Number(qualification.counts?.eligible ?? 0);
    totals.eligible += eligible;
    totals.slots += Math.min(cap, eligible);
  }
  return totals;
}

const GH_POLICY: GhPolicy = {
  attempts: 4,
  retryPattern: /rate limit|secondary rate|abuse|\b(403|429|500|502|503|504)\b/i,
  waitSeconds: (attempt) => Math.min(15 * attempt, 45),
  retryNotice: "  [gh] Rate-Limit",
  failure: "null",
  timeoutMs: 30_000,
};

function githubMeta(fullName: string): Record<string, unknown> | null {
  const j = ghJson(["api", `repos/${fullName}`], GH_POLICY);
  if (!j) return null;
  try {
    return {
      description: j.description,
      createdAt: j.created_at,
      pushedAt: j.pushed_at,
      stars: j.stargazers_count,
      license: j.license?.spdx_id ?? null,
      archived: j.archived,
      fork: j.fork,
      topics: j.topics ?? [],
      defaultBranch: j.default_branch,
    };
  } catch {
    return null;
  }
}

/** Testsuite des Repos ausführen (K1: muss grün sein); Zusammenfassung aus der Runner-Ausgabe. */
function runTestsuite(repoPath: string, timeoutSec: number) {
  const loc = testRunLocation(repoPath);
  let cmd: string;
  let args: string[];
  let excludedProjects: string[] = [];
  if (loc.scope === "workspace-root") {
    // Kein Root-Test-Script: das würde die gesamte Monorepo-Suite laufen lassen.
    const runner = detectRunner(loc.cwd);
    const bin = localBin(loc.cwd, runner);
    cmd = bin.cmd;
    if (runner === "vitest") {
      excludedProjects = browserProjectExclusions(loc.cwd);
      args = [
        ...bin.prefix,
        "run",
        loc.pathFilter!,
        ...excludedProjects.map((name) => `--project=!${name}`),
      ];
    } else {
      args = [...bin.prefix, "--watchAll=false", loc.pathFilter!];
    }
  } else {
    const pkg = JSON.parse(fs.readFileSync(path.join(loc.cwd, "package.json"), "utf8"));
    const scripts = pkg.scripts ?? {};
    const scriptName = ["test:unit", "test"].find(
      (n) => typeof scripts[n] === "string" && !/playwright|cypress/.test(scripts[n]),
    );
    if (scriptName) {
      const pm = pmCommand(loc.cwd);
      cmd = pm.cmd;
      args = [...pm.prefix, "run", scriptName];
      const script = scripts[scriptName] as string;
      // Auch beim Script-Aufruf brauchen Browser-Mode-Projekte einen echten Browser; npm/pnpm/yarn
      // reichen Argumente nach `--` an das Script durch.
      if (/^vitest\b/.test(script.trim()) || /vitest\s+(?:run|--run)\b/.test(script)) {
        excludedProjects = browserProjectExclusions(loc.cwd);
        if (excludedProjects.length > 0)
          args.push("--", ...excludedProjects.map((name) => `--project=!${name}`));
      }
    } else {
      const runner = detectRunner(loc.cwd);
      cmd = "npx";
      if (runner === "vitest") {
        excludedProjects = browserProjectExclusions(loc.cwd);
        args = ["vitest", "run", ...excludedProjects.map((name) => `--project=!${name}`)];
      } else {
        args = ["jest", "--watchAll=false"];
      }
    }
  }
  const started = Date.now();
  const runtimeEnv = repoRuntimeEnv(loc.cwd);
  const runtimeNode = spawnSync("node", ["--version"], {
    cwd: loc.cwd,
    encoding: "utf8",
    env: runtimeEnv,
  });
  const [wrappedCmd, wrappedArgs] = withGroupTimeout(timeoutSec, cmd, args);
  const runOnce = () => {
    const r = spawnSync(wrappedCmd, wrappedArgs, {
      cwd: loc.cwd,
      timeout: (timeoutSec + 60) * 1000,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...runtimeEnv, CI: "true" },
    });
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
    // vitest: "Tests  2 failed | 269 passed (271)" · jest: "Tests:  3 failed, 268 passed, 271 total"
    const vit = out.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/);
    const jst = out.match(/Tests:\s+(?:(\d+)\s+failed,\s*)?(\d+)\s+passed,\s*(\d+)\s+total/);
    const m = vit ?? jst;
    return {
      exitCode: r.status,
      failed: m ? Number(m[1] ?? 0) : null,
      passed: m ? Number(m[2]) : null,
      total: m ? Number(m[3]) : null,
      out,
    };
  };

  let run = runOnce();
  let attempts = 1;
  let firstAttempt: Omit<ReturnType<typeof runOnce>, "out"> | undefined;
  // Unter paralleler Last kippen vereinzelt zeitbasierte Tests. Ein einziger Wiederholungslauf
  // trennt solche Flakes von echten Rotläufen; ohne Zählwerte (Startup-Fehler) hilft er nicht.
  if (
    run.exitCode !== 0 &&
    run.total !== null &&
    run.failed !== null &&
    run.failed <= 3 &&
    run.passed !== null &&
    run.passed >= 50
  ) {
    const { out: _ignored, ...counts } = run;
    firstAttempt = counts;
    console.error(
      `[deep-check]   -> ${run.failed} Fehlschlag/Fehlschläge bei ${run.passed} grünen Tests — ein Wiederholungslauf`,
    );
    run = runOnce();
    attempts = 2;
  }
  return {
    command: [cmd, ...args].join(" "),
    cwd: path.relative(installRoot(repoPath), loc.cwd) || ".",
    scope: loc.scope,
    pathFilter: loc.pathFilter,
    excludedProjects,
    tz: runtimeEnv.TZ ?? null,
    nodeVersion: runtimeNode.status === 0 ? runtimeNode.stdout.trim() : null,
    exitCode: run.exitCode,
    gruen: run.exitCode === 0,
    failed: run.failed,
    passed: run.passed,
    total: run.total,
    attempts,
    ...(firstAttempt ? { firstAttempt } : {}),
    durationSec: Math.round((Date.now() - started) / 1000),
    tail: run.exitCode === 0 ? undefined : run.out.trim().split("\n").slice(-20).join("\n"),
  };
}

function sub(script: string, args: string[], timeoutSec: number): { ok: boolean; tail: string } {
  const [cmd, cmdArgs] = withGroupTimeout(timeoutSec, TSX_BIN, [
    path.join(SRC_DIR, script),
    ...args,
  ]);
  const r = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    timeout: (timeoutSec + 60) * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
  return { ok: r.status === 0, tail: out.split("\n").slice(-8).join("\n") };
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Vorherige Summary, wenn sie einen vollständigen Testlauf für genau diesen Clone-Commit belegt. */
function reusableSummary(repoDir: string, clone: string): Record<string, unknown> | null {
  const summaryPath = path.join(repoDir, "summary.json");
  if (!fs.existsSync(summaryPath) || !fs.existsSync(clone)) return null;
  let previous: Record<string, unknown>;
  try {
    previous = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (previous.status !== "ok" || !previous.testsuite || !previous.repoCommit) return null;
  const rev = spawnSync("git", ["-C", clone, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  if (rev.status !== 0 || rev.stdout.trim() !== previous.repoCommit) return null;
  return previous;
}

function checkRepo(
  s: ScanSummary,
  outDir: string,
  workDir: string,
  timeoutSec: number,
  keepClones: boolean,
  coverageConcurrency: number,
  reuseSuite: boolean,
) {
  const slug = s.full_name.replace("/", "__");
  const repoDir = path.join(outDir, slug);
  fs.mkdirSync(repoDir, { recursive: true });
  const clone = path.join(workDir, slug);
  const reusable = reuseSuite ? reusableSummary(repoDir, clone) : null;
  const summary: Record<string, unknown> = {
    full_name: s.full_name,
    framework: s.framework,
    score: score(s),
    checkDate: new Date().toISOString().slice(0, 10),
    deepCheckVersion: VERSION,
  };

  try {
    if (reusable) {
      summary.github = reusable.github ?? null;
      summary.repoCommit = reusable.repoCommit;
      summary.packageRoot = reusable.packageRoot ?? s.packageRoot ?? ".";
      summary.nodeRuntime = reusable.nodeRuntime;
      summary.testsuite = reusable.testsuite;
      const packagePath = path.resolve(clone, String(summary.packageRoot));
      ensureInstalled(packagePath);
      console.error(
        `[deep-check]   -> Testsuite aus vorheriger Summary übernommen (Commit ${String(summary.repoCommit).slice(0, 12)})`,
      );
    } else if (!fs.existsSync(clone)) {
      const [cloneCmd, cloneArgs] = withGroupTimeout(300, "git", [
        "clone",
        "--depth=1",
        `https://github.com/${s.full_name}`,
        clone,
      ]);
      const c = spawnSync(cloneCmd, cloneArgs, {
        encoding: "utf8",
        timeout: 360_000,
      });
      if (c.status !== 0)
        throw new Error(
          `Clone fehlgeschlagen: ${(c.stderr ?? "").split("\n").slice(-3).join(" ")}`,
        );
      initSubmodules(clone);
    } else if (hasEmptySubmodules(clone)) {
      initSubmodules(clone);
    }
    if (!reusable) {
      summary.github = githubMeta(s.full_name);
      const rev = spawnSync("git", ["-C", clone, "rev-parse", "HEAD"], {
        encoding: "utf8",
      });
      summary.repoCommit = rev.status === 0 ? rev.stdout.trim() : null;
      const packagePath = path.resolve(clone, s.packageRoot ?? ".");
      summary.packageRoot = s.packageRoot ?? ".";
      const runtime = selectNodeRuntime(packagePath);
      summary.nodeRuntime = { major: runtime.major, reason: runtime.reason };
      ensureInstalled(packagePath);
      summary.testsuite = runTestsuite(packagePath, timeoutSec);
    }

    const symbolsPath = path.join(repoDir, "symbols.json");
    const disc = sub(
      "discover.ts",
      [
        clone,
        `--package-root=${s.packageRoot ?? "."}`,
        `--framework=${s.framework}`,
        `--out=${symbolsPath}`,
      ],
      timeoutSec,
    );
    if (!disc.ok) throw new Error(`Discovery fehlgeschlagen:\n${disc.tail}`);

    const verifyPath = path.join(repoDir, "coverage-verify.json");
    const mergedPath = path.join(repoDir, "symbols-verified.json");
    const ver = sub(
      "coverage-verify.ts",
      [
        clone,
        symbolsPath,
        `--out=${verifyPath}`,
        `--merge=${mergedPath}`,
        `--concurrency=${coverageConcurrency}`,
      ],
      timeoutSec * 4,
    );
    if (!ver.ok) throw new Error(`Coverage-Verify fehlgeschlagen:\n${ver.tail}`);

    const pool = JSON.parse(fs.readFileSync(mergedPath, "utf8"));
    const verify = JSON.parse(fs.readFileSync(verifyPath, "utf8"));
    summary.extractorVersion = pool.meta.extractorVersion;
    const byStufe: Record<string, { total: number; allGates: number }> = {};
    for (const sym of pool.symbols) {
      const b = (byStufe[sym.stufe] ??= { total: 0, allGates: 0 });
      b.total++;
      if (passesGates(sym)) b.allGates++;
    }
    summary.stufen = byStufe;
    summary.coverageVerify = {
      version: verify.meta.verifyVersion,
      counts: verify.meta.counts,
      medianEntryPct: median(
        verify.symbols
          .map((v: { coverageEntryPct: number | null }) => v.coverageEntryPct)
          .filter((x: number | null): x is number => x != null),
      ),
      medianEntryBranchesPct: median(
        verify.symbols
          .map(
            (v: { coverageEntryBranchesPct?: number | null }) => v.coverageEntryBranchesPct ?? null,
          )
          .filter((x: number | null): x is number => x != null),
      ),
    };
    summary.status = "ok";
  } catch (e) {
    summary.status = "fehler";
    summary.error = String(e instanceof Error ? e.message : e);
  } finally {
    if (!keepClones) fs.rmSync(clone, { recursive: true, force: true });
  }

  writeJsonAtomic(path.join(repoDir, "summary.json"), summary);
  return summary;
}

function reportSummary(sum: Record<string, unknown>): void {
  const ts = sum.testsuite as { gruen?: boolean; passed?: number; total?: number } | undefined;
  console.error(
    `[deep-check]   -> ${sum.status}${sum.status === "fehler" ? `: ${String(sum.error).split("\n")[0]}` : ""}` +
      (ts
        ? ` · Testsuite ${ts.gruen ? "GRÜN" : "ROT"} (${ts.passed ?? "?"}/${ts.total ?? "?"})`
        : ""),
  );
}

function writeQualificationForRepo(options: {
  summary: Record<string, unknown>;
  summaryPath: string;
  slug: string;
  outDir: string;
  workDir: string;
  runId: string;
  provenance: { sha: string; dirty: boolean };
}): number {
  const clone = path.join(options.workDir, options.slug);
  if (fs.existsSync(path.join(clone, ".git"))) restoreTrackedCheckout(clone);
  else if (options.summary.status === "ok")
    throw new Error(`Qualifizierter Repo-Cache fehlt: ${clone}`);
  if (options.summary.status !== "ok") return 0;
  const qualification = writeFrameworkQualification({
    runId: options.runId,
    repoRoot: clone,
    repoOutputDir: path.join(options.outDir, options.slug),
    cacheKey: path.posix.join("repos", options.slug),
    discoveryPath: path.join(options.outDir, options.slug, "symbols-verified.json"),
    summaryPath: options.summaryPath,
    qualificationGitSha: options.provenance.sha,
    qualificationGitDirty: options.provenance.dirty,
  });
  console.error(
    `[deep-check]   -> Eligibility ${qualification.counts.eligible}/${qualification.counts.total} eligible`,
  );
  return qualification.counts.eligible;
}

async function main() {
  const args = process.argv.slice(2);
  const resultsDir = args.find((a) => !a.startsWith("--"));
  const outDir = flag("out", args);
  if (!resultsDir || !outDir) {
    console.error(
      "Usage: tsx src/deep-check.ts <results-dir> --out=<dir> [--top=10] [--repos=a/b,c/d] [--filter=react|vue] [--timeout=600] [--keep-clones] [--concurrency=4] [--coverage-concurrency=2] [--rediscover] [--eligibility-only]",
    );
    process.exit(1);
  }
  const top = num("top", args) ?? 10;
  const reposArg = flag("repos", args);
  const filter = flag("filter", args);
  const timeoutSec = num("timeout", args) ?? 600;
  const qualificationRun = flag("qualification-run", args);
  const shortlistPath = flag("shortlist", args);
  const cacheRoot = flag("cache", args);
  const targetEligible = num("target-eligible", args) ?? Number.MAX_SAFE_INTEGER;
  const targetSlots = num("target-slots", args) ?? Number.MAX_SAFE_INTEGER;
  const slotCap = num("slot-cap", args) ?? 5;
  const dryRun = hasFlag("dry-run", args);
  const retryErrors = hasFlag("retry-errors", args);
  const rediscover = hasFlag("rediscover", args);
  const eligibilityOnly = hasFlag("eligibility-only", args);
  // Die Quellinstallation wird nach der Qualifikation noch von Materialisierung und optionaler
  // Test-Synthese gebraucht. Deshalb bleibt sie standardmäßig als commitgebundene Runtime liegen;
  // Plattenbereinigung ist eine explizite, rekonstruierbare Betriebsentscheidung.
  const purgeRuntimes = hasFlag("purge-runtimes", args);
  const defaultConcurrency = qualificationRun ? Math.min(4, os.availableParallelism()) : 1;
  const concurrency = num("concurrency", args) ?? defaultConcurrency;
  const coverageConcurrency =
    num("coverage-concurrency", args) ??
    Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / concurrency)));
  if (qualificationRun && (!shortlistPath || !cacheRoot)) {
    throw new Error(
      "--qualification-run verlangt --shortlist=<json> und --cache=<dir>; Altbestände werden nicht implizit migriert",
    );
  }
  if (qualificationRun && (!Number.isInteger(targetEligible) || targetEligible < 1)) {
    throw new Error("--target-eligible muss eine positive Ganzzahl sein");
  }
  if (qualificationRun && (!Number.isInteger(targetSlots) || targetSlots < 1)) {
    throw new Error("--target-slots muss eine positive Ganzzahl sein");
  }
  if (eligibilityOnly && !qualificationRun) {
    throw new Error("--eligibility-only verlangt --qualification-run");
  }
  if (eligibilityOnly && rediscover) {
    throw new Error("--eligibility-only und --rediscover schließen sich aus");
  }
  if (!Number.isInteger(slotCap) || slotCap < 1) {
    throw new Error("--slot-cap muss eine positive Ganzzahl sein");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("--concurrency muss eine positive Ganzzahl sein");
  }
  if (!Number.isInteger(coverageConcurrency) || coverageConcurrency < 1) {
    throw new Error("--coverage-concurrency muss eine positive Ganzzahl sein");
  }
  const keepClones = hasFlag("keep-clones", args) || Boolean(qualificationRun);

  const all: ScanSummary[] = fs
    .readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(resultsDir, f), "utf8")));
  const shortlistAllowed = shortlistPath
    ? new Set(
        (
          JSON.parse(fs.readFileSync(path.resolve(shortlistPath), "utf8")) as Array<{
            full_name: string;
          }>
        ).map((entry) => entry.full_name),
      )
    : null;
  const scoped = shortlistAllowed
    ? all.filter((entry) => shortlistAllowed.has(entry.full_name))
    : all;

  let selected: ScanSummary[];
  if (reposArg) {
    const wanted = new Set(reposArg.split(","));
    selected = scoped.filter((s) => wanted.has(s.full_name));
    for (const w of wanted)
      if (!selected.some((s) => s.full_name === w))
        console.error(`[deep-check] WARNUNG: ${w} nicht in den Scan-Ergebnissen`);
  } else {
    const ok = scoped
      .filter((s) => s.status === "ok" && score(s) > 0)
      .sort((a, b) => score(b) - score(a));
    selected = ["react", "vue"]
      .filter((fw) => !filter || fw === filter)
      .flatMap((fw) => ok.filter((s) => s.framework === fw).slice(0, top));
  }
  if (dryRun) {
    console.error(
      `[deep-check] DRY-RUN: ${selected.length} Repositories · run=${qualificationRun ?? "legacy"} · target-eligible=${targetEligible} · target-slots=${targetSlots} (cap ${slotCap}) · source-runtimes=${purgeRuntimes ? "bereinigen" : "behalten"}`,
    );
    for (const entry of selected) {
      console.log(
        `${entry.full_name}\t${entry.framework}\tscore=${score(entry)}\tpackageRoot=${entry.packageRoot ?? "."}`,
      );
    }
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const explicitWorkDir = flag("work", args);
  const workDir = cacheRoot
    ? path.join(path.resolve(cacheRoot), "repos")
    : (explicitWorkDir ?? fs.mkdtempSync(path.join(harnessTempBase(), "ma-deepcheck-")));
  fs.mkdirSync(workDir, { recursive: true });
  const ownsTemporaryWorkDir = !cacheRoot && !explicitWorkDir;
  const provenance = qualificationRun ? resolveGitProvenance(REPO_ROOT, [""]) : null;
  console.error(
    `[deep-check] ${selected.length} Repos, Clones unter ${workDir}${keepClones ? " (bleiben liegen)" : ""}`,
  );

  // Ein Ablauf für beide Modi: parallele Wellen nur im Qualifikationslauf mit --concurrency>1,
  // sonst Wellen der Größe 1, die checkRepo in-process ausführen.
  const parallel = Boolean(qualificationRun) && concurrency > 1;
  const waveSize = parallel ? concurrency : 1;

  if (eligibilityOnly) {
    let alteSumme = 0;
    let neueSumme = 0;
    let bewertet = 0;
    for (const [index, s] of selected.entries()) {
      const slug = s.full_name.replace("/", "__");
      const summaryPath = path.join(outDir, slug, "summary.json");
      const qualificationPath = path.join(outDir, slug, "qualification.json");
      const discoveryPath = path.join(outDir, slug, "symbols-verified.json");
      const melde = (grund: string): void =>
        console.error(
          `[deep-check] (${index + 1}/${selected.length}) ${s.full_name} — übersprungen (eligibility-only: ${grund})`,
        );
      if (!fs.existsSync(summaryPath)) {
        melde("summary.json fehlt");
        continue;
      }
      const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as Record<string, unknown>;
      if (summary.status !== "ok") {
        melde(`summary.status=${String(summary.status)}`);
        continue;
      }
      if (!fs.existsSync(qualificationPath)) {
        melde("qualification.json fehlt");
        continue;
      }
      if (!fs.existsSync(discoveryPath)) {
        melde("symbols-verified.json fehlt");
        continue;
      }
      const alt =
        (
          JSON.parse(fs.readFileSync(qualificationPath, "utf8")) as {
            counts?: { eligible?: number };
          }
        ).counts?.eligible ?? 0;
      const neu = writeQualificationForRepo({
        summary,
        summaryPath,
        slug,
        outDir,
        workDir,
        runId: qualificationRun!,
        provenance: provenance!,
      });
      console.error(
        `[deep-check] (${index + 1}/${selected.length}) ${s.full_name} — Eligibility neu berechnet: ${alt} -> ${neu} eligible`,
      );
      alteSumme += alt;
      neueSumme += neu;
      bewertet += 1;
    }
    writeFrameworkQualificationIndex({
      runId: qualificationRun!,
      qualificationRoot: outDir,
      shortlistPath: path.resolve(shortlistPath!),
      cacheRoot: path.resolve(cacheRoot!),
    });
    console.error(
      `[deep-check] eligibility-only: ${bewertet} Repos neu bewertet, eligible gesamt ${alteSumme} -> ${neueSumme}`,
    );
    return;
  }

  const pending: Array<{ position: number; summary: ScanSummary }> = [];
  for (const [index, s] of selected.entries()) {
    const slug = s.full_name.replace("/", "__");
    const summaryPath = path.join(outDir, slug, "summary.json");
    const qualificationPath = path.join(outDir, slug, "qualification.json");
    const existingSummary = fs.existsSync(summaryPath)
      ? JSON.parse(fs.readFileSync(summaryPath, "utf8"))
      : null;
    const complete = qualificationRun
      ? fs.existsSync(qualificationPath) && summaryIsCurrent(existingSummary)
      : summaryIsCurrent(existingSummary);
    if (complete && !(retryErrors && existingSummary?.status === "fehler")) {
      console.error(
        `[deep-check] (${index + 1}/${selected.length}) ${s.full_name} — übersprungen (${qualificationRun ? "qualification.json" : "summary.json"} vorhanden)`,
      );
    } else {
      pending.push({ position: index + 1, summary: s });
    }
  }

  const totals = qualificationRun
    ? qualifiedTotals(outDir, qualificationRun, slotCap)
    : { eligible: 0, slots: 0 };
  let qualifiedEligible = totals.eligible;
  let qualifiedSlots = totals.slots;
  for (let cursor = 0; cursor < pending.length; cursor += waveSize) {
    if (
      qualificationRun &&
      (qualifiedEligible >= targetEligible || qualifiedSlots >= targetSlots)
    ) {
      console.error(
        `[deep-check] Ziel erreicht: eligible=${qualifiedEligible}/${targetEligible} · slots(cap ${slotCap})=${qualifiedSlots}/${targetSlots}`,
      );
      break;
    }
    const batch = pending.slice(cursor, cursor + waveSize);
    if (parallel) {
      console.error(
        `[deep-check] parallele Welle: ${batch.length} Repositories (concurrency=${concurrency})`,
      );
    }
    for (const entry of batch) {
      console.error(
        `[deep-check] (${entry.position}/${selected.length}) ${entry.summary.full_name} ...`,
      );
    }
    const summaries = await Promise.all(
      batch.map(async (entry) => {
        const slug = entry.summary.full_name.replace("/", "__");
        const summaryPath = path.join(outDir, slug, "summary.json");
        if (!parallel) {
          return checkRepo(
            entry.summary,
            outDir,
            workDir,
            timeoutSec,
            keepClones,
            coverageConcurrency,
            rediscover,
          ) as Record<string, unknown>;
        }
        await runRepoWorker({
          resultsDir,
          outDir,
          workDir,
          timeoutSec,
          coverageConcurrency,
          repo: entry.summary.full_name,
          rediscover,
        });
        return JSON.parse(fs.readFileSync(summaryPath, "utf8")) as Record<string, unknown>;
      }),
    );

    try {
      for (const [index, entry] of batch.entries()) {
        const slug = entry.summary.full_name.replace("/", "__");
        reportSummary(summaries[index]);
        if (!qualificationRun) continue;
        const eligible = writeQualificationForRepo({
          summary: summaries[index],
          summaryPath: path.join(outDir, slug, "summary.json"),
          slug,
          outDir,
          workDir,
          runId: qualificationRun,
          provenance: provenance!,
        });
        qualifiedEligible += eligible;
        qualifiedSlots += Math.min(slotCap, eligible);
      }
    } finally {
      if (qualificationRun && purgeRuntimes) {
        const removed = await Promise.all(
          batch.map((entry) =>
            purgeQualificationRuntime(
              path.join(workDir, entry.summary.full_name.replace("/", "__")),
            ),
          ),
        );
        removed.forEach((count) =>
          console.error(
            `[deep-check]   -> Cache bereinigt: ${count} node_modules-Bäume entfernt; Commit-Checkout bleibt`,
          ),
        );
      } else if (qualificationRun) {
        console.error(
          "[deep-check]   -> Quell-Runtimes bleiben für Materialisierung/Test-Synthese erhalten",
        );
      }
    }
    if (qualificationRun) {
      console.error(
        `[deep-check] Stand: eligible=${qualifiedEligible} slots(cap ${slotCap})=${qualifiedSlots}`,
      );
      writeFrameworkQualificationIndex({
        runId: qualificationRun,
        qualificationRoot: outDir,
        shortlistPath: path.resolve(shortlistPath!),
        cacheRoot: path.resolve(cacheRoot!),
      });
    }
  }
  if (!keepClones && ownsTemporaryWorkDir) fs.rmSync(workDir, { recursive: true, force: true });
  if (qualificationRun) {
    writeFrameworkQualificationIndex({
      runId: qualificationRun,
      qualificationRoot: outDir,
      shortlistPath: path.resolve(shortlistPath!),
      cacheRoot: path.resolve(cacheRoot!),
    });
  }
  console.error(`[deep-check] fertig — Faktenblätter unter ${outDir}`);
}

await main();
