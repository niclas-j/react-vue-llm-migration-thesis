/**
 * Ranking der Scan-Ergebnisse — Vorsortierung für die manuelle Kuratierung
 * (Protokoll 01, Stufe 5). Ranking ≠ Auswahl: Score ist eine [eigen]-Sortierhilfe,
 * die Endauswahl bleibt purposiv (Domänen-Diversität, App vs. Lib, Kontamination).
 *
 * Score-Gewichte/Caps: zentrale SCORE-Const in gates.ts; der Formel-Text im Report wird
 * daraus generiert und kann nicht vom Code abweichen.
 *
 * Usage: tsx src/rank-shortlist.ts <results-dir> [--out=ranking.md]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { score, scoreFormel } from "./gates.js";
import type { ScanSummary } from "./types.js";

function table(rows: ScanSummary[]): string {
  const lines = [
    "| # | Repo | ★ | Score | S1✓ | S2✓ | S3✓ | S4✓ | Ketten (voll/teil) | S4-Tokens min | Files |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  rows.forEach((s, i) => {
    const p = (st: string) => `${s.stufen?.[st]?.passing ?? 0}/${s.stufen?.[st]?.total ?? 0}`;
    lines.push(
      `| ${i + 1} | ${s.full_name} | ${s.stars} | **${score(s)}** | ${p("S1")} | ${p("S2")} | ${p("S3")} | ${p("S4")} | ` +
        `${s.chainsFull ?? 0}/${s.chainsPartial ?? 0} | ${s.s4TokensMin ?? "—"} | ${s.codeFiles ?? "—"} |`,
    );
  });
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const resultsDir = args.find((a) => !a.startsWith("--"));
  const outPath = args.find((a) => a.startsWith("--out="))?.slice(6);
  if (!resultsDir) {
    console.error("Usage: tsx src/rank-shortlist.ts <results-dir> [--out=ranking.md]");
    process.exit(1);
  }
  const all: ScanSummary[] = fs
    .readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(resultsDir, f), "utf8")));

  const byStatus: Record<string, number> = {};
  for (const s of all) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;

  let guardsZeile =
    "(Guards: siehe scan-lauf.json neben dem Results-Ordner — Such-Pipeline, [eigen])";
  try {
    const lauf = JSON.parse(
      fs.readFileSync(path.join(path.resolve(resultsDir), "..", "scan-lauf.json"), "utf8"),
    );
    guardsZeile =
      `(Guards aus scan-lauf.json: Monorepo-Ausschluss + max. ${lauf.guards.maxCodeFiles} ` +
      `Quelldateien — Such-Pipeline, [eigen])`;
  } catch {
    /* Artefakt fehlt (Alt-Lauf) -> generischer Verweis */
  }
  const ok = all
    .filter((s) => s.status === "ok" && score(s) > 0)
    .sort((a, b) => score(b) - score(a));
  const react = ok.filter((s) => s.framework === "react");
  const vue = ok.filter((s) => s.framework === "vue");

  const md = `# Shortlist-Ranking nach Extraktor-Ausbeute (Stand ${new Date().toISOString().slice(0, 10)})

Vorsortierung für die manuelle Endkuratierung (Protokoll 01, Stufe 5). **Ranking ≠ Auswahl** —
der Score ist eine [eigen]-Sortierhilfe entlang der Probelauf-Engpässe (S1, Ketten); die
Endauswahl bleibt purposiv. Zahlen sind statische Obergrenzen (ohne Coverage-Verifikation).

${scoreFormel()}

**Scan-Status über alle ${all.length} Repos:** ${Object.entries(byStatus)
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ")}
${guardsZeile}

## React (${react.length} mit Score > 0)

${table(react.slice(0, 30))}

## Vue (${vue.length} mit Score > 0)

${table(vue.slice(0, 30))}
`;
  if (outPath) {
    fs.writeFileSync(outPath, md);
    console.error(`[rank] geschrieben: ${outPath}`);
  } else {
    console.log(md);
  }
}

main();
