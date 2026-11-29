/**
 * Zellen-Realitätscheck (Issue #4) — Protokoll 05 vor der Ziehung gegen den kuratierten
 * Pool halten: Zellenfüllung (Stufe × Richtung) Ist vs. Soll + Ketten-Verfügbarkeit.
 *
 * Eingabe: kuratierung.json (aufgenommene Repos) + deep-check/<repo>/symbols-verified.json.
 * Gate-Semantik und Ketten-Erkennung identisch zur Ziehung (pool.ts, von sample.ts geteilt).
 * Reine Lesung — es wird nichts gezogen.
 *
 * Usage: tsx src/zellen-check.ts [--kuratierung=...] [--deepcheck=...] [--out=bericht.md]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { researchCandidatesRoot } from "../../experiment-core/src/data-paths.js";
import { SYMBOL_STAGES } from "../../experiment-core/src/symbol-stage.js";
import { allGates, findChains, loadPool, maxDisjointChains, type PoolEntry } from "./pool.js";
import { GATES } from "./gates.js";
import { flag } from "../../experiment-core/src/cli-args.js";

const TARGET_PER_CELL = 10; // Protokoll 05 B1
const MIN_PER_CELL = 8;
const TARGET_CHAINS = 5; // Protokoll 05 B4

function main() {
  const candidatesRoot = researchCandidatesRoot();
  const kuratierungPath =
    flag("kuratierung") ?? path.join(candidatesRoot, "shortlist-scan", "kuratierung.json");
  const deepcheckDir = flag("deepcheck") ?? path.join(candidatesRoot, "deep-check");
  const outPath = flag("out");

  const kuratierung = JSON.parse(fs.readFileSync(kuratierungPath, "utf8"));
  const aufgenommen = Object.entries(
    kuratierung.entscheidungen as Record<string, { entscheidung: string }>,
  )
    .filter(([, v]) => v.entscheidung === "aufnehmen")
    .map(([repo]) => repo)
    .sort();

  const poolFiles: string[] = [];
  const fehlend: string[] = [];
  for (const repo of aufgenommen) {
    const f = path.join(deepcheckDir, repo.replace("/", "__"), "symbols-verified.json");
    if (fs.existsSync(f)) poolFiles.push(f);
    else fehlend.push(repo);
  }
  if (fehlend.length) {
    console.error(`[warn] kein symbols-verified.json für: ${fehlend.join(", ")}`);
  }

  const { pool, repoMeta } = loadPool(poolFiles);
  const eligible = pool.filter(allGates);
  const directions = [...new Set(pool.map((e) => e.direction))].sort();
  const stufen = SYMBOL_STAGES;

  const lines: string[] = [];
  const heute = new Date().toISOString().slice(0, 10);
  lines.push(`# Zellen-Realitätscheck (Protokoll 05, vor der Ziehung)`);
  lines.push("");
  lines.push(
    `Stand ${heute} · Pool: ${aufgenommen.length} kuratierte Repos (kuratierung.json), ` +
      `${pool.length} Symbole discovered, ${eligible.length} gate-bestanden ` +
      `(Gates: Entry ≥ ${GATES.minLocEntry} LOC, Bündel+Tests ≤ ${GATES.maxTokens / 1000}k Tokens, ≥ 1 direkter Test, ` +
      `Coverage-Verify nicht fehlgeschlagen — identisch zu sample.ts).`,
  );
  lines.push("");

  // Zellenfüllung S1–S3
  lines.push(`## Zellenfüllung S1–S3 (Soll: ${TARGET_PER_CELL}/Zelle, Min. ${MIN_PER_CELL})`);
  lines.push("");
  lines.push(`| Zelle | Pool (gate-ok) | Soll | Min. | Status | Repos im Pool |`);
  lines.push(`|---|---|---|---|---|---|`);
  for (const dir of directions) {
    for (const stufe of stufen.slice(0, 3)) {
      const cell = eligible.filter((e) => e.direction === dir && e.stufe === stufe);
      const repos = [...new Set(cell.map((e) => e.repo))];
      const status =
        cell.length >= TARGET_PER_CELL
          ? "Soll erreichbar"
          : cell.length >= MIN_PER_CELL
            ? "nur Minimum"
            : `DEFIZIT (−${MIN_PER_CELL - cell.length} unter Min.)`;
      lines.push(
        `| ${dir} × ${stufe} | ${cell.length} | ${TARGET_PER_CELL} | ${MIN_PER_CELL} | ${status} | ${repos.length}: ${repos.join(", ")} |`,
      );
    }
  }
  lines.push("");

  // S4 Vollerhebung
  lines.push(`## S4 (Vollerhebung, 1/Repo)`);
  lines.push("");
  lines.push(`| Richtung | Repos mit gate-ok S4 | Artefakte | davon nur-E2E-Orakel |`);
  lines.push(`|---|---|---|---|`);
  for (const dir of directions) {
    const s4 = eligible.filter((e) => e.direction === dir && e.stufe === "S4");
    const repos = [...new Set(s4.map((e) => e.repo))];
    const e2eOnly = s4.filter((e) => e.gates.coverageVerified == null).length;
    lines.push(`| ${dir} | ${repos.length} (${repos.join(", ")}) | ${s4.length} | ${e2eOnly} |`);
  }
  lines.push("");

  // Ketten
  lines.push(`## Ketten-Verfügbarkeit (Soll: ${TARGET_CHAINS}/Richtung, Fallback 2 Stufen)`);
  lines.push("");
  const chains = findChains(pool);
  lines.push(
    `| Richtung | Ketten roh (voll / Fallback) | disjunkt ziehbar (voll / Fallback) | Status |`,
  );
  lines.push(`|---|---|---|---|`);
  for (const dir of directions) {
    const dirChains = chains.filter((c) => c.direction === dir);
    const full = dirChains.filter((c) => c.vollstaendig).length;
    const disjoint = maxDisjointChains(dirChains);
    const dFull = disjoint.filter((c) => c.vollstaendig).length;
    const status =
      disjoint.length >= TARGET_CHAINS
        ? dFull >= TARGET_CHAINS
          ? "erfuellt"
          : "nur mit Fallback-Ketten"
        : `DEFIZIT (${disjoint.length}/${TARGET_CHAINS})`;
    lines.push(
      `| ${dir} | ${full} / ${dirChains.length - full} | ${dFull} / ${disjoint.length - dFull} | ${status} |`,
    );
  }
  lines.push("");

  // Diagnose knapper Zellen: woran scheitern die restlichen Symbole?
  lines.push(`## Diagnose unterfüllter Zellen (Gate-Ausfälle der Nicht-Qualifizierten)`);
  lines.push("");
  lines.push(
    `| Zelle | discovered | gate-ok | ohne direkten Test | Coverage-Verify fail | Token-Budget | Entry < 10 LOC | Duplikat (A5) |`,
  );
  lines.push(`|---|---|---|---|---|---|---|---|`);
  for (const dir of directions) {
    for (const stufe of stufen) {
      const cell = pool.filter((e) => e.direction === dir && e.stufe === stufe);
      const ok = cell.filter(allGates);
      if (ok.length >= TARGET_PER_CELL && stufe !== "S4") continue;
      const noTest = cell.filter((e) => !e.gates.hasDirectTest).length;
      const covFail = cell.filter((e) => e.gates.coverageVerified === false).length;
      const tokens = cell.filter((e) => !e.gates.tokenBudget).length;
      const loc = cell.filter((e) => !e.gates.minLocEntry).length;
      const dup = cell.filter((e) => e.gates.eigenstaendig === false).length;
      lines.push(
        `| ${dir} × ${stufe} | ${cell.length} | ${ok.length} | ${noTest} | ${covFail} | ${tokens} | ${loc} | ${dup} |`,
      );
    }
  }
  lines.push("");
  if (fehlend.length) {
    lines.push(
      `> Hinweis: Ohne Discovery-Daten (kein symbols-verified.json): ${fehlend.join(", ")}`,
    );
    lines.push("");
  }
  lines.push(
    `Repos im Check: ${Object.keys(repoMeta).length} · Erzeugt mit \`npm run cellcheck\` (zellen-check.ts).`,
  );

  const report = lines.join("\n") + "\n";
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, report);
    console.error(`[zellen-check] Bericht -> ${outPath}`);
  }
  console.log(report);
}

main();
