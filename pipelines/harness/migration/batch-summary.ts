/**
 * Darstellung des Batch-Berichts als reine Funktion über die bereits geschriebene
 * batch-summary.json. Getrennt vom Runner, damit Formatänderungen ohne Batchlauf testbar sind.
 */

export interface BatchJobResult {
  sealId: string;
  rep: number;
  status: "ok" | "übersprungen" | "crashed" | "abgebrochen";
  klasse?: string;
  unterklasse?: string;
  numPassed?: number;
  numFailed?: number;
  rounds?: number;
  wallMs?: number;
  tokens?: { totalTokens?: number } | null;
  exitCode?: number | null;
}

export interface BatchSummary {
  meta: {
    startedAt: string;
    finishedAt: string;
    k: number;
    concurrency: number;
    sealedRoot: string;
    runsRoot: string;
    configPfad: string;
    harnessGit: { head: string; dirty: boolean };
    geplant: number;
    gelaufen: number;
    uebersprungen: number;
    crashed: number;
    notStarted: number;
  };
  jobs: BatchJobResult[];
}

function cell(result: BatchJobResult | undefined): string {
  if (!result) return "—";
  if (result.status === "übersprungen") return "übersprungen";
  if (result.status === "abgebrochen") {
    return "abgebrochen (Infrastrukturfehler in Parallel-Job)";
  }
  if (result.status === "crashed") return `crashed (exit ${result.exitCode})`;
  const total = (result.numPassed ?? 0) + (result.numFailed ?? 0);
  return `${result.klasse ?? "?"} · ${result.numPassed ?? "?"}/${total}`;
}

/** Matrix Einheit × k (Zeile je sealId, Spalte je Wiederholung) plus Detailtabelle. */
export function renderBatchSummaryMarkdown(summary: BatchSummary, sealIds: string[]): string {
  const { meta, jobs } = summary;
  const byKey = new Map<string, BatchJobResult>();
  for (const job of jobs) byKey.set(`${job.sealId}#${job.rep}`, job);

  const md: string[] = [];
  md.push(`# Batch-Summary — Migration`);
  md.push("");
  md.push(`- Start: ${meta.startedAt}`);
  md.push(`- Ende: ${meta.finishedAt}`);
  md.push(`- k=${meta.k} · concurrency=${meta.concurrency}`);
  md.push(`- sealedRoot: \`${meta.sealedRoot}\``);
  md.push(`- runsRoot: \`${meta.runsRoot}\``);
  md.push(`- config: \`${meta.configPfad}\``);
  md.push(`- Harness-Git: \`${meta.harnessGit.head}\`${meta.harnessGit.dirty ? " (dirty)" : ""}`);
  md.push(
    `- Jobs: ${meta.geplant} geplant · ${meta.gelaufen} gelaufen · ${meta.uebersprungen} übersprungen · ${meta.crashed} crashed`,
  );
  md.push("");
  md.push(`## Matrix (Einheit × Wiederholung)`);
  md.push("");
  md.push(`| Einheit | ${Array.from({ length: meta.k }, (_, i) => `k${i + 1}`).join(" | ")} |`);
  md.push(`|---|${Array.from({ length: meta.k }, () => "---").join("|")}|`);
  for (const sealId of sealIds) {
    const cells = Array.from({ length: meta.k }, (_, i) => cell(byKey.get(`${sealId}#${i + 1}`)));
    md.push(`| ${sealId} | ${cells.join(" | ")} |`);
  }
  md.push("");
  md.push(`## Detail je Job`);
  md.push("");
  md.push(
    `| Einheit | k | Status | C5-Klasse | Unterklasse | pass/fail | Runden | Dauer (s) | Tokens (total) |`,
  );
  md.push(`|---|---|---|---|---|---|---|---|---|`);
  for (const job of jobs) {
    const total = (job.numPassed ?? 0) + (job.numFailed ?? 0);
    md.push(
      `| ${job.sealId} | ${job.rep} | ${job.status} | ${job.klasse ?? "—"} | ${job.unterklasse ?? "—"} | ${
        job.status === "übersprungen" ? "—" : `${job.numPassed ?? "?"}/${total}`
      } | ${job.rounds ?? "—"} | ${job.wallMs != null ? (job.wallMs / 1000).toFixed(1) : "—"} | ${
        job.tokens?.totalTokens ?? "—"
      } |`,
    );
  }
  md.push("");
  return md.join("\n");
}
