/**
 * Batch-Scan der Shortlist — Teil der SUCH-Pipeline (Protokoll 01, Vorsortierung für Stufe 5).
 *
 * Pro Repo: Shallow-Clone -> Guards (Monorepo, Größe) -> Probe-Discovery (discover.ts als
 * Subprozess, Crash-Isolation) -> kompakte Ausbeute-Summary -> Klon löschen. Resume-fähig:
 * bereits gescannte Repos (Summary-Datei vorhanden) werden übersprungen.
 *
 * Die Guards sitzen bewusst HIER und nicht im Extraktor — der Extraktor (discover.ts)
 * setzt voraus, dass er nur geeignete Repos als Input bekommt. Alle Guard-Parameter stehen
 * in der GUARDS-Const unten und werden nach jedem Lauf ins Lauf-Artefakt
 * <results-dir>/../scan-lauf.json geschrieben (Input, Guards, Status-Verteilung über alle
 * vorhandenen Summaries) — analog zu suchlauf-<runde>.json der Suche.
 *
 * Mit --rescan-status=<status>[,<status>] gelten vorhandene Summaries dieser Status nicht als
 * erledigt: sie werden neu gescannt und die Ergebnisdatei wird überschrieben. --rescan-names=<pfad.json>
 * tut dasselbe namensbasiert (JSON-Array von full_name-Strings); beide Flags sind kombinierbar.
 *
 * Usage: tsx src/scan-shortlist.ts <shortlist.json> --results=<dir> [--limit=N] [--filter=substr]
 *        [--rescan-status=<status>[,<status>]] [--rescan-names=<pfad.json>]
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { DiscoveryOutput, ScanSummary, SymbolRecord } from "./types.js";
import { SYMBOL_STAGES } from "../../experiment-core/src/symbol-stage.js";
import { GATES } from "./gates.js";
import { chainStages, containsClosure, gatesPass } from "./pool.js";
import { choosePackageScope } from "./package-scope.js";
import { initSubmodules } from "./pm.js";
import type { Framework } from "./types.js";

const GUARDS = {
  maxCodeFiles: 5000, // [eigen]: größere Repos passen nicht zum Mechanismus
  cloneTimeoutMs: 300_000,
  discoveryTimeoutMs: 600_000,
  excludeDirs: [
    "node_modules",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".output",
    "coverage",
    ".git",
    "public",
    "storybook-static",
  ],
  codeExt: "\\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|vue)$",
};

const EXCLUDE_DIRS = new Set(GUARDS.excludeDirs);
const CODE_EXT = new RegExp(GUARDS.codeExt);

interface ShortlistEntry {
  full_name: string;
  framework: string;
  stars: number;
  default_branch: string;
  packageRoot?: string;
}

function countCodeFiles(dir: string): number {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!EXCLUDE_DIRS.has(e.name) && !e.name.startsWith(".")) stack.push(path.join(d, e.name));
      } else if (CODE_EXT.test(e.name) && !e.name.endsWith(".d.ts")) {
        n++;
        if (n > GUARDS.maxCodeFiles) return n;
      }
    }
  }
  return n;
}

// Der Scan läuft vor Coverage-Verify und vor der Duplikatsnormalisierung der Ziehung.
const allGates = gatesPass(["coverageVerified", "eigenstaendig"]);

function summarize(
  d: DiscoveryOutput,
): Pick<ScanSummary, "stufen" | "chainsFull" | "chainsPartial" | "s4TokensMin"> {
  const stufen: Record<string, { total: number; passing: number }> = {};
  for (const st of SYMBOL_STAGES) stufen[st] = { total: 0, passing: 0 };
  for (const s of d.symbols) {
    stufen[s.stufe].total++;
    if (allGates(s)) stufen[s.stufe].passing++;
  }
  const { s1, s2, s3 } = chainStages(d.symbols.filter(allGates));
  // Bewusst eine andere Aggregation als findChains in pool.ts: hier zaehlt ein S1-S2-Paar
  // einmal, dort entsteht je passendem S3 eine eigene Kette und zusaetzlich S2-S3-Fallbackpaare.
  const contains = containsClosure;
  let chainsFull = 0;
  let chainsPartial = 0;
  for (const a of s1)
    for (const b of s2) {
      if (!contains(b, a)) continue;
      if (s3.some((c) => contains(c, b))) chainsFull++;
      else chainsPartial++;
    }
  const s4Tokens = d.symbols.filter((s) => s.stufe === "S4").map((s) => s.tokensBundleTests);
  return {
    stufen,
    chainsFull,
    chainsPartial,
    s4TokensMin: s4Tokens.length ? Math.min(...s4Tokens) : null,
  };
}

function needsRescan(
  outFile: string,
  fullName: string,
  rescanStatus: string[] | null,
  rescanNames: Set<string> | null,
): boolean {
  if (rescanNames?.has(fullName)) return true;
  if (!rescanStatus?.length) return false;
  try {
    const previous: ScanSummary = JSON.parse(fs.readFileSync(outFile, "utf8"));
    return rescanStatus.includes(previous.status);
  } catch {
    return false;
  }
}

function main() {
  const args = process.argv.slice(2);
  const shortlistPath = args.find((a) => !a.startsWith("--"));
  const resultsDir = args.find((a) => a.startsWith("--results="))?.slice(10);
  const limit = Number(args.find((a) => a.startsWith("--limit="))?.slice(8) ?? Infinity);
  const filter = args.find((a) => a.startsWith("--filter="))?.slice(9);
  const rescanStatus =
    args
      .find((a) => a.startsWith("--rescan-status="))
      ?.slice(16)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? null;
  const rescanNamesPath = args
    .find((a) => a.startsWith("--rescan-names="))
    ?.slice("--rescan-names=".length);
  const rescanNames: string[] | null = rescanNamesPath
    ? JSON.parse(fs.readFileSync(rescanNamesPath, "utf8"))
    : null;
  if (!shortlistPath || !resultsDir) {
    console.error(
      "Usage: tsx src/scan-shortlist.ts <shortlist.json> --results=<dir> [--limit=N] [--filter=substr] [--rescan-status=<status>[,<status>]] [--rescan-names=<pfad.json>]",
    );
    process.exit(1);
  }
  fs.mkdirSync(resultsDir, { recursive: true });
  const extractorDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shortlist-scan-"));

  let entries: ShortlistEntry[] = JSON.parse(fs.readFileSync(shortlistPath, "utf8"));
  entries = entries
    .filter((e) => !filter || e.full_name.includes(filter))
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  const rescanNamesSet = rescanNames?.length ? new Set(rescanNames) : null;

  let done = 0;
  let scanned = 0;
  for (const entry of entries) {
    if (scanned >= limit) break;
    const outFile = path.join(resultsDir, entry.full_name.replace("/", "__") + ".json");
    if (
      fs.existsSync(outFile) &&
      !needsRescan(outFile, entry.full_name, rescanStatus, rescanNamesSet)
    ) {
      done++;
      continue;
    }
    scanned++;
    const t0 = Date.now();
    const repoDir = path.join(workDir, "repo");
    fs.rmSync(repoDir, { recursive: true, force: true });

    const base: Omit<ScanSummary, "status" | "durationSec"> = {
      full_name: entry.full_name,
      framework: entry.framework,
      stars: entry.stars,
      scanDate: new Date().toISOString().slice(0, 10),
    };
    const finish = (s: Partial<ScanSummary> & { status: ScanSummary["status"] }) => {
      const summary: ScanSummary = {
        ...base,
        ...s,
        durationSec: Math.round((Date.now() - t0) / 1000),
      };
      fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
      done++;
      console.error(
        `[${done}/${entries.length}] ${entry.full_name}: ${summary.status} (${summary.durationSec}s)`,
      );
    };

    const clone = spawnSync(
      "git",
      ["clone", "--depth", "1", "--quiet", `https://github.com/${entry.full_name}.git`, repoDir],
      { timeout: GUARDS.cloneTimeoutMs, stdio: ["ignore", "ignore", "pipe"] },
    );
    if (clone.status !== 0) {
      finish({
        status: "clone_failed",
        error: clone.stderr?.toString().slice(-300) ?? String(clone.signal),
      });
      continue;
    }
    initSubmodules(repoDir);

    const scope = choosePackageScope(repoDir, entry.framework as Framework, entry.packageRoot);
    const packageRoot = scope.packageRoot;
    const scopeInfo =
      scope.reason === "ranked" || scope.reason === "no-test-runner"
        ? { packageScope: { reason: scope.reason, candidates: scope.candidates } }
        : {};
    if (!packageRoot) {
      finish({
        status: "monorepo",
        error:
          scope.reason === "no-test-runner"
            ? `Framework-Pakete ohne Test-Runner (test-Script oder vitest/jest)/Testdateien: ${scope.candidates.map((c) => c.path).join(", ")}`
            : scope.reason === "none"
              ? "Kein passender Framework-Paketscope gefunden."
              : "Kein eindeutiger Framework-Paketscope; packageRoot explizit setzen.",
        ...scopeInfo,
      });
      fs.rmSync(repoDir, { recursive: true, force: true });
      continue;
    }
    const packageDir = path.resolve(repoDir, packageRoot);
    const codeFiles = countCodeFiles(packageDir);
    if (codeFiles > GUARDS.maxCodeFiles) {
      finish({ status: "too_large", codeFiles, ...scopeInfo });
      fs.rmSync(repoDir, { recursive: true, force: true });
      continue;
    }

    const tmpJson = path.join(workDir, "symbols.json");
    fs.rmSync(tmpJson, { force: true });
    const disc = spawnSync(
      "npx",
      [
        "tsx",
        "src/discover.ts",
        repoDir,
        `--package-root=${packageRoot}`,
        `--framework=${entry.framework}`,
        `--out=${tmpJson}`,
      ],
      {
        cwd: extractorDir,
        timeout: GUARDS.discoveryTimeoutMs,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    if (disc.signal) {
      finish({ status: "discovery_timeout", codeFiles, packageRoot, ...scopeInfo });
    } else if (disc.status !== 0 || !fs.existsSync(tmpJson)) {
      finish({
        status: "discovery_failed",
        codeFiles,
        packageRoot,
        error: disc.stderr?.toString().slice(-300),
        ...scopeInfo,
      });
    } else {
      const d: DiscoveryOutput = JSON.parse(fs.readFileSync(tmpJson, "utf8"));
      finish({ status: "ok", codeFiles, packageRoot, ...summarize(d), ...scopeInfo });
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  }

  fs.rmSync(workDir, { recursive: true, force: true });

  const summaries: ScanSummary[] = fs
    .readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(resultsDir, f), "utf8")));
  const nachStatus: Record<string, number> = {};
  const scanDates = new Set<string>();
  for (const s of summaries) {
    nachStatus[s.status] = (nachStatus[s.status] ?? 0) + 1;
    scanDates.add(s.scanDate);
  }
  const artefakt = {
    tool: { script: "pipelines/extractor/src/scan-shortlist.ts" },
    shortlist: path.resolve(shortlistPath),
    guards: GUARDS,
    // Schwellen der Probe-Discovery, gegen die die passing-Zahlen der Summaries gerechnet sind
    gates: GATES,
    reconstructed: false,
    executedAt: new Date().toISOString(),
    scanDates: [...scanDates].sort(),
    diesmalGescannt: scanned,
    rescanStatus,
    rescanNames,
    // Verteilung über ALLE vorhandenen Summaries (resume-fähig, nicht nur dieser Aufruf)
    repos: { gesamt: summaries.length, nachStatus },
  };
  const artefaktPath = path.join(path.dirname(path.resolve(resultsDir)), "scan-lauf.json");
  fs.writeFileSync(artefaktPath, JSON.stringify(artefakt, null, 2) + "\n");
  console.error(`[scan] fertig: ${done}/${entries.length} Summaries in ${resultsDir}`);
  console.error(`[scan] Lauf-Artefakt: ${artefaktPath}`);
}

main();
